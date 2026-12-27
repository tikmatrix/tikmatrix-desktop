import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const brands = new Map([
  ['tikmatrix.pro', 'TikMatrix Pro'], ['tikmatrix', 'TikMatrix'], ['igmatrix', 'IgMatrix']
])

export function context(env = process.env) {
  const { BRAND: brand, SOURCE_SHA: source, GITHUB_RUN_ID: run, GITHUB_REPOSITORY_ID: repo } = env
  assert(brands.has(brand), 'Unknown brand')
  assert.match(source, /^[0-9a-f]{40}$/)
  assert.match(run, /^[0-9]+$/)
  assert.match(repo, /^[0-9]+$/)
  const dir = resolve('ci/.mac-stage')
  const src = resolve('tikmatrix-pro')
  const name = brands.get(brand)
  return { brand, source, run, repo, name, dir, src, app: join(dir, name + '.app') }
}

export function output(key, value) {
  assert(!/[\r\n]/.test(value))
  appendFileSync(process.env.GITHUB_OUTPUT, key + '=' + value + '\n')
}

export function sha(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

export function command(file, args, options = {}) {
  return execFileSync(file, args, { encoding: 'utf8', ...options })
}

export function retry(label, fn, attempts = 3, wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)) {
  for (let i = 1; ; i++) {
    try { return fn() } catch (err) {
      if (i >= attempts) throw err
      console.warn(label + ' failed, retry ' + i + '/' + (attempts - 1))
      wait(5000 * i)
    }
  }
}
