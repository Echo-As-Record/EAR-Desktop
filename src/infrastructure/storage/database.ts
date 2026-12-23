import { DatabaseSync } from 'node:sqlite'
import { installationId, parseScope, StorageError, uuid7, uuidPattern } from './identity'

export function transaction(db: DatabaseSync, run: () => void) {
  db.exec('BEGIN IMMEDIATE')
  try {
    run()
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

// Version zero is either an empty database or exactly the e080c81 desktop schema.
function migrateInitial(db: DatabaseSync, tables: string[]) {
  const existing = tables.length > 0
  if (existing) {
    const columns = db
      .prepare('PRAGMA table_info(items)')
      .all()
      .map((row) => row.name)
    if (
      tables.join(',') !== 'installation,items' ||
      columns.join(',') !== 'space,id,metadata,receipt'
    )
      throw new StorageError('无法识别本地数据库，已停止升级。')
  }
  if (!existing) {
    db.exec(
      'CREATE TABLE installation (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), id TEXT NOT NULL)',
    )
    db.prepare('INSERT INTO installation VALUES (1, ?)').run(uuid7())
  }
  installationId(db)
  createDataTables(db)
  if (existing) {
    const keys = db.prepare('SELECT space, id FROM items').iterate()
    const spaceInsert = db.prepare(
      'INSERT INTO spaces VALUES (?,?,?) ON CONFLICT(space) DO NOTHING',
    )
    for (const row of keys) {
      const account = parseScope(String(row.space))
      if (!uuidPattern.test(String(row.id))) throw new StorageError('旧索引的原始数据 ID 无效。')
      spaceInsert.run(String(row.space), account.instanceId, account.userId)
    }
    db.exec(`
      INSERT INTO raw_data SELECT space,id,metadata FROM items ORDER BY rowid;
      INSERT INTO local_copies SELECT space,id,'ready' FROM items;
      INSERT INTO upload_receipts SELECT space,id,receipt FROM items WHERE receipt IS NOT NULL;
      DROP TABLE items;
    `)
  }
}

function createDataTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE spaces (
      space TEXT PRIMARY KEY, instance_id TEXT, user_id INTEGER,
      UNIQUE(instance_id, user_id),
      CHECK ((space = 'local' AND instance_id IS NULL AND user_id IS NULL) OR
             (space <> 'local' AND instance_id IS NOT NULL AND user_id IS NOT NULL AND
              user_id > 0 AND space = instance_id || '_' || user_id))
    ) STRICT;
    CREATE TABLE raw_data (
      space TEXT NOT NULL REFERENCES spaces(space), id TEXT NOT NULL,
      metadata TEXT NOT NULL CHECK(json_valid(metadata) AND json_extract(metadata, '$.id') IS id),
      PRIMARY KEY(space, id)
    ) STRICT;
    CREATE TABLE local_copies (
      space TEXT NOT NULL, id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('writing','ready','incomplete')),
      PRIMARY KEY(space, id), FOREIGN KEY(space,id) REFERENCES raw_data(space,id)
    ) STRICT;
    CREATE TABLE upload_receipts (
      space TEXT NOT NULL, id TEXT NOT NULL,
      receipt TEXT NOT NULL CHECK(json_valid(receipt) AND json_extract(receipt, '$.id') IS id),
      PRIMARY KEY(space,id), FOREIGN KEY(space,id) REFERENCES raw_data(space,id)
    ) STRICT;
  `)
}

const v1Tables = 'installation,local_copies,raw_data,spaces,upload_receipts'
const v2Tables =
  'credentials,diagnostics,installation,local_copies,raw_data,settings,spaces,upload_receipts'
const v3Tables =
  'copy_operations,credentials,diagnostics,display_names,installation,local_copies,pending_uploads,raw_data,settings,spaces,upload_receipts'
const v4Tables = `capture_segments,${v3Tables}`

function migrateSettings(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE settings (
      scope TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(scope,name)
    ) STRICT;
    CREATE TABLE credentials (
      instance_id TEXT NOT NULL, user_id INTEGER NOT NULL CHECK(user_id > 0),
      ciphertext BLOB NOT NULL CHECK(length(ciphertext) > 0),
      PRIMARY KEY(instance_id,user_id)
    ) STRICT;
    CREATE TABLE diagnostics (
      sequence INTEGER PRIMARY KEY, at_ms INTEGER NOT NULL,
      operation TEXT NOT NULL, code TEXT NOT NULL
    ) STRICT;
  `)
}

// SQLite rewrites FK targets on rename. Rebuild the complete dependency chain,
// copying parents first and dropping children first with foreign_keys still on.
function rebuildAccountTables(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE spaces RENAME TO old_spaces;
    ALTER TABLE raw_data RENAME TO old_raw_data;
    ALTER TABLE local_copies RENAME TO old_local_copies;
    ALTER TABLE upload_receipts RENAME TO old_upload_receipts;
  `)
  createDataTables(db)
  db.exec(`
    INSERT INTO spaces SELECT * FROM old_spaces;
    INSERT INTO raw_data(rowid,space,id,metadata) SELECT rowid,* FROM old_raw_data;
    INSERT INTO local_copies SELECT * FROM old_local_copies;
    INSERT INTO upload_receipts SELECT * FROM old_upload_receipts;
    DROP TABLE old_upload_receipts;
    DROP TABLE old_local_copies;
    DROP TABLE old_raw_data;
    DROP TABLE old_spaces;
  `)
}

function addLocalSpace(db: DatabaseSync) {
  db.exec(`
    INSERT INTO spaces VALUES ('local', NULL, NULL);
    CREATE TABLE display_names (
      space TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL,
      PRIMARY KEY(space,id), FOREIGN KEY(space,id) REFERENCES raw_data(space,id)
    ) STRICT;
    CREATE TABLE pending_uploads (
      space TEXT NOT NULL CHECK(space <> 'local'), id TEXT NOT NULL,
      PRIMARY KEY(space,id), FOREIGN KEY(space,id) REFERENCES raw_data(space,id)
    ) STRICT;
    CREATE TABLE copy_operations (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('claim','remove')),
      space TEXT NOT NULL, phase TEXT NOT NULL CHECK(phase IN ('prepared','committed'))
    ) STRICT;
  `)
}

// Task identities exist only in Desktop. Older files have no trustworthy association.
function addCaptureSegments(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE capture_segments (
      space TEXT NOT NULL, id TEXT NOT NULL,
      task_id TEXT NOT NULL, collector_id TEXT NOT NULL,
      segment INTEGER NOT NULL CHECK(segment >= 1),
      PRIMARY KEY(space,id), UNIQUE(space,task_id,segment),
      FOREIGN KEY(space,id) REFERENCES raw_data(space,id) ON DELETE CASCADE
    ) STRICT;
    PRAGMA user_version = 4;
  `)
}

// Before v5 a pending row only meant “retry manually”. Never promote those
// historical rows to a network action or infer a cleanup date from server time.
function addUploadQueue(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE pending_uploads ADD COLUMN status TEXT NOT NULL DEFAULT 'paused'
      CHECK(status IN ('queued','sending','waiting','paused','blocked'));
    ALTER TABLE pending_uploads ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0);
    ALTER TABLE pending_uploads ADD COLUMN retry_at_ms INTEGER CHECK(retry_at_ms >= 0);
    ALTER TABLE pending_uploads ADD COLUMN retry_not_before_ms INTEGER CHECK(retry_not_before_ms >= 0);
    ALTER TABLE pending_uploads ADD COLUMN auto_collector TEXT CHECK(auto_collector IN ('file-import','microphone'));
    ALTER TABLE pending_uploads ADD COLUMN error TEXT;
    ALTER TABLE upload_receipts ADD COLUMN confirmed_at_ms INTEGER CHECK(confirmed_at_ms >= 0);
    CREATE INDEX receipt_retention ON upload_receipts(space, confirmed_at_ms);
    PRAGMA user_version = 5;
  `)
}

export function openDatabase(path: string, allowCreate: boolean) {
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL')
    transaction(db, () => {
      const version = db.prepare('PRAGMA user_version').get()?.user_version
      const tables = db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )
        .all()
        .map((row) => String(row.name))
      if (!allowCreate && !tables.length)
        throw new StorageError('本地数据库为空，不能重建安装身份。')
      if (version === 0) {
        migrateInitial(db, tables)
        migrateSettings(db)
        addLocalSpace(db)
      } else if (
        (version === 1 && tables.join(',') === v1Tables) ||
        (version === 2 && tables.join(',') === v2Tables)
      ) {
        rebuildAccountTables(db)
        if (version === 1) migrateSettings(db)
        addLocalSpace(db)
      } else if (!(
        (version === 3 && tables.join(',') === v3Tables) ||
        ((version === 4 || version === 5) && tables.join(',') === v4Tables)
      )) {
        throw new StorageError('本地数据库版本或结构不兼容，请勿重建。')
      }
      if (version !== 4 && version !== 5) addCaptureSegments(db)
      if (version !== 5) addUploadQueue(db)
      // Interrupted PUTs have unknown outcomes. They must retry using the
      // original account, ID, metadata and bytes, never a new import.
      db.exec("UPDATE pending_uploads SET status='queued', retry_at_ms=NULL WHERE status='sending'")
      installationId(db)
      if (
        !db
          .prepare(
            "SELECT 1 FROM spaces WHERE space='local' AND instance_id IS NULL AND user_id IS NULL",
          )
          .get()
      )
        throw new StorageError('未归属空间损坏，请检查备份。')
      if (db.prepare('PRAGMA foreign_key_check').get())
        throw new StorageError('数据关联损坏，请检查备份。')
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
