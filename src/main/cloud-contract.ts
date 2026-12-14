import type { Control, Detail, Field, Lines, Original, Part, Progress, Scope, Values, Work } from '../shared/cloud.js'
import { moduleId, ModuleResponseError } from './module-api.js'

export function check(condition: unknown): asserts condition {
  if (!condition) throw new ModuleResponseError()
}

export function row(value: unknown) {
  check(value !== null && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

export function receipt(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value)
}

function timestamp(value: unknown) {
  check(typeof value === 'string' && Number.isFinite(Date.parse(value)))
  return value
}

function text(value: unknown, max = 4096) {
  check(typeof value === 'string' && value.length <= max)
  return value
}

function state(value: unknown) {
  check(value === 'accepted' || value === 'dispatched')
  return value
}

function integer(value: unknown, min = 0, max = 2147483647) {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max)
  return value
}

export function original(value: unknown, expected?: string): Original {
  const item = row(value)
  check(receipt(item.id) && (!expected || item.id === expected))
  return { id: item.id, source: text(item.source), kind: text(item.kind), version: integer(item.version, 1),
    mediaType: text(item.media_type), size: integer(item.size, 1, 512 << 20), state: state(item.state),
    captured: timestamp(item.captured_at), ended: item.ended_at === null ? null : timestamp(item.ended_at) }
}

function work(item: Record<string, unknown>): Work {
  return { state: text(item.state, 64), attempts: integer(item.attempts), error: item.error == null ? null : text(item.error, 128) }
}

export function progress(value: unknown, id: string): Progress {
  const data = row(value)
  check(data.id === id)
  const status = state(data.state)
  if (data.job === null) return { state: status, job: null }
  const job = row(data.job)
  const stages = job.processors ?? []
  check(Array.isArray(stages) && stages.length <= 2)
  const phases = new Set<string>()
  const processors = stages.map(item => {
    const task = row(item)
    const phase = task.phase
    check((phase === 'speech' || phase === 'ambient') && !phases.has(phase))
    phases.add(phase)
    return { ...work(task), phase } as Work & { phase: 'speech' | 'ambient' }
  })
  return { state: status, job: { ...work(job), id: text(job.id, 128), processors } }
}

export function lines(value: unknown, part: Part, cursor: string | null): Lines {
  const page = row(row(value)[part])
  const next = page.next_cursor
  check(Array.isArray(page.items) && (next === null || (typeof next === 'string' && next.length > 0 && next.length <= 8192 && next !== cursor)))
  const ids = new Set<string>()
  return { next, items: page.items.map(value => {
    const item = row(value)
    check(typeof item.id === 'string' && item.id.length > 0 && !ids.has(item.id))
    ids.add(item.id)
    const speaker = item.speaker == null ? null : row(item.speaker)
    return { id: text(item.id, 128), start: timestamp(item.start), end: timestamp(item.end),
      text: text(part === 'transcript' ? item.text : item.label, 65536),
      speaker: speaker?.label == null ? undefined : text(speaker.label, 256) }
  }) }
}

export function control(value: unknown, scope: Scope): Control {
  const item = row(value)
  const { id, enabled, ready, effective_enabled: effective, readiness, switch_owner: owner, has_fields: hasFields } = item
  check(moduleId(id) && typeof enabled === 'boolean' && typeof hasFields === 'boolean')
  check(owner === undefined || moduleId(owner))
  if (scope === 'global') check(ready === null && effective === null && readiness === null)
  else check(typeof ready === 'boolean' && typeof effective === 'boolean' && typeof readiness === 'string')
  const dependencies = item.unavailable_dependencies ?? []
  check(Array.isArray(dependencies) && dependencies.every(moduleId))
  return { id, name: text(item.name), description: text(item.description), category: text(item.category, 64),
    enabled, hasFields, revision: integer(item.revision, 1), owner, dependencies, repair: item.parameter_repair_required === true,
    ready: ready as boolean | null, effective: effective as boolean | null, readiness: readiness as string | null }
}

export function validateValues(fields: Record<string, Field>, values: unknown): Values {
  const input = row(values)
  check(Object.keys(input).length === Object.keys(fields).length)
  for (const [key, spec] of Object.entries(fields)) {
    check(Object.hasOwn(input, key))
    const value = input[key]
    if (spec.type === 'boolean') check(typeof value === 'boolean')
    else if (spec.type === 'string') {
      check(typeof value === 'string' && !/[\uD800-\uDFFF]/u.test(value) && [...value].length >= (spec.min_length ?? 0) &&
        [...value].length <= (spec.max_length ?? 512) && (!spec.choices || spec.choices.includes(value)))
    } else check(typeof value === 'number' && Number.isFinite(value) &&
      (spec.type !== 'integer' || Number.isSafeInteger(value)) &&
      (spec.min === undefined || value >= spec.min) && (spec.max === undefined || value <= spec.max))
  }
  return input as Values
}

export function detail(value: unknown, scope: Scope, id: string): Detail {
  const item = row(value)
  const summary = control(item, scope)
  check(item.scope === scope && summary.id === id && item.effective_revision === null)
  const fields = Object.entries(row(item.fields))
  check(fields.length <= 16 && summary.hasFields === !!fields.length)
  check(fields.length ? ['host_not_wired', 'provided_on_claim', 'scheduled_placement', 'bound_module_read'].includes(text(item.apply_status))
    : item.apply_status === 'not_applicable')
  const specs = Object.fromEntries(fields.map(([key, field]) => {
    const spec = row(field)
    check(moduleId(key) && ['integer','number','boolean','string'].includes(text(spec.type)) &&
      (spec.apply === 'live' || spec.apply === 'restart'))
    check(spec.choices === undefined || (spec.type === 'string' && Array.isArray(spec.choices) && spec.choices.length > 0 && spec.choices.every(v => typeof v === 'string')))
    for (const bound of ['min', 'max', 'min_length', 'max_length']) check(spec[bound] === undefined || Number.isFinite(spec[bound]))
    return [key, { ...spec, label: text(spec.label), description: text(spec.description) } as Field]
  }))
  check(item.restart_required === Object.values(specs).some(spec => spec.apply === 'restart'))
  validateValues(specs, Object.fromEntries(fields.map(([key, field]) => [key, row(field).default])))
  return { ...summary, fields: specs, values: validateValues(specs, item.values), applyStatus: text(item.apply_status) }
}
