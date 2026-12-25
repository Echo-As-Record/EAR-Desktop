// Synthetic D3 vectors: structural equality and React SSR, not browser navigation.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { upstream } from '../scripts/paths.mjs'
import { rolldown } from 'rolldown'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import '../markdown/build.mjs'

const root = new URL('../', import.meta.url)
const fixture = await readFile(join(upstream, 'ui/cases/markdown.json'))
const cases = JSON.parse(fixture)
assert.equal(cases.length, 20)
assert.equal(new Set(cases.map(({ id }) => id)).size, cases.length)
const output = new URL('.cache/test-markdown-render.mjs', root)
const bundle = await rolldown({
  input: fileURLToPath(new URL('markdown/Markdown.jsx', root)),
  platform: 'neutral',
  external: [/^react(?:\/.*)?$/],
})
try {
  await bundle.write({ file: fileURLToPath(output), format: 'esm' })
} finally {
  await bundle.close()
}

let network = 0
let opens = 0
globalThis.fetch = () => {
  network++
  throw Error('offline only')
}
globalThis.open = () => {
  opens++
  throw Error('offline only')
}
const { project, eligibleTarget } = await import('../markdown/markdown.mjs')
const { Markdown } = await import(output.href)
const render = (source) => renderToStaticMarkup(React.createElement(Markdown, { source }))
const tests = []
for (const { id, source, expect } of cases) {
  const item = { id, deepEqual: false, staticRender: false }
  try {
    assert.deepStrictEqual(project(source), expect)
    item.deepEqual = true
    const html = render(source)
    assert.doesNotMatch(
      html,
      /<(?:a|button|link|img|script|style|iframe|video|audio|object|embed|form|input|source|svg|meta)\b|\s(?:href|src|srcset|onclick)=['"]/i,
    )
    assert.doesNotMatch(html, /role="alert"/)
    item.staticRender = true
  } catch (e) {
    item.reason = e.message.slice(0, 220)
    process.exitCode = 1
  }
  tests.push(item)
}

const blocked = [
  'javascript:alert(1)',
  'file:///app',
  'https:///missing',
  '//example.invalid',
  'https://x@example.invalid',
  'https://@example.invalid',
  'https://example.invalid:65536',
  'https://example.invalid/a b',
  'https://example.invalid/a\\b',
  'https://example.invalid/a\nb',
  'https://example.invalid:',
  'https://bad..host',
  'https://example.invalid/\u0000',
]
for (const address of blocked) assert.equal(eligibleTarget(address), false)
assert.equal(eligibleTarget('HTTPS://example.invalid:443/a?x=1&b=2'), true)
assert.deepEqual(project('a&#10;b\nc').children[0].children, [
  { type: 'text', value: 'a\nb' },
  { type: 'soft_break' },
  { type: 'text', value: 'c' },
])
assert.deepEqual(
  project('[**![a  \nb](https://image.invalid)**](https://example.invalid)').children[0].children,
  [{ type: 'strong', children: [{ type: 'text', value: 'a b' }] }],
)
assert.equal(project('```\n```').children[0].value, '')
assert.equal(project('```\n\n```').children[0].value, '\n')
const long = 'x'.repeat(262145) + '末尾 <b>原文</b>'
const fallback = render(long)
assert.ok(
  fallback.includes('role="alert"') &&
    fallback.includes('x'.repeat(262145)) &&
    fallback.includes('末尾 &lt;b&gt;原文&lt;/b&gt;'),
)
assert.equal(network, 0)
assert.equal(opens, 0)
const summary = {
  parser: 'mdast-util-from-markdown@2.0.2',
  fixtureSha256: createHash('sha256').update(fixture).digest('hex'),
  officialVectors: tests.length,
  deepEqual: tests.filter((t) => t.deepEqual).length,
  staticRender: tests.filter((t) => t.staticRender).length,
  extraChecks: {
    blockedURLs: blocked.length,
    limitFallback: true,
    emptyFences: true,
    imageAltHardBreak: true,
    entityVsSoftBreak: true,
  },
  networkCallsDuringSSR: network,
  externalOpensDuringSSR: opens,
  limitations: [
    'SSR only; no editor/DOM round-trip asserted',
    'External navigation unsupported: all links display as noninteractive text',
  ],
  tests,
}
const evidence = new URL('.cache/evidence/', root)
await mkdir(evidence, { recursive: true })
await writeFile(new URL('md-result.json', evidence), JSON.stringify(summary, null, 2) + '\n')
console.log(
  'Markdown:',
  summary.deepEqual,
  '/',
  summary.officialVectors,
  'deep comparisons;',
  summary.staticRender,
  'SSR checks; fetch/open',
  network,
  opens,
)
for (const t of tests) if (t.reason) console.error(t.id, t.reason)
