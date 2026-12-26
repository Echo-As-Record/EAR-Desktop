import type {
  AppCall,
  AppDocument,
  AppGeneration,
  AppPage,
  AppRequest,
  AppResult,
  AppRow,
} from '../../contracts/apps'
import { type Binding, ensure, object, shape, text, uuid } from './descriptor'
export { type Binding, variant, bindPage } from './descriptor'

const maxCallBytes = 256 * 1024

function day(value: unknown): string {
  ensure(typeof value === 'string' && /^\d{4}-\d\d-\d\d$/.test(value) && !value.startsWith('0000'))
  const instant = new Date(`${value}T00:00:00Z`)
  ensure(Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 10) === value)
  return value
}

function month(date: string) {
  const start = day(date).slice(0, 7) + '-01'
  const next = new Date(`${start}T00:00:00Z`)
  next.setUTCMonth(next.getUTCMonth() + 1)
  return { start, end: day(next.toISOString().slice(0, 10)) }
}

// Only copy declared strings. A valid load containing future row extensions
// may be read, but is never an acceptable request or acknowledgement of a save.
function rows(page: AppPage, id: string | null, input: unknown, allowExtensions: boolean) {
  ensure(Array.isArray(input) && input.length <= (page.readonly ? 1024 : 100))
  const seen = new Set(id === null ? [] : [id])
  const list: AppRow[] = []
  let readOnly = false
  let chars = 0
  for (const raw of input) {
    const row = object(raw)
    ensure(Object.hasOwn(row, page.key))
    const rowId = page.readonly ? text(row[page.key], 255) : uuid(row[page.key])
    ensure(!seen.has(rowId))
    seen.add(rowId)
    const result: AppRow = { [page.key]: rowId }
    for (const f of page.fields) {
      const v = row[f.name]
      ensure(Object.hasOwn(row, f.name) && typeof v === 'string')
      // Bound IPC input before allocating a potentially much larger encoded
      // body. The exact limit (including JSON escaping) is checked below.
      chars += v.length
      if (!allowExtensions) ensure(chars <= maxCallBytes)
      ensure(v.length <= f.maxChars * 2 && [...v].length <= f.maxChars)
      ensure(
        (!f.required || v.trim()) &&
          !/[\p{Cs}\0]/u.test(v) &&
          (f.multiline || !/[\p{Cc}\u2028\u2029]/u.test(v)),
      )
      result[f.name] = v
    }
    if (Object.keys(row).length !== page.fields.length + 1) {
      ensure(allowExtensions)
      readOnly = true
    }
    list.push(result)
  }
  return { list, readOnly }
}

function sourceValues(page: AppPage, request: AppRequest): Record<string, unknown> {
  const { slot, date } = request
  day(date)
  if (slot === 'load' || slot === 'index') {
    shape(request, ['slot', 'date'])
    if (slot === 'load') return { 'view.date': date }
    const { start, end } = month(date)
    return { 'view.start_date': start, 'view.end_date': end }
  }
  ensure(!page.readonly)
  const required = ['slot', 'date', 'requestId', 'id', 'baseRevision']
  const base = request.baseRevision === null ? null : text(request.baseRevision, 1024)
  if (slot === 'save') {
    shape(request, [...required, 'list'])
    const id = uuid(request.id)
    return {
      'view.date': date,
      'draft.id': id,
      'draft.base_revision': base,
      'draft.list': rows(page, id, request.list, false).list,
    }
  }
  const id = request.id === null ? null : uuid(request.id)
  ensure((id === null) === (base === null))
  const common = { 'view.date': date, 'data.id': id, 'data.revision': base }
  if (slot === 'delete') {
    shape(request, required)
    ensure(id !== null)
    return common
  }
  shape(request, [...required, 'timezone'])
  const timezone = text(request.timezone, 255)
  ensure(/^[A-Za-z][\w.\-+/]*$/.test(timezone))
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone })
  } catch {
    throw new Error('不支持此时区。')
  }
  return { ...common, 'view.timezone': timezone }
}

export function makeCall(binding: Binding, request: AppRequest): AppCall {
  const { slot } = request
  ensure(typeof slot === 'string' && Object.hasOwn(binding.routes, slot))
  const route = binding.routes[slot]
  ensure(route)
  const values = sourceValues(binding.page, request)
  const args = Object.fromEntries(route.args.map(([name, source]) => [name, values[source]]))
  if (slot !== 'load' && slot !== 'index') args.request_id = uuid(request.requestId)
  const call = {
    ...binding.target,
    service: route.service,
    version: route.version,
    method: route.method,
    arguments: args,
  }
  ensure(new TextEncoder().encode(JSON.stringify(call)).length <= maxCallBytes)
  return call
}

function document(binding: Binding, date: string, input: unknown, allowExtensions: boolean) {
  const obj = object(input)
  ensure(Object.hasOwn(obj, binding.dateKey) && obj[binding.dateKey] === date)
  const id = uuid(obj.id)
  const revision = text(obj.revision, 1024)
  const { list, readOnly } = rows(binding.page, id, obj[binding.listKey], allowExtensions)
  const doc: AppDocument = { id, revision, list }
  return { doc, readOnly }
}

function generation(input: unknown): AppGeneration {
  const task = object(input)
  const { status } = task
  if (status === 'failed') return { status, reason: text(task.reason, 1024) }
  ensure(status === 'idle' || status === 'running')
  if (status === 'running' && Object.hasOwn(task, 'task_id')) uuid(task.task_id)
  return { status }
}

function conditions(page: AppPage, date: string, load: Record<string, unknown>) {
  // The index is a separate read: missing paths (including stale or missing
  // marks) must not make `empty` or `eq null` true.
  const results: Record<string, boolean> = {}
  for (const action of page.actions)
    for (const c of action.when) {
      if ('flag' in c) continue
      let value: unknown = { view: { date }, data: { load } }
      for (const part of c.path.split('.')) {
        if (
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          !Object.hasOwn(value, part)
        ) {
          value = undefined
          break
        }
        value = object(value)[part]
      }
      results[c.path] =
        c.op === 'eq'
          ? value === c.value
          : value === null || value === '' || (Array.isArray(value) && value.length === 0)
    }
  return results
}

export function checkReply(binding: Binding, request: AppRequest, input: unknown): AppResult {
  const { slot, date } = request
  ensure(typeof slot === 'string' && Object.hasOwn(binding.routes, slot))
  day(date)
  const result = object(input)
  if (slot === 'index') {
    const { start, end } = month(date)
    const marks = result[binding.marksKey]
    ensure(Array.isArray(marks) && marks.length <= 31)
    const dates: string[] = []
    for (const mark of marks) {
      const value = day(mark)
      ensure(value >= start && value < end && value > (dates.at(-1) ?? ''))
      dates.push(value)
    }
    return { slot, dates }
  }
  if (slot === 'load') {
    ensure(Object.hasOwn(result, binding.docKey))
    const raw = result[binding.docKey]
    if (binding.page.readonly) {
      // Read-only projections may have no document ID or revision, and their
      // row keys are opaque (not necessarily UUIDs). Never invent write IDs.
      let readonlyRows: AppRow[] | null = null
      if (raw !== null) {
        const value = object(raw)
        ensure(Object.hasOwn(value, binding.dateKey) && value[binding.dateKey] === date)
        ensure(Object.hasOwn(value, binding.listKey))
        readonlyRows = rows(binding.page, null, value[binding.listKey], true).list
      }
      return {
        slot,
        doc: null,
        readonlyRows,
        readOnly: true,
        generation: { status: 'idle' },
        conditions: {},
      }
    }
    const state = raw === null ? { doc: null, readOnly: false } : document(binding, date, raw, true)
    const task: AppGeneration = binding.generationKey
      ? generation(result[binding.generationKey])
      : { status: 'idle' }
    return { slot, ...state, generation: task, conditions: conditions(binding.page, date, result) }
  }
  if (slot === 'save') {
    const { doc } = document(binding, date, result, false)
    ensure(doc.id === request.id && doc.revision !== request.baseRevision)
    const expected = rows(binding.page, doc.id, request.list, false).list
    ensure(
      doc.list.length === expected.length &&
        doc.list.every((row, i) => Object.keys(row).every((k) => expected[i]?.[k] === row[k])),
    )
    return { slot, doc }
  }
  if (slot === 'delete') ensure(result.deleted === true)
  else ensure(generation(result).status === 'running')
  return { slot }
}
