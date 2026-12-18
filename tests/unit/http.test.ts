import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { TEST_INSTANCE, TEST_ORIGIN, type Metadata } from '../../src/contracts/desktop'
import { EarApi, ApiError } from '../../src/infrastructure/http'

const instance = {
  instance_id: TEST_INSTANCE,
  mode: 'normal',
  server_version: '0.1.0',
  api_versions: ['dev0-1'],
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
const apiRoot = TEST_ORIGIN + '/api/dev0-1'
const problem = (status: number, type: string) =>
  Response.json(
    { type: 'https://example.com/problems/' + type, status, title: '不应展示', detail: '秘密' },
    { status, headers: { 'Content-Type': 'application/problem+json' } },
  )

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
