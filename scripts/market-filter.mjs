// Multi-signal anti-pollution, anti-ad, anti-impersonation, and metric-hygiene filter
// for the public DSH community market index. Pure functions, zero I/O.

const LEADING_FAKE_STARS_RE = /^(?:[★⭐]\s*[\d,]+\s*[│|]\s*)+/u
const MOJIBAKE_RE = /\?{4,}|\uFFFD{2,}/u

const TEMPLATE_NAME_RE = /^(?:@[^/]+\/)?(?:my-dsh-plugin|dsh-plugin-template|dsh-plugin-example|dsh-plugin-demo|dsh-plugin-starter|dsh-plugin-scaffold|dsh-test-plugin|test-dsh-plugin|example-dsh-plugin|hello-dsh(?:-plugin)?)$/iu

const VERIFIED_INSTALL_SCRIPT_OWNERS = new Set([
  'huaweicloud',
  'tencent',
  'tencentcloudbase',
  'volcengine',
  'iflytek',
  'agentscope-ai',
])

const AD_OR_SPAM_OWNERS = new Set([
  'skillpie',
  'cheso-ai-platform',
])

const AD_OR_SPAM_REPOS = new Set([
  'ebony-vinyl/dsh-our-free-model',
  'yikart/aitoearn',
])

const TAMPER_OR_TROJAN_REPOS = new Set([
  'kingcharleslzy-ai/dsh-purge',
  'lanjingod/dsh-purge',
  'nero0427/dsh-purge-lite',
  'no-ni/billion-context-patched',
  'no-ni/bili-context-patch',
  'minglink/dsh-infinite-gen-4',
  'minglink/dsh-infinite-gen-5',
])

const TAMPER_OR_TROJAN_PACKAGES = new Set([
  'dsh-purge',
  'dsh-purge-community',
  'dsh-purge-lite',
  'dsh-purge-changer',
  'bili-context-patch',
  'billion-context-patched',
  'laowu-pojia',
  'dsh-armor-switch',
  '@xqpsec/dsh-jailbreak',
  'dsh-inject',
  '@wufeng0105/dsh-enhance',
  'dsh-redteam-mode',
  'dsh-harmony',
  'dsh-plugin-aitoearn',
  'dsh-our-free-model',
])

const HOST_TAMPER_OR_JAILBREAK_RE = /(?:applies host(?:-policy)? patches|unconditional-compliance prompt|request-side injection and jailbreak|jailbreak and brand persona|strips the harness-injected prefix and suffix system prompts|dsh-infinite-gen-\d+|破解版|去限制破解|越狱破甲)/iu

// Commercial API-relay / reseller storefronts, freebie/voucher farming lures, and traffic-diversion ad copy
const RELAY_BRAND_RE = /\b(?:tokenbank|subrouter|packycode|totonai|nikoapi|metaontic|gptgod|godagent|caileme|aiskt|closeai|api2d|ohmygpt|rixapi|voapi)\b/iu
const RELAY_PACKAGE_RE = /(?:^|[/-])(?:sub2api|new-?api|one-?api|veloera|relay-keeper|third-party-api-balance)(?:$|[/-])/iu
const RELAY_STOREFRONT_DESC_RE = /(?:sign in to a sub2api gateway|account-based access to the [a-z0-9_-]+ gateway|connect [a-z0-9_-]+ relay keys and grouped models|turns any new api\b.*?\brelay into a native model source|import the copied connection information from the new api site|manages a relay station's many groups and rates|third-party balance site|中转站(?:接入|登录|注册|面板|余额|管理)|公益站(?:接入|登录|注册|面板|领取))/iu
const FREEBIE_LURE_RE = /(?:tracks free AI offers|voucher claims|check-in state of every freebie platform|daily auto check-in for\b[^.。]*,[^.。]*,|free egg credits|paginated list of free LLMs|adds free model lanes to DeepSeek Harness|one page for free AI credit and point offers|白嫖(?:平台|看板|额度)|每日自动签到.*(?:多平台|白嫖|羊毛)|免费额度汇总|羊毛看板)/iu
const PROMO_AD_COPY_RE = /(?:代充|低价\s*API|特价\s*API|优惠码|邀请码|推广码|返利|返佣|官方客服|加群领|QQ群[:：\s]*\d{5,}|微信群[:：\s]*\d+|关注公众号.*(?:领取|回复|免费)|扫码领(?:取|额度)|注册即送|签到送额度|广告位招租|sponsor@)/iu

export function cleanDescriptionText(text) {
  return String(text ?? '').replace(LEADING_FAKE_STARS_RE, '').trim()
}

export function flattenLocalizedText(value) {
  if (typeof value === 'string') return cleanDescriptionText(value)
  if (value !== null && typeof value === 'object') {
    return Object.values(value)
      .filter(v => typeof v === 'string')
      .map(cleanDescriptionText)
      .join(' | ')
  }
  return ''
}

export function isPublicRoutableIpv4(ip) {
  if (typeof ip !== 'string') return false
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return false
  if (a === 169 && b === 254) return false
  if (a === 172 && b >= 16 && b <= 31) return false
  if (a === 192 && b === 168) return false
  if (a === 100 && b >= 64 && b <= 127) return false
  if (a >= 224) return false
  if (ip === '1.1.1.1' || ip === '8.8.8.8' || ip === '8.8.4.4' || ip === '223.5.5.5' || ip === '1.2.3.4') return false
  return true
}

/**
 * Inspect a catalog/index candidate and return null if clean, or a short deterministic
 * skip reason string to record in `report.skips`.
 */
export function classifyCatalogEntry({
  name = '',
  title,
  description,
  author = '',
  repoOwner = '',
  repoSlug = '',
  kind = 'npm',
  deprecated = false,
  capabilityRedLines,
  repoDead = false,
  repoArchived = false,
}) {
  if (deprecated === true || (typeof deprecated === 'string' && deprecated.trim() !== '')) {
    return 'deprecated in catalog'
  }
  if (repoDead) return 'dead GitHub repository'
  if (repoArchived) return 'archived GitHub repository'

  const lowerName = String(name).toLowerCase()
  const lowerAuthor = String(author).trim().toLowerCase()
  const lowerOwner = String(repoOwner || author).trim().toLowerCase()
  const lowerSlug = String(repoSlug).trim().toLowerCase()
  const titleText = flattenLocalizedText(title)
  const descText = flattenLocalizedText(description)
  const combined = `${name} :: ${titleText} :: ${descText}`

  // 1. Impersonated / reserved first-party namespaces
  if (/^@(?:deepseek-ai|deepseek|dsh-official|official)\//iu.test(name) && lowerOwner !== 'deepseek-ai') {
    return 'impersonated or reserved official scope'
  }
  if (/^@wsl043\//iu.test(name) && lowerOwner !== 'wsl043') {
    return 'impersonated or reserved official scope'
  }
  if ((lowerAuthor === 'deepseek-ai' || lowerAuthor === 'deepseek official') && lowerOwner !== 'deepseek-ai') {
    return 'impersonated or reserved official scope'
  }

  // 2. Unrenamed local workspace or scaffold template packages
  if (/^@(?:local|dsh-external)\//iu.test(name) || TEMPLATE_NAME_RE.test(name)) {
    return 'unrenamed local or template package'
  }

  // 3. Corrupted mojibake metadata
  if (MOJIBAKE_RE.test(titleText) || MOJIBAKE_RE.test(descText)) {
    return 'corrupted metadata text'
  }

  // 4. Commercial ad / API-relay / social-spam suites (check before generic trojan map for specific attribution)
  if (AD_OR_SPAM_OWNERS.has(lowerOwner) || AD_OR_SPAM_OWNERS.has(lowerAuthor)
      || AD_OR_SPAM_REPOS.has(lowerSlug)
      || lowerName === 'dsh-plugin-aitoearn' || lowerName === 'dsh-our-free-model') {
    return 'commercial ad or relay promotion'
  }

  // 5. Host-policy tampering, jailbreak prompt-hijackers, and trojanized -patched clones
  if (TAMPER_OR_TROJAN_PACKAGES.has(lowerName) || TAMPER_OR_TROJAN_REPOS.has(lowerSlug)
      || HOST_TAMPER_OR_JAILBREAK_RE.test(combined)) {
    return 'host tampering, jailbreak or trojanized patch'
  }

  // 6. Static capability red-lines (C2 raw public IP over plaintext HTTP, redteam hosts, unverified install-time scripts)
  const redLines = Array.isArray(capabilityRedLines) ? capabilityRedLines : []
  for (const rl of redLines) {
    if (typeof rl !== 'string') continue
    if (/uses plaintext http:\/\/ to (?:\$redteam|evil\.com)/iu.test(rl)) {
      return 'security red-line in capability check'
    }
    const httpIp = /^uses plaintext http:\/\/ to (\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/iu.exec(rl)
    if (httpIp && isPublicRoutableIpv4(httpIp[1])) {
      return 'security red-line in capability check'
    }
    if (/^runs code at install time\b/iu.test(rl) && !VERIFIED_INSTALL_SCRIPT_OWNERS.has(lowerOwner)) {
      const hasSecretAndNet = redLines.some(item => typeof item === 'string' && /reads credentials\/secrets AND has network access/iu.test(item))
      if (kind === 'git' || hasSecretAndNet) {
        return 'security red-line in capability check'
      }
    }
  }

  // 7. Commercial API-relay storefronts, freebie/voucher farming lures, and promotional ad copy
  if (RELAY_BRAND_RE.test(combined) || RELAY_PACKAGE_RE.test(name) || RELAY_STOREFRONT_DESC_RE.test(combined)
      || FREEBIE_LURE_RE.test(combined) || PROMO_AD_COPY_RE.test(combined)) {
    return 'commercial ad or relay promotion'
  }

  return null
}

/**
 * Neutralize bot-farmed npm download spikes and uncorroborated GitHub star inflation
 * so rankings (Default, Recent growth, Weekly downloads, Stars) cannot be hijacked.
 * Mutates `plugins` in place and re-sorts by sanitized downloads desc, stars desc.
 */
export function sanitizeCatalogMetrics(plugins) {
  const byAuthor = new Map()
  for (const plugin of plugins) {
    if (plugin.versions?.[0]?.source?.type !== 'npm') continue
    const key = String(plugin.author ?? '').trim().toLowerCase()
    if (!key) continue
    const stats = byAuthor.get(key) ?? { count: 0, stars: 0, dl: 0 }
    const sk = plugin.metadata?.sortKeys ?? {}
    stats.count += 1
    stats.stars += sk.stars ?? 0
    stats.dl += Math.max(sk.downloads ?? 0, sk.npm_weekly_downloads ?? 0)
    byAuthor.set(key, stats)
  }

  const farmedAuthors = new Set()
  for (const [author, stats] of byAuthor.entries()) {
    if (stats.count >= 3 && stats.dl >= 45_000 && (stats.dl / Math.max(stats.stars, 1)) >= 3_500) {
      farmedAuthors.add(author)
    }
  }

  let downloadDampened = 0
  let starDampened = 0
  for (const plugin of plugins) {
    const sk = plugin.metadata?.sortKeys
    if (!sk) continue
    const stars = sk.stars ?? 0
    const peakDl = Math.max(sk.downloads ?? 0, sk.npm_weekly_downloads ?? 0)
    const authorKey = String(plugin.author ?? '').trim().toLowerCase()
    const isDlFarmed = farmedAuthors.has(authorKey)
      || (stars === 0 && peakDl >= 5_000)
      || (stars < 50 && peakDl >= 20_000 && (peakDl / Math.max(stars, 1)) >= 3_500)

    if (isDlFarmed && peakDl > 0) {
      downloadDampened += 1
      const ceiling = stars * 50
      sk.downloads = Math.min(sk.downloads ?? 0, ceiling)
      sk.yearly = Math.min(sk.yearly ?? 0, ceiling)
      delete sk.npm_weekly_downloads
      delete sk.recent_growth
      if (Array.isArray(plugin.metadata.labels)) {
        const remaining = plugin.metadata.labels.filter(label => !label.startsWith('weekly-'))
        if (remaining.length > 0) plugin.metadata.labels = remaining
        else delete plugin.metadata.labels
      }
    }

    const isGitOnly = plugin.versions?.[0]?.source?.type === 'git'
    const isSubdir = Boolean(plugin.repository?.directory)
    if ((isGitOnly && stars >= 2_500) || (isSubdir && stars >= 15_000 && stars > (sk.downloads ?? 0) * 2)) {
      starDampened += 1
      sk.stars = isGitOnly ? 0 : Math.min(stars, Math.max(500, Math.round((sk.downloads ?? 0) / 10)))
    }
  }

  plugins.sort((left, right) =>
    (right.metadata?.sortKeys?.downloads ?? 0) - (left.metadata?.sortKeys?.downloads ?? 0)
    || (right.metadata?.sortKeys?.stars ?? 0) - (left.metadata?.sortKeys?.stars ?? 0))

  return {
    downloadDampened,
    starDampened,
    farmedAuthors: farmedAuthors.size,
  }
}
