import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

// Read at upload time, including for an already-running listener. Don't propagate
// operator environment variables or change the proxy for other steps.
export function localProxy(env = process.env, spawn = spawnSync) {
  if (env.MACOS_RUNNER !== 'self-hosted' || env.RUNNER_OS !== 'macOS') return null
  const result = spawn('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', env: {}, timeout: 3000 })
  if (result.status !== 0) return null
  const fields = Object.fromEntries([...result.stdout.matchAll(/^\s*(HTTPSEnable|HTTPSProxy|HTTPSPort)\s*:\s*(\S+)\s*$/gm)]
    .map(([, name, value]) => [name, value]))
  const port = Number(fields.HTTPSPort)
  if (fields.HTTPSEnable !== '1' || !['127.0.0.1', 'localhost', '::1'].includes(fields.HTTPSProxy) ||
      !Number.isInteger(port) || port < 1 || port > 65535) return null
  return 'http://' + (fields.HTTPSProxy === '::1' ? '[::1]' : '127.0.0.1') + ':' + port
}

export function put({ bucket, key, file, digest }, env = process.env, spawn = spawnSync) {
  const proxy = localProxy(env, spawn)
  if (!proxy) return false
  const { R2_ACCOUNT: account, R2_ACCESS: access, R2_SECRET: secret } = env
  assert(/^[a-f\d]{32}$/i.test(account) && [access, secret].every(x => x && /^[a-zA-Z0-9+/=_-]+$/.test(x)),
    'Missing or malformed R2 configuration')
  assert(/^[a-f0-9]{64}$/.test(digest))
  assert((bucket === 'tikmatrix-private' && key.startsWith('ci/macos/v1/')) ||
    (bucket === 'matrix' && key.startsWith('desktop/')))
  assert(key.split('/').every(part => /^[a-z0-9][a-z0-9._ -]*$/i.test(part)))
  const url = 'https://' + account + '.r2.cloudflarestorage.com/' + bucket + '/' +
    key.split('/').map(encodeURIComponent).join('/')
  for (let i = 0; i < 4; i++) {
    const via = i % 2 === 0 && proxy
    const args = ['-q', '--proto', '=https', '--fail', '--silent', '--connect-timeout', '15',
      '--max-time', '240', '--aws-sigv4', 'aws:amz:auto:s3', '--config', '-', '--request', 'PUT',
      '--header', 'x-amz-content-sha256: ' + digest, '--output', '/dev/null',
      '--write-out', '%{http_code} %{size_upload} %{time_total}', '--upload-file', file]
    args.push('--proxy', via || '', '--noproxy', '')
    args.push(url)
    const result = spawn('curl', args, {
      input: 'user = "' + access + ':' + secret + '"\n', encoding: 'utf8',
      env: { PATH: env.PATH }
    })
    const [http, bytes, seconds] = (result.stdout || '').trim().split(/\s+/).map(Number)
    const route = via ? 'local-proxy' : 'direct'
    console.log('R2 PUT', JSON.stringify({ attempt: i + 1, route, exit: result.status, http, bytes, seconds }))
    if (result.status === 0 && http >= 200 && http < 300) return true
    // Public artifacts include escaped filenames. Preserve the SDK upload path
    // if the storage endpoint rejects this curl version's request format.
    if (bucket === 'matrix' && [400, 403].includes(http)) return false
    if (i < 3) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000 * (2 ** i))
  }
  throw new Error('R2 upload failed after four attempts')
}
