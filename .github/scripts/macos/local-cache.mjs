// Private, content-addressed inputs for a dedicated self-hosted Mac. The digest
// always comes from the upstream job, never from this cache or a local index.
import assert from 'node:assert/strict'
import { copyFileSync, chmodSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { context, sha } from './common.mjs'

export function localCache(env = process.env, home = homedir()) {
  if (env.MACOS_RUNNER !== 'self-hosted' || env.RUNNER_OS !== 'macOS' || env.LOCAL_CHECKPOINTS !== 'true') return
  const { repo, run, brand, source } = context(env)
  const root = join(home, 'Library', 'Caches', 'tikmatrix-mac-checkpoints-v1')
  const prefix = [repo, run, brand, source, ''].join('-')
  const location = key => {
    assert(key.startsWith(['ci/macos/v1', repo, run, brand, source, ''].join('/')))
    const name = key.split('/').slice(-2).join('-')
    assert.match(name, /^[a-z-]+-[a-f0-9]{64}\.tar\.gz$/)
    return join(root, prefix + name)
  }
  const ensurePrivate = () => {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const info = lstatSync(root)
    assert(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077))
  }
  return {
    store(key, file, digest) {
      ensurePrivate()
      const path = location(key)
      const temp = path + '.' + randomUUID()
      try {
        copyFileSync(file, temp)
        chmodSync(temp, 0o600)
        assert.equal(sha(temp), digest)
        renameSync(temp, path)
      } finally { rmSync(temp, { force: true }) }
    },
    restore(key, file, digest) {
      ensurePrivate()
      const path = location(key)
      assert(lstatSync(path).isFile())
      copyFileSync(path, file)
      assert.equal(sha(file), digest)
    },
    clean(done) {
      ensurePrivate()
      for (const name of readdirSync(root)) {
        if (!name.startsWith(repo + '-') || !/\.tar\.gz(?:\.[0-9a-f-]{36})?$/.test(name)) continue
        const file = join(root, name)
        const info = lstatSync(file)
        if (info.isFile() && ((done && name.startsWith(prefix)) || Date.now() - info.mtimeMs > 7 * 86400000))
          rmSync(file, { force: true })
      }
    }
  }
}
