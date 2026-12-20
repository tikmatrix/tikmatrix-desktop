import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'

const products = ['TikMatrix', 'TikMatrix Pro', 'IgMatrix']
const networks = { tk: 'TikTok', ig: 'Instagram', th: 'Threads', yt: 'YouTube', fb: 'Facebook' }

// Keep internal build labels out of public URLs. Two modules can ship under
// the same host prefix, and platform-only builds can follow a full release.
export function releaseRecord(input, timestamp) {
  const { kind, app = 'All', platforms = 'all', modules = '', notes } = input
  const version = input.version.replace(/^v/, '')
  const script = ['script', 'ios-script'].includes(kind)
  const prefix = version.match(/^\d+\.\d+\.\d+/)?.[0]
    || (kind === 'ios-script' && input.minHostVersion?.replace(/^v/, ''))
  if (!prefix || (!script && prefix !== version) || (!script && !['client', 'apk'].includes(kind))) {
    throw new Error('Unsupported changelog version or component')
  }
  const tokens = modules.toLowerCase().split(/[:,]/).map(x => x.trim())
  const shared = tokens.some(x => ['all', 'common'].includes(x))
  const scoped = tokens.some(x => Object.hasOwn(networks, x)) && !shared
  const tags = Object.entries(networks).filter(([key, name]) =>
    (scoped && tokens.includes(key)) || new RegExp('\\b' + name + '\\b', 'i').test(notes)
  ).map(([, name]) => name)
  const brands = kind === 'client' && app !== 'All' ? [app]
    : script && scoped ? products.filter(x => x === 'TikMatrix Pro' ||
      tokens.includes(x === 'TikMatrix' ? 'tk' : 'ig')) : products
  const scope = [version, app, platforms, modules].join('|')
  const suffix = script || app !== 'All' || platforms !== 'all'
    ? '-' + createHash('sha256').update(scope).digest('hex').slice(0, 16) : ''
  return {
    kind, slug: prefix + suffix, version: prefix, brands, tags,
    platform: kind === 'ios-script' ? 'macos' : kind === 'apk' ? 'android' : platforms,
    min_host: script ? (input.minHostVersion || prefix).replace(/^v/, '') : '',
    ...(kind === 'script' && input.legacy ? { legacy_min_host: prefix } : {}),
    rollout: kind === 'client' ? Number(input.grayPercentage ?? 0) : null,
    notes: notes.replaceAll('\t', ' ').split(/\r?\n|\\n/).map(x => x.trim().replace(/^[-*•]\s+/, '')).filter(Boolean),
    published_at: Math.floor(Date.parse(timestamp) / 1000),
  }
}

export async function publishRecord(record, token, request = fetch, delay = sleep) {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await request('https://api.tikmatrix.com/ci/changelog', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
        body: JSON.stringify(record),
      })
      if (res.status === 204) return
      throw new Error('Changelog HTTP ' + res.status)
    } catch (error) {
      if (attempt === 3) throw error
      await delay(500 * attempt)
    }
  }
}
