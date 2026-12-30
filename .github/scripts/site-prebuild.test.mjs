import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { archive, validate } from './site-prebuild.mjs'

const env = { GROUP: 'TikMatrix', GITHUB_REF: 'refs/heads/main', GITHUB_REPOSITORY: 'test/desktop',
  PRODUCT_SHA: '1'.repeat(40), CONFIG_SHA: '2'.repeat(40), GITHUB_SHA: '3'.repeat(40),
  SITES: JSON.stringify([{name:'igmatrix'}, {name:'tikmatrix'}]), SITE: 'tikmatrix', BUILD_ONLY: 'true' }
const up = { ...env, BUILD_ONLY: 'false', PREBUILT_RUN: '10', CLIENT_RUN: '11', IOS_RUN: '12' }
function read(e, path) {
  const id = path.split('/')[0]
  const kind = {10:'deploy-site',11:'build-matrix-all',12:'build-ios-packages'}[id]
  if (path.includes('/artifacts')) return { artifacts: [{name: 'published-' + kind + '-' + env.PRODUCT_SHA, expired: false}] }
  const repo = { full_name: env.GITHUB_REPOSITORY }
  return { id: Number(id), repository: repo, head_repository: repo, event:'workflow_dispatch',
    path: '.github/workflows/' + kind + '.yml', head_sha: env.GITHUB_SHA, head_branch:'main',
    status: 'completed', conclusion:'success' }
}

test('ordinary sites and build-only never require previous runs. Promotion requires both published workflows', () => {
  validate({GROUP:'VideoMagic', BUILD_ONLY:'false'}, assert.fail)
  validate(env, assert.fail)
  validate(up, read)
  for (const change of [{ GROUP:'MaskMatrix' },{ PREBUILT_RUN: '12' },{ IOS_RUN:'' },{ CLIENT_RUN:'../' },
    { GITHUB_REF:'refs/heads/dev' }, { BUILD_ONLY:'true' }, { PRODUCT_SHA:'b'.repeat(40) }, { SITES:'[]' }])
    assert.throws(() => validate({ ...up, ...change }, read))
  for (const change of [{ conclusion:'failure' }, { status:'queued' }, { head_branch:'dev' },
    { head_sha:'4'.repeat(40) }, { event:'pull_request' }, { path:'other' }, { head_repository:{ full_name:'fork' } }])
    assert.throws(() => validate(up, (e,p) => ({...read(e,p), ...change})))
  for (const key of ['11','12']) {
    assert.throws(() => validate(up, (e,p) => p.startsWith(key+'/') ? {artifacts:[]} : read(e,p)))
  }
})

test('promotion rejects changed archives, brand, product, workflow, config and build variables', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'site-test-'))
  const cwd = process.cwd()
  process.chdir(dir)
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive:true, force:true }) })
  const file = 'build-tikmatrix.tar.gz'
  writeFileSync(file, 'prepared')
  await archive(env, assert.fail)
  const download = (id, name) => {
    assert.equal(id, '10')
    assert.equal(name, 'prebuilt-tikmatrix')
  }
  await archive(up, download)
  for (const key of ['PRODUCT_SHA','CONFIG_SHA','GITHUB_SHA','DISCORD_INVITE_URL'])
    await assert.rejects(archive({ ...up, [key]: '4'.repeat(40) }, download), /changed/)
  await assert.rejects(archive({ ...up, SITE:'igmatrix' }, () => {}))
  writeFileSync(file, 'changed')
  await assert.rejects(archive(up, download), /changed/)
})

test('deploy uses only this run after both sites have passed, no deploy or notice on a prebuild', () => {
  const yaml = readFileSync(new URL('../workflows/deploy-site.yml', import.meta.url),'utf8')
  const [before,deploy] = yaml.split('\n  deploy:\n')
  assert(!before.includes('SSH_PRIVATE_KEY'))
  assert.match(before, /if: inputs.prebuilt_run == ''\s+env:\s+DISCORD_INVITE_URL/)
  assert.match(before, /site-prebuild.mjs archive[\s\S]+name: build-artifact-/)
  assert.match(deploy, /!inputs.build_only && needs.prepare.result == 'success' && needs.build.result == 'success'/)
  assert.match(deploy, /if: always\(\) && !inputs.build_only/)
  assert(!deploy.includes('run-id:'))
})
