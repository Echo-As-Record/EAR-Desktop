import {
  appPermissions,
  type AppCall,
  type AppExport,
  type AppGrant,
  type AppMissing,
  type AppModule,
  type AppNeeds,
  type AppPermission,
  type AppPolicy,
  type AppScope,
  type AppSlot,
} from '../../contracts/apps'
import type { components } from '../../contracts/api.generated'
import { ApiError } from './errors'

const slots = ['index', 'load', 'save', 'delete', 'generate'] as const
const unsafe = new Set(['__proto__', 'prototype', 'constructor'])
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
])
const uuid7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function check(condition: unknown): asserts condition {
  if (!condition) throw new ApiError('应用数据与当前安装或接口约定不匹配。', false, 'integrity')
}

function object(value: unknown): Record<string, unknown> {
  check(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)),
  )
  return value as Record<string, unknown>
}

function text(value: unknown, max = 128): string {
  check(
    typeof value === 'string' &&
      value.trim() &&
      value.length <= max * 2 &&
      [...value].length <= max &&
      !/[\p{Cc}\p{Cs}]/u.test(value),
  )
  return value
}

function member(value: unknown): string {
  const name = text(value, 64)
  check(!unsafe.has(name) && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(name))
  return name
}

function name(value: unknown, segments: number) {
  const id = text(value, 65 * segments - 1),
    parts = id.split('.')
  check(parts.length === segments)
  parts.forEach(member)
  return id
}

function version(input: unknown) {
  const value = text(input, 21)
  check(
    /^(?:0|[1-9][0-9]{0,9})\.(?:0|[1-9][0-9]{0,9})$/.test(value) &&
      value.split('.').every((n) => Number(n) < 2 ** 32),
  )
  return value
}

function requestId(value: unknown) {
  check(typeof value === 'string' && uuid7.test(value))
  return value
}

export const moduleId = (value: unknown) => name(value, 3)

export function revision(value: unknown) {
  check(typeof value === 'string' && /^[0-9a-f]{64}$/.test(value))
  return value
}

function choice<T extends string>(v: unknown, known: readonly T[]): T {
  check(typeof v === 'string' && (known as readonly string[]).includes(v))
  return v as T
}

function unique<T extends string>(v: unknown, parse: (entry: unknown) => T): T[] {
  check(Array.isArray(v) && v.length <= 32)
  const values = v.map(parse)
  check(new Set(values).size === values.length)
  return values
}

const permissions = (v: unknown) => unique(v, (k) => choice(k, appPermissions))
const scopeIds = (v: unknown) =>
  unique(v, (k) => {
    check(typeof k === 'string' && /^[a-zA-Z0-9_.-]{1,96}$/.test(k))
    return k
  })
const subset = (a: string[], b: string[]) => a.every((k) => b.includes(k))

function checkGrants(
  permissions: AppPermission[],
  ids: string[],
  requested: AppPermission[],
  available: string[],
) {
  check(
    subset(permissions, requested) &&
      subset(ids, available) &&
      !!ids.length === permissions.includes('data.egress'),
  )
}

function optional(obj: Record<string, unknown>, key: string) {
  return Object.hasOwn(obj, key) ? obj[key] : []
}

function exportsOf(value: unknown, requested: AppPermission[], scopeIDs: string[]): AppExport[] {
  check(Array.isArray(value) && value.length > 0)
  const seen = new Set<string>()
  return value.map((entry) => {
    const e = object(entry),
      service = name(e.service, 2),
      ver = version(e.version)
    check(!seen.has(service))
    seen.add(service)
    const methods = unique(e.methods, member),
      bindings = object(e.slots),
      declared = e.needs === undefined ? {} : object(e.needs)
    check(
      methods.length > 0 &&
        methods.length === Object.keys(bindings).length &&
        subset(Object.keys(declared), methods),
    )
    const needs: Record<string, AppNeeds> = {}
    const mapped: Record<string, AppSlot> = {}
    for (const method of methods) {
      mapped[method] = choice(bindings[method], slots)
      if (!Object.hasOwn(declared, method)) continue
      const n = object(declared[method]),
        caps = permissions(optional(n, 'permissions')),
        ids = scopeIds(optional(n, 'scope_ids'))
      checkGrants(caps, ids, requested, scopeIDs)
      needs[method] = { permissions: caps, scope_ids: ids }
    }
    return { service, version: ver, methods, slots: mapped, needs }
  })
}

function scopes(value: unknown): AppScope[] {
  check(Array.isArray(value))
  const ids = scopeIds(value.map((s) => object(s).id))
  return value.map((s, i) => {
    const entry = object(s),
      categories = unique(entry.categories, member)
    check(categories.length)
    return {
      id: ids[i]!,
      target: text(entry.target, 255),
      purpose: text(entry.purpose, 256),
      categories,
    }
  })
}

function matchesScope(grant: AppScope, declared: AppScope[]) {
  return declared.some(
    (s) =>
      s.id === grant.id &&
      s.target === grant.target &&
      s.purpose === grant.purpose &&
      s.categories.length === grant.categories.length &&
      subset(grant.categories, s.categories),
  )
}

function appGrant(m: Record<string, unknown>): AppGrant {
  check(m.role === 'app' && typeof m.enabled === 'boolean')
  check(!Object.hasOwn(m, 'installation_id') && !Object.hasOwn(m, 'granted_scope_ids'))
  const granted = permissions(m.granted_permissions)
  const approved = scopes(m.granted_scopes)
  check(!!approved.length === granted.includes('data.egress'))
  return {
    id: moduleId(m.id),
    role: 'app',
    enabled: m.enabled,
    policy_revision: revision(m.policy_revision),
    granted_permissions: granted,
    granted_scopes: approved,
  } satisfies components['schemas']['AppGrant']
}

function appModule(m: Record<string, unknown>): AppModule {
  const grant = appGrant(m)
  const requested = permissions(m.requested_permissions)
  const egress = scopes(m.egress_scopes),
    available = egress.map((s) => s.id)
  check(
    subset(grant.granted_permissions, requested) &&
      grant.granted_scopes.every((s) => matchesScope(s, egress)),
  )
  check(typeof m.icon === 'boolean')
  const ui: AppModule['ui'] = {}
  for (const [variant, spec] of Object.entries(object(m.ui))) {
    const parsed = object(spec)
    check(parsed.schema_version === 1)
    ui[member(variant)] = { schema_version: 1, requires: unique(parsed.requires, member) }
  }
  check(Object.keys(ui).length)
  // No unknown response fields (including names of tokens, users or routes)
  // become part of the host's directory or authorization decisions.
  return {
    ...grant,
    name: text(m.name),
    description: m.description == null ? null : text(m.description, 1024),
    version: text(m.version),
    app_revision: revision(m.app_revision),
    requested_permissions: requested,
    egress_scopes: egress,
    ui,
    exports: exportsOf(m.exports, requested, available),
  }
}

function selectApps<T>(entries: unknown, parse: (m: Record<string, unknown>) => T): T[] {
  check(Array.isArray(entries))
  const ids = new Set<string>(),
    apps: T[] = []
  for (const value of entries) {
    const m = object(value)
    const id = moduleId(m.id)
    check(!ids.has(id))
    ids.add(id)
    if (m.role === 'app') apps.push(parse(m))
  }
  return apps
}

export const appDirectory = (data: Record<string, unknown>) => selectApps(data.modules, appModule)
export const appGrants = (data: Record<string, unknown>) => selectApps(data.grants, appGrant)

export function accessBody(app: AppModule, input: AppPolicy) {
  const p = object(input),
    granted = permissions(p.granted_permissions),
    ids = scopeIds(p.granted_scope_ids)
  check(typeof p.enabled === 'boolean' && revision(p.base_policy_revision) === app.policy_revision)
  check(app.granted_scopes.every((s) => matchesScope(s, app.egress_scopes)))
  checkGrants(
    granted,
    ids,
    app.requested_permissions,
    app.egress_scopes.map((s) => s.id),
  )
  if (!p.enabled)
    check(
      subset(granted, app.granted_permissions) &&
        subset(
          ids,
          app.granted_scopes.map((s) => s.id),
        ),
    )
  return {
    enabled: p.enabled,
    base_policy_revision: app.policy_revision,
    granted_permissions: granted,
    granted_scope_ids: ids,
  } satisfies components['schemas']['AccessChange']
}

export function accessResult(value: unknown, app: AppModule, policy: AppPolicy) {
  const result = appModule(object(value))
  check(
    result.id === app.id &&
      result.app_revision === app.app_revision &&
      result.enabled === policy.enabled,
  )
  check(
    result.granted_permissions.length === policy.granted_permissions.length &&
      subset(result.granted_permissions, policy.granted_permissions),
  )
  check(
    result.granted_scopes.length === policy.granted_scope_ids.length &&
      result.granted_scopes.every(
        (s) => policy.granted_scope_ids.includes(s.id) && matchesScope(s, app.egress_scopes),
      ),
  )
  return result
}

function validateJSON(value: unknown, input = false, depth = 0): void {
  check(depth <= 32)
  if (Array.isArray(value)) {
    for (const child of value) validateJSON(child, input, depth + 1)
  } else if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(object(value))) {
      check(
        !unsafe.has(key) &&
          !/\p{Cs}/u.test(key) &&
          (!input || (!reserved.has(key) && (key !== 'request_id' || depth === 0))),
      )
      validateJSON(child, input, depth + 1)
    }
  } else
    check(
      value === null ||
        typeof value === 'boolean' ||
        Number.isFinite(value) ||
        (typeof value === 'string' && !/\p{Cs}/u.test(value)),
    )
}

export function parseAppJSON(raw: string) {
  const value: unknown = JSON.parse(raw)
  // JSON.parse silently keeps the last occurrence. Compare decoded names in
  // each object so that escaped duplicate routing and authorization keys fail.
  const stack: (Set<string> | null)[] = []
  for (const [token, colon] of raw.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\]]/g)) {
    if (token === '{' || token === '[') {
      check(stack.length < 32)
      stack.push(token === '{' ? new Set() : null)
    } else if (token === '}' || token === ']') stack.pop()
    else if (colon) {
      const keys = stack.at(-1),
        key: string = JSON.parse(token.slice(0, -colon.length))
      check(keys && !keys.has(key))
      keys.add(key)
    }
  }
  validateJSON(value)
  return object(value)
}

function route(v: Record<string, unknown>) {
  check(!Object.hasOwn(v, 'installation_id'))
  return {
    app_id: moduleId(v.app_id),
    app_revision: revision(v.app_revision),
    service: name(v.service, 2),
    method: member(v.method),
  }
}

export function appBody(input: AppCall, slot?: AppSlot) {
  const call = object(input),
    args = object(call.arguments),
    keys = Object.keys(args)
  check(Object.keys(call).length === 6 && keys.length <= 32)
  keys.forEach(member)
  validateJSON(args, true)
  const hasId = Object.hasOwn(args, 'request_id')
  if (slot !== undefined)
    check(slots.includes(slot) && hasId === (slot !== 'load' && slot !== 'index'))
  if (hasId) requestId(args.request_id)
  const data = {
    ...route(call),
    version: version(call.version),
    arguments: args,
  } satisfies components['schemas']['AppCall']
  const payload = JSON.stringify(data)
  if (Buffer.byteLength(payload) > 256 * 1024)
    throw new ApiError('应用请求超过 256 KiB，请缩短内容。', false, 'invalid-input')
  return payload
}

export function appPermission(value: unknown): AppMissing | undefined {
  try {
    const v = object(value),
      missing = permissions(v.missing_permissions),
      ids = scopeIds(v.missing_scope_ids)
    check(missing.length || ids.length)
    return {
      ...route(v),
      policy_revision: revision(v.policy_revision),
      missing_permissions: missing,
      missing_scope_ids: ids,
    } satisfies components['schemas']['Missing']
  } catch {
    return undefined
  }
}
