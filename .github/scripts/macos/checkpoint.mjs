// The workflow is public. Unsigned bundles must never be uploaded as GitHub
// artifacts. A new workflow run cannot select a previous run's inputs.
import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { localCache } from './local-cache.mjs'
import { put } from './r2-upload.mjs'
import { command, context, output, sha } from './common.mjs'

export const previous = {
  'sign-app': 'compile', 'notarize-app': 'sign-app', package: 'notarize-app',
  'notarize-dmg': 'package', upload: 'notarize-dmg'
}
const producers = new Set(Object.values(previous))

export function objectKey(stage, digest, env = process.env) {
  const { run, repo, brand, source } = context(env)
  assert(producers.has(stage), 'Unexpected producer')
  assert.match(digest, /^[0-9a-f]{64}$/, 'Missing or invalid upstream digest')
  return ['ci/macos/v1', repo, run, brand, source, stage, digest + '.tar.gz'].join('/')
}

function transfer(op, key, file, digest) {
  if (op === 'PUT' && put({ bucket: 'tikmatrix-private', key, file, digest })) return
  const { R2_ACCOUNT: account, R2_ACCESS: access, R2_SECRET: secret } = process.env
  if (!/^[a-f0-9]{32}$/i.test(account ?? '') ||
      ![access, secret].every(x => x && /^[a-zA-Z0-9+/=_-]+$/.test(x))) {
    throw new Error('Missing or malformed private R2 credentials')
  }
  const args = ['-q', '--proto', '=https', '--fail', '--silent', '--show-error',
    '--connect-timeout', '15', '--max-time', '240', '--retry', '3', '--retry-all-errors',
    '--aws-sigv4', 'aws:amz:auto:s3', '--config', '-', '--request', op,
    '--header', 'x-amz-content-sha256: ' + (op === 'PUT' ? digest : 'UNSIGNED-PAYLOAD'),
    '--output', op === 'GET' ? file : '/dev/null', '--write-out', '%{http_code}']
  if (op === 'PUT') args.push('--upload-file', file)
  args.push('https://' + account + '.r2.cloudflarestorage.com/tikmatrix-private/' + key)
  // Never put credentials in argv or print the request on failure.
  const status = command('curl', args, { input: 'user = "' + access + ':' + secret + '"\n' })
  assert.match(status, /^2\d\d$/, 'Private storage request failed')
}

function files(dir) {
  for (const p of readdirSync(dir, { recursive: true })) {
    const info = lstatSync(join(dir, p))
    assert(info.isDirectory() || (info.isFile() && info.nlink === 1), 'Unexpected checkpoint entry')
  }
}

// Keep the upload allowlist narrow. The app has no frameworks or sidecars.
export function checkLayout(stage, ctx = context()) {
  const { dir, name } = ctx
  const packed = stage === 'package' || stage === 'notarize-dmg'
  const expected = packed ? ['meta.json', 'release'] : ['meta.json', name + '.app', 'entitlements.plist']
  assert.deepEqual(readdirSync(dir).sort(), expected.sort())
  files(dir)
}

export function retirementKeys(jobs, env = process.env) {
  assert.equal(jobs.upload.result, 'success')
  return [...producers].flatMap(p => {
    assert.equal(jobs[p].result, 'success')
    const key = objectKey(p, jobs[p].outputs.digest, env)
    return jobs[p].outputs.storage === 'local' ? [] : [key]
  })
}

function main(mode) {
  const { dir } = context()
  const stage = process.env.MACOS_STAGE
  if (mode === 'retire') {
    assert.equal(stage, 'retire')
    const jobs = JSON.parse(process.env.DIGESTS)
    const keys = retirementKeys(jobs)
    for (const key of keys) transfer('DELETE', key)
    return
  }
  const cache = localCache()
  if (mode === 'clean' || (stage === 'compile' && mode === 'save')) {
    try { cache?.clean(mode === 'clean') } catch { console.warn('Local checkpoint cleanup unavailable') }
    if (mode === 'clean') return
  }
  const temp = mkdtempSync(join(process.env.RUNNER_TEMP, 'matrix-archive-'))
  const file = join(temp, 'checkpoint.tar.gz')
  const options = { env: { ...process.env, COPYFILE_DISABLE: '1' } }
  try {
    if (mode === 'save') {
      checkLayout(stage)
      command('tar', ['-czf', file, '-C', dir, '.'], options)
      const digest = sha(file)
      const key = objectKey(stage, digest)
      let remote = true
      if (cache) {
        try {
          cache.store(key, file, digest)
          remote = stage === 'compile' || stage === 'notarize-dmg'
        } catch { console.warn('Local checkpoint unavailable, using private storage') }
      }
      if (remote) transfer('PUT', key, file, digest)
      console.log('Checkpoint', stage, remote ? 'backed up' : 'local only')
      output('storage', remote ? 'remote' : 'local')
      output('digest', digest)
    } else {
      assert.equal(mode, 'restore')
      const digest = process.env.INPUT_DIGEST
      const parent = previous[stage]
      const key = objectKey(parent, digest)
      let hit = false
      if (cache) {
        try {
          cache.restore(key, file, digest)
          hit = true
        } catch { rmSync(file, { force: true }) }
      }
      if (!hit) {
        if (process.env.INPUT_STORAGE === 'local')
          throw new Error('Missing or corrupt local checkpoint. Re-run producer job: ' + parent)
        transfer('GET', key, file)
      }
      console.log('Restored', parent, hit ? 'locally' : 'from private storage')
      assert.equal(sha(file), digest, 'Private checkpoint does not match upstream job')
      mkdirSync(dir, { mode: 0o700 })
      command('tar', ['-xzf', file, '-C', dir], options)
      checkLayout(parent)
    }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2])
