// Preview R1: finite JSON with no executable values or implicit property reads.
export function invariant(ok, reason = '描述或数据不兼容') {
  if (!ok) throw new Error(reason)
}

const unsafe = new Set(['__proto__', 'prototype', 'constructor'])
export const reserved = new Set([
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
])
export const uuid7 = (value) =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
export const member = (value) =>
  typeof value === 'string' &&
  value.length <= 64 &&
  /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(value) &&
  !unsafe.has(value)
export const identifier = (value, parts) =>
  typeof value === 'string' && value.split('.').length === parts && value.split('.').every(member)
export const text = (value, max = 128) =>
  typeof value === 'string' &&
  value.trim().length > 0 &&
  value.isWellFormed() &&
  [...value].length <= max
export const record = (obj) =>
  obj !== null &&
  typeof obj === 'object' &&
  !Array.isArray(obj) &&
  [null, Object.prototype].includes(Object.getPrototypeOf(obj))
export const unique = (array) => Array.isArray(array) && new Set(array).size === array.length
export const same = (a, b) =>
  unique(a) && unique(b) && a.length === b.length && a.every((k) => b.includes(k))
export const version = (v) =>
  typeof v === 'string' &&
  /^(?:0|[1-9][0-9]{0,9})\.(?:0|[1-9][0-9]{0,9})$/.test(v) &&
  v.split('.').every((n) => Number(n) < 2 ** 32)

export function shape(obj, required, optional = []) {
  invariant(
    record(obj) &&
      required.every((k) => Object.hasOwn(obj, k)) &&
      Object.keys(obj).every((k) => required.includes(k) || optional.includes(k)),
    '对象缺少必需字段或包含未知字段',
  )
}

export function checkJSON(value, args = false, depth = 0) {
  invariant(depth <= 32, 'JSON 层级过深')
  if (Array.isArray(value)) {
    for (const child of value) checkJSON(child, args, depth + 1)
  } else if (record(value)) {
    for (const [key, child] of Object.entries(value)) {
      invariant(
        key.isWellFormed() && !unsafe.has(key) && !(args && reserved.has(key)),
        '字段不允许',
      )
      checkJSON(child, args, depth + 1)
    }
  } else
    invariant(
      value === null ||
        typeof value === 'boolean' ||
        Number.isFinite(value) ||
        (typeof value === 'string' && value.isWellFormed()),
      '无效 JSON 值',
    )
}

// JSON.parse accepts repeated keys and discards the earlier values. Scan member
// tokens independently, on syntactically valid JSON, comparing decoded strings.
export function decodeJSON(raw) {
  let value
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error('无效 JSON')
  }
  const stack = []
  for (const [token, colon] of raw.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}[\]]/g)) {
    if (token === '{' || token === '[') {
      invariant(stack.length <= 32, 'JSON 层级过深')
      stack.push(token === '{' ? new Set() : null)
    } else if (token === '}' || token === ']') stack.pop()
    else if (colon) {
      const keys = stack.at(-1),
        name = JSON.parse(token.slice(0, -colon.length))
      invariant(keys && !keys.has(name), '重复 JSON 字段')
      keys.add(name)
    }
  }
  checkJSON(value)
  return value
}
