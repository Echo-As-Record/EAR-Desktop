import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { CollectorId, Library, Policy } from '../contracts/desktop'
import { Microphone, type MicView } from './microphone'
import { Icon } from './Icon'
import type { Session } from './useSession'

type Props = { session: Session; library: Library }

function clock(seconds: number) {
  return [seconds / 3600, (seconds / 60) % 60, seconds % 60]
    .map((value) => String(Math.floor(value)).padStart(2, '0'))
    .join(':')
}

function MicPanel({ session, library }: Props) {
  const recording = useRef<Microphone | null>(null)
  const [view, setView] = useState<MicView | null>(null)
  const { busy, run, snapshot, sync, feedback } = session
  useEffect(() => {
    const stop = () => recording.current?.stop()
    const unsubscribe = window.ear.onMicShutdown(stop)
    window.addEventListener('pagehide', stop)
    return () => {
      unsubscribe()
      window.removeEventListener('pagehide', stop)
      stop()
    }
  }, [])
  function start() {
    if (busy || recording.current || document.hidden) return
    void run(
      library === 'local' ? 'local-mic' : 'mic',
      async () => {
        const microphone = new Microphone(setView)
        recording.current = microphone
        try {
          return await microphone.record(library)
        } finally {
          recording.current = null
          setView(null)
        }
      },
      (next) => {
        sync(next)
        feedback('', '录音已保存到本地')
      },
    )
  }
  return (
    <div className="microphone">
      <span className={view?.phase === 'running' ? 'is-recording' : ''} aria-live="polite">
        {view?.phase === 'running'
          ? '录音中'
          : view?.phase === 'starting'
            ? '正在请求麦克风权限…'
            : view?.phase === 'saving'
              ? '正在保存…'
              : '准备录音'}
      </span>
      <output role="timer" aria-label="录音时长">
        {clock(view?.seconds ?? 0)}
      </output>
      <meter aria-label="麦克风电平" value={view?.level ?? 0} min="0" max="1" />
      <small>
        16 kHz · 单声道 · 每 {snapshot.collectors.settings.microphone.segmentMinutes} 分钟封段
      </small>
      {view ? (
        <button
          className="stop-recording"
          disabled={view.phase === 'saving'}
          onClick={() => recording.current?.stop()}
        >
          停止录音
        </button>
      ) : (
        <button disabled={busy} onClick={start}>
          开始录音
        </button>
      )}
      <small>窗口隐藏或输入中断时自动停止。请先取得录音同意。</small>
    </div>
  )
}

export function CaptureCenter({
  session,
  library,
  filePanel,
  policy,
  openSettings,
}: Props & { filePanel: ReactNode; policy: Policy | undefined; openSettings: () => void }) {
  const { snapshot, busy, feedback } = session
  const { modules, settings } = snapshot.collectors
  const [selected, setSelected] = useState<CollectorId>('file-import')
  const panels: Record<CollectorId, ReactNode> = {
    'file-import': filePanel,
    microphone: <MicPanel session={session} library={library} />,
  }
  const current = modules.find((module) => module.id === selected)
  return (
    <section className="capture-center">
      <div className="row">
        <h2>采集中心</h2>
        <button className="link" disabled={busy} aria-haspopup="dialog" onClick={openSettings}>
          <Icon name="settings" size={15} />
          采集设置
        </button>
      </div>
      <nav aria-label="采集器" className="space-switch">
        {modules.map((module) => (
          <button
            key={module.id}
            disabled={busy}
            aria-pressed={module.id === selected}
            title={module.name}
            onClick={() => {
              feedback('')
              setSelected(module.id)
            }}
          >
            <Icon name={module.id === 'microphone' ? 'mic' : 'import'} size={16} />
            {module.name}
          </button>
        ))}
      </nav>
      <p className="destination">
        {library === 'local'
          ? '存入本机未归属空间。'
          : `存入 ${snapshot.user?.username} 的账号空间。`}
        {library === 'local'
          ? '不会自动上传。'
          : !policy
            ? '请在传输中心确认自动上传设置。'
            : policy.auto[selected]
              ? `已开启自动上传，${policy.paused || snapshot.offline ? '待传输恢复后发送。' : '新资料将发送至当前服务器。'}`
              : '不会自动上传。'}
      </p>
      {current &&
        (settings[current.id].enabled ? (
          panels[current.id]
        ) : (
          <div className="empty">此采集器已停用，请在采集设置中启用。</div>
        ))}
    </section>
  )
}
