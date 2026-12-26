// A standalone AudioWorklet module, not a renderer or Node.js entry point.
export {}
declare class AudioWorkletProcessor {
  readonly port: MessagePort
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void
declare const currentFrame: number

class Mono16 extends AudioWorkletProcessor {
  private block = new Int16Array(1600)
  private length = 0
  private outstanding = 0
  private stopped = false
  private endFrame = 0

  constructor() {
    super()
    this.port.onmessage = ({ data }) => {
      if (data === 'ack') this.outstanding--
      if (data === 'stop' && !this.stopped) {
        this.flush()
        this.stopped = true
        this.port.postMessage('stopped')
      }
    }
  }

  private flush() {
    if (!this.length) return
    // Limit buffering even when the renderer itself cannot drain its message queue.
    if (this.outstanding >= 20) {
      this.stopped = true
      this.port.postMessage('overflow')
      return
    }
    const chunk = this.block.slice(0, this.length)
    this.outstanding++
    this.port.postMessage({ chunk, endFrame: this.endFrame }, [chunk.buffer])
    this.length = 0
  }

  process(inputs: Float32Array[][]) {
    if (this.stopped) return false
    const channel = inputs[0]?.[0]
    if (channel) {
      if (this.length && this.endFrame !== currentFrame) this.flush()
      if (this.stopped) return false
      this.endFrame = currentFrame
      for (const sample of channel) {
        this.endFrame++
        this.block[this.length++] = Math.max(-32768, Math.min(32767, Math.round(sample * 32768)))
        if (this.length === this.block.length) this.flush()
        if (this.stopped) return false
      }
    }
    // Outputs are left silent, so microphone input never plays through the speakers.
    return true
  }
}

registerProcessor('ear-mono16', Mono16)
