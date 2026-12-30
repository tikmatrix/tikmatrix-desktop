import assert from 'node:assert/strict'
import test from 'node:test'
import { localProxy, put } from './r2-upload.mjs'

const env = { MACOS_RUNNER: 'self-hosted', RUNNER_OS: 'macOS',
  R2_ACCOUNT: 'a'.repeat(32), R2_ACCESS: 'test', R2_SECRET: 'test-secret', PATH: '/usr/bin' }
const system = (host = '127.0.0.1', port = '7890', enabled = '1') => ({
  status: 0,
  stdout: ['<dictionary> {', '  HTTPSEnable : ' + enabled, '  HTTPSPort : ' + port, '  HTTPSProxy : ' + host, '}'].join('\n')
})
const file = { bucket: 'matrix', key: 'desktop/tikmatrix.pro/3.5.24/TikMatrix Pro_3.5.24_universal.dmg',
  file: 'test.dmg', digest: '1'.repeat(64) }

test('only enabled local macOS proxies on the configured self-hosted pool qualify', () => {
  for (const config of [system('example.net'), system('user@localhost'), system('localhost', '0'),
    system('127.0.0.1', '123', '0'), system('::1', '65536'), { status: 1 }]) {
    assert.equal(localProxy(env, () => config), null)
  }
  assert.equal(localProxy(env, () => system('::1', 8181)), 'http://[::1]:8181')
  assert.equal(localProxy({ ...env, RUNNER_OS: 'Linux' }, assert.fail), null)
  assert.equal(put(file, { ...env, MACOS_RUNNER: 'github-hosted' }, assert.fail), false)
  assert.equal(put(file, env, () => system('external')), false)
})

test('proxy reset retries the same object directly without inheriting credentials or proxy env', () => {
  const routes = []
  const fake = (cmd, args, opts) => {
    if (cmd === '/usr/sbin/scutil') return system()
    assert.equal(cmd, 'curl')
    assert.deepEqual(opts.env, { PATH: env.PATH })
    assert(!args.join(' ').includes(env.R2_SECRET))
    assert(opts.input.includes(env.R2_SECRET))
    assert(args.at(-1).endsWith('/matrix/' + file.key.replace(' ', '%20')))
    routes.push(args[args.indexOf('--proxy') + 1])
    return routes.length === 1 ? { status: 56, stdout: '000 123 1' } : { status: 0, stdout: '200 234 2' }
  }
  assert(put(file, { ...env, HTTPS_PROXY: 'other' }, fake))
  assert.deepEqual(routes, ['http://127.0.0.1:7890', ''])
})

test('private checkpoints use the same proxy and cannot cross prefixes', () => {
  const item = { ...file, bucket: 'tikmatrix-private', key: 'ci/macos/v1/1/2/tikmatrix.pro/abc/compile/abc.tar.gz' }
  assert(put(item, env, (cmd,args) => {
    if (cmd === '/usr/sbin/scutil') return system()
    assert.equal(args[args.indexOf('--proxy') + 1], 'http://127.0.0.1:7890')
    assert(args.at(-1).endsWith('/tikmatrix-private/' + item.key))
    return { status: 0, stdout: '200 123 1' }
  }))
  for (const key of ['desktop/tikmatrix/app', 'ci/macos/v1/../escape']) {
    assert.throws(() => put({ ...item, key }, env, () => system()))
  }
})

test('public request format rejection leaves SDK upload enabled', () => {
  assert.equal(put(file, env, cmd => cmd === '/usr/sbin/scutil' ? system() : { status: 22, stdout: '403 0 1' }), false)
})
