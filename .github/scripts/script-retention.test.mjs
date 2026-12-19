import test from 'node:test'
import assert from 'node:assert/strict'
import { plan, listAll, clean } from './script-retention.mjs'

const base = 'https://api.tikmatrix.com/front-api/release/'

function fixture() {
  const objects = [
    { Key: 'script/x86_64-unknown-linux-gnu/v-active/script', LastModified: '2026-12-18T00:00:00Z', Size: 10 },
    { Key: 'script/x86_64-unknown-linux-gnu/v-old/script', LastModified: '2026-12-10T00:00:00Z', Size: 10 },
    { Key: 'script/_ci_preflight/123/probe.txt', LastModified: '2026-12-01T00:00:00Z', Size: 1 },
    { Key: 'script/pkg/android-tk/linux/v-pkg-4/script-tk.zst', LastModified: '2026-12-18T00:00:00Z', Size: 5 },
    { Key: 'script/pkg/android-tk/linux/v-pkg-3/script-tk.zst', LastModified: '2026-12-17T00:00:00Z', Size: 5 },
    { Key: 'script/pkg/android-tk/linux/v-pkg-2/script-tk.zst', LastModified: '2026-12-16T00:00:00Z', Size: 5 },
    { Key: 'script/pkg/android-tk/linux/v-pkg-1/script-tk.zst', LastModified: '2026-12-15T00:00:00Z', Size: 5 },
    { Key: 'script/pkg/android-tk/linux/v-safe/script-tk.zst', LastModified: '2026-12-01T00:00:00Z', Size: 5 },
    { Key: 'script/pkg/android-tk/linux/v-rel/script-tk.zst', LastModified: '2026-12-02T00:00:00Z', Size: 5 },
    { Key: 'script/pkg/android-tk/linux/v-unused/script-tk.zst', LastModified: '2026-12-03T00:00:00Z', Size: 5 },
    { Key: 'script/pkg/ios-rules-tk/generic/v-ios-active/rules.json', LastModified: '2026-12-16T00:00:00Z', Size: 2 },
    { Key: 'script/pkg/ios-rules-tk/generic/v-ios-prev/rules.json', LastModified: '2026-12-15T00:00:00Z', Size: 2 },
    { Key: 'script/pkg/ios-rules-tk/generic/v-ios-unused/rules.json', LastModified: '2026-12-04T00:00:00Z', Size: 2 }
  ]
  const libs = {
    items: [{ downloadUrl: base + 'script/x86_64-unknown-linux-gnu/v-active/script' }],
    total: 1
  }
  const pkgState = {
    packages: [
      {
        download_url: base + 'script/pkg/android-tk/linux/v-pkg-4/script-tk.zst',
        active_version: 'v-pkg-4',
        min_safe_version: 'v-safe'
      },
      {
        download_url: base + 'script/pkg/ios-rules-tk/generic/v-ios-active/rules.json',
        active_version: 'v-ios-active',
        min_safe_version: null
      }
    ],
    releases: [
      {
        download_url: base + 'script/pkg/android-tk/linux/v-rel/script-tk.zst',
        version: 'v-rel'
      }
    ]
  }
  return [objects, libs, pkgState]
}

test('protects libs_v2, active/min_safe/releases packages, newest 3 android and 2 ios versions, and ignores _ci_preflight', () => {
  const dirs = plan(...fixture()).map(g => g.dir)
  assert.deepEqual(dirs, [
    'script/pkg/android-tk/linux/v-unused',
    'script/pkg/ios-rules-tk/generic/v-ios-unused',
    'script/x86_64-unknown-linux-gnu/v-old',
    'script/pkg/android-tk/linux/v-pkg-1'
  ])
})

test('fails closed on incomplete MCP responses or unresolved URLs', () => {
  for (const mutate of [
    a => { a[1].total++ },
    a => { a[1].items[0].downloadUrl = base + 'script/x86_64-unknown-linux-gnu/missing/script' },
    a => { a[2].packages = [] },
    a => { a[2].packages[0].download_url = base + 'script/pkg/android-tk/linux/missing/script-tk.zst' },
    a => { a[2].releases = null }
  ]) {
    const args = fixture()
    mutate(args)
    assert.throws(() => plan(...args))
  }
})

test('listAll paginates truncated S3 responses', () => {
  const storage = (cmd, ...args) => {
    if (args.includes('t2')) return { Contents: [{ Key: 'script/b' }], IsTruncated: false }
    return { Contents: [{ Key: 'script/a' }], IsTruncated: true, NextContinuationToken: 't2' }
  }
  assert.deepEqual(listAll('script/', storage).map(x => x.Key), ['script/a', 'script/b'])
})

test('dry run never deletes, changed plan aborts, apply verifies exact keys and read-back', async () => {
  const groups = plan(...fixture()).slice(0, 1)
  const Key = groups[0].files[0].Key
  let deleteCalls = 0
  const storage = (cmd, flag, value) => {
    if (cmd === 'delete-objects') {
      deleteCalls++
      assert.deepEqual(JSON.parse(value), { Objects: [{ Key }] })
      return { Deleted: [{ Key }] }
    }
    return { Contents: [], IsTruncated: false }
  }
  await clean(false, () => groups, storage)
  assert.equal(deleteCalls, 0)
  const scans = [groups, []]
  await assert.rejects(clean(true, () => scans.shift(), storage), /plan changed/)
  assert.equal(deleteCalls, 0)
  await clean(true, () => groups, storage)
  assert.equal(deleteCalls, 1)
})
