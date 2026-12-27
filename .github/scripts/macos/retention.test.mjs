import assert from 'node:assert/strict'
import test from 'node:test'
import { sweep } from './retention.mjs'

const now = Date.UTC(2026, 11, 27)
const day = 86400_000
const prefix = 'ci/macos/v1/734165758/'
const key = (run = 123, brand = 'tikmatrix.pro', stage = 'compile') =>
  prefix + [run, brand, 'b'.repeat(40), stage, 'a'.repeat(64) + '.tar.gz'].join('/')
const file = (Key, age = 32) => ({ Key, LastModified: new Date(now - age * day).toISOString(), ETag: 'one' })

function bucket(objects, inspect = obj => obj) {
  const deleted = []
  const store = (op, flag, value) => {
    if (op === 'list-objects-v2') {
      assert.equal(flag, '--prefix')
      assert.equal(value, prefix)
      return { Contents: objects, IsTruncated: false }
    }
    assert.equal(flag, '--key')
    if (op === 'head-object') return inspect(objects.find(o => o.Key === value))
    assert.equal(op, 'delete-object')
    deleted.push(value)
  }
  return { store, deleted }
}

test('dry run and the full retry window are protected', () => {
  const { store, deleted } = bucket([file(key(), 31), file(key(124), 30.999), file(key(125), 0)])
  assert.equal(sweep(store, now).expired, 1)
  assert.deepEqual(deleted, [])
  assert.equal(sweep(store, now, true).deleted, 1)
  assert.deepEqual(deleted, [key()])
})

test('only canonical checkpoint keys from this repository can expire', () => {
  const invalid = ['backups/turso/v1/db', 'script/pkg/ios-js/test', 'desktop/old',
    key().replace('734165758', '666'), key(1, 'unknown'), key(2, 'igmatrix', 'register'),
    key().replace('bbb', 'zzz'), key() + '/extra', key().replace('.tar.gz', '.sig'), key('../other')]
  const valid = [key(7, 'tikmatrix', 'sign-app'), key(8, 'igmatrix', 'notarize-dmg')]
  const { store, deleted } = bucket([...invalid, ...valid].map(k => file(k)))
  assert.equal(sweep(store, now, true).skipped, invalid.length)
  assert.deepEqual(deleted, valid)
})

test('changed, missing or undated files survive', () => {
  for (const current of [null, file(key(), 1), { ...file(key()), ETag: 'other' }]) {
    const { store, deleted } = bucket([file(key()), { ...file(key(2)), LastModified: '' }], () => current)
    assert.equal(sweep(store, now, true).skipped, 2)
    assert.deepEqual(deleted, [])
  }
})

test('pagination completes before a deletion and repeated tokens fail closed', () => {
  const first = { IsTruncated: true, NextContinuationToken: 'page2', Contents: [file(key())] }
  const load = (op, ...args) => {
    assert.equal(op, 'list-objects-v2')
    return args.includes('page2') ? { IsTruncated: false, Contents: [file(key(222))] } : first
  }
  assert.equal(sweep(load, now).expired, 2)
  assert.throws(() => sweep(() => first, now, true), /Bad pagination/)
})

test('a pass handles at most 250 objects, oldest first', () => {
  const { store, deleted } = bucket(Array.from({ length: 251 }, (_, i) => file(key(i + 1), 31 + i)))
  const r = sweep(store, now, true)
  assert.equal(r.expired, 251)
  assert.equal(r.deleted, 250)
  assert.equal(deleted[0], key(251))
  assert(!deleted.includes(key(1)))
})
