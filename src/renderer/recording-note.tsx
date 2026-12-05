import { useCallback, useEffect, useRef, useState } from 'react'
import type { UploadProgress, WorkerSubstage } from '../shared/ear.js'
import type { NoteState } from '../shared/recording-note.js'
import { activePollDelay, progressPollMode, recoveryPollDelays } from '../shared/recording-progress-poll.js'
import { AnalysisNote } from './analysis-note.js'
import { NoteEvidence } from './note-evidence.js'
import type { AutomaticNoteDetail } from '../shared/ear.js'

const analysis = { received: '尚未返回分析结果', transcripts_available: '已有转写，尚未返回分析结果', succeeded: '已完成',
  failed: '失败', blocked: '受阻', waiting_attribution: '等待确认归属', below_minimum: '录音未达到自动分析最低时长' }
const note: Record<NoteState, string> = { unavailable: '暂不可生成', ready: '可以生成', pending: '已提交，等待处理',
  queued: '排队中', running: '正在生成', retry_wait: '服务等待重试', waiting_attribution: '等待确认归属',
  succeeded: '已生成，可在「总结 → 分析笔记」查看', blocked: '生成受阻', failed: '生成失败',
  needs_review: '存在多条处理记录，待核对；请勿重复提交',
  submission_unknown: '未能确认提交结果，请刷新进度' }

const phases = { queued: '等待服务器处理', transcribing: '正在转写', analyzing: '正在分析', blocked: '处理受阻', failed: '处理失败', complete: '流程已结束' }
const substages: Record<WorkerSubstage, string> = { attribution: '正在进行说话人归属', asr_complete: '转写已完成，正在分析' }
const retryDelays = [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]

export function RecordingNote({ receipt, visible, close }: { receipt: string; visible: boolean; close: () => void }) {
  const [progress, setProgress] = useState<UploadProgress | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const lock = useRef(false)
  const [updated, setUpdated] = useState('')
  const [nextPoll, setNextPoll] = useState<number | null>(0)
  const retryCount = useRef(0)
  // Counts scheduled checks in the current recovery episode, across visibility changes.
  const recoveryCount = useRef(0)

  const refresh = useCallback(async (manual = false) => {
    if (lock.current || !visible || document.hidden) return
    if (manual) retryCount.current = recoveryCount.current = 0
    lock.current = true
    setBusy(true)
    try {
      const result = await window.ear.uploadProgress(receipt)
      if (result.ok) {
        retryCount.current = 0
        setProgress(result.value); setUpdated(new Date().toLocaleTimeString()); setMessage('')
        const mode = progressPollMode(result.value)
        if (mode !== 'recovery') recoveryCount.current = 0
        const delay = mode === 'recovery' ? recoveryPollDelays[recoveryCount.current++]
          : mode === 'active' ? activePollDelay : undefined
        setNextPoll(delay === undefined ? null : Date.now() + delay)
      } else {
        const retryable = result.error === 'connection' || result.error === 'progress_unavailable'
        const delay = !retryable ? undefined : recoveryCount.current > 0
          ? recoveryPollDelays[recoveryCount.current++] : retryDelays[retryCount.current++]
        setNextPoll(delay === undefined ? null : Date.now() + delay)
        setMessage(delay !== undefined ? '暂时查不到最新状态，将自动重试。'
          : result.error === 'not_found' ? '此服务未提供该回执的处理状态。' : '暂时查不到最新状态，请手动刷新。')
      }
    } catch { setNextPoll(null); setMessage('无法查询服务器，请手动刷新。') }
    finally { lock.current = false; setBusy(false) }
  }, [receipt, visible])
  const mode = progress && progressPollMode(progress)
  useEffect(() => {
    if (!visible || busy || nextPoll === null) return
    let timer: number | undefined
    const due = nextPoll
    function schedule() {
      window.clearTimeout(timer)
      if (!document.hidden) timer = window.setTimeout(() => void refresh(), Math.max(0, due - Date.now()))
    }
    schedule()
    document.addEventListener('visibilitychange', schedule)
    return () => { window.clearTimeout(timer); document.removeEventListener('visibilitychange', schedule) }
  }, [visible, busy, nextPoll, refresh])

  async function submitNote() {
    if (lock.current || progress?.manualNote?.status !== 'ready' || message) return
    lock.current = true
    setBusy(true)
    setMessage('')
    try {
        const result = await window.ear.requestRecordingNote(receipt)
        if (result.ok) {
          setProgress(current => current && { ...current, manualNote: result.value })
          // A user-submitted note starts a new read cycle, even on a settled receipt.
          retryCount.current = recoveryCount.current = 0
          setNextPoll(Date.now() + activePollDelay)
        } else {
          setProgress(null)
          setMessage(result.error === 'conflict' ? '当前状态已变化，请重新查看进度。' : '无法提交，请重新查看进度。')
        }
    } catch { setProgress(null); setMessage('请求未完成，请重新查看进度。') }
    finally { lock.current = false; setBusy(false) }
  }

  const processing = progress?.processing
  return <div className="recording-progress">
    <button type="button" disabled={busy} onClick={() => void refresh(true)}>刷新处理进度</button>
    <button type="button" onClick={close}>停止跟踪</button>
    {progress?.manualNote?.status === 'ready' && <button type="button" disabled={busy || !!message} onClick={() => void submitNote()}>生成录音笔记</button>}
    {progress?.manualNote?.status === 'ready' && <p className="muted">按此录音的转写生成一份笔记。</p>}
    <div role="status">
      {busy && !progress && <p>正在查询服务器…</p>}
      {message && <p>{message}</p>}
      {!processing && progress?.stage === 'received' && <p>服务器已收到录音，尚未确认开始转写。</p>}
      {processing && <div><strong>服务器：{processing.phase === 'analyzing' && processing.substage
        ? substages[processing.substage] : phases[processing.phase]}</strong>
        {processing.phase === 'transcribing' && processing.total !== undefined && processing.done !== undefined && <div>
          <progress aria-label="转写分段进度" max={processing.total} value={processing.done} />
          {' '}{processing.done} / {processing.total} 段（{Math.floor(100 * processing.done / processing.total)}%）
        </div>}</div>}
      {progress && <p>已入库转写 {progress.transcripts} 条</p>}
      {progress && <p>分析：{analysis[progress.stage]}{progress.analysisNotes !== null && ' · 分析产物 ' + progress.analysisNotes + ' 份'}</p>}
      {progress && <p>自动录音笔记：{progress.automaticNote ? '已生成' : '服务尚未确认生成'}</p>}
      {updated && <small>上次更新 {updated}{visible && !message && (mode === 'recovery'
        ? nextPoll !== null ? ' · 间隔检查是否恢复' : ' · 已暂停自动检查，可手动刷新'
        : mode === 'active' && nextPoll !== null ? ' · 每 15 秒刷新' : '')}</small>}
      {progress?.manualNote && <p>手动录音笔记：{note[progress.manualNote.status]}</p>}
    </div>
    {!message && progress?.automaticNote && <AutomaticNoteReadback key={progress.automaticNote.artifactId}
      receipt={receipt} artifactId={progress.automaticNote.artifactId} />}
  </div>
}

function AutomaticNoteReadback({ receipt, artifactId }: { receipt: string; artifactId: string }) {
  const [detail, setDetail] = useState<AutomaticNoteDetail | null>(null)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const lock = useRef(false)

  async function open() {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    setMessage('')
    try {
      const result = await window.ear.readAutomaticNote(receipt, artifactId)
      if (result.ok) setDetail(result.value)
      else setMessage('无法读取这条回执的自动录音笔记。请刷新进度后重试。')
    } catch { setMessage('暂时无法读取自动录音笔记，请稍后重试。') }
    finally { lock.current = false; setBusy(false) }
  }

  return <div>
    <button type="button" aria-expanded={detail !== null} disabled={busy}
      onClick={() => detail === null ? void open() : setDetail(null)}>
      {detail === null ? '查看自动录音笔记' : '收起自动录音笔记'}
    </button>
    {busy && <p role="status">正在读取自动录音笔记…</p>}
    {message && <p role="status">{message}</p>}
    {detail !== null && <div role="region" aria-label="自动录音笔记正文">
      <AnalysisNote text={detail.text} />
      <NoteEvidence artifact={artifactId} version={detail.citationVersion} receipt={receipt} count={detail.citationCount} />
    </div>}
  </div>
}
