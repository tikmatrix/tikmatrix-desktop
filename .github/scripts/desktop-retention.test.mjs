import test from 'node:test'
import assert from 'node:assert/strict'
import { plan, clean } from './desktop-retention.mjs'

const apps = ['tikmatrix', 'igmatrix', 'tikmatrix.pro', 'videomagic', 'maskmatrix']
const base = 'https://api.tikmatrix.com/front-api/release/'
const key = (app, n) => 'desktop/' + app + '/1.0.' + n + '/Installer.msi'

function fixture() {
  const objects = apps.flatMap(app => Array.from({ length: 12 }, (_, n) => ({
    Key: key(app, n), LastModified: '2020-01-01', Size: 1
  })))
  const rollout = {
    nodes: ['us', 'dublin', 'sgp'], failedNodes: [], truncatedNodes: [],
    items: apps.map(app => ({
      app, version: 'v1.0.11', platforms: { mac: { url: base + key(app, 1) } },
      stable_release: { version: 'v1.0.2', platforms: { windows: { url: base + key(app, 2) } } },
      activeMachines24h: 1, versionBreakdown24h: { '1.0.3': 1 }
    }))
  }
  const items = apps.flatMap(app => ['mac', 'linux', 'windows'].map(platform => ({
    app, platform, downloadUrl: base + key(app, 4)
  })))
  const libs = { items: apps.map(app => ({ downloadUrl: base + key(app, 5) })), total: 5 }
  return [objects, rollout, { items, total: items.length }, libs]
}

test('protects channels, mixed platform URLs, activity, libs and newest five numerically', () => {
  const dirs = plan(...fixture()).map(g => g.dir)
  assert.deepEqual(dirs, apps.flatMap(app => [0, 6].map(n => 'desktop/' + app + '/1.0.' + n)))
})

test('scope excludes unrelated keys, unknown files and whole recently updated versions', () => {
  const args = fixture()
  for (const Key of ['support/a.msi', 'script/pkg/a.exe', 'desktop/other/1.0.0/a.zip',
    'desktop/tikmatrix/1.0.0/unknown.txt', key('tikmatrix', 6) + '.sig']) {
    args[0].push({ Key, LastModified: Key.endsWith('.sig') ? new Date().toISOString() : '2020-01-01' })
  }
  assert.equal(plan(...args).length, 8)
  assert(!plan(...args).some(g => g.app === 'tikmatrix'))
})

test('fails closed on incomplete inputs', () => {
  for (const mutate of [
    a => a[1].failedNodes.push('sgp'), a => a[1].truncatedNodes.push('us'),
    a => a[1].items.pop(), a => a[2].items.pop(), a => a[3].total++,
    a => { a[1].items[0].versionBreakdown24h = {} },
    a => { a[2].items[0].downloadUrl = base + 'desktop/missing' }
  ]) {
    const args = fixture()
    mutate(args)
    assert.throws(() => plan(...args))
  }
})

test('dry run and changed inventory never write, partial deletion fails', async () => {
  const groups = plan(...fixture()).slice(0, 1)
  let calls = 0
  const storage = () => { calls++; return { Errors: [{ Code: 'AccessDenied' }] } }
  await clean(false, () => groups, storage)
  const scans = [groups, []]
  await assert.rejects(clean(true, () => scans.shift(), storage), /plan changed/)
  assert.equal(calls, 0)
  await assert.rejects(clean(true, () => groups, storage), /partial deletion/)
  assert.equal(calls, 1)
})

test('oldest first, at most 500 objects and no split releases', () => {
  const args = fixture()
  for (let i = 0; i < 498; i++) {
    args[0].push({ ...args[0][0], Key: key('tikmatrix', 0) + i + '.zip' })
  }
  args[0].push({ ...args[0][0], Key: key('tikmatrix', 6) + '.sig' })
  const groups = plan(...args)
  assert.equal(groups.flatMap(g => g.files).length, 500)
  assert(!groups.some(g => g.dir === 'desktop/tikmatrix/1.0.6'))
})

test('checks the exact deleted keys and reads back inventory', async () => {
  const groups = plan(...fixture()).slice(0, 1)
  const Key = groups[0].files[0].Key
  const storage = (cmd, flag, value) => {
    if (cmd === 'delete-objects') {
      assert.deepEqual(JSON.parse(value), { Objects: [{ Key }] })
      return { Deleted: [{ Key }] }
    }
    assert.equal(cmd, 'list-objects-v2')
    assert.equal(value, 'desktop/')
    return { Contents: [] }
  }
  await clean(true, () => groups, storage)
})
