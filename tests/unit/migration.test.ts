import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { LocalStore, StorageError } from '../../src/infrastructure/storage'
import { openDatabase, transaction } from '../../src/infrastructure/storage/database'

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

it('v1 升级至 v2 后原件、回执和安装身份不变，配置可跨启动恢复', () => {
  demo()
  new LocalStore(root).close()
  const db = new DatabaseSync(path)
  db.exec(
    'DROP TABLE settings; DROP TABLE credentials; DROP TABLE diagnostics; PRAGMA user_version=1',
  )
  db.close()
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
    expect(check.prepare('PRAGMA user_version').get()?.user_version).toBe(2)
    expect(check.prepare('SELECT code FROM diagnostics').get()?.code).toBe('secure-storage')
  } finally {
    check.close()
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
        db.prepare('INSERT INTO upload_receipts VALUES (?,?,?)').run(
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
