import type { components } from '../../contracts/api.generated'
import type { RecordPage, RecordQuery, ServerRecord } from '../../contracts/desktop'
import { ApiError } from './errors'
import { formatName, isTimestamp, symbolic, uuid7 } from './fields'

function invalid(): never {
  throw new ApiError('记录与当前账号、查询条件或接口契约不匹配。', false, 'integrity')
}

function invalidQuery(): never {
  throw new ApiError('记录查询条件无效。', false, 'invalid-input')
}

function id(value: unknown) {
  if (typeof value !== 'string' || !uuid7.test(value)) invalid()
  return value
}

function label(value: unknown, max = 255) {
  if (
    typeof value !== 'string' ||
    value.length > max * 2 ||
    !value.trim() ||
    /[\p{Cc}\p{Cs}]/u.test(value) ||
    [...value].length > max
  )
    invalid()
  return value
}

// Parsed JSON is data, never a renderer object, link or template. Bound traversal
// before serializing, and reject numbers that JSON.stringify would lose or null.
function checkData(value: unknown, depth = 0): void {
  if (depth > 32) invalid()
  if (typeof value === 'string') {
    if (value.includes('\0') || /\p{Cs}/u.test(value)) invalid()
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
      invalid()
  } else if (Array.isArray(value)) {
    if (value.length > 128 * 1024) invalid()
    for (const child of value) checkData(child, depth + 1)
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key.includes('\0') || /\p{Cs}/u.test(key)) invalid()
      checkData(child, depth + 1)
    }
  }
}

function json(value: unknown, format: string | null) {
  if (format === null) {
    if (value !== null) invalid()
    return null
  }
  if (!formatName.test(format) || !value || typeof value !== 'object' || Array.isArray(value))
    invalid()
  checkData(value)
  const result = JSON.stringify(value)
  if (Buffer.byteLength(result) > 256 * 1024) invalid()
  return result
}

export function serverRecord(value: unknown, userId: number, expectedId?: string): ServerRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  const v = value as Record<string, unknown>
  const { started_at, ended_at, created_at, updated_at, evidence, content } = v
  const type = label(v.type, 64)
  const format = v.format === null ? null : label(v.format)
  if (
    v.user_id !== userId ||
    (expectedId !== undefined && v.id !== expectedId) ||
    !isTimestamp(started_at) ||
    (ended_at !== null && (!isTimestamp(ended_at) || ended_at <= started_at)) ||
    !isTimestamp(created_at) ||
    !isTimestamp(updated_at) ||
    updated_at < created_at ||
    !symbolic.test(type) ||
    (type === 'base') !== (v.processing_id === null) ||
    (evidence !== 'observed' &&
      evidence !== 'computed' &&
      evidence !== 'inferred' &&
      evidence !== 'user_stated') ||
    typeof content !== 'string' ||
    !content.length ||
    Buffer.byteLength(content) > 64 * 1024 ||
    content.includes('\0') ||
    /\p{Cs}/u.test(content)
  )
    invalid()
  const fields = {
    id: id(v.id),
    user_id: userId,
    started_at,
    ended_at,
    timezone: v.timezone === null ? null : label(v.timezone),
    created_at,
    updated_at,
    revision: id(v.revision),
    raw_data_id: id(v.raw_data_id),
    producer: label(v.producer),
    producer_version: label(v.producer_version),
    processing_id: v.processing_id === null ? null : id(v.processing_id),
    type,
    evidence,
    content,
    format,
  } satisfies Omit<components['schemas']['Record'], 'data'>
  return { ...fields, data_json: json(v.data, format) }
}

function instant(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 24 &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  )
}

function isCursor(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 4096 &&
    !!value.trim() &&
    !/[\p{Cc}\p{Cs}]/u.test(value)
  )
}

export function recordRequest(userId: number, query: RecordQuery, cursor?: string) {
  const params = new URLSearchParams({ limit: '20', sort_by: 'started_at', order: 'desc' })
  if (
    !Number.isSafeInteger(userId) ||
    userId <= 0 ||
    !query ||
    typeof query !== 'object' ||
    Array.isArray(query) ||
    (cursor !== undefined && !isCursor(cursor))
  )
    invalidQuery()
  if (cursor !== undefined) params.set('cursor', cursor)
  let matches: (item: ServerRecord) => boolean
  if ('rawDataId' in query) {
    const source = query.rawDataId
    if (
      Object.keys(query).length !== 1 ||
      !Object.hasOwn(query, 'rawDataId') ||
      typeof source !== 'string' ||
      !uuid7.test(source)
    )
      invalidQuery()
    params.set('raw_data_id', source)
    matches = (item) => item.raw_data_id === source
  } else {
    const { start, end } = query
    if (
      Object.keys(query).length !== 2 ||
      !Object.hasOwn(query, 'start') ||
      !Object.hasOwn(query, 'end') ||
      !instant(start) ||
      !instant(end) ||
      start >= end
    )
      invalidQuery()
    params.set('start', start)
    params.set('end', end)
    params.set('time_match', 'overlaps')
    // Compare UTC strings at equal precision. Date.parse alone would truncate a
    // segment ending one microsecond inside the left edge of the requested day.
    const from = start.slice(0, -1) + '000Z',
      until = end.slice(0, -1) + '000Z'
    matches = ({ started_at, ended_at }) =>
      started_at < until && (ended_at === null ? started_at >= from : ended_at > from)
  }
  function parse(data: Record<string, unknown>): RecordPage {
    const { items, next_cursor } = data
    if (
      !Array.isArray(items) ||
      items.length > 20 ||
      (next_cursor !== null && (!isCursor(next_cursor) || next_cursor === cursor))
    )
      invalid()
    const rows = items.map((item) => serverRecord(item, userId))
    if (!rows.every(matches)) invalid()
    return { items: rows, next_cursor }
  }
  return { params, parse }
}
