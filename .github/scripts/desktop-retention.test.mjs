import test from 'node:test'
import assert from 'node:assert/strict'
import { plan, planAssets, listAll, clean, scan } from './desktop-retention.mjs'

const apps = ['tikmatrix', 'igmatrix', 'tikmatrix.pro', 'videomagic', 'maskmatrix']
const base = 'https://api.tikmatrix.com/front-api/release/'
const key = (app, n) => 'desktop/' + app + '/1.0.' + n + '/Installer.msi'

function fixture() {
  const nowIso = new Date().toISOString()
  const objects = apps.flatMap(app => Array.from({ length: 12 }, (_, n) => ({
    Key: key(app, n), LastModified: nowIso, Size: 1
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

test('immediately prunes unused versions without 30-day wait while protecting channels, URLs, libs and newest three', () => {
  const dirs = plan(...fixture()).map(g => g.dir)
  assert.deepEqual(dirs, apps.flatMap(app => [0, 3, 6, 7, 8].map(n => 'desktop/' + app + '/1.0.' + n)))
})

test('24h activity neither pins old versions nor supplies required release data', () => {
  const args = fixture()
  const expected = plan(...args)
  assert(expected.some(g => g.dir === 'desktop/tikmatrix/1.0.3'))
  for (const row of args[1].items) {
    delete row.versionBreakdown24h
    delete row.activeMachines24h
  }
  assert.deepEqual(plan(...args), expected)
})

test('desktop-only cleanup never lists or deletes APK or OCR objects', async () => {
  const [objects, version_rollout_query, download_urls_query, libs_query] = fixture()
  libs_query.items.push({ downloadUrl: base + 'apk/v1/com.github.tikmatrix.apk' })
  libs_query.total++
  let deleted = false
  const storage = (cmd, flag, value) => {
    if (cmd === 'delete-objects') {
      const { Objects } = JSON.parse(value)
      assert.equal(Objects.length, 25)
      assert(Objects.every(x => x.Key.startsWith('desktop/')))
      deleted = true
      return { Deleted: Objects }
    }
    assert.equal(value, 'desktop/')
    return { Contents: deleted ? [] : objects }
  }
  const lookup = name => ({ version_rollout_query, download_urls_query, libs_query })[name]
  await clean(true, () => scan(true, storage, lookup), storage)
  assert(deleted)
})

test('scope excludes unrelated keys and protects whole directories containing unexpected files even when files are fresh', () => {
  const args = fixture()
  for (const Key of ['support/a.msi', 'script/pkg/a.exe', 'desktop/other/1.0.0/a.zip',
    'desktop/tikmatrix/1.0.0/unknown.txt', key('tikmatrix', 6) + '.sig']) {
    args[0].push({ Key, LastModified: new Date().toISOString(), Size: 1 })
  }
  const dirs = plan(...args).map(g => g.dir)
  assert(!dirs.includes('desktop/tikmatrix/1.0.0'))
  assert(dirs.includes('desktop/tikmatrix/1.0.6'))
  assert.equal(dirs.length, 24)
})

test('fails closed on incomplete inputs', () => {
  for (const mutate of [
    a => a[1].failedNodes.push('sgp'), a => a[1].truncatedNodes.push('us'),
    a => a[1].items.pop(), a => a[2].items.pop(), a => a[3].total++,
    a => { delete a[1].items[0].stable_release },
    a => { a[2].items[0].downloadUrl = base + 'desktop/missing' }
  ]) {
    const args = fixture()
    mutate(args)
    assert.throws(() => plan(...args))
  }
})

test('planAssets prunes unused apk and ocr versions while protecting active and newest', () => {
  const apkObjects = [
    { Key: 'apk/v1/com.github.tikmatrix.apk', LastModified: '2026-10-01T00:00:00Z', Size: 1 },
    { Key: 'apk/v1/com.github.tikmatrix.test.apk', LastModified: '2026-10-01T00:00:00Z', Size: 1 },
    { Key: 'apk/v2/com.github.tikmatrix.apk', LastModified: '2026-11-01T00:00:00Z', Size: 1 },
    { Key: 'apk/v2/com.github.tikmatrix.test.apk', LastModified: '2026-11-01T00:00:00Z', Size: 1 },
    { Key: 'apk/v3/com.github.tikmatrix.apk', LastModified: '2026-12-01T00:00:00Z', Size: 1 },
    { Key: 'apk/v3/com.github.tikmatrix.test.apk', LastModified: '2026-12-01T00:00:00Z', Size: 1 },
    { Key: 'apk/v0/unexpected.bin', LastModified: '2026-09-01T00:00:00Z', Size: 1 }
  ]
  const ocrObjects = [
    { Key: 'ocr/windows/o1/ocr-windows.zip', LastModified: '2026-10-01T00:00:00Z', Size: 1 },
    { Key: 'ocr/windows/o2/ocr-windows.zip', LastModified: '2026-11-01T00:00:00Z', Size: 1 },
    { Key: 'ocr/windows/o3/ocr-windows.zip', LastModified: '2026-12-01T00:00:00Z', Size: 1 },
    { Key: 'ocr/linux/l1/ocr-linux.zip', LastModified: '2026-12-01T00:00:00Z', Size: 1 }
  ]
  const libs = {
    items: [
      { downloadUrl: base + 'apk/v2/com.github.tikmatrix.apk' },
      { downloadUrl: base + 'apk/v2/com.github.tikmatrix.test.apk' },
      { downloadUrl: base + 'ocr/windows/o2/ocr-windows.zip' },
      { downloadUrl: base + 'ocr/linux/l1/ocr-linux.zip' }
    ],
    total: 4
  }
  const dirs = planAssets(apkObjects, ocrObjects, libs).map(g => g.dir).sort()
  assert.deepEqual(dirs, ['apk/v1', 'ocr/windows/o1'])
})

test('listAll paginates through truncated responses and handles empty Contents', () => {
  const calls = []
  const storage = (cmd, ...args) => {
    calls.push(args)
    if (args.includes('tok1')) return { Contents: [{ Key: 'desktop/b' }], IsTruncated: false }
    if (args.includes('empty/')) return { IsTruncated: false }
    return { Contents: [{ Key: 'desktop/a' }], IsTruncated: true, NextContinuationToken: 'tok1' }
  }
  assert.deepEqual(listAll('desktop/', storage).map(x => x.Key), ['desktop/a', 'desktop/b'])
  assert.deepEqual(listAll('empty/', storage), [])
  assert.equal(calls.length, 3)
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
  for (const obj of args[0]) obj.LastModified = '2026-01-01T00:00:00Z'
  for (let i = 0; i < 498; i++) {
    args[0].push({ ...args[0][0], Key: key('tikmatrix', 0) + i + '.zip' })
  }
  const extraSig = key('tikmatrix', 6) + '.sig'
  args[0].push({ Key: extraSig, LastModified: '2026-02-01T00:00:00Z', Size: 1 })
  args[0].find(x => x.Key === key('tikmatrix', 6)).LastModified = '2026-02-01T00:00:00Z'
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
    return { Contents: [], IsTruncated: false }
  }
  await clean(true, () => groups, storage)
})
