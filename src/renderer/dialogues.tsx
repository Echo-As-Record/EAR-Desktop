import { UploadControls } from './auto-upload.js'
import { useEffect, useRef, useState } from 'react'
import type { Dialogue, DialogueBridge, DialogueSource, RecentSession } from '../shared/dialogues.js'
import { CaptureBack } from './capture-overview.js'
import { Icon } from './icon.js'
import './dialogues.css'

declare global {
  interface Window { earDialogues: DialogueBridge }
}

const sources: { id: DialogueSource; name: string; hint: string }[] = [
  { id: 'codex', name: 'Codex', hint: '按年、月、日选择 rollout 会话文件' },
  { id: 'claude', name: 'Claude Code', hint: '从项目目录选择 JSONL 会话' },
  { id: 'json', name: '其他助手', hint: '选择带时间、角色和正文的 JSON' },
]

export function Dialogues({ onOverview }: { onOverview: () => void }) {
  const [link, setLink] = useState<Awaited<ReturnType<DialogueBridge['link']>>>(null)
  const [data, setData] = useState<Dialogue | null>(null)
  const [sessions, setSessions] = useState<RecentSession[]>([])
  const [source, setSource] = useState<'codex' | 'claude'>('codex')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(new Set<string>())
  const [busy, setBusy] = useState(false)
  const receivingProgress = useRef(false)
  const [syncing, setSyncing] = useState(false)
  const [notice, setNotice] = useState('')
  const [filter, setFilter] = useState('')
  const [accepted, setAccepted] = useState(new Set<string>())
  useEffect(() => {
    void window.earDialogues.link().then(setLink).catch(() => {})
    const unsubscribe = window.earDialogues.onProgress(({ current, total, accepted, skipped }) => {
      if (!receivingProgress.current) return
      setNotice('正在同步会话 ' + current + ' / ' + total + '，已确认 ' + accepted + ' 条消息，跳过 ' + skipped + ' 个会话。')
    })
    return () => {
      unsubscribe()
      void window.earDialogues.discard().catch(() => {})
    }
  }, [])
  useEffect(() => () => {
    if (data) void window.earDialogues.discard(data.ticket).catch(() => {})
  }, [data])

  async function pair() {
    setBusy(true)
    setNotice('正在与 EAR 配对…')
    try {
      await window.earRecording.cloudPair()
      setNotice('这台电脑已配对。')
    } catch {
      setNotice('未完成配对，请检查网络和服务器的新设备配对权限。')
    } finally {
      await window.earDialogues.link().then(setLink).catch(() => {})
      setBusy(false)
    }
  }

  async function sendAll() {
    setBusy(true)
    receivingProgress.current = true
    setSyncing(true)
    setNotice(link ? '正在发送，内容完全相同的附件会复用回执。' : '正在同步，重复发送会自动去重。')
    try {
      const result = await window.earDialogues.sendAll()
      setNotice(result ? (link ? 'EarLink 已归档 ' + result.accepted + ' 条消息，其中重复 ' + (result.duplicates ?? 0) + ' 条，跳过 '
        : 'EAR 已确认 ' + result.accepted + ' 条消息，跳过 ') + result.skipped +
        ' 个空白或无法读取的会话。' + (result.error ?? '') : '')
    } catch { setNotice('请先登录 EAR 并检查接收端配置。') }
    finally { void window.earDialogues.link().then(setLink).catch(() => {}); receivingProgress.current = false; setBusy(false); setSyncing(false) }
  }

  async function recent(source: 'codex' | 'claude') {
    setSource(source)
    setSessions([])
    setBusy(true)
    setQuery('')
    try {
      const list = await window.earDialogues.recent(source)
      setSessions(list)
      setNotice(list.length ? '' : '没有找到本机会话，请手动选择会话文件。')
    } catch { setNotice('无法读取会话目录，请手动选择文件。') }
    finally { setBusy(false) }
  }

  async function choose(source: DialogueSource, id?: string) {
    setBusy(true)
    setNotice('')
    try {
      const result = await (id ? window.earDialogues.openRecent(id) : window.earDialogues.choose(source))
      if (result) {
        setSessions([])
        setData(result)
        setSelected(new Set())
        setAccepted(new Set())
        setFilter('')
      }
    } catch {
      setNotice('未读到有效对话。请检查来源、文件格式及消息时间。通用 JSON 限 64 MiB、5,000 条消息，每条最多 64,000 字。')
    } finally { setBusy(false) }
  }

  async function submit(send: boolean) {
    if (!data || busy) return
    setBusy(true)
    setNotice(send ? '等待确认并发送消息…' : '')
    try {
      const ids = data.messages.filter(m => selected.has(m.id) && (!send || !accepted.has(m.id))).map(m => m.id)
      if (send) {
        const result = await window.earDialogues.send(data.ticket, ids)
        if (!result) { setNotice('已取消发送。'); return }
        setAccepted(new Set([...accepted, ...ids.slice(0, result.accepted)]))
        setNotice((link ? 'EarLink 已归档 ' + result.accepted + ' 条，其中重复 ' + (result.duplicates ?? 0) + ' 条。'
          : 'EAR 已确认 ' + result.accepted + ' 条。') + (result.error ?? ''))
      } else if (await window.earDialogues.save(data.ticket, ids)) {
        setNotice('已保存 ' + ids.length + ' 条 EAR 证据到本机。')
      }
    } catch { setNotice(send ? '发送失败，请核对登录账号和渠道配置。' : '保存失败，请选择一个新的文件名。') }
    finally { void window.earDialogues.link().then(setLink).catch(() => {}); setBusy(false) }
  }

  const visible = data?.messages.filter(m => m.text.toLowerCase().includes(filter.trim().toLowerCase())) ?? []
  const pending = [...selected].filter(id => !accepted.has(id)).length
  return <section className="desktop-pane dialogue-pane" aria-labelledby="dialogue-heading">
    <header className="pane-heading capture-detail-heading">
      <div><CaptureBack onOverview={onOverview} /><h2 className="page-title" id="dialogue-heading" tabIndex={-1}>AI 对话</h2></div>
      {syncing && <button onClick={() => {
        void window.earDialogues.discard()
        setSessions([])
      }}>停止同步</button>}
      {data && <button disabled={busy} onClick={() => { setData(null); setNotice('') }}>关闭对话</button>}
    </header>
    {link && <div className="surface-panel dialogue-link">
      <strong>EarLink · {link.paired ? '已配对' : '未配对'}</strong> <span>{link.origin}</span>
      {!link.paired && (link.available
        ? <button disabled={busy} onClick={pair}>配对这台电脑</button>
        : <small>请使用普通账号登录并检查 EarLink 是否可用。</small>)}
      {!link.paired && link.relayPending && <small role="alert">中继可达，上传设备尚未上线。请在中继审批页核对下方 ID，批准后重新配对。</small>}
      {!link.paired && link.endpoint && <small>上传设备 ID <code>{link.endpoint}</code></small>}
      <UploadControls sources={['codex', 'claude']} paired={link.paired} />
      <small>消息以压缩 JSONL 附件归档。相同附件只保存一次，开启对话分析后，EAR 会在对话结束后生成笔记。</small>
    </div>}
    {!data ? <>
      <p className="muted">选择一份本机会话，预览后勾选要保存或发送的消息。</p>
      <div className="surface-panel dialogue-sources">
        <button disabled={busy} onClick={() => recent('codex')}>
          <span className="native-icon"><Icon name="history" /></span>
          <span><strong>最近的 Codex 对话</strong><small>自动查找本机对话，按更新时间排序</small></span>
          <Icon name="chevron-down" />
        </button>
        <button disabled={busy} onClick={() => recent('claude')}>
          <span className="native-icon"><Icon name="history" /></span>
          <span><strong>最近的 Claude Code 对话</strong><small>自动查找本机项目中的会话</small></span>
          <Icon name="chevron-down" />
        </button>
        {sessions.length > 0 && <div className="dialogue-recent">
          {!query && <button disabled={busy || link?.paired === false} onClick={sendAll}>
            同步全部 {source === 'codex' ? 'Codex' : 'Claude Code'} 会话到 EAR（{sessions.length}）
          </button>}
          <input type="search" placeholder="搜索对话标题" aria-label="搜索对话标题" value={query} onChange={e => setQuery(e.target.value)} />
          {sessions.filter(s => s.title.toLowerCase().includes(query.toLowerCase())).map(s =>
            <button key={s.id} disabled={busy} onClick={() => choose(source, s.id)}>
              <Icon name="comment" /><span>{s.title}</span><time>{new Date(s.updated).toLocaleString()}</time>
            </button>)}
        </div>}
        {sources.map(source => <button type="button" key={source.id} disabled={busy} onClick={() => choose(source.id)}>
          <span className="native-icon"><Icon name="comment-discussion" /></span>
          <span><strong>{source.name}</strong><small>{source.hint}</small></span><Icon name="chevron-right" />
        </button>)}
      </div>
      <details><summary>其他助手的 JSON 格式</summary>
        <pre>{JSON.stringify([{ role: 'user', content: '整理今天的待办', timestamp: '2026-01-01T10:00:00+08:00' }], null, 2)}</pre>
        <p>支持 user 和 assistant。每条消息都需要带时区的时间。</p>
      </details>
    </> : <>
      <p className="muted">你的消息作为工作证据，助手回复作为上下文。保存到本机将生成明文 NDJSON 文件。</p>
      <div className="dialogue-toolbar">
        <input type="search" aria-label="搜索对话" placeholder="搜索对话" value={filter} onChange={e => setFilter(e.target.value)} />
        <button disabled={busy || !visible.length} onClick={() => setSelected(new Set([...selected, ...visible.map(m => m.id)]))}>选中可见项</button>
        <button disabled={busy || !selected.size} onClick={() => setSelected(new Set())}>清空选择</button>
        <span>已选 {selected.size} / {data.messages.length}</span>
        <button disabled={busy || !selected.size} onClick={() => submit(false)}>保存到本机</button>
        <button disabled={busy || link?.paired === false || !data.destination || !pending} className="primary" onClick={() => submit(true)}>发送到 EAR（{pending}）</button>
        <small>{data.destination ? '接收端 ' + data.destination : '登录 EAR 并启用对话上传后可发送。'}</small>
      </div>
    </>}
    {notice && <p role="status">{notice}</p>}
    {data && !visible.length && <p className="muted">没有匹配的消息。</p>}
    {visible.map(item => <label className="surface-panel dialogue-message" key={item.id}>
      <input type="checkbox" checked={selected.has(item.id)} disabled={busy}
        onChange={event => {
          const next = new Set(selected)
          if (event.target.checked) next.add(item.id)
          else next.delete(item.id)
          setSelected(next)
        }} />
      <span><strong>{item.role === 'user' ? '你' : '助手'}</strong>
        <time dateTime={item.at}>{new Date(item.at).toLocaleString()}</time>
        {accepted.has(item.id) && <small>EAR 已确认</small>}
        <span className="dialogue-text">{item.text}</span></span>
    </label>)}
  </section>
}
