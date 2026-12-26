import { lstatSync, mkdirSync, readdirSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { decodeMetadata, LibraryError } from '../../modules/raw-data'
import {
  checkSpace,
  CopyError,
  copyExclusive,
  copyPath,
  countUnknown,
  digest,
  fileError,
  fingerprint,
  managedName,
  validateWave,
  verifyFile,
} from './files'
import { basename, extname, join } from 'node:path'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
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
import type { AudioArtifact } from '../../contracts/capture'
import type {
  Account,
  CollectorId,
  DataScope,
  ImportForm,
  Item,
  Metadata,
  Receipt,
  Selection,
  UploadJob,
} from '../../contracts/desktop.js'

export { StorageError, CopyError, digest, uuid7, spaceKey }

function storedItem(row: Record<string, SQLOutputValue>): Item {
  return {
    metadata: decodeMetadata(String(row.metadata)),
    receipt: row.receipt === null ? null : JSON.parse(String(row.receipt)),
    ...(typeof row.name === 'string' && { displayName: row.name }),
    ...(row.pending !== null && { pendingUpload: true }),
    ...(row.task_id !== null && {
      capture: {
        taskId: String(row.task_id),
        collectorId: row.collector_id as CollectorId,
        segment: Number(row.segment),
      },
    }),
  }
}

const itemQuery = `SELECT metadata,receipt,name,p.id AS pending,task_id,collector_id,segment
  FROM raw_data r JOIN local_copies USING(space,id)
  LEFT JOIN upload_receipts u USING(space,id) LEFT JOIN display_names USING(space,id)
  LEFT JOIN capture_segments USING(space,id)
  LEFT JOIN pending_uploads p USING(space,id) WHERE r.space=? AND state='ready'
  AND NOT EXISTS (SELECT 1 FROM copy_operations o WHERE o.id=r.id
    AND (o.space=r.space OR (o.kind='claim' AND r.space='local')))`

const recoveryNotice =
  '部分本地资料暂时无法恢复。请保留资料目录，检查权限、空间和备份后重启或检查副本。'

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
  private readonly settings: Settings
  private readonly submitting = new Map<string, Promise<void>>()
  // One store per profile. Hold mutations across awaits; verify/upload may
  // share reads, but neither can overlap a move or an unpublished write.
  private readonly access = new Map<string, number>()
  recoveryWarning: string | null = null
  readonly deviceId: string

  static openProfile(root: string, system: SecureStorage) {
    const store = new LocalStore(root)
    try {
      return {
        store,
        settings: store.settings,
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
    this.settings = new Settings(this.db)
    this.deviceId = installationId(this.db)
    this.operations = new CopyOperations(this.db, root)
  }

  private setState(space: string, id: string, from: string, to: 'incomplete' | 'ready') {
    if (from !== to)
      this.db
        .prepare('UPDATE local_copies SET state=? WHERE space=? AND id=? AND state=?')
        .run(to, space, id, from)
  }

  private unavailable(space: string, id: string) {
    return (
      this.access.get(`${space}:${id}`) === -1 ||
      !!this.db
        .prepare(
          `SELECT 1 FROM copy_operations WHERE id=? AND (space=? OR (kind='claim' AND ?='local'))`,
        )
        .get(id, space, space)
    )
  }

  private assertAvailable(space: string, id: string) {
    if (this.unavailable(space, id))
      throw new StorageError('该副本正在变更或等待恢复，请稍后重试。')
  }

  private async withCopy<T>(
    space: string,
    id: string,
    mode: 'read' | 'write',
    operation: () => Promise<T>,
  ): Promise<T> {
    this.assertAvailable(space, id)
    const key = `${space}:${id}`
    const readers = this.access.get(key) ?? 0
    if (mode === 'write' && readers) throw new StorageError('该副本正在使用，请稍后重试。')
    this.access.set(key, mode === 'write' ? -1 : readers + 1)
    try {
      return await operation()
    } finally {
      const count = this.access.get(key)!
      if (count > 1) this.access.set(key, count - 1)
      else this.access.delete(key)
    }
  }

  private async verify(
    space: string,
    metadata: Metadata,
    state: string,
    auto?: CollectorId,
    synced = false,
  ) {
    let path: string
    try {
      path = await verifyFile(join(this.root, space), metadata, state === 'writing' && !synced)
    } catch (error) {
      const safe = fileError(error)
      if (safe instanceof CopyError && safe.code === 'copy-incomplete')
        this.setState(space, metadata.id, state, 'incomplete')
      throw safe
    }
    // Database errors must not be mistaken for a single unavailable file.
    if (auto) {
      transaction(this.db, () => {
        this.enqueue(parseScope(space), metadata.id, auto)
        this.setState(space, metadata.id, state, 'ready')
      })
    } else this.setState(space, metadata.id, state, 'ready')
    return { metadata, path }
  }

  // Called once at startup before opening IPC. Never delete or redispatch uncertain copies.
  async recover() {
    if (this.access.size) throw new StorageError('正在使用本地副本，无法启动恢复。')
    let unresolved = this.operations.recover()
    const rows = this.db
      .prepare(
        `SELECT space,id,metadata FROM raw_data JOIN local_copies USING(space,id) WHERE state='writing'`,
      )
      .all()
    for (const row of rows) {
      const space = row.space === 'local' ? 'local' : scope(parseScope(String(row.space)))
      try {
        const metadata = decodeMetadata(String(row.metadata))
        if (metadata.id !== row.id || this.unavailable(space, metadata.id)) {
          unresolved = true
          continue
        }
        await this.verify(space, metadata, 'writing')
      } catch (error) {
        if (!(error instanceof CopyError || error instanceof LibraryError)) throw error
        unresolved = true
      }
    }
    this.recoveryWarning = unresolved ? recoveryNotice : null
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
      try {
        const metadata = decodeMetadata(String(row.metadata))
        known.add(managedName(metadata))
        if (row.state === 'writing' || this.unavailable(space, metadata.id)) continue
        await this.withCopy(space, metadata.id, 'read', () =>
          this.verify(space, metadata, String(row.state)),
        )
      } catch (error) {
        if (
          !(error instanceof LibraryError) &&
          (!(error instanceof CopyError) || error.code !== 'copy-incomplete')
        )
          throw fileError(error)
        incomplete++
      }
    }
    return { incomplete, orphaned: await countUnknown(join(this.root, space), known) }
  }

  private readable(rows: Record<string, SQLOutputValue>[]): Item[] {
    const items: Item[] = []
    for (const row of rows) {
      try {
        items.push(storedItem(row))
      } catch (error) {
        if (!(error instanceof LibraryError)) throw error
        this.recoveryWarning = recoveryNotice
      }
    }
    return items
  }

  list(account: DataScope): Item[] {
    return this.readable(
      this.db.prepare(`${itemQuery} ORDER BY r.rowid DESC`).all(spaceKey(account)),
    )
  }

  due(account: Account, beforeMs: number): Item[] {
    if (!Number.isSafeInteger(beforeMs)) throw new StorageError('保留期限无效。')
    return this.readable(
      this.db
        .prepare(
          `${itemQuery} AND confirmed_at_ms <= ? AND p.id IS NULL
         ORDER BY confirmed_at_ms,r.id`,
        )
        .all(scope(account), beforeMs),
    ).filter(
      ({ metadata, receipt }) =>
        receipt?.id === metadata.id &&
        receipt.sha256 === metadata.sha256 &&
        receipt.file_size_bytes === metadata.file_size_bytes,
    )
  }

  jobs(account: Account): UploadJob[] {
    return this.db
      .prepare(
        `SELECT p.id,status,attempts,retry_at_ms,retry_not_before_ms,auto_collector,error,
        json_extract(metadata,'$.file_size_bytes') AS total
        FROM pending_uploads p JOIN raw_data USING(space,id)
         WHERE p.space=? AND NOT EXISTS (SELECT 1 FROM copy_operations o WHERE o.space=p.space AND o.id=p.id)
         ORDER BY p.rowid`,
      )
      .all(scope(account))
      .map((row) => ({
        id: String(row.id),
        state: row.status as UploadJob['state'],
        attempts: Number(row.attempts),
        retryAt: row.retry_at_ms === null ? null : Number(row.retry_at_ms),
        ...(row.retry_not_before_ms !== null && {
          retryNotBefore: Number(row.retry_not_before_ms),
        }),
        auto: row.auto_collector as UploadJob['auto'],
        error: row.error === null ? null : String(row.error),
        sent: 0,
        total: Number(row.total),
      }))
  }

  enqueue(account: Account, id: string, auto: CollectorId | null) {
    const space = scope(account)
    if (auto !== null) {
      // A later setting change or a scan must never enqueue a historical file.
      // Only the transaction publishing a newly verified copy may insert auto jobs.
      if (!this.db.isTransaction || !this.settings.autoUpload(account, auto)) return
      this.db
        .prepare(
          `INSERT INTO pending_uploads(space,id,status,auto_collector)
          SELECT space,id,'queued',collector_id FROM capture_segments JOIN local_copies USING(space,id)
          WHERE space=? AND id=? AND collector_id=? AND state='writing'
          AND NOT EXISTS (SELECT 1 FROM upload_receipts WHERE space=? AND id=?)
          ON CONFLICT(space,id) DO NOTHING`,
        )
        .run(space, id, auto, space, id)
    } else {
      this.get(account, id)
      this.db
        .prepare(
          `INSERT INTO pending_uploads(space,id,status) VALUES (?,?,'queued')
          ON CONFLICT(space,id) DO UPDATE SET status='queued', attempts=0,
            auto_collector=NULL,retry_at_ms=NULL,error=NULL WHERE status<>'sending'`,
        )
        .run(space, id)
    }
  }

  updateJob(account: Account, job: UploadJob) {
    if (job.state === 'sending') this.assertAvailable(scope(account), job.id)
    if (
      [job.attempts, job.retryAt ?? 0, job.retryNotBefore ?? 0].some(
        (value) => !Number.isSafeInteger(value) || value < 0,
      )
    )
      throw new StorageError('上传重试参数无效。')
    this.db
      .prepare(
        `UPDATE pending_uploads SET status=?,attempts=?,retry_at_ms=?,retry_not_before_ms=?,auto_collector=?,error=?
      WHERE space=? AND id=?`,
      )
      .run(
        job.state,
        job.attempts,
        job.retryAt,
        job.retryNotBefore ?? null,
        job.auto,
        job.error,
        scope(account),
        job.id,
      )
  }

  cancelJob(account: Account, id: string) {
    this.db.prepare('DELETE FROM pending_uploads WHERE space=? AND id=?').run(scope(account), id)
  }

  async save(
    account: DataScope,
    path: string,
    durationMs: number,
    form: ImportForm,
  ): Promise<void> {
    return this.submit(account, {
      path,
      durationMs,
      form,
      collectorId: 'file-import',
      taskId: uuid7(),
      segment: 1,
    })
  }

  async submit(account: DataScope, artifact: AudioArtifact): Promise<void> {
    const { collectorId, taskId, segment } = artifact
    if (
      (collectorId !== 'file-import' && collectorId !== 'microphone') ||
      !uuidPattern.test(taskId) ||
      !Number.isSafeInteger(segment) ||
      segment < 1
    )
      throw new StorageError('采集任务或分段编号无效。')
    // Recheck duplicate submissions against the durable copy, even for concurrent calls.
    const key = `${spaceKey(account)}:${taskId}:${segment}`
    const prior = this.submitting.get(key)
    const write = prior
      ? prior.then(() => this.saveCopy(account, artifact))
      : this.saveCopy(account, artifact)
    this.submitting.set(key, write)
    try {
      await write
    } catch (error) {
      throw fileError(error)
    } finally {
      if (this.submitting.get(key) === write) this.submitting.delete(key)
    }
  }

  private async saveCopy(account: DataScope, artifact: AudioArtifact): Promise<void> {
    const { path, durationMs, form, collectorId, taskId, segment } = artifact
    const microphone = collectorId === 'microphone'
    const space = spaceKey(account)
    // Never enable an upload retroactively while a large file is being copied.
    const auto = account !== 'local' && this.settings.autoUpload(account, collectorId)
    const endedAt = validate(form, durationMs)
    const selected = selection
    const before = fingerprint(path)
    if (microphone) await validateWave(path, before.size, durationMs)
    else if (
      selected?.path !== path ||
      selected.key !== before.key ||
      selected.durationMs !== durationMs
    ) {
      throw new StorageError('文件已变化，请重新选择。')
    }
    const sha256 = await digest(path)
    if (fingerprint(path).key !== before.key) {
      throw new StorageError('文件已变化，请重新选择。')
    }
    const existing = this.db
      .prepare(
        `SELECT id,collector_id,metadata,state FROM capture_segments
       JOIN raw_data USING(space,id) LEFT JOIN local_copies USING(space,id)
       WHERE space=? AND task_id=? AND segment=?`,
      )
      .get(space, taskId, segment)
    const id = existing ? String(existing.id) : uuid7()
    return this.withCopy(space, id, 'write', async () => {
      const metadata: Metadata = {
        id,
        type: 'audio',
        source_type: microphone ? 'microphone' : form.voiceRecorder ? 'voice_recorder' : null,
        source_id: null,
        capture_device_id: this.deviceId,
        started_at: form.startedAt,
        ended_at: endedAt,
        timezone: form.timezone,
        file_name: microphone ? `mic-${id}.wav` : basename(path),
        media_type: microphone ? 'audio/wav' : 'audio/mp4',
        format: null,
        file_size_bytes: before.size,
        sha256,
        capture_note: form.note || null,
      }
      const dir = join(this.root, space)
      const target = join(dir, managedName(metadata))
      if (existing) {
        if (
          existing.collector_id !== collectorId ||
          !isDeepStrictEqual(decodeMetadata(String(existing.metadata)), metadata)
        )
          throw new StorageError('采集分段已存在，内容或采集字段不一致。')
        if (existing.state === null) throw new StorageError('该分段的本地副本已移除。')
        if (existing.state === 'ready' || lstatSync(target, { throwIfNoEntry: false })) {
          await this.verify(space, metadata, String(existing.state))
          return
        }
      }
      await checkSpace(this.root, before.size)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (!lstatSync(dir).isDirectory()) throw new StorageError('本地存储目录不可用。')
      transaction(this.db, () => {
        if (existing) {
          this.db
            .prepare("UPDATE local_copies SET state='writing' WHERE space=? AND id=?")
            .run(space, id)
          return
        }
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
        this.db
          .prepare(
            'INSERT INTO capture_segments(space,id,task_id,collector_id,segment) VALUES(?,?,?,?,?)',
          )
          .run(space, id, taskId, collectorId, segment)
      })
      try {
        await copyExclusive(path, target)
      } catch (error) {
        this.setState(space, id, 'writing', 'incomplete')
        throw error
      }
      await this.verify(
        space,
        metadata,
        'writing',
        auto && !existing ? collectorId : undefined,
        true,
      )
    })
  }

  get(account: DataScope, id: string): { metadata: Metadata; path: string } {
    const space = spaceKey(account)
    this.assertAvailable(space, id)
    return this.lookup(space, id)
  }

  private lookup(space: string, id: string) {
    const row = this.db
      .prepare(
        "SELECT metadata FROM raw_data JOIN local_copies USING(space,id) WHERE space=? AND id=? AND state='ready'",
      )
      .get(space, id)
    if (!row || !uuidPattern.test(id)) throw new StorageError('未找到本地录音。')
    const metadata = decodeMetadata(String(row.metadata))
    if (metadata.id !== id) throw new StorageError('本地索引不一致。')
    try {
      const { path } = copyPath(join(this.root, space), metadata)
      return { metadata, path }
    } catch (error) {
      const safe = fileError(error)
      if (safe instanceof CopyError && safe.code === 'copy-incomplete')
        this.setState(space, id, 'ready', 'incomplete')
      throw safe
    }
  }

  async verified(account: DataScope, id: string) {
    const space = spaceKey(account)
    return this.withCopy(space, id, 'read', () =>
      this.verify(space, this.lookup(space, id).metadata, 'ready'),
    )
  }

  async withUpload<T>(
    account: Account,
    id: string,
    send: (copy: { metadata: Metadata; path: string }) => Promise<T>,
  ) {
    const space = scope(account)
    return this.withCopy(space, id, 'read', async () =>
      send(await this.verify(space, this.lookup(space, id).metadata, 'ready')),
    )
  }

  rename(owner: DataScope, id: string, name: string) {
    this.assertAvailable(spaceKey(owner), id)
    this.operations.rename(owner, id, name)
  }

  async claim(account: Account, id: string, guard: () => void) {
    return this.withCopy('local', id, 'write', () =>
      this.withCopy(scope(account), id, 'write', async () => {
        const original = await this.verify('local', this.lookup('local', id).metadata, 'ready')
        return this.operations.claim(account, original, guard)
      }),
    )
  }

  async remove(
    owner: DataScope,
    id: string,
    trash: (path: string) => Promise<void>,
    guard: () => void,
  ) {
    const space = spaceKey(owner)
    return this.withCopy(space, id, 'write', async () => {
      const original = await this.verify(space, this.lookup(space, id).metadata, 'ready')
      guard()
      return this.operations.remove(owner, original, trash)
    })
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
          `INSERT INTO upload_receipts(space,id,receipt,confirmed_at_ms) VALUES (?,?,?,?)
           ON CONFLICT(space,id) DO UPDATE SET receipt=excluded.receipt,
             confirmed_at_ms=CASE WHEN json_extract(receipt,'$.uploaded_at')=json_extract(excluded.receipt,'$.uploaded_at')
                 THEN COALESCE(confirmed_at_ms,excluded.confirmed_at_ms)
                 ELSE excluded.confirmed_at_ms END`,
        )
        .run(scope(account), receipt.id, JSON.stringify(receipt), Date.now())
      this.cancelJob(account, receipt.id)
    })
  }

  close(): void {
    this.db.close()
  }
}
