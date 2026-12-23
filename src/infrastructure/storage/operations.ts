import { lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { link } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Account, DataScope, Metadata } from '../../contracts/desktop'
import { decodeMetadata, displayLabel, LibraryError } from '../../modules/raw-data'
import { transaction } from './database'
import { fileError, managedName, verifyFile } from './files'
import { parseScope, scope, spaceKey, StorageError } from './identity'

type Verified = { metadata: Metadata; path: string }
type Trash = (path: string) => Promise<void>

// All filenames come from the managed space and UUID, never from the renderer.
function managed(root: string, space: string, metadata: Metadata) {
  if (space !== 'local') parseScope(space)
  const dir = join(root, space)
  if (!lstatSync(dir).isDirectory()) throw new StorageError('无效的本地副本位置。')
  return join(dir, managedName(metadata))
}

function sameFile(a: string, b: string) {
  const first = lstatSync(a, { bigint: true, throwIfNoEntry: false })
  const second = lstatSync(b, { bigint: true, throwIfNoEntry: false })
  return (
    first?.isFile() &&
    second?.isFile() &&
    first.ino !== 0n &&
    first.dev === second.dev &&
    first.ino === second.ino
  )
}

export class CopyOperations {
  constructor(
    private readonly db: DatabaseSync,
    private readonly root: string,
  ) {}

  rename(owner: DataScope, id: string, input: string) {
    const name = displayLabel(input)
    const key = spaceKey(owner)
    if (
      !this.db
        .prepare("SELECT 1 FROM local_copies WHERE space=? AND id=? AND state='ready'")
        .get(key, id)
    )
      throw new StorageError('找不到可用的本地副本。')
    if (name)
      this.db
        .prepare(
          'INSERT INTO display_names(space,id,name) VALUES (?,?,?) ON CONFLICT(space,id) DO UPDATE SET name=excluded.name',
        )
        .run(key, id, name)
    else this.db.prepare('DELETE FROM display_names WHERE space=? AND id=?').run(key, id)
  }

  private finish(id: string) {
    this.db.prepare('DELETE FROM copy_operations WHERE id=?').run(id)
  }

  private metadata(space: string, id: string): Metadata {
    // An older build may have marked a copy incomplete after trash moved it.
    // The immutable record, not the current availability flag, defines its path.
    const row = this.db
      .prepare('SELECT metadata FROM raw_data WHERE space=? AND id=?')
      .get(space, id)
    if (!row) throw new StorageError('操作日志与本地索引不符。')
    const metadata = decodeMetadata(String(row.metadata))
    if (metadata.id !== id) throw new StorageError('操作日志与原始数据 ID 不符。')
    return metadata
  }

  // A hard link publishes the *same bytes* in the destination without overwriting
  // another file. Only release a redundant name after proving both identities.
  private settleClaim(id: string, key: string, committed: boolean) {
    const metadata = this.metadata(committed ? key : 'local', id)
    const source = managed(this.root, 'local', metadata)
    const target = managed(this.root, key, metadata)
    const keep = committed ? target : source
    const extra = committed ? source : target
    if (!lstatSync(keep, { throwIfNoEntry: false })?.isFile())
      throw new StorageError('转移的保留副本缺失，请检查备份。')
    if (sameFile(keep, extra)) unlinkSync(extra)
    this.finish(id)
  }

  async claim(account: Account, original: Verified, guard: () => void) {
    const key = scope(account)
    const { metadata, path } = original
    const { id } = metadata
    if (path !== managed(this.root, 'local', metadata))
      throw new StorageError('转入来源不是本机未归属资料。')
    const dir = join(this.root, key)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const destination = managed(this.root, key, metadata)
    if (
      lstatSync(destination, { throwIfNoEntry: false }) ||
      this.db.prepare('SELECT 1 FROM raw_data WHERE space=? AND id=?').get(key, id)
    )
      throw new StorageError('目标账号已有同 ID 资料，未覆盖。')
    guard()
    this.db
      .prepare("INSERT INTO copy_operations(id,kind,space,phase) VALUES (?,'claim',?,'prepared')")
      .run(id, key)
    try {
      await link(path, destination)
      await verifyFile(dir, metadata, true)
      guard()
      if (!sameFile(path, destination)) throw new StorageError('转入期间原件已改变。')
      transaction(this.db, () => {
        this.db
          .prepare(
            'INSERT INTO spaces(space,instance_id,user_id) VALUES (?,?,?) ON CONFLICT(space) DO NOTHING',
          )
          .run(key, account.instanceId, account.userId)
        this.db
          .prepare(
            "INSERT INTO raw_data(space,id,metadata) SELECT ?,id,metadata FROM raw_data WHERE space='local' AND id=?",
          )
          .run(key, id)
        this.db
          .prepare("INSERT INTO local_copies(space,id,state) VALUES (?,?,'ready')")
          .run(key, id)
        this.db
          .prepare("UPDATE display_names SET space=? WHERE space='local' AND id=?")
          .run(key, id)
        this.db
          .prepare("UPDATE capture_segments SET space=? WHERE space='local' AND id=?")
          .run(key, id)
        this.db
          .prepare("INSERT INTO pending_uploads(space,id,status) VALUES (?,?,'queued')")
          .run(key, id)
        this.db.prepare("DELETE FROM local_copies WHERE space='local' AND id=?").run(id)
        this.db.prepare("DELETE FROM raw_data WHERE space='local' AND id=?").run(id)
        this.db.prepare("UPDATE copy_operations SET phase='committed' WHERE id=?").run(id)
      })
    } catch (error) {
      this.settleClaim(id, key, false)
      if ((error as NodeJS.ErrnoException).code === 'EXDEV')
        throw new StorageError('资料目录必须在同一文件系统内，未转入。')
      throw error
    }
    this.settleClaim(id, key, true)
  }

  private settleRemove(key: string, id: string) {
    const missing = !lstatSync(managed(this.root, key, this.metadata(key, id)), {
      throwIfNoEntry: false,
    })
    transaction(this.db, () => {
      if (missing) {
        this.db.prepare('DELETE FROM pending_uploads WHERE space=? AND id=?').run(key, id)
        this.db.prepare('DELETE FROM display_names WHERE space=? AND id=?').run(key, id)
        this.db.prepare('DELETE FROM local_copies WHERE space=? AND id=?').run(key, id)
        // Retain the upload receipt and immutable source record when a server copy exists.
        this.db
          .prepare(
            'DELETE FROM raw_data WHERE space=? AND id=? AND NOT EXISTS (SELECT 1 FROM upload_receipts WHERE space=? AND id=?)',
          )
          .run(key, id, key, id)
      }
      this.finish(id)
    })
    return missing
  }

  async remove(owner: DataScope, original: Verified, trash: Trash) {
    const key = spaceKey(owner)
    const id = original.metadata.id
    if (original.path !== managed(this.root, key, original.metadata))
      throw new StorageError('本地副本与目标不符。')
    this.db
      .prepare("INSERT INTO copy_operations(id,kind,space,phase) VALUES (?,'remove',?,'prepared')")
      .run(id, key)
    try {
      await trash(original.path)
    } catch (error) {
      this.settleRemove(key, id)
      throw fileError(error)
    }
    if (!this.settleRemove(key, id)) throw new StorageError('未能移入系统回收站，已保留副本。')
  }

  recover() {
    let unresolved = false
    for (const row of this.db.prepare('SELECT * FROM copy_operations').all()) {
      const key = String(row.space),
        id = String(row.id)
      try {
        if (row.kind === 'remove') this.settleRemove(key, id)
        else {
          parseScope(key)
          const committed = row.phase === 'committed'
          this.settleClaim(id, key, committed)
        }
      } catch (error) {
        // Preserve the journal and all uncertain bytes. Only isolate a single
        // bad record / unavailable path; database errors still abort startup.
        if (!(
          error instanceof StorageError ||
          error instanceof LibraryError ||
          (error as NodeJS.ErrnoException)?.syscall
        ))
          throw error
        unresolved = true
      }
    }
    return unresolved
  }
}
