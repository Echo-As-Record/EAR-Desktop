import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { TEST_INSTANCE, TEST_ORIGIN, type Metadata } from '../../src/contracts/desktop'
import {
  discoverInstance,
  EarApi,
  HttpsTransport,
  InstanceMismatch,
  type BoundTarget,
  type RequestTransport,
  type TransportRequest,
} from '../../src/infrastructure/http'

// Synthetic adapter only. There is no EarLink implementation or SDK here.
const peer = { channel: 'earlink', address: 'synthetic-peer' } as const
const target: BoundTarget = { ...peer, instanceId: TEST_INSTANCE, protocol: 'dev0-1' }
const info = {
  instance_id: TEST_INSTANCE,
  server_version: 'test',
  mode: 'normal',
  api_versions: ['dev0-1'],
}
const user = { id: 1, username: 'sample', display_name: 'Sample', is_admin: false }
const stamp = '2026-12-17T10:00:00.123456Z'
const device = '01941f29-7c00-7a31-8d92-34a6d38c1e72'
const synthetic = (request: RequestTransport['request']): RequestTransport => ({ target, request })

describe('单一业务协议与可替换传输', () => {
  it('匿名发现不携带凭据，已绑定的通道不可冒充匿名探测', async () => {
    const request = vi.fn<RequestTransport['request']>(async () => Response.json(info))
    await expect(discoverInstance(peer, synthetic(request))).rejects.toBeInstanceOf(
      InstanceMismatch,
    )
    expect(request).not.toHaveBeenCalled()
    expect(
      await discoverInstance(peer, { target: { ...target, instanceId: null }, request }),
    ).toEqual(info)
    const [input] = request.mock.calls[0]!
    expect(input).toMatchObject({ path: '/info', method: 'GET', signal: expect.any(AbortSignal) })
    expect(input.headers.has('Authorization')).toBe(false)
    expect(input.body).toBeUndefined()
  })

  it('替身收到相对路径和业务语义，支持登录、查询和流式响应', async () => {
    const login = { user, access_token: 'synthetic', expires_at: stamp }
    const calls: TransportRequest[] = []
    const api = new EarApi(
      synthetic(async (input) => {
        calls.push(input)
        if (input.path === '/api/dev0-1/auth/login') return Response.json(login)
        if (input.path === '/api/dev0-1/users/me') {
          const bytes = new TextEncoder().encode(JSON.stringify(user))
          return new Response(
            new ReadableStream({
              start(c) {
                c.enqueue(bytes.slice(0, 6))
                c.enqueue(bytes.slice(6))
                c.close()
              },
            }),
            { headers: { 'Content-Type': 'application/json' } },
          )
        }
        return Response.json(info)
      }),
      target,
    )
    expect(await api.info()).toEqual(info)
    expect(await api.login(user.username, 'synthetic-only', device)).toEqual(login)
    expect(await api.me('synthetic')).toEqual(user)
    expect(calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', '/info'],
      ['POST', '/api/dev0-1/auth/login'],
      ['GET', '/api/dev0-1/users/me'],
    ])
    expect(calls[1]!.headers.has('Authorization')).toBe(false)
    expect(JSON.parse(String(calls[1]!.body))).toMatchObject({
      username: 'sample',
      device_id: device,
    })
    expect(calls[2]!.headers.get('authorization')).toBe('Bearer synthetic')
  })

  it('原件维持 multipart + 文件流，采集字段和持久化回执不由通道决定', async () => {
    const file = 'tests/fixtures/ear-synthetic.m4a'
    const bytes = await readFile(file)
    const id = '01941f29-7c00-7a31-8d92-34a6d38c1e71'
    const digest = {
      id,
      file_size_bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
    const receipt = { ...digest, uploaded_at: stamp }
    const meta: Metadata = {
      ...digest,
      type: 'audio',
      source_type: null,
      source_id: null,
      capture_device_id: device,
      started_at: stamp,
      ended_at: '2026-12-17T10:00:01.275456Z',
      timezone: null,
      file_name: 'synthetic.m4a',
      media_type: 'audio/mp4',
      format: null,
      capture_note: null,
    }
    const request = vi.fn<RequestTransport['request']>(async () =>
      Response.json(receipt, { status: 201 }),
    )
    const api = new EarApi(synthetic(request), target)
    expect(await api.upload('synthetic', meta, file)).toEqual(receipt)
    const [input] = request.mock.calls[0]!
    expect(input).toMatchObject({
      path: `/api/dev0-1/raw-data/${id}`,
      method: 'PUT',
      signal: expect.any(AbortSignal),
    })
    expect(input.body).toBeInstanceOf(FormData)
    const body = input.body as FormData
    expect(body.get('metadata')).toBe(JSON.stringify(meta))
    const part = body.get('file') as File
    expect(part.name).toBe(meta.file_name)
    expect(Buffer.from(await new Response(part.stream()).arrayBuffer())).toEqual(bytes)
    request.mockResolvedValueOnce(Response.json({ state: 'delivered' }))
    await expect(api.upload('synthetic', meta, file)).rejects.toMatchObject({ code: 'integrity' })
  })

  it.each([
    { channel: 'https' as const, address: TEST_ORIGIN },
    { protocol: 'dev0-2' as const },
    { address: 'another-peer' },
    { instanceId: device },
    { instanceId: null },
  ])('拒绝已选通道与实际绑定不符：%j', async (delta) => {
    const request = vi.fn<RequestTransport['request']>()
    const api = new EarApi({ target: { ...target, ...delta }, request }, target)
    await expect(api.me('synthetic')).rejects.toBeInstanceOf(InstanceMismatch)
    expect(request).not.toHaveBeenCalled()
  })

  it('在途通道改变不接受响应，也不发送下一次凭据', async () => {
    const mutable = { ...target }
    const request = vi.fn<RequestTransport['request']>(async () => {
      mutable.address = 'changed'
      return Response.json(user)
    })
    const api = new EarApi({ target: mutable, request }, mutable)
    await expect(api.me('synthetic')).rejects.toBeInstanceOf(InstanceMismatch)
    await expect(api.me('synthetic')).rejects.toBeInstanceOf(InstanceMismatch)
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('固定替身不自动重绑到另一协议，目标原协议消失时拒绝', async () => {
    const request = vi
      .fn<RequestTransport['request']>()
      .mockResolvedValueOnce(Response.json({ ...info, api_versions: ['dev0-2', 'dev0-1'] }))
      .mockResolvedValueOnce(Response.json({ ...info, api_versions: ['dev0-2'] }))
    const upgrade = vi.fn()
    const api = new EarApi(synthetic(request), target, upgrade)
    await api.info()
    expect(api.protocol).toBe('dev0-1')
    await expect(api.info()).rejects.toBeInstanceOf(InstanceMismatch)
    expect(upgrade).not.toHaveBeenCalled()
    expect(request.mock.calls.map(([r]) => r.path)).toEqual(['/info', '/info'])
  })

  it('未注入匹配的非 HTTPS 适配器时不走 HTTP 回退', async () => {
    const send = vi.fn<typeof fetch>()
    await expect(discoverInstance(peer, send)).rejects.toBeInstanceOf(InstanceMismatch)
    expect(() => new EarApi(send, target)).toThrow(InstanceMismatch)
    expect(send).not.toHaveBeenCalled()
  })

  it('超时通过 AbortSignal 传递；不重发、不回退', async () => {
    const controller = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal)
    const send = vi.fn<RequestTransport['request']>(async ({ signal }) => {
      controller.abort(new DOMException('timeout', 'TimeoutError'))
      signal.throwIfAborted()
      return Response.json(user)
    })
    try {
      await expect(new EarApi(synthetic(send), target).me('synthetic')).rejects.toMatchObject({
        code: 'timeout',
      })
      expect(timeout).toHaveBeenCalledWith(15000)
      expect(send).toHaveBeenCalledTimes(1)
    } finally {
      timeout.mockRestore()
    }
  })

  it('HTTPS 仅接受选定来源的相对 API 路径', async () => {
    const send = vi.fn<typeof fetch>()
    const transport = new HttpsTransport(
      { ...target, channel: 'https', address: TEST_ORIGIN },
      send,
    )
    for (const path of [
      '//other.invalid/info',
      'https://other.invalid/info',
      '/../info',
      '/@x#fragment',
      '/api/dev0-2/users/me',
      '/api/dev0-10/users/me',
    ]) {
      await expect(
        transport.request({
          method: 'GET',
          path,
          headers: new Headers(),
          signal: new AbortController().signal,
        }),
      ).rejects.toBeInstanceOf(InstanceMismatch)
    }
    expect(send).not.toHaveBeenCalled()
  })
})
