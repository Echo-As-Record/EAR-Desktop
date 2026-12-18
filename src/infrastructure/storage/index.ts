import { constants, lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { copyFile } from 'node:fs/promises'
import {
  checkSpace,
  CopyError,
  copyPath,
  countUnknown,
  digest,
  fileError,
  fingerprint,
  verifyFile,
} from './files'
import { basename, extname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { openDatabase, transaction } from './database'
import { Settings } from '../settings'
import { CredentialVault, type SecureStorage } from '../credentials'
import { Diagnostics } from '../diagnostics'
import {
  installationId,
  parseScope,
  scope,
  spaceKey,
  StorageError,
  uuid7,
  uuidPattern,
} from './identity'
import { CopyOperations } from './operations'
import type {
  Account,
  DataScope,
  ImportForm,
  Item,
  Metadata,
  Receipt,
  Selection,
} from '../../contracts/desktop.js'

export { StorageError, CopyError, digest }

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
  private readonly operations: CopyOperations
  readonly deviceId: string

  static openProfile(root: string, system: SecureStorage) {
    const store = new LocalStore(root)
    try {
      return {
        store,
        settings: new Settings(store.db),
        credentials: new CredentialVault(store.db, system),
        diagnostics: new Diagnostics(store.db),
      }
    } catch (error) {
      store.close()
      throw error
    }
  }

  constructor(private readonly root: string) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    const database = join(root, 'desktop.sqlite')
    const contents = readdirSync(root)
    const existing = contents.includes('desktop.sqlite')
    const hasData = contents.some(
      (name) =>
        name === 'local' ||
        name.startsWith('desktop.sqlite-') ||
        uuidPattern.test(name.split('_')[0] ?? ''),
    )
    if (existing ? !lstatSync(database).isFile() || !lstatSync(database).size : hasData) {
      throw new StorageError('已有本地资料但索引缺失，已停止初始化。')
    }
    this.db = openDatabase(database, !existing)
    this.deviceId = installationId(this.db)
    this.operations = new CopyOperations(this.db, root)
  }

  private setState(space: string, id: string, from: string, to: 'incomplete' | 'ready') {
    if (from !== to)
      this.db
        .prepare('UPDATE local_copies SET state=? WHERE space=? AND id=? AND state=?')
        .run(to, space, id, from)
  }

  private async verify(space: string, metadata: Metadata, state: string) {
    try {
      const path = await verifyFile(join(this.root, space), metadata, state === 'writing')
      this.setState(space, metadata.id, state, 'ready')
      return { metadata, path }
    } catch (error) {
      const safe = fileError(error)
      if (safe instanceof CopyError && safe.code === 'copy-incomplete')
        this.setState(space, metadata.id, state, 'incomplete')
      throw safe
    }
  }

  // Called once at startup before opening IPC. Never delete or redispatch uncertain copies.
  async recover() {
    this.operations.recover()
    const rows = this.db
      .prepare(
        `SELECT space,id,metadata FROM raw_data JOIN local_copies USING(space,id) WHERE state='writing'`,
      )
      .all()
    for (const row of rows) {
      const space = row.space === 'local' ? 'local' : scope(parseScope(String(row.space)))
      const metadata: Metadata = JSON.parse(String(row.metadata))
      try {
        await this.verify(space, metadata, 'writing')
      } catch (error) {
        if (!(error instanceof CopyError) || error.code !== 'copy-incomplete') throw error
      }
    }
  }

  async audit(account: DataScope): Promise<{ incomplete: number; orphaned: number }> {
    const space = spaceKey(account)
    const rows = this.db
      .prepare(
        `SELECT id,metadata,state FROM raw_data JOIN local_copies USING(space,id) WHERE space=?`,
      )
      .all(space)
    const known = new Set<string>()
    let incomplete = 0
    for (const row of rows) {
      known.add(`${row.id}.m4a`)
      if (row.state === 'writing') continue
      try {
        await this.verify(space, JSON.parse(String(row.metadata)), String(row.state))
      } catch (error) {
        if (!(error instanceof CopyError) || error.code !== 'copy-incomplete')
          throw fileError(error)
        incomplete++
      }
    }
    return { incomplete, orphaned: await countUnknown(join(this.root, space), known) }
  }

  list(account: DataScope): Item[] {
    return this.db
      .prepare(
        `SELECT metadata,receipt,name,p.id AS pending FROM raw_data r JOIN local_copies USING(space,id)
        LEFT JOIN upload_receipts USING(space,id) LEFT JOIN display_names USING(space,id)
        LEFT JOIN pending_uploads p USING(space,id) WHERE r.space=? AND state='ready' ORDER BY r.rowid DESC`,
      )
      .all(spaceKey(account))
      .map((row) => ({
        metadata: JSON.parse(String(row.metadata)),
        receipt: row.receipt === null ? null : JSON.parse(String(row.receipt)),
        ...(typeof row.name === 'string' && { displayName: row.name }),
        ...(row.pending !== null && { pendingUpload: true as const }),
      }))
  }

  async save(
    account: DataScope,
    path: string,
    durationMs: number,
    form: ImportForm,
  ): Promise<void> {
    try {
      await this.saveCopy(account, path, durationMs, form)
    } catch (error) {
      throw fileError(error)
    }
  }

  private async saveCopy(
    account: DataScope,
    path: string,
    durationMs: number,
    form: ImportForm,
  ): Promise<void> {
    const space = spaceKey(account)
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
    await checkSpace(this.root, before.size)
    const id = uuid7()
    const dir = join(this.root, space)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (!lstatSync(dir).isDirectory()) throw new StorageError('本地存储目录不可用。')
    const target = join(dir, `${id}.m4a`)
    const sha256 = await digest(path)
    if (fingerprint(path).key !== before.key) {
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
      sha256,
      capture_note: form.note || null,
    }
    transaction(this.db, () => {
      if (account !== 'local')
        this.db
          .prepare(
            'INSERT INTO spaces(space,instance_id,user_id) VALUES (?,?,?) ON CONFLICT(space) DO NOTHING',
          )
          .run(space, account.instanceId, account.userId)
      this.db
        .prepare('INSERT INTO raw_data(space,id,metadata) VALUES (?,?,?)')
        .run(space, id, JSON.stringify(metadata))
      this.db.prepare("INSERT INTO local_copies VALUES (?,?,'writing')").run(space, id)
    })
    try {
      await copyFile(path, target, constants.COPYFILE_EXCL)
    } catch (error) {
      this.setState(space, id, 'writing', 'incomplete')
      throw error
    }
    await this.verify(space, metadata, 'writing')
  }

  get(account: DataScope, id: string): { metadata: Metadata; path: string } {
    const space = spaceKey(account)
    const row = this.db
      .prepare(
        "SELECT metadata FROM raw_data JOIN local_copies USING(space,id) WHERE space=? AND id=? AND state='ready'",
      )
      .get(space, id)
    if (!row || !uuidPattern.test(id)) throw new StorageError('未找到本地录音。')
    const metadata: Metadata = JSON.parse(String(row.metadata))
    if (metadata.id !== id) throw new StorageError('本地索引不一致。')
    try {
      const { path } = copyPath(join(this.root, space), id, metadata.file_size_bytes)
      return { metadata, path }
    } catch (error) {
      const safe = fileError(error)
      if (safe instanceof CopyError && safe.code === 'copy-incomplete')
        this.setState(space, id, 'ready', 'incomplete')
      throw safe
    }
  }

  async verified(account: DataScope, id: string) {
    const { metadata } = this.get(account, id)
    return this.verify(spaceKey(account), metadata, 'ready')
  }

  rename(owner: DataScope, id: string, name: string) {
    this.operations.rename(owner, id, name)
  }

  async claim(account: Account, id: string, guard: () => void) {
    const original = await this.verified('local', id)
    return this.operations.claim(account, original, guard)
  }

  async remove(
    owner: DataScope,
    id: string,
    trash: (path: string) => Promise<void>,
    guard: () => void,
  ) {
    const original = await this.verified(owner, id)
    guard()
    return this.operations.remove(owner, original, trash)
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
    transaction(this.db, () => {
      this.db
        .prepare(
          'INSERT INTO upload_receipts VALUES (?,?,?) ON CONFLICT(space,id) DO UPDATE SET receipt=excluded.receipt',
        )
        .run(scope(account), receipt.id, JSON.stringify(receipt))
      this.db
        .prepare('DELETE FROM pending_uploads WHERE space=? AND id=?')
        .run(scope(account), receipt.id)
    })
  }

  close(): void {
    this.db.close()
  }
}
