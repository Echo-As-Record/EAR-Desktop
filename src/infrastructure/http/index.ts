import { openAsBlob } from 'node:fs'
import type { InstanceBinding } from '../settings'
import type { ErrorCode } from '../../contracts/errors'
import {
  TEST_INSTANCE,
  TEST_ORIGIN,
  type Info,
  type Login,
  type Metadata,
  type Receipt,
  type User,
} from '../../contracts/desktop'

const version = 'dev0-1'
const api = `/api/${version}`
const problems = 'https://example.com/problems/'
const uuid7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const tokenPattern = /^[a-zA-Z0-9._~+/-]+=*$/

export class ApiError extends Error {
  constructor(
    message: string,
    readonly unauthorized = false,
    readonly code: ErrorCode = unauthorized ? 'session' : 'api',
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export class InstanceMismatch extends ApiError {}

function invalid(): never {
  throw new ApiError('服务端响应格式异常，请检查服务版本。')
}

function timestamp(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value))
    invalid()
  const date = new Date(value)
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 23) !== value.slice(0, 23))
    invalid()
  return value
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value as Record<string, unknown>
}

function user(value: unknown): User {
  const { id, username, display_name, is_admin } = object(value)
  if (
    typeof id !== 'number' ||
    !Number.isSafeInteger(id) ||
    id <= 0 ||
    typeof username !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{2,31}$/.test(username) ||
    typeof display_name !== 'string' ||
    !display_name.trim() ||
    [...display_name].length > 64 ||
    /\p{Cc}/u.test(display_name) ||
    typeof is_admin !== 'boolean'
  )
    invalid()
  return { id, username, display_name, is_admin }
}

// Neither a proxy-generated 401 nor invalid login credentials prove a saved token expired.
function problem(status: number, type: unknown, authenticated: boolean): ApiError {
  if (status === 401 && authenticated && type === problems + 'unauthorized') {
    return new ApiError('登录状态已失效，请重新登录。', true)
  }
  if (status === 401 && !authenticated && type === problems + 'invalid-credentials') {
    return new ApiError('用户名或密码错误。', false, 'invalid-credentials')
  }
  const messages: Record<number, string> = {
    400: '请求格式错误。',
    401: '认证失败，无法确认会话状态。',
    403: '当前账号无操作权限。',
    409: '同一编号的原始数据存在冲突，未覆盖已有数据。',
    413: '请求内容超过服务器大小限制。',
    415: '服务器不支持该上传格式。',
    422: '数据校验失败，请检查提交内容。',
    429: '请求过于频繁，请稍后再试。',
    503: '服务暂不可用，请检查实例配置。',
  }
  const codes: Partial<Record<number, ErrorCode>> = {
    403: 'denied',
    409: 'conflict',
    422: 'invalid-input',
    429: 'rate-limit',
  }
  return new ApiError(messages[status] ?? '服务器未能完成请求，请稍后再试。', false, codes[status])
}

async function readObject(response: Response) {
  const reader = response.body?.getReader()
  if (!reader) invalid()
  const bytes = new Uint8Array(64 * 1024)
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (size + value.length > bytes.length) {
      await reader.cancel()
      invalid()
    }
    bytes.set(value, size)
    size += value.length
  }
  return object(
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size))),
  )
}

export class EarApi {
  constructor(
    private readonly request: typeof fetch = fetch,
    private readonly target: InstanceBinding = {
      origin: TEST_ORIGIN,
      instanceId: TEST_INSTANCE,
      protocol: version,
    },
  ) {}

  private async send(
    path: string,
    method: 'GET' | 'POST' | 'PUT',
    token?: string,
    body?: string | FormData,
  ) {
    const headers = new Headers()
    if (token !== undefined) {
      if (!tokenPattern.test(token)) throw new ApiError('本地凭据格式无效，请重新登录。')
      headers.set('Authorization', `Bearer ${token}`)
    }
    if (typeof body === 'string') headers.set('Content-Type', 'application/json')
    const signal = AbortSignal.timeout(method === 'PUT' ? 20 * 60_000 : 15_000)
    try {
      const response = await this.request(this.target.origin + path, {
        method,
        headers,
        signal,
        redirect: 'error',
        credentials: 'omit',
        cache: 'no-store',
        ...(body !== undefined && { body }),
      })
      if (response.redirected) throw new ApiError('拒绝服务端重定向。')
      const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
      if (!response.ok) {
        let type: unknown
        if (mime === 'application/problem+json') {
          const error = await readObject(response)
          if (error.status === response.status) type = error.type
        } else await response.body?.cancel()
        throw problem(response.status, type, token !== undefined)
      }
      if (path === `${api}/auth/logout`) {
        if (response.status !== 204) invalid()
        return {}
      }
      if (
        mime !== 'application/json' ||
        (response.status !== 200 && !(method === 'PUT' && response.status === 201))
      ) {
        await response.body?.cancel()
        invalid()
      }
      return await readObject(response)
    } catch (error) {
      if (error instanceof ApiError) throw error
      if (signal.aborted) throw new ApiError('请求超时，结果尚未确认。', false, 'timeout')
      if (error instanceof SyntaxError) invalid()
      throw new ApiError('无法完成请求，请检查网络和服务连接。', false, 'network')
    }
  }

  async info(): Promise<Info> {
    const { instance_id, mode, server_version, api_versions } = await this.send('/info', 'GET')
    if (mode !== 'normal') throw new InstanceMismatch('未确认正常服务模式，已停止连接。')
    if (instance_id !== this.target.instanceId)
      throw new InstanceMismatch('目标服务实例不匹配，已停止连接。')
    if (
      typeof server_version !== 'string' ||
      !server_version.trim() ||
      !Array.isArray(api_versions) ||
      !api_versions.every((v) => typeof v === 'string')
    )
      invalid()
    if (!api_versions.includes(this.target.protocol))
      throw new InstanceMismatch('当前服务器不支持所需的 API 版本。')
    return { instance_id, mode, server_version, api_versions }
  }

  async login(username: string, password: string, deviceId: string): Promise<Login> {
    const data = await this.send(
      `${api}/auth/login`,
      'POST',
      undefined,
      JSON.stringify({ username, password, device_id: deviceId }),
    )
    const account = user(data.user)
    if (
      account.username !== username.toLowerCase() ||
      typeof data.access_token !== 'string' ||
      !tokenPattern.test(data.access_token)
    )
      invalid()
    return {
      user: account,
      access_token: data.access_token,
      expires_at: timestamp(data.expires_at),
    }
  }

  async me(token: string): Promise<User> {
    return user(await this.send(`${api}/users/me`, 'GET', token))
  }

  async logout(token: string): Promise<void> {
    await this.send(`${api}/auth/logout`, 'POST', token)
  }

  async upload(token: string, meta: Metadata, path: string): Promise<Receipt> {
    if (!uuid7.test(meta.id) || !/^[0-9a-f]{64}$/.test(meta.sha256))
      throw new ApiError('原件编号或摘要格式错误。')
    const file = await openAsBlob(path, { type: meta.media_type }).catch(() => {
      throw new ApiError('无法读取本地原件。')
    })
    if (file.size !== meta.file_size_bytes) throw new ApiError('本地原件大小已变化，请检查文件。')
    const body = new FormData()
    body.set('metadata', JSON.stringify(meta))
    body.set('file', file, meta.file_name)
    const data = await this.send(`${api}/raw-data/${meta.id}`, 'PUT', token, body)
    const { id, file_size_bytes, sha256, uploaded_at } = data
    if (id !== meta.id || file_size_bytes !== meta.file_size_bytes || sha256 !== meta.sha256)
      throw new ApiError('上传回执与本地原件不一致，未确认上传成功。', false, 'integrity')
    return { id, file_size_bytes, sha256, uploaded_at: timestamp(uploaded_at) }
  }
}
