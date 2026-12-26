// Use the parser's portable character table rather than its browser DOM decoder.
// No generated dependency code is checked into the experiment or Desktop.
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'

const cache = new URL('../.cache/', import.meta.url)
const parser = await rolldown({
  input: fileURLToPath(import.meta.resolve('mdast-util-from-markdown')),
  platform: 'neutral',
  resolve: { conditionNames: ['worker', 'import', 'default'] },
})
try {
  const { output } = await parser.generate({ format: 'esm' })
  assert.equal(output.length, 1)
  assert.equal(output[0].type, 'chunk')
  assert.doesNotMatch(output[0].code, /\.innerHTML\b|\bdocument\.createElement\b/)
  await mkdir(cache, { recursive: true })
  await writeFile(new URL('markdown-parser.mjs', cache), output[0].code)
} finally {
  await parser.close()
}
