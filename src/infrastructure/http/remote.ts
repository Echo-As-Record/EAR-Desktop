import { createHash, randomUUID } from 'node:crypto'
import { linkSync } from 'node:fs'
import { open, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { RemoteItem, RemotePage } from '../../contracts/desktop'
import { ApiError } from './errors'
import { uuidPattern } from '../storage/identity'
import { checkSpace } from '../storage/files'

function invalid(): never {
  throw new ApiError('服务器上的原始数据与当前账号或接口契约不匹配。', false, 'integrity')
}
function text(v: unknown, n: number) {
  if (typeof v !== 'string' || v.includes('\0') || [...v].length > n) invalid()
  return v
}
function optional(v: unknown, n: number) {
  return v === null ? null : text(v, n)
}
function uuid(v: unknown) {
  const s = text(v, 36)
  if (!uuidPattern.test(s)) invalid()
  return s
}
function time(v: unknown) {
  const s = text(v, 27)
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(s) ||
    !Number.isFinite(Date.parse(s)) ||
    new Date(s).toISOString().slice(0, 23) !== s.slice(0, 23)
  )
    invalid()
  return s
}

export function remoteItem(value: unknown, userId: number): RemoteItem {
  if (!value || typeof value !== 'object') invalid()
  const v = value as Record<string, unknown>
  const size = v.file_size_bytes
  if (v.user_id !== userId || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
    invalid()
  const sha256 = text(v.sha256, 64)
  const started_at = time(v.started_at),
    ended_at = v.ended_at === null ? null : time(v.ended_at)
  const file_name = optional(v.file_name, 255)
  const source_type = optional(v.source_type, 64)
  const type = text(v.type, 64)
  const format = optional(v.format, 255)
  const media = optional(v.media_type, 255)
  const symbolic = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/
  if (
    !symbolic.test(type) ||
    (source_type !== null && !symbolic.test(source_type)) ||
    (format !== null &&
      !/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*\.[a-z][a-z0-9]*(?:_[a-z0-9]+)*\.v(?:0|[1-9][0-9]*)$/.test(
        format,
      )) ||
    (media !== null &&
      !/^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(media)) ||
    !/^[0-9a-f]{64}$/.test(sha256) ||
    (ended_at !== null && ended_at <= started_at) ||
    (file_name !== null &&
      (!file_name.trim() ||
        /^[a-z]:/i.test(file_name) ||
        /[\\/\p{Cc}]/u.test(file_name) ||
        ['.', '..'].includes(file_name))) ||
    (!source_type && v.source_id !== null)
  )
    invalid()
  return {
    id: uuid(v.id),
    type,
    source_type,
    source_id: v.source_id === null ? null : uuid(v.source_id),
    capture_device_id: uuid(v.capture_device_id),
    started_at,
    ended_at,
    timezone: optional(v.timezone, 255),
    file_name,
    media_type: media,
    format,
    file_size_bytes: size,
    sha256,
    capture_note: optional(v.capture_note, 4096),
    user_id: userId,
    uploaded_at: time(v.uploaded_at),
  }
}

export function remotePage(data: Record<string, unknown>, userId: number): RemotePage {
  if (!Array.isArray(data.items) || data.items.length > 20) invalid()
  const next = optional(data.next_cursor, 4096)
  if (next === '') invalid()
  return { items: data.items.map((item) => remoteItem(item, userId)), next_cursor: next }
}

// Download into a fresh adjacent file. A hard link commits exclusively, never
// replacing an existing destination. null is a verification-only sink.
export async function receiveFile(
  response: Response,
  item: RemoteItem,
  destination: string | null,
  signal: AbortSignal,
  onBytes: (n: number) => void,
  guard?: () => void,
) {
  const reader = response.body?.getReader()
  if (!reader) invalid()
  const temp = destination === null ? null : join(dirname(destination), `.ear-${randomUUID()}.part`)
  const hash = createHash('sha256')
  let n = 0,
    created = false
  let file: Awaited<ReturnType<typeof open>> | undefined
  const abort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    if (temp) {
      await checkSpace(dirname(temp), item.file_size_bytes)
      file = await open(temp, 'wx', 0o600)
      created = true
    }
    while (true) {
      const next = await reader.read()
      signal.throwIfAborted()
      if (next.done) break
      n += next.value.byteLength
      if (n > item.file_size_bytes) invalid()
      hash.update(next.value)
      if (file) await file.writeFile(next.value)
      onBytes(n)
    }
    if (n !== item.file_size_bytes || hash.digest('hex') !== item.sha256)
      throw new ApiError('下载内容与服务器摘要不符，未保存。', false, 'integrity')
    if (file && temp && destination) {
      await file.sync()
      await file.close()
      file = undefined
      // Finish all blocking writes before checking authority. Do not yield to
      // another event between that check and exclusive destination creation.
      signal.throwIfAborted()
      try {
        guard?.()
      } catch {
        throw new ApiError('会话已变化，下载未保存。', false, 'session')
      }
      signal.throwIfAborted()
      linkSync(temp, destination)
    }
  } catch (error) {
    if (signal.aborted) throw new ApiError('下载已停止，未确认保存。', false, 'paused')
    if (error instanceof ApiError) throw error
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST')
      throw new ApiError('目标文件已存在，请另选文件名。', false, 'conflict')
    throw new ApiError('下载中断，或目标目录空间、权限及文件系统不符合要求。', false, 'storage-io')
  } finally {
    signal.removeEventListener('abort', abort)
    await reader.cancel().catch(() => undefined)
    await file?.close().catch(() => undefined)
    if (created && temp) await unlink(temp).catch(() => undefined)
  }
}
