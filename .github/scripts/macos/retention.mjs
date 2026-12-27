// The CI credential only needs object permissions. Do not replace the bucket's
// lifecycle configuration: the same bucket contains script releases and backups.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { objectKey } from './checkpoint.mjs'

const repo = '734165758'
const prefix = 'ci/macos/v1/' + repo + '/'
const lifetime = 31 * 86400_000
const limit = 250

function checkpoint(key) {
  if (typeof key !== 'string' || !key.startsWith(prefix)) return false
  const [run, brand, source, stage, file] = key.slice(prefix.length).split('/')
  if (!/^[1-9]\d*$/.test(run) || !file?.endsWith('.tar.gz')) return false
  try {
    return key === objectKey(stage, file.slice(0, -7), {
      GITHUB_REPOSITORY_ID: repo, GITHUB_RUN_ID: run, BRAND: brand, SOURCE_SHA: source
    })
  } catch { return false }
}

function storage(operation, ...args) {
  const account = process.env.R2_ACCOUNT_ID
  if (!/^[a-f0-9]{32}$/i.test(account ?? '')) throw new Error('Missing private R2 account')
  const result = spawnSync('aws', ['s3api', operation, '--bucket', 'tikmatrix-private',
    '--region', 'auto', '--endpoint-url', 'https://' + account + '.r2.cloudflarestorage.com',
    '--no-paginate', '--output', 'json', ...args], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  if (operation === 'head-object' && /\(404\)|\(NotFound\)/.test(result.stderr)) return null
  // This repository is public. Do not log object names or connection details.
  if (result.status !== 0) throw new Error('Private R2 operation failed: ' + operation)
  return JSON.parse(result.stdout.trim() || '{}')
}

export function sweep(store, now, apply = false) {
  const candidates = []
  const pages = new Set()
  const summary = { apply, scanned: 0, expired: 0, skipped: 0, deleted: 0 }
  let token
  // Finish the entire listing before deleting anything.
  do {
    const args = ['--prefix', prefix]
    if (token) args.push('--continuation-token', token)
    const page = store('list-objects-v2', ...args)
    assert.equal(typeof page.IsTruncated, 'boolean')
    for (const obj of page.Contents ?? []) {
      summary.scanned++
      if (!checkpoint(obj.Key) || !obj.ETag || !Number.isFinite(Date.parse(obj.LastModified))) {
        summary.skipped++
        continue
      }
      if (Date.parse(obj.LastModified) <= now - lifetime) candidates.push(obj)
    }
    if (!page.IsTruncated) break
    token = page.NextContinuationToken
    assert(token && !pages.has(token), 'Bad pagination for private R2')
    pages.add(token)
  } while (token)
  summary.expired = candidates.length
  if (apply !== true) return summary
  for (const obj of candidates.sort((a, b) => Date.parse(a.LastModified) - Date.parse(b.LastModified)).slice(0, limit)) {
    const info = store('head-object', '--key', obj.Key)
    if (!info || info.ETag !== obj.ETag || Date.parse(info.LastModified) !== Date.parse(obj.LastModified)) {
      summary.skipped++
      continue
    }
    store('delete-object', '--key', obj.Key)
    summary.deleted++
  }
  return summary
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  assert.equal(process.env.GITHUB_REPOSITORY_ID, repo)
  assert.equal(process.env.GITHUB_REF, 'refs/heads/main')
  console.log(JSON.stringify(sweep(storage, Date.now(), process.env.APPLY === 'true')))
}
