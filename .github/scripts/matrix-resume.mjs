// Only final package digests cross run boundaries. Never import a binary,
// unsigned build directory or a URL supplied by a previous workflow.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { brands, output } from './macos/common.mjs'

const files = {
  windows: ['x64_en-US.msi', 'x64_en-US.msi.sig'],
  macos: ['universal.dmg', 'universal.app.tar.gz', 'universal.app.tar.gz.sig'],
  linux: ['amd64.deb']
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const selected = app => app === 'all' ? [...brands.keys()] : [app]

function names(app, platform, version) {
  assert(brands.has(app) && Object.hasOwn(files, platform))
  assert.match(version, /^\d+\.\d+\.\d+$/)
  return files[platform].map(suffix => [brands.get(app), version, suffix].join('_'))
}

export function proof(app, platform, version, read) {
  return Object.fromEntries(names(app, platform, version).map(name => [name, digest(read(name))]))
}

function binding(env, run, app, platform) {
  for (const sha of [env.SOURCE_SHA, env.CORE_SHA, env.GITHUB_SHA]) assert.match(sha, /^[a-f0-9]{40}$/)
  assert.match(run, /^[1-9]\d*$/)
  return digest(JSON.stringify([1, env.GITHUB_REPOSITORY, run, env.GITHUB_SHA, env.SOURCE_SHA,
    env.CORE_SHA, env.APP_VERSION, app, platform]))
}

export function record(env, read) {
  const { BRAND: app, PLATFORM: platform } = env
  return { binding: binding(env, env.GITHUB_RUN_ID, app, platform),
    hashes: proof(app, platform, env.APP_VERSION, read) }
}

export function trustedRun(run, env, workflow, conclusions) {
  assert.match(env.PRIOR_RUN, /^[1-9]\d*$/)
  assert.equal(env.GITHUB_REF, 'refs/heads/main')
  assert.equal(String(run.id), env.PRIOR_RUN)
  assert.notEqual(String(run.id), env.GITHUB_RUN_ID)
  assert.equal(run.head_repository.full_name, env.GITHUB_REPOSITORY)
  assert.equal(run.repository.full_name, env.GITHUB_REPOSITORY)
  assert.equal(run.path, '.github/workflows/' + workflow + '.yml')
  assert.equal(run.head_branch, 'main')
  assert.equal(run.head_sha, env.GITHUB_SHA, 'Workflow revision changed')
  assert.equal(run.event, 'workflow_dispatch')
  assert.equal(run.status, 'completed')
  assert(conclusions.includes(run.conclusion), 'Unexpected run conclusion')
}

export function resume(env, receipt, get) {
  assert.equal(env.PLATFORMS, 'all')
  const reused = {}
  for (const os of Object.keys(files)) {
    const group = {}
    for (const app of selected(env.BUILD_APPS)) {
      const r = receipt(os, app)
      if (!r) break
      assert.equal(r.binding, binding(env, env.PRIOR_RUN, app, os), 'Different release inputs')
      let actual
      try {
        actual = proof(app, os, env.APP_VERSION, filename => get(
          'https://api.tikmatrix.com/front-api/release/desktop/' + app + '/' + env.APP_VERSION +
          '/' + encodeURIComponent(filename)))
      } catch {
        console.warn('Could not confirm stored files, rebuilding ' + os)
        break
      }
      if (!Object.keys(actual).every(name => actual[name] === r.hashes[name])) break
      group[app] = actual
    }
    if (Object.keys(group).length === selected(env.BUILD_APPS).length) reused[os] = group
  }
  return reused
}

// Verify again at the publication barrier using the exact bytes consumed by
// the signature/format checks, before the first update or download URL write.
export function guardDownloads(config, env, get) {
  const reused = JSON.parse(env.REUSED || '{}')
  const expected = new Map()
  assert(reused && !Array.isArray(reused) && typeof reused === 'object')
  for (const [os, group] of Object.entries(reused)) {
    assert.equal(env.PLATFORMS, 'all')
    assert.deepEqual(Object.keys(group).sort(), selected(env.BUILD_APPS).sort())
    for (const [app, hashes] of Object.entries(group)) {
      const required = names(app, os, config.version)
      assert.deepEqual(Object.keys(hashes).sort(), required.sort())
      for (const name of required) expected.set(name, hashes[name])
    }
  }
  return {
    read(url) {
      const bytes = get(url)
      const name = decodeURIComponent(url.split('/').at(-1))
      if (expected.has(name)) {
        assert.equal(digest(bytes), expected.get(name), 'Package changed since verification: ' + name)
        expected.delete(name)
      }
      return bytes
    },
    finish() { assert.equal(expected.size, 0, 'Missing reused package verification') }
  }
}

export function api(env, path) {
  return JSON.parse(execFileSync('gh', ['api', 'repos/' + env.GITHUB_REPOSITORY + '/actions/runs/' + path],
    { encoding: 'utf8', timeout: 30000 }))
}

function plan(env) {
  assert.match(env.PRIOR_RUN, /^[1-9]\d*$/)
  trustedRun(api(env, env.PRIOR_RUN), env, 'build-matrix-all', ['failure', 'cancelled'])
  const jobs = api(env, env.PRIOR_RUN + '/jobs?per_page=100')
  assert.equal(jobs.total_count, jobs.jobs.length)
  assert(!jobs.jobs.some(j => j.name.startsWith('publish-matrix') && j.conclusion !== 'skipped'),
    'Publication already attempted. Retry the failed jobs in the original run.')
  const dir = mkdtempSync(join(tmpdir(), 'release-proofs-'))
  try {
    execFileSync('gh', ['run', 'download', env.PRIOR_RUN, '--repo', env.GITHUB_REPOSITORY,
      '--pattern', 'matrix-proof-*', '--dir', dir], { timeout: 90000 })
    const result = resume(env, (os, app) => {
      const job = 'build-matrix-' + os + ' / build-' + app.replace('.', '-') + (os === 'macos' ? ' / upload' : '')
      if (!jobs.jobs.some(j => j.name === job && j.conclusion === 'success')) return null
      const file = join(dir, 'matrix-proof-' + os + '-' + app, 'proof.json')
      return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
    }, url => execFileSync('curl', ['-q', '-fsS', '--proto', '=https', '--max-time', '120', url],
      { maxBuffer: 650_000_000 }))
    assert(Object.keys(result).length, 'No matching previous platform. Start a normal build.')
    console.log('Verified previous platforms:', Object.keys(result).join(', '))
    output('reused', JSON.stringify(result))
    for (const os of Object.keys(result)) output(os, 'true')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  if (process.argv[2] === 'plan') plan(env)
  else {
    assert.equal(process.argv[2], 'record')
    const [, brand, version] = /^desktop\/([a-z.]+)\/([0-9.]+)$/.exec(env.R2_RELEASE_DIR)
    if (env.BRAND) assert.equal(brand, env.BRAND)
    output('brand', brand)
    const data = record({ ...env, BRAND: brand, APP_VERSION: version }, name => readFileSync(join(env.RELEASE_DIR, name)))
    writeFileSync(join(env.RUNNER_TEMP, 'proof.json'), JSON.stringify(data))
  }
}
