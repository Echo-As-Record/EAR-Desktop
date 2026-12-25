import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cpSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRun, parseListener } from '../scripts/launcher.mjs'
import { prepare, upstream } from '../scripts/paths.mjs'
import { verify } from '../scripts/upstream.mjs'
import baseline from '../baseline.json' with { type: 'json' }

prepare()
test('只接受本次子进程公布的 IPv4 回环、非特权端口和预览前缀', () => {
  const line = 'MOCK only: http://127.0.0.1:32123/api/preview-02 | Ctrl+C to stop'
  assert.equal(parseListener(line), 32123)
  for (const [key, changed] of [
    ['127.0.0.1', '0.0.0.0'],
    ['127.0.0.1', 'localhost'],
    ['32123', '65536'],
    ['32123', '80'],
    ['preview-02', 'dev0-1'],
    ['http:', 'https:'],
  ]) {
    assert.throws(() => parseListener(line.replace(key, changed)))
  }
})

test('独立进程不继承代理、真实凭据或 Electron 系统覆盖', () => {
  const first = createRun(),
    second = createRun()
  try {
    assert.notEqual(first.profile, second.profile)
    for (const name of ['HOME', 'TMPDIR', 'APPDATA'])
      assert.notEqual(first.env[name], second.env[name])
    for (const key of [
      'NODE_OPTIONS',
      'GH_TOKEN',
      'GITHUB_TOKEN',
      'HTTP_PROXY',
      'ELECTRON_OVERRIDE_DIST_PATH',
      'ELECTRON_RUN_AS_NODE',
      'PYTHONPATH',
    ])
      assert(!Object.hasOwn(first.env, key))
  } finally {
    first.cleanup()
    second.cleanup()
  }
  assert(!existsSync(first.profile) && !existsSync(second.profile))
})

test('预览校验包含全部上游文件，新增或更改 Python 文件时停止', () => {
  const run = createRun()
  try {
    const copy = join(run.profile, 'fixtures')
    cpSync(upstream, copy, { recursive: true })
    assert.equal(verify(copy), baseline.files)
    writeFileSync(join(copy, 'preview.py'), '# changed')
    assert.throws(() => verify(copy), /不匹配/)
    cpSync(upstream, copy, { recursive: true })
    writeFileSync(join(copy, 'extra.py'), '# extra')
    assert.throws(() => verify(copy), /不匹配/)
  } finally {
    run.cleanup()
  }
})
