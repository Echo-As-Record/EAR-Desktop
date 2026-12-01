import { useEffect, useRef, useState } from 'react'
import { meetingProviderNames, type MeetingAutomationSettings, type MeetingAutomationStatus } from '../shared/meeting.js'
import { CaptureSwitch } from './capture-overview.js'
import type { useMeetingCapture } from './meeting-capture.js'

type Capture = ReturnType<typeof useMeetingCapture>

export function useMeetingAutomation(capture: Capture) {
  const [status, setStatus] = useState<MeetingAutomationStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [fallback, setFallback] = useState<string | null>(null)
  const operation = useRef(false)
  const attempted = useRef<string | null>(null)
  const candidate = status?.candidate
  const suggested = status?.settings.enabled && status.state === 'ready' && capture.phase === 'idle' && !capture.choosing
    && candidate?.confirmed && (!candidate.responded || fallback === candidate.id) ? candidate : null
  const automatic = suggested && status?.settings.mode === 'auto' && suggested.exactWindow && status.screenAuthorized
    && fallback !== suggested.id ? suggested : null
  const promptId = suggested && !automatic ? suggested.id : null

  useEffect(() => {
    if (!capture.available) return
    let live = true
    let latest = 0
    const refresh = () => {
      const revision = ++latest
      void window.earMeeting.automationStatus().then(value => {
        if (live && latest === revision) setStatus(value)
      }, () => { if (live) setError('无法读取会议检测设置。') })
    }
    const remove = window.earMeeting.onAutomationChanged(refresh)
    window.addEventListener('focus', refresh)
    refresh()
    return () => { live = false; remove(); window.removeEventListener('focus', refresh) }
  }, [capture.available])

  useEffect(() => {
    if (!automatic || attempted.current === automatic.id) return
    attempted.current = automatic.id
    void startAutomatically(automatic.id)
  }, [automatic?.id])

  useEffect(() => {
    if (!capture.available) return
    void window.earMeeting.presentPrompt(promptId).catch(() => { setError('无法显示会议录制提示。') })
  }, [capture.available, promptId])

  useEffect(() => {
    if (status && capture.phase === 'recording' && capture.detectedId && capture.detectedId !== candidate?.id) {
      capture.stopDetected()
    }
  }, [capture.phase, capture.detectedId, candidate?.id, status])

  async function change(action: () => Promise<MeetingAutomationStatus>) {
    if (operation.current) return
    operation.current = true
    setBusy(true)
    setError('')
    try { setStatus(await action()) }
    catch { setError('无法更新会议检测设置，请重试。') }
    finally { operation.current = false; setBusy(false) }
  }

  async function startAutomatically(id: string) {
    try {
      const source = await window.earMeeting.resolveDetection(id, 'auto')
      if (!source) return
      if (source.id) await capture.start(source.id, false, source.microphone, id)
      else setFallback(id)
    } catch { setError('无法打开检测到的会议窗口，请从会议录制手动选择。') }
  }

  return {
    status, busy, error,
    save: (preferences: MeetingAutomationSettings) => void change(() => window.earMeeting.saveAutomation(preferences)),
    authorize: () => void change(() => window.earMeeting.requestAutomationPermission()),
    openScreen: () => void window.earMeeting.openScreenPermissions().catch(() => setError('请在系统设置打开屏幕录制权限。')),
  }
}

type Automation = ReturnType<typeof useMeetingAutomation>

export function MeetingAutomationSettingsPanel({ automation }: { automation: Automation }) {
  const { status, busy, error, save, authorize, openScreen } = automation
  const settings = status?.settings
  if (!settings || !status) return error ? <p role="alert" className="error recording-message">{error}</p> : null
  const label = { off: '已关闭', checking: '正在检查', ready: status.candidate ? '已检测到会议' : '等待入会', permission_required: '需要辅助功能权限', unavailable: '检测暂不可用' }[status.state]
  return <>
    <h3 className="recent-recordings">会议检测</h3>
    <div className="surface-panel meeting-options">
      <div className="meeting-option"><div><strong>自动检测会议</strong><p className="muted">{label}</p></div>
        <CaptureSwitch label="自动检测会议" enabled={settings.enabled} busy={busy} onChange={enabled => save({ ...settings, enabled })} /></div>
      {settings.enabled && <>
        {status.state === 'permission_required' && <div className="meeting-option"><span>允许读取会议控件</span>
          <button type="button" disabled={busy} onClick={authorize}>打开辅助功能授权</button></div>}
        <label className="meeting-option"><span>检测到会议后</span>
          <select value={settings.mode} disabled={busy} onChange={event => save({ ...settings, mode: event.target.value as MeetingAutomationSettings['mode'] })}>
            <option value="confirm">弹窗确认</option><option value="auto">自动开始</option>
          </select></label>
        {settings.mode === 'auto' && !status.screenAuthorized && <div className="meeting-option"><span>自动开始需要屏幕录制权限</span>
          <button type="button" onClick={openScreen}>打开系统设置</button></div>}
        {Object.entries(meetingProviderNames).map(([provider, name]) => {
          const key = provider as keyof MeetingAutomationSettings['providers']
          return <div className="meeting-option" key={key}><span>{name}</span>
            <CaptureSwitch label={'检测' + name} enabled={settings.providers[key]} busy={busy}
              onChange={enabled => save({ ...settings, providers: { ...settings.providers, [key]: enabled } })} /></div>
        })}
        <div className="meeting-option"><span>同时录制麦克风</span>
          <CaptureSwitch label="同时录制麦克风" enabled={settings.microphone} busy={busy}
            onChange={microphone => save({ ...settings, microphone })} /></div>
      </>}
    </div>
    {error && <p role="alert" className="error recording-message">{error}</p>}
  </>
}
