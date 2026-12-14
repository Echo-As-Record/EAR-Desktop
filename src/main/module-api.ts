import type { CloudModule, ModuleRevision, ModuleSettings, SettingField, SettingValue } from '../shared/modules.js'

export class ModuleResponseError extends Error {}

export const moduleId = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9_]{0,54}$/.test(value)

const categories = new Set(['core', 'infrastructure', 'collection', 'preprocessing', 'extraction', 'client_support', 'application'])
const fieldTypes = new Set(['boolean', 'integer', 'number', 'string', 'credential_ref'])

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ModuleResponseError()
  return value as Record<string, unknown>
}

function label(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new ModuleResponseError()
  return value
}

function list(value: unknown): unknown[] {
  const { modules } = object(value)
  if (!Array.isArray(modules) || modules.length > 64) throw new ModuleResponseError()
  return modules
}

function match(value: unknown, pattern: RegExp): string | null {
  if (value == null) return null
  if (typeof value !== 'string' || !pattern.test(value)) throw new ModuleResponseError()
  return value
}

export function cloudModules(value: unknown, directory: boolean): CloudModule[] {
  const seen = new Set<string>()
  return list(value).map(item => {
    const { id, category, frontend, name, description, enabled } = object(item)
    if (!moduleId(id) || seen.has(id) || typeof category !== 'string' || !categories.has(category)) {
      throw new ModuleResponseError()
    }
    seen.add(id)
    let presentation: CloudModule['frontend'] = null
    if (frontend != null) {
      const data = object(frontend)
      const path = match(data.path, /^\/[a-z][a-z0-9-]{0,54}\/$/)
      const viewId = match(data.view_id, /^[a-z][a-z0-9-]{0,54}$/)
      if (!path && !viewId) throw new ModuleResponseError()
      const hosted = Array.isArray(data.assets) && data.assets.length > 0 ? viewId : null
      if (path || hosted) presentation = { label: label(data.label, 40), path, viewId: hosted }
    }
    return {
      id, category: category as CloudModule['category'],
      name: directory ? label(name, 80) : presentation?.label ?? id,
      description: directory && description ? label(description, 300) : '',
      enabled: typeof enabled === 'boolean' ? enabled : null,
      frontend: presentation,
    }
  })
}

export function frontendPath(frontend: NonNullable<CloudModule['frontend']>): string | null {
  if (frontend.viewId) {
    const query = new URLSearchParams({ view: 'module', item: frontend.viewId })
    return `/results/?${query}`
  }
  return frontend.path
}

export const revisionNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function revision(value: unknown): ModuleRevision {
  const { module_id, revision, effective_revision, restart_required } = object(value)
  if (!moduleId(module_id) || !revisionNumber(revision) || typeof restart_required !== 'boolean'
    || (effective_revision !== null && !revisionNumber(effective_revision))) throw new ModuleResponseError()
  return { module_id, revision, effective_revision, restart_required }
}

export function moduleRevisions(value: unknown): ModuleRevision[] {
  return list(value).map(revision)
}

function settingMap(value: unknown): Record<string, unknown> {
  const fields = object(value)
  const keys = Object.keys(fields)
  if (keys.length > 16 || keys.some(key => !moduleId(key) || key === 'expected_revision' || key === 'expected_version')) {
    throw new ModuleResponseError()
  }
  return fields
}

export function settingValues(value: unknown): Record<string, SettingValue> {
  const fields = settingMap(value)
  for (const item of Object.values(fields)) {
    if (item === null || typeof item === 'boolean' || (typeof item === 'string' && [...item].length <= 512)
      || (typeof item === 'number' && Number.isFinite(item))) continue
    throw new ModuleResponseError()
  }
  return fields as Record<string, SettingValue>
}

function bound(value: unknown): number | null {
  if (value == null) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ModuleResponseError()
  return value
}

export function moduleSettings(value: unknown, id: string): ModuleSettings {
  const state = revision(value)
  if (state.module_id !== id) throw new ModuleResponseError()
  const data = object(value)
  const stored = settingValues(data.stored)
  const effective = data.effective === null ? null : settingValues(data.effective)
  const fields = Object.fromEntries(Object.entries(settingMap(data.fields)).map(([key, value]) => {
    const field = object(value)
    const type = field.type as SettingField['type']
    const apply = field.apply ?? 'live'
    if (!fieldTypes.has(type) || (apply !== 'live' && apply !== 'restart') || !Object.hasOwn(stored, key)
      || (effective && !Object.hasOwn(effective, key))) throw new ModuleResponseError()
    if (type === 'credential_ref' && [stored[key], effective?.[key]].some(item =>
      item != null && (typeof item !== 'string' || !/^env:[A-Z][A-Z0-9_]{0,63}$/.test(item)))) throw new ModuleResponseError()
    return [key, {
      type, apply, label: label(field.label, 100), description: label(field.description, 300),
      min: bound(field.min), max: bound(field.max),
      min_length: bound(field.min_length), max_length: bound(field.max_length),
    } satisfies SettingField]
  }))
  if (Object.keys(stored).length !== Object.keys(fields).length
    || (effective && Object.keys(effective).length !== Object.keys(fields).length)) throw new ModuleResponseError()
  return { ...state, fields, stored, effective }
}
