import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { LocalStore, StorageError } from '../../src/infrastructure/storage'
import { openDatabase, transaction } from '../../src/infrastructure/storage/database'
import { spaceKey } from '../../src/infrastructure/storage/identity'

const account = { instanceId: '01941f29-7c00-7a31-8d92-34a6d38c1e71', userId: 8 }
const device = '01941f29-7c00-7a31-8d92-34a6d38c1e72'
const id = '01941f29-7c00-7a31-8d92-34a6d38c1e73'
const space = `${account.instanceId}_${account.userId}`
const meta = {
  id,
  capture_device_id: device,
  type: 'audio',
  source_type: null,
  source_id: null,
  started_at: '2026-12-17T14:00:00Z',
  ended_at: '2026-12-17T14:00:01Z',
  timezone: null,
  file_size_bytes: 3,
  sha256: createHash('sha256').update('abc').digest('hex'),
  file_name: '合成.m4a',
  format: null,
  media_type: 'audio/mp4',
  capture_note: '合成\n测试',
}
const receipt = { id, sha256: meta.sha256, file_size_bytes: 3, uploaded_at: '2026-12-17T14:01:00Z' }
let root: string
let path: string
let file: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ear-schema-'))
  path = join(root, 'desktop.sqlite')
  file = join(root, space, `${id}.m4a`)
})
afterEach(() => {
  if (root.startsWith(join(tmpdir(), 'ear-schema-'))) rmSync(root, { recursive: true, force: true })
})

function demo() {
  const db = new DatabaseSync(path)
  db.exec(`CREATE TABLE installation(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL);
    CREATE TABLE items(space TEXT NOT NULL,id TEXT NOT NULL,metadata TEXT NOT NULL,receipt TEXT, PRIMARY KEY(space,id));`)
  db.prepare('INSERT INTO installation VALUES (1,?)').run(device)
  db.prepare('INSERT INTO items VALUES (?,?,?,?)').run(
    space,
    id,
    JSON.stringify(meta),
    JSON.stringify(receipt),
  )
  db.close()
  mkdirSync(join(root, space))
  writeFileSync(file, 'abc')
}

// Build the actual account-only layout. Never infer an old schema by downgrading
// user_version on a database produced by today's code.
function priorSchema(version: 1 | 2 | 3 | 4) {
  demo()
  const db = new DatabaseSync(path)
  try {
    // Batch only the fixture DDL and seed rows. The migration under test still
    // opens a fresh database connection after the old schema is committed.
    db.exec('BEGIN')
    db.exec(`
      ${
        version >= 3
          ? `CREATE TABLE spaces (
        space TEXT PRIMARY KEY, instance_id TEXT, user_id INTEGER, UNIQUE(instance_id,user_id),
        CHECK ((space='local' AND instance_id IS NULL AND user_id IS NULL) OR
               (space<>'local' AND instance_id IS NOT NULL AND user_id IS NOT NULL AND user_id>0
                AND space=instance_id || '_' || user_id))
      ) STRICT;`
          : `CREATE TABLE spaces(
        space TEXT PRIMARY KEY, instance_id TEXT NOT NULL, user_id INTEGER NOT NULL CHECK(user_id>0),
        UNIQUE(instance_id,user_id), CHECK(space=instance_id || '_' || user_id)
      ) STRICT;`
      }
      CREATE TABLE raw_data(
        space TEXT NOT NULL REFERENCES spaces(space), id TEXT NOT NULL,
        metadata TEXT NOT NULL CHECK(json_valid(metadata) AND json_extract(metadata, '$.id') IS id),
        PRIMARY KEY(space,id)
      ) STRICT;
      CREATE TABLE local_copies(
        space TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('writing','ready','incomplete')),
        PRIMARY KEY(space,id), FOREIGN KEY(space,id) REFERENCES raw_data(space,id)
      ) STRICT;
      CREATE TABLE upload_receipts(
        space TEXT NOT NULL, id TEXT NOT NULL,
        receipt TEXT NOT NULL CHECK(json_valid(receipt) AND json_extract(receipt, '$.id') IS id),
        PRIMARY KEY(space,id), FOREIGN KEY(space,id) REFERENCES raw_data(space,id)
      ) STRICT;
    `)
    db.prepare('INSERT INTO spaces VALUES (?,?,?)').run(space, account.instanceId, account.userId)
    db.exec(`
      INSERT INTO raw_data(rowid,space,id,metadata) SELECT 42,space,id,metadata FROM items;
      INSERT INTO local_copies SELECT space,id,'ready' FROM items;
      INSERT INTO upload_receipts SELECT space,id,receipt FROM items;
      DROP TABLE items;
      PRAGMA user_version=1;
    `)
    if (version >= 2) {
      db.exec(`
        CREATE TABLE settings(scope TEXT NOT NULL,name TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(scope,name)) STRICT;
        CREATE TABLE credentials(instance_id TEXT NOT NULL,user_id INTEGER NOT NULL CHECK(user_id>0),
          ciphertext BLOB NOT NULL CHECK(length(ciphertext)>0),PRIMARY KEY(instance_id,user_id)) STRICT;
        CREATE TABLE diagnostics(sequence INTEGER PRIMARY KEY,at_ms INTEGER NOT NULL,operation TEXT NOT NULL,code TEXT NOT NULL) STRICT;
        INSERT INTO settings VALUES ('global','paused','on');
        INSERT INTO credentials SELECT instance_id,user_id,x'010203' FROM spaces;
        INSERT INTO diagnostics VALUES (1,1,'startup','internal');
        PRAGMA user_version=2;
      `)
    }
    if (version >= 3) {
      db.exec(`
        INSERT INTO spaces VALUES ('local',NULL,NULL);
        CREATE TABLE display_names(space TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,
          PRIMARY KEY(space,id),FOREIGN KEY(space,id) REFERENCES raw_data(space,id)) STRICT;
        CREATE TABLE pending_uploads(space TEXT NOT NULL CHECK(space<>'local'),id TEXT NOT NULL,
          PRIMARY KEY(space,id),FOREIGN KEY(space,id) REFERENCES raw_data(space,id)) STRICT;
        CREATE TABLE copy_operations(id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('claim','remove')),
          space TEXT NOT NULL,phase TEXT NOT NULL CHECK(phase IN ('prepared','committed'))) STRICT;
        INSERT INTO display_names SELECT space,id,'本地展示名' FROM raw_data;
        PRAGMA user_version=3;
      `)
    }
    if (version === 4) {
      db.exec(`CREATE TABLE capture_segments (
         space TEXT NOT NULL, id TEXT NOT NULL, task_id TEXT NOT NULL, collector_id TEXT NOT NULL,
         segment INTEGER NOT NULL CHECK(segment>=1),PRIMARY KEY(space,id),UNIQUE(space,task_id,segment),
         FOREIGN KEY(space,id) REFERENCES raw_data(space,id) ON DELETE CASCADE) STRICT;
         INSERT INTO capture_segments SELECT space,id,id,'file-import',1 FROM raw_data;
         PRAGMA user_version=4;`)
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}

it('v1 升级至 v5 后原件、回执和安装身份不变，配置可跨启动恢复', () => {
  priorSchema(1)
  const unavailable = {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.alloc(0),
    decryptString: () => '',
  }
  const first = LocalStore.openProfile(root, unavailable)
  try {
    first.settings.paused = true
    first.settings.ensureInstance('https://example.org', account.instanceId, 'dev0-1')
    first.settings.setRetention(account, 30)
    expect(() =>
      first.credentials.saveSession({
        origin: 'https://example.org',
        instanceId: account.instanceId,
        deviceId: device,
        login: {
          access_token: 'synthetic',
          expires_at: '2099-01-01T00:00:00.000000Z',
          user: { id: account.userId, username: 'test', display_name: 'Test', is_admin: false },
        },
      }),
    ).toThrow()
    first.diagnostics.record('login', 'secure-storage')
    expect(first.store.deviceId).toBe(device)
  } finally {
    first.store.close()
  }
  const second = LocalStore.openProfile(root, unavailable)
  try {
    expect(second.settings.paused).toBe(true)
    expect(second.settings.retention(account)).toBe(30)
    expect(second.settings.instance('https://example.org')?.instanceId).toBe(account.instanceId)
    expect(
      second.credentials.loadSession('https://example.org', account.instanceId, device),
    ).toBeNull()
    expect(second.store.list(account)).toEqual([{ metadata: meta, receipt }])
    expect(readFileSync(file, 'utf8')).toBe('abc')
  } finally {
    second.store.close()
  }
  const check = new DatabaseSync(path, { readOnly: true })
  try {
    expect(check.prepare('PRAGMA user_version').get()?.user_version).toBe(5)
    expect(check.prepare('SELECT code FROM diagnostics').get()?.code).toBe('secure-storage')
  } finally {
    check.close()
  }
})

it('v2 升级保留原索引、凭据密文、配置、诊断和复合外键，支持同 ID 多空间', () => {
  priorSchema(2)
  const db = openDatabase(path, false)
  try {
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(5)
    expect(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(
      db
        .prepare(
          `SELECT r.rowid AS rowid,r.metadata,c.state,u.receipt FROM raw_data r
            JOIN local_copies c USING(space,id) JOIN upload_receipts u USING(space,id)`,
        )
        .get(),
    ).toEqual({
      rowid: 42,
      metadata: JSON.stringify(meta),
      receipt: JSON.stringify(receipt),
      state: 'ready',
    })
    expect(db.prepare('SELECT hex(ciphertext) AS value FROM credentials').get()?.value).toBe(
      '010203',
    )
    expect(db.prepare('SELECT value FROM settings').get()?.value).toBe('on')
    expect(db.prepare('SELECT code FROM diagnostics').get()?.code).toBe('internal')
    expect(db.prepare("SELECT * FROM spaces WHERE space='local'").get()).toEqual({
      space: 'local',
      instance_id: null,
      user_id: null,
    })
    expect(spaceKey('local')).toBe('local')
    expect(spaceKey(account)).toBe(space)
    expect(() => spaceKey({ ...account, userId: 0 })).toThrow(StorageError)
    expect(() => db.exec("INSERT INTO spaces VALUES ('other',NULL,NULL)")).toThrow(/CHECK/)
    expect(() => db.exec("UPDATE spaces SET user_id=1 WHERE space='local'")).toThrow(/CHECK/)
    db.prepare('INSERT INTO pending_uploads(space,id) VALUES (?,?)').run(space, id)
    expect(() =>
      db.prepare('INSERT INTO display_names VALUES (?,?,?)').run('local', id, '本机'),
    ).toThrow(/FOREIGN KEY/)
    db.prepare('INSERT INTO raw_data VALUES (?,?,?)').run('local', id, JSON.stringify(meta))
    db.prepare('INSERT INTO local_copies VALUES (?,?,?)').run('local', id, 'ready')
    db.prepare('INSERT INTO display_names VALUES (?,?,?)').run('local', id, '本机')
    db.prepare('INSERT INTO display_names VALUES (?,?,?)').run(space, id, '账号')
    expect(() =>
      db.prepare('INSERT INTO pending_uploads(space,id) VALUES (?,?)').run('local', id),
    ).toThrow(/CHECK/)
    const op = db.prepare('INSERT INTO copy_operations VALUES (?,?,?,?)')
    expect(() => op.run(device, 'unknown', space, 'prepared')).toThrow(/CHECK/)
    expect(() => op.run(device, 'claim', space, 'unknown')).toThrow(/CHECK/)
    op.run(device, 'remove', 'local', 'committed')
    op.run(id, 'claim', space, 'prepared')
  } finally {
    db.close()
  }
  const reopened = openDatabase(path, false)
  try {
    expect(reopened.prepare('SELECT COUNT(*) AS n FROM copy_operations').get()?.n).toBe(2)
    expect(reopened.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally {
    reopened.close()
  }
})

it('v3 资料升级保留展示名称和历史回执，不补造采集关联；任务表不能跨空间引用', () => {
  priorSchema(3)
  const store = new LocalStore(root)
  try {
    expect(store.list(account)).toEqual([{ metadata: meta, receipt, displayName: '本地展示名' }])
  } finally {
    store.close()
  }
  const db = openDatabase(path, false)
  try {
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(5)
    expect(db.prepare('SELECT * FROM capture_segments').all()).toEqual([])
    expect(() =>
      db
        .prepare('INSERT INTO capture_segments VALUES (?,?,?,?,?)')
        .run('local', id, device, 'file-import', 1),
    ).toThrow(/FOREIGN KEY/)
  } finally {
    db.close()
  }
})

it.each([3, 4] as const)('v%i 旧待传任务默认暂停，不追溯清理历史回执', (version) => {
  priorSchema(version)
  const legacy = new DatabaseSync(path)
  legacy.prepare('INSERT INTO pending_uploads VALUES (?,?)').run(space, id)
  legacy.close()
  const store = new LocalStore(root)
  try {
    expect(store.jobs(account)).toEqual([
      {
        id,
        state: 'paused',
        auto: null,
        error: null,
        attempts: 0,
        retryAt: null,
        sent: 0,
        total: 3,
      },
    ])
    const item = store.list(account)[0]!
    expect(item.pendingUpload).toBe(true)
    expect(item.receipt).toEqual(receipt)
    expect(item.capture?.collectorId).toBe(version === 4 ? 'file-import' : undefined)
    store.cancelJob(account, id)
    expect(store.due(account, Number.MAX_SAFE_INTEGER)).toEqual([])
    expect(store.list(account)[0]?.receipt).toEqual(receipt)
  } finally {
    store.close()
  }
})

it('v4 迁移末段故障回滚，旧待传意图及回执不变', () => {
  priorSchema(4)
  const db = new DatabaseSync(path)
  try {
    db.prepare('INSERT INTO pending_uploads VALUES (?,?)').run(space, id)
    db.exec('CREATE INDEX receipt_retention ON raw_data(space,id)')
    expect(() => openDatabase(path, false)).toThrow(/receipt_retention/)
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(4)
    expect(db.prepare('SELECT * FROM pending_uploads').get()).toEqual({ space, id })
    expect(db.prepare('SELECT * FROM upload_receipts').get()).toEqual({
      space,
      id,
      receipt: JSON.stringify(receipt),
    })
  } finally {
    db.close()
  }
})

it('v3 新建任务表失败，旧 schema 及原件不变', () => {
  priorSchema(3)
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE VIEW capture_segments AS SELECT 1')
    expect(() => openDatabase(path, false)).toThrow(/capture_segments/)
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(3)
    expect(db.prepare('SELECT name FROM display_names').get()?.name).toBe('本地展示名')
    expect(readFileSync(file, 'utf8')).toBe('abc')
  } finally {
    db.close()
  }
})

it.each([1, 2] as const)('v%i 升级末段失败，旧表、外键及版本完整回滚', (version) => {
  priorSchema(version)
  const db = new DatabaseSync(path)
  try {
    // The conflicting view fails CREATE TABLE only after the parent/child rebuild.
    db.exec('CREATE VIEW copy_operations AS SELECT 1')
    expect(() => openDatabase(path, false)).toThrow(/copy_operations/)
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(version)
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    expect(db.prepare('SELECT receipt FROM upload_receipts').get()?.receipt).toBe(
      JSON.stringify(receipt),
    )
    expect(db.prepare('SELECT id FROM installation').get()?.id).toBe(device)
    expect(db.prepare('SELECT COUNT(*) AS n FROM spaces').get()?.n).toBe(1)
    expect(() => db.exec("INSERT INTO spaces VALUES ('local',NULL,NULL)")).toThrow(/NOT NULL/)
    expect(readFileSync(file, 'utf8')).toBe('abc')
  } finally {
    db.close()
  }
})

it('联调版升级和再次打开均保留安装身份、原件、账号及回执', () => {
  demo()
  for (let n = 0; n < 2; n++) {
    const store = new LocalStore(root)
    try {
      expect(store.deviceId).toBe(device)
      expect(store.list(account)).toEqual([{ metadata: meta, receipt }])
      expect(store.list({ ...account, userId: 9 })).toEqual([])
      expect(readFileSync(store.get(account, id).path, 'utf8')).toBe('abc')
    } finally {
      store.close()
    }
  }
})

it('迁移中遇到错配的回执，整笔事务回滚且保留旧表和原件', () => {
  demo()
  const db = new DatabaseSync(path)
  try {
    db.prepare('UPDATE items SET receipt=?').run(JSON.stringify({ ...receipt, id: device }))
    expect(() => new LocalStore(root)).toThrow()
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(0)
    expect(db.prepare('SELECT id FROM items').get()?.id).toBe(id)
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='raw_data'").get()).toBeUndefined()
    expect(readFileSync(file, 'utf8')).toBe('abc')
  } finally {
    db.close()
  }
})

it.each([
  'PRAGMA user_version = 99',
  'DELETE FROM installation',
  "UPDATE installation SET id='broken'",
  'ALTER TABLE items ADD COLUMN unknown TEXT',
])('不覆盖未知版本或损坏的安装身份：%s', (sql) => {
  demo()
  const db = new DatabaseSync(path)
  db.exec(sql)
  db.close()
  expect(() => new LocalStore(root)).toThrow(StorageError)
})

it('已有账号目录时索引缺失不自动生成新安装身份', () => {
  mkdirSync(join(root, space))
  expect(() => new LocalStore(root)).toThrow(StorageError)
})

it('禁止跨空间引用原件，写入失败时回滚同一事务的其他变更', () => {
  demo()
  const db = openDatabase(path, false)
  try {
    expect(() =>
      transaction(db, () => {
        db.exec('DELETE FROM upload_receipts')
        db.prepare('INSERT INTO upload_receipts(space,id,receipt) VALUES (?,?,?)').run(
          `${account.instanceId}_9`,
          id,
          JSON.stringify(receipt),
        )
      }),
    ).toThrow(/FOREIGN KEY/)
    expect(db.prepare('SELECT id FROM upload_receipts').get()?.id).toBe(id)
  } finally {
    db.close()
  }
})

it.each([
  ['abc', 'ready'],
  ['xyz', 'incomplete'],
  ['a', 'incomplete'],
  [null, 'incomplete'],
])('恢复写入中副本 %s 为 %s，不重发也不删除', async (bytes, state) => {
  const db = openDatabase(path, true)
  db.prepare('INSERT INTO spaces VALUES (?,?,?)').run(space, account.instanceId, account.userId)
  db.prepare('INSERT INTO raw_data VALUES (?,?,?)').run(space, id, JSON.stringify(meta))
  db.prepare("INSERT INTO local_copies VALUES (?,?,'writing')").run(space, id)
  db.close()
  mkdirSync(join(root, space))
  if (bytes !== null) writeFileSync(file, bytes)
  const store = new LocalStore(root)
  try {
    expect(store.list(account)).toEqual([])
    await store.recover()
    await store.recover()
    expect(store.list(account)).toEqual(
      state === 'ready' ? [{ metadata: meta, receipt: null }] : [],
    )
    if (state === 'incomplete') expect(() => store.get(account, id)).toThrow(StorageError)
    if (bytes !== null) expect(readFileSync(file, 'utf8')).toBe(bytes)
  } finally {
    store.close()
  }
  const check = new DatabaseSync(path, { readOnly: true })
  try {
    expect(check.prepare('SELECT state FROM local_copies').get()?.state).toBe(state)
  } finally {
    check.close()
  }
})
