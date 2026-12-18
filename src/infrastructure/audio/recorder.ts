import { lstat, mkdir, open, rmdir, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import type { AudioArtifact } from '../../contracts/capture'
import { fileError, fingerprint } from '../storage/files'
import { StorageError, uuidPattern } from '../storage/identity'

const rate = 16_000
const headerSize = 44
const framesPerMs = rate / 1000
const gapMs = 500
const maxPending = 2

function wavHeader(frames: number) {
  const bytes = frames * 2
  const h = Buffer.alloc(headerSize)
  h.write('RIFF', 0)
  h.writeUInt32LE(36 + bytes, 4)
  h.write('WAVEfmt ', 8)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20) // linear PCM
  h.writeUInt16LE(1, 22) // mono
  h.writeUInt32LE(rate, 24)
  h.writeUInt32LE(rate * 2, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write('data', 36)
  h.writeUInt32LE(bytes, 40)
  return h
}

async function writeAll(file: FileHandle, bytes: Buffer, position: number) {
  for (let offset = 0; offset < bytes.length;) {
    const { bytesWritten } = await file.write(
      bytes,
      offset,
      bytes.length - offset,
      position + offset,
    )
    if (!bytesWritten) throw new StorageError('写入音频失败。')
    offset += bytesWritten
  }
}

type Segment = {
  index: number
  file: FileHandle
  path: string
  started: number
  timezone: string | null
  frames: number
}

/** One PCM write in flight, one sequential publisher, at most two detached segments. */
export class WavRecorder {
  private readonly limit: number
  private readonly directory: string
  private segment = 0
  private current: Segment | undefined
  private writing: Promise<void> | undefined
  private stopping: Promise<void> | undefined
  private sealing = Promise.resolve()
  private pending = 0
  private failure?: StorageError

  constructor(
    private readonly root: string,
    private readonly taskId: string,
    segmentMinutes: 5 | 15 | 30,
    private readonly publish: (artifact: AudioArtifact) => Promise<void>,
    private readonly now: () => number = Date.now,
  ) {
    if (
      typeof taskId !== 'string' ||
      !uuidPattern.test(taskId) ||
      ![5, 15, 30].includes(segmentMinutes)
    ) {
      throw new StorageError('录音任务或分段长度无效。')
    }
    this.limit = rate * 60 * segmentMinutes
    this.directory = join(root, taskId)
  }

  private async begin(started: number) {
    if (!this.segment) {
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      if (!(await lstat(this.root)).isDirectory()) throw new StorageError('录音暂存位置不可用。')
      // Never take over a previous task, even after a crash or an ID collision.
      await mkdir(this.directory, { mode: 0o700 })
    }
    const path = join(this.directory, `mic-${this.taskId}-${++this.segment}.wav`)
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || null
    // Write recovery instructions before PCM; after an interruption the RIFF lengths
    // may still be zero, while the payload on disk contains usable complete frames.
    const journal = await open(path + '.json', 'wx', 0o600)
    try {
      await journal.writeFile(
        JSON.stringify({
          taskId: this.taskId,
          segment: this.segment,
          startedAt: new Date(started).toISOString(),
          timezone,
          pcm: 's16le',
          channels: 1,
          sampleRate: rate,
          offset: headerSize,
          recovery: '先核对是否已入库。保留此文件，按第 44 字节偏移后的完整双字节帧重建 WAV 头。',
        }),
      )
      await journal.sync()
    } finally {
      await journal.close()
    }
    const file = await open(path, 'wx', 0o600)
    this.current = { file, path, started, timezone, frames: 0, index: this.segment }
    await writeAll(file, wavHeader(0), 0)
    return this.current
  }

  private async finish() {
    const part = this.current
    if (!part) return
    // Keep staging bounded under sustained backpressure. The ordinary rollover
    // never waits on hashing or copying the previous segment.
    if (this.pending >= maxPending) await this.sealing
    this.current = undefined
    this.pending++
    this.sealing = this.sealing
      .then(() => this.seal(part))
      .catch((error) => {
        this.failure ??= fileError(error)
      })
      .finally(() => {
        this.pending--
      })
  }

  private async seal(part: Segment) {
    try {
      await writeAll(part.file, wavHeader(part.frames), 0)
      await part.file.sync()
    } finally {
      await part.file.close()
    }
    // After a prior failure, finish the header but leave later audio staged
    // with its journal rather than publishing a misleading partial sequence.
    if (this.failure) return
    const key = fingerprint(part.path).key
    const journalKey = fingerprint(part.path + '.json').key
    await this.publish({
      collectorId: 'microphone',
      taskId: this.taskId,
      segment: part.index,
      path: part.path,
      durationMs: Math.ceil(part.frames / framesPerMs),
      form: {
        startedAt: new Date(part.started).toISOString(),
        timezone: part.timezone,
        note: '',
        voiceRecorder: false,
      },
    })
    // Publication has already succeeded; a cleanup failure must not cause a second submission.
    try {
      if (fingerprint(part.path).key !== key || fingerprint(part.path + '.json').key !== journalKey)
        return
      await unlink(part.path)
      await unlink(part.path + '.json')
    } catch {
      // Preserve uncertain files for manual inspection rather than retrying publication.
    }
  }

  private async append(samples: Int16Array, capturedAt: number) {
    if (!(samples instanceof Int16Array) || !samples.length)
      throw new StorageError('录音块应为非空 PCM16。')
    let started = capturedAt - Math.ceil(samples.length / framesPerMs)
    const part = this.current
    if (part && started - (part.started + part.frames / framesPerMs) > gapMs) await this.finish()
    // Fixed-size encoding buffer, even if a caller supplies a block spanning segments.
    const bytes = Buffer.allocUnsafe(Math.min(samples.length, 32768) * 2)
    for (let offset = 0; offset < samples.length;) {
      const current = this.current ?? (await this.begin(started))
      const count = Math.min(samples.length - offset, this.limit - current.frames, bytes.length / 2)
      for (let i = 0; i < count; i++) bytes.writeInt16LE(samples[offset + i]!, i * 2)
      await writeAll(current.file, bytes.subarray(0, count * 2), headerSize + current.frames * 2)
      current.frames += count
      offset += count
      if (current.frames === this.limit) {
        started = current.started + current.frames / framesPerMs
        await this.finish()
      }
    }
  }

  async write(samples: Int16Array, capturedAt = this.now()): Promise<void> {
    if (this.stopping || this.writing) throw new StorageError('录音已停止或仍在写入。')
    if (this.failure) throw this.failure
    this.writing = this.append(samples, capturedAt).catch(async (error) => {
      await this.current?.file.close().catch(() => undefined)
      this.current = undefined
      throw fileError(error)
    })
    await this.writing
    this.writing = undefined
    if (this.failure) throw this.failure
  }

  stop(): Promise<void> {
    this.stopping ??= this.finalize()
    return this.stopping
  }

  private async finalize() {
    try {
      try {
        await this.writing
        await this.finish()
      } finally {
        await this.sealing
      }
      if (this.failure) throw this.failure
      if (this.segment) await rmdir(this.directory).catch(() => undefined)
    } catch (error) {
      throw fileError(error)
    }
  }
}
