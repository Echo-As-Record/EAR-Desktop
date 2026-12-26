import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { TEST_INSTANCE, TEST_ORIGIN, type Metadata } from '../../src/contracts/desktop'
import {
  EarApi,
  ApiError,
  discoverInstance,
  InstanceMismatch,
  preferredProtocol,
} from '../../src/infrastructure/http'

const instance = {
  instance_id: TEST_INSTANCE,
  mode: 'normal',
  server_version: '0.1.0',
  api_versions: ['dev0-2'],
}
const account = { id: 3, username: 'alice', display_name: '测试', is_admin: false }
const token = 'synthetic-token'
const timestamp = '2026-12-17T10:00:00.123456Z'
const bytes = Buffer.from([0, 1, 2, 255])
const meta: Metadata = {
  id: '01941f29-7c00-7a31-8d92-34a6d38c1e71',
  capture_device_id: '01941f29-7c00-7a31-8d92-34a6d38c1e72',
  type: 'audio',
  source_type: 'voice_recorder',
  source_id: null,
  started_at: timestamp,
  ended_at: '2026-12-17T10:01:00.123456Z',
  timezone: null,
  file_size_bytes: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
  file_name: '测试.m4a',
  media_type: 'audio/mp4',
  format: null,
  capture_note: '合成\n样本',
}
const receipt = {
  id: meta.id,
  sha256: meta.sha256,
  file_size_bytes: bytes.length,
  uploaded_at: timestamp,
}
const apiRoot = TEST_ORIGIN + '/api/dev0-2'
const problem = (status: number, type: string) =>
  Response.json(
    { type: 'https://example.com/problems/' + type, status, title: '不应展示', detail: '秘密' },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  )

describe('服务发现与离线判断（仅模拟请求）', () => {
  it('发现文档含重名协议字段时不允许最后一项覆盖首项并改变持久化协议', async () => {
    const raw = JSON.stringify(instance).replace('{', '{"api_versions":["dev0-1"],')
    const upgrade = vi.fn()
    const api = new EarApi(
      async () => new Response(raw, { headers: { 'content-type': 'application/json' } }),
      { origin: TEST_ORIGIN, instanceId: TEST_INSTANCE, protocol: 'dev0-1' },
      upgrade,
    )
    await expect(api.info()).rejects.toBeInstanceOf(ApiError)
    expect(upgrade).not.toHaveBeenCalled()
    expect(api.protocol).toBe('dev0-1')
  })
  it.each(
    [['dev0-2'], ['dev0-1', 'dev0-2'], ['dev0-2', 'dev0-1']].map((api_versions) => ({
      api_versions,
    })),
  )('同实例向前升级一次，优先使用 dev0-2，禁止静默降级：%j', async ({ api_versions }) => {
    const request = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json({ ...instance, api_versions }))
    const onUpgrade = vi.fn()
    const api = new EarApi(
      request,
      { origin: TEST_ORIGIN, instanceId: TEST_INSTANCE, protocol: 'dev0-1' },
      onUpgrade,
    )
    expect(api.protocol).toBe('dev0-1')
    expect(preferredProtocol(await api.info())).toBe('dev0-2')
    expect(api.protocol).toBe('dev0-2')
    await api.info()
    expect(onUpgrade).toHaveBeenCalledOnce()
    request.mockResolvedValueOnce(Response.json(account))
    await api.me(token)
    expect(request.mock.calls.at(-1)?.[0]).toBe(`${apiRoot}/users/me`)
    request.mockResolvedValueOnce(Response.json({ ...instance, api_versions: ['dev0-1'] }))
    await expect(api.info()).rejects.toBeInstanceOf(InstanceMismatch)
    expect(api.protocol).toBe('dev0-2')
    expect(request).toHaveBeenCalledTimes(4)
    for (const [url, init] of request.mock.calls)
      if (url === TEST_ORIGIN + '/info')
        expect(new Headers(init?.headers).has('authorization')).toBe(false)
  })
  it('旧目标继续按原版本读取账号及原始资料；新绑定不接受退役前缀', async () => {
    const legacy = { ...instance, api_versions: ['dev0-1'] }
    const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(legacy))
    const info = await discoverInstance(TEST_ORIGIN, request)
    const onUpgrade = vi.fn()
    expect(preferredProtocol(info)).toBe('dev0-1')
    const api = new EarApi(
      request,
      { origin: TEST_ORIGIN, instanceId: TEST_INSTANCE, protocol: preferredProtocol(info) },
      onUpgrade,
    )
    await api.info()
    await expect(new EarApi(request).info()).rejects.toBeInstanceOf(InstanceMismatch)
    request
      .mockResolvedValueOnce(Response.json(account))
      .mockResolvedValueOnce(Response.json({ items: [], next_cursor: null }))
    await api.me(token)
    await api.list(token, account.id)
    expect(request.mock.calls.slice(-2).map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/dev0-1/users/me',
      '/api/dev0-1/raw-data',
    ])
    expect(onUpgrade).not.toHaveBeenCalled()
  })
  it('发现身份不符或持久化失败时不完成升级，未发业务请求', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...instance, instance_id: meta.id }))
      .mockResolvedValueOnce(Response.json(instance))
    const fail = vi.fn(() => {
      throw Error('storage failed')
    })
    const api = new EarApi(
      request,
      { origin: TEST_ORIGIN, instanceId: TEST_INSTANCE, protocol: 'dev0-1' },
      fail,
    )
    await expect(api.info()).rejects.toBeInstanceOf(InstanceMismatch)
    expect(fail).not.toHaveBeenCalled()
    await expect(api.info()).rejects.toThrow('storage failed')
    expect(api.protocol).toBe('dev0-1')
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      TEST_ORIGIN + '/info',
      TEST_ORIGIN + '/info',
    ])
  })
  it('规范化源地址后只发一次无凭据的 GET /info，绑定后必须严格匹配实例', async () => {
    const origin = 'https://ear.example.org'
    const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(instance))
    expect(await discoverInstance('https://EAR.example.org:443/', request)).toEqual(instance)
    expect(request).toHaveBeenCalledTimes(1)
    const [url, init] = request.mock.calls[0]!
    expect(url).toBe(`${origin}/info`)
    expect(init).toMatchObject({
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      signal: expect.any(AbortSignal),
    })
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    expect(init?.body).toBeUndefined()
    const client = new EarApi(request, { origin, instanceId: meta.id, protocol: 'dev0-1' })
    await expect(client.info()).rejects.toBeInstanceOf(InstanceMismatch)
  })
  it.each([
    'http://example.org',
    'https://name:password@example.org',
    'https://example.org/path',
    'https://example.org?x',
    'https://example.org#x',
    'https://example.org/..',
    'https://',
  ])('拒绝非 HTTPS 源 %s，不发送请求', async (origin) => {
    const request = vi.fn<typeof fetch>()
    await expect(discoverInstance(origin, request)).rejects.toMatchObject({ code: 'invalid-input' })
    expect(request).not.toHaveBeenCalled()
  })
  it.each([
    { mode: 'mock' },
    { instance_id: 'not-a-uuid' },
    { instance_id: '01941f29-7c00-4a31-8d92-34a6d38c1e71' },
    { api_versions: ['dev0-10'] },
  ])('发现时拒绝不可信身份 %j', async (delta) => {
    await expect(
      discoverInstance(TEST_ORIGIN, async () => Response.json({ ...instance, ...delta })),
    ).rejects.toBeInstanceOf(InstanceMismatch)
  })
  it.each([
    ['ENOTFOUND', 'network'],
    ['EHOSTUNREACH', 'network'],
    ['ECONNREFUSED', 'network'],
    ['UND_ERR_CONNECT_TIMEOUT', 'timeout'],
    ['CERT_HAS_EXPIRED', 'api'],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'api'],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'api'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', 'api'],
    ['ERR_SSL_BAD_RECORD_MAC_ALERT', 'api'],
    ['UNKNOWN', 'api'],
  ])('仅已知网络故障允许离线：%s → %s', async (code, expected) => {
    const request = vi
      .fn<typeof fetch>()
      .mockRejectedValue(
        new TypeError('private', { cause: Object.assign(new Error('private-path'), { code }) }),
      )
    await expect(new EarApi(request).me(token)).rejects.toMatchObject({
      code: expected,
      message: expect.not.stringContaining('private'),
    })
  })
  it.each([
    () => Response.redirect('https://elsewhere.invalid'),
    () => new Response(new Uint8Array([255]), { headers: { 'Content-Type': 'application/json' } }),
    () => new Response('invalid', { headers: { 'Content-Type': 'application/json' } }),
    () => new Response(null, { status: 503 }),
    () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(Object.assign(new Error('private'), { code: 'ECONNRESET' }))
          },
        }),
        { status: 401, headers: { 'Content-Type': 'application/problem+json' } },
      ),
  ])('重定向、错误正文、非成功状态均不是离线信号 %#', async (response) => {
    await expect(discoverInstance(TEST_ORIGIN, async () => response())).rejects.toMatchObject({
      code: 'api',
    })
  })
})

describe('注册（仅模拟请求）', () => {
  const input = { username: 'Alice', password: ' synthetic ' }
  it.each([{}, { displayName: '测试' }])(
    '只发送规定的注册字段并返回普通用户，不自动登录 %j',
    async (optional) => {
      const request = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json({ ...account, extra: 'secret' }, { status: 201 }))
      expect(await new EarApi(request).register({ ...input, ...optional })).toEqual(account)
      expect(request).toHaveBeenCalledTimes(1)
      const [url, init] = request.mock.calls[0]!
      expect(url).toBe(`${apiRoot}/auth/register`)
      expect(init?.method).toBe('POST')
      expect(new Headers(init?.headers).has('Authorization')).toBe(false)
      expect(JSON.parse(String(init?.body))).toStrictEqual({
        ...input,
        ...('displayName' in optional ? { display_name: optional.displayName } : {}),
      })
    },
  )
  it.each([
    [200, account],
    [201, { ...account, is_admin: true }],
    [201, { ...account, username: 'another' }],
  ] as const)('拒绝意外的注册响应 %#', async (status, data) => {
    await expect(
      new EarApi(async () => Response.json(data, { status })).register(input),
    ).rejects.toMatchObject({ code: 'api' })
  })
  it.each([
    [403, 'registration-disabled', 'denied', '未开放注册'],
    [409, 'username-taken', 'conflict', '用户名已被占用'],
    [422, 'validation-error', 'invalid-input', '数据校验失败'],
  ] as const)('按完整错误 URI 区分注册失败 %i', async (status, type, code, message) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(problem(status, type))
    await expect(new EarApi(request).register(input)).rejects.toMatchObject({
      code,
      message: expect.stringContaining(message),
      unauthorized: false,
    })
    expect(request).toHaveBeenCalledTimes(1)
  })
  it('不凭相同的错误 URI 后缀认定用户名冲突', async () => {
    const response = Response.json(
      { status: 409, type: 'https://other.example/problems/username-taken' },
      { status: 409, headers: { 'Content-Type': 'application/problem+json' } },
    )
    await expect(new EarApi(async () => response).register(input)).rejects.toMatchObject({
      code: 'conflict',
      message: expect.not.stringContaining('用户名'),
    })
  })
  it('注册限流提示 Retry-After，不自动重试', async () => {
    const response = problem(429, 'rate-limit-exceeded')
    response.headers.set('Retry-After', '42')
    const request = vi.fn<typeof fetch>().mockResolvedValue(response)
    await expect(new EarApi(request).register(input)).rejects.toMatchObject({
      code: 'rate-limit',
      message: expect.stringContaining('42 秒'),
    })
    expect(request).toHaveBeenCalledTimes(1)
  })
})

describe('EarApi（仅模拟请求）', () => {
  let directory: string
  let path: string
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'ear-http-'))
    path = join(directory, 'local-copy.bin')
    await writeFile(path, bytes)
  })
  afterAll(async () => {
    if (directory && directory.startsWith(join(tmpdir(), 'ear-http-')))
      await rm(directory, { recursive: true })
  })

  it('固定实例和版本，不随软件版本选择协议，拒绝重定向', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json({ ...instance, extra: true }))
    expect(await new EarApi(request).info()).toEqual(instance)
    expect(request).toHaveBeenCalledWith(
      TEST_ORIGIN + '/info',
      expect.objectContaining({
        method: 'GET',
        redirect: 'error',
        signal: expect.any(AbortSignal),
      }),
    )
  })
  it.each([
    { mode: 'mock' },
    { mode: 'unknown' },
    { mode: null },
    { instance_id: meta.id },
    { api_versions: ['dev0-10'] },
    { api_versions: [false, 'dev0-1'] },
  ])('拒绝不可信实例 %j', async (delta) => {
    await expect(
      new EarApi(async () => Response.json({ ...instance, ...delta })).info(),
    ).rejects.toBeInstanceOf(ApiError)
  })
  it('登录保留原始密码，按会话查询和退出，不向上返回额外字段', async () => {
    const login = { user: account, access_token: token, expires_at: '2099-01-01T00:00:00.000000Z' }
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(login))
      .mockResolvedValueOnce(Response.json({ ...account, extra: token }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const client = new EarApi(request)
    expect(await client.login('Alice', ' synthetic ', meta.capture_device_id)).toEqual(login)
    expect(await client.me(token)).toEqual(account)
    await client.logout(token)
    expect(request.mock.calls.map(([url, options]) => [url, options?.method])).toEqual([
      [apiRoot + '/auth/login', 'POST'],
      [apiRoot + '/users/me', 'GET'],
      [apiRoot + '/auth/logout', 'POST'],
    ])
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      username: 'Alice',
      password: ' synthetic ',
      device_id: meta.capture_device_id,
    })
    for (const [, options] of request.mock.calls.slice(1)) {
      expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer ' + token)
      expect(options?.body).toBeUndefined()
    }
  })
  it('只有明确失效的受保护令牌才设置 unauthorized', async () => {
    const invalid = new EarApi(async () => problem(401, 'invalid-credentials'))
    await expect(
      invalid.login('alice', 'wrong-password', meta.capture_device_id),
    ).rejects.toMatchObject({ unauthorized: false, message: '用户名或密码错误。' })
    await expect(invalid.me(token)).rejects.toMatchObject({ unauthorized: false })
    const expired = new EarApi(async () => problem(401, 'unauthorized'))
    await expect(expired.me(token)).rejects.toMatchObject({ unauthorized: true })
    await expect(expired.logout(token)).rejects.toMatchObject({ unauthorized: true })
    await expect(expired.upload(token, meta, path)).rejects.toMatchObject({ unauthorized: true })
  })
  it.each([201, 200])('PUT %i：验证 multipart 线格式及原始回执', async (status) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(receipt, { status }))
    expect(await new EarApi(request).upload(token, meta, path)).toEqual(receipt)
    const [url, init] = request.mock.calls[0]!
    expect(url).toBe(apiRoot + '/raw-data/' + meta.id)
    expect(init?.method).toBe('PUT')
    expect(init?.redirect).toBe('error')
    const wire = new Request(url, init)
    expect(wire.headers.get('Authorization')).toBe('Bearer ' + token)
    expect(wire.headers.get('Content-Type')).toMatch(/^multipart\/form-data; boundary=/)
    const parts = await wire.formData()
    expect([...parts.keys()]).toEqual(['metadata', 'file'])
    expect(JSON.parse(String(parts.get('metadata')))).toEqual(meta)
    const file = parts.get('file') as File
    expect(file.name).toBe(meta.file_name)
    expect(Buffer.from(await file.arrayBuffer())).toEqual(bytes)
  })
  it('409 不自动重试且不泄露服务器文案', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(problem(409, 'raw-data-conflict'))
    await expect(new EarApi(request).upload(token, meta, path)).rejects.toMatchObject({
      unauthorized: false,
      message: '同一编号的原始数据存在冲突，未覆盖已有数据。',
    })
    expect(request).toHaveBeenCalledTimes(1)
  })
  function interrupted(status: number) {
    let first = true
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (first) {
            controller.enqueue(new TextEncoder().encode('{"status":'))
            first = false
          } else controller.error(Object.assign(new Error('private'), { code: 'ECONNRESET' }))
        },
      }),
      {
        status,
        headers: {
          'Content-Type': status < 300 ? 'application/json' : 'application/problem+json',
          'Retry-After': '43',
        },
      },
    )
  }
  it.each([200, 201])('PUT %i 后回执中断仅允许队列有界重试，不标记离线', async (status) => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(interrupted(status))
    await expect(new EarApi(request).upload(token, meta, path)).rejects.toMatchObject({
      code: 'transfer',
      retryableUpload: true,
      unauthorized: false,
      message: expect.not.stringContaining('private'),
    })
    expect(request).toHaveBeenCalledOnce()
  })
  it('收到完整但格式错误的 PUT 回执不是网络中断，不自动重试', async () => {
    const request = async () =>
      new Response('invalid', { status: 201, headers: { 'Content-Type': 'application/json' } })
    await expect(new EarApi(request).upload(token, meta, path)).rejects.toMatchObject({
      code: 'api',
      retryableUpload: false,
    })
  })
  it('相同的中断发生在身份核验时不允许离线解锁或上传重试', async () => {
    await expect(new EarApi(async () => interrupted(200)).me(token)).rejects.toMatchObject({
      code: 'api',
      retryableUpload: false,
      unauthorized: false,
    })
  })
  it.each([408, 429, 500, 503, 409, 401])(
    '错误正文中断仍保留 %i 与 Retry-After，但不推断撤销',
    async (status) => {
      await expect(
        new EarApi(async () => interrupted(status)).upload(token, meta, path),
      ).rejects.toMatchObject({
        status,
        retryAfterMs: 43000,
        unauthorized: false,
        retryableUpload: false,
      })
    },
  )
  it.each([
    { id: meta.capture_device_id },
    { sha256: 'a'.repeat(64) },
    { file_size_bytes: 7 },
    { uploaded_at: '2026-02-30T00:00:00.000000Z' },
  ])('拒绝错误回执 %j', async (delta) => {
    await expect(
      new EarApi(async () => Response.json({ ...receipt, ...delta })).upload(token, meta, path),
    ).rejects.toBeInstanceOf(ApiError)
  })
  it('网络错误不暴露原始错误，拒绝非安全整数用户编号', async () => {
    await expect(
      new EarApi(async () => {
        throw new Error('秘密')
      }).me(token),
    ).rejects.toMatchObject({
      unauthorized: false,
      message: '无法完成请求，请检查网络和服务连接。',
    })
    await expect(
      new EarApi(async () => Response.json({ ...account, id: Number.MAX_SAFE_INTEGER + 1 })).me(
        token,
      ),
    ).rejects.toBeInstanceOf(ApiError)
  })
})
