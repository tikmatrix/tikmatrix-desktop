// Cross-run promotion is restricted to the two Matrix sites. Normal site jobs
// still use their own build artifacts and require no prior release.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { api, trustedRun } from './matrix-resume.mjs'

const targets = ['tikmatrix', 'igmatrix']
export function validate(env, read = api) {
  const { BUILD_ONLY: build, PREBUILT_RUN: previous, CLIENT_RUN: client, IOS_RUN: ios } = env
  if (build !== 'true' && !previous && !client && !ios) return
  assert.equal(env.GROUP, 'TikMatrix')
  assert.equal(env.GITHUB_REF, 'refs/heads/main')
  const sites = JSON.parse(env.SITES)
  assert.deepEqual(sites.map(s => s.name).sort(), [...targets].sort())
  assert(sites.every(s => !s.config?.repository), 'Prebuild only supports the bundled Matrix websites')
  if (build === 'true') {
    assert(!previous && !client && !ios && (!env.SERVER || env.SERVER === 'all'))
    return
  }
  assert.match(env.PRODUCT_SHA, /^[a-f0-9]{40}$/)
  const runs = [[previous, 'deploy-site'], [client, 'build-matrix-all'], [ios, 'build-ios-packages']]
  for (const [id, workflow] of runs) {
    assert.match(id, /^[1-9]\d*$/)
    const run = read(env, id)
    trustedRun(run, { ...env, PRIOR_RUN: id }, workflow, ['success'])
    if (id === previous) continue
    const name = 'published-' + workflow + '-' + env.PRODUCT_SHA
    const { artifacts } = read(env, id + '/artifacts?name=' + name)
    assert(artifacts.some(a => a.name === name && !a.expired), 'Missing publication receipt for ' + workflow)
  }
}

export function identity(env) {
  for (const s of [env.PRODUCT_SHA, env.CONFIG_SHA, env.GITHUB_SHA]) assert.match(s, /^[a-f0-9]{40}$/)
  assert(targets.includes(env.SITE))
  return createHash('sha256').update(JSON.stringify([env.SITE, env.PRODUCT_SHA, env.CONFIG_SHA,
    env.GITHUB_SHA, env.DISCORD_INVITE_URL || ''])).digest('hex')
}

export async function checksum(file) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

export async function archive(env, download) {
  const fingerprint = identity(env)
  const file = 'build-' + env.SITE + '.tar.gz'
  const metadata = file + '.json'
  if (env.PREBUILT_RUN) {
    assert.match(env.PREBUILT_RUN, /^[1-9]\d*$/)
    download(env.PREBUILT_RUN, 'prebuilt-' + env.SITE)
    assert.deepEqual(JSON.parse(readFileSync(metadata, 'utf8')), { fingerprint, sha256: await checksum(file) },
      'Website source, config or archive changed. Build the site again.')
  } else {
    assert.equal(env.BUILD_ONLY, 'true')
    writeFileSync(metadata, JSON.stringify({ fingerprint, sha256: await checksum(file) }))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  if (process.argv[2] === 'validate') validate(env)
  else {
    assert.equal(process.argv[2], 'archive')
    await archive(env, (id, name) => execFileSync('gh', ['run', 'download', id, '--repo',
      env.GITHUB_REPOSITORY, '--name', name], { timeout: 300000 }))
  }
}
