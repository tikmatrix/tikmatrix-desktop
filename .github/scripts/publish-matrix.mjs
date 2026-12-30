import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { guardDownloads } from './matrix-resume.mjs'
import { query } from './desktop-query.mjs'
import { brands, retry } from './macos/common.mjs'
import { verifyUpdate } from './macos/release.mjs'

const origin = 'https://api.tikmatrix.com'
const suffix = {
  windows: 'x64_en-US.msi', updater: 'universal.app.tar.gz',
  mac: 'universal.dmg', linux: 'amd64.deb'
}

function download(url) {
  const max = url.endsWith('.sig') ? 8192 : 650_000_000
  return retry('Download ' + url, () => execFileSync('curl', [
    '-q', '--fail', '--silent', '--show-error', '--proto', '=https',
    '--connect-timeout', '15', '--max-time', '180', '--max-filesize', String(max), url
  ], { maxBuffer: max }))
}

// The global version applies to every updater entry. Even a single-OS repair
// must verify the other OS at that exact version before submitting either.
function checkBrand(app, version, pubkey, platforms, get) {
  const stem = brands.get(app) + '_' + version + '_'
  const url = kind => origin + '/front-api/release/desktop/' + app + '/' + version +
    '/' + encodeURIComponent(stem + suffix[kind])
  function signed(kind) {
    const link = url(kind)
    const signature = get(link + '.sig').toString('utf8').trim()
    const comment = verifyUpdate(pubkey, signature, get(link))
    assert.equal(comment.split('\t').at(-1), 'file:' + stem + suffix[kind], 'Signed filename mismatch')
    return { url: decodeURI(link), signature }
  }
  const downloads = {}
  let entries
  if (platforms !== 'linux') {
    const windows = signed('windows')
    const mac = signed('updater')
    const image = get(url('mac'))
    assert(image.length >= 512 && image.toString('ascii', image.length - 512, image.length - 508) === 'koly',
      'Invalid DMG for ' + app)
    if (platforms !== 'macos') downloads.windows = windows.url
    if (platforms !== 'windows') downloads.mac = decodeURI(url('mac'))
    entries = { 'windows-x86_64': windows, 'darwin-x86_64': mac, 'darwin-arm64': mac, 'darwin-aarch64': mac }
  }
  if (platforms === 'all' || platforms === 'linux') {
    const deb = get(url('linux'))
    const header = '!<arch>\ndebian-binary'
    assert.equal(deb.toString('ascii', 0, header.length), header, 'Invalid Debian package for ' + app)
    downloads.linux = decodeURI(url('linux'))
  }
  return { entries, downloads }
}

export function prepare(config, env, get = download) {
  const { version } = config
  const { BUILD_APPS: selected, PLATFORMS: platforms, NOTES: notes, GRAY: gray } = env
  assert.equal(typeof version, 'string')
  assert.match(version, /^\d+\.\d+\.\d+$/)
  assert(['all', 'macos', 'windows', 'linux'].includes(platforms))
  assert(selected === 'all' || brands.has(selected))
  assert.match(gray, /^(?:100|[1-9]?\d)$/)
  if (platforms !== 'linux') assert(notes?.trim(), 'Missing release notes')
  const apps = selected === 'all' ? [...brands.keys()] : [selected]
  const guard = guardDownloads(config, env, get)
  const plans = apps.map(app => {
    const { entries, downloads } = checkBrand(app, version, config.plugins.updater.pubkey, platforms, guard.read)
    const manifest = entries && {
      version: 'v' + version, notes, notes_i18n: { en: notes }, pub_date: new Date().toISOString(),
      force_update: false, gray_percentage: Number(gray), platforms: entries
    }
    return { app, manifest, downloads }
  })
  guard.finish()
  return plans
}

export function checkActive(plans, rows) {
  for (const { app, manifest } of plans) {
    if (!manifest) continue
    const active = rows.find(row => row.app === app)
    assert.equal(active?.version, manifest.version, app + ' version did not switch')
    for (const [target, expected] of Object.entries(manifest.platforms)) {
      const actual = active.platforms?.[target]
      assert(actual?.url === expected.url && actual.signature === expected.signature,
        app + ' has a different URL or signature for ' + target)
    }
  }
}

export async function confirm(plans, read = query, sleep = delay) {
  // Different API nodes can briefly return the previous cached document.
  // Repeat the read only. Do not replay a write or change rollout state.
  const waits = [5000, 15000, 30000, 60000]
  for (let attempt = 0; ; attempt++) {
    try {
      checkActive(plans, (await read('version_rollout_query')).items)
      return
    } catch (err) {
      if (attempt >= waits.length) throw err
      console.warn('Waiting for the published desktop manifests')
      await sleep(waits[attempt])
    }
  }
}

export async function publish(config, env, get, request = fetch, readback = confirm) {
  assert(env.API_KEY, 'Missing API key')
  if (env.PLATFORMS !== 'linux') assert(env.MCP_READONLY_BEARER_TOKEN, 'Missing rollout reader')
  // Finish all checks before the first write. A retry repeats the checks.
  const plans = prepare(config, env, get)
  for (const { app, manifest, downloads } of plans) {
    async function put(operation, body, headers = {}) {
      const response = await request(origin + '/ci/' + operation, {
        method: 'PUT', redirect: 'error', signal: AbortSignal.timeout(30000),
        headers: { 'Content-Type': 'text/plain', Authorization: 'Bearer ' + env.API_KEY, 'X-App': app, ...headers },
        body
      })
      assert(response.ok, app + ' ' + operation + ' failed with HTTP ' + response.status)
    }
    if (manifest) await put('update_version_info', JSON.stringify(manifest))
    for (const [platform, url] of Object.entries(downloads)) {
      await put('update_download_url', url, { 'X-Platform': platform })
    }
    console.log('Registered', app, config.version, Object.keys(downloads).join(', '))
  }
  if (plans.some(plan => plan.manifest)) await readback(plans)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , mode, path] = process.argv
  const config = JSON.parse(readFileSync(path, 'utf8'))
  if (mode === '--publish') await publish(config, process.env)
  else {
    assert.equal(mode, '--check')
    console.log(JSON.stringify(prepare(config, process.env), null, 2))
  }
}
