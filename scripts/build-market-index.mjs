#!/usr/bin/env node
// Builds the optional community index for the official DSH plugin market.
//
// Input is the Awesome DSH catalog (https://awesome-dsh-plugin.com/plugins.json). Output is one "format 1" index file:
//   - npm entries            -> { type: 'npm' }
//   - GitHub release tarball -> omitted: the public index must also work in unmodified official DSH
//   - GitHub-only entries    -> { type: 'git', url, commit } with the commit resolved from the default branch HEAD
// A GitHub-sourced entry takes its package name, version and `engines.dsh` from the package.json at that exact commit
// (or release tag); an entry whose package.json cannot be read or is not valid is skipped and counted, never guessed.
//
//   node scripts/build-market-index.mjs <out.json> [--catalog <plugins.json>] [--report <report.json>] [--previous <index.json>]
// GITHUB_TOKEN (or GH_TOKEN) is required to resolve GitHub entries; without one only npm entries are produced.
import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { discoverGithub, discoverSupplement, isDshBundle, verifyDiscoveries } from './market-discovery.mjs'
import { classifyCatalogEntry, cleanDescriptionText, sanitizeCatalogMetrics } from './market-filter.mjs'

const CATALOG_URL = 'https://awesome-dsh-plugin.com/plugins.json'
const PUBLICATION_INDEX_URL = 'https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json'
const DAY_SECONDS = 86_400
const NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u
const LOCALE = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/u
const GITHUB_REPO = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u
// A plugin kept in a sub-directory of a repository: the catalog installs it as github:owner/repo#path:/dir from HEAD.
const GITHUB_TREE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/tree\/[^/]+\/((?:[A-Za-z0-9_.@+-]+\/)*[A-Za-z0-9_.@+-]+)\/?$/u
const TARBALL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/download\/([^/]+)\/[^/]+\.(?:tgz|tar\.gz)$/iu
const BATCH = 80
const LOOKUP_BUDGET_MS = 10 * 60_000
const requestSignal = (ms, budget) => budget ? AbortSignal.any([budget, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)
const ACTIVITY_LABELS = {
  'recent-update': { title: { en: 'Updated recently', zh: '最近更新', ja: '最近更新' } },
  'weekly-100k': { title: { en: '↓ 100K+/week', zh: '↓ 周下载 10万+', ja: '↓ 週10万+' } },
  'weekly-10k': { title: { en: '↓ 10K+/week', zh: '↓ 周下载 1万+', ja: '↓ 週1万+' } },
  'weekly-1k': { title: { en: '↓ 1K+/week', zh: '↓ 周下载 1千+', ja: '↓ 週1千+' } },
}

export function npmPublicationTimes(index) {
  const times = new Map()
  for (const plugin of index?.plugins ?? []) {
    for (const version of plugin.versions ?? []) {
      if (version.source?.type === 'npm' && (!version.source.registry || /^https:\/\/registry\.npmjs\.org\/?$/u.test(version.source.registry))
          && Number.isSafeInteger(version.publishTimestamp) && version.publishTimestamp > 0) {
        times.set(plugin.name + '@' + version.version, version.publishTimestamp)
      }
    }
  }
  return times
}

async function resolvePublicationTimes() {
  try {
    const response = await fetch(PUBLICATION_INDEX_URL, { signal: AbortSignal.timeout(20_000) })
    if (!response.ok) throw new Error('HTTP ' + response.status)
    return npmPublicationTimes(await response.json())
  } catch (error) {
    console.log('Exact npm publication dates unavailable: ' + error.message)
    return new Map()
  }
}

function activityLabels(now, publishedAt, weeklyDownloads) {
  const labels = []
  if (publishedAt <= now && (now - publishedAt) < 7 * DAY_SECONDS) labels.push('recent-update')
  if (weeklyDownloads >= 100_000) labels.push('weekly-100k')
  else if (weeklyDownloads >= 10_000) labels.push('weekly-10k')
  else if (weeklyDownloads >= 1_000) labels.push('weekly-1k')
  return labels
}

const MAX_DESCRIPTION_LENGTH = 140

function clampText(text, maxLength) {
  const normalized = cleanDescriptionText(text).replace(/\s+/gu, ' ').trim()
  if (!normalized) return ''
  if (!maxLength || normalized.length <= maxLength) return normalized
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`
}

function localized(value, maxLength = 0) {
  if (typeof value === 'string') {
    const trimmed = clampText(value, maxLength)
    return trimmed === '' ? undefined : trimmed
  }
  if (value !== null && typeof value === 'object') {
    const result = {}
    for (const [key, text] of Object.entries(value)) {
      if (typeof text === 'string' && LOCALE.test(key)) {
        const trimmed = clampText(text, maxLength)
        if (trimmed !== '') result[key] = trimmed
      }
    }
    const values = Object.values(result)
    if (values.length === 0) return undefined
    if (new Set(values).size === 1) return values[0]
    if (result.en !== undefined) return result
    return { en: values[0], ...result }
  }
  return undefined
}

/** The catalog name with the `#suffix` some entries carry for disambiguation removed. */
export function displayTitle(name) {
  const text = String(name ?? '')
  const cut = text.indexOf('#')
  return (cut > 0 ? text.slice(0, cut) : text).trim()
}

export function targetKey(target) {
  return `${target.owner}/${target.repo}#${target.ref ?? ''}#${target.path ?? ''}`
}

const DATA_ICON = /^data:image\/(?:svg\+xml|png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/u

/**
 * The plugin's own icon, from the `icon` its package.json declares. The official market page shows only this field.
 * A relative path is pinned to the commit the entry was read at and served by jsDelivr, which sends the right image type.
 */
export function manifestIcon(icon, target, commit) {
  if (typeof icon !== 'string' || icon.trim() === '') return undefined
  const text = icon.trim()
  if (text.startsWith('data:')) {
    const payload = DATA_ICON.exec(text)?.[1]
    return payload !== undefined && payload.length / 4 * 3 <= 32768 ? text : undefined
  }
  if (/^https:\/\//u.test(text)) return text.length <= 2048 ? text : undefined
  if (!/^[A-Za-z0-9_.@+/-]+$/u.test(text.replace(/^\.\//u, '')) || typeof commit !== 'string' || !/^[0-9a-f]{40}$/u.test(commit)) return undefined
  const segments = [...(target.path === null ? [] : target.path.split('/')), ...text.replace(/^\.\//u, '').split('/')]
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return undefined
  return `https://cdn.jsdelivr.net/gh/${target.owner}/${target.repo}@${commit}/${segments.join('/')}`
}

/** Where GitHub should be asked about an entry, or null for an entry that is not hosted there. */
export function githubTarget(plugin) {
  if (typeof plugin.tarball === 'string') {
    const match = TARBALL.exec(plugin.tarball)
    if (match) return { owner: match[1], repo: match[2], ref: match[3], path: null, tarball: plugin.tarball }
  }
  const tree = GITHUB_TREE.exec(plugin.url ?? '')
  if (tree && !tree[3].split('/').some(segment => segment === '.' || segment === '..')) return { owner: tree[1], repo: tree[2], ref: null, path: tree[3], tarball: null }
  const match = GITHUB_REPO.exec(plugin.url ?? '')
  return match ? { owner: match[1], repo: match[2], ref: null, path: null, tarball: null } : null
}

export function readManifest(text) {
  try {
    const manifest = JSON.parse(text)
    if (typeof manifest.name !== 'string' || !NAME.test(manifest.name) || manifest.name.length > 214) return null
    if (typeof manifest.version !== 'string' || !SEMVER.test(manifest.version)) return null
    const range = manifest.engines?.dsh
    return { name: manifest.name, version: manifest.version, ...(isDshBundle(manifest) ? { bundle: true } : {}), ...(typeof range === 'string' && range.trim() !== '' ? { engines: range } : {}), ...(typeof manifest.icon === 'string' ? { icon: manifest.icon } : {}) }
  } catch {
    return null
  }
}

function orderedPlugins(catalog) {
  return [...(catalog.plugins ?? [])].sort((left, right) => (right.downloads ?? 0) - (left.downloads ?? 0) || (right.stars ?? 0) - (left.stars ?? 0))
}

/**
 * Pure builder. `resolved` maps `owner/repo` to what GitHub said: { head, headManifest, tag: { oid, manifest } } (any may be absent).
 */
export function buildIndex(catalog, resolved = {}, now = Math.floor(Date.now() / 1000), npmLatest = {}, yearly = {}, previous = new Map(), weekly = {}, publicationTimes = new Map()) {
  const categories = {}
  for (const [id, title] of Object.entries(catalog.categories ?? {})) {
    const text = localized(title)
    if (text !== undefined) categories[id] = { title: text }
  }
  const fallbackTimestamp = Math.floor(Date.parse(catalog.updated ?? '') / 1000) || now
  const skips = {}
  const skip = reason => { skips[reason] = (skips[reason] ?? 0) + 1 }
  const seen = new Set()
  const plugins = []
  const counts = { npm: 0, git: 0 }

  // The most downloaded entry keeps a package name that the catalog lists more than once.
  for (const plugin of orderedPlugins(catalog)) {
    const target = githubTarget(plugin)
    let name
    let version
    let engines
    let source
    let kind
    let icon
    if (plugin.npm) {
      if (!NAME.test(plugin.npm) || plugin.npm.length > 214) { skip('npm name not valid for the index'); continue }
      if (typeof plugin.version !== 'string' || !SEMVER.test(plugin.version)) { skip('npm entry without a valid version'); continue }
      // The catalog is a snapshot; what npm calls latest is what the market must install.
      const latest = npmLatest[plugin.npm]
      name = plugin.npm; version = latest?.version ?? plugin.version; engines = latest?.engines; source = { type: 'npm' }; kind = 'npm'
      if (latest !== undefined) icon = npmIcon(latest.icon, name, version)
      else {
        const prior = previous.get(name)
        const priorVersion = prior?.versions?.[0]
        if (priorVersion?.source?.type === 'npm' && priorVersion.version === version) {
          icon = npmIcon(prior.icon, name, version)
          engines = priorVersion.engines?.dsh
        }
      }
    } else {
      if (target === null) { skip('not hosted on GitHub and not on npm'); continue }
      if (target.tarball !== null) { skip('release tarball is not supported by the official index'); continue }
      const info = resolved[targetKey(target)]
      if (info === undefined) { skip('GitHub lookup unavailable'); continue }
      if (typeof info.head !== 'string' || !/^[0-9a-f]{40}$/u.test(info.head)) { skip('no default branch commit'); continue }
      const manifest = info.headManifest
      if (manifest === undefined || manifest === null) { skip('repository has no readable package.json'); continue }
      name = manifest.name; version = manifest.version; engines = manifest.engines
      source = { type: 'git', url: `https://github.com/${target.owner}/${target.repo}`, commit: info.head, ...(target.path === null ? {} : { path: target.path }) }; kind = 'git'
      icon = manifestIcon(manifest.icon, target, info.head)
    }
    if (seen.has(name)) { skip('duplicate package name'); continue }
    const checkedRepo = kind === 'npm' && target !== null && target.tarball === null ? resolved[targetKey(target)] : undefined
    const filterReason = classifyCatalogEntry({
      name,
      title: displayTitle(plugin.name) || name,
      description: plugin.description,
      author: plugin.owner ?? '',
      repoOwner: target?.owner ?? '',
      repoSlug: target ? `${target.owner}/${target.repo}` : '',
      kind,
      deprecated: plugin.deprecated,
      capabilityRedLines: plugin.capabilityRedLines,
      repoDead: checkedRepo !== undefined && typeof checkedRepo.head !== 'string',
      repoArchived: checkedRepo?.archived === true || (kind === 'git' && resolved[targetKey(target)]?.archived === true),
    })
    if (filterReason !== null) { skip(filterReason); continue }
    seen.add(name)
    const added = Math.floor(Date.parse(plugin.added) / 1000)
    const description = localized(plugin.description, MAX_DESCRIPTION_LENGTH)
    const repository = target && { url: `https://github.com/${target.owner}/${target.repo}`, ...(target.path === null ? {} : { directory: target.path }) }
    const prior = previous.get(name)
    const weeklyDownloads = kind === 'npm' ? weekly[name] ?? prior?.metadata?.sortKeys?.npm_weekly_downloads : undefined
    const exactDate = kind === 'npm' ? publicationTimes.get(name + '@' + version) : undefined
    const publishedAt = exactDate <= now ? exactDate : undefined
    const growth = kind === 'npm'
      ? (weekly[name] !== undefined ? weekly.recentGrowth?.[name] : prior?.metadata?.sortKeys?.recent_growth)
      : undefined
    const labels = activityLabels(now, publishedAt, weeklyDownloads)
    const previousSortKeys = prior?.metadata?.sortKeys
    plugins.push({
      name,
      title: displayTitle(plugin.name) || name,
      ...(description === undefined ? {} : { description }),
      ...(icon === undefined ? {} : { icon }),
      ...(plugin.owner ? { author: String(plugin.owner) } : {}),
      ...(repository === null ? {} : { repository }),
      metadata: {
        ...(plugin.category && categories[plugin.category] ? { category: plugin.category } : {}),
        ...(Array.isArray(plugin.capabilities) && plugin.capabilities.some(item => typeof item === 'string')
          ? { keywords: plugin.capabilities.filter(item => typeof item === 'string') }
          : {}),
        ...(labels.length ? { labels } : {}),
        sortKeys: {
          stars: plugin.stars ?? 0,
          ...(publishedAt !== undefined ? { npm_released_at: publishedAt } : {}),
          downloads: plugin.downloads ?? 0,
          yearly: kind === 'npm' ? (yearly[name] ?? previousSortKeys?.yearly ?? 0) : 0,
          ...(Number.isSafeInteger(weeklyDownloads) && weeklyDownloads >= 0 ? { npm_weekly_downloads: weeklyDownloads } : {}),
          ...(Number.isSafeInteger(growth) ? { recent_growth: growth } : {}),
        },
      },
      versions: [{
        version,
        publishTimestamp: publishedAt ?? (Number.isFinite(added) ? added : fallbackTimestamp),
        source,
        ...(engines === undefined ? {} : { engines: { dsh: engines } }),
      }],
    })
    counts[kind] += 1
  }

  const sanitized = sanitizeCatalogMetrics(plugins)

  return {
    index: {
      format: 1,
      title: { en: 'Awesome DSH Plugins', zh: 'Awesome DSH 插件' },
      description: { en: 'Community catalog compiled from GitHub, Awesome DSH and Open Plugin Market, regenerated daily by DSH-Portable.', zh: '汇总 GitHub、Awesome DSH 和开放插件市场的社区插件目录，由 DSH-Portable 每天重新生成。' },
      metadata: {
        categories,
        labels: ACTIVITY_LABELS,
        sortKeys: {
          npm_released_at: { title: { en: 'Latest npm releases', zh: 'npm 发布日期', ja: 'npm 公開日' }, order: 'desc' },
          recent_growth: { title: { en: 'Recent growth', zh: '近期增长', ja: '最近の伸び' }, order: 'desc' },
          stars: { title: { en: 'Stars', zh: '星标' }, order: 'desc' },
          npm_weekly_downloads: { title: { en: 'npm weekly downloads', zh: 'npm 周下载量' }, order: 'desc' },
          downloads: { title: { en: 'Downloads (30 days)', zh: '30 天下载量' }, order: 'desc' },
          yearly: { title: { en: 'Downloads (1 year)', zh: '年下载量（近 365 天）' }, order: 'desc' },
        },
      },
      // The default order is the sanitized download order: verified popularity first, nobody pinned.
      plugins,
    },
    report: { catalogEntries: (catalog.plugins ?? []).length, included: plugins.length, counts, skips, sanitized },
  }
}

function aliasFor(index) { return `r${String(index)}` }

/** One GraphQL request per batch: default-branch commit and package.json, and the tagged commit and package.json when asked. */
export function buildQuery(targets) {
  const fields = targets.map((target, index) => {
    const ref = target.ref ?? 'HEAD'
    const manifest = `${ref}:${target.path === null ? '' : `${target.path}/`}package.json`
    return `${aliasFor(index)}: repository(owner: ${JSON.stringify(target.owner)}, name: ${JSON.stringify(target.repo)}) { isArchived commit: object(expression: ${JSON.stringify(ref)}) { oid } manifest: object(expression: ${JSON.stringify(manifest)}) { ... on Blob { text } } }`
  })
  return `query { ${fields.join(' ')} }`
}

export function readResolved(target, node) {
  if (node === null || node === undefined) return {}
  const manifest = node.manifest?.text === undefined ? undefined : readManifest(node.manifest.text)
  const oid = node.commit?.oid
  const archived = node.isArchived === true ? { archived: true } : {}
  return target.ref === null ? { head: oid, headManifest: manifest, ...archived } : { tag: { oid, manifest }, ...archived }
}

export async function resolveGithub(catalog, token, fetcher = fetch, pause = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  const wanted = new Map()
  for (const plugin of catalog.plugins ?? []) {
    if (plugin.npm && !plugin.verifyRepo && (plugin.stars ?? 0) < 500) continue
    const target = githubTarget(plugin)
    if (target === null || target.tarball !== null) continue
    wanted.set(targetKey(target), target)
  }
  const targets = [...wanted.values()]
  const resolved = {}
  for (let offset = 0; offset < targets.length; offset += BATCH) {
    const batch = targets.slice(offset, offset + BATCH)
    // A batch that comes back empty or truncated is a transient GitHub failure; try again before giving up on the run.
    let body
    for (let attempt = 1; ; attempt += 1) {
      try {
        const response = await fetcher('https://api.github.com/graphql', {
          method: 'POST',
          headers: { authorization: `bearer ${token}`, 'content-type': 'application/json', 'user-agent': 'dsh-portable-market-index' },
          body: JSON.stringify({ query: buildQuery(batch) }),
          signal: AbortSignal.timeout(60_000),
        })
        if (!response.ok) throw new Error(`GitHub GraphQL returned HTTP ${String(response.status)}`)
        body = await response.json()
        break
      } catch (error) {
        if (attempt >= 4) throw error
        await pause(attempt * 5_000)
      }
    }
    // Missing repositories come back as per-alias errors with partial data; only a request that returned no data at all is fatal.
    if (body.data === null || body.data === undefined) throw new Error(`GitHub GraphQL returned no data: ${JSON.stringify(body.errors ?? []).slice(0, 300)}`)
    batch.forEach((target, index) => { resolved[targetKey(target)] = readResolved(target, body.data[aliasFor(index)]) })
  }
  return resolved
}

/** jsDelivr serves a published npm file with the right image type, and the version in the URL never changes. */
export function npmIcon(icon, name, version) {
  if (typeof icon !== 'string' || icon.trim() === '') return undefined
  const text = icon.trim()
  if (text.startsWith('data:') || /^https:\/\//u.test(text)) return manifestIcon(text, { owner: '', repo: '', path: null }, null)
  const relative = text.replace(/^\.\//u, '')
  if (!/^[A-Za-z0-9_.@+/-]+$/u.test(relative)) return undefined
  const segments = relative.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return undefined
  return `https://cdn.jsdelivr.net/npm/${name}@${version}/${segments.join('/')}`
}

/**
 * Read npm latest metadata. If the registry stays unavailable, read the catalog's exact published package.json
 * from jsDelivr; this does not claim to discover a newer version. Count both paths so degraded runs stay visible.
 */
export async function resolveNpm(catalog, fetcher = fetch, concurrency = 8, pause = wait, budget) {
  const ordered = orderedPlugins(catalog)
  const names = [...new Set(ordered.map(plugin => plugin.npm).filter(name => typeof name === 'string' && NAME.test(name) && name.length <= 214))]
  const snapshots = new Map()
  for (const plugin of ordered) {
    if (!snapshots.has(plugin.npm) && typeof plugin.version === 'string' && SEMVER.test(plugin.version)) snapshots.set(plugin.npm, plugin.version)
  }
  const latest = {}
  const outcomes = {}
  const count = key => { outcomes[key] = (outcomes[key] ?? 0) + 1 }
  const lookup = async name => {
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        const response = await fetcher(`https://registry.npmjs.org/${name.replace('/', '%2F')}/latest`, { headers: { accept: 'application/json' }, signal: requestSignal(20_000, budget) })
        if (response.status === 429 || response.status >= 500) {
          const limit = response.status === 429 ? 2 : 4
          if (attempt >= limit) { count(`http ${String(response.status)}`); break }
          await pause(attempt * 3_000, undefined, { signal: budget })
          continue
        }
        if (!response.ok) { count(`http ${String(response.status)}`); return }
        const manifest = await response.json()
        if (manifest?.name !== name || typeof manifest.version !== 'string' || !SEMVER.test(manifest.version) || manifest.deprecated) { count('unusable'); return }
        const range = manifest.engines?.dsh
        latest[name] = { version: manifest.version, ...(typeof range === 'string' && range.trim() !== '' ? { engines: range } : {}), ...(typeof manifest.icon === 'string' ? { icon: manifest.icon } : {}) }
        count('ok')
        return
      } catch {
        if (attempt === 4) { count('network'); break }
        await pause(attempt * 3_000, undefined, { signal: budget })
      }
    }
    // Keep metadata tied to a published version; never borrow an icon from a repository HEAD.
    const version = snapshots.get(name)
    if (version === undefined) return
    try {
      const response = await fetcher(`https://cdn.jsdelivr.net/npm/${name}@${version}/package.json`, { headers: { accept: 'application/json' }, signal: requestSignal(20_000, budget) })
      if (!response.ok) { count(`snapshot http ${String(response.status)}`); return }
      const manifest = await response.json()
      if (manifest?.name !== name || manifest.version !== version || manifest.deprecated) { count('snapshot unusable'); return }
      const range = manifest.engines?.dsh
      latest[name] = { version, ...(typeof range === 'string' && range.trim() !== '' ? { engines: range } : {}), ...(typeof manifest.icon === 'string' ? { icon: manifest.icon } : {}) }
      count('snapshot ok')
    } catch { count('snapshot network') }
  }
  await lookupWorkers(concurrency, names, lookup, budget, outcomes)
  Object.defineProperty(latest, 'outcomes', { value: outcomes, enumerable: false })
  return latest
}

/**
 * Compare the last two completed weeks in one response. A missing or stale series has no growth score.
 */
function downloadWeeks(data, now) {
  const days = data?.downloads?.slice?.(-14)
  const end = typeof data?.end === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(data.end) ? Date.parse(data.end) : NaN
  const day = DAY_SECONDS * 1000
  const today = Math.floor(now / day) * day
  if (!Number.isFinite(end) || end >= today || end < today - day * 4 || days?.length !== 14) return null

  let previous = 0
  let latest = 0
  for (const [index, row] of days.entries()) {
    if (row?.day !== new Date(end - (13 - index) * day).toISOString().slice(0, 10)
        || !Number.isSafeInteger(row.downloads) || row.downloads < 0) return null
    if (index < 7) previous += row.downloads
    else latest += row.downloads
  }
  return Number.isSafeInteger(previous) && Number.isSafeInteger(latest) ? { latest, growth: latest - previous } : null
}

/**
 * Downloads per npm package. The yearly range includes today and the preceding 364 UTC days.
 * Lookup uses bulk unscoped names and scoped names one by one. A name whose
 * count could not be read is left out so the builder can reuse its previous value.
 */
export async function resolveDownloadTotals(catalog, fetcher = fetch, now = Date.now(), pause = wait, budget, interval = 'year') {
  const day = 86_400_000
  const date = value => new Date(value).toISOString().slice(0, 10)
  const today = Date.parse(`${date(now)}T00:00:00Z`)
  const weekly = interval === 'week'
  const route = weekly ? 'range/last-month' : `point/${date(today - 364 * day)}:${date(today)}`
  const names = [...new Set((catalog.plugins ?? []).map(plugin => plugin.npm).filter(name => typeof name === 'string' && NAME.test(name) && name.length <= 214))]
  const unscoped = names.filter(name => !name.startsWith('@'))
  const batches = []
  for (let at = 0; at < unscoped.length; at += 100) batches.push(unscoped.slice(at, at + 100))
  const jobs = [...batches.map(batch => ({ batch })), ...names.filter(name => name.startsWith('@')).map(name => ({ batch: [name] }))]
  const totals = {}
  const growth = {}
  const outcomes = {}
  const count = key => { outcomes[key] = (outcomes[key] ?? 0) + 1 }
  const run = async ({ batch }) => {
    const path = batch.map(name => name.replace('/', '%2F')).join(',')
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      try {
        const response = await fetcher(`https://api.npmjs.org/downloads/${route}/${path}`, { headers: { accept: 'application/json' }, signal: requestSignal(30_000, budget) })
        if (response.status === 429 || response.status >= 500) {
          if (attempt === 8) { count(`http ${String(response.status)}`); return }
          // npm's statistics API throttles bursts; wait longer each time, as long as the server says to.
          const asked = Number(response.headers?.get?.('retry-after'))
          await pause(Math.min(60_000, Number.isFinite(asked) && asked > 0 ? asked * 1000 : attempt * 10_000), undefined, { signal: budget })
          continue
        }
        if (!response.ok) { count(`http ${String(response.status)}`); return }
        const body = await response.json()
        // One package comes back as a flat object, several as a map by name (null for an unknown one).
        const entries = batch.length === 1 ? [[batch[0], body]] : Object.entries(body ?? {})
        for (const [name, value] of entries) {
          if (!batch.includes(name)) continue
          if (weekly) {
            const weeks = downloadWeeks(value, now)
            if (weeks) {
              totals[name] = weeks.latest
              growth[name] = weeks.growth
            }
          } else if (Number.isSafeInteger(value?.downloads) && value.downloads >= 0) {
            totals[name] = value.downloads
          }
        }
        count('ok')
        return
      } catch {
        if (attempt === 8) { count('network'); return }
        await pause(Math.min(60_000, attempt * 10_000), undefined, { signal: budget })
      }
    }
  }
  await lookupWorkers(3, jobs, run, budget, outcomes)
  Object.defineProperty(totals, 'outcomes', { value: outcomes, enumerable: false })
  Object.defineProperty(totals, 'recentGrowth', { value: growth, enumerable: false })
  return totals
}

async function lookupWorkers(concurrency, items, lookup, budget, outcomes) {
  let next = 0
  const worker = async () => {
    while (!budget?.aborted && next < items.length) {
      try { await lookup(items[next++]) } catch (error) { if (!budget?.aborted) throw error }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  if (budget?.aborted) outcomes['time budget reached'] = true
}

export function discoveryCandidates(catalog, resolved, github, supplementary) {
  const known = new Set(catalog.plugins.map(plugin => {
    if (plugin.npm) return plugin.npm
    const target = githubTarget(plugin)
    return target && resolved[targetKey(target)]?.headManifest?.name
  }))
  const candidates = new Map()
  for (const repo of github) {
    const target = githubTarget(repo)
    if (!target) continue
    const { headManifest } = resolved[targetKey(target)] ?? {}
    if (headManifest?.bundle && !known.has(headManifest.name) && !candidates.has(headManifest.name)) {
      candidates.set(headManifest.name, { repo })
    }
  }
  for (const plugin of supplementary) {
    if (!known.has(plugin.name) && !candidates.has(plugin.name)) candidates.set(plugin.name, {})
  }
  return candidates
}

function missingPublicationTimes(catalog, npmLatest, times, previous) {
  const missing = new Map()
  for (const plugin of orderedPlugins(catalog)) {
    const name = plugin.npm
    const version = name && (npmLatest[name]?.version ?? plugin.version)
    if (!version || missing.has(name) || times.has(name + '@' + version)) continue
    const prior = previous.get(name)
    const verifiedAt = prior?.metadata?.sortKeys?.npm_released_at
    if (prior?.versions?.[0]?.version === version && Number.isSafeInteger(verifiedAt) && verifiedAt > 0) {
      times.set(name + '@' + version, verifiedAt)
    } else {
      missing.set(name, version)
    }
  }
  return missing
}

async function main(argv) {
  const out = argv[0]
  if (!out || out.startsWith('--')) throw new Error('usage: build-market-index.mjs <out.json> [--catalog <plugins.json>] [--report <report.json>] [--previous <index.json>]')
  const option = name => { const at = argv.indexOf(name); return at === -1 ? null : argv[at + 1] }
  const catalogPath = option('--catalog')
  const catalog = catalogPath === null
    ? await (async () => { const response = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(60_000) }); if (!response.ok) throw new Error(`catalog returned HTTP ${String(response.status)}`); return response.json() })()
    : JSON.parse(await readFile(catalogPath, 'utf8'))
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN
  const previousPath = option('--previous')
  const previous = previousPath ? new Map(JSON.parse(await readFile(previousPath, 'utf8')).plugins.map(plugin => [plugin.name, plugin])) : new Map()
  const [github, supplementary] = await Promise.all([
    token && catalogPath === null ? discoverGithub(token) : [],
    catalogPath === null ? discoverSupplement() : [],
  ])
  console.log('Resolving pinned Git sources and GitHub discovery candidates')
  const resolved = token ? await resolveGithub({ ...catalog, plugins: [...catalog.plugins, ...github] }, token) : {}
  const candidates = discoveryCandidates(catalog, resolved, github, supplementary)
  const preFilteredNpmPlugins = catalog.plugins.filter(plugin => {
    if (!plugin.npm) return false
    const target = githubTarget(plugin)
    return classifyCatalogEntry({
      name: plugin.npm,
      title: displayTitle(plugin.name) || plugin.npm,
      description: plugin.description,
      author: plugin.owner ?? '',
      repoOwner: target?.owner ?? '',
      repoSlug: target ? `${target.owner}/${target.repo}` : '',
      kind: 'npm',
      deprecated: plugin.deprecated,
      capabilityRedLines: plugin.capabilityRedLines,
    }) === null
  })
  const npmLookupCatalog = { ...catalog, plugins: preFilteredNpmPlugins }
  const statsCatalog = { ...catalog, plugins: [...preFilteredNpmPlugins, ...[...candidates.keys()].map(npm => ({ npm }))] }
  console.log('Refreshing npm releases and download statistics')
  const budget = AbortSignal.timeout(LOOKUP_BUDGET_MS)
  const registry = Promise.all([resolveNpm(npmLookupCatalog, fetch, 8, wait, budget), resolvePublicationTimes()])
    .then(async ([npmLatest, publicationTimes]) => {
      const missingDates = missingPublicationTimes(npmLookupCatalog, npmLatest, publicationTimes, previous)
      const discovery = await verifyDiscoveries(candidates, missingDates)
      for (const [key, date] of discovery.dates) publicationTimes.set(key, date)
      for (const [name, entry] of discovery.additions) {
        npmLatest[name] = entry.release
        publicationTimes.set(name + '@' + entry.release.version, entry.publishedAt)
      }
      return { npmLatest, publicationTimes, discovery }
    })
  const statsPhaseBudgetMs = Math.max(60_000, Math.floor(LOOKUP_BUDGET_MS / 2))
  const downloadStats = (async () => {
    const yearlyTotals = await resolveDownloadTotals(statsCatalog, fetch, Date.now(), wait, AbortSignal.timeout(statsPhaseBudgetMs))
    const weeklyTotals = await resolveDownloadTotals(statsCatalog, fetch, Date.now(), wait, AbortSignal.timeout(statsPhaseBudgetMs), 'week')
    return [yearlyTotals, weeklyTotals]
  })()
  const [{ npmLatest, publicationTimes, discovery }, [yearly, weekly]] = await Promise.all([
    registry,
    downloadStats,
  ])
  const extra = [...candidates.keys()].flatMap(name => discovery.additions.has(name) ? [discovery.additions.get(name).plugin] : [])
  if (token && extra.some(plugin => plugin.verifyRepo)) {
    const extraResolved = await resolveGithub({ plugins: extra.filter(plugin => plugin.verifyRepo) }, token)
    Object.assign(resolved, extraResolved)
  }
  const merged = { ...catalog, plugins: [...catalog.plugins, ...extra] }
  const { index, report } = buildIndex(merged, resolved, undefined, npmLatest, yearly, previous, weekly, publicationTimes)
  const fromGithub = [...discovery.additions.keys()].filter(name => candidates.get(name).repo).length
  report.discovery = { githubRepositories: github.length, candidates: candidates.size, fromGithub,
    fromSupplement: extra.length - fromGithub, exactDatesRecovered: discovery.dates.size, failedRegistryLookups: discovery.failures.size }
  report.catalogUpdated = catalog.updated ?? null
  Object.assign(report, { npmLookups: npmLatest.outcomes, yearlyLookups: yearly.outcomes, weeklyLookups: weekly.outcomes,
    weeklyEntries: index.plugins.filter(plugin => plugin.metadata.sortKeys.npm_weekly_downloads !== undefined).length,
    growthEntries: index.plugins.filter(plugin => plugin.metadata.sortKeys.recent_growth !== undefined).length,
    recentEntries: index.plugins.filter(plugin => plugin.metadata.labels?.includes('recent-update')).length })
  if (index.plugins.length < 1000) throw new Error(`refusing to write an index with only ${String(index.plugins.length)} plugins`)
  await writeFile(out, `${JSON.stringify(index)}\n`, 'utf8')
  const reportPath = option('--report')
  if (reportPath !== null) await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  console.log(JSON.stringify(report))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2))
