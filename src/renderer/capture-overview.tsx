import type { ReactNode } from 'react'
import type { EarLinkStatus } from '../shared/earlink.js'
import { Icon } from './icon.js'
import type { MicrophoneStatus } from './recording.js'

export const captureSources = {
  dialogues: { name: 'AI 对话', icon: 'comment-discussion', heading: 'dialogue-heading', hint: '选取 Codex、Claude Code 或其他助手的对话' },
  earlink: { name: '手机录音', icon: 'device-mobile', heading: 'earlink-recordings-heading', hint: '接收手机补传' },
  meeting: { name: '会议录制', icon: 'device-camera-video', heading: 'meeting-heading', hint: '选择窗口或屏幕录制' },
  activity: { name: '桌面操作', icon: 'pulse', heading: 'activity-heading', hint: '记录前台应用和使用时段' },
  microphone: { name: '桌面麦克风', icon: 'mic', heading: 'recording-heading', hint: '手动录制本机麦克风' },
} as const
export type CaptureSource = keyof typeof captureSources
export const captureOrder = Object.keys(captureSources) as CaptureSource[]
export type CaptureStatusValue = { label: string; tone: 'muted' | 'off' | 'green' | 'red' | 'amber' | 'blue' }

export function describeReceiver(status: EarLinkStatus): CaptureStatusValue {
  if (status.receivingEnabled === false) return { label: '已关闭', tone: 'off' }
  if ((status.receivingFiles ?? 0) > 0) return { label: '接收中', tone: 'green' }
  if ((status.importingRecordings ?? 0) > 0) return { label: '正在入库', tone: 'green' }
  if (status.state === 'starting') return { label: '正在连接', tone: 'blue' }
  if (status.state !== 'ready') return { label: '暂不可用', tone: 'amber' }
  if (!status.peers.length) return { label: '未配对', tone: 'muted' }
  return { label: status.peers.some(peer => peer.connected) ? '待接收' : '等待手机', tone: 'muted' }
}

export function describeMicrophone(status: MicrophoneStatus): CaptureStatusValue {
  if (status.phase === 'starting') return { label: '正在启动', tone: 'blue' }
  if (status.phase === 'recording') return { label: '录音中', tone: 'red' }
  if (status.phase === 'saving') return { label: '保存中', tone: 'blue' }
  if (status.problem) return { label: status.problem.status, tone: 'amber' }
  if (status.available === false) return { label: '暂不可用', tone: 'amber' }
  return { label: '未录音', tone: 'off' }
}

export function CaptureStatus({ status }: { status: CaptureStatusValue }) {
  return <span className="capture-status" data-tone={status.tone}>{status.label}</span>
}

export function CaptureBack({ onOverview }: { onOverview: () => void }) {
  return <button type="button" className="capture-back" onClick={onOverview}><Icon name="arrow-left" />采集概览</button>
}

type ReceiverControl = {
  receivingEnabled: boolean | undefined
  busy: boolean
  onChange: (enabled: boolean) => void
}

export function CaptureSwitch({ label, enabled, busy, onChange }: {
  label: string; enabled: boolean | undefined; busy: boolean; onChange: (enabled: boolean) => void
}) {
  if (enabled === undefined) return null
  return <button type="button" className="capture-switch" role="switch" aria-label={label}
    aria-checked={enabled} disabled={busy} onClick={() => onChange(!enabled)}>
    <span aria-hidden="true" />
  </button>
}

export function ReceivingSwitch({ receivingEnabled, busy, onChange }: ReceiverControl) {
  return <CaptureSwitch label="接收手机录音" enabled={receivingEnabled} busy={busy} onChange={onChange} />
}

export function PhoneReceiveControls({ status, receiver }: { status: CaptureStatusValue; receiver: ReceiverControl }) {
  return <div className="surface-panel capture-management">
    <div className="capture-overview-row">
      <span className="native-icon"><Icon name="device-mobile" /></span>
      <strong className="capture-row-name">接收手机录音</strong>
      <CaptureStatus status={status} />
      <div className="capture-row-control"><ReceivingSwitch {...receiver} /></div>
    </div>
  </div>
}

export function MicrophoneButton({ status, onToggle }: { status: MicrophoneStatus; onToggle: () => void }) {
  const phase = status.phase
  const label = { idle: '开始录音', starting: '正在启动', recording: '停止录音', saving: '保存中' }[phase]
  return <button type="button" className="capture-mic-button"
    disabled={!status.available || phase === 'starting' || phase === 'saving'} onClick={onToggle}>
    <Icon name={phase === 'recording' ? 'primitive-square' : 'mic'} />
    {label}
  </button>
}

export function CaptureOverview({ sources, statuses, controls, errors, onOpen }: {
  sources: CaptureSource[]
  statuses: Record<CaptureSource, CaptureStatusValue>
  controls: Record<CaptureSource, ReactNode>
  errors: (string | undefined | null)[]
  onOpen: (source: CaptureSource) => void
}) {
  return <section className="desktop-pane capture-overview" aria-labelledby="capture-overview-heading">
    <header className="pane-heading"><h2 className="page-title" id="capture-overview-heading" tabIndex={-1}>采集概览</h2></header>
    <div className="surface-panel capture-overview-rows">
      {sources.map(source => {
        const { name, icon, hint } = captureSources[source]
        return <div className="capture-overview-row" key={source}>
          <span className="native-icon"><Icon name={icon} /></span>
          <div className="capture-row-name">
            <button className="capture-source-open" type="button" onClick={() => onOpen(source)}>{name}</button>
            <span className="capture-source-hint">{hint}</span>
          </div>
          <CaptureStatus status={statuses[source]} />
          <div className="capture-row-control">{controls[source]}</div>
        </div>
      })}
    </div>
    {errors.filter(Boolean).map(error => <p className="error recording-message" role="alert" key={error}>{error}</p>)}
  </section>
}
