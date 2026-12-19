import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const apps = ['tikmatrix', 'igmatrix', 'tikmatrix.pro', 'videomagic', 'maskmatrix']
const version = /^\d+\.\d+\.\d+$/
const desktopPrefix = 'desktop/'
const apkPrefix = 'apk/'
const ocrPrefix = 'ocr/'
const ocrPlatforms = ['windows', 'mac-arm', 'linux']
const bucket = 'matrix'
const maxDeletePerRun = 500

function extractKey(raw) {
  const url = new URL(raw)
  const path = decodeURIComponent(url.pathname)
  const base = url.origin === 'https://r2.niostack.com' ? '/' : '/front-api/release/'
  assert(['https://api.tikmatrix.com', 'https://r2.niostack.com'].includes(url.origin))
  assert(path.startsWith(base))
  return path.slice(base.length)
}

function capGroups(groups) {
  groups.sort((a, b) => a.latest - b.latest)
  let budget = maxDeletePerRun
  return groups.filter(g => {
    if (g.files.length > budget) return false
    budget -= g.files.length
    return true
  })
}

export function plan(objects, rollout, downloads, libs) {
  assert.deepEqual([...rollout.nodes].sort(), ['dublin', 'sgp', 'us'])
  assert.deepEqual(rollout.failedNodes, [])
  assert.deepEqual(rollout.truncatedNodes, [])
  assert.deepEqual(rollout.items.map(x => x.app).sort(), [...apps].sort())
  for (const list of [downloads, libs]) {
    assert(list.items.length && list.items.length === list.total)
  }

  const groups = new Map()
  const keys = new Set(objects.map(x => x.Key))
  assert.equal(keys.size, objects.length)
  for (const obj of objects) {
    const [root, app, v, file, ...extra] = obj.Key.split('/')
    if (root !== 'desktop' || !apps.includes(app) || !version.test(v)) continue
    const dir = [root, app, v].join('/')
    const group = groups.get(dir) ?? { dir, app, v, files: [], latest: 0, safe: true }
    // Leave unexpected files and their entire release alone.
    const valid = !extra.length && /^(?:[\w. -]+\.(?:msi|exe|deb|dmg|zip|tar\.gz)(?:\.sig)?|icon\.icns|bundle_dmg\.sh|SHA256SUMS-[\w-]+\.txt)$/.test(file)
    const modified = Date.parse(obj.LastModified)
    assert(Number.isFinite(modified))
    group.latest = Math.max(group.latest, modified)
    if (!valid) group.safe = false
    group.files.push(obj)
    groups.set(dir, group)
  }

  const keep = new Set()
  // During a rollout, individual platforms may still use the previous version.
  function protect(raw, required) {
    const key = extractKey(raw)
    if (!required && !key.startsWith(desktopPrefix)) return
    assert(key.startsWith(desktopPrefix) && keys.has(key), 'Unresolved desktop URL')
    keep.add(key.split('/').slice(0, 3).join('/'))
  }
  for (const item of downloads.items) protect(item.downloadUrl, true)
  for (const item of libs.items) protect(item.downloadUrl, false)

  for (const row of rollout.items) {
    const app = row.app
    const releases = [...groups.values()].filter(g => g.app === app)
      .sort((a, b) => b.v.localeCompare(a.v, 'en', { numeric: true }))
    for (const g of releases.slice(0, 5)) keep.add(g.dir)
    const platforms = downloads.items.filter(x => x.app === app).map(x => x.platform)
    for (const p of app === 'maskmatrix' ? ['mac', 'windows'] : ['mac', 'windows', 'linux']) {
      assert(platforms.includes(p))
    }
    assert(row.versionBreakdown24h && typeof row.versionBreakdown24h === 'object')
    assert(Number.isInteger(row.activeMachines24h) && row.activeMachines24h >= 0)
    assert(!row.activeMachines24h || Object.keys(row.versionBreakdown24h).length)
    assert(Object.hasOwn(row, 'stable_release'))
    assert(row.stable_release || row.gray_percentage === 100)
    for (const release of [row, row.stable_release].filter(Boolean)) {
      const v = release.version.replace(/^v/, '')
      assert(version.test(v) && groups.has(desktopPrefix + app + '/' + v))
      keep.add(desktopPrefix + app + '/' + v)
      const targets = Object.values(release.platforms)
      assert(targets.length)
      for (const target of targets) protect(target.url, true)
    }
    for (const v of Object.keys(row.versionBreakdown24h)) {
      keep.add(desktopPrefix + app + '/' + v.replace(/^v/, ''))
    }
  }
  const unused = [...groups.values()].filter(g => g.safe && !keep.has(g.dir))
  return capGroups(unused)
}

export function planAssets(apkObjects, ocrObjects, libs) {
  assert(libs.items.length && libs.items.length === libs.total)

  const allObjects = [...apkObjects, ...ocrObjects]
  const keys = new Set(allObjects.map(x => x.Key))
  assert.equal(keys.size, allObjects.length)

  const apkGroups = new Map()
  for (const obj of apkObjects) {
    const [root, v, file, ...extra] = obj.Key.split('/')
    if (root !== 'apk' || !v || !file) continue
    const dir = [root, v].join('/')
    const group = apkGroups.get(dir) ?? { dir, kind: 'apk', v, files: [], latest: 0, safe: true }
    const valid = !extra.length && /^com\.github\.tikmatrix(?:\.test)?\.apk$/.test(file)
    const modified = Date.parse(obj.LastModified)
    assert(Number.isFinite(modified))
    group.latest = Math.max(group.latest, modified)
    if (!valid) group.safe = false
    group.files.push(obj)
    apkGroups.set(dir, group)
  }

  const ocrGroups = new Map()
  for (const obj of ocrObjects) {
    const [root, platform, v, file, ...extra] = obj.Key.split('/')
    if (root !== 'ocr' || !ocrPlatforms.includes(platform) || !v || !file) continue
    const dir = [root, platform, v].join('/')
    const group = ocrGroups.get(dir) ?? { dir, kind: 'ocr', platform, v, files: [], latest: 0, safe: true }
    const valid = !extra.length && file === `ocr-${platform}.zip`
    const modified = Date.parse(obj.LastModified)
    assert(Number.isFinite(modified))
    group.latest = Math.max(group.latest, modified)
    if (!valid) group.safe = false
    group.files.push(obj)
    ocrGroups.set(dir, group)
  }

  const keep = new Set()
  for (const item of libs.items) {
    const key = extractKey(item.downloadUrl)
    if (key.startsWith(apkPrefix)) {
      assert(keys.has(key), `Unresolved apk URL: ${key}`)
      keep.add(key.split('/').slice(0, 2).join('/'))
    } else if (key.startsWith(ocrPrefix)) {
      assert(keys.has(key), `Unresolved ocr URL: ${key}`)
      keep.add(key.split('/').slice(0, 3).join('/'))
    }
  }

  // Always keep the newest APK directory (protects in-progress publish before manifest update).
  const apkNewest = [...apkGroups.values()].sort((a, b) => b.latest - a.latest)[0]
  if (apkNewest) keep.add(apkNewest.dir)

  // Always keep the newest OCR archive per platform.
  for (const platform of ocrPlatforms) {
    const newest = [...ocrGroups.values()]
      .filter(g => g.platform === platform)
      .sort((a, b) => b.latest - a.latest)[0]
    if (newest) keep.add(newest.dir)
  }

  const unused = [
    ...[...apkGroups.values()].filter(g => g.safe && !keep.has(g.dir)),
    ...[...ocrGroups.values()].filter(g => g.safe && !keep.has(g.dir))
  ]
  return unused
}

async function query(name, args = {}) {
  const response = await fetch('https://mcp.niostack.com/mcp', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'User-Agent': 'tikmatrix-retention/1.0',
      Authorization: 'Bearer ' + process.env.MCP_READONLY_BEARER_TOKEN
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args } })
  })
  assert(response.ok, name + ' HTTP ' + response.status)
  const { result } = await response.json()
  assert(result && !result.isError, name + ' failed')
  return result.structuredContent ?? JSON.parse(result.content.find(x => x.type === 'text').text)
}

function s3(command, ...args) {
  const account = process.env.R2_ACCOUNT_ID
  assert(/^[a-f0-9]{32}$/.test(account))
  return JSON.parse(execFileSync('aws', ['s3api', command, '--bucket', bucket,
    '--endpoint-url', 'https://' + account + '.r2.cloudflarestorage.com',
    '--region', 'auto', '--output', 'json', ...args], { maxBuffer: 32 * 1024 * 1024 }))
}

export function listAll(prefix, storage = s3) {
  const items = []
  let token
  while (true) {
    const args = ['--prefix', prefix]
    if (token) args.push('--continuation-token', token)
    const page = storage('list-objects-v2', ...args)
    items.push(...(page.Contents ?? []))
    if (!page.IsTruncated) break
    assert(page.NextContinuationToken, 'Missing NextContinuationToken on truncated listing')
    token = page.NextContinuationToken
  }
  return items
}

async function scan() {
  const [desktopObjects, apkObjects, ocrObjects, rollout, downloads, libs] = await Promise.all([
    listAll(desktopPrefix),
    listAll(apkPrefix),
    listAll(ocrPrefix),
    query('version_rollout_query'),
    query('download_urls_manage', { action: 'list' }),
    query('libs_query')
  ])
  const groups = [
    ...plan(desktopObjects, rollout, downloads, libs),
    ...planAssets(apkObjects, ocrObjects, libs)
  ]
  return capGroups(groups)
}

export async function clean(apply, inspect = scan, storage = s3) {
  const groups = await inspect()
  for (const g of groups) console.log(g.dir, g.files.length, 'objects')
  const files = groups.flatMap(g => g.files)
  console.log(apply ? 'Cleanup' : 'Dry run', files.length, 'objects',
    files.reduce((n, f) => n + f.Size, 0), 'bytes')
  if (!apply || !files.length) return

  // Abort on a new upload, rollout change affecting eligibility or replaced file.
  assert.deepEqual(await inspect(), groups, 'Cleanup plan changed')
  const Objects = files.map(({ Key }) => ({ Key }))
  const result = storage('delete-objects', '--delete', JSON.stringify({ Objects }))
  assert(!result.Errors?.length, 'R2 reported partial deletion')
  assert.deepEqual(result.Deleted.map(x => x.Key).sort(), Objects.map(x => x.Key).sort())
  const prefixes = [...new Set(Objects.map(x => x.Key.split('/')[0] + '/'))]
  const remaining = new Set(prefixes.flatMap(p => listAll(p, storage).map(x => x.Key)))
  assert(Objects.every(x => !remaining.has(x.Key)), 'Cleanup verification failed')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await clean(process.argv[2] === '--apply')
}
