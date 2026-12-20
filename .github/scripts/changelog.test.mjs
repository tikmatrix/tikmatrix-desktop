import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { releaseRecord, publishRecord } from './changelog.mjs'

const time = '2026-12-18T10:00:00Z'
const input = { kind: 'script', version: '3.3.24.internal', minHostVersion: '3.4.0', modules: 'yt', notes: '- One\\n- Two\n• Three' }

test('stable scoped links hide labels and distinguish partial releases', () => {
  const row = releaseRecord(input, time)
  assert.deepEqual(row.notes, ['One', 'Two', 'Three'])
  assert.deepEqual(row.tags, ['YouTube'])
  assert.deepEqual(row.brands, ['TikMatrix Pro'])
  assert.equal(row.min_host, '3.4.0')
  assert.match(row.slug, /^3\.3\.24-[a-f0-9]{16}$/)
  assert.equal(row.slug, releaseRecord({ ...input, notes: 'edited' }, time).slug)
  assert.notEqual(row.slug, releaseRecord({ ...input, modules: 'ig' }, time).slug)
  const ios = releaseRecord({ ...input, kind: 'ios-script', version: '20261214', modules: 'ios:script:ig:post' }, time)
  assert.equal(ios.platform, 'macos')
  assert.deepEqual(ios.brands, ['TikMatrix Pro', 'IgMatrix'])
  assert.equal(releaseRecord({ kind: 'apk', version: '0.1.8', notes: 'Test' }, time).slug, '0.1.8')
  assert.equal(releaseRecord({ kind: 'client', version: 'v3.5.9', notes: 'Test' }, time).slug, '3.5.9')
})

test('web retries use the same record, reject unexpected HTML success and never redirect credentials', async () => {
  let calls = 0
  await publishRecord(input, 'test', async (url, options) => {
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.Authorization, 'Bearer test')
    assert.deepEqual(JSON.parse(options.body), input)
    return { status: ++calls === 3 ? 204 : 503 }
  }, async () => {})
  assert.equal(calls, 3)
  await assert.rejects(publishRecord(input, 'test', async () => ({ status: 200 }), async () => {}), /HTTP 200/)
})

test('dry run previews the same link on both channels without credentials', () => {
  const script = fileURLToPath(new URL('./community-announce.mjs', import.meta.url))
  const env = { KIND: 'apk', VERSION: '0.1.8', NOTES: 'Test', DRY_RUN: '1' }
  const run = extra => spawnSync(process.execPath, [script], { env: { ...env, ...extra }, encoding: 'utf8' })
  const both = run({})
  assert.equal(both.status, 0)
  assert.equal(both.stdout.split('https://tikmatrix.com/changelog/apk/0.1.8').length, 3)
  const web = run({ CHANGELOG_ONLY: '1' })
  assert.equal(web.status, 0)
  assert.doesNotMatch(web.stdout, /Telegram|Discord/)
  assert.match(web.stdout, /Changelog preview/)
})

test('mixed Android releases show both compatibility floors', () => {
  const script = fileURLToPath(new URL('./community-announce.mjs', import.meta.url))
  const env = { KIND: 'script', VERSION: '3.3.24.internal', MIN_HOST_VERSION: '3.4.0',
    LEGACY_MONOLITH: 'true', NOTES: 'Fix', DRY_RUN: '1' }
  const result = spawnSync(process.execPath, [script], { env, encoding: 'utf8' })
  assert.equal(result.status, 0)
  assert.match(result.stdout, /v3\.3\.24\+ \(legacy\), v3\.4\.0\+ \(modular\)/)
  assert.match(result.stdout, /"legacy_min_host":"3.3.24"/)
  assert.doesNotMatch(result.stdout, /internal/)
})
