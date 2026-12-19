import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const bucket = 'matrix-script-private'
const prefix = 'script/'
const targets = new Set([
  'x86_64-pc-windows-msvc',
  'x86_64-apple-darwin',
  'aarch64-apple-darwin',
  'x86_64-unknown-linux-gnu'
])
const pkgPlatforms = new Set(['windows', 'mac-arm', 'mac-intel', 'linux', 'generic'])
const maxDeletePerRun = 500
const keepRecentAndroidPkgVersions = 3
const keepRecentIosPkgVersions = 2

function extractKey(raw) {
  const url = new URL(raw)
  const path = decodeURIComponent(url.pathname)
  const base = url.origin === 'https://r2.niostack.com' ? '/' : '/front-api/release/'
  assert(['https://api.tikmatrix.com', 'https://r2.niostack.com'].includes(url.origin))
  assert(path.startsWith(base))
  return path.slice(base.length)
}

export function plan(objects, libs, pkgState) {
  assert(libs && Array.isArray(libs.items) && libs.items.length > 0 && libs.items.length === libs.total,
    'Incomplete libs_query result')
  assert(pkgState && Array.isArray(pkgState.packages) && pkgState.packages.length > 0,
    'Incomplete script_packages_query packages')
  assert(Array.isArray(pkgState.releases), 'Missing script_packages_query releases')

  const keys = new Set(objects.map(x => x.Key))
  assert.equal(keys.size, objects.length, 'Duplicate R2 object keys')

  // Group strictly recognized monolith and modular package directories.
  // Unrecognized keys (such as script/_ci_preflight/*) are never grouped or deleted.
  const groups = new Map()
  const androidPkgLatest = new Map()
  const iosPkgLatest = new Map()

  for (const obj of objects) {
    const parts = obj.Key.split('/')
    const modified = Date.parse(obj.LastModified)
    assert(Number.isFinite(modified), `Invalid LastModified for ${obj.Key}`)

    if (parts[0] === 'script' && parts[1] === 'pkg' && parts.length === 6) {
      const [, , slug, platform, ver, file] = parts
      if (!slug || !pkgPlatforms.has(platform) || !ver || !file) continue
      const dir = ['script', 'pkg', slug, platform, ver].join('/')
      const group = groups.get(dir) ?? { dir, kind: 'pkg', ver, files: [], latest: 0 }
      group.latest = Math.max(group.latest, modified)
      group.files.push(obj)
      groups.set(dir, group)
      if (slug.startsWith('android-')) {
        androidPkgLatest.set(ver, Math.max(androidPkgLatest.get(ver) ?? 0, modified))
      } else if (slug.startsWith('ios-')) {
        iosPkgLatest.set(ver, Math.max(iosPkgLatest.get(ver) ?? 0, modified))
      }
      continue
    }

    if (parts[0] === 'script' && parts.length === 4 && targets.has(parts[1])) {
      const [, target, ver, file] = parts
      if (!ver || (file !== 'script' && file !== 'script.exe')) continue
      const dir = ['script', target, ver].join('/')
      const group = groups.get(dir) ?? { dir, kind: 'monolith', ver, files: [], latest: 0 }
      group.latest = Math.max(group.latest, modified)
      group.files.push(obj)
      groups.set(dir, group)
    }
  }

  const keepKeys = new Set()
  const keepPkgVersions = new Set()

  for (const item of libs.items) {
    const key = extractKey(item.downloadUrl)
    if (!key.startsWith(prefix)) continue
    assert(keys.has(key), `Unresolved script lib URL: ${key}`)
    keepKeys.add(key)
  }

  for (const pkg of pkgState.packages) {
    if (pkg.download_url) {
      const key = extractKey(pkg.download_url)
      assert(key.startsWith('script/pkg/') && keys.has(key), `Unresolved active package URL: ${key}`)
      keepKeys.add(key)
    }
    if (pkg.active_version) keepPkgVersions.add(pkg.active_version)
    if (pkg.min_safe_version) keepPkgVersions.add(pkg.min_safe_version)
  }

  for (const rel of pkgState.releases) {
    if (rel.download_url) {
      const key = extractKey(rel.download_url)
      if (key.startsWith('script/pkg/') && keys.has(key)) {
        keepKeys.add(key)
      }
    }
    if (rel.version) keepPkgVersions.add(rel.version)
  }

  // Keep the newest Android and iOS modular package versions for rollback / in-progress publishing.
  const recentAndroid = [...androidPkgLatest.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, keepRecentAndroidPkgVersions)
  for (const [ver] of recentAndroid) keepPkgVersions.add(ver)

  const recentIos = [...iosPkgLatest.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, keepRecentIosPkgVersions)
  for (const [ver] of recentIos) keepPkgVersions.add(ver)

  const unused = [...groups.values()].filter(g => {
    if (g.kind === 'pkg' && keepPkgVersions.has(g.ver)) return false
    if (g.files.some(f => keepKeys.has(f.Key))) return false
    return true
  })

  unused.sort((a, b) => a.latest - b.latest)
  let budget = maxDeletePerRun
  return unused.filter(g => {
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

export function listAll(scanPrefix, storage = s3) {
  const items = []
  let token
  while (true) {
    const args = ['--prefix', scanPrefix]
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
  const [objects, libs, pkgState] = await Promise.all([
    listAll(prefix),
    query('libs_query'),
    query('script_packages_query', { include_releases: true })
  ])
  return plan(objects, libs, pkgState)
}

export async function clean(apply, inspect = scan, storage = s3) {
  const groups = await inspect()
  for (const g of groups) console.log(g.dir, g.files.length, 'objects')
  const files = groups.flatMap(g => g.files)
  console.log(apply ? 'Cleanup' : 'Dry run', files.length, 'objects',
    files.reduce((n, f) => n + f.Size, 0), 'bytes')
  if (!apply || !files.length) return

  assert.deepEqual(await inspect(), groups, 'Cleanup plan changed')
  const Objects = files.map(({ Key }) => ({ Key }))
  const result = storage('delete-objects', '--delete', JSON.stringify({ Objects }))
  assert(!result.Errors?.length, 'R2 reported partial deletion')
  assert.deepEqual(result.Deleted.map(x => x.Key).sort(), Objects.map(x => x.Key).sort())
  const remaining = new Set(listAll(prefix, storage).map(x => x.Key))
  assert(Objects.every(x => !remaining.has(x.Key)), 'Cleanup verification failed')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await clean(process.argv[2] === '--apply')
}
