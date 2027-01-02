import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { objectKey, previous, retirementKeys } from './checkpoint.mjs'
import { retry } from './common.mjs'
import { checkUsbRuntime, verifyUpdate } from './release.mjs'

const script = name => fileURLToPath(new URL(name, import.meta.url))
const base = {
  BRAND: 'tikmatrix.pro', GITHUB_RUN_ID: '100', GITHUB_REPOSITORY_ID: '20',
  SOURCE_SHA: 'a'.repeat(40)
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'matrix-stage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const dir of ['store', 'ci', 'bin', 'test-temp']) mkdirSync(join(root, dir))
  const env = {
    ...base, PATH: join(root, 'bin') + ':' + process.env.PATH,
    RUNNER_TEMP: join(root, 'test-temp'), GITHUB_OUTPUT: join(root, 'out')
  }
  function tool(name, body) {
    const file = join(root, 'bin', name)
    writeFileSync(file, '#!/bin/bash\nset -eu\n' + body + '\n')
    chmodSync(file, 0o700)
  }
  function execute(file, task, extra = {}) {
    return spawnSync(process.execPath, [script(file), task], {
      cwd: root, env: { ...env, ...extra }, encoding: 'utf8', timeout: 15000
    })
  }
  return { root, env, tool, execute, dir: join(root, 'ci/.mac-stage') }
}

test('private paths bind the producing job, actual source, run, repository, brand and digest', () => {
  const a = '1'.repeat(64)
  const key = objectKey('compile', a, base)
  for (const change of [{ BRAND: 'igmatrix' }, { GITHUB_RUN_ID: '101' },
    { GITHUB_REPOSITORY_ID: '21' }, { SOURCE_SHA: 'b'.repeat(40) }]) {
    assert.notEqual(objectKey('compile', a, { ...base, ...change }), key)
  }
  assert.equal(objectKey('compile', a, { ...base, GITHUB_RUN_ATTEMPT: '2' }), key)
  assert.notEqual(objectKey('sign-app', a, base), key)
  assert.notEqual(objectKey('compile', '2'.repeat(64), base), key)
  assert.throws(() => objectKey('upload', a, base))
  assert.throws(() => objectKey('compile', '', base))
  assert.throws(() => objectKey('package', a, { ...base, BRAND: '../bad' }))
})

test('failed stage restores identical input on a fresh runner without a compile. Corruption stops before extraction', t => {
  const { root, dir, tool, execute } = fixture(t)
  tool('curl', [
    'read -r auth',
    '[[ "$auth" == *fake-secret* && "$*" != *fake-secret* ]]',
    'while (($#)); do',
    ' case "$1" in',
    '  --output) dest="$2";shift;;',
    '  --upload-file) src="$2";shift;;',
    '  --request) operation="$2";shift;;',
    '  https://*.r2.cloudflarestorage.com/tikmatrix-private/ci/macos/*) file="store/$(basename "$1")";;',
    ' esac; shift',
    'done',
    'case "$operation" in PUT) cp "$src" "$file";; GET) cp "$file" "$dest";; *) exit 1;; esac',
    'printf 200'
  ].join('\n'))
  const env = { R2_ACCOUNT: 'a'.repeat(32), R2_ACCESS: 'test', R2_SECRET: 'fake-secret' }
  const checkpoint = (task, job, digest = '') => execute('checkpoint.mjs', task, {
    ...env, INPUT_DIGEST: digest, MACOS_STAGE: job
  })
  const app = join(dir, 'TikMatrix Pro.app')
  mkdirSync(app, { recursive: true })
  writeFileSync(join(app, 'binary'), 'compiled-once', { mode: 0o755 })
  writeFileSync(join(dir, 'entitlements.plist'), 'entitlements')
  writeFileSync(join(dir, 'meta.json'), '{}')
  writeFileSync(join(dir, 'private.p8'), 'unexpected')
  assert.notEqual(checkpoint('save', 'compile').status, 0)
  assert.deepEqual(readdirSync(join(root, 'store')), [])
  rmSync(join(dir, 'private.p8'))
  const saved = checkpoint('save', 'compile')
  assert.equal(saved.status, 0, saved.stderr)
  const digest = readFileSync(join(root, 'out'), 'utf8').match(/^digest=(.+)$/m)[1]
  for (let n = 0; n < 2; n++) {
    rmSync(dir, { recursive: true })
    const restored = checkpoint('restore', 'sign-app', digest)
    assert.equal(restored.status, 0, restored.stderr)
    assert.equal(readFileSync(join(app, 'binary'), 'utf8'), 'compiled-once')
    writeFileSync(join(app, 'binary'), 'partially signed')
  }
  rmSync(dir, { recursive: true })
  writeFileSync(join(root, 'store', digest + '.tar.gz'), 'changed')
  const bad = checkpoint('restore', 'sign-app', digest)
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /does not match upstream/)
  assert.deepEqual(readdirSync(join(root, 'ci')), [])
  assert.deepEqual(readdirSync(join(root, 'test-temp')), [])
})

test('timestamp outage retries codesign only and removes temporary credentials', t => {
  const { root, env, tool } = fixture(t)
  tool('security', [
    'case "$1" in',
    ' list-keychains) if [[ $# -eq 3 ]]; then echo \'    "/tmp/Existing Login.keychain-db"\'; else echo "$#|$5|${6:-}" >>search; fi ;;',
    ' find-identity) echo \' 1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Fixture Identity"\' ;;',
    ' delete-keychain) echo cleanup >>record ;;',
    'esac'
  ].join('\n'))
  tool('sleep', 'exit 0')
  tool('codesign', [
    'echo "$*" >>record',
    'if [ ! -f failed ]; then touch failed; echo "The timestamp service is not available." >&2; exit 1; fi'
  ].join('\n'))
  const signApp = () => spawnSync('bash', [script('sign.sh'), 'Test.app', 'entitlements.plist'], {
    cwd: root, encoding: 'utf8', env: {
      ...env, APPLE_CERTIFICATE: 'dGVzdA==', APPLE_CERTIFICATE_PASSWORD: 'dummy',
      APPLE_SIGNING_IDENTITY: 'Fixture Identity'
    }
  })
  const result = signApp()
  assert.equal(result.status, 0, result.stderr)
  const calls = readFileSync(join(root, 'record'), 'utf8').trim().split('\n')
  assert.equal(calls.length, 3)
  assert.equal(calls[0], calls[1])
  assert.match(calls[0], /--timestamp .*--options runtime --entitlements/)
  assert.match(calls[0], /--sign A{40} /)
  const search = () => readFileSync(join(root, 'search'), 'utf8').trim().split('\n')
  assert.match(search()[0], /^6\|.*developer\.keychain-db\|.*Existing Login.keychain-db$/)
  assert.equal(search()[1], '5|/tmp/Existing Login.keychain-db|')
  assert.equal(calls[2], 'cleanup')
  tool('codesign', 'echo bad >>record; echo "invalid identity" >&2; exit 1')
  assert.equal(signApp().status, 1)
  assert.equal(search()[3], search()[1])
  assert.equal(readFileSync(join(root, 'record'), 'utf8').split('bad').length, 2)
  assert.deepEqual(readdirSync(join(root, 'test-temp')), [])
})

test('transient retries end at the limit', () => {
  let attempts = 0
  assert.throws(() => retry('temporary', () => { attempts++; throw new Error('bad') }, 3, () => {}))
  assert.equal(attempts, 3)
})

test('missing or ambiguous certificate never signs and restores an empty search list', t => {
  const { root, env, tool } = fixture(t)
  tool('security', [
    'case "$1" in',
    ' list-keychains) if [[ $# -gt 3 ]]; then echo "$#" >>counts; fi ;;',
    ' find-identity) for item in 1 2; do echo \' 1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Duplicate"\'; done ;;',
    'esac'
  ].join('\n'))
  tool('codesign', 'touch unexpected')
  for (const identity of ['Missing', 'Duplicate']) {
    const result = spawnSync('/bin/bash', [script('sign.sh'), 'Test.dmg'], {
      cwd: root, encoding: 'utf8', env: {
        ...env, APPLE_CERTIFICATE: 'dGVzdA==', APPLE_CERTIFICATE_PASSWORD: 'dummy',
        APPLE_SIGNING_IDENTITY: identity
      }
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /Expected one valid signing identity/)
    assert.equal(readdirSync(root).includes('unexpected'), false)
  }
  assert.equal(readFileSync(join(root, 'counts'), 'utf8'), '5\n4\n5\n4\n')
  assert.deepEqual(readdirSync(join(root, 'test-temp')), [])
})

function signedUpdate() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const encoded = (...inputs) => Buffer.concat(inputs).toString('base64')
  const wrap = text => Buffer.from(text).toString('base64')
  const id = Buffer.from('12345678')
  const payload = Buffer.from('release')
  const pk = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  const key = wrap('comment\n' + encoded(Buffer.from('Ed'), id, pk))
  const sig = sign(null, createHash('blake2b512').update(payload).digest(), privateKey)
  const auth = sign(null, Buffer.concat([sig, Buffer.from('original')]), privateKey)
  const text = 'comment\n' + encoded(Buffer.from('ED'), id, sig) + '\ntrusted comment: original\n' + encoded(auth)
  return { key, text, wrap, encoded, pk, payload }
}

test('updater payload, public key and trusted comment must match', () => {
  const { key, text, wrap, encoded, pk, payload } = signedUpdate()
  verifyUpdate(key, wrap(text), payload)
  assert.throws(() => verifyUpdate(key, wrap(text), Buffer.from('changed')))
  assert.throws(() => verifyUpdate(key, wrap(text.replace('original', 'changed')), payload))
  assert.throws(() => verifyUpdate(wrap('comment\n' + encoded(Buffer.from('Ed'), Buffer.alloc(8), pk)), wrap(text), payload))
})

function writeFixture(dir) {
  const contents = join(dir, 'TikMatrix Pro.app/Contents')
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  writeFileSync(join(contents, 'MacOS/TikMatrix'), 'binary')
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    brand: base.BRAND, source: base.SOURCE_SHA, core: 'b'.repeat(40),
    version: '1.2.3', cli: '2.11.4', prefix: 'desktop/tikmatrix.pro/1.2.3'
  }))
}

test('rejected app notarization cannot staple or publish. Retrying accepts the signed input', t => {
  const { root, dir, tool, execute } = fixture(t)
  writeFixture(dir)
  tool('plutil', [
    'case "$2" in',
    ' CFBundleIdentifier) echo com.tikmatrix.pro ;;',
    ' CFBundleShortVersionString) echo 1.2.3 ;;',
    ' CFBundleExecutable) echo TikMatrix ;;',
    ' *) exit 1 ;; esac'
  ].join('\n'))
  tool('codesign', 'echo "Authority=Developer ID Application: Test" >&2; echo "Timestamp=Test" >&2; echo "flags=0x10000(runtime)" >&2')
  for (const cmd of ['ditto', 'lipo', 'spctl']) tool(cmd, 'exit 0')
  tool('xcrun', [
    'echo "$1 $2" >>events',
    'case "$1 $2" in',
    ' "notarytool submit") echo \'{"id":"00000000-0000-0000-0000-000000000000"}\' ;;',
    ' "notarytool wait") printf \'{"status":"%s"}\' "$OUTCOME" ;;',
    ' "stapler staple"|"stapler validate") exit 0 ;;',
    ' *) exit 1 ;; esac'
  ].join('\n'))
  const run = outcome => execute('release.mjs', 'notarize-app', {
    APPLE_API_KEY: 'dummy', APPLE_API_ISSUER: 'dummy', APPLE_API_KEY_P8_BASE64: 'ZHVtbXk=', OUTCOME: outcome
  })
  const failed = run('Invalid')
  assert.notEqual(failed.status, 0)
  assert.match(failed.stderr, /Notarization not accepted/)
  assert.equal(readFileSync(join(root, 'events'), 'utf8'), 'notarytool submit\nnotarytool wait\n')
  assert.deepEqual(readdirSync(join(root, 'test-temp')), [])
  const second = run('Accepted')
  assert.equal(second.status, 0, second.stderr)
  assert.match(readFileSync(join(root, 'events'), 'utf8'), /stapler staple\nstapler validate\n$/)
})

function readyFixture(t) {
  const kit = fixture(t)
  const { dir } = kit
  const target = join(dir, 'release')
  mkdirSync(target, { recursive: true })
  const { key: pubkey, text, wrap, payload } = signedUpdate()
  const record = wrap(text)
  const prefix = join(target, 'TikMatrix Pro_1.2.3_universal')
  writeFileSync(prefix + '.app.tar.gz', payload)
  writeFileSync(prefix + '.app.tar.gz.sig', record)
  writeFileSync(prefix + '.dmg', 'disk')
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    brand: base.BRAND, source: base.SOURCE_SHA, core: 'b'.repeat(40), pubkey,
    version: '1.2.3', cli: '2.11.4', prefix: 'desktop/tikmatrix.pro/1.2.3'
  }))
  return { ...kit, target }
}

test('an upload retry uses the same three files and rejects unrecognized files', t => {
  const { tool, execute, target, root } = readyFixture(t)
  tool('curl', [
    '[[ "$*" == *tikmatrix.pro/1.2.3/TikMatrix%20Pro_1.2.3_universal.* ]]',
    'echo checked >>calls',
    'while [[ "$1" != "-o" ]]; do shift; done',
    'if [[ -n "$CORRUPT" ]]; then echo changed >"$2"; else cp "ci/.mac-stage/release/$(basename "$3" | sed "s/%20/ /g")" "$2"; fi'
  ].join('\n'))
  // Drop sleep in this isolated process while retaining all retry attempts.
  writeFileSync(join(root, 'no-wait.cjs'), 'Atomics.wait = () => {}')
  const confirm = corrupt => execute('release.mjs', 'confirm-upload', {
    NODE_OPTIONS: '--require=./no-wait.cjs', CORRUPT: corrupt
  })
  const bad = confirm('1')
  assert.notEqual(bad.status, 0)
  assert.match(bad.stderr, /Uploaded file mismatch/)
  const good = confirm('')
  assert.equal(good.status, 0, good.stderr)
  assert.equal(readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').length, 6)
  writeFileSync(join(target, 'stale.dmg'), 'old')
  assert.notEqual(confirm('').status, 0)
})

test('workflow routes each brand to the same isolated dependency graph', () => {
  const stages = readFileSync(script('../../workflows/matrix-macos-brand.yml'), 'utf8')
  const wrapper = readFileSync(script('../../workflows/build-matrix-macos.yml'), 'utf8')
  for (const brand of ['tikmatrix.pro', 'tikmatrix', 'igmatrix']) assert(wrapper.includes('brand: ' + brand + '\n'))
  for (const [job, producer] of Object.entries(previous)) {
    const body = stages.split('\n  ' + job + ':\n')[1].split(/\n  [\w-]+:\n/)[0]
    assert(body.includes('MACOS_STAGE: ' + job + '\n'))
    assert(body.includes('needs.' + producer + '.outputs.digest'))
    assert(body.includes('*restore') || body.includes('&restore'))
    assert(!body.includes('rust-toolchain'))
    assert(body.includes('needs: ' + producer + '\n'))
  }
  assert(stages.includes('MACOS_STAGE: compile\n'))
  assert.match(stages, /  retire:\n    needs: \[compile, sign-app, notarize-app, package, notarize-dmg, upload\][\s\S]+checkpoint.mjs" retire/)
  assert.doesNotMatch(stages, /release.mjs" register/)
  assert.equal(stages.match(/rust-toolchain@/g).length, 1)
  assert.equal(stages.match(/r2-bucket: matrix/g).length, 1)
  assert.equal(stages.match(/actions\/upload-artifact/g).length, 1)
  assert.match(stages, /actions\/upload-artifact[^]+?path: \$\{\{ runner.temp \}\}\/proof.json/)
})

test('only exact digests from five successful jobs in this run can be retired', () => {
  const stages = [...new Set(Object.values(previous))]
  const jobs = Object.fromEntries(stages.map(stage => [stage, {
    result: 'success', outputs: { digest: 'f'.repeat(64) }
  }]))
  jobs.upload = { result: 'success', outputs: {} }
  const keys = retirementKeys(jobs, base)
  assert.equal(keys.length, 5)
  for (const stage of stages) assert(keys.includes(objectKey(stage, 'f'.repeat(64), base)))
  assert(keys.every(key => key.startsWith('ci/macos/v1/20/100/tikmatrix.pro/')))
  jobs.compile.outputs.digest = '../other'
  assert.throws(() => retirementKeys(jobs, base))
  jobs.compile.outputs.digest = 'f'.repeat(64)
  jobs.upload.result = 'failure'
  assert.throws(() => retirementKeys(jobs, base))
})

test('local upload verifies distribution and leaves the original action enabled without a proxy', t => {
  const { tool, execute, target, root } = readyFixture(t)
  tool('curl', 'exit 91')
  const r = execute('release.mjs', 'upload-local', { MACOS_RUNNER: 'github-hosted', RUNNER_OS: 'macOS' })
  assert.equal(r.status, 0, r.stderr)
  assert(!readdirSync(root).includes('out'))
  writeFileSync(join(target, 'extra'), 'old')
  assert.notEqual(execute('release.mjs', 'upload-local').status, 0)
  const workflow = readFileSync(script('../../workflows/matrix-macos-brand.yml'), 'utf8')
  assert.match(workflow, /MACOS_RUNNER: \$\{\{ inputs.macos_runner \}\}/)
  assert.match(workflow, /release.mjs" verify[\s\S]*id: local_upload[\s\S]*release.mjs" upload-local[\s\S]*if: steps.local_upload.outputs.uploaded != 'true'[\s\S]*release.mjs" confirm-upload/)
})

test('full dedicated Mac chain makes two PUTs, verifies local restores and recovers from remote backups', t => {
  const { root, dir, tool, execute } = fixture(t)
  tool('curl', [
    'read -r auth',
    'while (($#)); do',
    ' case "$1" in',
    '  --output) dest="$2";shift;;',
    '  --upload-file) src="$2";shift;;',
    '  --request) operation="$2";shift;;',
    '  https://*.r2.cloudflarestorage.com/tikmatrix-private/ci/macos/*) file="store/$(basename "$1")";;',
    ' esac; shift',
    'done',
    'echo "$operation" >> calls',
    'case "$operation" in PUT) cp "$src" "$file";; GET) cp "$file" "$dest";; *) exit 1;; esac',
    'printf 200'
  ].join('\n'))
  const env = { HOME: root, RUNNER_OS: 'macOS', MACOS_RUNNER: 'self-hosted', LOCAL_CHECKPOINTS: 'true',
    R2_ACCOUNT: 'a'.repeat(32), R2_ACCESS: 'test', R2_SECRET: 'fake-secret' }
  const cache = join(root, 'Library/Caches/tikmatrix-mac-checkpoints-v1')
  const call = (mode, stage, extra) => execute('checkpoint.mjs', mode, { ...env, MACOS_STAGE: stage, ...extra })
  const ok = r => assert.equal(r.status, 0, r.stderr)
  const jobs = { upload: { result: 'success' } }
  const app = join(dir, 'TikMatrix Pro.app')
  mkdirSync(app, { recursive: true })
  writeFileSync(join(dir, 'entitlements.plist'), 'plist')
  for (const [child, stage] of Object.entries(previous)) {
    if (stage === 'package') {
      rmSync(dir, { recursive: true })
      mkdirSync(join(dir, 'release'), { recursive: true })
    }
    writeFileSync(join(dir, 'meta.json'), stage)
    rmSync(join(root, 'out'), { force: true })
    ok(call('save', stage))
    const outputs = Object.fromEntries(readFileSync(join(root,'out'),'utf8').trim().split('\n').map(s => s.split('=')))
    jobs[stage] = { result: 'success', outputs }
    const { digest, storage } = outputs
    const input = { INPUT_DIGEST: digest, INPUT_STORAGE: storage }
    rmSync(dir, { recursive: true })
    const cached = join(cache, readdirSync(cache).find(f => f.endsWith(digest + '.tar.gz')))
    if (stage === 'sign-app') {
      const good = readFileSync(cached)
      writeFileSync(cached, 'bad')
      assert.match(call('restore', child, input).stderr, /Re-run producer job: sign-app/)
      writeFileSync(cached, good)
      for (const changed of [{ GITHUB_RUN_ID: '200' }, { SOURCE_SHA: 'e'.repeat(40) }, { BRAND: 'igmatrix' }])
        assert.notEqual(call('restore', child, { ...input, ...changed }).status, 0)
    }
    ok(call('restore', child, input))
    assert.equal(readFileSync(join(dir, 'meta.json'), 'utf8'), stage)
    if (stage === 'notarize-dmg') {
      assert.deepEqual(readFileSync(join(root,'calls'),'utf8').trim().split('\n'), ['PUT','PUT'])
      writeFileSync(cached, 'broken')
      rmSync(dir, { recursive: true })
      ok(call('restore', child, input))
      assert.equal(readFileSync(join(dir,'meta.json'),'utf8'), stage)
    }
  }
  assert.equal(retirementKeys(jobs, base).length, 2)
  ok(call('clean', 'upload'))
  assert.deepEqual(readdirSync(cache), [])
  assert.deepEqual(readFileSync(join(root,'calls'),'utf8').trim().split('\n'), ['PUT','PUT','GET'])
})

test('both USB runtime bundles must match their manifests before packaging', t => {
  const { root } = fixture(t)
  checkUsbRuntime(root, root) // older releases do not ship these archives
  const dir = join(root, 'Contents/Resources/coredevice')
  mkdirSync(dir, { recursive: true })
  for (const arch of ['aarch64', 'x86_64']) {
    const zip = join(dir, 'python-' + arch + '.zip')
    writeFileSync(zip, 'fixture')
    writeFileSync(zip + '.sha256', 'invalid')
    assert.throws(() => checkUsbRuntime(root, root), /digest mismatch/)
    writeFileSync(zip + '.sha256', createHash('sha256').update('fixture').digest('hex'))
  }
})
