// Manual local Mac diagnostic. No inputs for bucket, key, proxy or upload source.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { sha } from './common.mjs'

const paths = ['direct', 'proxy']
const plan = [0, 1, 0, 1, 1, 0].map((route, i) => ({
  route: paths[route], size: i < 2 ? 65536 : 30 * 1024 * 1024, id: i + 1
}))

// Reproduce checkpoint.mjs's HTTPS PUT and signing, with a single attempt per sample.
// Keep curl output numeric. Never expose the endpoint, curl argv or raw errors.
export function run(mode, env, spawn = spawnSync) {
  const { R2_ACCOUNT: account, R2_ACCESS: access, R2_SECRET: secret,
    GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt, GITHUB_REPOSITORY_ID: repo } = env
  assert(['compare', 'clean'].includes(mode))
  assert([repo, runId, attempt].every(x => /^[1-9]\d*$/.test(x)))
  assert(/^[a-f\d]{32}$/i.test(account) && [access, secret].every(x => x && /^[a-zA-Z0-9+/=_-]+$/.test(x)))
  const prefix = 'https://' + account + '.r2.cloudflarestorage.com/tikmatrix-private/ci/macos-probe/' +
    [repo, runId, attempt].join('/') + '/'
  const dir = mkdtempSync(join(env.RUNNER_TEMP, 'mac-probe-'))
  const file = join(dir, 'sample')
  const copy = join(dir, 'copy')
  const metrics = ['http_code', 'http_version', 'size_upload', 'size_download', 'time_connect',
    'time_appconnect', 'time_starttransfer', 'time_total', 'speed_upload']
  let failed = false
  try {
    for (const { route, id, size } of plan) {
      const digest = () => sha(file)
      function request(op, via) {
        const args = ['-q', '--proto', '=https', '--fail', '--silent', '--connect-timeout', '15',
          '--max-time', op === 'PUT' ? '240' : op === 'GET' ? '90' : '15',
          '--aws-sigv4', 'aws:amz:auto:s3', '--config', '-', '--request', op,
          '--header', 'x-amz-content-sha256: ' + (op === 'PUT' ? digest() : 'UNSIGNED-PAYLOAD'),
          '--output', op === 'GET' ? copy : '/dev/null', '--write-out', metrics.map(m => '%{' + m + '}').join(' ')]
        if (op === 'PUT') args.push('--upload-file', file)
        if (op === 'HEAD') args.push('--head')
        args.push(prefix + id + '.bin')
        const res = spawn('/usr/bin/curl', args, {
          input: 'user = "' + access + ':' + secret + '"\n', encoding: 'utf8',
          env: via === 'proxy' ? { HTTPS_PROXY: 'http://127.0.0.1:7890' } : {}
        })
        const values = (res.stdout || '').trim().split(/\s+/).map(Number)
        const stats = Object.fromEntries(metrics.map((k, i) => [k, values[i]]))
        console.log('R2TEST', JSON.stringify({id, op, via, size, exit: res.status, ...stats}))
        return op === 'HEAD' ? res.status === 22 && stats.http_code === 404 :
          res.status === 0 && stats.http_code >= 200 && stats.http_code < 300
      }
      if (mode === 'clean') {
        const removed = paths.some(p => request('DELETE', p) && request('HEAD', p))
        console.log('ABSENT', id, removed)
        if (!removed) failed = true
        continue
      }
      if (id === 1 || id === 3) writeFileSync(file, randomBytes(size), { mode: 0o600 })
      const stored = request('PUT', route)
      // A lost response can still mean that the whole object arrived.
      rmSync(copy, { force: true })
      const via = stored ? route : paths.find(p => p !== route)
      const verified = request('GET', via) && sha(copy) === digest()
      console.log('VERIFIED', id, verified)
      if (!verified || !stored) failed = true
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return !failed
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!run(process.argv[2], process.env)) process.exitCode = 1
}
