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
  db.exec(`
    CREATE TABLE spaces (
      space TEXT PRIMARY KEY, instance_id TEXT NOT NULL, user_id INTEGER NOT NULL CHECK(user_id > 0),
      UNIQUE(instance_id, user_id), CHECK(space = instance_id || '_' || user_id)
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
  if (existing) {
    const keys = db.prepare('SELECT space, id FROM items').iterate()
    const spaceInsert = db.prepare(
      'INSERT INTO spaces VALUES (?,?,?) ON CONFLICT(space) DO NOTHING',
    )
    for (const row of keys) {
      const account = parseScope(String(row.space))
      if (!uuidPattern.test(String(row.id))) throw new StorageError('旧索引的原件 ID 无效。')
      spaceInsert.run(String(row.space), account.instanceId, account.userId)
    }
    db.exec(`
      INSERT INTO raw_data SELECT space,id,metadata FROM items ORDER BY rowid;
      INSERT INTO local_copies SELECT space,id,'ready' FROM items;
      INSERT INTO upload_receipts SELECT space,id,receipt FROM items WHERE receipt IS NOT NULL;
      DROP TABLE items;
    `)
  }
  db.exec('PRAGMA user_version = 1')
}

const v1Tables = 'installation,local_copies,raw_data,spaces,upload_receipts'
const v2Tables =
  'credentials,diagnostics,installation,local_copies,raw_data,settings,spaces,upload_receipts'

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
    PRAGMA user_version = 2;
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
      } else if (version === 1 && tables.join(',') === v1Tables) {
        migrateSettings(db)
      } else if (version !== 2 || tables.join(',') !== v2Tables) {
        throw new StorageError('本地数据库版本或结构不兼容，请勿重建。')
      }
      installationId(db)
      if (db.prepare('PRAGMA foreign_key_check').get())
        throw new StorageError('数据关联损坏，请检查备份。')
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
