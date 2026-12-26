import type { Account, DataScope, Item, Metadata, Receipt } from '../../contracts/desktop'
import type { AudioArtifact } from '../../contracts/capture'

export function sameSpace(left: DataScope, right: DataScope) {
  if (left === 'local' || right === 'local') return left === right
  return left.instanceId === right.instanceId && left.userId === right.userId
}

export class LibraryError extends Error {}

// Read only the fields understood by this version. Do not re-upload unknown
// extension fields from a newer DB or let key order define artifact identity.
export function decodeMetadata(raw: string): Metadata {
  let m: Partial<Metadata>
  try {
    m = JSON.parse(raw)
  } catch {
    throw new LibraryError('无法读取原始数据的采集信息，请保留资料并检查备份。')
  }
  if (
    !m ||
    m.type !== 'audio' ||
    (m.source_type !== null &&
      m.source_type !== 'voice_recorder' &&
      m.source_type !== 'microphone') ||
    (m.source_id !== null && typeof m.source_id !== 'string') ||
    typeof m.started_at !== 'string' ||
    typeof m.ended_at !== 'string' ||
    !Number.isFinite(Date.parse(m.started_at)) ||
    !(Date.parse(m.ended_at) > Date.parse(m.started_at)) ||
    (m.timezone !== null && typeof m.timezone !== 'string') ||
    typeof m.file_name !== 'string' ||
    !m.file_name ||
    /[\\/\p{Cc}]/u.test(m.file_name) ||
    /^[a-z]:/i.test(m.file_name) ||
    [...m.file_name].length > 255 ||
    (m.media_type !== 'audio/wav' && m.media_type !== 'audio/mp4') ||
    m.format !== null ||
    typeof m.file_size_bytes !== 'number' ||
    !Number.isSafeInteger(m.file_size_bytes) ||
    m.file_size_bytes < 1 ||
    typeof m.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(m.sha256) ||
    (m.capture_note !== null &&
      (typeof m.capture_note !== 'string' ||
        m.capture_note.includes('\0') ||
        [...m.capture_note].length > 4096))
  )
    throw new LibraryError('原始数据的采集信息损坏，请检查本地备份。')
  return {
    id: requireId(m.id),
    type: m.type,
    source_type: m.source_type,
    source_id: m.source_id === null ? null : requireId(m.source_id),
    capture_device_id: requireId(m.capture_device_id),
    started_at: m.started_at,
    ended_at: m.ended_at,
    timezone: m.timezone,
    file_name: m.file_name,
    media_type: m.media_type,
    format: m.format,
    file_size_bytes: m.file_size_bytes,
    sha256: m.sha256,
    capture_note: m.capture_note,
  }
}

export function displayLabel(input: unknown) {
  if (
    typeof input !== 'string' ||
    input.length > 256 ||
    /\p{Cc}/u.test(input) ||
    [...input].length > 128
  )
    throw new LibraryError('展示名最多 128 个字符，不得含控制字符。')
  return input.trim()
}

export interface RawStore {
  list(account: DataScope): Item[]
  submit(owner: DataScope, artifact: AudioArtifact): Promise<void>
  get(account: DataScope, id: string): { metadata: Metadata; path: string }
  verified(account: DataScope, id: string): Promise<{ metadata: Metadata; path: string }>
  withUpload<T>(
    account: Account,
    id: string,
    send: (copy: { metadata: Metadata; path: string }) => Promise<T>,
  ): Promise<T>
  confirm(account: Account, receipt: Receipt): void
}

export interface LibraryStore extends RawStore {
  rename(owner: DataScope, id: string, name: string): void
  claim(account: Account, id: string, guard: () => void): Promise<void>
  remove(
    owner: DataScope,
    id: string,
    trash: (path: string) => Promise<void>,
    guard: () => void,
  ): Promise<void>
}

export function requireId(id: unknown): string {
  if (
    typeof id !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
  )
    throw new LibraryError('无效的资料编号。')
  return id
}

export function findItem(store: RawStore, owner: DataScope, id: string) {
  const item = store.list(owner).find((row) => row.metadata.id === id)
  if (!item) throw new LibraryError('资料不在当前空间或不可用。')
  return item
}
