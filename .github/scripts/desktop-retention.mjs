import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const apps = ['tikmatrix', 'igmatrix', 'tikmatrix.pro', 'videomagic', 'maskmatrix']
const version = /^\d+\.\d+\.\d+$/
const prefix = 'desktop/'
const bucket = 'matrix'

export function plan(objects, rollout, downloads, libs, now = Date.now()) {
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
    const group = groups.get(dir) ?? { dir, app, v, files: [], latest: 0 }
    // Leave unexpected files and their entire release alone.
    const valid = !extra.length && /^(?:[\w. -]+\.(?:msi|exe|deb|dmg|zip|tar\.gz)(?:\.sig)?|icon\.icns|bundle_dmg\.sh|SHA256SUMS-[\w-]+\.txt)$/.test(file)
    assert(Number.isFinite(Date.parse(obj.LastModified)))
    group.latest = valid ? Math.max(group.latest, Date.parse(obj.LastModified)) : Infinity
    group.files.push(obj)
    groups.set(dir, group)
  }

  const keep = new Set()
  // During a rollout, individual platforms may still use the previous version.
  function protect(raw, required) {
    const url = new URL(raw)
    const path = decodeURIComponent(url.pathname)
    const base = url.origin === 'https://r2.niostack.com' ? '/' : '/front-api/release/'
    assert(['https://api.tikmatrix.com', 'https://r2.niostack.com'].includes(url.origin))
    assert(path.startsWith(base))
    const key = path.slice(base.length)
    if (!required && !key.startsWith(prefix)) return
    assert(key.startsWith(prefix) && keys.has(key), 'Unresolved desktop URL')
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
    for (const p of app === 'maskmatrix' ? ['mac','windows'] : ['mac','windows','linux']) {
      assert(platforms.includes(p))
    }
    assert(row.versionBreakdown24h && typeof row.versionBreakdown24h === 'object')
    assert(Number.isInteger(row.activeMachines24h) && row.activeMachines24h >= 0)
    assert(!row.activeMachines24h || Object.keys(row.versionBreakdown24h).length)
    assert(Object.hasOwn(row, 'stable_release'))
    assert(row.stable_release || row.gray_percentage === 100)
    for (const release of [row, row.stable_release].filter(Boolean)) {
      const v = release.version.replace(/^v/, '')
      assert(version.test(v) && groups.has(prefix + app + '/' + v))
      keep.add(prefix + app + '/' + v)
      const targets = Object.values(release.platforms)
      assert(targets.length)
      for (const target of targets) protect(target.url, true)
    }
    for (const v of Object.keys(row.versionBreakdown24h)) {
      keep.add(prefix + app + '/' + v.replace(/^v/, ''))
    }
  }
  const expired = [...groups.values()].filter(g =>
    !keep.has(g.dir) && g.latest < now - 30 * 86400000)
  // Bound each run without splitting a release or blocking a backlog.
  expired.sort((a, b) => a.latest - b.latest)
  let budget = 500
  return expired.filter(g => {
    if (g.files.length > budget) return false
    budget -= g.files.length
    return true
  })
}

async function query(name, args = {}) {
  const response = await fetch('https://mcp.niostack.com/mcp', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
    headers: {
      'Content-Type': 'application/json',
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

async function scan() {
  const objects = s3('list-objects-v2', '--prefix', prefix).Contents
  const config = await Promise.all([query('version_rollout_query'),
    query('download_urls_manage', { action: 'list' }), query('libs_query')])
  return plan(objects, ...config)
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
  const remaining = new Set(storage('list-objects-v2', '--prefix', prefix).Contents.map(x => x.Key))
  assert(Objects.every(x => !remaining.has(x.Key)), 'Cleanup verification failed')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await clean(process.argv[2] === '--apply')
}
