import { describe, expect, it, vi } from 'vitest'
import { TEST_INSTANCE, type RecordPage, type ServerRecord } from '../../src/contracts/desktop'
import { Identity, SessionError } from '../../src/modules/identity'
import { RecordReader, type RecordApi } from '../../src/modules/records'
import { dateRange, recentDates } from '../../src/ui/recordDates'

const uuid = (n: number) => `01941f29-7c00-7a31-8d92-${String(n).padStart(12, '0')}`
const range = { start: '2026-12-01T00:00:00.000Z', end: '2026-12-08T00:00:00.000Z' }
const owner = { id: 3, username: 'test_user', display_name: 'Test', is_admin: false }
function item(n: number): ServerRecord {
  return {
    id: uuid(n),
    revision: uuid(5),
    user_id: owner.id,
    raw_data_id: uuid(6),
    started_at: '2026-12-05T12:00:00.000000Z',
    ended_at: null,
    timezone: null,
    created_at: '2026-12-05T12:01:00.000000Z',
    updated_at: '2026-12-05T12:01:00.000000Z',
    producer: 'example.test.main',
    producer_version: '1.0.0',
    processing_id: uuid(7),
    type: 'example',
    evidence: 'computed',
    content: '合成记录',
    format: 'test.example.v1',
    data_json: '{"value":42}',
  }
}
const page = (items: ServerRecord[], next_cursor: string | null = null): RecordPage => ({
  items,
  next_cursor,
})

async function setup() {
  const me = vi.fn(async () => owner)
  const identity = new Identity(
    {
      info: async () => ({
        instance_id: TEST_INSTANCE,
        api_versions: ['dev0-1'],
        server_version: 'test',
        mode: 'normal',
      }),
      login: async () => ({
        user: owner,
        access_token: 'test-session',
        expires_at: '2099-01-01T00:00:00Z',
      }),
      logout: async () => {},
      me,
    },
    uuid(8),
  )
  await identity.login(owner.username, 'synthetic-only')
  const recordPage = vi.fn<RecordApi['recordPage']>(),
    recordDetail = vi.fn<RecordApi['recordDetail']>()
  return {
    reader: new RecordReader(identity, { recordPage, recordDetail }),
    identity,
    recordPage,
    recordDetail,
    me,
  }
}

describe('按账号读取服务器记录', () => {
  it('翻页条件固定，合并同一修订并仅传递列表所需字段', async () => {
    const { reader, recordPage, recordDetail } = await setup()
    recordPage
      .mockResolvedValueOnce(page([item(1)], 'page2'))
      .mockResolvedValueOnce(page([item(1), item(2)]))
    const rows = await reader.list(range)
    expect(rows.map((r) => r.id)).toEqual([uuid(1), uuid(2)])
    expect(rows[0]).not.toHaveProperty('data_json')
    expect(recordPage.mock.calls.map((args) => args.slice(1, 4))).toEqual([
      [3, range, undefined],
      [3, range, 'page2'],
    ])
    recordDetail.mockResolvedValue(item(1))
    expect(await reader.detail(uuid(1))).toEqual(item(1))
    expect(recordDetail).toHaveBeenCalledWith('test-session', owner.id, uuid(1))
  })
  it('拒绝带身份、游标、非法边界或混合筛选的 IPC 参数', async () => {
    const { reader, recordPage, recordDetail, me } = await setup()
    for (const invalid of [
      null,
      {},
      [],
      { ...range, userId: 3 },
      { ...range, cursor: 'x' },
      { ...range, rawDataId: uuid(1) },
      { rawDataId: '../password' },
      { ...range, start: range.end },
      { ...range, start: '2026-02-29T00:00:00.000Z' },
    ])
      await expect(reader.list(invalid)).rejects.toThrow()
    await expect(reader.detail(1)).rejects.toThrow()
    expect(me).toHaveBeenCalledTimes(1)
    expect(recordPage).not.toHaveBeenCalled()
    expect(recordDetail).not.toHaveBeenCalled()
  })
  it('同一编号在翻页时发生修改，不接受混合版本', async () => {
    const { reader, recordPage } = await setup()
    for (const delta of [
      { revision: uuid(12) },
      { raw_data_id: uuid(17) },
      { content: '不同内容' },
    ]) {
      recordPage
        .mockResolvedValueOnce(page([item(1)], 'next'))
        .mockResolvedValueOnce(page([{ ...item(1), ...delta }]))
      await expect(reader.list(range)).rejects.toMatchObject({ code: 'conflict' })
    }
  })
  it('分页循环或无穷游标不能耗尽资源，也不能返回半份数据', async () => {
    const { reader, recordPage } = await setup()
    for (const cursor of ['p1', 'p2', 'p1'])
      recordPage.mockResolvedValueOnce(page([item(1)], cursor))
    await expect(reader.list(range)).rejects.toMatchObject({ code: 'integrity' })
    recordPage
      .mockClear()
      .mockImplementation(async () => page([], String(recordPage.mock.calls.length)))
    await expect(reader.list(range)).rejects.toThrow('100 页')
    expect(recordPage).toHaveBeenCalledTimes(100)
  })
  it('所有页的正文大小受限，不将超限结果发给渲染器', async () => {
    const { reader, recordPage } = await setup()
    let n = 100
    recordPage.mockImplementation(async () =>
      page(
        Array.from({ length: 20 }, () => ({ ...item(n++), content: 'x'.repeat(65536) })),
        `page-${n}`,
      ),
    )
    await expect(reader.list(range)).rejects.toThrow('正文过多')
    expect(recordPage).toHaveBeenCalledTimes(4)
  })
  it('中途取消，即使适配器迟到返回也不继续读取；下次查询可用', async () => {
    const { reader, recordPage } = await setup()
    recordPage
      .mockImplementationOnce(async (_t, _u, _q, _c, signal) => {
        reader.cancel()
        expect(signal?.aborted).toBe(true)
        return page([item(1)], 'unused')
      })
      .mockResolvedValueOnce(page([]))
    await expect(reader.list(range)).rejects.toMatchObject({ code: 'paused' })
    await expect(reader.list(range)).resolves.toEqual([])
    expect(recordPage).toHaveBeenCalledTimes(2)
  })
  it('账号核验失败时不查记录，旧会话的异步结果不交给新登录', async () => {
    const { reader, recordPage, recordDetail, identity, me } = await setup()
    recordPage.mockImplementationOnce(async () => {
      await identity.logout(true)
      await identity.login(owner.username, 'synthetic-only')
      return page([item(1)], 'unused')
    })
    await expect(reader.list({ rawDataId: uuid(6) })).rejects.toBeInstanceOf(SessionError)
    expect(recordPage).toHaveBeenCalledTimes(1)
    me.mockResolvedValue({ ...owner, id: 4 })
    await expect(reader.detail(uuid(1))).rejects.toBeInstanceOf(SessionError)
    expect(recordDetail).not.toHaveBeenCalled()
    expect(identity.user).toBeNull()
  })
})

describe('记录日期范围', () => {
  it('最近七个自然日含今天，可跨年，单日包含闰日和夏令时边界', () => {
    expect(recentDates(new Date(2026, 0, 3, 15))).toEqual({ from: '2025-12-28', to: '2026-01-03' })
    for (const [day, month, d] of [
      ['2024-02-29', 1, 29],
      ['2024-03-10', 2, 10],
      ['2024-11-03', 10, 3],
    ] as const) {
      expect(dateRange({ from: day, to: day })).toEqual({
        start: new Date(2024, month, d).toISOString(),
        end: new Date(2024, month, d + 1).toISOString(),
      })
    }
  })
  it('不能将无效日期或倒序范围自动改成其他日期', () => {
    for (const from of ['', '2026-01-02', '2025-02-29', '2026-00-01'])
      expect(dateRange({ from, to: '2026-01-01' })).toBeNull()
  })
})
