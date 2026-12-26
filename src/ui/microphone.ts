import type { Library, Reply, Snapshot } from '../contracts/desktop'
import workletUrl from './pcm.worklet.ts?worker&url'

type MicView = { phase: 'starting' | 'running' | 'saving'; seconds: number; level: number }
const release = (stream?: MediaStream) => stream?.getTracks().forEach((track) => track.stop())

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

export class Microphone {
  private stream?: MediaStream
  private context?: AudioContext
  private processor?: AudioWorkletNode
  private readonly ending = signal()
  private readonly flushed = signal()
  private stopping = false
  private error = ''
  private frames = 0
  private writes = Promise.resolve()
  private failedWrite = false

  constructor(private readonly view: (status: MicView) => void) {}

  private readonly visibility = () => {
    if (document.hidden) this.stop('窗口已隐藏，录音已停止。')
  }

  stop(reason = '') {
    if (this.stopping) return
    this.stopping = true
    this.error = reason
    this.view({ phase: 'saving', seconds: this.frames / 16000, level: 0 })
    this.processor?.port.postMessage('stop')
    release(this.stream)
    this.ending.resolve()
  }

  private async start(task: string) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false })
    if (this.stopping) {
      release(stream)
      return
    }
    this.stream = stream
    const track = stream.getAudioTracks()[0]
    if (!track || track.readyState !== 'live') throw new Error()
    track.onended = () => this.stop('麦克风已断开，录音已停止。')
    track.onmute = () => this.stop('麦克风输入中断，录音已停止。')
    const context = new AudioContext({ sampleRate: 16000 })
    this.context = context
    if (context.sampleRate !== 16000) throw new Error()
    await context.audioWorklet.addModule(workletUrl)
    if (this.stopping) return
    await context.resume()
    if (this.stopping) return
    context.onstatechange = () => {
      if (context.state !== 'running') this.stop('音频设备中断，录音已停止。')
    }
    // Anchor the audio graph once. Worklet frame positions, not main-process
    // arrival times, carry the sample clock across IPC and slow disk writes.
    const epoch = Date.now() - context.currentTime * 1000
    const processor = new AudioWorkletNode(context, 'ear-mono16', {
      channelCount: 1,
      channelCountMode: 'explicit',
    })
    this.processor = processor
    processor.onprocessorerror = () => this.stop('音频采集异常，录音已停止。')
    processor.port.onmessage = ({ data }) => {
      if (data === 'stopped' || data === 'overflow') {
        if (data === 'overflow') this.stop('本地写入积压，已停止录音。请检查磁盘。')
        this.flushed.resolve()
        return
      }
      const { chunk, endFrame } = data ?? {}
      if (
        !(chunk instanceof Int16Array) ||
        !chunk.length ||
        chunk.length > 16000 ||
        !Number.isSafeInteger(endFrame) ||
        endFrame < chunk.length
      ) {
        this.stop('音频数据异常，录音已停止。')
        return
      }
      const capturedAt = Math.round(epoch + endFrame / 16)
      this.frames += chunk.length
      if (!this.stopping) {
        let peak = 0
        for (const s of chunk) peak = Math.max(peak, Math.abs(s))
        this.view({ phase: 'running', seconds: this.frames / 16000, level: peak / 32768 })
      }
      this.writes = this.writes.then(async () => {
        if (this.failedWrite) return
        try {
          const result = await window.ear.micWrite(task, chunk, capturedAt)
          if (result.ok) {
            processor.port.postMessage('ack')
            return
          }
          this.error = result.error
        } catch {
          this.error = '无法写入录音，请检查本地存储。'
        }
        this.failedWrite = true
        this.stop(this.error)
      })
    }
    context.createMediaStreamSource(stream).connect(processor).connect(context.destination)
    this.view({ phase: 'running', seconds: 0, level: 0 })
  }

  async record(library: Library): Promise<Reply<Snapshot>> {
    this.view({ phase: 'starting', seconds: 0, level: 0 })
    document.addEventListener('visibilitychange', this.visibility)
    let task: string
    try {
      const begun = await window.ear.micBegin(library)
      if (!begun.ok) return begun
      task = begun.value
      if (!this.stopping) {
        void this.start(task).catch((error: unknown) => {
          this.stop(
            error instanceof DOMException && error.name === 'NotAllowedError'
              ? '麦克风权限未获批准，请检查系统权限。'
              : '无法启动麦克风，请检查输入设备和系统权限。',
          )
        })
      }
      await this.ending.promise
      if (this.processor) {
        const timer = setTimeout(() => {
          this.error ||= '末尾音频未能完整读取，请检查已保存片段。'
          this.flushed.resolve()
        }, 1000)
        await this.flushed.promise
        clearTimeout(timer)
      }
    } finally {
      document.removeEventListener('visibilitychange', this.visibility)
      release(this.stream)
      this.processor?.port.close()
      this.processor?.disconnect()
      await this.context?.close().catch(() => undefined)
    }
    await this.writes
    const result = await window.ear.micStop(task, !!this.error || !this.frames)
    if (!result.ok)
      return {
        ...result,
        error: `录音保存未完成：${result.error} 请保留录音暂存并检查已保存的分段。${this.error && this.error !== result.error ? ' ' + this.error : ''}`,
      }
    if (this.error) return { ok: false, code: 'capture', error: this.error }
    if (!this.frames) return { ok: false, code: 'capture', error: '未收到音频，未保存录音。' }
    return result
  }
}

export type { MicView }
