import { useEffect, useRef, useState } from 'react'
import type { RecordSummary, RemoteItem, ServerRecord } from '../contracts/desktop'
import { Details } from './LibraryList'
import { Empty, Icon } from './Icon'
import { dateRange, recentDates } from './recordDates'
import type { Session } from './useSession'
import './records.css'

export type RecordSource = { id: string; name: string | null }
type Props = { session: Session; source: RecordSource | undefined; clear: () => void }
type Result = { rows: RecordSummary[]; range: string; stale: boolean }
type Expansion = { record: ServerRecord } | { id: string; source: RemoteItem }

const evidence = {
  observed: '直接观测',
  computed: '计算结果',
  inferred: '推断结果',
  user_stated: '用户陈述',
}
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })
const typeLabel = (type: string) =>
  type === 'base' ? '基础记录' : type === 'speech' ? '语音转写' : type

function RecordDetails({ record: r }: { record: ServerRecord }) {
  const fields = [
    ['记录 ID', r.id],
    ['来源原始数据 ID', r.raw_data_id],
    ['记录类型', r.type],
    ['信息性质', evidence[r.evidence]],
    ['事件起点', r.started_at],
    ['事件终点', r.ended_at ?? '瞬时事件'],
    ['事件时区', r.timezone],
    ['生成模块', r.producer],
    ['模块版本', r.producer_version],
    ['处理批次 ID', r.processing_id],
    ['创建时间', r.created_at],
    ['更新时间', r.updated_at],
    ['当前修订', r.revision],
    ['数据格式', r.format ?? '纯文本'],
  ] as const
  return (
    <>
      <dl className="fields">
        {fields.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value ?? '—'}</dd>
          </div>
        ))}
      </dl>
      {r.data_json !== null && (
        <details>
          <summary>查看结构化数据</summary>
          <code>{r.data_json}</code>
        </details>
      )}
    </>
  )
}

function RecordRow({
  row,
  expanded,
  disabled,
  toggle,
}: {
  row: RecordSummary
  expanded: Expansion | null
  disabled: boolean
  toggle: (row: RecordSummary, kind: 'record' | 'source') => void
}) {
  const record =
    expanded && 'record' in expanded && expanded.record.id === row.id ? expanded.record : null
  const source = expanded && 'source' in expanded && expanded.id === row.id ? expanded.source : null
  const current = record ?? row
  const { type, started_at, ended_at } = current
  return (
    <article className="record-entry">
      <div className="record-meta">
        <span className="record-type">{typeLabel(type)}</span>
        <span>{evidence[current.evidence]}</span>
        <time dateTime={started_at} title={started_at}>
          {ended_at
            ? dateTime.formatRange(new Date(started_at), new Date(ended_at))
            : `${dateTime.format(new Date(started_at))} · 瞬时`}
        </time>
      </div>
      <div className={record ? 'record-text' : 'record-text excerpt'}>{current.content}</div>
      <div className="row-actions">
        <button
          className="link"
          disabled={disabled}
          aria-expanded={!!record}
          onClick={() => toggle(row, 'record')}
        >
          {record ? '收起详情' : '详情'}
        </button>
        <button
          className="link"
          disabled={disabled}
          aria-expanded={!!source}
          onClick={() => toggle(row, 'source')}
        >
          <Icon name="remote" size={15} />
          {source ? '收起原始数据' : '查看原始数据'}
        </button>
      </div>
      {record && (
        <>
          {record.revision !== row.revision && (
            <aside>记录已有新修订，当前显示最新详情。请刷新列表以更新顺序和筛选结果。</aside>
          )}
          <RecordDetails record={record} />
        </>
      )}
      {source && (
        <>
          <small>来源原始数据 · 服务器保存时间：{source.uploaded_at}</small>
          <Details metadata={source} />
        </>
      )}
    </article>
  )
}

export function RecordCenter({ session, source, clear }: Props) {
  const { run, feedback, busy, pending, snapshot } = session
  const [dates, setDates] = useState(() => recentDates())
  const [result, setResult] = useState<Result | null>(null)
  const [expanded, setExpanded] = useState<Expansion | null>(null)
  const [limit, setLimit] = useState(30)
  const [search, setSearch] = useState('')
  const loaded = useRef(false)
  const disabled = busy || snapshot.offline
  const fetching = pending === 'recordList'
  const scope = source ? source.id : `${dates.from} 至 ${dates.to}`
  function query() {
    const params = source ? { rawDataId: source.id } : dateRange(dates)
    if (!params) return feedback('开始日期不能晚于结束日期，请检查日期范围。')
    setExpanded(null)
    if (result?.range !== scope || !result.rows.length) setResult(null)
    void run(
      'recordList',
      async () => {
        const response = await window.ear.recordList(params)
        if (!response.ok) {
          const keep = ['network', 'timeout', 'rate-limit', 'api', 'paused', 'conflict'].includes(
            response.code,
          )
          setResult((previous) => (previous && keep ? { ...previous, stale: true } : null))
        }
        return response
      },
      (rows) => {
        setResult({ rows, range: scope, stale: false })
        setSearch('')
        setLimit(30)
      },
    )
  }
  useEffect(() => {
    if (!disabled && !loaded.current) {
      loaded.current = true
      query()
    }
  }, [disabled])

  async function cancel() {
    try {
      const response = await window.ear.cancelRecords()
      if (!response.ok) feedback(response.error)
    } catch {
      feedback('未能确认取消查询，请稍后重试。')
    }
  }
  function toggle(row: RecordSummary, kind: 'record' | 'source') {
    setExpanded(null)
    feedback('')
    if (kind === 'record') {
      if (expanded && 'record' in expanded && expanded.record.id === row.id) return
      void run(
        'recordDetail',
        async () => {
          const reply = await window.ear.recordDetail(row.id)
          if (!reply.ok) {
            if (['denied', 'integrity', 'api'].includes(reply.code)) setResult(null)
          } else if (reply.value.raw_data_id !== row.raw_data_id) {
            setResult(null)
            return {
              ok: false as const,
              code: 'integrity' as const,
              error: '来源原始数据已变化，请重新查询。',
            }
          }
          return reply
        },
        (record) => setExpanded({ record }),
      )
    } else {
      if (expanded && 'source' in expanded && expanded.id === row.id) return
      void run(
        'recordSource',
        () => window.ear.remoteDetail(row.raw_data_id),
        (source) => setExpanded({ id: row.id, source }),
      )
    }
  }
  const needle = search.trim().toLocaleLowerCase()
  const rows = snapshot.offline
    ? undefined
    : result?.rows.filter(
        (r) =>
          !needle ||
          [r.content, r.id, r.raw_data_id, r.type, typeLabel(r.type), evidence[r.evidence]].some(
            (text) => text.toLocaleLowerCase().includes(needle),
          ),
      )
  return (
    <div className="panels server-panel">
      <section className="record-center">
        <div className="row library-heading">
          <h2>
            {source ? '关联记录' : '按事件时间查询'}{' '}
            {rows && <span className="count">{rows.length} 条</span>}
          </h2>
          {fetching ? (
            <button className="quiet" onClick={() => void cancel()}>
              取消查询
            </button>
          ) : (
            <button className="quiet" disabled={disabled} onClick={query}>
              <Icon name="refresh" size={15} />
              刷新
            </button>
          )}
        </div>
        {source ? (
          <div className="record-source row">
            <div>
              <b>{source.name ?? '指定原始数据'}</b>
              <code>{source.id}</code>
              <small>查询此来源的全部日期</small>
            </div>
            <button className="link" disabled={busy} onClick={clear}>
              全部来源
            </button>
          </div>
        ) : (
          <>
            <p>按本机日期查询，包含与所选日期重叠的记录。基础记录不等于语音转写。</p>
            <form
              className="record-dates"
              onSubmit={(event) => {
                event.preventDefault()
                query()
              }}
            >
              <label>
                开始日期
                <input
                  required
                  disabled={disabled}
                  type="date"
                  value={dates.from}
                  onChange={(e) => setDates({ ...dates, from: e.target.value })}
                />
              </label>
              <label>
                结束日期
                <input
                  required
                  disabled={disabled}
                  type="date"
                  value={dates.to}
                  onChange={(e) => setDates({ ...dates, to: e.target.value })}
                />
              </label>
              <button disabled={disabled}>查询</button>
            </form>
          </>
        )}
        {snapshot.offline ? (
          <Empty icon="records" title="离线时无法读取服务器记录" hint="联网后请重新验证账号" />
        ) : (
          <>
            {fetching && <small role="status">正在读取记录，将在全部分页到齐后更新…</small>}
            {result && rows && (
              <>
                {result.stale && <aside>未完成刷新，以下为上次完整结果。</aside>}
                {!source && result.range !== scope && (
                  <small>当前结果：{result.range}。点击「查询」应用新日期。</small>
                )}
                {result.rows.length > 0 && (
                  <div className="filters">
                    <div className="search">
                      <Icon name="search" size={16} />
                      <input
                        type="search"
                        aria-label="搜索记录"
                        placeholder="在结果中搜索正文、类型或 ID"
                        value={search}
                        disabled={busy}
                        onChange={(e) => {
                          setSearch(e.target.value)
                          setLimit(30)
                          setExpanded(null)
                        }}
                      />
                    </div>
                  </div>
                )}
                {!rows.length && !fetching && (
                  <Empty
                    icon="records"
                    title={needle ? '没有匹配的记录' : '暂无记录'}
                    hint={
                      needle
                        ? '请修改搜索条件'
                        : source
                          ? '当前来源尚无可见记录'
                          : '可尝试其他日期范围'
                    }
                  />
                )}
                {rows.slice(0, limit).map((row) => (
                  <RecordRow
                    key={row.id}
                    row={row}
                    expanded={expanded}
                    disabled={disabled}
                    toggle={toggle}
                  />
                ))}
                {rows.length > limit && (
                  <button
                    className="quiet wide"
                    disabled={busy}
                    onClick={() => setLimit(limit + 30)}
                  >
                    显示更多（剩余 {rows.length - limit} 条）
                  </button>
                )}
              </>
            )}
          </>
        )}
      </section>
    </div>
  )
}
