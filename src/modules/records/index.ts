import type { RecordPage, RecordQuery, RecordSummary, ServerRecord } from '../../contracts/desktop'
import type { ErrorCode } from '../../contracts/errors'
import { type Identity, SessionError } from '../identity'
import { requireId } from '../raw-data'

export class RecordReadError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = 'invalid-input',
  ) {
    super(message)
  }
}

export interface RecordApi {
  recordPage(
    token: string,
    userId: number,
    query: RecordQuery,
    cursor?: string,
    signal?: AbortSignal,
  ): Promise<RecordPage>
  recordDetail(token: string, userId: number, id: string): Promise<ServerRecord>
}

function instant(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === 24 &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  )
}

function queryFrom(input: unknown): RecordQuery {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const fields = Object.keys(input)
    if (fields.length === 1 && fields[0] === 'rawDataId' && 'rawDataId' in input)
      return { rawDataId: requireId(input.rawDataId) }
    if (fields.length === 2 && Object.hasOwn(input, 'start') && Object.hasOwn(input, 'end')) {
      const { start, end } = input as Record<string, unknown>
      if (instant(start) && instant(end) && start < end) return { start, end }
    }
  }
  throw new RecordReadError('请指定有效的记录时间范围或原始数据 ID。')
}

// The server cursor is not a snapshot. Never return a partial result as a
// complete refresh, or guess which of two opaque revisions should win.
export class RecordReader {
  private active: AbortController | null = null
  constructor(
    private readonly identity: Identity,
    private readonly api: RecordApi,
  ) {}

  cancel() {
    this.active?.abort()
  }

  private online() {
    const owner = this.identity.account()
    if (this.identity.status.offline) throw new SessionError('当前离线，请先重新验证账号。')
    return owner
  }

  async detail(input: unknown) {
    const owner = this.online(),
      id = requireId(input)
    return this.identity.authorized(owner, (token) =>
      this.api.recordDetail(token, owner.userId, id),
    )
  }

  async list(input: unknown): Promise<RecordSummary[]> {
    const owner = this.online(),
      query = queryFrom(input)
    if (this.active) throw new RecordReadError('已有记录查询正在进行。', 'busy')
    const controller = new AbortController()
    this.active = controller
    try {
      return await this.identity.authorized(owner, async (token, guard) => {
        const result = new Map<string, RecordSummary>()
        const cursors = new Set<string>()
        let cursor: string | undefined,
          chars = 0
        for (;;) {
          guard()
          controller.signal.throwIfAborted()
          const page = await this.api.recordPage(
            token,
            owner.userId,
            query,
            cursor,
            controller.signal,
          )
          guard()
          controller.signal.throwIfAborted()
          for (const row of page.items) {
            const { id, revision, raw_data_id, type, evidence, content, started_at, ended_at } = row
            const previous = result.get(id)
            if (previous) {
              if (
                previous.revision !== revision ||
                previous.raw_data_id !== raw_data_id ||
                previous.content !== content ||
                previous.started_at !== started_at ||
                previous.ended_at !== ended_at ||
                previous.evidence !== evidence ||
                previous.type !== type
              )
                throw new RecordReadError('记录在翻页期间发生变化，请刷新后重试。', 'conflict')
              continue
            }
            chars += content.length
            if (chars > 4 * 1024 * 1024) throw new RecordReadError('记录正文过多，请缩小日期范围。')
            result.set(id, {
              id,
              revision,
              raw_data_id,
              type,
              evidence,
              content,
              started_at,
              ended_at,
            })
          }
          if (page.next_cursor === null) return [...result.values()]
          cursor = page.next_cursor
          if (cursors.has(cursor))
            throw new RecordReadError('服务器返回了重复的分页游标，请重新查询。', 'integrity')
          cursors.add(cursor)
          if (cursors.size >= 100) throw new RecordReadError('查询超过 100 页，请缩小日期范围。')
        }
      })
    } catch (error) {
      if (controller.signal.aborted && this.identity.user)
        throw new RecordReadError('已取消查询，未加载不完整的结果。', 'paused')
      throw error
    } finally {
      this.active = null
    }
  }
}
