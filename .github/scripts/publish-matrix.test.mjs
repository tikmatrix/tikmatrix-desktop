import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { brands } from './macos/common.mjs'
import { checkActive, confirm, prepare, publish } from './publish-matrix.mjs'

function fixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const id = Buffer.from('abcdefgh')
  const wrap = (...parts) => Buffer.concat(parts).toString('base64')
  const key = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)
  const pubkey = Buffer.from('comment\n' + wrap(Buffer.from('Ed'), id, key)).toString('base64')
  const config = { version: '1.2.3', plugins: { updater: { pubkey } } }
  const env = { BUILD_APPS: 'tikmatrix.pro', PLATFORMS: 'all', GRAY: '20',
    NOTES: 'First line\n"second" $(exit 99) & xyz', API_KEY: 'fixture', MCP_READONLY_BEARER_TOKEN: 'fixture' }
  const files = new Map()
  for (const name of brands.values()) {
    const stem = name + '_1.2.3_'
    files.set(stem + 'universal.dmg', Buffer.concat([Buffer.from('koly'), Buffer.alloc(508)]))
    files.set(stem + 'amd64.deb', Buffer.from('!<arch>\ndebian-binary   '))
    for (const suffix of ['x64_en-US.msi', 'universal.app.tar.gz']) {
      const file = stem + suffix
      const payload = Buffer.from('fixture')
      const signature = sign(null, createHash('blake2b512').update(payload).digest(), privateKey)
      const comment = 'timestamp:123456\tfile:' + file
      const binding = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey)
      const record = ['comment', wrap(Buffer.from('ED'), id, signature), 'trusted comment: ' + comment, wrap(binding)]
      files.set(file, payload)
      files.set(file + '.sig', Buffer.from(record.join('\n')).toString('base64'))
    }
  }
  const calls = []
  const get = url => {
    const filename = decodeURIComponent(new URL(url).pathname.split('/').at(-1))
    assert(files.has(filename), 'Missing ' + filename)
    return files.get(filename)
  }
  const put = async (url, req) => {
    assert.equal(req.method, 'PUT')
    calls.push({ op: url.split('/').at(-1), app: req.headers['X-App'], body: req.body })
    return { ok: true, status: 201 }
  }
  const rows = () => calls.filter(c => c.op === 'update_version_info').map(c => ({ app: c.app, ...JSON.parse(c.body) }))
  return { files, config, env, calls, get, put, run: (send = put) =>
    publish(config, env, get, send, plans => checkActive(plans, rows())) }
}

test('all brands publish one version with all four updater targets, retaining literal notes and gray input', async () => {
  const f = fixture()
  f.env.BUILD_APPS = 'all'
  await f.run()
  for (const [app, name] of brands) {
    const actions = f.calls.filter(c => c.app === app)
    assert.deepEqual(actions.map(c => c.op), ['update_version_info', ...Array(3).fill('update_download_url')])
    const m = JSON.parse(actions[0].body)
    assert.equal(m.version, 'v1.2.3')
    assert.equal(m.gray_percentage, 20)
    assert.equal(m.notes, f.env.NOTES)
    assert.deepEqual(m.notes_i18n, { en: f.env.NOTES })
    assert.equal(m.auto_rollout, undefined)
    assert.equal(m.stable_release, undefined)
    assert.deepEqual(Object.keys(m.platforms).sort(), ['darwin-aarch64','darwin-arm64','darwin-x86_64','windows-x86_64'])
    const prefix = 'https://api.tikmatrix.com/front-api/release/desktop/' + app + '/1.2.3/' + name + '_1.2.3_'
    for (const [target, record] of Object.entries(m.platforms)) {
      assert.equal(record.url, prefix + (target.startsWith('darwin') ? 'universal.app.tar.gz' : 'x64_en-US.msi'))
      assert.equal(record.signature, f.get(record.url + '.sig'))
    }
    assert.deepEqual(actions.slice(1).map(c => c.body), ['x64_en-US.msi', 'universal.dmg', 'amd64.deb'].map(x => prefix + x))
  }
})

for (const [first, missing] of [['windows','universal.app.tar.gz'], ['macos','x64_en-US.msi']]) {
  test(first + ' alone cannot publish a partial version, retry checks both packages', async () => {
    const f = fixture()
    f.env.PLATFORMS = first
    const file = 'TikMatrix Pro_1.2.3_' + missing
    const saved = f.files.get(file)
    f.files.delete(file)
    await assert.rejects(f.run(), /Missing/)
    assert.equal(f.calls.length, 0)
    f.files.set(file, saved)
    await f.run()
    assert.equal(f.calls.length, 2)
    assert.equal(Object.keys(JSON.parse(f.calls[0].body).platforms).length, 4)
  })
}

test('failed verification of the last brand blocks every write, even with valid signatures from a different brand', async () => {
  for (const [suffix, bad] of [['universal.app.tar.gz', Buffer.from('bad')], ['x64_en-US.msi.sig','wrong brand'],
    ['universal.dmg',Buffer.alloc(512)], ['amd64.deb',Buffer.alloc(20)]]) {
    const f = fixture()
    f.env.BUILD_APPS = 'all'
    f.files.set('IgMatrix_1.2.3_' + suffix, bad === 'wrong brand' ? f.files.get('TikMatrix_1.2.3_' + suffix) : bad)
    await assert.rejects(f.run())
    assert.equal(f.calls.length, 0)
  }
})

test('HTTP errors fail the workflow, retries read the files again and never send partial platform maps', async () => {
  const f = fixture()
  await assert.rejects(f.run(async (url, req) => {
    await f.put(url, req)
    return { ok: false, status: 503 }
  }), /HTTP 503/)
  assert.deepEqual(f.calls.map(c => c.op), ['update_version_info'])
  f.files.delete('TikMatrix Pro_1.2.3_universal.app.tar.gz.sig')
  await assert.rejects(f.run(), /Missing/)
  assert.equal(f.calls.length, 1)
})

test('Linux-only runs never change automatic updates, invalid inputs cannot broaden a rollout', async () => {
  const f = fixture()
  f.env.PLATFORMS = 'linux'
  await f.run()
  assert.deepEqual(f.calls.map(c => c.op), ['update_download_url'])
  for (const opts of [{ GRAY: '101' }, { GRAY: '10.5' }, { BUILD_APPS: 'invalid' }, { PLATFORMS: 'invalid' }]) {
    assert.throws(() => prepare(f.config, { ...f.env, ...opts }, f.get))
  }
})

test('both entry points require the selected builds at one commit and gate announcements on publication', () => {
  const yaml = name => readFileSync(new URL('../workflows/' + name + '.yml', import.meta.url), 'utf8')
  for (const name of ['build','build-matrix-all']) {
    const source = yaml(name)
    const job = source.split('\n  publish-matrix:\n')[1].split(/\n  [\w-]+:\n/)[0]
    assert.match(job, /!cancelled\(\) && !failure\(\)/)
    assert.match(job, /source_sha: .*needs.create-tag.outputs.source_sha/)
    assert.match(source, /matrix-desktop-release/)
    assert.equal(source.match(/branch: .*needs.create-tag.outputs.source_sha/g).length, 3)
    for (const os of ['windows','macos','linux']) {
      assert(job.includes("inputs.platforms != '" + os + "' || needs." + (name === 'build' ? '' : 'build-') + "matrix-" + os + ".result == 'success'"))
    }
    assert.match(source, /notify:\n    needs: .*publish-matrix/)
  }
  assert.match(yaml('build-matrix-all'), /inputs.announce_community && needs.publish-matrix.result == 'success'/)
  for (const name of ['build-matrix-windows','build-matrix-linux','build-matrix-macos','matrix-macos-brand']) {
    assert.doesNotMatch(yaml(name), /update-version\.js|update-download-url\.js|release\.mjs" register|update_version_info/)
  }
})

test('readback detects a mixed version, a missing architecture or a mismatched signature', () => {
  const f = fixture()
  const plans = prepare(f.config, f.env, f.get)
  const row = { app: 'tikmatrix.pro', ...plans[0].manifest }
  for (const change of [
    x => { x.version = 'v1.2.2' },
    x => { x.platforms['darwin-arm64'].url = x.platforms['darwin-arm64'].url.replaceAll('1.2.3','1.2.2') },
    x => { delete x.platforms['darwin-x86_64'] },
    x => { x.platforms['windows-x86_64'].signature = 'old' }
  ]) {
    const copy = structuredClone(row)
    change(copy)
    assert.throws(() => checkActive(plans, [copy]))
  }
  // The server can inherit a higher percentage without changing the signed files.
  checkActive(plans, [{ ...row, gray_percentage: 50 }])
})

test('cache lag retries only the read, a persistent mismatch fails publication', async () => {
  for (const persistent of [false, true]) {
    const f = fixture()
    let reads = 0
    const result = publish(f.config, f.env, f.get, f.put, plans =>
      confirm(plans, async () => {
        reads++
        const { app, manifest } = plans[0]
        return { items: persistent || reads === 1 ? [] : [{ app, ...manifest }] }
      }, async () => {}))
    if (persistent) await assert.rejects(result, /version did not switch/)
    else await result
    assert.equal(reads, persistent ? 5 : 2)
    assert.equal(f.calls.filter(c => c.op === 'update_version_info').length, 1)
  }
})

test('a reused platform changed under the same version blocks ALL writes, including Linux and DMG', async () => {
  for (const file of ['universal.dmg', 'amd64.deb', 'x64_en-US.msi', 'universal.app.tar.gz']) {
    const f = fixture()
    f.env.BUILD_APPS = 'all'
    const os = file.endsWith('deb') ? 'linux' : file.endsWith('msi') ? 'windows' : 'macos'
    const { proof } = await import('./matrix-resume.mjs')
    const proofs = {}
    for (const [app, name] of brands) {
      proofs[app] = proof(app, os, '1.2.3', filename => f.files.get(filename))
    }
    proofs.igmatrix['IgMatrix_1.2.3_' + file] = '0'.repeat(64)
    f.env.REUSED = JSON.stringify({ [os]: proofs })
    await assert.rejects(f.run(), /changed since/)
    assert.equal(f.calls.length, 0)
  }
})

test('no partial or out-of-scope proof can authorize a platform skip', async () => {
  for (const invalid of [{ windows: {} }, { macos: { 'tikmatrix.pro': {} } }, { linux: null }, { bad: {} }]) {
    const f = fixture()
    f.env.REUSED = JSON.stringify(invalid)
    await assert.rejects(f.run())
    assert.equal(f.calls.length, 0)
  }
})

test('new Mac build reuses the other two complete platforms and verifies before publishing', async () => {
  const { record, resume } = await import('./matrix-resume.mjs')
  const f = fixture()
  const env = { ...f.env, BUILD_APPS: 'all', APP_VERSION: f.config.version, GITHUB_RUN_ID: '20', PRIOR_RUN: '10',
    GITHUB_REPOSITORY: 'test', SOURCE_SHA: 'a'.repeat(40), CORE_SHA: 'b'.repeat(40), GITHUB_SHA: 'c'.repeat(40) }
  const prior = (os, app) => os === 'macos' ? null : record({ ...env, PLATFORM: os, BRAND: app,
    GITHUB_RUN_ID: '10' }, name => f.files.get(name))
  const complete = resume(env, prior, f.get)
  assert.deepEqual(Object.keys(complete), ['windows','linux'])
  for (const k of ['SOURCE_SHA','CORE_SHA','GITHUB_SHA','PRIOR_RUN','APP_VERSION']) {
    assert.throws(() => resume({ ...env, [k]: k === 'PRIOR_RUN' ? '99' : k === 'APP_VERSION' ? '1.2.4' : '0'.repeat(40) }, prior, f.get))
  }
  const missing = resume(env, (os, app) => os === 'windows' && app === 'igmatrix' ? null : prior(os, app), f.get)
  assert.deepEqual(Object.keys(missing), ['linux'])
  const stale = resume(env, prior, u => u.endsWith('deb') ? Buffer.from('different') : f.get(u))
  assert.deepEqual(Object.keys(stale), ['windows'])
  Object.assign(f.env, { BUILD_APPS: 'all', REUSED: JSON.stringify(complete) })
  await f.run()
  assert.equal(f.calls.length, 12)
  for (const req of f.calls.filter(c => c.op === 'update_version_info')) {
    assert.equal(Object.keys(JSON.parse(req.body).platforms).length, 4)
  }
})
