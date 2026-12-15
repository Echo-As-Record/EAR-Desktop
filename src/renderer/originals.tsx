import { useCallback, useEffect, useRef, useState } from 'react'
import type { Lines, Original, OriginalFilter, OriginalPage, Part, Progress, Work } from '../shared/cloud.js'
import type { Failure, Result } from '../shared/ear.js'
import { Icon } from './icon.js'
import './cloud.css'

export async function request<T>(operation: Promise<Result<T>>): Promise<Result<T>> {
  try { return await operation } catch { return { ok: false, error: 'connection' } }
}

export function message(error: Failure) {
  if (error === 'forbidden') return '当前账号无权执行此操作。'
  if (error === 'not_found') return '内容不可用或此实例未启用该接口。'
  if (error === 'invalid_response') return '服务端返回的数据不完整或格式不兼容。'
  if (error === 'invalid_input') return '请检查筛选条件或参数。'
  return '请求未完成，请检查网络后重新读取。'
}

const stamp = (value: string) => new Date(value).toLocaleString('zh-CN', { hour12: false })
const clock = (value: string) => new Date(value).toLocaleTimeString('zh-CN', { hour12: false })
const kinds: Record<string, string> = { recording_audio: '录音', recording_context: '录音上下文' }
const states: Record<string, string> = {
  queued: '排队中', processing: '处理中', committing: '正在保存', succeeded: '已完成', failed: '失败', blocked: '待核验',
}
const pending = (task: Work) => ['queued', 'processing', 'committing'].includes(task.state)
const status = (state: Original['state']) => state === 'accepted' ? '已收件' : '已分发'
function title(item: Original) {
  return (Object.hasOwn(kinds, item.kind) ? kinds[item.kind] : item.kind) + ' · ' + stamp(item.captured)
}

function Results({ id, part }: { id: string; part: Part }) {
  const [data, setData] = useState<Lines>()
  const cursors = useRef(new Set<string>())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function load(cursor: string | null) {
    setBusy(true)
    setError('')
    const response = await request(window.ear.lines(id, part, cursor))
    setBusy(false)
    if (!response.ok) return setError(response.error === 'not_found' ? '暂无可读取的记录。' : message(response.error))
    const { next, items } = response.value
    if (!cursor) cursors.current.clear()
    const ids = new Set(cursor ? data?.items.map(line => line.id) : [])
    if ((next && cursors.current.has(next)) || items.some(line => ids.has(line.id))) {
      return setError(message('invalid_response'))
    }
    if (next) cursors.current.add(next)
    setData({ next, items: [...(cursor ? data?.items ?? [] : []), ...items] })
  }
  useEffect(() => { void load(null) }, [id, part])
  return <div className="original-lines">
    {data?.items.map(line => <p key={line.id}><time>{clock(line.start)} – {clock(line.end)}</time>
      {line.speaker && <strong>{line.speaker}　</strong>}{line.text}</p>)}
    {data && !data.items.length && <p>暂无记录</p>}
    {error && <p role="alert">{error}</p>}
    {busy ? <p>正在读取…</p> : (error || data?.next) &&
      <button onClick={() => void load(data?.next ?? null)}>{error ? '重试' : '加载更多'}</button>}
  </div>
}

function Task({ label, task }: { label: string; task: Work }) {
  return <p><strong>{label}</strong>　{Object.hasOwn(states, task.state) ? states[task.state] : '未知状态'}
    {task.attempts > 0 && ' · 已尝试 ' + task.attempts + ' 次'}{task.error && ' · ' + task.error}</p>
}

function Processing({ id, onState }: { id: string; onState: (state: Original['state']) => void }) {
  const [progress, setProgress] = useState<Progress>()
  const [part, setPart] = useState<Part>()
  const [error, setError] = useState('')
  const [refresh, reload] = useState(0)
  useEffect(() => {
    let live = true
    let timer: number | undefined
    async function check() {
      const result = await request(window.ear.progress(id))
      if (!live) return
      if (!result.ok) {
        setProgress(undefined)
        return setError(message(result.error))
      }
      setError('')
      setProgress(result.value)
      const { job, state } = result.value
      onState(state)
      if ((!job && state === 'accepted') || (job && (pending(job) || job.processors.some(pending)))) {
        timer = window.setTimeout(check, 5000)
      }
    }
    void check()
    return () => { live = false; window.clearTimeout(timer) }
  }, [id, refresh, onState])
  const job = progress?.job
  return <section className="cloud-progress">
    <div className="cloud-actions"><strong>处理进度</strong>
      <button onClick={() => reload(n => n + 1)}>更新进度</button></div>
    {error && <p role="alert">{error}</p>}
    {progress && <p>{status(progress.state)}{!job && (progress.state === 'accepted' ? ' · 等待交接'
      : progress.state === 'dispatched' ? ' · 暂无关联任务（上传时未开启「录音预处理」，仅作为原件归档）' : ' · 暂无关联任务')}</p>}
    {job && <>
      <Task label="录音引用" task={job} />
      {job.processors.map(task => <Task key={task.phase} label={task.phase === 'speech' ? '语音转写' : '环境音'} task={task} />)}
      {job.state === 'succeeded' && <>
        <div className="cloud-actions">{(['transcript','ambient'] as const).map(key =>
          <button key={key} aria-pressed={key === part} onClick={() => setPart(key === part ? undefined : key)}>
            {key === 'transcript' ? '查看转写' : '查看环境音'}
          </button>)}</div>
        {part && <Results key={part + refresh + job.processors.map(task => task.phase + task.state).join()} id={id} part={part} />}
      </>}
    </>}
  </section>
}

function OriginalDetails({ item, removed, onState }: {
  item: Original; removed: () => void; onState: (state: Original['state']) => void
}) {
  const [notice, setNotice] = useState('')
  const [audio, setAudio] = useState('')
  const [busy, setBusy] = useState(false)
  const live = useRef(true)
  useEffect(() => {
    live.current = true
    return () => { live.current = false; if (audio) URL.revokeObjectURL(audio) }
  }, [audio])
  async function act(action: 'play' | 'export' | 'delete') {
    setNotice('')
    setBusy(true)
    if (action === 'play') {
      const result = await request(window.ear.audio(item.id))
      if (!live.current) return
      if (result.ok) setAudio(URL.createObjectURL(new Blob([new Uint8Array(result.value)], { type: item.mediaType })))
      else setNotice(message(result.error))
    } else {
      const result = await request(action === 'export' ? window.ear.exportOriginal(item.id) : window.ear.deleteOriginal(item.id))
      if (!live.current) return
      if (!result.ok) setNotice(result.error === 'conflict' ? '原件仍在交接或被任务占用，暂时不能删除。'
        : action === 'export' ? '导出未完成。请检查连接并选择一个新文件名。' : message(result.error))
      else if (result.value && action === 'delete') return removed()
      else if (result.value) setNotice('已导出原件。')
    }
    setBusy(false)
  }
  const recording = item.kind === 'recording_audio' && item.version === 1
  return <div className="cloud-detail">
    <p>收件 ID　{item.id}</p>
    <p>{item.mediaType} · 格式 v{item.version} · {item.size.toLocaleString()} 字节
      {item.ended && ' · 结束于 ' + stamp(item.ended)}</p>
    <div className="cloud-actions">
      {recording && ['audio/mp4','audio/wav'].includes(item.mediaType) && item.size <= 32 << 20 && !audio &&
        <button disabled={busy} onClick={() => void act('play')}>试听</button>}
      <button disabled={busy} onClick={() => void act('export')}>导出原件</button>
      <button disabled={busy} onClick={() => void act('delete')}>删除云端原件</button>
    </div>
    {audio && <audio controls src={audio} onError={() => setNotice('无法播放此格式，请导出后查看。')} />}
    {busy && <p role="status">正在请求云端…</p>}
    {notice && <p role="status">{notice}</p>}
    {recording && <Processing id={item.id} onState={onState} />}
  </div>
}

const empty: OriginalFilter = { kind: '', source: '', since: '', until: '' }
export function Originals({ receipt }: { receipt: string | null }) {
  const [page, setPage] = useState<OriginalPage>({ items: [], next: null })
  const [selected, select] = useState(receipt)
  const [target, setTarget] = useState(receipt)
  const [date, setDate] = useState('')
  const [source, setSource] = useState('')
  const [kind, setKind] = useState('')
  const [query, setQuery] = useState(empty)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const epoch = useRef(0)
  const updateSelected = useCallback((state: Original['state']) => {
    if (state !== 'dispatched') return
    setPage(current => {
      if (!current.items.some(row => row.id === selected && row.state !== state)) return current
      return { ...current, items: current.items.map(row => row.id === selected ? { ...row, state } : row) }
    })
  }, [selected])
  async function load(filter: OriginalFilter, before: string | null, id: string | null) {
    const version = ++epoch.current
    setBusy(true)
    setError('')
    if (!before) {
      setPage({ items: [], next: null })
      select(id)
      setTarget(id)
      setQuery(filter)
    }
    const result = id ? await request(window.ear.original(id)) : await request(window.ear.originals(filter, before))
    if (epoch.current !== version) return
    setBusy(false)
    if (!result.ok) return setError(message(result.error))
    const data = result.value
    if (!('items' in data)) return setPage({ items: [data], next: null })
    if (before) {
      const seen = new Set(page.items.map(item => item.id))
      if (data.items.some(item => seen.has(item.id))) return setError(message('invalid_response'))
    }
    setPage(previous => ({ items: [...(before ? previous.items : []), ...data.items], next: data.next }))
  }
  useEffect(() => { void load(empty, null, receipt); return () => { epoch.current++ } }, [receipt])
  function apply() {
    const day = new Date(date + 'T00:00:00')
    if (date && !Number.isFinite(day.getTime())) return setError('请选择有效日期。')
    const since = date ? day.toISOString() : ''
    day.setDate(day.getDate() + 1)
    void load({ since, until: date ? day.toISOString() : '', source: source.trim(), kind }, null, null)
  }
  return <section className="originals-page">
    <h2 className="page-title">云端原件</h2>
    <form className="cloud-actions" onSubmit={event => { event.preventDefault(); apply() }}>
      <input type="date" aria-label="采集日期" value={date} onChange={e => setDate(e.target.value)} />
      <select aria-label="材料类型" value={kind} onChange={e => setKind(e.target.value)}>
        <option value="">全部类型</option><option value="recording_audio">录音</option>
      </select>
      <input aria-label="设备来源" placeholder="设备来源（精确匹配）" value={source} onChange={e => setSource(e.target.value)} />
      <button disabled={busy}><Icon name="search" />查询</button>
      <button type="button" disabled={busy} onClick={() => { setSource(''); setDate(''); setKind(''); void load(empty, null, null) }}>
        {target ? '查看全部' : '重置'}
      </button>
    </form>
    {page.items.map(item => <article key={item.id} className="cloud-row">
      <button className="original-title" aria-expanded={selected === item.id} onClick={() => select(selected === item.id ? null : item.id)}>
        <Icon name={selected === item.id ? 'chevron-down' : 'chevron-right'} />
        <span><strong>{title(item)}</strong><small>{item.source}</small></span>
        <span>{status(item.state)}</span>
      </button>
      {selected === item.id && <OriginalDetails item={item} removed={() => void load(query, null, null)}
        onState={updateSelected} />}
    </article>)}
    {busy && <p role="status">正在读取原件…</p>}
    {error && <p role="alert">{error}</p>}
    {!busy && !error && !page.items.length && <p>没有符合条件的云端原件。</p>}
    {page.next && <button disabled={busy} onClick={() => void load(query, page.next, null)}>加载更多原件</button>}
  </section>
}
