import { useEffect, useRef, useState } from 'react'
import type { EarLinkBridge, EarLinkInvite, EarLinkRecording, EarLinkStatus } from '../shared/earlink.js'
import { Icon } from './icon.js'
import { displayDuration } from './recording.js'

declare global {
  interface Window { earLink: EarLinkBridge }
}

const stateLabel: Record<EarLinkStatus['state'], string> = {
  starting: '正在启动…', ready: '可接收录音', missing: '此安装未包含 EarLink。', failed: '连接服务无法启动。',
}

export function EarLinkRelayApproval() {
  const dialog = useRef<HTMLDialogElement>(null)
  const [endpointId, setEndpointId] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    let latest = 0
    function refresh() {
      const id = ++latest
      const receive = (value: string | null) => {
        if (!active || id !== latest) return
        setEndpointId(value)
        if (!value) {
          setCopied(false)
          setError('')
        }
      }
      void window.earLink.relayApproval().then(receive, () => receive(null))
    }
    const unsubscribe = window.earLink.onChanged(refresh)
    refresh()
    return () => { active = false; unsubscribe() }
  }, [])

  useEffect(() => {
    const element = dialog.current
    if (endpointId && !element?.open) element?.showModal()
    if (!endpointId && element?.open) element.close()
  }, [endpointId])

  async function act(action: () => Promise<void>, failure: string) {
    setError('')
    try { await action() } catch { setError(failure) }
  }

  function dismiss() {
    void act(() => window.earLink.dismissRelayApproval(), '无法关闭提示，请重试。')
  }

  return <dialog ref={dialog} className="earlink-approval" aria-labelledby="earlink-approval-title"
    aria-describedby="earlink-approval-description" onCancel={event => { event.preventDefault(); dismiss() }}>
    <h2 id="earlink-approval-title">中继尚未连接</h2>
    <p id="earlink-approval-description">如果这台设备尚未审批，请在中继审批页批准以下设备 ID。</p>
    <code className="earlink-device-id">{endpointId}</code>
    <div className="earlink-actions">
      <button type="button" onClick={() => void act(async () => {
        await window.earLink.copyRelayApprovalId()
        setCopied(true)
      }, '无法复制设备 ID。')}>{copied ? '已复制' : '复制设备 ID'}</button>
      <button type="button" className="primary" onClick={() => void act(
        () => window.earLink.openRelayAdmin(), '无法打开中继审批页。',
      )}>打开审批页</button>
      <button type="button" autoFocus onClick={dismiss}>关闭</button>
    </div>
    {error && <p className="error recording-message" role="alert">{error}</p>}
  </dialog>
}

export function EarLinkDevices({ visible }: { visible: boolean }) {
  const [status, setStatus] = useState<EarLinkStatus | null>(null)
  const [invite, setInvite] = useState<EarLinkInvite | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!visible) return
    let active = true
    let pending = false
    function refresh() {
      if (pending) return
      pending = true
      void window.earLink.status().then(value => {
        if (active) setStatus(value)
      }, () => {
        if (active) setStatus({ state: 'failed', endpointId: null, peers: [], pairings: [] })
      }).finally(() => { pending = false })
    }
    const unsubscribe = window.earLink.onChanged(refresh)
    const timer = window.setInterval(refresh, 4_000)
    refresh()
    return () => {
      active = false
      unsubscribe()
      window.clearInterval(timer)
    }
  }, [visible])

  useEffect(() => {
    if (!invite) return
    const timer = window.setTimeout(() => setInvite(null), invite.expiresInMs)
    return () => window.clearTimeout(timer)
  }, [invite])

  async function run(operation: () => Promise<void>, failure: string) {
    setError('')
    setBusy(true)
    try { await operation() } catch { setError(failure) } finally { setBusy(false) }
  }

  const state = status?.state ?? 'starting'
  return <section className="settings-group" aria-labelledby="earlink-settings">
    <h3 id="earlink-settings" tabIndex={-1}>EarRecorder</h3>
    <dl className="settings-list">
      <div><dt>传输</dt><dd>
        <span role="status">{stateLabel[state]}</span>
        {state === 'ready' && <button type="button" disabled={busy} onClick={() => void run(async () => {
          setCopied(false)
          setInvite(await window.earLink.invite())
        }, '无法生成配对码。')}>配对设备</button>}
        {state === 'failed' && <button type="button" disabled={busy} onClick={() => void run(async () => {
          setStatus(await window.earLink.retry())
        }, '无法启动连接服务。')}>重试</button>}
      </dd></div>
      {status?.peers.map(peer => <div key={peer.endpointId}>
        <dt>{peer.name}</dt>
        <dd>
          {peer.connected ? peer.path === 'direct' ? '直连' : peer.path === 'relay' ? '中继' : '已连接' : '离线'}
          <button type="button" disabled={busy} onClick={() => void run(
            () => window.earLink.remove(peer.endpointId), '无法解除配对。',
          )}>解除配对</button>
        </dd>
      </div>)}
    </dl>
    {invite && state === 'ready' && <div className="earlink-pairing">
      <img width="200" height="200" alt="EarRecorder 配对二维码" src={`data:image/png;base64,${invite.qrPng}`} />
      <div>
        <p>在 EarRecorder 中扫码</p>
        <div className="earlink-actions">
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            await window.earLink.copyInvite()
            setCopied(true)
          }, '无法复制配对码。')}>{copied ? '已复制' : '复制配对码'}</button>
          <button type="button" onClick={() => setInvite(null)}>收起</button>
        </div>
      </div>
    </div>}
    {status?.pairings.map(pairing => <div className="earlink-pairing" key={pairing.requestId}>
      <div>
        <p><strong>{pairing.name}</strong> 请求配对</p>
        <p>确认设备 ID 与手机一致。</p>
        <code className="earlink-device-id">{pairing.endpointId}</code>
        <div className="earlink-actions">
          <button type="button" disabled={busy} onClick={() => void run(
            () => window.earLink.respond(pairing.requestId, false), '无法拒绝配对，请重试。',
          )}>拒绝</button>
          <button type="button" className="primary" disabled={busy} onClick={() => void run(async () => {
            await window.earLink.respond(pairing.requestId, true)
            setInvite(null)
          }, '无法确认配对，请重新扫码。')}>确认配对</button>
        </div>
      </div>
    </div>)}
    {error && <p className="error recording-message" role="alert">{error}</p>}
  </section>
}

const recordingTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium' })

export function EarLinkRecordings({ onManage }: { onManage: () => void }) {
  const [items, setItems] = useState<EarLinkRecording[] | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    function refresh() {
      void window.earLink.recordings().then(value => {
        if (active) setItems(value)
      }, () => {
        if (active) setError('无法读取已接收的录音。')
      })
    }
    const unsubscribe = window.earLink.onChanged(refresh)
    refresh()
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  async function open(item: EarLinkRecording) {
    setError('')
    try { await window.earLink.openRecording(item.endpointId, item.id) }
    catch { setError('无法打开这条录音。') }
  }

  return <section id="earlink-recordings" className="recording-panel" aria-labelledby="earlink-recordings-heading">
    <div className="recording-inner">
      <div className="recording-device">
        <span className="recorder-icon"><Icon name="device-mobile" /></span>
        <h2 id="earlink-recordings-heading" tabIndex={-1}>EarRecorder</h2>
        <button type="button" className="earlink-manage" onClick={onManage}>管理配对</button>
      </div>
      <h3 className="recent-recordings">已接收录音</h3>
      {error && <p className="error recording-message" role="alert">{error}</p>}
      {!items && !error && <p className="muted recording-message" role="status">正在读取…</p>}
      {items?.length === 0 && <p className="muted recording-message">暂无录音。</p>}
      {items && items.length > 0 && <ul className="recording-list">
        {items.map(item => {
          const start = new Date(item.startedAtMs)
          const label = recordingTime.format(start)
          const seconds = Math.floor((item.endedAtMs - item.startedAtMs) / 1000)
          return <li key={`${item.endpointId}:${item.id}`}>
            <div>
              <time className="earlink-recording-time" dateTime={start.toISOString()}>{label}</time>
              {seconds > 0 && <span className="muted recording-length">{displayDuration(seconds)}</span>}
            </div>
            <button type="button" aria-label={`打开 ${label} 的录音`} onClick={() => void open(item)}>打开</button>
          </li>
        })}
      </ul>}
    </div>
  </section>
}
