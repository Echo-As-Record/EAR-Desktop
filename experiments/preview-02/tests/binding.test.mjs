import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { join } from 'node:path'
import { upstream } from '../scripts/paths.mjs'
import {
  checkDoc,
  checkReply,
  condition,
  describe,
  makeCall,
  newId,
  read,
  variant,
} from '../shared/binding.mjs'
import { decodeJSON, uuid7 } from '../shared/validation.mjs'
import { connect } from '../host/client.mjs'

function fixture(name) {
  const path = join(upstream, 'ui', `${name}.json`)
  return decodeJSON(readFileSync(path, 'utf8'))
}
const catalog = fixture('examples/catalog').modules
const cases = fixture('examples/calls')
const sample = (id) => cases.find((c) => c.id === id)
const pageOf = (name) => fixture(`examples/${name}.page`)
const modOf = (name) => catalog.find((m) => m.id === sample(`${name}.load`).request.app_id)
const date = '2026-12-21'

test('仅声明自有字段，未知路径不能被当作 null 或当作真值', () => {
  const context = { data: { load: { value: null, list: [] } } }
  const matches = (c) => condition({ when: [c] }, { dirty: true }, context)
  assert(matches({ path: 'data.load.value', op: 'empty' }))
  assert(matches({ path: 'data.load.list', op: 'empty' }))
  assert(matches({ flag: 'dirty', is: true }))
  assert(!matches({ flag: 'dirty', is: 'true' }))
  assert(!matches({ path: 'data.load.value', op: 'eq', value: 'null' }))
  assert(!matches({ path: 'data.load.absent', op: 'empty' }))
  assert(!matches({ path: 'item.value', op: 'empty' }))
  for (const path of [
    'toString',
    'data.load.list.0',
    'data.load.list.length',
    'data.constructor',
    'data.__proto__',
    'data.prototype',
  ])
    assert.throws(() => read(context, path))
})

test('JSON 接收拒绝重复键、深嵌套、非有限值和无效 Unicode', () => {
  for (const raw of [
    '{"a":1,"\\u0061":2}',
    '[{"a":null,"a":false}]',
    '{"v":1e999}',
    '"\\ud800"',
    '{"__proto__":false}',
    '['.repeat(35) + '0' + ']'.repeat(35),
  ])
    assert.throws(() => decodeJSON(raw))
  const sampleText = {
    one: { a: '{"a":0}' },
    two: { a: 2 },
  }
  assert.deepEqual(decodeJSON(JSON.stringify(sampleText)), sampleText)
})

for (const v of fixture('cases/rejections').filter((v) => v.target.endsWith('.page'))) {
  test(`声明反例 ${v.id}`, () => {
    const name = v.target.split('.')[0],
      p = pageOf(name),
      path = v.set_pointer.slice(1).split('/')
    const key = path.pop(),
      parent = path.reduce((row, k) => row[k], p)
    parent[key] = v.value
    assert.throws(() => describe(modOf(name), p))
  })
}

test('缺少桌面所需能力时不得回退到 default，不能把删除槽改作自动读取', () => {
  const m = structuredClone(modOf('report'))
  m.ui.desktop = { ...m.ui.default, requires: [...m.ui.default.requires, 'future_widget'] }
  assert.throws(() => variant(m))
  delete m.ui.desktop
  const p = pageOf('report')
  p.calls.load.method = p.calls.delete.method
  assert.throws(() => makeCall(m, p, 'load', { date }))
})

test('拒绝未声明路径、额外能力、冒用元字段、错误参数别名', () => {
  for (const change of [
    (p) => {
      p.actions[0].when = [{ path: 'data.load.unknown', op: 'empty' }]
    },
    (p) => {
      p.content[0].content[0].edit[0].bind = 'item.authorization'
    },
    (p) => {
      p.actions[0].when = [{ flag: 'dirty', is: true, expression: 'f()' }]
    },
    (p) => {
      p.calls.load.arguments = { user_id: 'view.date' }
    },
    (p) => {
      p.calls.save.arguments.id = 'draft.list'
      p.calls.save.arguments[p.document.list_field] = 'draft.id'
    },
    (p) => {
      p.requires.push('async_generation')
    },
  ]) {
    const p = pageOf('report')
    change(p)
    assert.throws(() => describe(modOf('report'), p))
  }
})

for (const name of ['report', 'rehearsal']) {
  const m = modOf(name),
    p = pageOf(name),
    info = describe(m, p)
  const load = sample(`${name}.load`).response
  const doc = read({ data: { load } }, p.document.source)
  test(`${name} 动态信封、响应及身份`, () => {
    for (const [slot, spec] of Object.entries(p.calls)) {
      const v = sample(`${name}.${slot}`),
        ctx = { view: { date }, draft: {}, data: {} }
      for (const [arg, path] of Object.entries(spec.arguments)) {
        const [ns, k] = path.split('.')
        ctx[ns][k] = structuredClone(v.request.arguments[arg])
      }
      const params = { ...ctx.view, doc, draft: ctx.draft }
      const out = makeCall(m, p, slot, params)
      if ('request_id' in v.request.arguments) {
        assert(uuid7(out.arguments.request_id))
        out.arguments.request_id = v.request.arguments.request_id
      }
      assert.deepEqual(out, v.request)
      checkReply(m, p, slot, params, v.response)
      if (slot === 'save') {
        ctx.draft.list.reverse()
        assert.deepEqual(out, v.request)
        assert.throws(() => checkReply(m, p, slot, params, v.response))
      }
    }
  })
  test(`${name} 未知条目扩展可读，不允许按旧字段直接覆盖`, () => {
    const next = structuredClone(doc)
    next[info.field][0].synthetic_extension = 'v2'
    assert.equal(checkDoc(p, info, next, date, true), false)
    assert.throws(() => checkDoc(p, info, next, date))
    assert.throws(() =>
      makeCall(m, p, 'save', {
        date,
        draft: { id: next.id, list: next[info.field], base_revision: next.revision },
      }),
    )
    const malformed = structuredClone(next)
    delete malformed[info.field][0][info.names[0]]
    assert.throws(() => checkDoc(p, info, malformed, date, true))
  })
  test(`${name} 仅显式空文档为 null；日期标记有序且在窗口内`, () => {
    const docKey = p.document.source.split('.').at(-1)
    checkReply(m, p, 'load', { date }, { ...load, [docKey]: null })
    assert.throws(() => checkReply(m, p, 'load', { date }, {}))
    assert.throws(() => checkReply(m, p, 'load', { date: '2026-12-20' }, load))
    const marks = p.filters[0].marks.split('.').at(-1)
    for (const days of [
      [date, date],
      ['2026-12-22', date],
      ['2027-01-01'],
      ['2026-11-30'],
      ['2026-12-32'],
    ])
      assert.throws(() => checkReply(m, p, 'index', { date }, { [marks]: days }))
    assert.throws(() => makeCall(m, p, 'load', { date: '2026-02-29' }))
    assert.throws(() => checkReply(m, p, 'delete', { date }, { deleted: 1 }))
  })
}

const mockInfo = { mode: 'mock', api_versions: ['preview-02'], instance_id: newId() }
test('只允许本机高端口、明确 mock 标识、精确版本与合成账号', async (t) => {
  const calls = t.mock.method(globalThis, 'fetch', async () => Response.json(mockInfo))
  for (const bad of [0, 443, 65536, '0x1000', 'http://127.0.0.1:8092', '9999/path'])
    await assert.rejects(connect(bad))
  assert.equal(calls.mock.callCount(), 0)
  for (const info of [
    { mode: 'normal' },
    { instance_id: 'wrong' },
    { api_versions: 'preview-02' },
    { api_versions: ['preview-020'] },
  ]) {
    calls.mock.mockImplementationOnce(async () => Response.json({ ...mockInfo, ...info }))
    await assert.rejects(connect(50000))
  }
  const api = await connect('50000')
  assert.equal(api.control, undefined)
  await assert.rejects(api.list('other'))
  await assert.rejects(api.one('alpha', { installation_id: '../..' }))
  for (const v of fixture('cases/rejections').filter((row) =>
    ['no-auth', 'no-context'].includes(row.id),
  )) {
    const req = structuredClone(sample(v.target).request)
    req.arguments[v.set_pointer.split('/').at(-1)] = v.value
    await assert.rejects(api.call('alpha', req))
  }
  const huge = structuredClone(sample('report.save').request)
  huge.arguments.extra = '界'.repeat(90_000)
  await assert.rejects(api.call('alpha', huge))
  assert.equal(calls.mock.callCount(), 5)
  calls.mock.mockImplementationOnce(async () => Response.json({ modules: catalog }))
  assert.deepEqual(await api.list('alpha'), catalog)
  const [url, init] = calls.mock.calls.at(-1).arguments
  assert.equal(url, 'http://127.0.0.1:50000/api/preview-02/modules')
  assert.deepEqual(init.headers, { 'X-Preview-Account': 'alpha' })
  assert.equal(init.credentials, 'omit')
  assert.equal(init.redirect, 'error')
})

test('限定响应大小、类型和问题标识，不将不明错误解释为成功', async (t) => {
  const calls = t.mock.method(globalThis, 'fetch', async () => Response.json(mockInfo))
  const api = await connect(50000)
  const problem = (type) =>
    Response.json(
      { type, status: 409 },
      { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
    )
  for (const [response, code] of [
    [Response.json({ large: 'a'.repeat(128 * 1024) }), 'invalid-response'],
    [new Response('<html></html>'), 'invalid-response'],
    [problem('https://example.com/problems/revision-conflict'), 'revision-conflict'],
    [problem('https://elsewhere.invalid/problems/revision-conflict'), 'unexpected-error'],
  ]) {
    calls.mock.mockImplementationOnce(async () => response)
    await assert.rejects(api.page('alpha', modOf('report')), { code })
  }
  calls.mock.mockImplementationOnce(async () => {
    throw new Error('synthetic')
  })
  await assert.rejects(api.list('alpha'), { status: 0, code: 'preview-network' })
})
