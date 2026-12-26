import { join } from 'node:path'
import { build } from 'vite'
import { rolldown } from 'rolldown'
import { prepare, cache, root } from './paths.mjs'

prepare()
// A sandboxed preload must be one local CommonJS file.
const bridge = await rolldown({
  input: join(root, 'host/preload.mjs'),
  external: ['electron'],
  platform: 'node',
})
try {
  await bridge.write({ format: 'cjs', file: join(cache, 'preload.cjs') })
} finally {
  await bridge.close()
}
await build({
  configFile: false,
  root: join(root, 'ui'),
  base: './',
  publicDir: false,
  envDir: false,
  oxc: { jsx: { runtime: 'automatic' } },
  build: { outDir: join(cache, 'built'), emptyOutDir: false, modulePreload: false },
})
