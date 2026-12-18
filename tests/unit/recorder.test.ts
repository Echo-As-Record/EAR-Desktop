import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import type { AudioArtifact } from '../../src/contracts/capture'
import { WavRecorder } from '../../src/infrastructure/audio/recorder'

const task = '01941f29-7c00-7a31-8d92-34a6d38c1e71'
const start = Date.parse('2026-01-01T00:00:00Z')
const segmentFrames = 16000 * 60 * 5
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ear-wav-'))
})
afterEach(() => {
  if (dirname(resolve(root)) === resolve(tmpdir()) && basename(root).startsWith('ear-wav-'))
    rmSync(root, { recursive: true, force: true })
})

it('封段前就流式写入，按首块追溯起点，以 PCM 帧而非停止时刻计时', async () => {
  let time = start + 1
  const files: AudioArtifact[] = []
  let wav = Buffer.alloc(0)
  const recorder = new WavRecorder(
    root,
    task,
    5,
    async (file) => {
      files.push(file)
      wav = readFileSync(file.path)
    },
    () => time,
  )
  const samples = new Int16Array(18)
  samples.set([111, -32768, 32767, -1, 0])
  await recorder.write(samples.subarray(1, 17))
  expect(statSync(join(root, task, `mic-${task}-1.wav`)).size).toBe(44 + 32)
  time += 20
  await recorder.write(new Int16Array([12]))
  time += 900
  await Promise.all([recorder.stop(), recorder.stop()])
  expect(files).toHaveLength(1)
  expect(files[0]).toMatchObject({
    taskId: task,
    collectorId: 'microphone',
    segment: 1,
    durationMs: 2,
    form: {
      startedAt: new Date(start).toISOString(),
      voiceRecorder: false,
      note: '',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    },
  })
  expect(wav.subarray(0, 44).toString('hex')).toBe(
    '524946464600000057415645666d74201000000001000100803e0000007d0000020010006461746122000000',
  )
  expect(wav.subarray(44, 52).toString('hex')).toBe('0080ff7fffff0000')
  expect(wav.readInt16LE(76)).toBe(12)
  expect(readdirSync(root)).toEqual([])
  await expect(recorder.write(samples)).rejects.toThrow()
})

it('跨越五分钟边界时准确拆分，不丢弃块内余帧', async () => {
  const outputs: AudioArtifact[] = []
  let end = start
  const recorder = new WavRecorder(
    root,
    task,
    5,
    async (file) => {
      outputs.push(file)
      const expected = file.segment === 1 ? segmentFrames : 16
      expect(statSync(file.path).size).toBe(44 + expected * 2)
      expect(basename(file.path)).toBe(`mic-${task}-${file.segment}.wav`)
    },
    () => end,
  )
  const tenSeconds = new Int16Array(160000)
  for (let i = 0; i < 29; i++) {
    end += 10000
    await recorder.write(tenSeconds)
  }
  end += 10001
  await recorder.write(new Int16Array(160016))
  await recorder.stop()
  expect(outputs.map((f) => [f.segment, f.durationMs, Date.parse(f.form.startedAt)])).toEqual([
    [1, 300000, start],
    [2, 1, start + 300000],
  ])
})

it('上段异步归档时继续写下一段；模拟 800ms 延迟不改变采样时间，停止等待归档', async () => {
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const outputs: AudioArtifact[] = []
  let wall = start + 300000
  const recorder = new WavRecorder(
    root,
    task,
    5,
    async (file) => {
      outputs.push(file)
      if (file.segment === 1) await blocked
    },
    () => wall,
  )
  await recorder.write(new Int16Array(segmentFrames), start + 300000)
  await vi.waitFor(() => expect(outputs).toHaveLength(1))
  wall += 900
  await recorder.write(new Int16Array(1600), start + 300100)
  expect(statSync(join(root, task, `mic-${task}-2.wav`)).size).toBe(44 + 3200)
  const stopped = recorder.stop()
  expect(outputs).toHaveLength(1)
  release()
  await stopped
  expect(outputs.map((f) => [f.segment, Date.parse(f.form.startedAt), f.durationMs])).toEqual([
    [1, start, 300000],
    [2, start + 300000, 100],
  ])
  expect(readdirSync(root)).toEqual([])
})

it('先前异步归档失败，后段仍封口且不重复交付，保留两份恢复说明', async () => {
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const publish = vi.fn(async () => {
    await blocked
    throw new Error('模拟磁盘故障')
  })
  const recorder = new WavRecorder(root, task, 5, publish)
  await recorder.write(new Int16Array(1600), start + 100)
  await recorder.write(new Int16Array(1600), start + 2100)
  const stopped = recorder.stop()
  release()
  await expect(stopped).rejects.toMatchObject({ code: 'storage-io' })
  expect(publish).toHaveBeenCalledOnce()
  for (const index of [1, 2]) {
    const path = join(root, task, `mic-${task}-${index}.wav`)
    expect(readFileSync(path).readUInt32LE(40)).toBe(3200)
    expect(existsSync(path + '.json')).toBe(true)
  }
})

it('明显断录时独立封段，不把无音频的空档纳入区间', async () => {
  let end = start + 100
  const starts: number[] = []
  const recorder = new WavRecorder(
    root,
    task,
    15,
    async (file) => {
      starts.push(Date.parse(file.form.startedAt))
    },
    () => end,
  )
  await recorder.write(new Int16Array(1600))
  end += 2000
  await recorder.write(new Int16Array(1600))
  await recorder.stop()
  expect(starts).toEqual([start, start + 2000])
})

it('停止时等待在途块，重复停止不重复交付；任务目录内未知文件不清理', async () => {
  const publish = vi.fn(async (file: AudioArtifact) => {
    writeFileSync(join(dirname(file.path), 'unrelated'), 'synthetic')
  })
  const recorder = new WavRecorder(root, task, 30, publish)
  const writing = recorder.write(new Int16Array(1600))
  await Promise.all([writing, recorder.stop(), recorder.stop()])
  expect(publish).toHaveBeenCalledTimes(1)
  expect(readdirSync(join(root, task))).toEqual(['unrelated'])
})

it('交付失败不删除唯一音频，不在停止重试时重复发布', async () => {
  const publish = vi.fn(async () => {
    throw new Error('synthetic-private-error')
  })
  const recorder = new WavRecorder(root, task, 5, publish, () => start + 1)
  await recorder.write(new Int16Array(16))
  await expect(recorder.stop()).rejects.toMatchObject({
    message: expect.not.stringContaining('synthetic-private-error'),
  })
  await expect(recorder.stop()).rejects.toThrow()
  expect(publish).toHaveBeenCalledTimes(1)
  const path = join(root, task, `mic-${task}-1.wav`)
  expect(readFileSync(path).readUInt32LE(40)).toBe(32)
  expect(JSON.parse(readFileSync(path + '.json', 'utf8'))).toMatchObject({
    taskId: task,
    segment: 1,
    sampleRate: 16000,
    offset: 44,
    startedAt: new Date(start).toISOString(),
  })
})

it('发布回调内被改动的文件及恢复说明均保留', async () => {
  const recorder = new WavRecorder(root, task, 5, async (file) => {
    writeFileSync(file.path, 'replaced')
  })
  await recorder.write(new Int16Array(16))
  await recorder.stop()
  const path = join(root, task, `mic-${task}-1.wav`)
  expect(readFileSync(path, 'utf8')).toBe('replaced')
  expect(existsSync(path + '.json')).toBe(true)
})

it('无采样停止时不创建空原件；拦截非法 ID、无效格式和分段长度', async () => {
  const publish = vi.fn(async () => {})
  for (const id of ['../data', task + '/', task.toUpperCase(), task.replace('-7a31', '-4a31')])
    expect(() => new WavRecorder(root, id, 5, publish)).toThrow()
  expect(() => new WavRecorder(root, task, 0 as 5, publish)).toThrow()
  await new WavRecorder(root, task, 5, publish).stop()
  for (const block of [new Int16Array(0), new Uint16Array(20), new Float32Array(10)]) {
    const recorder = new WavRecorder(root, task, 5, publish)
    await expect(recorder.write(block as Int16Array)).rejects.toThrow()
    await expect(recorder.stop()).rejects.toThrow()
  }
  expect(readdirSync(root)).toEqual([])
  expect(publish).not.toHaveBeenCalled()
})

it('已有任务目录或失败的写入不误删旧音频', async () => {
  mkdirSync(join(root, task))
  const path = join(root, task, `mic-${task}-1.wav`)
  writeFileSync(path, 'synthetic')
  const recorder = new WavRecorder(root, task, 5, async () => {})
  await expect(recorder.write(new Int16Array(160))).rejects.toThrow()
  await expect(recorder.stop()).rejects.toThrow()
  expect(existsSync(path)).toBe(true)
  expect(readFileSync(path, 'utf8')).toBe('synthetic')
})
