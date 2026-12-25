import { describe, expect, it, vi } from 'vitest'
import { TEST_ORIGIN, type RecordQuery } from '../../src/contracts/desktop'
import { EarApi } from '../../src/infrastructure/http'

const root = `${TEST_ORIGIN}/api/dev0-1/records`
const token = 'synthetic-session'
const user = 12
const rawDataId = '01941f29-7c00-7a31-8d92-34a6d38c1e71'
const id = '01941f29-7c00-7a31-8d92-34a6d38c1e72'
const batch = '01941f29-7c00-7a31-8d92-34a6d38c1e73'
const range = { start: '2026-12-24T16:00:00.000Z', end: '2026-12-25T16:00:00.000Z' }
const base = {
  id,
  user_id: user,
  raw_data_id: rawDataId,
  revision: '01941f29-7c00-7a31-8d92-34a6d38c1e74',
  started_at: '2026-12-24T16:00:00.000000Z',
  ended_at: null,
  timezone: 'Asia/Shanghai',
  created_at: '2026-12-26T12:01:00.123456Z',
  updated_at: '2026-12-26T12:01:00.123457Z',
  processing_id: null,
  producer: 'ear.core.main',
  producer_version: '0.1.0',
  type: 'base',
  evidence: 'observed',
  content: '合成样例，无真实数据。',
  format: null,
}
const plain = { ...base, data: null }
const structured = {
  ...base,
  processing_id: batch,
  type: 'synthetic_event',
  producer: 'example.reader.main',
  evidence: 'inferred',
  format: 'example.synthetic_event.v1',
  data: { nested: [null, 1.25, true, '<a>合成正文</a>'] },
}
const mock = (body: unknown) => new EarApi(async () => Response.json(body))

describe('服务端记录只读接口（仅合成响应）', () => {
  it('时间与来源查询互斥，单独编码游标；不改变微秒精度，不向渲染器透传扩展字段', async () => {
    const cursor = 'opaque+/?&raw_data_id=second#fragment'
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ items: [{ ...plain, extra: 'discard' }], next_cursor: cursor }),
      )
      .mockResolvedValueOnce(Response.json({ items: [], next_cursor: null }))
      .mockResolvedValueOnce(Response.json({ items: [plain], next_cursor: null }))
      .mockResolvedValueOnce(Response.json({ ...structured, href: 'https://unexpected.invalid' }))
    const api = new EarApi(request)
    expect(await api.recordPage(token, user, range)).toStrictEqual({
      items: [{ ...base, data_json: null }],
      next_cursor: cursor,
    })
    expect(await api.recordPage(token, user, range, cursor)).toEqual({
      items: [],
      next_cursor: null,
    })
    await api.recordPage(token, user, { rawDataId })
    const { data, ...expected } = structured
    expect(await api.recordDetail(token, user, id)).toStrictEqual({
      ...expected,
      data_json: JSON.stringify(data),
    })
    expect(request).toHaveBeenCalledTimes(4)
    const common = { limit: '20', sort_by: 'started_at', order: 'desc' }
    const byDate = { ...common, ...range, time_match: 'overlaps' }
    const urls = request.mock.calls.map(([url, init]) => {
      expect(init).toMatchObject({
        method: 'GET',
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
        signal: expect.any(AbortSignal),
      })
      expect(init?.body).toBeUndefined()
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${token}`)
      return new URL(String(url))
    })
    expect(urls.pop()?.href).toBe(`${root}/${id}`)
    for (const url of urls) expect(url.origin + url.pathname + url.hash).toBe(root)
    expect(urls.map((u) => Object.fromEntries(u.searchParams))).toEqual([
      byDate,
      { ...byDate, cursor },
      { ...common, raw_data_id: rawDataId },
    ])
  })

  it('时间段可跨日，精确接受一微秒重叠；按来源和详情读取不强套日期范围', async () => {
    const early = { ...plain, started_at: '2026-12-24T15:59:59.999999Z' }
    const overlap = { ...early, ended_at: '2026-12-24T16:00:00.000001Z' }
    const list = (row: unknown) => mock({ items: [row], next_cursor: null })
    await expect(list(overlap).recordPage(token, user, range)).resolves.toMatchObject({
      items: [{ ended_at: overlap.ended_at }],
    })
    await expect(list(early).recordPage(token, user, { rawDataId })).resolves.toMatchObject({
      items: [{ id }],
    })
    await expect(mock(early).recordDetail(token, user, id)).resolves.toMatchObject({ id })
    for (const row of [
      early,
      { ...early, ended_at: plain.started_at },
      { ...plain, started_at: '2026-12-25T16:00:00.000000Z' },
    ])
      await expect(list(row).recordPage(token, user, range)).rejects.toMatchObject({
        code: 'integrity',
      })
    await expect(list(plain).recordPage(token, user, { rawDataId: batch })).rejects.toMatchObject({
      code: 'integrity',
    })
  })

  it('非法查询条件和 ID 在发送前拒绝', async () => {
    const request = vi.fn<typeof fetch>()
    const api = new EarApi(request)
    for (const bad of ['../auth/login', id + '?x', id + '#other', id.toUpperCase()]) {
      await expect(api.recordDetail(token, user, bad)).rejects.toMatchObject({
        code: 'invalid-input',
      })
      await expect(api.recordPage(token, user, { rawDataId: bad })).rejects.toMatchObject({
        code: 'invalid-input',
      })
    }
    for (const query of [
      {},
      null,
      { ...range, rawDataId },
      { ...range, start: range.end },
      { ...range, end: '2026-12-32T00:00:00.000Z' },
      { ...range, start: plain.started_at },
    ])
      await expect(api.recordPage(token, user, query as RecordQuery)).rejects.toMatchObject({
        code: 'invalid-input',
      })
    for (const cursor of ['', '\t', 'a\n', 'x'.repeat(4097)])
      await expect(api.recordPage(token, user, range, cursor)).rejects.toMatchObject({
        code: 'invalid-input',
      })
    expect(request).not.toHaveBeenCalled()
  })

  it.each([
    { items: [plain, { ...plain, user_id: user + 1 }], next_cursor: null },
    { items: Array(21).fill(plain), next_cursor: null },
    { items: [] },
    { items: [], next_cursor: '' },
    { items: [], next_cursor: 'repeat' },
    { items: [], next_cursor: 'x'.repeat(4097) },
    { items: [], next_cursor: 123 },
  ])('拒绝异常分页或含其他账号的整页 #%#', async (body) => {
    await expect(mock(body).recordPage(token, user, range, 'repeat')).rejects.toMatchObject({
      code: 'integrity',
    })
  })

  it.each([
    { id: batch },
    { user_id: user + 1 },
    { raw_data_id: 'invalid' },
    { revision: 'r2' },
    { processing_id: batch },
    { processing_id: 'invalid', type: 'speech' },
    { type: 'not valid' },
    { type: 'a'.repeat(65) },
    { evidence: 'unknown' },
    { producer: '' },
    { producer_version: null },
    { timezone: 'bad\0zone' },
    { created_at: range.start },
    { updated_at: plain.started_at },
    { started_at: '2026-02-30T00:00:00.000000Z' },
    { ended_at: plain.started_at },
    { content: '' },
    { content: 'secret\0' },
    { content: '\ud800' },
    { content: '文'.repeat(21846) },
    { format: structured.format },
    { data: [] },
    { data: undefined },
    { data: {}, format: 'incorrect' },
    { data: [true], format: structured.format },
    { data: { a: 9007199254740992 }, format: structured.format },
    { data: { a: '文'.repeat(88000) }, format: structured.format },
    {
      data: { a: Array.from({ length: 40 }).reduce<unknown>((value) => [value], 'text') },
      format: structured.format,
    },
  ])('拒绝 ID 错配、非法元信息与异常正文 #%#', async (change) => {
    await expect(mock({ ...plain, ...change }).recordDetail(token, user, id)).rejects.toMatchObject(
      { code: 'integrity' },
    )
  })

  it('跨流块校验正文及 JSON 字节边界，允许整页大于 1 MiB', async () => {
    const value = {
      ...structured,
      content: '🧪'.repeat(16384),
      data: { a: 'x'.repeat(256 * 1024 - 8) },
    }
    const bytes = new TextEncoder().encode(JSON.stringify(value))
    const api = new EarApi(
      async () =>
        new Response(
          new ReadableStream({
            start(ctrl) {
              for (let i = 0; i < bytes.length; i += 4093) ctrl.enqueue(bytes.subarray(i, i + 4093))
              ctrl.close()
            },
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    )
    const result = await api.recordDetail(token, user, id)
    expect(result.content).toBe(value.content)
    expect(Buffer.byteLength(result.data_json!)).toBe(256 * 1024)
    const page = await mock({
      items: Array(20).fill({ ...plain, content: value.content }),
      next_cursor: null,
    }).recordPage(token, user, range)
    expect(page.items).toHaveLength(20)
    await expect(
      mock({ ...plain, extra: 'x'.repeat(1024 * 1024) }).recordDetail(token, user, id),
    ).rejects.toMatchObject({ code: 'api' })
  })

  it('未授权与资源不存在均拒绝，不输出服务端正文，不在客户端自动重试', async () => {
    const failure = (status: number, code: string) =>
      Response.json(
        { type: `https://example.com/problems/${code}`, status, detail: 'private' },
        { status, headers: { 'Content-Type': 'application/problem+json' } },
      )
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(failure(401, 'unauthorized'))
      .mockResolvedValueOnce(failure(401, 'invalid-credentials'))
      .mockImplementation(async () => failure(404, 'not-found'))
    const api = new EarApi(request)
    await expect(api.recordPage(token, user, range)).rejects.toMatchObject({
      status: 401,
      unauthorized: true,
      message: expect.not.stringContaining('private'),
    })
    await expect(api.recordDetail(token, user, id)).rejects.toMatchObject({
      status: 401,
      unauthorized: false,
    })
    await expect(api.recordDetail(token, user, id)).rejects.toMatchObject({
      status: 404,
      message: '记录不存在或当前账号无权查看。',
    })
    await expect(api.detail(token, user, rawDataId)).rejects.toMatchObject({
      status: 404,
      message: '原始数据不存在或当前账号无权查看。',
    })
    await expect(api.recordPage(token, user, range)).rejects.toMatchObject({
      status: 404,
      message: expect.stringContaining('记录查询'),
    })
    expect(request).toHaveBeenCalledTimes(5)
  })

  it('已取消不发送；收取正文中途取消关闭流，不返回部分结果', async () => {
    const cancel = vi.fn()
    const controller = new AbortController()
    const request = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(ctrl) {
              ctrl.enqueue(new TextEncoder().encode('{"items":['))
            },
            pull() {
              controller.abort()
            },
            cancel,
          }),
          { headers: { 'content-type': 'application/json' } },
        ),
    )
    const api = new EarApi(request)
    await expect(
      api.recordPage(token, user, range, undefined, AbortSignal.abort()),
    ).rejects.toMatchObject({ code: 'paused' })
    expect(request).not.toHaveBeenCalled()
    await expect(
      api.recordPage(token, user, range, undefined, controller.signal),
    ).rejects.toMatchObject({ code: 'paused' })
    expect(cancel).toHaveBeenCalledOnce()
  })
})
