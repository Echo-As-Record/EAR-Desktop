import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import workletUrl from './recording-worklet.js?url&no-inline'
import { maxSamples, sampleRate, type LocalRecording, type RecordingBridge, type RecordingList } from '../shared/recording.js'
import { CaptureBack } from './capture-overview.js'
import { Icon } from './icon.js'
import { RecordingNote } from './recording-note.js'
import { offlinePreview, previewRecordings } from './offline-preview.js'

declare global {
  interface Window { earRecording: RecordingBridge }
}

const waveBars = 36

async function capture(onEnded: () => void) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 }, video: false })
  let context: AudioContext | undefined
  let opened = false
  try {
    const audio = context = new AudioContext({ sampleRate })
    await audio.audioWorklet.addModule(workletUrl)
    const input = audio.createMediaStreamSource(stream)
    const node = new AudioWorkletNode(audio, 'ear-pcm-capture', {
      channelCount: 1, channelCountMode: 'explicit', numberOfOutputs: 0,
    })
    await audio.resume()
    await window.earRecording.start()
    opened = true
    let writes = Promise.resolve()
    let failure: unknown
    let samples = 0
    let flush: (() => void) | undefined
    node.port.onmessage = event => {
      if (event.data === 'flushed') {
        flush?.()
        return
      }
      if (!(event.data instanceof ArrayBuffer) || failure || samples >= maxSamples) return
      const remaining = (maxSamples - samples) * 2
      const data = event.data.byteLength > remaining ? event.data.slice(0, remaining) : event.data
      samples += data.byteLength / 2
      writes = writes.then(async () => {
        if (!failure) await window.earRecording.append(data)
      }).catch(error => {
        failure = error
        onEnded()
      })
      if (samples >= maxSamples) onEnded()
    }
    for (const track of stream.getTracks()) track.addEventListener('ended', onEnded)
    const analyser = audio.createAnalyser()
    analyser.fftSize = 1024
    const waveform = new Float32Array(analyser.fftSize)
    input.connect(node)
    input.connect(analyser)

    return {
      readWaveform() {
        analyser.getFloatTimeDomainData(waveform)
        const binSize = Math.floor(waveform.length / waveBars)
        return Array.from({ length: waveBars }, (_, index) => {
          let peak = 0
          for (let sample = index * binSize; sample < (index + 1) * binSize; sample++) {
            peak = Math.max(peak, Math.abs(waveform[sample]))
          }
          return Math.min(1, peak * 3)
        })
      },
      async stop() {
        await new Promise<void>(resolve => {
          const timer = window.setTimeout(resolve, 600)
          flush = () => { window.clearTimeout(timer); resolve() }
          node.port.postMessage('stop')
        })
        input.disconnect()
        node.port.close()
        for (const track of stream.getTracks()) track.stop()
        await audio.close().catch(() => {})
        await writes
        await window.earRecording.finish()
        if (failure) throw new Error('录音写入中断，已写入的部分已保留。')
      },
    }
  } catch (error) {
    for (const track of stream.getTracks()) track.stop()
    await context?.close().catch(() => {})
    if (opened) await window.earRecording.finish().catch(() => {})
    throw error
  }
}

function simulateCapture(save: (item: LocalRecording) => void) {
  const startedAt = new Date().toISOString()
  const start = performance.now()
  return {
    readWaveform() {
      const phase = (performance.now() - start) / 160
      return Array.from({ length: waveBars }, (_, index) =>
        0.1 + Math.abs(Math.sin(index * 0.43 - phase) * Math.cos(index * 0.19 + phase)) * 0.85)
    },
    async stop() {
      save({ id: crypto.randomUUID(), startedAt, durationMs: Math.round(performance.now() - start), state: 'saved' })
    },
  }
}

export function displayDuration(seconds: number): string {
  return [Math.floor(seconds / 60), seconds % 60].map(value => String(value).padStart(2, '0')).join(':')
}

function detail(error: unknown, fallback: string): string {
  if (error instanceof DOMException && error.name === 'NotAllowedError') return '麦克风权限未开启，请在系统设置中允许。'
  if (error instanceof DOMException && error.name === 'NotFoundError') return '找不到可以录音的麦克风。'
  if (error instanceof Error) {
    const message = error.message.replace(/^Error invoking remote method '[^']+': Error: /, '')
    if (/^[\u3400-\u9fff]/.test(message)) return message
  }
  return fallback
}

const stateLabel = { incomplete: '未完成 · 原音已保留', saved: '本机已保存', 'upload-unconfirmed': '收件待确认', uploaded: '已上传' }
const previewStateLabel = { ...stateLabel, incomplete: '示例未完成', saved: '示例待上传', uploaded: '模拟已上传' }
const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

export function RecordingPanel({ visible, uploadToken, onUploadToken, onRecording, subject }: {
type Phase = 'idle' | 'starting' | 'recording' | 'saving'
type RecordingProblem = { status: string; message: string }
export interface MicrophoneStatus {
  phase: Phase
  available: boolean | null
  uploadAvailable: boolean
  problem: RecordingProblem | null
}
export interface MicrophoneControl { toggle(): void }

export function RecordingPanel({ visible, observe, control, onStatus, onOverview, uploadToken, onUploadToken }: {
  visible: boolean
  observe: boolean
  control: Ref<MicrophoneControl>
  onStatus: (status: MicrophoneStatus) => void
  onOverview: () => void
  uploadToken: string
  onUploadToken: (token: string) => void
  subject: string | null
  onRecording: (recording: boolean) => void
}) {
  const [followed, setFollowed] = useState<string | null>(null)
  useEffect(() => { setFollowed(null) }, [subject])
  const [list, setList] = useState<RecordingList | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const currentPhase = useRef<Phase>('idle')
  const [elapsed, setElapsed] = useState(0)
  const [waveform, setWaveform] = useState<number[]>([])
  const [error, setError] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  const [problem, setProblem] = useState<RecordingProblem | null>(null)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [uploading, setUploading] = useState<string | null>(null)
  const demoItems = useRef<LocalRecording[] | null>(null)
  const current = useRef<Awaited<ReturnType<typeof capture>> | null>(null)
  const available = list?.available ?? null
  const uploadAvailable = available === true && list?.uploadConfigured === true

  function changePhase(next: Phase) {
    currentPhase.current = next
    setPhase(next)
  }

  async function refresh() {
    if (offlinePreview) {
      demoItems.current ??= previewRecordings()
      setList({ available: true, uploadConfigured: false, deviceId: '', items: demoItems.current })
      return
    }
    try {
      setList(await window.earRecording.list())
      setProblem(previous => previous?.status === '读取失败' ? null : previous)
    } catch {
      setProblem({ status: '读取失败', message: '无法读取本机录音目录。' })
    }
  }

  useEffect(() => { if (observe) void refresh() }, [observe, visible])
  useEffect(() => { onStatus({ phase, available, uploadAvailable, problem }) }, [phase, available, uploadAvailable, problem, onStatus])
  useImperativeHandle(control, () => ({ toggle }))
  useEffect(() => {
    if (phase !== 'recording') return
    const start = performance.now()
    const timer = window.setInterval(() => setElapsed(Math.floor((performance.now() - start) / 1000)), 250)
    return () => window.clearInterval(timer)
  }, [phase])

  useEffect(() => {
    if (!visible || phase !== 'recording') return
    const timer = window.setInterval(() => {
      if (current.current) setWaveform(current.current.readWaveform())
    }, 80)
    return () => window.clearInterval(timer)
  }, [phase, visible])

  async function start() {
    if (currentPhase.current !== 'idle' || !available) return
    setProblem(null)
    changePhase('starting')
    setElapsed(0)
    setWaveform([])
    let ended = false
    let session: Awaited<ReturnType<typeof capture>> | undefined
    try {
      session = offlinePreview
        ? simulateCapture(item => { demoItems.current = [item, ...(demoItems.current ?? [])] })
        : await capture(() => {
          ended = true
          if (session && current.current === session) void stop()
        })
      current.current = session
      changePhase('recording')
      if (ended) void stop()
    } catch (cause) {
      const status = cause instanceof DOMException && cause.name === 'NotAllowedError' ? '需要权限' : '录音失败'
      setProblem({ status, message: detail(cause, '无法开始录音。') })
      changePhase('idle')
    }
  }

  async function stop() {
    const session = current.current
    if (currentPhase.current !== 'recording' || !session) return
    current.current = null
    changePhase('saving')
    try { await session.stop() }
    catch (cause) { setProblem({ status: '保存失败', message: detail(cause, '保存录音失败，已写入的音频仍保存在本机。') }) }
    finally {
      await refresh()
      changePhase('idle')
    }
  }

  function toggle() {
    if (currentPhase.current === 'recording') void stop()
    else if (currentPhase.current === 'idle') void start()
  }

  async function upload(id: string) {
    if (offlinePreview) {
      demoItems.current = demoItems.current?.map(item => item.id === id ? { ...item, state: 'uploaded' } : item) ?? null
      await refresh()
      return
    }
    setUploadError(null)
    setUploading(id)
    try { await window.earRecording.upload(id, uploadToken) }
    catch (cause) { setUploadError(detail(cause, '上传失败，录音仍保存在本机。')) }
    finally {
      await refresh()
      setUploading(null)
    }
  }

  async function importM4a() {
    setError(null)
    setImporting(true)
    try { if (await window.earRecording.importM4a()) await refresh() }
    catch (cause) { setError(detail(cause, '无法导入这段录音。')) }
    finally { setImporting(false) }
  }

  const error = problem?.message ?? uploadError
  return <section id="recording-panel" className="recording-panel" hidden={!visible} aria-labelledby="recording-heading">
    <div className="desktop-pane">
      <header className="capture-detail-heading">
        <CaptureBack onOverview={onOverview} />
        <h2 id="recording-heading" className="page-title" tabIndex={-1}>桌面麦克风</h2>
      </header>
      {list?.available && <div className="recording-card">
        <div className="recording-heading">
          <div>
            <p className="recording-elapsed">{displayDuration(phase === 'recording' ? elapsed : 0)}</p>
            <p className={phase === 'recording' ? 'recording-status' : 'muted'}>
              {phase === 'recording' ? (offlinePreview ? '模拟录音中' : '正在录音')
                : phase === 'saving' ? '正在保存录音' : offlinePreview ? '模拟麦克风' : '系统默认麦克风'}
            </p>
          </div>
          <button type="button" className="recording-action" data-capturing={phase === 'recording'}
            disabled={phase === 'starting' || phase === 'saving'}
            onClick={toggle}>
            <span className="recording-action-icon"><Icon name={phase === 'recording' ? 'primitive-square' : 'mic'} /></span>
            <span>{phase === 'recording' ? '停止录音' : phase === 'starting' ? '正在启动…'
              : phase === 'saving' ? '正在保存…' : offlinePreview ? '模拟录音' : '开始录音'}</span>
          </button>
        </div>
        {phase === 'recording' && <svg className="recording-wave" viewBox="0 0 360 36" preserveAspectRatio="none" aria-hidden="true">
          {Array.from({ length: waveBars }, (_, index) => {
            const height = Math.max(3, (waveform[index] ?? 0) * 32)
            return <rect key={index} x={index * 10 + 2} y={(36 - height) / 2} width="5" height={height} rx="2" />
          })}
        </svg>}
      </div>}
      {error && <p className="error recording-message" role="alert">{error}</p>}
      {list && !list.available && <p className="muted recording-message">{list.encoderMissing ? 'Windows 录音需要 FFmpeg。安装后请重启 EAR Desktop。' : '此平台暂不支持录音。'}</p>}
      {list && <>
        {!offlinePreview && <button type="button" disabled={importing} onClick={() => void importM4a()}>
          {importing ? '正在导入…' : '导入 M4A'}
        </button>}
        {offlinePreview ? <p className="muted recording-message">录音和上传均为模拟，关闭预览后清空。</p>
          : list.uploadConfigured ? <div className="recording-auth">
          <label htmlFor="upload-token">上传令牌</label>
          <input id="upload-token" type="password" value={uploadToken} autoComplete="off" spellCheck={false}
            onChange={event => onUploadToken(event.target.value)} />
          <details><summary>本机设备 ID</summary><code>{list.deviceId}</code></details>
        </div> : <p className="muted recording-message">尚未配置上传服务，录音会保存在本机。</p>}
        <h3 className="recent-recordings">最近录音</h3>
        {list.items.length === 0 && <p className="muted recording-message">暂无本机录音。</p>}
        {list.items.length > 0 && <ul className="recording-list">
          {list.items.map(item => <li key={item.id}>
            <div>
              {item.filename && <div className="recording-filename">{item.filename}</div>}
              {item.timeSource === 'embedded' && '封装时间：'}
              {item.timeSource === 'import-time-fallback' && '导入时间（缺少封装时间）：'}
              <time dateTime={item.startedAt}>{dateTime.format(new Date(item.startedAt))}</time>
              {item.durationMs > 0 && <span className="recording-length">{displayDuration(Math.floor(item.durationMs / 1000))}</span>}
            </div>
            <div className="recording-controls">
              <span className={item.state === 'uploaded' ? 'upload-complete' : 'muted'}>{(offlinePreview ? previewStateLabel : stateLabel)[item.state]}</span>
              {item.state === 'upload-unconfirmed' && uploading !== item.id && <span className="muted">
                录音仍在本机。请先核实接收端是否已收件，勿重复上传。
              </span>}
              {!offlinePreview && item.state === 'uploaded' && item.recordId && <details>
                <summary>收件回执</summary><code>{item.recordId}</code>
              </details>}
              {!offlinePreview && item.state === 'uploaded' && item.recordId && subject && followed !== item.id &&
                <button type="button" onClick={() => setFollowed(item.id)}>查看处理进度</button>}
              {item.state === 'saved' && (offlinePreview || list.uploadConfigured) && <button type="button" className="primary"
                disabled={uploading !== null || (!offlinePreview && !uploadToken.trim())} onClick={() => void upload(item.id)}>
                {uploading === item.id ? '上传中…' : offlinePreview ? '模拟上传' : '上传'}
              </button>}
            </div>
            {!offlinePreview && item.state === 'uploaded' && item.recordId && subject && followed === item.id &&
              <RecordingNote key={JSON.stringify([subject, item.recordId])} receipt={item.recordId}
                visible={visible} close={() => setFollowed(null)} />}
          </li>)}
        </ul>}
      </>}
    </div>
  </section>
}
