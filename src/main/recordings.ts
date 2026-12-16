import { randomUUID } from 'node:crypto'
import {
  appendFileSync, constants, mkdirSync, openAsBlob, openSync, closeSync, readFileSync, readdirSync,
  renameSync, statSync, unlinkSync, writeFileSync, writeSync,
} from 'node:fs'
import { basename, extname, join } from 'node:path'
import { createWriteStream } from 'node:fs'
import { lstat, mkdtemp, open, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { maxImportBytes, readM4a } from './m4a-import.js'
import { maxSamples, sampleRate, type LocalRecording, type RecordingList } from '../shared/recording.js'

import { recordingEncoder } from './recording-encoder.js'
const captureId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const audioName = 'segment_0001.m4a'

function uploadDeadlineMs(bytes: number): number {
  // Budget for a 2 Mibit/s uplink plus 60 seconds for overhead and the receipt.
  const transferMs = Math.ceil(bytes * 1000 / (256 * 1024))
  return Math.min(20 * 60_000, Math.max(120_000, 60_000 + transferMs))
}

function errorCode(error: unknown): string {
  return error != null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : ''
}

const unreadableAudio = '无法读取本机录音文件，请检查文件是否仍可读取。'
const unconfirmedUpload = '未能确认接收端是否已收件。录音仍在本机，请勿重复上传。'

// Only connection establishment errors can release a POST guard. Never use
// these diagnostics for response-body errors, generic timeouts or resets.
function beforeConnectionError(error: unknown): Error | undefined {
  const cause = error instanceof Error ? error.cause : undefined
  const code = errorCode(cause)
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return new Error('无法解析录音接收服务地址，请检查上传地址和 DNS 设置。')
  }
  if (/^(ERR_TLS_CERT_ALTNAME_INVALID|CERT_HAS_EXPIRED|CERT_NOT_YET_VALID|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)$/.test(code)) {
    return new Error('录音接收服务的 TLS 或证书验证失败，请检查服务证书和本机信任设置。')
  }
  if (code === 'UND_ERR_CONNECT_TIMEOUT') {
    return new Error('连接录音接收服务超时，请检查网络或代理后重试。')
  }
  if (code === 'ECONNREFUSED') {
    return new Error('录音接收服务拒绝连接，请检查上传地址和服务是否可用。')
  }
  return undefined
}

const activationDetail = 'Recording segment starts before native upload activation'
const maxUploadErrorBytes = 4 * 1024
const uploadErrorReadMs = 1000

async function hasRejectionDetail(body: Response['body'], expected: string): Promise<boolean> {
  if (!body || body.locked) return false
  const reader = body.getReader()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const read = async () => {
      const bytes = new Uint8Array(maxUploadErrorBytes)
      let length = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (value.byteLength > bytes.length - length) return false
        bytes.set(value, length)
        length += value.byteLength
      }
      const detail: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)))
      return detail !== null && typeof detail === 'object' && Object.hasOwn(detail, 'detail')
        && (detail as { detail: unknown }).detail === expected
    }
    return await Promise.race([
      read(),
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), uploadErrorReadMs) }),
    ])
  } catch { return false } finally {
    clearTimeout(timer)
    // Best effort: a stalled or oversized body must not delay the HTTP error.
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function wavHeader(bytes: number): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(bytes + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(bytes, 40)
  return header
}

export class Recordings {
  private active: { owner: number; recording: LocalRecording; bytes: number } | null = null
  private readonly uploading = new Set<string>()
  private readonly editing = new Set<string>()
  private finishingCount = 0
  private importingCount = 0
  private readonly encode = recordingEncoder()

  isBusy(): boolean {
    return this.active !== null || this.finishingCount > 0 || this.importingCount > 0 ||
      this.uploading.size > 0 || this.editing.size > 0
  }

  isBusyWith(id: string): boolean {
    return this.active?.recording.id === id || this.uploading.has(id)
  }
  readonly available = this.encode !== undefined
  readonly deviceId: string

  constructor(
    private readonly root: string,
    private ingestOrigin: string | null,
    private readonly request: typeof fetch = fetch,
  ) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const identity = join(root, 'device-id')
    try {
      writeFileSync(identity, 'ear-desktop-' + randomUUID(), { flag: 'wx', mode: 0o600 })
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error
    }
    this.deviceId = readFileSync(identity, 'utf8')
  }

  setIngestOrigin(origin: string | null): void { this.ingestOrigin = origin }

  private path(id: string, name: string): string { return join(this.root, id, name) }

  private read(id: string): LocalRecording {
    if (!captureId.test(id)) throw new Error('找不到这段录音。')
    const row = JSON.parse(readFileSync(this.path(id, 'recording.json'), 'utf8')) as LocalRecording
    if (row.id !== id) throw new Error('录音信息无效。')
    return row
  }

  private save(row: LocalRecording): void {
    const temporary = this.path(row.id, 'recording-' + randomUUID() + '.tmp')
    try {
      // Flush before same-directory replacement. Never unlink the prior row.
      writeFileSync(temporary, JSON.stringify(row), { mode: 0o600, flag: 'wx', flush: true })
      renameSync(temporary, this.path(row.id, 'recording.json'))
    } catch (error) {
      try { unlinkSync(temporary) } catch { /* Preserve the write/rename error. */ }
      throw error
    }
  }

  list(): RecordingList {
    const items = readdirSync(this.root, { withFileTypes: true }).flatMap(entry => {
      if (!entry.isDirectory() || !captureId.test(entry.name) || entry.name === this.active?.recording.id) return []
      try { return [this.read(entry.name)] } catch { return [] }
    })
    items.sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    return { available: this.available, encoderMissing: process.platform === 'win32' && !this.available, uploadConfigured: this.ingestOrigin !== null, deviceId: this.deviceId, items }
  }

  private beginEdit(id: string): void {
    if (!captureId.test(id)) throw new Error('找不到这段录音。')
    if (this.isBusyWith(id) || this.finishingCount > 0 || this.editing.has(id)) {
      throw new Error('这段录音正在录制或上传，暂时不能删除。')
    }
    this.editing.add(id)
  }

  private async removeDirectory(id: string): Promise<boolean> {
    const dir = join(this.root, id)
    const trash = join(this.root, '.deleted-' + id + '-' + randomUUID())
    try {
      if (!(await lstat(dir)).isDirectory()) throw new Error('本机录音目录无效。')
      await rename(dir, trash)
    } catch (error) {
      if (errorCode(error) === 'ENOENT') return false
      throw error
    }
    await rm(trash, { recursive: true, force: true })
    return true
  }

  async deleteRecording(id: string): Promise<boolean> {
    this.beginEdit(id)
    try { return await this.removeDirectory(id) }
    finally { this.editing.delete(id) }
  }

  async stageReplacementCapture(id: string): Promise<{
    nextId: string
    commit: () => Promise<void>
    rollback: () => Promise<void>
  }> {
    this.beginEdit(id)
    let handedOff = false
    try {
      if (!(await lstat(join(this.root, id))).isDirectory()) throw new Error('本机录音目录无效。')
      const { recordId: _recordId, ...row } = this.read(id)
      if (row.state !== 'saved') throw new Error('只能重新发送保存在本机的已完成录音。')

      const source = this.path(id, audioName)
      const before = await lstat(source).catch(() => null)
      if (!before?.isFile()) throw new Error(unreadableAudio)
      const nextId = randomUUID()
      const staging = await mkdtemp(join(this.root, '.reissue-'))
      try {
        const input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
        try {
          const stat = await input.stat()
          if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino) throw new Error(unreadableAudio)
          await pipeline(input.createReadStream({ autoClose: false }),
            createWriteStream(join(staging, audioName), { mode: 0o600, flags: 'wx', flush: true }))
          const after = await input.stat()
          if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error(unreadableAudio)
        } finally { await input.close() }
        await writeFile(join(staging, 'recording.json'), JSON.stringify({ ...row, id: nextId, state: 'saved' }),
          { mode: 0o600, flag: 'wx', flush: true })
        await rename(staging, join(this.root, nextId))
      } catch (error) {
        await unlink(join(staging, audioName)).catch(() => {})
        await unlink(join(staging, 'recording.json')).catch(() => {})
        await rmdir(staging).catch(() => {})
        throw error
      }
      handedOff = true
      return {
        nextId,
        commit: async () => {
          try { await this.removeDirectory(id).catch(() => {}) }
          finally { this.editing.delete(id) }
        },
        rollback: async () => {
          try { await this.removeDirectory(nextId).catch(() => {}) }
          finally { this.editing.delete(id) }
        },
      }
    } finally {
      if (!handedOff) this.editing.delete(id)
    }
  }

  async reissueCaptureId(id: string): Promise<string> {
    const staged = await this.stageReplacementCapture(id)
    await staged.commit()
    return staged.nextId
  }

  async importM4a(source: string): Promise<void> {
    this.importingCount++
    try {
    const filename = basename(source)
    if (extname(filename).toLowerCase() !== '.m4a') throw new Error('请选择扩展名为 .m4a 的音频文件。')
    const input = await lstat(source).catch(() => null)
    if (!input?.isFile() || input.size === 0) throw new Error('请选择可读取的非空 M4A 文件。')
    if (input.size > maxImportBytes) throw new Error('M4A 文件不能超过 256 MiB。')

    // The list only sees UUID directories; publish audio and metadata together.
    const staging = await mkdtemp(join(this.root, '.import-'))
    try {
      const destination = join(staging, audioName)
      const handle = await open(source, 'r')
      try {
        const before = await handle.stat()
        if (!before.isFile() || input.dev !== before.dev || input.ino !== before.ino) {
          throw new Error('所选文件已变化，请重新选择。')
        }
        await pipeline(handle.createReadStream({ start: 0, end: maxImportBytes, autoClose: false }),
          createWriteStream(destination, { flags: 'wx', mode: 0o600 }))
        const after = await handle.stat()
        if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
          throw new Error('所选文件在导入期间发生变化，请重试。')
        }
      } finally { await handle.close() }
      const now = new Date()
      const { durationMs, createdAt } = await readM4a(destination, now)
      const importedAt = now.toISOString()
      const row: LocalRecording = {
        id: randomUUID(), filename, importedAt, startedAt: createdAt ?? importedAt,
        timeSource: createdAt ? 'embedded' : 'import-time-fallback', durationMs, state: 'saved',
      }
      await writeFile(join(staging, 'recording.json'), JSON.stringify(row), { flag: 'wx', mode: 0o600 })
      await rename(staging, join(this.root, row.id))
    } catch (error) {
      await unlink(join(staging, audioName)).catch(() => {})
      await unlink(join(staging, 'recording.json')).catch(() => {})
      await rmdir(staging).catch(() => {})
      throw error
    }
    } finally {
      this.importingCount--
    }
  }

  start(owner: number): void {
    if (!this.available || this.active) throw new Error('暂时无法开始录音。')
    const recording: LocalRecording = { id: randomUUID(), startedAt: new Date().toISOString(), durationMs: 0, state: 'incomplete' }
    mkdirSync(join(this.root, recording.id), { mode: 0o700 })
    this.save(recording)
    writeFileSync(this.path(recording.id, 'capture.wav.part'), wavHeader(0), { flag: 'wx', mode: 0o600 })
    this.active = { owner, recording, bytes: 0 }
  }

  append(owner: number, samples: unknown): void {
    const active = this.active
    if (active?.owner !== owner || !(samples instanceof ArrayBuffer)
      || samples.byteLength < 2 || samples.byteLength % 2 !== 0 || samples.byteLength > sampleRate * 2
      || active.bytes + samples.byteLength > maxSamples * 2) throw new Error('录音数据无效。')
    appendFileSync(this.path(active.recording.id, 'capture.wav.part'), Buffer.from(samples))
    active.bytes += samples.byteLength
  }

  async finish(owner: number): Promise<string | undefined> {
    const active = this.active
    if (active?.owner !== owner) return
    this.finishingCount++
    this.active = null
    try {
      const row = active.recording
      const input = this.path(row.id, 'capture.wav.part')
      const bytes = statSync(input).size - 44
      if (bytes < 32 || bytes % 2 !== 0) throw new Error('这段录音没有足够的音频。')
      const fd = openSync(input, 'r+')
      try {
        const header = wavHeader(bytes)
        if (writeSync(fd, header, 0, header.length, 0) !== header.length) throw new Error('无法写入录音文件。')
      } finally { closeSync(fd) }

      const staging = this.path(row.id, 'encoding.m4a')
      try {
        if (!this.encode) throw new Error('Audio encoder unavailable')
        await this.encode(input, staging)
      } catch { throw new Error('无法编码 M4A，原始音频仍保存在本机。') }
      renameSync(staging, this.path(row.id, audioName))
      this.save({ ...row, durationMs: Math.floor(bytes / 32), state: 'saved' })
      // Once the M4A and its state exist, a cleanup failure must not report a failed save.
      try { unlinkSync(input) } catch { /* Keep the source on disk when cleanup fails. */ }
      return row.id
    } finally {
      this.finishingCount--
    }
  }

  cloudSource(id: string) {
    if (this.editing.has(id)) throw new Error('这段录音正在更改，请稍后重试。')
    if (this.uploading.has(id)) throw new Error('这段录音正在上传。')
    const row = this.read(id)
    if (row.state !== 'saved') throw new Error('只能发送已保存在本机的录音。')
    return { row, path: this.path(id, audioName) }
  }

  async upload(id: unknown, token: unknown): Promise<void> {
    if (!this.ingestOrigin) throw new Error('尚未配置录音接收服务。')
    if (typeof id !== 'string' || typeof token !== 'string' || !/^[!-~]{1,1024}$/.test(token.trim())) {
      throw new Error('请输入有效的上传令牌。')
    }
    if (this.editing.has(id)) throw new Error('这段录音正在更改，请稍后重试。')
    const row = this.read(id)
    if (row.state === 'uploaded') return
    if (this.uploading.has(id)) throw new Error('正在上传这段录音，请稍候。')
    if (row.state === 'upload-unconfirmed') throw new Error(unconfirmedUpload)
    if (row.state !== 'saved') throw new Error('这段录音暂时无法上传。')
    this.uploading.add(id)
    try {
      const form = new FormData()
      form.set('name', 'DesktopVoice')
      form.set('text', '')
      form.set('type', 'richVoice')
      form.set('source', 'local')
      form.set('group_id', row.id)
      form.set('timestamp', row.startedAt)
      form.set('segment_start_ms', '0')
      form.set('segment_end_ms', String(row.durationMs))
      form.set('segment_meta', JSON.stringify({
        segmentIndex: 0, segmentStartMs: 0, segmentEndMs: row.durationMs, source: 'desktop_local',
      }))
      let audio: Awaited<ReturnType<typeof openAsBlob>>
      try {
        audio = await openAsBlob(this.path(id, audioName), { type: 'audio/mp4' })
      } catch {
        throw new Error(unreadableAudio)
      }
      form.set('file', audio, audioName)

      const url = new URL('/api/v1/record', this.ingestOrigin)
      const signal = AbortSignal.timeout(uploadDeadlineMs(audio.size))
      try { this.save({ ...row, state: 'upload-unconfirmed' }) }
      catch { throw new Error('无法保存上传状态。本次未发送，录音仍在本机。') }
      const allowRetry = (error: Error): never => {
        try { this.save(row) }
        catch { throw new Error('无法保存本次未受理的状态。' + unconfirmedUpload) }
        throw error
      }
      let response: Response
      try {
        response = await this.request(url, {
          method: 'POST', body: form, redirect: 'manual', signal,
          headers: { Authorization: 'Bearer ' + token.trim(), 'X-Device-Id': this.deviceId },
        })
      } catch (error) {
        const rejected = signal.aborted ? undefined : beforeConnectionError(error)
        if (rejected) allowRetry(rejected)
        throw new Error((signal.aborted ? '上传超时。' : '上传连接未正常完成。') + unconfirmedUpload)
      }
      if (!response.ok) {
        // Only exact responses produced before persist/accept in the team intake.
        if (response.status === 400) {
          if (await hasRejectionDetail(response.body, activationDetail)) allowRetry(
            new Error('这段录音的开始时间早于上传功能的启用时间，无法上传。录音已保留在本机（HTTP 400）。'))
        } else if (response.status === 401 && response.headers.get('www-authenticate')?.toLowerCase() === 'bearer') {
          if (await hasRejectionDetail(response.body, 'Invalid bearer token')) allowRetry(
            new Error('上传令牌无效，本次未受理（HTTP 401）。请更正令牌后重试。'))
        } else {
          // Best effort: cleanup must not delay or mask the HTTP error.
          void response.body?.cancel().catch(() => {})
        }
        throw new Error('接收服务返回 HTTP ' + response.status + '。' + unconfirmedUpload)
      }
      const receipt = await response.json().catch(() => null)
      if (signal.aborted) throw new Error('读取收件回执超时。' + unconfirmedUpload)
      if (receipt?.ok !== true || typeof receipt.record_id !== 'string' || !receipt.record_id.trim()) {
        throw new Error('接收服务未返回有效回执。' + unconfirmedUpload)
      }
      try { this.save({ ...row, state: 'uploaded', recordId: receipt.record_id }) }
      catch { throw new Error('收件回执未能保存。' + unconfirmedUpload) }
    } finally {
      this.uploading.delete(id)
    }
  }
}
