import { expect, it, vi } from 'vitest'

it('工作线程保留采样帧位置，空档不填帧，关窗时不足 100ms 的末块先于停止确认', async () => {
  const messages: unknown[] = []
  const port = {
    onmessage: ({ data }: { data: string }) => {
      void data
    },
    postMessage: (data: unknown) => messages.push(data),
  }
  type Processor = { process: (input: Float32Array[][]) => boolean }
  let worker!: Processor
  vi.stubGlobal(
    'AudioWorkletProcessor',
    class {
      port = port
    },
  )
  vi.stubGlobal('registerProcessor', (_name: string, ctor: new () => Processor) => {
    worker = new ctor()
  })
  try {
    await import('../../src/ui/pcm.worklet')
    const frames = (start: number, n: number) => {
      vi.stubGlobal('currentFrame', start)
      worker.process([[new Float32Array(n)]])
    }
    frames(320, 1536)
    frames(1856, 128)
    frames(16000, 32)
    port.onmessage({ data: 'stop' })
    port.onmessage({ data: 'stop' })
    expect(messages).toEqual([
      { chunk: new Int16Array(1600), endFrame: 1920 },
      { chunk: new Int16Array(64), endFrame: 1984 },
      { chunk: new Int16Array(32), endFrame: 16032 },
      'stopped',
    ])
  } finally {
    vi.unstubAllGlobals()
  }
})
