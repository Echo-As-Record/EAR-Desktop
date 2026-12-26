import type {
  AppCall,
  AppCondition,
  AppField,
  AppModule,
  AppPage,
  AppSlot,
  PageAction,
} from '../../contracts/apps'

// This is deliberately a closed profile. No resolver, expression evaluation,
// arbitrary request paths or executable page resources are supported.
const editable = ['dated_list', 'editable_list', 'protected_draft']
const readonly = ['dated_list', 'readonly_list']
const supported = [...editable, 'readonly_list', 'async_generation', 'markdown']
const reserved = new Set([
  'user_id',
  'user_context',
  'caller',
  'binding',
  'token',
  'authorization',
  'installation_id',
  'app_revision',
  'app_id',
  'access_token',
  'instance_id',
  'policy_revision',
  'granted_permissions',
  'granted_scope_ids',
  'granted_scopes',
  'module_id',
  'request_id',
])
const protectedFields = new Set([
  ...reserved,
  'id',
  'revision',
  'created_at',
  'updated_at',
  'base_revision',
])
const sources = {
  index: ['view.start_date', 'view.end_date'],
  load: ['view.date'],
  save: ['view.date', 'draft.id', 'draft.list', 'draft.base_revision'],
  delete: ['view.date', 'data.id', 'data.revision'],
  generate: ['view.date', 'data.id', 'data.revision', 'view.timezone'],
} as const satisfies Record<AppSlot, readonly string[]>
type Source = (typeof sources)[AppSlot][number]
type Route = Pick<AppCall, 'service' | 'version' | 'method'> & { args: [string, Source][] }
export type Binding = {
  page: AppPage
  target: Pick<AppCall, 'app_id' | 'app_revision'>
  routes: Partial<Record<AppSlot, Route>>
  dateKey: string
  listKey: string
  marksKey: string
  docKey: string
  generationKey: string | null
}

export function ensure(ok: unknown): asserts ok {
  if (!ok) throw new Error('应用声明或数据不符合当前支持的格式。')
}

export function object(input: unknown): Record<string, unknown> {
  ensure(input && typeof input === 'object' && !Array.isArray(input))
  const proto = Object.getPrototypeOf(input)
  ensure(proto === null || proto === Object.prototype)
  return input as Record<string, unknown>
}

export function shape(input: unknown, required: string[], optional: string[] = []) {
  const obj = object(input)
  ensure(
    required.every((k) => Object.hasOwn(obj, k)) &&
      Object.keys(obj).every((k) => required.includes(k) || optional.includes(k)),
  )
  return obj
}

export function uuid(value: unknown): string {
  ensure(
    typeof value === 'string' &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value),
  )
  return value
}

function member(value: unknown): string {
  ensure(
    typeof value === 'string' &&
      value.length <= 64 &&
      /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(value) &&
      value !== 'constructor' &&
      value !== 'prototype',
  )
  return value
}
function field(value: unknown): string {
  const name = member(value)
  ensure(!protectedFields.has(name))
  return name
}
function keyAt(value: unknown, prefix: string) {
  ensure(typeof value === 'string' && value.startsWith(prefix + '.'))
  return field(value.slice(prefix.length + 1))
}
function identifier(value: unknown, parts: number) {
  ensure(typeof value === 'string' && value.split('.').length === parts)
  value.split('.').forEach(member)
  return value
}
export function text(value: unknown, max: number) {
  ensure(
    typeof value === 'string' &&
      value.length <= max * 2 &&
      value.trim() &&
      !/[\p{Cc}\p{Cs}]/u.test(value) &&
      [...value].length <= max,
  )
  return value
}
function choice<const T extends string>(input: unknown, allowed: readonly T[]): T {
  const match = allowed.find((v) => v === input)
  ensure(match !== undefined)
  return match
}
function array(value: unknown, min: number, max: number): unknown[] {
  ensure(Array.isArray(value) && value.length >= min && value.length <= max)
  return value
}
function only(value: unknown) {
  return array(value, 1, 1)[0]
}
function same(actual: unknown, expected: readonly string[]) {
  ensure(
    Array.isArray(actual) &&
      new Set(actual).size === actual.length &&
      new Set(expected).size === expected.length &&
      actual.length === expected.length &&
      expected.every((k) => actual.includes(k)),
  )
}

export function variant(app: AppModule): 'desktop' | 'default' {
  const key = Object.hasOwn(app.ui, 'desktop') ? 'desktop' : 'default'
  ensure(Object.hasOwn(app.ui, key))
  const info = app.ui[key]
  ensure(info?.schema_version === 1 && Array.isArray(info.requires))
  const isReadOnly = info.requires.includes('readonly_list')
  ensure(
    new Set(info.requires).size === info.requires.length &&
      (isReadOnly ? readonly : editable).every((c) => info.requires.includes(c)) &&
      (!isReadOnly || info.requires.every((c) => readonly.includes(c) || c === 'markdown')) &&
      info.requires.every((c) => supported.includes(c)),
  )
  return key
}

function fieldPairs(list: Record<string, unknown>, key: string, isReadOnly: boolean): AppField[] {
  const read = array(list.read, 1, 8).map((item) => {
    const node = shape(item, ['type', 'bind', 'format', 'role'])
    ensure(node.type === 'Text')
    return {
      name: keyAt(node.bind, 'item'),
      format: choice(node.format, ['plain', 'markdown']),
      role: choice(node.role, ['title', 'body']),
    }
  })
  if (isReadOnly) {
    array(list.edit, 0, 0)
    const names = read.map((f) => f.name)
    ensure(!names.includes(key) && new Set(names).size === names.length)
    // The readonly profile declares Text, never an input. Only use the name
    // and format for presentation; retain the same defensive text size limit.
    return read.map((f) => ({
      ...f,
      label: f.name,
      multiline: true,
      required: false,
      maxChars: 65536,
    }))
  }
  const fields = array(list.edit, 1, 8).map((item) => {
    const node = shape(item, ['type', 'bind', 'label', 'multiline', 'required', 'max_chars'])
    const name = keyAt(node.bind, 'item')
    const display = read.find((d) => d.name === name)
    const { required, multiline, max_chars: maxChars } = node
    ensure(
      node.type === 'TextField' &&
        display &&
        display.name !== key &&
        typeof required === 'boolean' &&
        typeof multiline === 'boolean',
    )
    ensure(
      typeof maxChars === 'number' &&
        Number.isInteger(maxChars) &&
        maxChars >= 1 &&
        maxChars <= 65536,
    )
    return { ...display, label: text(node.label, 80), required, multiline, maxChars }
  })
  same(
    fields.map((f) => f.name),
    read.map((f) => f.name),
  )
  return fields
}

function actions(input: unknown, paths: Set<string>, slots: string[]): PageAction[] {
  const ids = new Set<string>()
  const predicates = new Map<string, string>()
  function condition(data: unknown): AppCondition {
    const obj = object(data)
    if (Object.hasOwn(obj, 'flag')) {
      shape(obj, ['flag', 'is'])
      ensure(typeof obj.is === 'boolean')
      return {
        flag: choice(obj.flag, [
          'exists',
          'editing',
          'dirty',
          'running',
          'saving',
          'conflict',
          'valid',
        ]),
        is: obj.is,
      }
    }
    const { path, op, value } = obj
    shape(obj, op === 'eq' ? ['path', 'op', 'value'] : ['path', 'op'])
    ensure(typeof path === 'string' && paths.has(path))
    // The bridge exposes one boolean per path; ambiguous predicates cannot be represented.
    const predicate = JSON.stringify([op, value])
    ensure(!predicates.has(path) || predicates.get(path) === predicate)
    predicates.set(path, predicate)
    if (op === 'empty') return { path, op }
    ensure(
      op === 'eq' && (value === null || typeof value === 'boolean' || typeof value === 'string'),
    )
    return { path, op, value }
  }
  const result = array(input, 3, 5).map((item) => {
    const node = shape(item, ['type', 'id', 'label', 'priority', 'intent', 'destructive'], ['when'])
    const id = member(node.id)
    const intent = choice(node.intent, ['edit', 'discard', 'save', 'delete', 'generate'])
    ensure(node.type === 'Action' && !ids.has(id) && typeof node.destructive === 'boolean')
    ensure(node.destructive || !['delete', 'generate'].includes(intent))
    ids.add(id)
    return {
      intent,
      label: text(node.label, 80),
      priority: choice(node.priority, ['primary', 'secondary']),
      destructive: node.destructive,
      when: Object.hasOwn(node, 'when') ? array(node.when, 1, 4).map(condition) : [],
    }
  })
  same(
    result.map((a) => a.intent),
    ['edit', 'discard', ...slots.filter((s) => s !== 'index' && s !== 'load')],
  )
  return result
}

function routesFor(app: AppModule, calls: Record<string, unknown>, listKey: string) {
  const routes: Binding['routes'] = {}
  const exports = new Map<string, AppSlot>()
  for (const entry of app.exports) {
    same(entry.methods, Object.keys(entry.slots))
    ensure(entry.methods.length > 0)
    for (const method of entry.methods) {
      const key = `${entry.service}/${entry.version}/${method}`
      const slot = entry.slots[method]
      ensure(slot && !exports.has(key))
      exports.set(key, slot)
    }
  }
  ensure(exports.size === Object.keys(calls).length)
  for (const slot of Object.keys(calls) as AppSlot[]) {
    const node = shape(calls[slot], ['service', 'version', 'method', 'arguments'])
    const service = identifier(node.service, 2),
      method = member(node.method),
      version = node.version
    ensure(
      typeof version === 'string' &&
        /^(0|[1-9]\d{0,9})\.(0|[1-9]\d{0,9})$/.test(version) &&
        version.split('.').every((n) => Number(n) < 2 ** 32),
    )
    ensure(exports.get(`${service}/${version}/${method}`) === slot)
    const args = object(node.arguments)
    same(Object.values(args), sources[slot])
    routes[slot] = {
      service,
      version,
      method,
      args: Object.entries(args).map(([name, src]) => {
        ensure(!reserved.has(member(name)))
        return [name, choice(src, sources[slot])]
      }),
    }
  }
  const dateKey = field(routes.load?.args[0]?.[0])
  ensure(dateKey !== listKey)
  for (const slot of ['save', 'delete', 'generate'] as const) {
    const route = routes[slot]
    if (!route) continue
    const args = Object.fromEntries(route.args)
    ensure(args[dateKey] === 'view.date')
    if (slot === 'save')
      ensure(
        args.id === 'draft.id' &&
          args.base_revision === 'draft.base_revision' &&
          args[listKey] === 'draft.list',
      )
    else ensure(args.id === 'data.id' && args.base_revision === 'data.revision')
  }
  return { routes, dateKey }
}

export function bindPage(app: AppModule, input: unknown): Binding {
  ensure(app.role === 'app')
  const spec = app.ui[variant(app)]
  ensure(spec)
  const isReadOnly = spec.requires.includes('readonly_list')
  ensure(typeof app.app_revision === 'string' && /^[0-9a-f]{64}$/.test(app.app_revision))
  const target = {
    app_id: identifier(app.id, 3),
    app_revision: app.app_revision,
  }
  const root = shape(input, [
    'type',
    'schema_version',
    'id',
    'title',
    'requires',
    'filters',
    'content',
    'actions',
    'document',
    'calls',
  ])
  ensure(root.type === 'Page' && root.schema_version === 1)
  const picker = shape(only(root.filters), ['type', 'label', 'bind', 'marks'])
  ensure(picker.type === 'DatePicker' && picker.bind === 'view.date')
  const marksKey = keyAt(picker.marks, 'data.index')
  const section = shape(only(root.content), ['type', 'title', 'content'])
  const list = shape(only(section.content), ['type', 'bind', 'operations', 'read', 'edit'], ['key'])
  ensure(section.type === 'Section' && list.type === 'List')
  const doc = shape(root.document, ['list_field', 'source'], ['generation'])
  const docKey = keyAt(doc.source, 'data.load'),
    listKey = field(doc.list_field)
  const generationKey = Object.hasOwn(doc, 'generation') ? keyAt(doc.generation, 'data.load') : null
  ensure(docKey !== generationKey)
  ensure(list.bind === (isReadOnly ? `data.load.${docKey}.${listKey}` : `draft.${listKey}`))
  if (isReadOnly) {
    ensure(!generationKey)
    array(root.actions, 0, 0)
    array(list.operations, 0, 0)
  }
  const key = !Object.hasOwn(list, 'key') || list.key === 'id' ? 'id' : field(list.key)
  const fields = fieldPairs(list, key, isReadOnly)
  const operations: AppPage['operations'] = array(list.operations, isReadOnly ? 0 : 1, 3).map(
    (op) => choice(op, ['add', 'remove', 'move']),
  )
  ensure(new Set(operations).size === operations.length)
  const needs = isReadOnly ? [...readonly] : [...editable]
  if (generationKey) needs.push('async_generation')
  if (fields.some((f) => f.format === 'markdown')) needs.push('markdown')
  same(root.requires, needs)
  same(spec.requires, needs)
  const calls = isReadOnly
    ? shape(root.calls, ['index', 'load'])
    : shape(root.calls, ['index', 'load', 'save'], ['delete', 'generate'])
  ensure(!!generationKey === Object.hasOwn(calls, 'generate'))
  const { routes, dateKey } = routesFor(app, calls, listKey)
  const source = `data.load.${docKey}`
  const paths = new Set(['view.date', `data.index.${marksKey}`, source])
  for (const k of [dateKey, listKey, 'id', 'revision', 'created_at', 'updated_at'])
    paths.add(`${source}.${k}`)
  if (generationKey)
    for (const k of ['', '.status', '.reason']) paths.add(`data.load.${generationKey}${k}`)
  const page = {
    id: member(root.id),
    readonly: isReadOnly,
    title: text(root.title, 80),
    section: text(section.title, 80),
    dateLabel: text(picker.label, 80),
    key,
    fields,
    operations,
    actions: isReadOnly ? [] : actions(root.actions, paths, Object.keys(calls)),
  }
  ensure(new TextEncoder().encode(JSON.stringify(root)).length <= 128 * 1024)
  return { target, routes, dateKey, listKey, docKey, marksKey, generationKey, page }
}
