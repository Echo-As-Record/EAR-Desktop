import { createHash, randomBytes } from 'node:crypto'
import { constants, createReadStream, lstatSync, mkdirSync } from 'node:fs'
import { copyFile, open, unlink } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  Account,
  ImportForm,
  Item,
  Metadata,
  Receipt,
  Selection,
} from '../../contracts/desktop.js'

export class StorageError extends Error {}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function uuid7() {
  const bytes = randomBytes(16)
  bytes.writeUIntBE(Date.now(), 0, 6)
  bytes[6] = (bytes.readUInt8(6) & 15) | 0x70
  bytes[8] = (bytes.readUInt8(8) & 63) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function scope({ instanceId, userId }: Account) {
  if (!uuidPattern.test(instanceId) || !Number.isSafeInteger(userId) || userId < 1) {
    throw new StorageError('账号信息无效。')
  }
  return `${instanceId}_${userId}`
}

function timestamp(value: string) {
  const time = Date.parse(value)
  if (
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    ) ||
    !Number.isFinite(time) ||
    value.startsWith('0000-') ||
    new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) !== value.slice(0, 10)
  ) {
    throw new StorageError('请提供有效的录音时间和时区。')
  }
  return time
}

function validate(form: ImportForm, durationMs: number) {
  const start = timestamp(form.startedAt)
  if (
    !Number.isSafeInteger(durationMs) ||
    durationMs <= 0 ||
    start + durationMs > 253402300799999 ||
    typeof form.voiceRecorder !== 'boolean' ||
    typeof form.note !== 'string' ||
    form.note.includes('\0') ||
    [...form.note].length > 4096
  ) {
    throw new StorageError('请检查录音时长、来源和采集说明。')
  }
  if (form.timezone !== null) {
    try {
      if (typeof form.timezone !== 'string' || !/^[a-zA-Z]/.test(form.timezone))
        throw new RangeError()
      new Intl.DateTimeFormat('en', { timeZone: form.timezone })
    } catch {
      throw new StorageError('请填写有效的时区名称。')
    }
  }
  return new Date(start + durationMs).toISOString()
}

function fingerprint(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile() || stat.size < 1 || stat.size > Number.MAX_SAFE_INTEGER) {
    throw new StorageError('请选择有效的本地音频文件。')
  }
  return {
    size: Number(stat.size),
    key: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
  }
}

// The file picker has one pending selection. Keep its identity out of renderer data.
let selection: { path: string; key: string; durationMs: number } | undefined

export async function inspectAudio(path: string): Promise<Selection> {
  selection = undefined
  const fileName = basename(path)
  if (
    extname(fileName).toLowerCase() !== '.m4a' ||
    [...fileName].length > 255 ||
    /[\\\p{Cc}]/u.test(fileName) ||
    /^[a-z]:/i.test(fileName)
  ) {
    throw new StorageError('请选择文件名有效的 M4A 音频。')
  }
  try {
    const { size, key } = fingerprint(path)
    const { parseFile } = await import('music-metadata')
    const { format } = await parseFile(path, { duration: true, skipCovers: true })
    const durationMs = Math.ceil((format.duration ?? 0) * 1000)
    if (
      !/(?:^|\/)(?:M4A|mp4[12]|iso[m0-9]|qt)(?:\/|$)/i.test(format.container ?? '') ||
      !format.numberOfChannels ||
      !Number.isSafeInteger(durationMs) ||
      durationMs < 1 ||
      fingerprint(path).key !== key
    ) {
      throw new StorageError('无法识别有效的 M4A 音轨或时长。')
    }
    selection = { path, key, durationMs }
    return { fileName, size, durationMs }
  } catch (error) {
    if (error instanceof StorageError) throw error
    throw new StorageError('无法读取 M4A 文件，请重新选择。')
  }
}

export class LocalStore {
  private readonly db: DatabaseSync
  readonly deviceId: string

  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(root, 'desktop.sqlite'))
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS installation (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS items (
        space TEXT NOT NULL, id TEXT NOT NULL, metadata TEXT NOT NULL, receipt TEXT,
        PRIMARY KEY (space, id)
      );`)
    this.db.prepare('INSERT OR IGNORE INTO installation VALUES (1, ?)').run(uuid7())
    this.deviceId = String(this.db.prepare('SELECT id FROM installation').get()?.id)
    if (!uuidPattern.test(this.deviceId)) throw new StorageError('本机身份损坏，请检查本地数据。')
  }

  list(account: Account): Item[] {
    return this.db
      .prepare('SELECT metadata, receipt FROM items WHERE space = ? ORDER BY rowid DESC')
      .all(scope(account))
      .map((row) => ({
        metadata: JSON.parse(String(row.metadata)),
        receipt: row.receipt === null ? null : JSON.parse(String(row.receipt)),
      }))
  }

  async save(account: Account, path: string, durationMs: number, form: ImportForm): Promise<void> {
    const space = scope(account)
    const endedAt = validate(form, durationMs)
    const selected = selection
    const before = fingerprint(path)
    if (
      selected?.path !== path ||
      selected.key !== before.key ||
      selected.durationMs !== durationMs
    ) {
      throw new StorageError('文件已变化，请重新选择。')
    }
    const id = uuid7()
    const dir = join(this.root, space)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw new StorageError('本地存储目录不可用。')
    const target = join(dir, `${id}.m4a`)
    await copyFile(path, target, constants.COPYFILE_EXCL)
    try {
      const file = await open(target, 'r+')
      try {
        await file.sync()
      } finally {
        await file.close()
      }
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(target)) hash.update(chunk)
      if (fingerprint(path).key !== before.key || fingerprint(target).size !== before.size) {
        throw new StorageError('文件已变化，请重新选择。')
      }
      const metadata: Metadata = {
        id,
        type: 'audio',
        source_type: form.voiceRecorder ? 'voice_recorder' : null,
        source_id: null,
        capture_device_id: this.deviceId,
        started_at: form.startedAt,
        ended_at: endedAt,
        timezone: form.timezone,
        file_name: basename(path),
        media_type: 'audio/mp4',
        format: null,
        file_size_bytes: before.size,
        sha256: hash.digest('hex'),
        capture_note: form.note || null,
      }
      this.db
        .prepare('INSERT INTO items(space, id, metadata) VALUES (?, ?, ?)')
        .run(space, id, JSON.stringify(metadata))
    } catch (error) {
      await unlink(target).catch(() => undefined)
      throw error
    }
  }

  get(account: Account, id: string): { metadata: Metadata; path: string } {
    const space = scope(account)
    const row = this.db
      .prepare('SELECT metadata FROM items WHERE space = ? AND id = ?')
      .get(space, id)
    if (!row || !uuidPattern.test(id)) throw new StorageError('未找到本地录音。')
    const metadata: Metadata = JSON.parse(String(row.metadata))
    const path = join(this.root, space, `${id}.m4a`)
    if (metadata.id !== id || fingerprint(path).size !== metadata.file_size_bytes) {
      throw new StorageError('本地录音不完整。')
    }
    return { metadata, path }
  }

  confirm(account: Account, receipt: Receipt): void {
    const { metadata } = this.get(account, receipt.id)
    if (
      receipt.file_size_bytes !== metadata.file_size_bytes ||
      receipt.sha256 !== metadata.sha256
    ) {
      throw new StorageError('上传回执与本地录音不匹配。')
    }
    timestamp(receipt.uploaded_at)
    this.db
      .prepare('UPDATE items SET receipt = ? WHERE space = ? AND id = ?')
      .run(JSON.stringify(receipt), scope(account), receipt.id)
  }

  close(): void {
    this.db.close()
  }
}
