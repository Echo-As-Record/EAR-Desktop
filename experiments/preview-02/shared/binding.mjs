// The dated-list profile has fixed intentions, not fixed application fields.
// No network, filesystem or Electron dependencies: both renderer and host verify it.
import {
  checkJSON,
  identifier,
  invariant,
  member,
  record,
  reserved,
  same,
  shape,
  text,
  unique,
  uuid7,
  version,
} from './validation.mjs'
export { invariant } from './validation.mjs'

export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(10))
  bytes[0] = 0x70 | (bytes[0] & 15)
  bytes[2] = 0x80 | (bytes[2] & 63)
  const s =
    Date.now().toString(16).padStart(12, '0') +
    Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('')
  return [s.slice(0, 8), s.slice(8, 12), s.slice(12, 16), s.slice(16, 20), s.slice(20)].join('-')
}

export function read(obj, path) {
  invariant(typeof path === 'string' && path.length <= 210)
  for (const k of path.split('.')) {
    invariant(member(k) && record(obj) && Object.hasOwn(obj, k), '找不到绑定字段')
    obj = obj[k]
  }
  return obj
}

const core = ['dated_list', 'editable_list', 'protected_draft']
export const capabilities = Object.freeze([...core, 'markdown', 'async_generation'])
export function variant(mod, supported = capabilities) {
  invariant(record(mod?.ui))
  const key = Object.hasOwn(mod.ui, 'desktop') ? 'desktop' : 'default'
  const spec = read(mod.ui, key)
  invariant(
    spec?.schema_version === 1 &&
      unique(spec.requires) &&
      core.every((c) => spec.requires.includes(c)) &&
      spec.requires.every((c) => supported.includes(c)),
    '缺少必要能力或版本不兼容',
  )
  return key
}

const protectedNames = new Set([
  ...reserved,
  'id',
  'revision',
  'created_at',
  'updated_at',
  'request_id',
  'base_revision',
])
const writable = (name) => member(name) && !protectedNames.has(name)
const sources = {
  index: ['view.start_date', 'view.end_date'],
  load: ['view.date'],
  save: ['view.date', 'draft.id', 'draft.base_revision', 'draft.list'],
  delete: ['view.date', 'data.id', 'data.revision'],
  generate: ['view.date', 'data.id', 'data.revision', 'view.timezone'],
}
const writes = ['save', 'delete', 'generate']
const knownFlags = ['exists', 'editing', 'dirty', 'running', 'saving', 'conflict', 'valid']

function fieldAt(path, prefix) {
  invariant(
    typeof path === 'string' &&
      path.startsWith(prefix + '.') &&
      writable(path.slice(prefix.length + 1)),
    '绑定路径无效',
  )
  return path.slice(prefix.length + 1)
}

function checkWhen(when, paths) {
  invariant(Array.isArray(when) && when.length >= 1 && when.length <= 4)
  for (const c of when) {
    if (Object.hasOwn(c, 'flag')) {
      shape(c, ['flag', 'is'])
      invariant(knownFlags.includes(c.flag) && typeof c.is === 'boolean')
    } else {
      shape(c, c.op === 'eq' ? ['path', 'op', 'value'] : ['path', 'op'])
      invariant(typeof c.path === 'string' && c.path.length <= 210 && (!paths || paths.has(c.path)))
      invariant(
        c.path === 'view.date' ||
          (/^data\.(load|index)\./.test(c.path) &&
            c.path.split('.').length <= 5 &&
            c.path.split('.').every(member)),
      )
      invariant(
        c.op === 'empty' ||
          (c.op === 'eq' && (c.value === null || ['string', 'boolean'].includes(typeof c.value))),
      )
    }
  }
}

export function condition(a, flags, context) {
  try {
    if (!Object.hasOwn(a, 'when')) return true
    checkWhen(a.when)
    return a.when.every((c) => {
      if (Object.hasOwn(c, 'flag')) return Object.hasOwn(flags, c.flag) && flags[c.flag] === c.is
      const value = read(context, c.path)
      return c.op === 'eq'
        ? value === c.value
        : value === null || value === '' || (Array.isArray(value) && !value.length)
    })
  } catch {
    return false
  }
}

function checkLayout(page) {
  const { filters, content, document } = page
  invariant(
    Array.isArray(filters) &&
      filters.length === 1 &&
      Array.isArray(content) &&
      content.length === 1,
  )
  const [picker] = filters,
    [section] = content
  shape(picker, ['type', 'bind', 'marks', 'label'])
  invariant(picker.type === 'DatePicker' && picker.bind === 'view.date' && text(picker.label, 80))
  fieldAt(picker.marks, 'data.index')
  shape(section, ['type', 'title', 'content'])
  invariant(
    section.type === 'Section' &&
      text(section.title, 80) &&
      Array.isArray(section.content) &&
      section.content.length === 1,
  )
  const [layout] = section.content
  shape(layout, ['type', 'bind', 'edit', 'read', 'operations'], ['key'])
  shape(document, ['list_field', 'source'], ['generation'])
  fieldAt(document.source, 'data.load')
  if (Object.hasOwn(document, 'generation')) {
    fieldAt(document.generation, 'data.load')
    invariant(document.source !== document.generation)
  }
  const key = Object.hasOwn(layout, 'key') ? layout.key : 'id',
    field = document.list_field
  invariant(
    layout.type === 'List' &&
      writable(field) &&
      layout.bind === `draft.${field}` &&
      (key === 'id' || writable(key)),
  )
  invariant(
    unique(layout.operations) &&
      layout.operations.length &&
      layout.operations.every((op) => ['add', 'remove', 'move'].includes(op)),
  )
  invariant(
    Array.isArray(layout.read) &&
      Array.isArray(layout.edit) &&
      layout.edit.length >= 1 &&
      layout.edit.length <= 8,
  )
  const names = layout.edit.map((f) => {
    shape(f, ['type', 'bind', 'label', 'multiline', 'required', 'max_chars'])
    invariant(
      f.type === 'TextField' &&
        text(f.label, 80) &&
        typeof f.multiline === 'boolean' &&
        typeof f.required === 'boolean',
    )
    invariant(Number.isInteger(f.max_chars) && f.max_chars >= 1 && f.max_chars <= 65536)
    return fieldAt(f.bind, 'item')
  })
  const display = layout.read.map((f) => {
    shape(f, ['type', 'bind', 'format', 'role'])
    invariant(
      f.type === 'Text' &&
        ['title', 'body'].includes(f.role) &&
        ['plain', 'markdown'].includes(f.format),
    )
    return fieldAt(f.bind, 'item')
  })
  invariant(!names.includes(key) && same(names, display), '读写字段不匹配或身份可编辑')
  return { layout, key, field, names }
}

export function route(mod, page, slot) {
  invariant(Object.hasOwn(sources, slot) && Object.hasOwn(page.calls, slot))
  const c = page.calls[slot]
  shape(c, ['service', 'method', 'version', 'arguments'])
  invariant(identifier(c.service, 2) && member(c.method) && version(c.version))
  invariant(
    mod.exports.filter(
      (e) =>
        e.service === c.service &&
        e.version === c.version &&
        e.methods.includes(c.method) &&
        read(e.slots, c.method) === slot,
    ).length === 1,
    '动作与导出不匹配',
  )
  const args = c.arguments
  invariant(
    record(args) &&
      Object.keys(args).every((k) => member(k) && !reserved.has(k) && k !== 'request_id') &&
      same(Object.values(args), sources[slot]),
    '参数必须与交互槽一一对应',
  )
  if (writes.includes(slot)) {
    const dateName = Object.keys(page.calls.load.arguments)[0]
    invariant(args[dateName] === 'view.date')
    if (slot === 'save')
      invariant(
        args.id === 'draft.id' &&
          args.base_revision === 'draft.base_revision' &&
          args[page.document.list_field] === 'draft.list',
      )
    else invariant(args.id === 'data.id' && args.base_revision === 'data.revision')
  }
  return c
}

export function describe(mod, page) {
  checkJSON(page)
  invariant(new TextEncoder().encode(JSON.stringify(page)).length <= 128 * 1024, '页面超限')
  shape(page, [
    'schema_version',
    'type',
    'id',
    'title',
    'requires',
    'filters',
    'content',
    'actions',
    'document',
    'calls',
  ])
  invariant(
    mod.role === 'app' &&
      identifier(mod.id, 3) &&
      uuid7(mod.installation_id) &&
      text(mod.app_revision),
  )
  invariant(
    page.type === 'Page' && page.schema_version === 1 && member(page.id) && text(page.title, 80),
  )
  const summary = checkLayout(page),
    doc = page.document
  const needs = [...core]
  if (doc.generation) needs.push('async_generation')
  if (summary.layout.read.some((f) => f.format === 'markdown')) needs.push('markdown')
  invariant(
    same(page.requires, needs) && same(mod.ui[variant(mod)].requires, needs),
    '页面与目录能力声明不一致',
  )
  shape(page.calls, ['index', 'load', 'save'], ['delete', 'generate'])
  const slots = Object.keys(page.calls)
  invariant(slots.includes('generate') === !!doc.generation)
  invariant(
    Array.isArray(mod.exports) &&
      mod.exports.every(
        (e) =>
          unique(e.methods) &&
          e.methods.length &&
          record(e.slots) &&
          same(e.methods, Object.keys(e.slots)),
      ),
  )
  invariant(mod.exports.reduce((n, e) => n + e.methods.length, 0) === slots.length)
  for (const slot of slots) route(mod, page, slot)
  const dateKey = Object.keys(page.calls.load.arguments)[0]
  invariant(writable(dateKey) && dateKey !== summary.field)
  const paths = new Set(['view.date', page.filters[0].marks, doc.source])
  for (const k of [dateKey, summary.field, 'id', 'revision', 'created_at', 'updated_at'])
    paths.add(`${doc.source}.${k}`)
  if (doc.generation)
    for (const suffix of ['', '.status', '.reason']) paths.add(doc.generation + suffix)
  invariant(Array.isArray(page.actions) && unique(page.actions.map((a) => a.id)))
  invariant(
    same(
      page.actions.map((a) => a.intent),
      ['edit', 'discard', ...slots.filter((s) => writes.includes(s))],
    ),
  )
  for (const a of page.actions) {
    shape(a, ['type', 'id', 'label', 'intent', 'priority', 'destructive'], ['when'])
    invariant(
      a.type === 'Action' &&
        member(a.id) &&
        text(a.label, 80) &&
        ['primary', 'secondary'].includes(a.priority) &&
        typeof a.destructive === 'boolean',
    )
    invariant(a.destructive || !['delete', 'generate'].includes(a.intent), '破坏性操作必须确认')
    if (Object.hasOwn(a, 'when')) checkWhen(a.when, paths)
  }
  return { ...summary, dateKey }
}

function day(value) {
  invariant(
    typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith('0000'),
  )
  const ms = Date.parse(`${value}T00:00Z`)
  invariant(Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value, '日期无效')
  return ms
}

function context({
  date,
  doc = null,
  draft = null,
  timezone = 'Asia/Shanghai',
  start_date,
  end_date,
}) {
  const active = date ?? start_date
  day(active)
  const month = active.slice(0, 7) + '-01'
  const next = new Date(day(month))
  next.setUTCMonth(next.getUTCMonth() + 1)
  const start = start_date ?? month,
    end = end_date ?? next.toISOString().slice(0, 10)
  const span = (day(end) - day(start)) / 86400000
  invariant(span >= 1 && span <= 366, '日期范围无效')
  return {
    view: { date: active, timezone, start_date: start, end_date: end },
    data: doc ?? { id: null, revision: null },
    draft,
  }
}

// Unknown row extensions are safe to display but never to round-trip as a reconstructed list.
function rowsValid({ names, key, layout }, rows, id, allowReadOnly) {
  invariant(Array.isArray(rows))
  let editable = true
  const seen = new Set([id])
  for (const row of rows) {
    const rowId = read(row, key)
    invariant(uuid7(rowId) && !seen.has(rowId), '条目标识无效或重复')
    seen.add(rowId)
    for (const [i, name] of names.entries()) {
      const f = layout.edit[i],
        v = read(row, name)
      invariant(
        typeof v === 'string' &&
          v.isWellFormed() &&
          [...v].length <= f.max_chars &&
          (!f.required || v.trim()) &&
          (f.multiline || !/[\p{Cc}\u2028\u2029]/u.test(v)),
        '字段内容不符合描述',
      )
    }
    if (!same(Object.keys(row), [key, ...names])) editable = false
  }
  invariant(allowReadOnly || editable, '条目有未知字段，不允许覆盖')
  return editable
}

export function checkDoc(page, summary, doc, date, allowReadOnly = false) {
  if (doc === null) return true
  const { field, dateKey } = summary
  invariant(
    field === page.document.list_field &&
      read(doc, dateKey) === date &&
      uuid7(read(doc, 'id')) &&
      text(read(doc, 'revision')),
    '文档与请求不匹配',
  )
  return rowsValid(summary, read(doc, field), doc.id, allowReadOnly)
}

export function makeCall(mod, page, slot, params) {
  const summary = describe(mod, page),
    call = route(mod, page, slot),
    ctx = context(params)
  if (slot !== 'index') day(params.date)
  if (slot === 'save') {
    const draft = ctx.draft
    invariant(
      record(draft) &&
        uuid7(draft.id) &&
        (draft.base_revision === null || text(draft.base_revision)),
    )
    rowsValid(summary, draft.list, draft.id, false)
  }
  if (slot === 'delete' || slot === 'generate') {
    invariant(slot !== 'delete' || params.doc)
    if (params.doc) checkDoc(page, summary, params.doc, params.date)
    if (slot === 'generate') invariant(text(ctx.view.timezone, 255))
  }
  const args = Object.fromEntries(
    Object.entries(call.arguments).map(([k, src]) => [k, structuredClone(read(ctx, src))]),
  )
  if (writes.includes(slot)) args.request_id = newId()
  checkJSON(args, true)
  return {
    app_id: mod.id,
    installation_id: mod.installation_id,
    app_revision: mod.app_revision,
    service: call.service,
    method: call.method,
    version: call.version,
    arguments: args,
  }
}

export function checkReply(mod, page, slot, params, result) {
  const summary = describe(mod, page)
  invariant(record(result) && Object.hasOwn(page.calls, slot))
  checkJSON(result)
  if (slot === 'index') {
    const { view } = context(params)
    const marks = read({ data: { index: result } }, page.filters[0].marks)
    invariant(unique(marks) && marks.length <= 366)
    for (const [i, d] of marks.entries()) {
      day(d)
      invariant(
        d >= view.start_date && d < view.end_date && (!i || marks[i - 1] < d),
        '无效日历标记',
      )
    }
  } else if (slot === 'load') {
    const scope = { data: { load: result } }
    checkDoc(page, summary, read(scope, page.document.source), params.date, true)
    if (page.document.generation) {
      const task = read(scope, page.document.generation)
      invariant(record(task) && ['idle', 'running', 'failed'].includes(task.status))
      if (task.status === 'failed') invariant(text(task.reason, 1024))
    }
  } else if (slot === 'save') {
    const { draft } = params
    invariant(result.id === draft.id && result.revision !== draft.base_revision)
    checkDoc(page, summary, result, params.date)
    const saved = result[summary.field]
    invariant(
      saved.length === draft.list.length &&
        saved.every((r, i) =>
          [summary.key, ...summary.names].every((k) => r[k] === draft.list[i][k]),
        ),
      '写入回执与请求快照不同',
    )
  } else if (slot === 'delete') invariant(result.deleted === true)
  else invariant(slot === 'generate' && result.status === 'running')
  return result
}
