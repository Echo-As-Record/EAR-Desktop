import { useEffect, useRef, useState } from 'react'
import type { CollectorId, Library, Policy, Selection } from '../contracts/desktop'
import { ImportEditor } from './ImportEditor'
import { Wave } from './Brand'
import { Microphone, type MicView } from './microphone'
import { Icon } from './Icon'
import type { Session } from './useSession'

type Props = { session: Session; library: Library }

function clock(seconds: number) {
  return [seconds / 3600, (seconds / 60) % 60, seconds % 60]
    .map((value) => String(Math.floor(value)).padStart(2, '0'))
    .join(':')
}

function MicPanel({ session, library, saved }: Props & { saved: () => void }) {
  const recording = useRef<Microphone | null>(null)
  const [view, setView] = useState<MicView | null>(null)
  const [levels, setLevels] = useState<number[]>([])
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
        const microphone = new Microphone((next) => {
          setView(next)
          if (next.phase === 'running')
            setLevels((previous) => [...previous.slice(-55), next.level])
        })
        recording.current = microphone
        try {
          return await microphone.record(library)
        } finally {
          recording.current = null
          setView(null)
          setLevels([])
        }
      },
      (next) => {
        sync(next)
        feedback('', '录音已保存到本地')
        saved()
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
      <div className="mic-wave" aria-hidden="true">
        {view ? (
          <svg viewBox="0 0 336 52">
            {Array.from({ length: 56 }, (_, i) => {
              const height = 1 + 23 * Math.sqrt(Math.min(1, levels[i + levels.length - 56] ?? 0))
              return (
                <path
                  key={i}
                  d={`M${i * 6 + 3} ${26 - height}v${height * 2}`}
                  stroke="currentColor"
                  strokeWidth="3"
                  strokeLinecap="round"
                />
              )
            })}
          </svg>
        ) : (
          <Wave />
        )}
      </div>
      <meter aria-label="麦克风电平" value={view?.level ?? 0} min="0" max="1" />
      <small>
        使用默认麦克风 · 每 {snapshot.collectors.settings.microphone.segmentMinutes} 分钟保存一段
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
          <Icon name="mic" />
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
  changeLibrary,
  method: selected,
  changeMethod: setSelected,
  file,
  chooseFile,
  cancel,
  saved,
  policy,
  openSettings,
}: Props & {
  changeLibrary: (library: Library) => void
  method: CollectorId
  changeMethod: (id: CollectorId) => void
  file: Selection | null
  chooseFile: () => void
  cancel: () => void
  saved: () => void
  policy: Policy | undefined
  openSettings: () => void
}) {
  const { snapshot, busy, feedback, run, sync } = session
  const { modules, settings } = snapshot.collectors
  return (
    <div className="panels server-panel capture-page">
      <section className="capture-center">
        <div className="row">
          <h2>{selected === 'microphone' ? '录制音频' : '导入音频'}</h2>
          <button
            className="link"
            disabled={busy || !!file}
            aria-haspopup="dialog"
            onClick={openSettings}
          >
            <Icon name="settings" size={15} />
            采集设置
          </button>
        </div>
        {!file && (
          <nav aria-label="采集器" className="space-switch">
            {[...modules].reverse().map((module) => (
              <button
                key={module.id}
                disabled={busy || !!file}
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
        )}
        <div className="capture-location row">
          <span>保存到</span>
          {snapshot.user ? (
            <select
              aria-label="保存到"
              value={library}
              disabled={busy || !!file}
              onChange={(event) => {
                feedback('')
                changeLibrary(event.target.value === 'local' ? 'local' : 'account')
              }}
            >
              <option value="account">账号资料 · {snapshot.user.username}</option>
              <option value="local">本机资料 · 不归属账号</option>
            </select>
          ) : (
            <strong>本机资料</strong>
          )}
        </div>
        <p className="destination">
          {library === 'local'
            ? '不会自动上传。同一系统账户的使用者也能查看。'
            : !policy
              ? '请在「同步」中确认是否自动上传。'
              : policy.auto[selected]
                ? `已开启自动上传，${policy.paused || snapshot.offline ? '待传输恢复后发送。' : '新资料将发送至当前服务器。'}`
                : '不会自动上传。'}
        </p>
        {!settings[selected].enabled ? (
          <div className="empty">此采集器已停用，请在采集设置中启用。</div>
        ) : selected === 'microphone' ? (
          <MicPanel session={session} library={library} saved={saved} />
        ) : file ? (
          <ImportEditor
            file={file}
            busy={busy}
            cancel={cancel}
            save={(startedAt, voiceRecorder, note) =>
              void run(
                'save',
                () =>
                  window.ear.save(
                    {
                      startedAt,
                      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || null,
                      voiceRecorder,
                      note,
                    },
                    library,
                  ),
                (next) => {
                  sync(next)
                  feedback(
                    '',
                    '已保存到本地' +
                      (library === 'account' && next.items[0]?.pendingUpload
                        ? '，已按授权加入上传队列'
                        : ''),
                  )
                  saved()
                },
              )
            }
          />
        ) : (
          <button className="pick" disabled={busy} aria-label="选择 M4A 文件" onClick={chooseFile}>
            <Wave />
            <span>
              <Icon name="import" />
              选择 M4A 文件
            </span>
            <small>保留源文件，创建本地副本</small>
          </button>
        )}
      </section>
    </div>
  )
}
