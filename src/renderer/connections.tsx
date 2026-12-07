import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { EarLinkInvite, EarLinkPeer, EarLinkStatus } from '../shared/earlink.js'
import { Icon } from './icon.js'
import { offlinePreview } from './offline-preview.js'

const defaultRelay = 'https://relay.mythlink.cn:30000'
const defaultPort = 30001
const fallbackPort = 7842
const initialStatus: EarLinkStatus = { state: 'starting', endpointId: null, peers: [], pairings: [] }
export const examplePhoneId = '8a86e'.padStart(64, '9')
const previewStatus: EarLinkStatus = {
  state: 'ready', endpointId: '0c2a1'.padStart(64, '4'),
  receivingEnabled: true,
  peers: [{ endpointId: examplePhoneId, name: '小米 14 Pro', connected: true, path: 'direct' }],
  pairings: [],
  relay: { url: defaultRelay, quicPort: defaultPort, state: 'online' },
}
const stateLabel = {
  starting: '正在启动…', ready: '可接收录音', missing: '此安装未包含 EarLink。', failed: '连接服务无法启动。',
} as const

export function useEarLinkStatus(watch: boolean) {
  const [status, setStatus] = useState(offlinePreview ? previewStatus : initialStatus)
  useEffect(() => {
    if (offlinePreview || !watch) return
    let active = true
    let pending = false
    let refreshQueued = false
    function refresh() {
      if (pending) {
        refreshQueued = true
        return
      }
      pending = true
      void window.earLink.status().then(value => {
        if (active) setStatus(value)
      }, () => {
        if (active) setStatus(previous => ({ ...previous, state: 'failed', endpointId: null, peers: [], pairings: [] }))
      }).finally(() => {
        pending = false
        if (active && refreshQueued) {
          refreshQueued = false
          refresh()
        }
      })
    }
    const unsubscribe = window.earLink.onChanged(refresh)
    const timer = window.setInterval(refresh, 4_000)
    refresh()
    return () => { active = false; unsubscribe(); window.clearInterval(timer) }
  }, [watch])
  return [status, setStatus] as const
}

export function PeerBadge({ peer }: { peer: EarLinkPeer }) {
  if (!peer.connected) return <span className="status-pill">离线</span>
  return <span className="status-pill" data-tone={peer.path === 'relay' ? 'violet' : 'green'}>
    <span className="status-dot" />
    {peer.path === 'relay' ? '中继' : peer.path === 'direct' ? '直连' : '已连接'}
  </span>
}

function DeviceIdActions({ name, expanded, onToggle, onCopy, copied }: {
  name: string; expanded: boolean; onToggle: () => void; onCopy: () => void; copied: boolean
}) {
  return <div className="connection-actions">
    <button type="button" aria-label={(expanded ? '收起 ' : '查看 ') + name + ' 设备 ID'}
      aria-expanded={expanded} onClick={onToggle}>{expanded ? '收起' : '查看 ID'}</button>
    {!offlinePreview && <button type="button" aria-label={(copied ? '已复制 ' : '复制 ') + name + ' 设备 ID'} onClick={onCopy}>
      <Icon name={copied ? 'check' : 'copy'} />
    </button>}
  </div>
}

function shortId(id: string): string {
  return id.slice(0, 8) + '…' + id.slice(-5)
}

const relayLabels = {
  disabled: '仅局域网', unchecked: '待检查', checking: '正在检查…', online: '检查通过',
  approval_pending: '可能需要审批', unavailable: '不可达',
} as const
const checkedTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

export function EarLinkConnections({ status, onStatus }: {
  status: EarLinkStatus
  onStatus: (status: EarLinkStatus) => void
}) {
  const [invite, setInvite] = useState<EarLinkInvite | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const [busy, setBusy] = useState<'check' | 'action' | 'save' | null>(null)
  const [error, setError] = useState('')
  const [expanded, setExpanded] = useState<string | null>(null)
  const [removedPeer, setRemovedPeer] = useState<EarLinkPeer | null>(null)
  const [editing, setEditing] = useState(false)
  const [relayUrl, setRelayUrl] = useState('')
  const [relayPort, setRelayPort] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const pending = status.pairings[0]
  const endpointId = status.endpointId
  const relay = status.relay
  const showDialog = Boolean(invite || pending || editing || removedPeer)

  useEffect(() => {
    if (!invite) return
    const timeout = window.setTimeout(() => setInvite(null), invite.expiresInMs)
    return () => window.clearTimeout(timeout)
  }, [invite])

  useEffect(() => {
    const element = dialog.current
    if (showDialog && !element?.open) element?.showModal()
    if (!showDialog && element?.open) element.close()
  }, [showDialog])

  async function run(operation: () => Promise<void>, failure: string, mode: NonNullable<typeof busy> = 'action') {
    setError('')
    setBusy(mode)
    try { await operation() } catch { setError(failure) } finally { setBusy(null) }
  }

  function closeDialog() {
    setInvite(null)
    setEditing(false)
    setRemovedPeer(null)
    setError('')
  }

  function toggleId(id: string) {
    setExpanded(value => value === id ? null : id)
  }

  function copyId(id: string) {
    void run(async () => {
      await window.earLink.copyDeviceId(id)
      setCopied(id)
    }, '无法复制设备 ID。')
  }

  function startEditing() {
    setError('')
    setRelayUrl(relay?.preferredUrl ?? relay?.url ?? defaultRelay)
    setRelayPort(String(relay?.preferredQuicPort ?? relay?.quicPort ?? defaultPort))
    setEditing(true)
  }

  function toggleRelay() {
    const url = relay?.preferredUrl ?? relay?.url ?? defaultRelay
    const port = relay?.preferredQuicPort ?? relay?.quicPort ?? defaultPort
    void run(async () => {
      onStatus(await window.earLink.saveRelay(url, port, !relay?.url))
    }, '无法切换中继。', 'save')
  }

  function saveRelay(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const url = relayUrl.trim()
    const port = Number(relayPort)
    if (!/^https:\/\//i.test(url) || !Number.isInteger(port) || port < 1 || port > 65535) {
      setError('请输入 HTTPS 中继地址及 1–65535 之间的 UDP 端口。')
      return
    }
    void run(async () => {
      onStatus(await window.earLink.saveRelay(url, port, Boolean(relay?.url)))
      closeDialog()
    }, '无法保存。请检查 HTTPS 地址和 UDP 端口。', 'save')
  }

  const relayTone = relay?.state === 'online' ? 'green' : relay?.state === 'approval_pending' || relay?.state === 'unavailable' ? 'amber' : undefined
  return <section className="desktop-pane connections-pane" aria-labelledby="earlink-settings">
    <header className="pane-heading">
      <h2 className="page-title" id="earlink-settings" tabIndex={-1}>连接</h2>
      {!offlinePreview && status.state === 'ready' && <button type="button" className="primary glass-action"
        disabled={busy !== null} onClick={() => void run(async () => {
          setCopied(null)
          setInvite(await window.earLink.invite())
        }, '无法生成配对码。')}><Icon name="add" />添加设备</button>}
    </header>
    {status.state !== 'ready' && <div className="surface-panel connection-row">
      <span role="status">{stateLabel[status.state]}</span>
      {status.state === 'failed' && <button type="button" disabled={busy !== null} onClick={() =>
        void run(async () => onStatus(await window.earLink.retry()), '无法启动连接服务。')}>重试</button>}
    </div>}
    <section className="connection-group" aria-labelledby="paired-devices">
      <h3 id="paired-devices">已配对设备</h3>
      <div className="surface-panel connection-rows">
        {!status.peers.length && <p className="connection-empty muted">暂无已配对设备。</p>}
        {status.peers.map(peer => <div className="connection-entry" key={peer.endpointId}>
          <div className="connection-row">
            <span className="native-icon"><Icon name="device-mobile" /></span>
            <div className="connection-identity"><strong>{peer.name}</strong><code>{shortId(peer.endpointId)}</code></div>
            <PeerBadge peer={peer} />
            <DeviceIdActions name={peer.name} expanded={expanded === peer.endpointId} onToggle={() => toggleId(peer.endpointId)}
              onCopy={() => copyId(peer.endpointId)} copied={copied === peer.endpointId} />
          </div>
          {expanded === peer.endpointId && <div className="device-id-details">
            <code className="earlink-device-id">{peer.endpointId}</code>
            {!offlinePreview && <button type="button" onClick={() => setRemovedPeer(peer)}>解除配对</button>}
          </div>}
        </div>)}
      </div>
    </section>
    <section className="connection-group" aria-labelledby="local-device">
      <h3 id="local-device">本机</h3>
      <div className="surface-panel connection-rows">
        {endpointId ? <div className="connection-entry">
          <div className="connection-row">
            <span className="native-icon"><Icon name="device-desktop" /></span>
            <div className="connection-identity"><strong>EAR Desktop</strong><code>{shortId(endpointId)}</code></div>
            <DeviceIdActions name="本机" expanded={expanded === endpointId}
              onToggle={() => toggleId(endpointId)} onCopy={() => copyId(endpointId)} copied={copied === endpointId} />
          </div>
          {expanded === endpointId && <div className="device-id-details">
            <code className="earlink-device-id">{endpointId}</code>
          </div>}
        </div> : <p className="connection-empty muted">暂无设备 ID。</p>}
      </div>
    </section>
    <section className="connection-group" aria-labelledby="relay-connection">
      <h3 id="relay-connection">中继</h3>
      <div className="surface-panel connection-rows">
        <div className="connection-row">
          <span className="native-icon"><Icon name="radio-tower" /></span>
          <div className="connection-identity">
            <strong>{relay?.url === defaultRelay ? 'Mythlink 中继' : relay?.url ? '自定义中继' : relay ? '仅局域网' : '中继'}</strong>
            {relay?.url && <code>{relay.url}</code>}
          </div>
          {relay && relay.state !== 'disabled' && <span className="status-pill" data-tone={relayTone} role="status">
            {busy === 'check' ? '正在检查…' : relayLabels[relay.state]}
          </span>}
          <button type="button" role="switch" className="capture-switch" aria-label="使用中继"
            aria-checked={Boolean(relay?.url)} disabled={offlinePreview || busy !== null || !relay}
            onClick={toggleRelay}><span aria-hidden="true" /></button>
        </div>
        {relay?.url && <div className="relay-facts">
          {relay.quicPort !== null && <span>UDP 地址发现 <code>{relay.quicPort}</code></span>}
          {relay.checkedAtMs && <time dateTime={new Date(relay.checkedAtMs).toISOString()}>
            最近检查 {checkedTime.format(relay.checkedAtMs)}</time>}
        </div>}
        {!offlinePreview && <div className="connection-actions relay-actions">
          {relay?.url && <button type="button" disabled={busy !== null || status.state !== 'ready'} onClick={() =>
            void run(async () => onStatus(await window.earLink.checkRelay()), '无法检查中继。', 'check')}><Icon name="sync" />检查连接</button>}
          <button type="button" disabled={busy !== null} onClick={startEditing}><Icon name="settings-gear" />中继设置</button>
          {relay?.url === defaultRelay && relay.state === 'approval_pending' && <button type="button" disabled={busy !== null}
            onClick={() => void run(() => window.earLink.openRelayAdmin(), '无法打开中继审批页。')}>打开审批页</button>}
        </div>}
      </div>
    </section>
    {error && !showDialog && <p className="error recording-message" role="alert">{error}</p>}
    <dialog className="connection-dialog" ref={dialog} aria-labelledby="connection-dialog-title"
      onCancel={event => {
        event.preventDefault()
        if (busy !== 'save' && !pending) closeDialog()
      }}>
      {pending ? <>
        <h2 id="connection-dialog-title">确认配对</h2>
        <p><strong>{pending.name}</strong> 请求连接这台电脑。请核对手机设备 ID。</p>
        <code className="earlink-device-id">{pending.endpointId}</code>
        <div className="connection-actions dialog-actions">
          <button type="button" disabled={busy !== null} onClick={() =>
            void run(() => window.earLink.respond(pending.requestId, false), '无法拒绝配对，请重试。')}>拒绝</button>
          <button type="button" className="primary" disabled={busy !== null} onClick={() =>
            void run(async () => {
              await window.earLink.respond(pending.requestId, true)
              setInvite(null)
            }, '无法确认配对，请重新扫码。')}>确认配对</button>
        </div>
      </> : invite ? <>
        <h2 id="connection-dialog-title">添加设备</h2>
        <div className="earlink-pairing">
          <img width="200" height="200" alt="EarRecorder 配对二维码" src={'data:image/png;base64,' + invite.qrPng} />
          <div>
            <p>在 EarRecorder 中扫码。</p>
            <button type="button" disabled={busy !== null} onClick={() => void run(async () => {
              await window.earLink.copyInvite()
              setCopied('invite')
            }, '无法复制配对码。')}>{copied === 'invite' ? '已复制' : '复制配对码'}</button>
          </div>
        </div>
        <div className="connection-actions dialog-actions"><button type="button" onClick={closeDialog}>关闭</button></div>
      </> : editing ? <>
        <h2 id="connection-dialog-title">中继设置</h2>
        <form className="relay-form" onSubmit={saveRelay}>
          <label htmlFor="relay-url">HTTPS 中继</label>
          <input id="relay-url" value={relayUrl} required
            autoComplete="off" spellCheck={false} onChange={event => setRelayUrl(event.target.value)} />
          <label htmlFor="relay-port">UDP 地址发现端口</label>
          <input id="relay-port" type="number" min="1" max="65535" required value={relayPort}
            onChange={event => setRelayPort(event.target.value)} />
          <p className="muted">启用中继时，改动地址会重启连接。手机可能需要重新扫码。</p>
          <div className="connection-actions dialog-actions">
            <button type="button" disabled={busy !== null} onClick={() => {
              setRelayUrl(defaultRelay)
              setRelayPort(String(defaultPort))
            }}>恢复默认</button>
            <button type="button" disabled={busy !== null} onClick={closeDialog}>取消</button>
            <button type="submit" className="primary" disabled={busy !== null}>{busy === 'save' ? '正在保存…' : '保存配置'}</button>
          </div>
        </form>
      </> : removedPeer && <>
        <h2 id="connection-dialog-title">解除配对</h2>
        <p>停止接收 {removedPeer.name} 的录音。已接收的录音保存在本机。</p>
        <div className="connection-actions dialog-actions">
          <button type="button" disabled={busy !== null} onClick={closeDialog}>取消</button>
          <button type="button" className="destructive" disabled={busy !== null} onClick={() => void run(async () => {
            await window.earLink.remove(removedPeer.endpointId)
            closeDialog()
          }, '无法解除配对。')}>解除配对</button>
        </div>
      </>}
      {error && showDialog && <p className="error recording-message" role="alert">{error}</p>}
    </dialog>
  </section>
}
