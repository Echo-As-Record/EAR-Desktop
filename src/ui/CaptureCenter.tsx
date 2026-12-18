import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { CollectorId, CollectorSettings, Library, Policy } from '../contracts/desktop'
import { Microphone, type MicView } from './microphone'
import { Icon } from './Icon'
import type { Session } from './useSession'

type Props = { session: Session; library: Library }

function Settings({ session, library, close }: Props & { close: () => void }) {
  const { busy, run, snapshot, sync, feedback } = session
  const [draft, setDraft] = useState<CollectorSettings>(snapshot.collectors.settings)
  return (
    <form
      className="collector-preferences"
      onSubmit={(event) => {
        event.preventDefault()
        void run(
          'configureCollectors',
          () => window.ear.configureCollectors(draft, library),
          (next) => {
            sync(next)
            feedback('', '已保存采集设置')
            close()
          },
        )
      }}
    >
      <p>此电脑的共用偏好，不改变任何账号的上传授权。启用麦克风不会开始录音。</p>
      {snapshot.collectors.modules.map(({ id, name }) => (
        <label key={id} className="remember">
          <input
            type="checkbox"
            checked={draft[id].enabled}
            disabled={busy}
            onChange={(event) =>
              setDraft({ ...draft, [id]: { ...draft[id], enabled: event.target.checked } })
            }
          />
          启用{name}
        </label>
      ))}
      <label htmlFor="segment">自动封段</label>
      <select
        id="segment"
        value={draft.microphone.segmentMinutes}
        disabled={busy}
        onChange={(event) => {
          const segmentMinutes = Number(event.target.value)
          if (segmentMinutes === 5 || segmentMinutes === 15 || segmentMinutes === 30)
            setDraft({ ...draft, microphone: { ...draft.microphone, segmentMinutes } })
        }}
      >
        {[5, 15, 30].map((min) => (
          <option key={min} value={min}>
            每 {min} 分钟
          </option>
        ))}
      </select>
      <div className="actions">
        <button type="button" className="quiet" disabled={busy} onClick={close}>
          取消
        </button>
        <button disabled={busy}>保存设置</button>
      </div>
    </form>
  )
}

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
}: Props & { filePanel: ReactNode; policy: Policy | undefined }) {
  const { snapshot, busy, feedback } = session
  const { modules, settings } = snapshot.collectors
  const [selected, setSelected] = useState<CollectorId>('file-import')
  const [editing, setEditing] = useState(false)
  const panels: Record<CollectorId, ReactNode> = {
    'file-import': filePanel,
    microphone: <MicPanel session={session} library={library} />,
  }
  const current = modules.find((module) => module.id === selected)
  return (
    <section className="capture-center">
      <div className="row">
        <h2>采集中心</h2>
        <button
          className="link"
          disabled={busy}
          aria-expanded={editing}
          onClick={() => {
            feedback('')
            setEditing(!editing)
          }}
        >
          <Icon name="settings" size={15} />
          采集设置
        </button>
      </div>
      {editing ? (
        <Settings session={session} library={library} close={() => setEditing(false)} />
      ) : (
        <>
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
        </>
      )}
    </section>
  )
}
