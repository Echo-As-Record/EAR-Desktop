import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CollectorId, Library, Policy, Selection } from '../contracts/desktop'
import { ImportEditor } from './ImportEditor'
import { Microphone, type MicView } from './microphone'
import { Icon } from './Icon'
import type { Session } from './useSession'
import './capture.css'

type Props = { session: Session; library: Library }

function clock(seconds: number) {
  return [seconds / 3600, (seconds / 60) % 60, seconds % 60]
    .map((value) => String(Math.floor(value)).padStart(2, '0'))
    .join(':')
}

// Keep only the peaks reported by the audio graph. Never use wall time to
// position samples: a delayed renderer can receive several blocks at once.
const span = 8
type Peak = Pick<MicView, 'seconds' | 'level'>

function LevelHistory({ peaks, seconds }: { peaks: Peak[]; seconds: number }) {
  const start = Math.max(0, seconds - span * 0.75)
  const x = (time: number) => `${((time - start) / span) * 100}%`
  const firstTick = Math.ceil(start * 10)
  return (
    <svg className="rec-history" aria-hidden="true">
      <line className="rec-baseline" x1="0" x2="100%" y1="44%" y2="44%" />
      <g className="rec-peaks">
        {peaks.map(({ seconds: at, level }) => {
          if (at <= start) return null
          const amplitude = 30 * Math.sqrt(Math.min(1, level))
          const position = x(at - 0.05)
          return amplitude > 0 ? (
            <line
              key={at}
              x1={position}
              x2={position}
              y1={`${44 - amplitude}%`}
              y2={`${44 + amplitude}%`}
            />
          ) : null
        })}
      </g>
      <g className="rec-scale">
        {Array.from({ length: span * 10 + 1 }, (_, index) => {
          const tick = firstTick + index
          const major = tick % 10 === 0
          const position = x(tick / 10)
          const label = major ? clock(tick / 10) : ''
          return (
            <g key={tick}>
              <line x1={position} x2={position} y1={major ? '76%' : '80%'} y2="84%" />
              {major && (
                <text x={position} y="100%" dy="-2" textAnchor="middle">
                  {tick < 36000 ? label.slice(3) : label}
                </text>
              )}
            </g>
          )
        })}
      </g>
      <line className="rec-head" x1={x(seconds)} x2={x(seconds)} y1="4%" y2="84%" />
      <circle className="rec-handle" cx={x(seconds)} cy="4%" r="3" />
    </svg>
  )
}

function MicPanel({ session, library, saved }: Props & { saved: () => void }) {
  const recording = useRef<Microphone | null>(null)
  const [view, setView] = useState<MicView | null>(null)
  const [peaks, setPeaks] = useState<Peak[]>([])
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
          if (next.phase === 'running' && next.seconds > 0)
            setPeaks((history) => [
              ...history.filter((sample) => sample.seconds > next.seconds - span),
              next,
            ])
        })
        recording.current = microphone
        try {
          return await microphone.record(library)
        } finally {
          recording.current = null
          setView(null)
          setPeaks([])
        }
      },
      (next) => {
        sync(next)
        feedback('', library === 'local' ? '录音已存到本机' : '录音已存入账号文件')
        saved()
      },
    )
  }
  return (
    <div className="rec-stage" data-phase={view?.phase ?? 'ready'}>
      <span className="rec-state" aria-live="polite">
        {view?.phase === 'running'
          ? '录音中'
          : view?.phase === 'starting'
            ? '等待麦克风授权…'
            : view?.phase === 'saving'
              ? '正在保存…'
              : '准备就绪'}
      </span>
      <output role="timer" aria-label="录音时长">
        {clock(view?.seconds ?? 0)}
      </output>
      <div className="rec-strip">
        <LevelHistory peaks={peaks} seconds={view?.seconds ?? 0} />
        <meter aria-label="麦克风电平" value={view?.level ?? 0} min="0" max="1" />
      </div>
      <div className="rec-source">
        <Icon name="mic" size={15} />
        默认麦克风 <span>·</span> 每 {snapshot.collectors.settings.microphone.segmentMinutes}{' '}
        分钟保存一段
      </div>
      <button
        className="rec-control"
        disabled={view ? view.phase === 'saving' : busy}
        onClick={view ? () => recording.current?.stop() : start}
      >
        <span className="rec-ring" aria-hidden="true" />
        {view ? '停止录音' : '开始录音'}
      </button>
      <small className="rec-privacy">隐藏窗口或断开麦克风会停止录音</small>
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
  const [actions, setActions] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    setActions(document.getElementById('page-actions'))
  }, [])
  const settingsButton = (
    <button
      className="capture-settings"
      type="button"
      disabled={busy || !!file}
      aria-haspopup="dialog"
      onClick={openSettings}
    >
      <Icon name="settings" size={16} />
      录音与导入设置
    </button>
  )
  return (
    <section
      className="capture-studio"
      aria-label={selected === 'microphone' ? '录制音频' : '导入音频'}
    >
      {actions ? createPortal(settingsButton, actions) : settingsButton}
      <div className="capture-options">
        {file ? (
          <h2>导入音频</h2>
        ) : (
          <nav aria-label="添加方式" className="capture-modes">
            {[...modules].reverse().map((module) => (
              <button
                key={module.id}
                disabled={busy}
                aria-pressed={module.id === selected}
                onClick={() => {
                  feedback('')
                  setSelected(module.id)
                }}
              >
                <Icon name={module.id === 'microphone' ? 'mic' : 'import'} size={16} />
                {module.id === 'microphone' ? '麦克风录音' : '导入音频'}
              </button>
            ))}
          </nav>
        )}
        <div className="capture-destination">
          <div className="capture-target">
            <span>保存到</span>
            {snapshot.user ? (
              <select
                aria-label="保存到"
                aria-describedby="capture-policy"
                title={library === 'account' ? `账号文件 · ${snapshot.user.username}` : '仅本机'}
                value={library}
                disabled={busy || !!file}
                onChange={(event) => {
                  feedback('')
                  changeLibrary(event.target.value === 'local' ? 'local' : 'account')
                }}
              >
                <option value="account">账号文件 · {snapshot.user.username}</option>
                <option value="local">仅本机</option>
              </select>
            ) : (
              <strong>仅本机</strong>
            )}
          </div>
          <small id="capture-policy" className="capture-policy">
            {library === 'local'
              ? '不上传，共用此电脑账户的人可见'
              : !policy
                ? '自动上传状态待确认'
                : policy.auto[selected]
                  ? `${policy.paused || snapshot.offline ? '恢复后自动上传至' : '自动上传至'} ${snapshot.origin}`
                  : '手动上传'}
          </small>
        </div>
      </div>
      {!settings[selected].enabled ? (
        <div className="capture-blank">
          <Icon name={selected === 'microphone' ? 'mic' : 'import'} size={28} />
          <h2>{selected === 'microphone' ? '麦克风录音' : '音频导入'}已关闭</h2>
          <button disabled={busy} onClick={openSettings} aria-haspopup="dialog">
            前往设置开启
          </button>
        </div>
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
                  library === 'local'
                    ? '已导入本机'
                    : next.items[0]?.pendingUpload
                      ? '已导入账号文件，等待上传'
                      : '已导入账号文件',
                )
                saved()
              },
            )
          }
        />
      ) : (
        <div className="capture-blank">
          <span className="capture-file-icon">
            <Icon name="audio" size={31} />
          </span>
          <h2>从电脑导入录音</h2>
          <button disabled={busy} aria-label="选择 M4A 文件" onClick={chooseFile}>
            <Icon name="import" />
            选择 M4A 文件
          </button>
        </div>
      )}
    </section>
  )
}
