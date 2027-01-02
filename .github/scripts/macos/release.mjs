import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { localProxy, put } from './r2-upload.mjs'
import { command, context, output, retry, sha } from './common.mjs'

const tools = dirname(fileURLToPath(import.meta.url))
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const cfg = src => json(join(src, 'src-tauri/tauri.conf.json'))
const productSha = src => command('git', ['rev-parse', 'HEAD'], { cwd: src }).trim()
const run = (cmd, args, cwd) => command(cmd, args, { cwd, stdio: 'inherit' })
const ditto = (from, to) => run('ditto', [from, to])
const temp = () => mkdtempSync(join(process.env.RUNNER_TEMP, 'matrix-release-'))
const checkVersion = value => assert.match(value, /^\d+\.\d+\.\d+$/)

function checkApp({ app, brand, name, version }) {
  const plist = join(app, 'Contents/Info.plist')
  const field = k => command('plutil', ['-extract', k, 'raw', plist]).trim()
  assert.equal(field('CFBundleIdentifier'), 'com.' + brand)
  assert.equal(field('CFBundleShortVersionString'), version)
  assert.equal(basename(app), name + '.app')
  assert.equal(field('CFBundleExecutable'), 'TikMatrix')
  const executable = join(app, 'Contents/MacOS/TikMatrix')
  assert.deepEqual(readdirSync(dirname(executable)), ['TikMatrix'])
  assert(!existsSync(join(app, 'Contents/Frameworks')), 'Add explicit inside-out signing for new frameworks')
  run('lipo', [executable, '-verify_arch', 'arm64', 'x86_64'])
}

function compile(ctx) {
  const { dir, app, name, src, brand, source } = ctx
  assert.equal(productSha(src), source)
  const config = cfg(src)
  const version = config.version
  checkVersion(version)
  const cli = json(join(src, 'node_modules/@tauri-apps/cli/package.json')).version
  checkVersion(cli)
  const core = productSha(join(dirname(src), 'tikmatrix-mcp-core'))
  const prefix = command('node', ['scripts/release-paths.js', '--app=' + brand], { cwd: src }).trim()
  assert.equal(prefix, 'desktop/' + brand + '/' + version)
  const pubkey = config.plugins.updater.pubkey
  assert(pubkey)
  const bundle = join(src, 'target/universal-apple-darwin/release/bundle')
  rmSync(bundle, { recursive: true, force: true })
  // The existing white-label tool sets build variables, replaces icons and
  // restores the brand in finally. Give it a compile-only entrypoint inside
  // this ephemeral checkout, including when building an older product tag.
  const entry = join(src, 'build.sh')
  const saved = readFileSync(entry)
  try {
    writeFileSync(entry, [
      'set -euo pipefail',
      'export RUSTFLAGS="-A warnings"',
      'unset APPLE_SIGNING_IDENTITY APPLE_API_KEY TAURI_SIGNING_PRIVATE_KEY TAURI_SIGNING_PRIVATE_KEY_PASSWORD',
      "npm run tauri build -- --target universal-apple-darwin --ci --bundles app --no-sign --config '{\"bundle\":{\"createUpdaterArtifacts\":false}}'"
    ].join('\n') + '\n')
    if (brand === 'tikmatrix.pro') run('bash', ['build.sh'], src)
    else run('node', ['scripts/build-whitelabel.js', name], src)
  } finally {
    writeFileSync(entry, saved)
  }
  mkdirSync(dir, { mode: 0o700 })
  ditto(join(bundle, 'macos', name + '.app'), app)
  checkApp({ ...ctx, version })
  if (existsSync(join(src, 'scripts/package-ios-coredevice.py'))) {
    for (const arch of ['aarch64', 'x86_64']) {
      const zip = join(app, 'Contents/Resources/coredevice', 'python-' + arch + '.zip')
      assert(existsSync(zip) && existsSync(zip + '.sha256'), 'Missing USB runtime for ' + arch)
    }
  }
  copyFileSync(join(src, 'src-tauri/entitlements.plist'), join(dir, 'entitlements.plist'))
  const meta = { brand, source, core, version, prefix, pubkey, cli }
  writeFileSync(join(dir, 'meta.json'), JSON.stringify(meta))
  console.log('Compiled', name, version, 'source', source, 'core', core)
}

export function load(ctx) {
  const { brand, name, source, dir } = ctx
  const data = json(join(dir, 'meta.json'))
  assert.equal(data.source, source)
  assert.equal(data.brand, brand)
  assert.match(data.core, /^[0-9a-f]{40}$/)
  checkVersion(data.cli)
  checkVersion(data.version)
  assert.equal(data.prefix, 'desktop/' + brand + '/' + data.version)
  const dist = join(dir, 'release')
  const stem = join(dist, name + '_' + data.version + '_universal')
  return { ...data, ...ctx, dist, dmg: stem + '.dmg', updater: stem + '.app.tar.gz' }
}

function signedApp(ctx, stapled) {
  checkApp(ctx)
  run('codesign', ['--verify', '--deep', '--strict', ctx.app])
  // codesign prints its display information to stderr.
  const info = command('bash', ['-c', 'codesign -dvv "$1" 2>&1', 'verify', ctx.app])
  assert.match(info, /^Authority=Developer ID Application:/m)
  assert.match(info, /flags=0x[0-9a-f]+\(.*runtime.*\)/)
  assert.match(info, /^Timestamp=/m)
  if (stapled) {
    run('xcrun', ['stapler', 'validate', ctx.app])
    run('spctl', ['--assess', '--type', 'execute', ctx.app])
  }
}

function signedDmg({ dmg }, stapled) {
  run('codesign', ['--verify', '--strict', dmg])
  const info = command('bash', ['-c', 'codesign -dvv "$1" 2>&1', 'verify', dmg])
  assert.match(info, /^Authority=Developer ID Application:/m)
  assert.match(info, /^Timestamp=/m)
  if (stapled) {
    run('xcrun', ['stapler', 'validate', dmg])
    run('spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', dmg])
  }
}

function notarize(ctx, isApp) {
  const { APPLE_API_KEY: key, APPLE_API_ISSUER: issuer, APPLE_API_KEY_P8_BASE64: secret } = process.env
  if (!key || !issuer || !secret) throw new Error('Notary credentials missing')
  const target = isApp ? ctx.app : ctx.dmg
  const scratch = temp()
  try {
    const path = join(scratch, 'key.p8')
    writeFileSync(path, Buffer.from(secret, 'base64'), { mode: 0o600 })
    delete process.env.APPLE_API_KEY_P8_BASE64
    const input = isApp ? join(scratch, 'app.zip') : target
    if (isApp) run('ditto', ['-c', '-k', '--keepParent', target, input])
    const auth = ['--key', path, '--issuer', issuer, '--key-id', key, '--output-format', 'json']
    // Submit once. Transient wait failures must reuse the same submission.
    const { id } = JSON.parse(command('xcrun', ['notarytool', 'submit', input, ...auth]))
    assert.match(id, /^[0-9a-f-]{36}$/i)
    console.log('Waiting for Apple notarization', id)
    const reply = retry('notarytool wait', () =>
      JSON.parse(command('xcrun', ['notarytool', 'wait', id, '--timeout', '20m', ...auth])))
    assert.equal(reply.status, 'Accepted', 'Notarization not accepted. Inspect the Apple submission log.')
    retry('stapler', () => run('xcrun', ['stapler', 'staple', target]))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

// Exercise only the notarized native runtime, in the packaging step without signing credentials.
export function checkUsbRuntime(app, scratch) {
  const folder = join(app, 'Contents/Resources/coredevice')
  if (!existsSync(folder)) return
  for (const arch of ['aarch64', 'x86_64']) {
    const zip = join(folder, 'python-' + arch + '.zip')
    assert.equal(sha(zip), readFileSync(zip + '.sha256', 'utf8').trim(), 'USB runtime digest mismatch')
  }
  const native = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
  const root = join(scratch, 'runtime')
  run('ditto', ['-x', '-k', join(folder, 'python-' + native + '.zip'), root])
  command(join(root, 'bin/python3.13'), ['-I', '-B', '-c', [
    'from pymobiledevice3.remote.userspace_tunnel import UserspaceRsdTunnel',
    'from pymobiledevice3.remote.core_device.hid_service import IndigoHIDService',
    'from pymobiledevice3.services.mobile_image_mounter import PersonalizedImageMounter'
  ].join('\n')], { cwd: root, env: { PATH: '/usr/bin:/bin', HOME: scratch }, timeout: 60000 })
  console.log('Verified USB runtime initialization on', native)
}

function pack(ctx) {
  const { app, name, dmg, updater, dist, dir, cli } = ctx
  signedApp(ctx, true)
  const scratch = temp()
  try {
    checkUsbRuntime(app, scratch)
    mkdirSync(dist)
    const root = join(scratch, 'image')
    mkdirSync(root)
    ditto(app, join(root, name + '.app'))
    symlinkSync('/Applications', join(root, 'Applications'))
    run('hdiutil', ['create', '-volname', name, '-srcfolder', root, '-format', 'UDZO', '-fs', 'HFS+', dmg])
    command('tar', ['-czf', updater, '-C', dir, name + '.app'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' }
    })
    // Install the same CLI version as the compile job before injecting the key.
    run('npm', ['install', '--prefix', join(process.env.RUNNER_TEMP, 'matrix-signer'), '--ignore-scripts',
      '--no-audit', '--no-fund', '--no-save', '@tauri-apps/cli@' + cli])
    rmSync(app, { recursive: true })
    rmSync(join(dir, 'entitlements.plist'))
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

// Tauri writes a base64-encoded minisign record. Verify both the prehashed
// payload and the signed trusted comment against the embedded updater key.
export function verifyUpdate(key, record, bytes) {
  const lines = value => Buffer.from(value, 'base64').toString().trim().split(/\r?\n/)
  const pk = Buffer.from(lines(key)[1], 'base64')
  const [, encoded, comment, binding] = lines(record)
  const sig = Buffer.from(encoded, 'base64')
  assert(pk.length === 42 && pk.toString('ascii', 0, 2) === 'Ed')
  assert(sig.length === 74 && sig.toString('ascii', 0, 2) === 'ED')
  assert(pk.subarray(2, 10).equals(sig.subarray(2, 10)))
  const publicKey = createPublicKey({
    format: 'der', type: 'spki',
    key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), pk.subarray(10)])
  })
  const payload = createHash('blake2b512').update(bytes).digest()
  assert(verify(null, payload, publicKey, sig.subarray(10)), 'Invalid updater signature')
  assert.match(comment, /^trusted comment: /)
  const trusted = Buffer.concat([sig.subarray(10), Buffer.from(comment.slice('trusted comment: '.length))])
  assert(verify(null, trusted, publicKey, Buffer.from(binding, 'base64')), 'Invalid updater comment')
  return comment.slice('trusted comment: '.length)
}

export function distribution({ pubkey, dist, dmg, updater }) {
  const expected = [dmg, updater, updater + '.sig']
  assert.deepEqual(readdirSync(dist).sort(), expected.map(p => basename(p)).sort())
  verifyUpdate(pubkey, readFileSync(updater + '.sig', 'utf8'), readFileSync(updater))
  return expected
}

function verifyRemote(ctx, file) {
  const scratch = temp()
  try {
    const dest = join(scratch, 'download')
    const url = 'https://api.tikmatrix.com/front-api/release/' + ctx.prefix + '/' + encodeURIComponent(basename(file))
    const proxy = localProxy()
    const route = proxy ? ['--proxy', proxy, '--noproxy', ''] : []
    run('curl', ['-q', '--fail', '--silent', '--show-error', '--connect-timeout', '15',
      '--max-time', proxy ? '900' : '180', '--speed-limit', '1024', '--speed-time', '60',
      '--write-out', 'Release download: %{size_download} bytes in %{time_total}s\n',
      ...route, '-o', dest, url])
    assert.equal(sha(dest), sha(file), 'Uploaded file mismatch')
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export function main(task) {
  const base = context()
  if (task === 'compile') return compile(base)
  const ctx = load(base)
  const { app, dir, dmg, updater } = ctx
  switch (task) {
    case 'sign-app':
      checkApp(ctx)
      run('bash', [join(tools, 'sign.sh'), app, join(dir, 'entitlements.plist')])
      return signedApp(ctx, false)
    case 'notarize-app':
      signedApp(ctx, false)
      notarize(ctx, true)
      return signedApp(ctx, true)
    case 'package':
      return pack(ctx)
    case 'sign-dmg':
      run('bash', [join(tools, 'sign.sh'), dmg])
      return signedDmg(ctx, false)
    case 'sign-updater':
      assert(process.env.TAURI_SIGNING_PRIVATE_KEY, 'Missing Tauri signing key')
      run('node', [join(process.env.RUNNER_TEMP, 'matrix-signer/node_modules/@tauri-apps/cli/tauri.js'),
        'signer', 'sign', updater])
      return distribution(ctx)
    case 'notarize-dmg':
      distribution(ctx)
      signedDmg(ctx, false)
      notarize(ctx, false)
      return signedDmg(ctx, true)
    case 'verify':
      distribution(ctx)
      signedDmg(ctx, true)
      return output('prefix', ctx.prefix)
    case 'upload-local':
      for (const file of distribution(ctx)) {
        const key = ctx.prefix + '/' + basename(file)
        if (Number(process.env.GITHUB_RUN_ATTEMPT) > 1 && localProxy()) {
          try {
            verifyRemote(ctx, file)
            console.log('Reusing verified upload', basename(file))
            continue
          } catch {
            console.log('Could not verify previous upload, uploading', basename(file))
          }
        }
        if (!put({ bucket: 'matrix', key, file, digest: sha(file) })) return
      }
      return output('uploaded', 'true')
    case 'confirm-upload':
      for (const file of distribution(ctx)) retry('Published file check', () => verifyRemote(ctx, file))
      return
    default:
      throw new Error('Unknown macOS stage')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv[2])
