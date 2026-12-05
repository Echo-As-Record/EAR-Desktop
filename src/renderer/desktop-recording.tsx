import { Icon } from './icon.js'
import { offlinePreview } from './offline-preview.js'
import { RecordingPanel } from './recording.js'

export const desktopRecording = {
  id: 'desktop_recording',
  name: '桌面端录音',
  description: '用本机麦克风采集录音，保存后可手动上传原材料。',
  icon: 'mic',
} as const

export function DesktopRecording({ visible, recording, uploadToken, onUploadToken, onRecording, subject }: {
  subject: string | null
  visible: boolean
  recording: boolean
  uploadToken: string
  onUploadToken: (token: string) => void
  onRecording: (recording: boolean) => void
}) {
  return <div className="app-page capture-page" hidden={!visible}>
    <section className="sources" aria-labelledby="sources-title">
      <h2 className="page-title" id="sources-title">采集渠道</h2>
      <section className="source-group" aria-labelledby="local-sources">
        <h3 id="local-sources">这台设备</h3>
        <button type="button" className="source-row source-selected" aria-controls="recording-panel"
          onClick={() => document.getElementById('recording-heading')?.focus()}>
          <span className="source-name">
            <span className="source-icon"><Icon name={desktopRecording.icon} /></span>
            <span><strong>{desktopRecording.name}</strong><small>桌面麦克风</small></span>
          </span>
          {recording && <span className="recording-status">{offlinePreview ? '模拟录音中' : '正在录音'}</span>}
        </button>
      </section>
      <section className="source-group" aria-labelledby="remote-devices">
        <h3 id="remote-devices">其他设备</h3>
        <div className="source-row">
          <span className="source-name"><span className="source-icon"><Icon name="device-mobile" /></span><span><strong>EarRecorder</strong><small>手机采集</small></span></span>
        </div>
      </section>
      <section className="source-group" aria-labelledby="cloud-sources">
        <h3 id="cloud-sources">云端导入</h3>
        <div className="source-row">
          <span className="source-name"><span className="source-icon"><Icon name="archive" /></span><span><strong>旧 EAR</strong><small>已有录音与转写</small></span></span>
        </div>
        <div className="source-row">
          <span className="source-name"><span className="source-icon"><Icon name="comment-discussion" /></span><span><strong>LibreChat</strong><small>会话记录</small></span></span>
        </div>
      </section>
    </section>
    <RecordingPanel subject={subject} visible={visible} uploadToken={uploadToken} onUploadToken={onUploadToken} onRecording={onRecording} />
  </div>
}
