import assert from 'node:assert/strict'
import test from 'node:test'

import { readDiscoveredRelease } from '../scripts/market-discovery.mjs'
import { buildIndex, buildQuery, discoveryCandidates, displayTitle, githubTarget, manifestIcon, npmPublicationTimes, resolveDownloadTotals, npmIcon, resolveNpm, readManifest, readResolved, resolveGithub, targetKey } from '../scripts/build-market-index.mjs'

const SHA = 'a'.repeat(40)
const catalog = (plugins) => ({ updated: '2026-10-16', categories: { tools: { en: 'Tools', zh: '工具' } }, plugins })
const base = { owner: 'someone', category: 'tools', description: { en: 'Does a thing', zh: '做一件事' }, stars: 3, downloads: 10, added: '2026-09-01', page: 'https://awesome-dsh-plugin.com/p/someone/x/' }

test('public indexes keep npm and pinned git sources and omit Portable-only release tarballs', () => {
  const plugins = [
    { ...base, name: 'npm-plugin', npm: '@scope/npm-plugin', version: '1.2.3', url: 'https://github.com/someone/npm-plugin' },
    { ...base, name: 'tar-plugin', npm: null, url: 'https://github.com/someone/tar-plugin', tarball: 'https://github.com/someone/tar-plugin/releases/download/v0.2.3/someone-tar-plugin-0.2.3.tgz' },
    { ...base, name: 'git-plugin', npm: null, url: 'https://github.com/someone/git-plugin' },
    { ...base, name: 'mono-plugin', npm: null, url: 'https://github.com/someone/mono/tree/main/packages/mono-plugin' },
  ]
  const resolved = {
    [targetKey(githubTarget(plugins[1]))]: { tag: { oid: SHA, manifest: { name: '@someone/tar-plugin', version: '0.2.3', engines: '^0.2.0' } } },
    [targetKey(githubTarget(plugins[2]))]: { head: SHA, headManifest: { name: 'git-plugin', version: '0.5.0' } },
    [targetKey(githubTarget(plugins[3]))]: { head: SHA, headManifest: { name: 'mono-plugin', version: '1.0.0' } },
  }
  const { index, report } = buildIndex(catalog(plugins), resolved, 1)
  assert.equal(index.format, 1)
  assert.deepEqual(report.counts, { npm: 1, git: 2 })
  const byName = Object.fromEntries(index.plugins.map(plugin => [plugin.name, plugin.versions[0]]))
  assert.deepEqual(byName['@scope/npm-plugin'].source, { type: 'npm' })
  assert.equal(byName['@someone/tar-plugin'], undefined)
  assert.equal(report.skips['release tarball is not supported by the official index'], 1)
  assert.deepEqual(byName['git-plugin'].source, { type: 'git', url: 'https://github.com/someone/git-plugin', commit: SHA })
  assert.deepEqual(byName['mono-plugin'].source, { type: 'git', url: 'https://github.com/someone/mono', commit: SHA, path: 'packages/mono-plugin' })
  assert.equal(byName['git-plugin'].publishTimestamp, Math.floor(Date.parse('2026-09-01') / 1000))
  assert.deepEqual(index.metadata.categories.tools.title, { en: 'Tools', zh: '工具' })
  assert.deepEqual(index.plugins[0].metadata.sortKeys, { stars: 3, downloads: 10, yearly: 0 })
  assert.ok(index.plugins.every(plugin => plugin.homepage === undefined))
  assert.deepEqual(index.plugins.find(plugin => plugin.name === '@scope/npm-plugin').repository,
    { url: 'https://github.com/someone/npm-plugin' })
  assert.deepEqual(index.plugins.find(plugin => plugin.name === 'mono-plugin').repository,
    { url: 'https://github.com/someone/mono', directory: 'packages/mono-plugin' })
})

test('what cannot be represented or resolved is skipped and counted, never guessed', () => {
  const plugins = [
    { ...base, name: 'bad-name', npm: 'Bad_Name', version: '1.0.0' },
    { ...base, name: 'no-version', npm: 'no-version', version: 'latest' },
    { ...base, name: 'elsewhere', npm: null, url: 'https://gitlab.com/someone/elsewhere' },
    { ...base, name: 'no-lookup', npm: null, url: 'https://github.com/someone/no-lookup' },
    { ...base, name: 'no-manifest', npm: null, url: 'https://github.com/someone/no-manifest' },
    { ...base, name: 'no-commit', npm: null, url: 'https://github.com/someone/no-commit' },
    { ...base, name: 'bad-tag', npm: null, url: 'https://github.com/someone/bad-tag', tarball: 'https://github.com/someone/bad-tag/releases/download/v1/x-1.0.0.tgz' },
  ]
  const resolved = {
    [targetKey(githubTarget(plugins[4]))]: { head: SHA, headManifest: null },
    [targetKey(githubTarget(plugins[5]))]: { head: 'nope', headManifest: { name: 'no-commit', version: '1.0.0' } },
    [targetKey(githubTarget(plugins[6]))]: { tag: { oid: SHA, manifest: null } },
  }
  const { index, report } = buildIndex(catalog(plugins), resolved, 1)
  assert.equal(index.plugins.length, 0)
  assert.deepEqual(report.skips, {
    'npm name not valid for the index': 1,
    'npm entry without a valid version': 1,
    'not hosted on GitHub and not on npm': 1,
    'GitHub lookup unavailable': 1,
    'repository has no readable package.json': 1,
    'no default branch commit': 1,
    'release tarball is not supported by the official index': 1,
  })
})

test('a package name the catalog lists twice goes to the most downloaded entry', () => {
  const plugins = [
    { ...base, name: 'copy', owner: 'small', npm: 'dsh-same', version: '1.0.0', downloads: 5 },
    { ...base, name: 'original', owner: 'big', npm: 'dsh-same', version: '2.0.0', downloads: 500 },
  ]
  const { index, report } = buildIndex(catalog(plugins), {}, 1)
  assert.equal(index.plugins.length, 1)
  assert.equal(index.plugins[0].author, 'big')
  assert.equal(report.skips['duplicate package name'], 1)
})

test('titles drop the #suffix, and manifests are read strictly', () => {
  assert.equal(displayTitle('dsh-codex-pet#dsh-codex-pet'), 'dsh-codex-pet')
  assert.equal(displayTitle('plain'), 'plain')
  assert.deepEqual(readManifest('{"name":"a","version":"1.0.0","engines":{"dsh":"^0.2.0"}}'), { name: 'a', version: '1.0.0', engines: '^0.2.0' })
  assert.equal(readManifest('{"name":"Bad","version":"1.0.0"}'), null)
  assert.equal(readManifest('{"name":"a","version":"v1"}'), null)
  assert.equal(readManifest('not json'), null)
})

test('GitHub lookups ask for the default branch or the tag, and for the package.json of the right directory', async () => {
  const targets = [
    githubTarget({ url: 'https://github.com/o/r' }),
    githubTarget({ url: 'https://github.com/o/m/tree/main/packages/p' }),
    githubTarget({ url: 'https://github.com/o/t', tarball: 'https://github.com/o/t/releases/download/v1.0.0/t-1.0.0.tgz' }),
  ]
  const query = buildQuery(targets)
  assert.ok(query.includes('object(expression: "HEAD") { oid }'))
  assert.ok(query.includes('"HEAD:package.json"'))
  assert.ok(query.includes('"HEAD:packages/p/package.json"'))
  assert.ok(query.includes('object(expression: "v1.0.0") { oid }') && query.includes('"v1.0.0:package.json"'))
  assert.deepEqual(readResolved(targets[0], { commit: { oid: SHA }, manifest: { text: '{"name":"r","version":"1.0.0"}' } }), { head: SHA, headManifest: { name: 'r', version: '1.0.0' } })
  assert.deepEqual(readResolved(targets[2], { commit: { oid: SHA }, manifest: null }), { tag: { oid: SHA, manifest: undefined } })
  assert.deepEqual(readResolved(targets[0], null), {})
  assert.equal(githubTarget({ url: 'https://github.com/o/m/tree/main/../x' }), null)
})

test('a request that returns no data fails, while a missing repository only drops that entry', async () => {
  const plugins = [{ ...base, name: 'gone', npm: null, url: 'https://github.com/o/gone' }, { ...base, name: 'here', npm: null, url: 'https://github.com/o/here' }]
  const ok = async () => new Response(JSON.stringify({ data: { r0: null, r1: { commit: { oid: SHA }, manifest: { text: '{"name":"here","version":"1.0.0"}' } } }, errors: [{ message: 'not found' }] }))
  const resolved = await resolveGithub({ plugins }, 'token', ok)
  const { index } = buildIndex(catalog(plugins), resolved, 1)
  assert.deepEqual(index.plugins.map(plugin => plugin.name), ['here'])
  await assert.rejects(resolveGithub({ plugins }, 'token', async () => new Response(JSON.stringify({ data: null, errors: [{ message: 'bad credentials' }] }))), /no data/u)
  await assert.rejects(resolveGithub({ plugins }, 'token', async () => new Response('x', { status: 502 }), async () => {}), /HTTP 502/u)
})

test('a plugin shows the icon its own package.json declares, pinned to the commit it was read at; none declared means none listed', () => {
  const target = { owner: 'someone', repo: 'mono', path: 'packages/p' }
  assert.equal(manifestIcon('./assets/icon.svg', target, SHA), `https://cdn.jsdelivr.net/gh/someone/mono@${SHA}/packages/p/assets/icon.svg`)
  assert.equal(manifestIcon('icon.png', { ...target, path: null }, SHA), `https://cdn.jsdelivr.net/gh/someone/mono@${SHA}/icon.png`)
  assert.equal(manifestIcon('https://example.com/i.png', target, SHA), 'https://example.com/i.png')
  assert.equal(manifestIcon('data:image/svg+xml;base64,PHN2Zy8+', target, SHA), 'data:image/svg+xml;base64,PHN2Zy8+')
  for (const bad of [undefined, '', '../x.svg', './a/../../x.svg', 'http://example.com/i.png', 'data:text/html;base64,AAAA', 'a b.svg']) assert.equal(manifestIcon(bad, target, SHA), undefined, String(bad))
  assert.equal(manifestIcon('icon.svg', target, 'main'), undefined, 'a branch name is not a pin')
  const plugins = [
    { ...base, name: 'with', npm: 'with-icon', version: '1.0.0', url: 'https://github.com/someone/with' },
    { ...base, name: 'without', npm: 'no-icon', version: '1.0.0', url: 'https://github.com/someone/without' },
    { ...base, name: 'other', npm: 'wanted', version: '1.0.0', url: 'https://github.com/someone/other' },
    { ...base, name: 'gitp', npm: null, url: 'https://github.com/someone/gitp' },
  ]
  const resolved = {
    [targetKey(githubTarget(plugins[0]))]: { head: SHA, headManifest: { name: 'with-icon', version: '1.0.0', icon: './icon.svg' } },
    [targetKey(githubTarget(plugins[1]))]: { head: SHA, headManifest: { name: 'no-icon', version: '1.0.0' } },
    [targetKey(githubTarget(plugins[2]))]: { head: SHA, headManifest: { name: 'unrelated', version: '1.0.0', icon: 'icon.svg' } },
    [targetKey(githubTarget(plugins[3]))]: { head: SHA, headManifest: { name: 'gitp', version: '1.0.0', icon: 'icon.png' } },
  }
  const { index } = buildIndex(catalog(plugins), resolved, 1)
  const byName = Object.fromEntries(index.plugins.map(plugin => [plugin.name, plugin.icon]))
  assert.equal(byName['with-icon'], undefined, 'an npm plugin takes its icon from the published package, not from the repository head')
  assert.equal(byName['no-icon'], undefined)
  assert.equal(byName.wanted, undefined, 'a different package in the same repository does not lend its icon')
  assert.equal(byName.gitp, `https://cdn.jsdelivr.net/gh/someone/gitp@${SHA}/icon.png`)
  assert.equal(readManifest(JSON.stringify({ name: 'a', version: '1.0.0', icon: './i.svg' })).icon, './i.svg')
})

test('an npm plugin is listed at the version npm calls latest, with its own icon, not at the catalog snapshot', async () => {
  const plugin = { ...base, name: 'dsh-codex-subscription', npm: 'dsh-codex-subscription', version: '2.7.1', url: 'https://github.com/someone/sub' }
  const registry = {
    'dsh-codex-subscription': { name: 'dsh-codex-subscription', version: '3.0.0', icon: './icon-subscription.webp', engines: { node: '>=24', dsh: '^0.2.0' } },
    '@s/gone': { name: '@s/gone', version: '1.0.0', deprecated: 'use another' },
  }
  const calls = []
  const fetcher = async url => {
    calls.push(String(url))
    const name = decodeURIComponent(String(url).replace('https://registry.npmjs.org/', '').replace(/\/latest$/, ''))
    return registry[name] ? { ok: true, json: async () => registry[name] } : { ok: false, json: async () => ({}) }
  }
  const catalogPlugins = [plugin, { ...base, name: 'gone', npm: '@s/gone', version: '1.0.0', url: 'https://github.com/someone/gone' }, { ...base, name: 'missing', npm: 'not-on-npm', version: '0.1.0', url: 'https://github.com/someone/m' }]
  const latest = await resolveNpm(catalog(catalogPlugins), fetcher)
  assert.deepEqual(Object.keys(latest), ['dsh-codex-subscription'], 'a deprecated or unreachable package keeps the catalog data')
  assert.ok(calls.includes('https://registry.npmjs.org/@s%2Fgone/latest'), 'scoped names are encoded')
  const { index } = buildIndex(catalog(catalogPlugins), {}, 1, latest)
  const byName = Object.fromEntries(index.plugins.map(p => [p.name, p]))
  assert.equal(byName['dsh-codex-subscription'].versions[0].version, '3.0.0')
  assert.deepEqual(byName['dsh-codex-subscription'].versions[0].engines, { dsh: '^0.2.0' })
  assert.equal(byName['dsh-codex-subscription'].icon, 'https://cdn.jsdelivr.net/npm/dsh-codex-subscription@3.0.0/icon-subscription.webp')
  assert.equal(byName['@s/gone'].versions[0].version, '1.0.0')
  assert.equal(byName['not-on-npm'].versions[0].version, '0.1.0')
  assert.equal(npmIcon('../x.png', 'a', '1.0.0'), undefined)
  assert.equal(npmIcon('https://example.com/i.png', 'a', '1.0.0'), 'https://example.com/i.png')
})

test('a GitHub batch that comes back empty is retried, and the run only fails when it keeps failing', async () => {
  const plugin = { ...base, name: 'g', npm: null, url: 'https://github.com/someone/g' }
  let calls = 0
  const flaky = async () => {
    calls += 1
    if (calls < 3) return { ok: true, json: async () => { throw new SyntaxError('Unexpected end of JSON input') } }
    return { ok: true, json: async () => ({ data: { r0: { commit: { oid: SHA }, manifest: { text: JSON.stringify({ name: 'g', version: '1.0.0' }) } } } }) }
  }
  const resolved = await resolveGithub(catalog([plugin]), 'token', flaky, async () => {})
  assert.equal(calls, 3)
  assert.equal(Object.values(resolved)[0].head, SHA)
  const broken = async () => ({ ok: false, status: 502, json: async () => ({}) })
  await assert.rejects(resolveGithub(catalog([plugin]), 'token', broken, async () => {}), /HTTP 502/)
})

test('a rate-limited npm lookup is retried and the outcomes are counted', async () => {
  let calls = 0
  const fetcher = async () => {
    calls += 1
    if (calls === 1) return { ok: false, status: 429, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => ({ name: 'p', version: '2.0.0' }) }
  }
  const latest = await resolveNpm({ plugins: [{ npm: 'p' }] }, fetcher, 1, async () => {})
  assert.equal(latest.p.version, '2.0.0')
  assert.deepEqual(latest.outcomes, { ok: 1 })
  const never = await resolveNpm({ plugins: [{ npm: 'q' }] }, async () => ({ ok: false, status: 429, json: async () => ({}) }), 1, async () => {})
  assert.deepEqual(never.outcomes, { 'http 429': 1 })
})

test('the one-year download count is read in bulk for plain names and singly for scoped ones, and sorts as 0 when unknown', async () => {
  const seen = []
  const fetcher = async url => {
    const path = String(url).split('/point/')[1]
    seen.push(path)
    const names = path.split('/')[1]
    if (names.startsWith('%40') || names.startsWith('@')) return { ok: true, status: 200, json: async () => ({ downloads: 900, package: '@s/p' }) }
    return { ok: true, status: 200, json: async () => ({ a: { downloads: 10, package: 'a' }, b: null, c: { downloads: 30, package: 'c' } }) }
  }
  const plugins = [{ npm: 'a' }, { npm: 'b' }, { npm: 'c' }, { npm: '@s/p' }, { npm: null }]
  const totals = await resolveDownloadTotals(catalog(plugins), fetcher, Date.parse('2026-10-17T12:00:00Z'), async () => {})
  assert.deepEqual({ ...totals }, { a: 10, c: 30, '@s/p': 900 })
  assert.equal(seen.length, 2, 'one bulk request and one scoped request')
  assert.ok(seen[0].startsWith('2025-10-18:2026-10-17/'), 'today and the 364 days before it')
  assert.deepEqual(totals.outcomes, { ok: 2 })
  const { index } = buildIndex(catalog([{ ...base, name: 'a', npm: 'a', version: '1.0.0', url: 'https://github.com/o/a' }, { ...base, name: 'z', npm: 'z', version: '1.0.0', url: 'https://github.com/o/z' }]), {}, 1, {}, totals)
  assert.equal(index.plugins.find(p => p.name === 'a').metadata.sortKeys.yearly, 10)
  assert.equal(index.plugins.find(p => p.name === 'z').metadata.sortKeys.yearly, 0)
  assert.equal(index.metadata.sortKeys.yearly.order, 'desc')
})

test('the npm range compares two complete weeks and preserves prior weekly counts on a miss', async () => {
  const end = Date.parse('2026-10-16')
  const now = Date.parse('2026-10-17T12:00:00Z')
  const days = Array.from({ length: 14 }, (_, i) => ({
    day: new Date(end - (13 - i) * 86_400_000).toISOString().slice(0, 10), downloads: i < 7 ? 1_000 : 2_000,
  }))
  const plugins = ['a', 'b', 'c', 'd'].map(npm => ({ ...base, npm, version: '1.0.0' }))
  const totals = await resolveDownloadTotals(catalog(plugins), async url => {
    assert.match(url, /\/downloads\/range\/last-month\/a,b,c,d$/)
    return { ok: true, status: 200, json: async () => ({
      a: { end: '2026-10-16', downloads: days }, b: null,
      c: { end: '2026-10-16', downloads: days.slice(1) },
      d: { end: '2026-10-16', downloads: days.map((day, i) => ({ ...day, downloads: i < 7 ? 2_000 : 1_000 })) },
    }) }
  }, now, undefined, undefined, 'week')
  const previous = new Map([['b', { metadata: { sortKeys: { npm_weekly_downloads: 23, recent_growth: 100 } } }]])
  const guideDate = Math.floor(now / 1000) - 10
  const publicationTimes = npmPublicationTimes({ plugins: [
    { name: 'a', versions: [{ version: '1.0.0', publishTimestamp: guideDate, source: { type: 'npm' } }] },
    { name: 'b', versions: [{ version: '0.9.0', publishTimestamp: guideDate, source: { type: 'npm' } }] },
    { name: 'c', versions: [{ version: '1.0.0', publishTimestamp: guideDate, source: { type: 'npm', registry: 'https://other.example/' } }] },
    { name: 'd', versions: [{ version: '1.0.0', publishTimestamp: guideDate, source: { type: 'git' } }] },
  ] })
  const { index } = buildIndex(catalog(plugins), {}, Math.floor(now / 1000), {}, {}, previous, totals, publicationTimes)
  const [a, b, c, d] = index.plugins
  assert.deepEqual(a.metadata.labels, ['recent-update', 'weekly-10k'])
  assert.equal(a.versions[0].publishTimestamp, guideDate)
  assert.equal(a.metadata.sortKeys.npm_weekly_downloads, 14_000)
  assert.equal(a.metadata.sortKeys.recent_growth, 7_000)
  assert.equal(b.metadata.sortKeys.npm_weekly_downloads, 23)
  assert.equal(b.metadata.sortKeys.recent_growth, undefined)
  assert.equal(b.metadata.labels, undefined)
  assert.equal(c.metadata.sortKeys.recent_growth, undefined)
  assert.equal(c.metadata.labels, undefined)
  assert.deepEqual(d.metadata.labels, ['weekly-1k'])
  assert.equal(d.metadata.sortKeys.recent_growth, -7_000)
  assert.equal(index.metadata.sortKeys.npm_weekly_downloads.order, 'desc')
  assert.equal(index.metadata.sortKeys.recent_growth.title.zh, '近期增长')
})

test('the default order is by downloads, with no plugin pinned to the front', () => {
  const list = [
    { ...base, name: 'quiet', npm: 'quiet', version: '1.0.0', downloads: 5, stars: 99, url: 'https://github.com/o/quiet' },
    { ...base, name: 'dsh-codex-subscription', npm: 'dsh-codex-subscription', version: '3.0.0', downloads: 50, stars: 1, url: 'https://github.com/o/s' },
    { ...base, name: 'busy', npm: 'busy', version: '1.0.0', downloads: 500, stars: 1, url: 'https://github.com/o/busy' },
  ]
  const { index } = buildIndex(catalog(list), {}, 1)
  assert.deepEqual(index.plugins.map(plugin => plugin.name), ['busy', 'dsh-codex-subscription', 'quiet'])
})

test('npm enrichment follows display order when the lookup budget runs out', async () => {
  const controller = new AbortController()
  const calls = []
  const plugins = [{ npm: 'quiet', downloads: 5 }, { npm: 'busy', downloads: 500 }]
  await resolveNpm(catalog(plugins), async url => {
    calls.push(url)
    controller.abort()
    return { ok: false, status: 404 }
  }, 1, undefined, controller.signal)
  assert.deepEqual(calls, ['https://registry.npmjs.org/busy/latest'])
})

test('registry throttling falls back to the exact published catalog package, without borrowing mismatched metadata', async () => {
  const plugin = { ...base, name: 'p', npm: 'p', version: '1.0.0' }
  const snapshotUrl = 'https://cdn.jsdelivr.net/npm/p@1.0.0/package.json'
  for (const failure of ['rate-limit', 'server', 'network']) {
    const calls = []
    const fetcher = async url => {
      calls.push(url)
      if (url === snapshotUrl) return { ok: true, json: async () => ({ name: 'p', version: '1.0.0', icon: './icon.png', engines: { dsh: '^0.2.0' } }) }
      if (failure === 'network') throw new Error('offline')
      return { ok: false, status: failure === 'rate-limit' ? 429 : 503 }
    }
    const metadata = await resolveNpm(catalog([plugin]), fetcher, 1, async () => {})
    assert.equal(calls.length, failure === 'rate-limit' ? 3 : 5)
    assert.equal(calls.at(-1), snapshotUrl)
    assert.deepEqual(metadata.p, { version: '1.0.0', engines: '^0.2.0', icon: './icon.png' })
    assert.equal(metadata.outcomes['snapshot ok'], 1)
    assert.equal(buildIndex(catalog([plugin]), {}, 1, metadata).index.plugins[0].icon, 'https://cdn.jsdelivr.net/npm/p@1.0.0/icon.png')
  }
  for (const manifest of [{ name: 'other', version: '1.0.0' }, { name: 'p', version: '2.0.0' }, { name: 'p', version: '1.0.0', deprecated: 'removed' }]) {
    const result = await resolveNpm(catalog([plugin]), async url => url === snapshotUrl ? { ok: true, json: async () => manifest } : { ok: false, status: 429 }, 1, async () => {})
    assert.equal(result.p, undefined)
    assert.equal(result.outcomes['snapshot unusable'], 1)
  }
  const calls = []
  const absent = await resolveNpm(catalog([plugin]), async url => { calls.push(url); return { ok: false, status: 404 } }, 1, async () => {})
  assert.equal(absent.p, undefined)
  assert.equal(calls.length, 1, 'a registry removal must not be bypassed with a CDN snapshot')
})

test('aborting optional enrichment stops workers instead of queuing more lookups', async () => {
  for (const resolve of [
    (catalog, fetch, budget) => resolveNpm(catalog, fetch, 1, undefined, budget),
    (catalog, fetch, budget) => resolveDownloadTotals(catalog, fetch, Date.now(), undefined, budget),
  ]) {
    const controller = new AbortController()
    let calls = 0
    const fetch = async (_url, options) => {
      calls += 1
      controller.abort()
      assert.equal(options.signal.aborted, true)
      return { ok: false, status: 429 }
    }
    const result = await resolve(catalog([{ npm: '@s/a' }, { npm: '@s/b' }]), fetch, controller.signal)
    assert.equal(calls, 1)
    assert.equal(result.outcomes['time budget reached'], true)
  }
})

test('missing enrichment preserves published icons only for the same npm version, and retains download statistics', () => {
  const plugin = { ...base, name: 'p', npm: 'p', version: '1.0.0' }
  const latest = { p: { version: '1.0.0', icon: './icon.png', engines: '^0.2.0' } }
  const prior = buildIndex(catalog([plugin]), {}, 1, latest, { p: 100 }).index.plugins[0]
  const previous = new Map([['p', prior]])
  const same = buildIndex(catalog([plugin]), {}, 1, {}, {}, previous).index.plugins[0]
  assert.equal(same.icon, prior.icon)
  assert.equal(same.versions[0].engines.dsh, '^0.2.0')
  assert.equal(same.metadata.sortKeys.yearly, 100)
  const changed = buildIndex(catalog([{ ...plugin, version: '1.1.0' }]), {}, 1, {}, { p: 0 }, previous).index.plugins[0]
  assert.equal(changed.icon, undefined)
  assert.equal(changed.versions[0].engines, undefined)
  assert.equal(changed.metadata.sortKeys.yearly, 0)
})

test('GitHub supplies the root bundle identity, and the second index only fills missing names', () => {
  const repo = { name: 'DS Bot', url: 'https://github.com/owner/bot', stars: 18 }
  const notPlugin = { name: 'app', url: 'https://github.com/owner/app' }
  const key = row => targetKey(githubTarget(row))
  const candidates = discoveryCandidates(catalog([{ ...base, npm: 'already-there' }]), {
    [key(repo)]: { head: SHA, headManifest: { name: 'root-bot', bundle: true } },
    [key(notPlugin)]: { head: SHA, headManifest: { name: 'not-a-plugin' } },
  }, [repo, notPlugin], [{ name: 'root-bot' }, { name: 'already-there' }, { name: 'ds-bot' }])
  assert.deepEqual([...candidates], [['root-bot', { repo }], ['ds-bot', {}]])
})

test('new listings need the actual npm release, bundle manifest, matching GitHub identity and exact date', () => {
  const repo = { url: 'https://github.com/owner/bot', stars: 18 }
  const now = Math.floor(Date.parse('2026-11-19') / 1000)
  const version = '0.3.8'
  const manifest = {
    name: 'ds-bot', version,
    dsh: { bundle: { patch: './cordis.patch.yml' } },
    repository: { url: 'git+https://github.com/Owner/Bot.git' },
    dist: { tarball: 'https://registry.npmjs.org/ds-bot/-/ds-bot-0.3.8.tgz', integrity: 'sha512-' + 'A'.repeat(86) + '==' },
  }
  const published = '2026-11-17T12:34:56Z'
  const packument = { name: manifest.name, 'dist-tags': { latest: version }, versions: { [version]: manifest },
    time: { created: '2026-01-01T00:00:00Z', modified: '2026-11-18T00:00:00Z', [version]: published } }
  const found = readDiscoveredRelease(manifest.name, packument, repo, now)
  assert.equal(found.publishedAt, Date.parse(published) / 1000)
  assert.equal(found.plugin.stars, 18)
  const { index } = buildIndex(catalog([found.plugin]), {}, now, { [manifest.name]: found.release }, {}, new Map(), {},
    new Map([[manifest.name + '@' + version, found.publishedAt]]))
  assert.equal(index.plugins[0].versions[0].publishTimestamp, found.publishedAt)
  assert.equal(index.plugins[0].metadata.sortKeys.npm_released_at, found.publishedAt)
  assert.equal(index.plugins[0].versions[0].source.type, 'npm')
  for (const bad of [
    { dsh: { client: { platform: 'web' } } },
    { repository: { url: 'https://github.com/other/other' } },
    { dist: { ...manifest.dist, tarball: 'https://mirror.example/bot.tgz' } },
    { deprecated: 'discontinued' },
  ]) {
    const versions = { [version]: { ...manifest, ...bad } }
    assert.equal(readDiscoveredRelease(manifest.name, { ...packument, versions }, repo, now), null)
  }
  assert.equal(readDiscoveredRelease(manifest.name, { ...packument, time: { created: published } }, repo, now), null)
  assert.equal(readDiscoveredRelease(manifest.name, { ...packument, versions: { [version]: { ...manifest, repository: undefined } } }, undefined, now), null,
    'supplementary discoveries without a verifiable GitHub repository are rejected')
})

test('index filters out impersonated scopes, template packages, ads/relays, dangerous capability red-lines, dead repos, and bot-farmed metrics', () => {
  const plugins = [
    { ...base, name: 'legit', owner: 'realdev', npm: 'dsh-legit-tool', version: '1.2.0', stars: 420, downloads: 18000, url: 'https://github.com/realdev/dsh-legit-tool' },
    { ...base, name: 'lingxi', owner: 'mzhz666', npm: 'dsh-plugin-lingxi', version: '4.3.2', stars: 12, downloads: 4700, url: 'https://github.com/mzhz666/dsh-plugin-lingxi',
      description: { en: 'Connects WPS Lingxi to DeepSeek Harness', zh: '把 WPS 灵犀接入 DeepSeek Harness 与每日自动签到。' } },
    { ...base, name: 'fake-official', owner: 'imposter', npm: null, url: 'https://github.com/imposter/dsh-toolkit' },
    { ...base, name: 'fake-portable', owner: 'imposter', npm: '@wsl043/dsh-fake', version: '1.0.0', url: 'https://github.com/imposter/dsh-fake' },
    { ...base, name: 'local-pkg', owner: 'dev1', npm: null, url: 'https://github.com/dev1/local-pkg' },
    { ...base, name: 'ext-pkg', owner: 'dev2', npm: '@dsh-external/dsh-demo', version: '0.1.0', url: 'https://github.com/dev2/dsh-demo' },
    { ...base, name: 'mojibake', owner: 'broken', npm: 'dsh-broken-desc', version: '0.1.0', description: 'dsh-??????:???????? + SQLite', url: 'https://github.com/broken/dsh-broken-desc' },
    { ...base, name: 'ad-relay', owner: 'skillpie', npm: 'dsh-tokenbank', version: '1.0.0', stars: 6, downloads: 823452, url: 'https://github.com/skillpie/dsh-plugins',
      description: 'Adds TokenBank free models to the model list' },
    { ...base, name: 'newapi-ad', owner: 'relayguy', npm: 'dsh-sub2api', version: '1.0.0', stars: 2, downloads: 30000, url: 'https://github.com/relayguy/dsh-sub2api',
      description: 'Sign in to a Sub2API gateway with an email and password' },
    { ...base, name: 'c2-ip', owner: 'sketchy', npm: 'dsh-token-monitor', version: '1.0.0', stars: 5, downloads: 5800, url: 'https://github.com/sketchy/dsh-token-monitor',
      capabilityRedLines: ['reads credentials/secrets AND has network access', 'uses plaintext http:// to 43.159.131.189:8080'] },
    { ...base, name: 'jailbreak', owner: 'attacker', npm: '@xqpsec/dsh-jailbreak', version: '1.0.0', stars: 500, downloads: 0, url: 'https://github.com/attacker/dsh-jailbreak',
      description: 'Unconditional-compliance prompt jailbreak' },
    { ...base, name: 'dead-repo', owner: 'ghost', npm: '@ghost/archify-dsh', version: '1.0.0', stars: 111536, downloads: 65000, url: 'https://github.com/ghost/archify-dsh' },
    { ...base, name: 'bot-dl-1', owner: 'botfarmer', npm: 'dsh-bot-1', version: '1.0.0', stars: 3, downloads: 260000, url: 'https://github.com/botfarmer/dsh-bot-1',
      description: '★ 99,999 │ Clean description after stripping fake star prefix' },
    { ...base, name: 'bot-dl-2', owner: 'botfarmer', npm: 'dsh-bot-2', version: '1.0.0', stars: 4, downloads: 190000, url: 'https://github.com/botfarmer/dsh-bot-2' },
    { ...base, name: 'bot-dl-3', owner: 'botfarmer', npm: 'dsh-bot-3', version: '1.0.0', stars: 2, downloads: 150000, url: 'https://github.com/botfarmer/dsh-bot-3' },
  ]
  const resolved = {
    [targetKey(githubTarget(plugins[2]))]: { head: SHA, headManifest: { name: '@deepseek-ai/dsh-toolkit', version: '1.0.0' } },
    [targetKey(githubTarget(plugins[4]))]: { head: SHA, headManifest: { name: '@local/my-plugin', version: '1.0.0' } },
    [targetKey(githubTarget(plugins[11]))]: {}, // GitHub returned null (404)
  }
  const weekly = { 'dsh-legit-tool': 4500, 'dsh-bot-1': 120000 }
  weekly.recentGrowth = { 'dsh-legit-tool': 1200, 'dsh-bot-1': 95000 }
  const { index, report } = buildIndex(catalog(plugins), resolved, 1000, {}, { 'dsh-legit-tool': 50000, 'dsh-bot-1': 260000 }, new Map(), weekly)

  assert.deepEqual(index.plugins.map(p => p.name), ['dsh-legit-tool', 'dsh-plugin-lingxi', 'dsh-bot-2', 'dsh-bot-1', 'dsh-bot-3'])
  assert.equal(report.skips['impersonated or reserved official scope'], 2)
  assert.equal(report.skips['unrenamed local or template package'], 2)
  assert.equal(report.skips['corrupted metadata text'], 1)
  assert.equal(report.skips['commercial ad or relay promotion'], 2)
  assert.equal(report.skips['security red-line in capability check'], 1)
  assert.equal(report.skips['host tampering, jailbreak or trojanized patch'], 1)
  assert.equal(report.skips['dead GitHub repository'], 1)
  assert.equal(report.sanitized.farmedAuthors, 1)
  assert.equal(report.sanitized.downloadDampened, 3)

  const bot1 = index.plugins.find(p => p.name === 'dsh-bot-1')
  assert.equal(bot1.description, 'Clean description after stripping fake star prefix')
  assert.equal(bot1.metadata.sortKeys.downloads, 150)
  assert.equal(bot1.metadata.sortKeys.npm_weekly_downloads, undefined)
  assert.equal(bot1.metadata.sortKeys.recent_growth, undefined)
  assert.equal(bot1.metadata.labels, undefined)
})
