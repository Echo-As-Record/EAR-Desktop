import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  TEST_INSTANCE,
  TEST_ORIGIN,
  type Metadata,
  type RemoteItem,
} from '../../src/contracts/desktop'
import { EarApi } from '../../src/infrastructure/http'
import { Identity } from '../../src/modules/identity'

const base = TEST_ORIGIN + '/api/dev0-2/raw-data'
const token = 'synthetic-session'
const userId = 7
const id = '01941f29-7c00-7a31-8d92-34a6d38c1e71'
const started = '2026-12-17T10:00:00.000001Z'
const data = Buffer.from('synthetic only')
const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const item: RemoteItem = {
  id,
  user_id: userId,
  uploaded_at: '2026-12-17T12:00:00.000000Z',
  type: 'device_state',
  source_type: 'phone',
  source_id: null,
  capture_device_id: '01941f29-7c00-7a31-8d92-34a6d38c1e72',
  started_at: started,
  ended_at: null,
  timezone: null,
  file_name: '合成测试.json',
  media_type: 'application/json',
  format: 'earrecorder.device_state.v1',
  capture_note: '第一行\n第二行',
  file_size_bytes: data.length,
  sha256: hash(data),
}
const receipt = {
  id,
  sha256: item.sha256,
  file_size_bytes: data.length,
  uploaded_at: item.uploaded_at,
}

describe('服务端原始数据（合成响应）', () => {
  it('精确保留微秒、未知类型和不透明游标，返回值不夹带额外字段', async () => {
    const cursor = 'opaque+/=?&type=other#end'
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ items: [{ ...item, extra: 'discard' }], next_cursor: cursor }),
      )
      .mockResolvedValueOnce(Response.json({ items: [], next_cursor: null }))
      .mockResolvedValueOnce(Response.json({ ...item, url: 'https://unexpected.invalid' }))
    const api = new EarApi(fetcher)
    const first = await api.list(token, userId)
    expect(first).toEqual({ items: [item], next_cursor: cursor })
    expect(await api.list(token, userId, first.next_cursor!)).toEqual({
      items: [],
      next_cursor: null,
    })
    expect(await api.detail(token, userId, id)).toEqual(item)
    const [one, two, three] = fetcher.mock.calls
    expect(new URL(String(one![0])).searchParams.has('cursor')).toBe(false)
    const params = new URL(String(two![0])).searchParams
    expect(params.get('cursor')).toBe(cursor)
    expect(params.has('type')).toBe(false)
    expect(three![0]).toBe(`${base}/${id}`)
    for (const [, options] of fetcher.mock.calls) {
      expect(options).toMatchObject({ method: 'GET', redirect: 'error' })
      expect(new Headers(options?.headers).get('authorization')).toBe(`Bearer ${token}`)
    }
  })

  it('允许整页合法说明超过单条 JSON 的大小上限', async () => {
    const items = Array.from({ length: 20 }, (_, i) => ({
      ...item,
      id: id.slice(0, -2) + String(i).padStart(2, '0'),
      capture_note: '字'.repeat(4096),
    }))
    expect(
      (
        await new EarApi(async () => Response.json({ items, next_cursor: null })).list(
          token,
          userId,
        )
      ).items,
    ).toEqual(items)
  })

  it.each([
    { items: [item, { ...item, user_id: userId + 1 }], next_cursor: null },
    { items: [item], next_cursor: 5 },
    { items: [item], next_cursor: '' },
    { items: [] },
    { items: Array(21).fill(item), next_cursor: null },
  ])('列表含其他用户记录或无效分页契约时拒绝整页 #%#', async (response) => {
    await expect(
      new EarApi(async () => Response.json(response)).list(token, userId),
    ).rejects.toMatchObject({ code: 'integrity' })
  })

  it.each([
    { user_id: userId + 1 },
    { id: item.capture_device_id },
    { ended_at: started },
    { file_size_bytes: 1.5 },
    { sha256: 'unverified' },
    { file_name: '../bad.json' },
    { file_name: '..\\bad.json' },
    { source_type: null, source_id: id },
    { uploaded_at: '2026-02-30T00:00:00.000000Z' },
  ])('详情拒绝跨账号、ID 错配、路径和字段损坏 #%#', async (delta) => {
    await expect(
      new EarApi(async () => Response.json({ ...item, ...delta })).detail(token, userId, id),
    ).rejects.toThrow()
  })

  it('非法 ID 不构造下载或详情请求', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const api = new EarApi(fetcher)
    await expect(api.detail(token, userId, '../me')).rejects.toThrow()
    await expect(
      api.download(token, { ...item, id: '../me' }, null, new AbortController().signal, vi.fn()),
    ).rejects.toThrow()
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each([429, 503])('保留 %i 状态和 Retry-After 供调度层处理，不直接重试', async (status) => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status, headers: { 'retry-after': '17' } }))
    await expect(new EarApi(fetcher).detail(token, userId, id)).rejects.toMatchObject({
      status,
      retryAfterMs: 17000,
    })
    expect(fetcher).toHaveBeenCalledOnce()
  })
})

function splitResponse() {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(data.subarray(0, 3))
        controller.enqueue(data.subarray(3))
        controller.close()
      },
    }),
    { headers: { 'Content-Disposition': 'attachment; filename="server.bin"' } },
  )
}

describe('原件流式传输（仅独立临时目录）', () => {
  let root: string
  let file: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'ear-remote-'))
    file = join(root, 'selected.bin')
  })
  afterEach(async () => {
    if (root.startsWith(join(tmpdir(), 'ear-remote-')))
      await rm(root, { recursive: true, force: true })
  })

  it.each([true, false])('校验完整字节与摘要后发布或仅校验；落盘=%s', async (save) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(splitResponse())
    const progress = vi.fn()
    expect(
      await new EarApi(fetcher).download(
        token,
        item,
        save ? file : null,
        new AbortController().signal,
        progress,
      ),
    ).toEqual(receipt)
    expect(fetcher.mock.calls[0]?.[0]).toBe(`${base}/${id}/file`)
    expect(progress.mock.calls).toEqual([[3], [data.length]])
    expect(await readdir(root)).toEqual(save ? ['selected.bin'] : [])
    if (save) expect(await readFile(file)).toEqual(data)
  })

  it('已存在的目标文件不得覆盖，且不遗留临时文件', async () => {
    await writeFile(file, 'keep')
    const api = new EarApi(async () => splitResponse())
    await expect(
      api.download(token, item, file, new AbortController().signal, vi.fn()),
    ).rejects.toMatchObject({ code: 'conflict' })
    expect(await readFile(file, 'utf8')).toBe('keep')
    expect(await readdir(root)).toEqual(['selected.bin'])
  })

  it.each(['expiry', 'lock', 'same-account-login'])(
    '会话变化 %s 时完整下载也不得发布目标文件',
    async (reason) => {
      const user = { id: userId, username: 'synthetic', display_name: 'Test', is_admin: false }
      const expires = Date.now() + 60000
      const identity = new Identity(
        {
          info: async () => ({
            instance_id: TEST_INSTANCE,
            mode: 'normal',
            server_version: 'test',
            api_versions: ['dev0-1'],
          }),
          login: async () => ({
            user,
            access_token: token,
            expires_at: new Date(expires).toISOString(),
          }),
          me: async () => user,
          logout: async () => {},
        },
        item.capture_device_id,
        TEST_INSTANCE,
      )
      await identity.login('synthetic', 'test-only')
      const api = new EarApi(async () => splitResponse())
      const clock = vi.spyOn(Date, 'now')
      try {
        await expect(
          identity.authorized(identity.account(), async (t, guard) => {
            if (reason === 'same-account-login') {
              await identity.logout(true)
              await identity.login('synthetic', 'test-only')
            }
            return api.download(
              t,
              item,
              file,
              new AbortController().signal,
              (n) => {
                if (n === data.length) {
                  if (reason === 'expiry') clock.mockReturnValue(expires)
                  if (reason === 'lock') identity.lock()
                }
              },
              guard,
            )
          }),
        ).rejects.toMatchObject({ code: 'session' })
        expect(await readdir(root)).toEqual([])
      } finally {
        clock.mockRestore()
      }
    },
  )

  it('最终授权检查触发取消时仍不发布临时件', async () => {
    const cancel = new AbortController()
    const api = new EarApi(async () => splitResponse())
    const guard = vi.fn(() => cancel.abort())
    await expect(
      api.download(token, item, file, cancel.signal, vi.fn(), guard),
    ).rejects.toMatchObject({ code: 'paused' })
    expect(guard).toHaveBeenCalledOnce()
    expect(await readdir(root)).toEqual([])
  })

  it.each([data.subarray(1), Buffer.alloc(data.length), Buffer.concat([data, data])])(
    '拒绝截断、同大小异内容和超长响应 #%#',
    async (bytes) => {
      const api = new EarApi(async () => new Response(bytes))
      for (const out of [null, file])
        await expect(
          api.download(token, item, out, new AbortController().signal, vi.fn()),
        ).rejects.toMatchObject({ code: 'integrity' })
      expect(await readdir(root)).toEqual([])
    },
  )

  it('下载期间取消，绝不发布未核对的文件', async () => {
    const cancel = new AbortController()
    const progress = vi.fn(() => cancel.abort())
    const api = new EarApi(async () => splitResponse())
    await expect(api.download(token, item, file, cancel.signal, progress)).rejects.toMatchObject({
      code: 'paused',
    })
    expect(progress).toHaveBeenCalledOnce()
    expect(await readdir(root)).toEqual([])
  })

  it('响应中断不发布半成品，不外泄原因与路径', async () => {
    let count = 0
    const api = new EarApi(
      async () =>
        new Response(
          new ReadableStream({
            pull(c) {
              if (++count === 1) c.enqueue(data.subarray(0, 3))
              else c.error(new Error('synthetic-sensitive'))
            },
          }),
        ),
    )
    await expect(
      api.download(token, item, file, new AbortController().signal, vi.fn()),
    ).rejects.toMatchObject({ message: expect.not.stringContaining('synthetic-sensitive') })
    expect(await readdir(root)).toEqual([])
  })

  it('真实 Request 消费 FormData 时按文件字节累计上传，不含边界和字段开销', async () => {
    const bytes = Buffer.alloc(512 * 1024 + 17, 42)
    await writeFile(file, bytes)
    const meta: Metadata = {
      id,
      type: 'audio',
      source_type: 'microphone',
      source_id: null,
      capture_device_id: item.capture_device_id,
      started_at: started,
      ended_at: item.uploaded_at,
      timezone: null,
      file_name: '合成.wav',
      media_type: 'audio/wav',
      format: null,
      file_size_bytes: bytes.length,
      sha256: hash(bytes),
      capture_note: null,
    }
    const sent: number[] = []
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(sent).toEqual([])
      const request = new Request(url, init)
      const body = await request.formData()
      expect(body.get('metadata')).toBe(JSON.stringify(meta))
      expect(Buffer.from(await (body.get('file') as File).arrayBuffer())).toEqual(bytes)
      return Response.json(
        { id, file_size_bytes: bytes.length, sha256: hash(bytes), uploaded_at: item.uploaded_at },
        { status: 201 },
      )
    })
    const api = new EarApi(fetcher)
    const controller = new AbortController()
    await api.upload(token, meta, file, controller.signal, (n) => sent.push(n))
    expect(sent.length).toBeGreaterThan(1)
    expect(sent.every((n, i) => n > (sent[i - 1] ?? 0))).toBe(true)
    expect(sent.at(-1)).toBe(bytes.length)
    controller.abort()
    await expect(api.upload(token, meta, file, controller.signal)).rejects.toMatchObject({
      code: 'paused',
    })
    expect(fetcher).toHaveBeenCalledOnce()
  })
})
