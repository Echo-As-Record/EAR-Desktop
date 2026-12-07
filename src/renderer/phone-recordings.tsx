import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { EarLinkRecording, EarLinkStatus } from '../shared/earlink.js'
import { CaptureBack } from './capture-overview.js'
import { examplePhoneId, PeerBadge } from './connections.js'
import { Icon } from './icon.js'
import { offlinePreview } from './offline-preview.js'
import { displayDuration } from './recording.js'

const shortTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const shortDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' })
const detailedTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function previewRecordings(): EarLinkRecording[] {
  const today = new Date()
  return [[16, 0, 292], [14, 32, 738], [10, 14, 206]].map(([hour, minute, duration], index) => {
    const startedAtMs = new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour, minute).valueOf()
    return {
      id: String(index), endpointId: examplePhoneId, peerName: '小米 14 Pro',
      startedAtMs, endedAtMs: startedAtMs + duration * 1_000, receivedAtMs: startedAtMs + (duration + 8) * 1_000,
    }
  })
}

export function recordingKey(recording: EarLinkRecording): string {
  return recording.endpointId + ':' + recording.id
}

export function usePhoneRecordings() {
  const [items, setItems] = useState<EarLinkRecording[] | null>(() => offlinePreview ? previewRecordings() : null)
  const [arrival, setArrival] = useState<EarLinkRecording | null>(null)
  const [error, setError] = useState('')
  const seen = useRef(new Set<string>())

  useEffect(() => {
    if (offlinePreview) return
    const openedAt = Date.now()
    let active = true
    let pending = false
    let refreshQueued = false
    function refresh() {
      if (pending) {
        refreshQueued = true
        return
      }
      pending = true
      void window.earLink.recordings().then(values => {
        if (!active) return
        const previous = seen.current
        const latest = values.filter(value => (value.receivedAtMs ?? 0) >= openedAt && !previous.has(recordingKey(value)))
          .sort((a, b) => (b.receivedAtMs ?? 0) - (a.receivedAtMs ?? 0))[0]
        if (latest) setArrival(latest)
        for (const value of values) previous.add(recordingKey(value))
        setItems(values)
        setError('')
      }, () => {
        if (active) setError('无法读取已接收的录音。')
      }).finally(() => {
        pending = false
        if (active && refreshQueued) {
          refreshQueued = false
          refresh()
        }
      })
    }
    const unsubscribe = window.earLink.onChanged(refresh)
    refresh()
    return () => { active = false; unsubscribe() }
  }, [])

  useEffect(() => {
    if (!arrival) return
    const timer = window.setTimeout(() => setArrival(null), 8_000)
    return () => window.clearTimeout(timer)
  }, [arrival])
  return { items, error, arrival, dismissArrival: () => setArrival(null) }
}

export function phoneName(recording: EarLinkRecording, status: EarLinkStatus): string {
  return recording.peerName ?? status.peers.find(peer => peer.endpointId === recording.endpointId)?.name
    ?? '设备 ' + recording.endpointId.slice(-5)
}

function duration(recording: EarLinkRecording): string {
  return displayDuration(Math.floor((recording.endedAtMs - recording.startedAtMs) / 1_000))
}

export function PhoneRecordings({ status, items, loadError, selectedKey, onSelect, filter, onFilter, onManage, onOverview, receiveControl }: {
  status: EarLinkStatus
  items: EarLinkRecording[] | null
  loadError: string
  selectedKey: string | null
  onSelect: (key: string) => void
  filter: string
  onFilter: (endpointId: string) => void
  onManage: () => void
  onOverview: () => void
  receiveControl: ReactNode
}) {
  const [openError, setOpenError] = useState('')
  const [exportedKey, setExportedKey] = useState<string | null>(null)
  const sources = new Map(status.peers.map(peer => [peer.endpointId, peer.name]))
  for (const item of items ?? []) {
    if (!sources.has(item.endpointId)) sources.set(item.endpointId, phoneName(item, status))
  }
  const activeFilter = sources.has(filter) ? filter : ''
  const filtered = activeFilter ? items?.filter(item => item.endpointId === activeFilter) : items
  const selected = filtered?.find(item => recordingKey(item) === selectedKey) ?? filtered?.[0]
  const groups = new Map<string, EarLinkRecording[]>()
  for (const item of filtered ?? []) {
    const date = shortDate.format(item.startedAtMs)
    const group = groups.get(date)
    if (group) group.push(item)
    else groups.set(date, [item])
  }
  const shownPeer = activeFilter ? status.peers.find(peer => peer.endpointId === activeFilter) : status.peers.length === 1 ? status.peers[0] : undefined
  const connectedCount = status.peers.filter(peer => peer.connected).length
  const receiverLabel = status.state === 'starting' ? '正在连接…' : status.state === 'ready' ? '未配对' : '连接服务不可用'

  async function accessRecording(item: EarLinkRecording, action: 'openRecording' | 'revealRecording') {
    setOpenError('')
    try { await window.earLink[action](item.endpointId, item.id) }
    catch { setOpenError(action === 'revealRecording' ? '无法打开录音所在文件夹。' : '无法打开这条录音。') }
  }

  async function exportOriginal(item: EarLinkRecording) {
    setOpenError('')
    setExportedKey(null)
    try {
      if (await window.earLink.exportRecording(item.endpointId, item.id)) setExportedKey(recordingKey(item))
    } catch { setOpenError('无法导出这条录音的原件。') }
  }

  return <section className="desktop-pane" aria-labelledby="earlink-recordings-heading">
    <header className="capture-detail-heading">
      <CaptureBack onOverview={onOverview} />
      <h2 className="page-title" id="earlink-recordings-heading" tabIndex={-1}>手机录音</h2>
    </header>
    {receiveControl}
    <div className="surface-panel phone-connection">
      <span className="native-icon"><Icon name="device-mobile" /></span>
      {sources.size > 1 ? <select aria-label="录音来源设备" value={activeFilter} onChange={event => onFilter(event.target.value)}>
        <option value="">所有设备</option>
        {Array.from(sources, ([endpointId, name]) => <option value={endpointId} key={endpointId}>{name}</option>)}
      </select> : <strong>{shownPeer?.name ?? (sources.values().next().value || receiverLabel)}</strong>}
      {shownPeer ? <PeerBadge peer={shownPeer} /> : status.peers.length > 1 && !activeFilter
        ? <span className="status-pill">{connectedCount} 台已连接</span>
        : activeFilter && <span className="status-pill">未连接</span>}
      <button type="button" className="connection-shortcut" onClick={onManage}><Icon name="link" />管理连接</button>
    </div>
    {loadError && <p className="error recording-message" role="alert">{loadError}</p>}
    {items === null && !loadError && <p className="muted pane-empty" role="status">正在读取录音…</p>}
    {filtered?.length === 0 && <p className="surface-panel pane-empty muted">暂无已接收录音。</p>}
    {selected && <div className="phone-recordings-grid">
      <div className="phone-takes" aria-label="已接收录音">
        {Array.from(groups, ([date, entries]) => <section key={date}>
          <h3>{date}</h3>
          <div className="surface-panel phone-day-rows">
            {entries.map(item => {
              const key = recordingKey(item)
              return <button type="button" className="phone-take" key={key}
                aria-pressed={recordingKey(selected) === key} onClick={() => {
                  onSelect(key)
                  setOpenError('')
                  if (window.matchMedia('(max-width: 680px)').matches) {
                    requestAnimationFrame(() => document.getElementById('phone-receipt-title')?.scrollIntoView({ block: 'nearest' }))
                  }
                }}>
                <span className="native-icon"><Icon name="mic" /></span>
                <span className="take-label">
                  <strong><time dateTime={new Date(item.startedAtMs).toISOString()}>{shortTime.format(item.startedAtMs)}</time></strong>
                  <small>{phoneName(item, status)} · {duration(item)}</small>
                </span>
                <span className="status-pill" data-tone="green"><Icon name="check" />已接收</span>
              </button>
            })}
          </div>
        </section>)}
      </div>
      <section className="surface-panel phone-receipt" aria-labelledby="phone-receipt-title">
        <h3 id="phone-receipt-title">{detailedTime.format(selected.startedAtMs)}</h3>
        <span className="status-pill" data-tone="green"><Icon name="check" />已接收</span>
        <dl>
          <div><dt>录制时长</dt><dd>{duration(selected)}</dd></div>
          <div><dt>来源</dt><dd>{phoneName(selected, status)}</dd></div>
          {selected.receivedAtMs !== undefined && <div>
            <dt>接收时间</dt><dd><time dateTime={new Date(selected.receivedAtMs).toISOString()}>{detailedTime.format(selected.receivedAtMs)}</time></dd>
          </div>}
        </dl>
        <div className="phone-recording-actions">
          <button type="button" disabled={offlinePreview} onClick={() => void accessRecording(selected, 'openRecording')}>
            <Icon name="play" />打开录音
          </button>
          <button type="button" disabled={offlinePreview} onClick={() => void accessRecording(selected, 'revealRecording')}>
            <Icon name="folder-opened" />显示原件
          </button>
          <button type="button" disabled={offlinePreview} onClick={() => void exportOriginal(selected)}>
            <Icon name="export" />导出原件
          </button>
        </div>
        {exportedKey === recordingKey(selected) && <p className="recording-message" role="status">已导出录音原件。</p>}
        {openError && <p className="error recording-message" role="alert">{openError}</p>}
      </section>
    </div>}
  </section>
}
