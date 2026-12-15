import { randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { maxMeetingChunkBytes, type LocalMeeting } from '../shared/meeting.js'

const meetingId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const webmHeader = Buffer.from([0x1a, 0x45, 0xdf, 0xa3])
const videoName = 'meeting.webm'

export class Meetings {
  private active: { owner: number; row: LocalMeeting; fd: number; start: number; bytes: number; failed: boolean } | null = null

  isBusy(): boolean { return this.active !== null }

  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
  }

  private path(id: string, name: string): string { return join(this.root, id, name) }

  private save(row: LocalMeeting): void {
    const temporary = this.path(row.id, 'meeting.tmp')
    writeFileSync(temporary, JSON.stringify(row), { mode: 0o600 })
    renameSync(temporary, this.path(row.id, 'meeting.json'))
  }

  list(): LocalMeeting[] {
    return readdirSync(this.root, { withFileTypes: true }).flatMap(entry => {
      const id = entry.name
      if (!entry.isDirectory() || !meetingId.test(id) || id === this.active?.row.id) return []
      try {
        const row = JSON.parse(readFileSync(this.path(id, 'meeting.json'), 'utf8')) as LocalMeeting
        if (row.id !== id || !Number.isFinite(Date.parse(row.startedAt))) return []
        const file = statSync(this.path(id, videoName))
        if (!file.isFile() || file.size <= webmHeader.length) return []
        if (row.state === 'interrupted' && row.durationMs === 0) {
          row.durationMs = Math.max(0, file.mtimeMs - Date.parse(row.startedAt))
        }
        return [row]
      } catch { return [] }
    }).sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }

  start(owner: number, systemAudio: unknown, microphone: unknown): LocalMeeting {
    if (this.active) throw new Error('已有会议正在录制。')
    if (typeof systemAudio !== 'boolean' || typeof microphone !== 'boolean') throw new Error('音频来源无效。')
    const row: LocalMeeting = { id: randomUUID(), startedAt: new Date().toISOString(), durationMs: 0, state: 'interrupted', systemAudio, microphone }
    mkdirSync(join(this.root, row.id), { mode: 0o700 })
    this.save(row)
    const fd = openSync(this.path(row.id, videoName), 'wx', 0o600)
    this.active = { owner, row, fd, start: performance.now(), bytes: 0, failed: false }
    return row
  }

  append(owner: number, id: unknown, data: unknown): void {
    const active = this.active
    if (!active || active.owner !== owner || active.row.id !== id || active.failed
      || !(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength > maxMeetingChunkBytes) {
      throw new Error('会议写入已中断。')
    }
    const bytes = Buffer.from(data)
    // MediaRecorder can split even the WebM signature across chunks.
    const headerBytes = Math.min(bytes.length, webmHeader.length - active.bytes)
    if (headerBytes > 0 && !bytes.subarray(0, headerBytes).equals(webmHeader.subarray(active.bytes, active.bytes + headerBytes))) {
      throw new Error('会议录制格式无效。')
    }
    try {
      const written = writeSync(active.fd, bytes)
      active.bytes += written
      if (written !== bytes.length) throw new Error('partial write')
    } catch {
      active.failed = true
      throw new Error('无法继续写入会议录制，请检查本机存储空间。')
    }
  }

  finish(owner: number, id: unknown, complete: unknown): LocalMeeting | null {
    const active = this.active
    if (!active || active.owner !== owner || active.row.id !== id || typeof complete !== 'boolean') throw new Error('会议录制已结束。')
    return this.close(active, complete)
  }

  interrupt(owner: number): void {
    const active = this.active
    if (active?.owner === owner) this.close(active, false)
  }

  private close(active: NonNullable<Meetings['active']>, complete: boolean): LocalMeeting | null {
    this.active = null
    closeSync(active.fd)
    if (active.bytes <= webmHeader.length) {
      unlinkSync(this.path(active.row.id, videoName))
      return null
    }
    const row: LocalMeeting = {
      ...active.row, durationMs: Math.round(performance.now() - active.start),
      state: complete && !active.failed ? 'saved' : 'interrupted',
    }
    this.save(row)
    return row
  }

  playbackPath(id: unknown): string {
    if (typeof id !== 'string' || !meetingId.test(id) || !this.list().some(row => row.id === id)) throw new Error('找不到这段会议录制。')
    return this.path(id, videoName)
  }
}
