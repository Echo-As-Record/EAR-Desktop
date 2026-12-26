import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { lstatSync, mkdirSync } from 'node:fs'
import process from 'node:process'
import baseline from '../baseline.json' with { type: 'json' }

export const root = fileURLToPath(new URL('../', import.meta.url))
export const cache = join(root, '.cache')
const inputs = join(cache, 'upstream', baseline.commit.slice(0, 7))
export const upstream = join(inputs, 'developer-preview')
export const evidence = join(cache, 'evidence')
export const runs = join(cache, 'runs')

export function prepare() {
  process.umask(0o077)
  process.chdir(root)
  for (const path of [cache, join(cache, 'upstream'), inputs, runs, evidence]) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    if (!lstatSync(path).isDirectory())
      throw Error('实验目录必须是独立的本机目录，不能使用符号链接。')
  }
}
