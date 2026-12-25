import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { AppModule, AppRequest, AppSlot } from '../../src/contracts/apps'
import { bindPage, checkReply, makeCall, variant } from '../../src/modules/apps/binding'

const uuid = (n: number) => `019b45d8-0010-7000-8000-${String(n).padStart(12, '0')}`
const id = uuid(3),
  requestId = uuid(4),
  date = '2026-12-21'
const revision = 'opaque:revision-1'
const load: AppRequest = { slot: 'load', date }
const generation = { status: 'idle' }
const current = {
  id,
  revision,
  date,
  created_at: '2026-12-21T09:00:00.000000Z',
  updated_at: '2026-12-21T09:00:00.000000Z',
}
const items = [
  { id: uuid(5), title: '条目一', content: '**保留**\r\n换行  \r\n' },
  { id: uuid(6), title: '条目二', content: '' },
]
const save: AppRequest = { slot: 'save', date, id, requestId, baseRevision: revision, list: items }
const accepted = { ...current, revision: 'next', items }
const listPath = 'content.0.content.0.'

function fixture(alternate = false) {
  const file = alternate ? 'rehearsal' : 'report'
  const page = JSON.parse(readFileSync(`tests/fixtures/apps/${file}.page.json`, 'utf8')) as Record<
    string,
    unknown
  >
  const slots: Record<string, AppSlot> = alternate
    ? { calendar: 'index', open: 'load', replace: 'save', erase: 'delete' }
    : { list: 'index', get: 'load', save: 'save', delete: 'delete', generate: 'generate' }
  const app: AppModule = {
    id: alternate ? 'demo.setlist.main' : 'ear.daily_report.main',
    role: 'app',
    name: '合成应用',
    version: '1.0.0',
    enabled: true,
    availability: 'available',
    installation_id: uuid(1),
    app_revision: uuid(2),
    policy_revision: 'policy-v1',
    granted_permissions: [],
    granted_scope_ids: [],
    requested_permissions: [],
    egress_scopes: [],
    ui: {
      default: {
        schema_version: 1,
        requires: [
          'dated_list',
          'editable_list',
          'protected_draft',
          ...(alternate ? [] : ['async_generation', 'markdown']),
        ],
      },
    },
    exports: [
      {
        service: alternate ? 'demo.setlists' : 'ear.reports',
        version: '1.0',
        methods: Object.keys(slots),
        slots,
        needs: {},
      },
    ],
  }
  return { app, page }
}
function patch(page: Record<string, unknown>, path: string, value: unknown) {
  const keys = path.split('.'),
    last = keys.pop()!
  const parent = keys.reduce((obj, k) => obj[k] as Record<string, unknown>, page)
  parent[last] = value
}
function report() {
  const { app, page } = fixture()
  return bindPage(app, page)
}

describe('声明式应用页面验证', () => {
  it('优先使用本平台变体，若能力缺失或版本错误，不降级到默认页面', () => {
    const { app, page } = fixture()
    expect(variant(app)).toBe('default')
    app.ui.desktop = structuredClone(app.ui.default!)
    expect(variant(app)).toBe('desktop')
    app.ui.desktop.requires.push('unsupported_widget')
    expect(() => bindPage(app, page)).toThrow()
    app.ui.desktop = { schema_version: 2, requires: app.ui.default!.requires }
    expect(() => variant(app)).toThrow()
    app.ui = { phone: app.ui.desktop }
    expect(() => variant(app)).toThrow()
  })

  it.each([
    ['schema_version', 2],
    ['script', 'unsupported'],
    ['calls.load.url', 'https://example.invalid'],
    ['calls.load.method', 'delete'],
    ['calls.load.service', 'demo.setlists'],
    ['calls.load.method', 'arbitrary'],
    ['calls.save.version', '1.1'],
    ['calls.index.arguments.end_date', 'view.start_date'],
    ['calls.load.arguments', { user_id: 'view.date' }],
    ['calls.load.arguments', { request_id: 'view.date' }],
    [
      'calls.save.arguments',
      {
        date: 'view.date',
        base_revision: 'draft.base_revision',
        items: 'draft.id',
        id: 'draft.list',
      },
    ],
    ['actions.3.destructive', false],
    ['actions.4.destructive', false],
    ['actions.1.id', 'edit'],
    ['actions.1.intent', 'edit'],
    ['actions.0.label', '  '],
    ['actions.0.when', [{ path: 'data.load.unknown', op: 'empty' }]],
    ['actions.0.when', [{ flag: 'valid', is: true, expression: 'invalid' }]],
    ['actions.0.when', [{ flag: 'bogus', is: true }]],
    [
      'actions.0.when',
      [
        { path: 'data.load.report', op: 'empty' },
        { path: 'data.load.report', op: 'eq', value: 'x' },
      ],
    ],
    ['requires', ['dated_list', 'editable_list', 'protected_draft']],
    ['document.source', 'data.load.generation'],
    [listPath + 'type', 'Script'],
    [listPath + 'key', '[0]'],
    [listPath + 'bind', 'draft.another'],
    [listPath + 'key', 'title'],
    [listPath + 'read.0.bind', 'item.content'],
    [listPath + 'read.0.format', 'html'],
    [listPath + 'edit.0.bind', 'item.id'],
    [listPath + 'edit.0.bind', 'item.title.trim()'],
    [listPath + 'edit.0.max_chars', 0],
    [listPath + 'operations', ['add', 'add']],
  ] as const)('拒绝越界声明 %s', (path, value) => {
    const { app, page } = fixture()
    patch(page, path, value)
    expect(() => bindPage(app, page)).toThrow()
  })

  it('拒绝合成预览修订、重复路由、冒用身份和原型链', () => {
    const { app, page } = fixture()
    expect(() => bindPage({ ...app, app_revision: 'delivery-r1' }, page)).toThrow()
    expect(() => bindPage({ ...app, exports: [...app.exports, ...app.exports] }, page)).toThrow()
    expect(() => bindPage(app, Object.create(page))).toThrow()
    for (const name of [
      'constructor',
      'prototype',
      '__proto__',
      'authorization',
      'user_context',
      'binding',
      'installation_id',
      'access_token',
      'policy_revision',
      'granted_permissions',
      'base_revision',
      'request_id',
    ]) {
      patch(page, listPath + 'edit.0.bind', `item.${name}`)
      patch(page, listPath + 'read.0.bind', `item.${name}`)
      expect(() => bindPage(app, page)).toThrow()
    }
  })

  it('归一页面不包含网络路由；编译后修改原声明不会切换调用目标', () => {
    const { app, page } = fixture()
    const binding = bindPage(app, page)
    expect(binding.page).not.toHaveProperty('calls')
    expect(binding.page.fields[1]).toMatchObject({
      name: 'content',
      maxChars: 8192,
      format: 'markdown',
      multiline: true,
      required: false,
    })
    app.id = 'another.app.main'
    patch(page, 'calls.load.method', 'delete')
    expect(makeCall(binding, load)).toStrictEqual({
      app_id: 'ear.daily_report.main',
      installation_id: uuid(1),
      app_revision: uuid(2),
      service: 'ear.reports',
      version: '1.0',
      method: 'get',
      arguments: { date },
    })
  })

  it('允许更换服务名、列表键及字段名，不接受混入未知能力或超大描述', () => {
    const { app, page } = fixture(true)
    app.id = 'independent.demo.main'
    app.exports[0]!.service = 'other.docs'
    for (const slot of ['load', 'index', 'save', 'delete'])
      patch(page, `calls.${slot}.service`, 'other.docs')
    patch(page, listPath + 'key', 'line_id')
    patch(page, listPath + 'edit.0.bind', 'item.subject')
    patch(page, listPath + 'read.0.bind', 'item.subject')
    const b = bindPage(app, page)
    const list = [{ line_id: uuid(22), subject: '合成内容', notes: '' }]
    expect(makeCall(b, { ...save, list })).toMatchObject({
      app_id: app.id,
      service: 'other.docs',
      method: 'replace',
      arguments: { tracks: list },
    })
    patch(page, 'actions.0.when', [{ op: 'eq', path: 'view.date', value: 'x'.repeat(128 * 1024) }])
    expect(() => bindPage(app, page)).toThrow()
    patch(page, 'actions.0.when', [{ op: 'empty', path: 'view.date' }])
    app.ui.default!.requires.push('arbitrary_scripts')
    expect(() => bindPage(app, page)).toThrow()
  })

  it('仅按允许的路径计算条件，显式空值与缺失值不同；布尔标志留给编辑器判断', () => {
    const { app, page } = fixture()
    patch(page, 'actions.0.when', [
      { path: 'view.date', op: 'eq', value: date },
      { path: 'data.load.report', op: 'empty' },
      { path: 'data.load.report.items', op: 'empty' },
      { path: 'data.load.generation.reason', op: 'eq', value: null },
    ])
    const binding = bindPage(app, page)
    expect(checkReply(binding, load, { report: null, generation })).toMatchObject({
      doc: null,
      conditions: {
        'view.date': true,
        'data.load.report': true,
        'data.load.report.items': false,
        'data.load.generation.reason': false,
      },
    })
    expect(
      checkReply(binding, load, { report: { ...current, items: [] }, generation }),
    ).toMatchObject({ conditions: { 'data.load.report': false, 'data.load.report.items': true } })
  })
})

describe('一个运行时，两个不同的应用映射', () => {
  it('从声明映射月历边界、读写字段、删除意图；条目重排保持身份', () => {
    const { app, page } = fixture(true)
    const b = bindPage(app, page),
      index: AppRequest = { slot: 'index', date }
    expect(makeCall(b, index)).toMatchObject({
      service: 'demo.setlists',
      method: 'calendar',
      arguments: { since: '2026-12-01', until: '2027-01-01' },
    })
    expect(checkReply(b, index, { days: [date] })).toEqual({ slot: 'index', dates: [date] })
    expect(makeCall(b, load)).toMatchObject({ method: 'open', arguments: { day: date } })
    expect(checkReply(b, load, { plan: null })).toEqual({
      slot: 'load',
      doc: null,
      readOnly: false,
      generation,
      conditions: {},
    })
    const list = items.map((r) => ({ id: r.id, work: r.title, notes: r.content })).reverse()
    const req = { ...save, list, baseRevision: null }
    const submitted = makeCall(b, req)
    expect(submitted).toMatchObject({
      method: 'replace',
      arguments: { day: date, id, tracks: list, base_revision: null, request_id: requestId },
    })
    const raw = { ...current, day: date, tracks: list }
    expect(checkReply(b, req, raw)).toEqual({ slot: 'save', doc: { id, revision, list } })
    list.reverse()
    expect(submitted.arguments.tracks).not.toEqual(list)
    const del: AppRequest = { slot: 'delete', date, id, baseRevision: revision, requestId }
    expect(makeCall(b, del)).toMatchObject({
      method: 'erase',
      arguments: { day: date, id, base_revision: revision, request_id: requestId },
    })
    expect(checkReply(b, del, { deleted: true })).toEqual({ slot: 'delete' })
    expect(() => checkReply(b, del, { deleted: 1 })).toThrow()
    expect(() =>
      makeCall(b, {
        slot: 'generate',
        date,
        id: null,
        baseRevision: null,
        requestId,
        timezone: 'UTC',
      }),
    ).toThrow()
  })
  it('生成需要时区和完整基线；受理不等于完成，加载返回独立状态', () => {
    const b = report(),
      gen: AppRequest = {
        slot: 'generate',
        id: null,
        baseRevision: null,
        requestId,
        timezone: 'Asia/Shanghai',
        date,
      }
    expect(makeCall(b, gen).arguments).toEqual({
      date,
      timezone: 'Asia/Shanghai',
      id: null,
      base_revision: null,
      request_id: requestId,
    })
    expect(checkReply(b, gen, { status: 'running', task_id: uuid(20) })).toEqual({
      slot: 'generate',
    })
    expect(
      checkReply(b, load, {
        report: accepted,
        generation: { status: 'failed', reason: 'interrupted' },
      }),
    ).toMatchObject({ doc: { id }, generation: { status: 'failed', reason: 'interrupted' } })
    expect(() => checkReply(b, gen, { status: 'idle' })).toThrow()
    expect(() => checkReply(b, load, { report: null, generation: { status: 'failed' } })).toThrow()
    expect(() => makeCall(b, { ...gen, id })).toThrow()
    expect(() => makeCall(b, { ...gen, timezone: '../../invalid' })).toThrow()
  })
  it('拒绝错误日期、越界/乱序/重复日期标记与身份不明的文档', () => {
    const b = report()
    for (const marks of [
      null,
      [date, date],
      [date, '2026-12-01'],
      ['2027-01-01'],
      ['2026-11-30'],
      ['2026-12-32'],
    ])
      expect(() => checkReply(b, { slot: 'index', date }, { dates: marks })).toThrow()
    expect(() => makeCall(b, { ...load, date: '2026-02-29' })).toThrow()
    for (const malformed of [
      {},
      { report: null },
      { report: { ...current, date: '2026-12-22', items }, generation },
      { report: { ...current, items: [...items, items[0]] }, generation },
    ])
      expect(() => checkReply(b, load, malformed)).toThrow()
  })
  it('跨应用未知字段只读：已知内容可见，但不得重建覆盖、将缺字段伪装成只读或确认错误回执', () => {
    for (const alternate of [false, true]) {
      const { app, page } = fixture(alternate),
        b = bindPage(app, page)
      const [short, long] = b.page.fields
      const row = { id: uuid(7), [short!.name]: '合成一', [long!.name]: '保留正文' }
      const expanded: Record<string, string> = { ...row, future: 'v2' }
      const value = { ...current, [b.dateKey]: date, [b.listKey]: [expanded] }
      const data = { [b.docKey]: value, generation }
      expect(checkReply(b, load, data)).toMatchObject({
        readOnly: true,
        doc: { id, revision, list: [row] },
      })
      expect(() => makeCall(b, { ...save, list: [expanded] })).toThrow()
      expect(() => checkReply(b, save, value)).toThrow()
      delete expanded[long!.name]
      expect(() => checkReply(b, load, data)).toThrow()
    }
  })
  it('保存校验整个请求与有序响应，不按对象属性顺序判断，保留原文和不透明修订', () => {
    const b = report()
    expect(makeCall(b, save).arguments).toEqual({
      date,
      id,
      base_revision: revision,
      items,
      request_id: requestId,
    })
    expect(
      checkReply(b, save, {
        ...accepted,
        items: items.map(({ id, title, content }) => ({ content, title, id })),
      }),
    ).toEqual({ slot: 'save', doc: { id, revision: 'next', list: items } })
    for (const invalid of [
      { id: uuid(20) },
      { revision },
      { date: '2026-12-20' },
      { items: [...items].reverse() },
      { items: items.map((r) => ({ ...r, content: r.content.trim() })) },
    ])
      expect(() => checkReply(b, save, { ...accepted, ...invalid })).toThrow()
  })
  it('只接受宿主白名单字段和合法字符串，按 Unicode 码点与 UTF-8 信封大小分别校验', () => {
    const b = report()
    const first = { id: uuid(9), title: '🧪'.repeat(120), content: '' }
    expect(makeCall(b, { ...save, list: [first] }).arguments.items).toEqual([first])
    const malformed: unknown[] = [
      { ...load, requestId },
      { ...save, requestId: 'bad' },
      { ...load, method: 'erase' },
      { ...save, app_id: 'different.app.main' },
      { ...save, slot: 'constructor' },
      { ...save, list: [first, first] },
      { ...save, list: [{ ...first, id }] },
      { ...save, list: [{ ...first, user_context: 'x' }] },
      ...['  ', 'bad\nvalue', '\ud800', first.title + 'x'].map((title) => ({
        ...save,
        list: [{ ...first, title }],
      })),
      {
        ...save,
        list: Array.from({ length: 11 }, (_, i) => ({
          ...first,
          id: uuid(i + 100),
          content: '字'.repeat(8192),
        })),
      },
    ]
    for (const input of malformed) expect(() => makeCall(b, input as AppRequest)).toThrow()
  })
})
