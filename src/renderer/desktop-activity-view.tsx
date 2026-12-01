import { useEffect, useRef, useState } from 'react'
import type { DesktopActivityBridge, DesktopActivityInterval, DesktopActivityStatus } from '../shared/desktop-activity.js'
import { CaptureBack, CaptureStatus, CaptureSwitch, type CaptureStatusValue } from './capture-overview.js'
import { Icon } from './icon.js'
import { offlinePreview } from './offline-preview.js'
import { displayDuration } from './recording.js'

declare global {
  interface Window { desktopActivity?: DesktopActivityBridge }
}

const unavailable: DesktopActivityStatus = {
  available: false, enabled: false, state: 'unavailable', current: null, error: null,
}
const stateLabels: Record<DesktopActivityStatus['state'], CaptureStatusValue> = {
  unavailable: { label: '暂不可用', tone: 'amber' },
  stopped: { label: '已关闭', tone: 'off' },
  active: { label: '采集中', tone: 'green' },
  idle: { label: '空闲', tone: 'muted' },
  locked: { label: '锁屏', tone: 'muted' },
  suspended: { label: '已暂停', tone: 'muted' },
  error: { label: '采集失败', tone: 'amber' },
}

export function describeActivity(status: DesktopActivityStatus): CaptureStatusValue {
  return stateLabels[status.state]
}

export function useDesktopActivity(visible: boolean) {
  const bridge = offlinePreview ? undefined : window.desktopActivity
  const [status, setStatus] = useState(unavailable)
  const [items, setItems] = useState<DesktopActivityInterval[] | null>(null)
  const [pending, setPending] = useState(false)
  const [operationError, setOperationError] = useState('')
  const [readError, setReadError] = useState('')
  const applying = useRef(false)

  useEffect(() => {
    if (!bridge) return
    let live = true
    let latest = 0
    function refresh() {
      const requestId = ++latest
      void bridge?.status().then(next => {
        if (live && latest === requestId) setStatus(next)
      }, () => {})
      if (visible) {
        void bridge?.recent(60).then(values => {
          if (live && latest === requestId) { setItems(values); setReadError('') }
        }, () => {
          if (live && latest === requestId) setReadError('无法读取本机桌面操作记录。')
        })
      }
    }
    const unsubscribe = bridge.onChanged(refresh)
    refresh()
    return () => { live = false; unsubscribe() }
  }, [bridge, visible])

  async function setEnabled(enabled: boolean) {
    if (!bridge || applying.current) return
    applying.current = true
    setPending(true)
    setOperationError('')
    try {
      const next = enabled ? await bridge.start() : await bridge.stop()
      setStatus(next)
    } catch {
      setOperationError(enabled ? '无法开启桌面操作采集。' : '无法停止桌面操作采集。')
    } finally {
      applying.current = false
      setPending(false)
    }
  }

  return { status, items, pending, setEnabled, error: operationError || status.error || readError }
}

type ActivityCapture = ReturnType<typeof useDesktopActivity>
const eventLabels = { idle: '空闲', locked: '锁屏', suspended: '系统休眠' } as const
const localTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

function activityLabel(item: DesktopActivityInterval): string {
  return item.kind === 'application' ? item.appName || item.appId || '前台应用' : eventLabels[item.kind]
}

export function ActivityButton({ activity }: { activity: ActivityCapture }) {
  return <CaptureSwitch label="记录桌面操作" enabled={activity.status.enabled} busy={activity.pending}
    onChange={enabled => void activity.setEnabled(enabled)} />
}

export function DesktopActivityView({ activity, onOverview }: { activity: ActivityCapture; onOverview: () => void }) {
  const { status, items, error } = activity
  return <section className="desktop-pane" aria-labelledby="activity-heading">
    <header className="capture-detail-heading">
      <CaptureBack onOverview={onOverview} />
      <h2 className="page-title" id="activity-heading" tabIndex={-1}>桌面操作</h2>
    </header>
    <div className="surface-panel capture-management">
      <div className="capture-overview-row">
        <span className="native-icon"><Icon name="pulse" /></span>
        <div className="capture-row-name">
          <strong>记录桌面操作</strong>
          <p className="capture-source-hint">前台应用、空闲和锁屏，仅存本机</p>
        </div>
        <CaptureStatus status={describeActivity(status)} />
        <div className="capture-row-control"><ActivityButton activity={activity} /></div>
      </div>
    </div>
    {error && <p className="error recording-message" role="alert">{error}</p>}
    {status.current && <div className="surface-panel local-capture-row current-capture">
      <span className="native-icon"><Icon name={status.current.kind === 'application' ? 'window' : 'clock'} /></span>
      <div className="local-capture-copy">
        <strong>{activityLabel(status.current)}</strong>
        <small>{clock.format(status.current.startedAtMs)} 起</small>
      </div>
      <CaptureStatus status={describeActivity(status)} />
    </div>}
    <h3 className="recent-recordings">本机记录</h3>
    {items?.length ? <ul className="surface-panel local-capture-list">
      {items.map(item => <li className="local-capture-row" key={item.id}>
        <span className="native-icon"><Icon name={item.kind === 'application' ? 'window' : 'clock'} /></span>
        <div className="local-capture-copy">
          <strong>{activityLabel(item)}</strong>
          <small>{localTime.format(item.startedAtMs)}{item.endedAtMs !== null && ' – ' + clock.format(item.endedAtMs)}</small>
        </div>
        {item.endedAtMs !== null && <span className="local-capture-duration">
          {displayDuration(Math.max(0, Math.floor((item.endedAtMs - item.startedAtMs) / 1000)))}
        </span>}
      </li>)}
    </ul> : items && <p className="surface-panel pane-empty muted">暂无桌面操作记录。</p>}
  </section>
}
