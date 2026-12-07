import { useEffect, useRef, useState } from 'react'
import { confirmedMeetingCaptureEvent, maxMeetingChunkBytes, type ConfirmedMeetingCapture, type LocalMeeting, type MeetingBridge, type MeetingSource } from '../shared/meeting.js'
import { offlinePreview } from './offline-preview.js'
import './meeting-capture.css'

declare global {
  interface Window { earMeeting: MeetingBridge }
}

type Phase = 'idle' | 'starting' | 'recording' | 'saving'
type Problem = { status: string; message: string }
type Source = 'window' | 'monitor'
type Session = { stop(interrupted?: boolean): void }
type WindowConstraints = MediaTrackConstraints & { mandatory: { chromeMediaSource: 'desktop'; chromeMediaSourceId: string; maxFrameRate: number } }

function detail(error: unknown, fallback: string): string {
  if (error instanceof Error) {
    const message = error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
    if (/^[\u3400-\u9fff]/.test(message)) return message
  }
  return fallback
}

export function useMeetingCapture() {
  const [available, setAvailable] = useState(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const [startedAt, setStartedAt] = useState<string | null>(null)
  const [items, setItems] = useState<LocalMeeting[]>([])
  const [problem, setProblem] = useState<Problem | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [choosing, setChoosing] = useState(false)
  const [detectedId, setDetectedId] = useState<string | null>(null)
  const currentPhase = useRef<Phase>('idle')
  const current = useRef<Session | null>(null)

  function changePhase(next: Phase) {
    currentPhase.current = next
    setPhase(next)
  }

  function choose() {
    if (currentPhase.current === 'idle') setChoosing(true)
  }

  async function refresh() {
    const list = await window.earMeeting.list()
    setAvailable(list.available)
    setItems(list.items)
  }

  useEffect(() => {
    if (!offlinePreview && window.earMeeting) void refresh().catch(() => {})
  }, [])

  async function start(sourceId: string, systemAudio: boolean, microphone: boolean, candidateId?: string) {
    if (!available || currentPhase.current !== 'idle') return '已有录制正在进行，请结束后重试。'
    changePhase('starting')
    setDetectedId(candidateId ?? null)
    setChoosing(false)
    setProblem(null)
    setNotice(null)
    const tracks: MediaStreamTrack[] = []
    let audioContext: AudioContext | undefined
    let row: LocalMeeting | undefined
    let stage: 'selection' | 'display' | 'microphone' | 'write' = 'selection'
    function release() {
      tracks.forEach(track => track.stop())
      void audioContext?.close().catch(() => {})
    }

    try {
      if (!candidateId) await window.earMeeting.select(sourceId, systemAudio)
      stage = 'display'
      const windowVideo: WindowConstraints = { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxFrameRate: 15 } }
      const display = candidateId && !systemAudio ? await navigator.mediaDevices.getUserMedia({ video: windowVideo, audio: false })
        : await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 15 }, width: { ideal: 1920 }, height: { ideal: 1080 } },
          audio: systemAudio,
        })
      tracks.push(...display.getTracks())
      const [video] = display.getVideoTracks()
      const [system] = display.getAudioTracks()
      if (video?.readyState !== 'live') throw new Error('所选画面不可用，请重新选择窗口或屏幕。')
      if (systemAudio && system?.readyState !== 'live') throw new Error(candidateId
        ? '系统声音不可用，请在 macOS 系统设置中检查系统录音权限。'
        : '系统声音不可用。请检查系统录音权限，或关闭系统声音后重试。')
      if (!systemAudio) system?.stop()

      stage = 'microphone'
      const audio = systemAudio ? [system] : []
      if (microphone) {
        const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true }, video: false })
        tracks.push(...mic.getTracks())
        const [input] = mic.getAudioTracks()
        if (input?.readyState !== 'live') throw new Error('麦克风不可用。')
        audio.push(input)
      }

      stage = 'write'
      const stream = new MediaStream([video])
      if (audio.length === 2) {
        audioContext = new AudioContext()
        const mixed = audioContext.createMediaStreamDestination()
        for (const track of audio) audioContext.createMediaStreamSource(new MediaStream([track])).connect(mixed)
        tracks.push(...mixed.stream.getTracks())
        await audioContext.resume()
        stream.addTrack(mixed.stream.getAudioTracks()[0])
      } else if (audio[0]) stream.addTrack(audio[0])

      const mimeType = ['video/webm;codecs=vp8,opus', 'video/webm'].find(type => MediaRecorder.isTypeSupported(type))
      if (!mimeType) throw new Error('当前环境无法编码 WebM。')
      if (candidateId && (await window.earMeeting.automationStatus()).candidate?.id !== candidateId) {
        throw new Error('会议已结束或已关闭自动检测。')
      }
      const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 4_000_000, audioBitsPerSecond: 128_000 })
      const recording = row = await window.earMeeting.start(systemAudio, microphone)
      let writes = Promise.resolve()
      let queuedBytes = 0
      let interrupted = false
      let writeError = false

      function stop(failed = false) {
        interrupted ||= failed
        changePhase('saving')
        if (recorder.state !== 'inactive') recorder.stop()
        release()
      }

      recorder.ondataavailable = ({ data }) => {
        if (!data.size || writeError) return
        if (data.size > maxMeetingChunkBytes || queuedBytes + data.size > 2 * maxMeetingChunkBytes) {
          writeError = true
          stop(true)
          return
        }
        queuedBytes += data.size
        writes = writes.then(async () => {
          if (!writeError) await window.earMeeting.append(recording.id, await data.arrayBuffer())
        }).catch(() => {
          writeError = true
          stop(true)
        }).finally(() => { queuedBytes -= data.size })
      }
      recorder.onerror = () => stop(true)
      recorder.onstop = async () => {
        changePhase('saving')
        current.current = null
        release()
        try {
          await writes
          const saved = await window.earMeeting.finish(recording.id, !interrupted)
          if (!saved) setProblem({ status: '保存失败', message: '这段录制没有可保存的画面，请重新录制。' })
          else if (interrupted) setProblem({ status: '录制中断', message: '中断前已写入的部分保存在本机。' })
          else setNotice('会议录制已保存到本机。')
          await refresh()
        } catch (error) {
          setProblem({ status: '保存失败', message: detail(error, '无法完成保存，请检查本机存储空间。') })
        } finally {
          setDetectedId(null)
          setStartedAt(null)
          changePhase('idle')
        }
      }
      for (const track of [video, ...audio]) track.addEventListener('ended', () => {
        if (recorder.state !== 'inactive') stop(true)
      }, { once: true })
      if ([video, ...audio].some(track => track.readyState === 'ended')) throw new Error('所选来源已停止，请重新开始录制。')
      recorder.start(2000)
      current.current = { stop }
      setStartedAt(recording.startedAt)
      changePhase('recording')
    } catch (error) {
      release()
      if (row) await window.earMeeting.finish(row.id, false).catch(() => {})
      const denied = error instanceof DOMException && error.name === 'NotAllowedError'
      const fallback = stage === 'selection' ? '无法选择画面，请重新打开选择器。'
        : stage === 'display' ? '无法捕获画面，请检查系统的屏幕与系统录音权限。'
          : stage === 'microphone' ? '无法使用麦克风，请检查系统权限。' : '无法开始会议录制。'
      const message = detail(error, fallback)
      setProblem({ status: denied ? '需要权限' : '录制失败', message })
      setDetectedId(null)
      changePhase('idle')
      return message
    }
  }

  useEffect(() => {
    if (!available) return
    const confirmed = (event: Event) => {
      const { candidateId, sourceId, microphone, finish } = (event as CustomEvent<ConfirmedMeetingCapture>).detail
      event.preventDefault()
      void start(sourceId, true, microphone, candidateId).then(finish, () => finish('无法开始会议录制。'))
    }
    window.addEventListener(confirmedMeetingCaptureEvent, confirmed)
    return () => { window.removeEventListener(confirmedMeetingCaptureEvent, confirmed) }
  }, [available])

  return {
    available, phase, startedAt, problem, notice, items, choosing, start, detectedId,
    stopDetected() { if (currentPhase.current === 'recording') current.current?.stop() },
    cancel: () => setChoosing(false),
    toggle() {
      if (currentPhase.current === 'recording') current.current?.stop()
      else choose()
    },
    open(id: string) {
      setProblem(null)
      void window.earMeeting.open(id).catch(error => {
        setProblem({ status: '打开失败', message: detail(error, '无法播放这段会议录制。') })
      })
    },
  }
}

export function MeetingSourcePicker({ meeting }: { meeting: ReturnType<typeof useMeetingCapture> }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [source, setSource] = useState<Source>('window')
  const [sourceId, setSourceId] = useState('')
  const [sources, setSources] = useState<MeetingSource[] | null>(null)
  const [sourceError, setSourceError] = useState(false)
  const [systemAudio, setSystemAudio] = useState(false)
  const [microphone, setMicrophone] = useState(false)

  useEffect(() => {
    const node = dialog.current
    if (!meeting.choosing) {
      if (node?.open) node.close()
      return
    }
    if (node && !node.open) node.showModal()
    let cancelled = false
    setSources(null)
    setSourceError(false)
    setSourceId('')
    void window.earMeeting.sources().then(list => {
      if (!cancelled) setSources(list)
    }).catch(() => { if (!cancelled) setSourceError(true) })
    return () => { cancelled = true }
  }, [meeting.choosing])

  const choices = sources?.filter(item => item.id.startsWith(source === 'window' ? 'window:' : 'screen:'))
  return <dialog ref={dialog} className="connection-dialog meeting-picker" aria-labelledby="meeting-picker-title"
    onCancel={event => { event.preventDefault(); meeting.cancel() }}>
    <h2 id="meeting-picker-title">录制会议</h2>
    <fieldset>
      <legend>录制画面</legend>
      <label><input type="radio" name="meeting-source" checked={source === 'window'} onChange={() => { setSource('window'); setSourceId('') }} />窗口</label>
      <label><input type="radio" name="meeting-source" checked={source === 'monitor'} onChange={() => { setSource('monitor'); setSourceId('') }} />整块屏幕</label>
    </fieldset>
    <select aria-label={source === 'window' ? '选择窗口' : '选择屏幕'} value={sourceId}
      disabled={!choices?.length} onChange={event => setSourceId(event.target.value)}>
      <option value="">{sourceError ? '无法读取画面' : !sources ? '正在读取…'
        : !choices?.length ? '暂无可选画面' : source === 'window' ? '选择窗口' : '选择屏幕'}</option>
      {choices?.map(item => <option key={item.id} value={item.id}>{item.name || (source === 'window' ? '未命名窗口' : '屏幕')}</option>)}
    </select>
    {(sourceError || choices?.length === 0) && <p className="meeting-picker-hint">请检查 macOS 屏幕录制权限，再重新选择。</p>}
    <fieldset>
      <legend>同时录音</legend>
      <label><input type="checkbox" checked={systemAudio} onChange={event => setSystemAudio(event.target.checked)} />系统声音</label>
      <label><input type="checkbox" checked={microphone} onChange={event => setMicrophone(event.target.checked)} />麦克风</label>
    </fieldset>
    {systemAudio && <p className="meeting-picker-hint">系统声音包含其他应用正在播放的声音。</p>}
    <div className="dialog-actions meeting-picker-actions">
      <button type="button" onClick={meeting.cancel}>取消</button>
      <button type="button" className="primary" disabled={!sourceId}
        onClick={() => { void meeting.start(sourceId, systemAudio, microphone) }}>开始录制</button>
    </div>
  </dialog>
}
