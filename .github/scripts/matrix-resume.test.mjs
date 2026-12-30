import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { brands } from './macos/common.mjs'
import { proof } from './matrix-resume.mjs'

test('run history and checksum receipts authorize only complete platforms before registration', t => {
  const root = mkdtempSync(join(tmpdir(),'platform-retry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = fileURLToPath(new URL('./matrix-resume.mjs', import.meta.url))
  const env = { PATH: root + ':' + process.env.PATH, GITHUB_REF: 'refs/heads/main',
    GITHUB_REPOSITORY: 'test/desktop', SOURCE_SHA:'a'.repeat(40), CORE_SHA:'b'.repeat(40), GITHUB_SHA:'c'.repeat(40),
    APP_VERSION: '1.2.3', PLATFORMS: 'all', BUILD_APPS:'all', GITHUB_OUTPUT:join(root,'output'),
    GITHUB_RUN_ID:'11', PRIOR_RUN:'10', RUNNER_TEMP:root, TMPDIR:root }
  const run = (mode, changes) => spawnSync(process.execPath,[file,mode],{
    encoding:'utf8', env:{...env,...changes}, cwd:root, timeout:12000
  })
  const repository = {full_name:env.GITHUB_REPOSITORY}
  writeFileSync(join(root,'prior'), JSON.stringify({id:10, status:'completed',conclusion:'cancelled',repository,
    head_repository:repository, head_sha:env.GITHUB_SHA, head_branch:'main', event:'workflow_dispatch',
    path:'.github/workflows/build-matrix-all.yml'}))
  const jobs = []
  for (const platform of ['windows','linux','macos']) {
    for (const app of brands.keys()) {
      const dir = join(root, 'matrix-proof-' + platform + '-' + app)
      mkdirSync(dir)
      proof(app,platform,env.APP_VERSION, name => { writeFileSync(join(root,name),name); return name })
      const r = run('record', {GITHUB_RUN_ID:'10', PLATFORM:platform, RUNNER_TEMP:dir,
        R2_RELEASE_DIR:'desktop/' + app + '/1.2.3', RELEASE_DIR:root})
      assert.equal(r.status,0,r.stderr)
      jobs.push({ name:'build-matrix-' + platform + ' / build-' + app.replace('.', '-') +
        (platform === 'macos' ? ' / upload' : ''), conclusion: platform === 'macos' ? 'failure' : 'success' })
    }
  }
  writeFileSync(join(root,'gh'), `#!/bin/bash
set -eu
case "$1" in
api) case "$2" in */jobs*) cat jobs;; */10) cat prior;; *) exit 1;; esac;;
run) [[ "$2" == download && "$3" == 10 && "$8" == --dir ]]; cp -R matrix-proof-* "$9/";;
*) exit 2;;
esac`, {mode:0o700})
  writeFileSync(join(root,'curl'), `#!/bin/bash
set -eu
url="\${!#}"
[[ "$url" == https://api.tikmatrix.com/front-api/release/desktop/* ]]
name="\${url##*/}"
cat "\${name//%20/ }"`, {mode:0o700})
  const plan = (change = {}) => {
    writeFileSync(join(root,'jobs'),JSON.stringify({ total_count:jobs.length,jobs }))
    writeFileSync(env.GITHUB_OUTPUT,'')
    const result=run('plan',change)
    return { ...result, out: readFileSync(env.GITHUB_OUTPUT,'utf8') }
  }
  const r = plan()
  assert.equal(r.status,0,r.stderr)
  assert.match(r.out,/windows=true/)
  assert.match(r.out,/linux=true/)
  assert.doesNotMatch(r.out,/macos=true/)
  assert.notEqual(plan({CORE_SHA:'d'.repeat(40)}).status,0)
  writeFileSync(join(root,'IgMatrix_1.2.3_amd64.deb'),'drift')
  assert.doesNotMatch(plan().out,/linux=true/)
  jobs.push({name:'publish-matrix / publish', conclusion:'failure'})
  assert.match(plan().stderr,/Publication already attempted/)
})
