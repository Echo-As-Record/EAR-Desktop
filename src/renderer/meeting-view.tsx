import { useEffect, useState } from 'react'
import { CaptureBack, CaptureStatus, type CaptureStatusValue } from './capture-overview.js'
import { Icon } from './icon.js'
import type { useMeetingCapture } from './meeting-capture.js'
import { MeetingAutomationSettingsPanel, type useMeetingAutomation } from './meeting-automation.js'
import { displayDuration } from './recording.js'

type MeetingCapture = ReturnType<typeof useMeetingCapture>
const localTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

export function describeMeeting(meeting: MeetingCapture): CaptureStatusValue {
  if (meeting.phase === 'starting') return { label: '正在启动', tone: 'blue' }
  if (meeting.phase === 'recording') return { label: '录制中', tone: 'red' }
  if (meeting.phase === 'saving') return { label: '保存中', tone: 'blue' }
  if (meeting.problem) return { label: meeting.problem.status, tone: 'amber' }
  return { label: '未录制', tone: 'off' }
}

export function MeetingButton({ meeting }: { meeting: MeetingCapture }) {
  const label = { idle: '录制', starting: '正在启动', recording: '停止录制', saving: '保存中' }[meeting.phase]
  return <button type="button" className="capture-mic-button" aria-label={meeting.phase === 'idle' ? '开始会议录制' : label}
    disabled={!meeting.available || meeting.phase === 'starting' || meeting.phase === 'saving'} onClick={meeting.toggle}>
    <Icon name={meeting.phase === 'recording' ? 'primitive-square' : 'device-camera-video'} />{label}
  </button>
}

export function MeetingView({ meeting, automation, onOverview }: { meeting: MeetingCapture; automation: ReturnType<typeof useMeetingAutomation>; onOverview: () => void }) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!meeting.startedAt || meeting.phase !== 'recording') return
    const start = Date.parse(meeting.startedAt)
    if (!Number.isFinite(start)) return
    const update = () => setElapsed(Math.max(0, Math.floor((Date.now() - start) / 1000)))
    update()
    const timer = window.setInterval(update, 1_000)
    return () => window.clearInterval(timer)
  }, [meeting.phase, meeting.startedAt])

  return <section className="desktop-pane" aria-labelledby="meeting-heading">
    <header className="capture-detail-heading">
      <CaptureBack onOverview={onOverview} />
      <h2 className="page-title" id="meeting-heading" tabIndex={-1}>会议录制</h2>
    </header>
    <div className="surface-panel capture-management">
      <div className="capture-overview-row">
        <span className="native-icon"><Icon name="device-camera-video" /></span>
        <div className="capture-row-name">
          <strong>{meeting.phase === 'recording' ? displayDuration(elapsed) : '窗口或屏幕'}</strong>
          <p className="capture-source-hint">录制保存在本机</p>
        </div>
        <CaptureStatus status={describeMeeting(meeting)} />
        <div className="capture-row-control"><MeetingButton meeting={meeting} /></div>
      </div>
    </div>
    {meeting.problem && <p className="error recording-message" role="alert">{meeting.problem.message}</p>}
    {meeting.notice && <p className="muted recording-message" role="status">{meeting.notice}</p>}
    <MeetingAutomationSettingsPanel automation={automation} />
    <h3 className="recent-recordings">本机录制</h3>
    {meeting.items.length ? <ul className="surface-panel local-capture-list">
      {meeting.items.map(item => {
        const time = new Date(item.startedAt)
        const label = Number.isFinite(time.valueOf()) ? localTime.format(time) : '录制时间未知'
        const tracks = ['画面', item.systemAudio && '系统音频', item.microphone && '麦克风'].filter(Boolean).join(' · ')
        return <li className="local-capture-row" key={item.id}>
          <span className="native-icon"><Icon name="device-camera-video" /></span>
          <div className="local-capture-copy">
            <strong>{label}</strong>
            <small>{displayDuration(Math.floor(item.durationMs / 1000))} · {tracks}</small>
          </div>
          {item.state === 'saved'
            ? <button type="button" onClick={() => meeting.open(item.id)} aria-label={'打开 ' + label + ' 的会议录制'}>
              <Icon name="play" />打开录像
            </button>
            : <CaptureStatus status={{ label: '录制中断', tone: 'amber' }} />}
        </li>
      })}
    </ul> : <p className="surface-panel pane-empty muted">暂无会议录制。</p>}
  </section>
}
