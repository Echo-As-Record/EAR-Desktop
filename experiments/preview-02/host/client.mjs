import { Buffer } from 'node:buffer'
import { describe, variant } from '../shared/binding.mjs'
import {
  checkJSON,
  decodeJSON,
  identifier,
  invariant,
  member,
  record,
  shape,
  text,
  unique,
  uuid7,
  version,
} from '../shared/validation.mjs'
export { makeCall, newId } from '../shared/binding.mjs'

const permissions = [
  'records.read',
  'raw_data.read_metadata',
  'raw_data.read_content',
  'model.invoke',
  'data.egress',
  'background.run',
]
const revision = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s)

// Directory describes an application, not a grant. Disabled apps must remain visible
// to the host's permission UI even if they do not have a compatible desktop variant.
function moduleInfo(mod, installationId) {
  invariant(record(mod) && identifier(mod.id, 3) && uuid7(mod.installation_id) && text(mod.name))
  if (installationId) invariant(mod.installation_id === installationId, '安装身份不匹配')
  invariant(
    ['app', 'collector', 'processor'].includes(mod.role) && typeof mod.enabled === 'boolean',
  )
  invariant(
    ['available', 'unavailable', 'partial'].includes(mod.availability) &&
      revision(mod.policy_revision),
  )
  invariant(
    unique(mod.requested_permissions) &&
      mod.requested_permissions.every((p) => permissions.includes(p)),
  )
  invariant(
    unique(mod.granted_permissions) &&
      mod.granted_permissions.every((p) => mod.requested_permissions.includes(p)),
  )
  const scopes = mod.egress_scopes ?? []
  invariant(Array.isArray(scopes) && unique(scopes.map((s) => s.id)))
  for (const s of scopes)
    invariant(
      text(s.id) &&
        text(s.target, 255) &&
        text(s.purpose, 1024) &&
        unique(s.categories) &&
        s.categories.length &&
        s.categories.every((k) => text(k)),
    )
  const approved = mod.granted_scope_ids ?? []
  invariant(
    unique(approved) &&
      approved.every((id) => scopes.some((s) => id === s.id)) &&
      !!approved.length === mod.granted_permissions.includes('data.egress'),
  )
  if (mod.role === 'app')
    invariant(revision(mod.app_revision) && record(mod.ui) && Array.isArray(mod.exports))
  return mod
}

function checkEnvelope(body) {
  shape(body, [
    'app_id',
    'installation_id',
    'app_revision',
    'service',
    'version',
    'method',
    'arguments',
  ])
  invariant(
    identifier(body.app_id, 3) && uuid7(body.installation_id) && revision(body.app_revision),
  )
  invariant(identifier(body.service, 2) && version(body.version) && member(body.method))
  invariant(
    record(body.arguments) &&
      Object.keys(body.arguments).length <= 32 &&
      Object.keys(body.arguments).every(member),
  )
  checkJSON(body.arguments, true)
}

async function readResponse(res, max) {
  const mime = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  if (
    res.redirected ||
    mime !== (res.ok ? 'application/json' : 'application/problem+json') ||
    !res.body ||
    Number(res.headers.get('content-length')) > max
  ) {
    await res.body?.cancel().catch(() => {})
    throw new Error('无效的预览响应')
  }
  const chunks = []
  let size = 0
  for await (const chunk of res.body) {
    size += chunk.byteLength
    invariant(size <= max, '响应超限')
    chunks.push(chunk)
  }
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))
  const value = decodeJSON(raw)
  invariant(record(value))
  return value
}

function failure(code, status = 0) {
  return Object.assign(new Error(code), { code, status })
}

export async function connect(port) {
  invariant(
    ['number', 'string'].includes(typeof port) &&
      /^[1-9]\d{3,4}$/.test(String(port)) &&
      Number(port) >= 1024 &&
      Number(port) <= 65535,
    '预览端口无效',
  )
  const base = `http://127.0.0.1:${port}`
  const count = {}
  async function send(user, method, path, body, limit = 512 * 1024) {
    const headers = {}
    const discover = path === '/info'
    if (!discover) {
      invariant(user === 'alpha' || user === 'beta', '只允许模拟账号')
      headers['X-Preview-Account'] = user
    }
    let payload
    if (method !== 'GET') {
      checkJSON(body)
      payload = JSON.stringify(body)
      invariant(Buffer.byteLength(payload) <= 256 * 1024, '请求超限')
      headers['Content-Type'] = 'application/json'
    }
    const url = base + (discover ? '' : '/api/preview-02') + path
    const signal = AbortSignal.timeout(4500)
    let res
    try {
      res = await globalThis.fetch(url, {
        method,
        headers,
        body: payload,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        signal,
      })
    } catch {
      throw failure(signal.aborted ? 'preview-timeout' : 'preview-network')
    }
    count[res.status] = (count[res.status] ?? 0) + 1
    let data
    try {
      invariant(!res.url || res.url === url)
      data = await readResponse(res, limit)
    } catch {
      throw failure(signal.aborted ? 'preview-timeout' : 'invalid-response', res.status)
    }
    if (!res.ok) {
      // Only the complete problem identifier is authoritative, never the supplied title.
      const match =
        typeof data.type === 'string' &&
        /^https:\/\/example\.com\/problems\/([a-z][a-z0-9-]{0,63})$/.exec(data.type)
      if (!match || data.status !== res.status) throw failure('unexpected-error', res.status)
      throw Object.assign(failure(match[1], res.status), { type: data.type })
    }
    if (
      res.status !== 200 &&
      !(path === '/app-calls' && res.status === 202 && data.status === 'running')
    )
      throw failure('invalid-response', res.status)
    return data
  }
  const info = await send(null, 'GET', '/info', 4096)
  invariant(
    info.mode === 'mock' &&
      Array.isArray(info.api_versions) &&
      info.api_versions.includes('preview-02') &&
      uuid7(info.instance_id),
    '拒绝非模拟目标',
  )
  const modulePath = (m) => {
    invariant(uuid7(m.installation_id), '安装身份无效')
    return `/modules/${m.installation_id}`
  }
  return {
    info,
    count,
    async list(user) {
      const { modules } = await send(user, 'GET', '/modules')
      invariant(
        Array.isArray(modules) &&
          unique(modules.map((m) => m.installation_id)) &&
          unique(modules.map((m) => m.id)),
        '应用目录不完整或重复',
      )
      return modules.map((m) => moduleInfo(m))
    },
    async one(user, m) {
      return moduleInfo(await send(user, 'GET', modulePath(m)), m.installation_id)
    },
    async page(user, m) {
      invariant(revision(m.app_revision))
      const p = await send(
        user,
        'GET',
        `${modulePath(m)}/resources/${m.app_revision}/${variant(m)}`,
        undefined,
        128 * 1024,
      )
      describe(m, p)
      return p
    },
    async access(user, m, body) {
      shape(body, ['enabled', 'base_policy_revision', 'granted_permissions'], ['granted_scope_ids'])
      invariant(typeof body.enabled === 'boolean' && revision(body.base_policy_revision))
      invariant(
        unique(body.granted_permissions) &&
          body.granted_permissions.every((p) => permissions.includes(p)),
      )
      if (Object.hasOwn(body, 'granted_scope_ids'))
        invariant(unique(body.granted_scope_ids) && body.granted_scope_ids.every((k) => text(k)))
      return moduleInfo(await send(user, 'PUT', modulePath(m) + '/access', body), m.installation_id)
    },
    async call(user, body) {
      checkEnvelope(body)
      return send(user, 'POST', '/app-calls', body)
    },
  }
}
