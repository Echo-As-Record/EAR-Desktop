import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react'
import workletUrl from './recording-worklet.js?url&no-inline'
import { maxSamples, sampleRate, type CloudState, type LocalRecording, type RecordingBridge, type RecordingList } from '../shared/recording.js'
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

type Phase = 'idle' | 'starting' | 'recording' | 'saving'
type RecordingProblem = { status: string; message: string }
export interface MicrophoneStatus {
  phase: Phase
  available: boolean | null
  uploadAvailable: boolean
  problem: RecordingProblem | null
}
export interface MicrophoneControl { toggle(): void }

export function RecordingPanel({ onOriginal, visible, observe, control, onStatus, onOverview, uploadToken, onUploadToken, subject }: {
  visible: boolean
  onOriginal: (id: string) => void
  observe: boolean
  control: Ref<MicrophoneControl>
  onStatus: (status: MicrophoneStatus) => void
  onOverview: () => void
  uploadToken: string
  onUploadToken: (token: string) => void
  subject: string | null
}) {
  const [cloud, setCloud] = useState<CloudState | null | undefined>()
  const [cloudError, setCloudError] = useState('')
  const [copiedCloudId, setCopiedCloudId] = useState(false)
  const [busy, setBusy] = useState(false)
  const generation = useRef(0)
  useEffect(() => {
    const current = ++generation.current
    setCloud(undefined)
    setCloudError('')
    setBusy(false)
    if (!visible || !subject || offlinePreview) return
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      const state = await window.earRecording.cloudStatus().catch(() => null)
      if (current !== generation.current) return
      setCloud(state)
      timer = setTimeout(refresh, 2000)
    }
    void refresh()
    return () => { generation.current++; clearTimeout(timer) }
  }, [subject, visible])

  useEffect(() => { setCopiedCloudId(false) }, [cloud?.endpointId, subject, visible])

  async function copyCloudId() {
    const current = generation.current
    const copied = await window.earRecording.cloudCopyId().catch(() => false)
    if (current === generation.current) setCopiedCloudId(copied)
  }

  async function transfer(id?: string, resend = false) {
    const current = generation.current
    setBusy(true)
    setCloudError('')
    try {
      if (id && resend) await window.earRecording.cloudResend(id)
      else if (id) await window.earRecording.cloudSend(id)
      else await window.earRecording.cloudPair()
    } catch (error) {
      if (current === generation.current) setCloudError(detail(error, '无法连接 EarLink，请检查网络和本机录音后重试。'))
    } finally {
      if (resend) await refresh()
      if (current === generation.current) {
        const state = await window.earRecording.cloudStatus().catch(() => undefined)
        if (current === generation.current) {
          if (state !== undefined) setCloud(state)
          setBusy(false)
        }
      }
    }
  }
  const resendToCloud = (id: string) => transfer(id, true)
  const tasks = new Map(cloud?.tasks.map(task => [task.id, task]))
  const labels = { queued: '等待发送', retry: '连接中断，将自动重试', blocked: '发送受阻，请核对文件与权限',
    accepted: '云端已收件', dispatched: '云端已分发', rejected: '云端已拒收' }
  const [followed, setFollowed] = useState<string | null>(null)
  useEffect(() => { setFollowed(null) }, [subject])
  const [list, setList] = useState<RecordingList | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const currentPhase = useRef<Phase>('idle')
  const [elapsed, setElapsed] = useState(0)
  const [waveform, setWaveform] = useState<number[]>([])
  const [importError, setImportError] = useState<string | null>(null)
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

  async function removeLocal(id: string) {
    const current = generation.current
    setBusy(true)
    setUploadError(null)
    try {
      const deleted = await window.earRecording.deleteLocal(id)
      if (deleted) setFollowed(previous => previous === id ? null : previous)
    } catch (cause) {
      setUploadError(detail(cause, '无法删除本机录音。'))
    } finally {
      await refresh()
      if (current === generation.current) setBusy(false)
    }
  }

  async function importM4a() {
    setImportError(null)
    setImporting(true)
    try { if (await window.earRecording.importM4a()) await refresh() }
    catch (cause) { setImportError(detail(cause, '无法导入这段录音。')) }
    finally { setImporting(false) }
  }

  const error = problem?.message ?? importError ?? uploadError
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
        {!offlinePreview && <section className="cloud-transfer">
          <strong>EarLink · 云端传输</strong>
          {!subject ? <p>登录账号后即可配对并发送本机录音。</p>
            : cloud?.unreadable ? <p role="alert">本机云端队列读取失败，已暂停上传。请检查存储并重新登录。</p>
            : cloud === null ? <p>无法打开传输队列，请检查 EarLink 安装和本机存储。</p>
            : cloud && <>
              <p>{cloud.revoked ? '设备授权失效，传输已暂停。' : cloud.paired
                ? '已配对。仅发送你选择的录音，断线后自动补传。收件后仍需等待云端处理。'
                : '将这台电脑配对到当前账号。配对不会自动发送录音。'}</p>
              <button disabled={busy || cloud.pairing || !!cloud.sending} onClick={() => void transfer()}>
                {cloud.pairing ? '正在配对…' : cloud.paired ? '更新配对' : '配对这台电脑'}
              </button>
              {cloud.endpointId && <div className="cloud-device-id">
                <details open={cloud.needsRelayApproval}>
                  <summary>云端传输设备 ID</summary>
                  <code>{cloud.endpointId}</code>
                </details>
                <div className="connection-actions">
                  <button type="button" onClick={() => void copyCloudId()}>{copiedCloudId ? '已复制传输 ID' : '复制传输设备 ID'}</button>
                  {cloud.needsRelayApproval && <button type="button" onClick={() => void window.earLink.openRelayAdmin().catch(() => {})}>
                    打开中继审批页
                  </button>}
                </div>
              </div>}
            </>}
          {cloudError && <p role="alert" className="error">{cloudError}</p>}
        </section>}
        {offlinePreview ? <p className="muted recording-message">录音和上传均为模拟，关闭预览后清空。</p>
          : list.uploadConfigured ? <div className="recording-auth">
          <strong>旧版 HTTPS</strong><label htmlFor="upload-token">上传令牌</label>
          <input id="upload-token" type="password" value={uploadToken} autoComplete="off" spellCheck={false}
            onChange={event => onUploadToken(event.target.value)} />
          <details><summary>本机设备 ID</summary><code>{list.deviceId}</code></details>
        </div> : null}
        <h3 className="recent-recordings">最近录音</h3>
        {list.items.length === 0 && <p className="muted recording-message">暂无本机录音。</p>}
        {list.items.length > 0 && <ul className="recording-list">
          {list.items.map(item => {
            const task = tasks.get(item.id)
            return <li key={item.id}>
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
              {task && <span role="status">{cloud?.sending === item.id ? '正在发送…' : labels[task.state]}</span>}
              {task?.receipt && task.state !== 'rejected' &&
                <button onClick={() => onOriginal(task.receipt!)}>查看原件与进度</button>}
              {task?.receipt && <details><summary>云端收件回执</summary><code>{task.receipt}</code></details>}
              {item.state === 'saved' && cloud?.paired && (!task || task.state === 'blocked') &&
                <button className="primary" disabled={busy || !!uploading} onClick={() => void transfer(item.id)}>
                  {task ? '重新发送' : '发送到云端'}
                </button>}
              {cloud?.paired && item.state === 'saved' && task && ['accepted', 'dispatched', 'rejected'].includes(task.state) &&
                <button type="button" disabled={busy || !!uploading} onClick={() => void resendToCloud(item.id)}>重新作为新材料发送</button>}
              {!offlinePreview && !uploading && cloud?.sending !== item.id && (!task || !['queued', 'retry'].includes(task.state)) &&
                <button type="button" disabled={busy || !!uploading} onClick={() => void removeLocal(item.id)}>删除本机记录</button>}
              {!cloud?.unreadable && !task && item.state === 'saved' && (offlinePreview || list.uploadConfigured) && <button type="button" className="primary"
                disabled={busy || (!!subject && cloud === undefined && !offlinePreview) || uploading !== null || (!offlinePreview && !uploadToken.trim())} onClick={() => void upload(item.id)}>
                {uploading === item.id ? '上传中…' : offlinePreview ? '模拟上传' : '上传'}
              </button>}
            </div>
            {!offlinePreview && item.state === 'uploaded' && item.recordId && subject && followed === item.id &&
              <RecordingNote key={JSON.stringify([subject, item.recordId])} receipt={item.recordId}
                visible={visible} close={() => setFollowed(null)} />}
          </li>})}
        </ul>}
      </>}
    </div>
  </section>
}
