import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CredentialError, CredentialVault } from '../../src/infrastructure/credentials'

const a = { instanceId: '01941f29-7c00-7a31-8d92-34a6d38c1e72', userId: 1 }
const b = { ...a, userId: 2 }
const other = { ...a, instanceId: '01941f29-7c00-7a31-8d92-34a6d38c1e73' }
const sample = 'synthetic-test-token'
let db: DatabaseSync

beforeEach(() => {
  db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE credentials (
    instance_id TEXT NOT NULL, user_id INTEGER NOT NULL CHECK(user_id > 0),
    ciphertext BLOB NOT NULL CHECK(length(ciphertext) > 0), PRIMARY KEY(instance_id,user_id)) STRICT`)
})
afterEach(() => db.close())

// Simulated provider: opaque handles into an in-memory map, never a real keychain.
function fixture() {
  const values = new Map<string, string>()
  const storage = {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'kwallet6'),
    encryptString: vi.fn((text: string) => {
      const handle = `handle-${values.size}`
      values.set(handle, text)
      return Buffer.from(handle)
    }),
    decryptString: vi.fn((buffer: Buffer) => {
      const value = values.get(buffer.toString())
      if (!value) throw new Error('private error')
      return value
    }),
  }
  return { storage, vault: new CredentialVault(db, storage, 'linux') }
}

it.each(['darwin', 'win32'] as const)('%s 不触碰 Linux 专用方法', (platform) => {
  const { storage } = fixture()
  storage.getSelectedStorageBackend.mockImplementation(() => {
    throw new Error('linux-only')
  })
  const vault = new CredentialVault(db, storage, platform)
  vault.saveSession(session)
  expect(vault.loadSession(origin, a.instanceId, deviceId)).toEqual(session)
  expect(storage.getSelectedStorageBackend).not.toHaveBeenCalled()
})

it('更换实例后原账号无可恢复的凭据', () => {
  const { vault } = fixture()
  vault.saveSession(session)
  vault.saveSession({
    ...session,
    origin: 'https://second.example.org',
    instanceId: other.instanceId,
  })
  expect(db.prepare('SELECT instance_id FROM credentials').all()).toEqual([
    { instance_id: other.instanceId },
  ])
  expect(() => vault.loadSession(origin, a.instanceId, deviceId)).toThrow(CredentialError)
})

it.each([b, other])('拒绝被调换到其他用户或实例的密文', (target) => {
  const { vault } = fixture()
  vault.saveSession(session)
  db.prepare('UPDATE credentials SET instance_id=?,user_id=?').run(target.instanceId, target.userId)
  expect(() => vault.loadSession(origin, target.instanceId, deviceId)).toThrow(CredentialError)
})

it.each(['basic_text', 'unknown', 'unavailable'])('拒绝 %s 后端，仍允许本地退出', (backend) => {
  const { vault, storage } = fixture()
  vault.saveSession(session)
  storage.getSelectedStorageBackend.mockReturnValue(backend)
  storage.isEncryptionAvailable.mockReturnValue(backend !== 'unavailable')
  expect(() => vault.saveSession(session)).toThrow(CredentialError)
  expect(() => vault.loadSession(origin, a.instanceId, deviceId)).toThrow(CredentialError)
  expect(storage.encryptString).toHaveBeenCalledTimes(1)
  expect(storage.decryptString).not.toHaveBeenCalled()
  vault.forgetSession()
  expect(vault.loadSession(origin, a.instanceId, deviceId)).toBeNull()
})

it('加密失败或返回原文不能覆盖已有密文，异常不泄露凭据', () => {
  const { vault, storage } = fixture()
  vault.saveSession(session)
  storage.encryptString
    .mockImplementationOnce((text) => {
      throw new Error(text)
    })
    .mockImplementationOnce((text) => Buffer.from(text))
  expect(() => vault.saveSession(session)).toThrow(new CredentialError())
  expect(() => vault.saveSession(session)).toThrow(CredentialError)
  expect(vault.loadSession(origin, a.instanceId, deviceId)).toEqual(session)
  storage.decryptString.mockReturnValueOnce('not-json')
  expect(() => vault.loadSession(origin, a.instanceId, deviceId)).toThrow(CredentialError)
  db.exec("UPDATE credentials SET ciphertext=x'0001'")
  expect(() => vault.loadSession(origin, a.instanceId, deviceId)).toThrow(new CredentialError())
})

const origin = 'https://example.org:20002'
const deviceId = '01941f29-7c00-7a31-8d92-34a6d38c1e77'
const session = {
  origin,
  instanceId: a.instanceId,
  deviceId,
  login: {
    access_token: sample,
    expires_at: '2020-01-01T00:00:00.123456Z',
    user: { id: a.userId, username: 'sample-user', display_name: '合成用户', is_admin: false },
  },
}

it('单账号加密快照跨重建可读取，过期由身份层判定，后续登录只保留一个账号', () => {
  const { storage, vault } = fixture()
  expect(vault.loadSession(origin, a.instanceId, deviceId)).toBeNull()
  vault.saveSession(session)
  expect(new CredentialVault(db, storage).loadSession(origin, a.instanceId, deviceId)).toEqual(
    session,
  )
  const bytes = Buffer.from(
    db.prepare('SELECT ciphertext FROM credentials').get()!.ciphertext as Uint8Array,
  )
  for (const text of [
    origin,
    deviceId,
    sample,
    session.login.expires_at,
    session.login.user.username,
    session.login.user.display_name,
  ])
    expect(bytes.includes(text)).toBe(false)
  const next = {
    ...session,
    login: { ...session.login, user: { ...session.login.user, id: b.userId } },
  }
  vault.saveSession(next)
  expect(db.prepare('SELECT count(*) AS n FROM credentials').get()?.n).toBe(1)
  expect(vault.loadSession(origin, a.instanceId, deviceId)).toEqual(next)
  storage.isEncryptionAvailable.mockReturnValue(false)
  storage.decryptString.mockClear()
  expect(() => vault.loadSession(origin, a.instanceId, deviceId)).toThrow(CredentialError)
  vault.forgetSession()
  expect(storage.decryptString).not.toHaveBeenCalled()
  expect(vault.loadSession(origin, a.instanceId, deviceId)).toBeNull()
})

it('绑定完整地址、实例、安装身份、账号，拒绝替换和多条凭据', () => {
  const { vault } = fixture()
  vault.saveSession(session)
  expect(() => vault.loadSession('https://example.org', a.instanceId, deviceId)).toThrow(
    CredentialError,
  )
  expect(() => vault.loadSession(origin, other.instanceId, deviceId)).toThrow(CredentialError)
  expect(() => vault.loadSession(origin, a.instanceId, other.instanceId)).toThrow(CredentialError)
  db.exec('UPDATE credentials SET user_id = 2')
  expect(() => vault.loadSession(origin, a.instanceId, deviceId)).toThrow(CredentialError)
  db.exec('UPDATE credentials SET user_id = 1')
  db.exec('INSERT INTO credentials SELECT instance_id,2,ciphertext FROM credentials')
  expect(() => vault.loadSession(origin, a.instanceId, deviceId)).toThrow(CredentialError)
  vault.forgetSession()
  expect(vault.loadSession(origin, b.instanceId, deviceId)).toBeNull()
})

it('拒绝损坏密文、旧明文格式及不安全的密钥后端', () => {
  const { vault, storage } = fixture()
  storage.encryptString.mockImplementationOnce((text) => Buffer.from(text))
  expect(() => vault.saveSession(session)).toThrow(CredentialError)
  storage.getSelectedStorageBackend.mockReturnValueOnce('basic_text')
  expect(() => vault.saveSession(session)).toThrow(CredentialError)
  db.prepare('INSERT INTO credentials VALUES(?,?,?)').run(
    a.instanceId,
    a.userId,
    Buffer.from(sample),
  )
  expect(() => vault.loadSession(origin, a.instanceId, deviceId)).toThrow(CredentialError)
  vault.saveSession(session)
  const bytes = Buffer.from(
    db.prepare('SELECT ciphertext FROM credentials').get()!.ciphertext as Uint8Array,
  )
  bytes[bytes.length - 1] = bytes.readUInt8(bytes.length - 1) ^ 1
  db.prepare('UPDATE credentials SET ciphertext=?').run(bytes)
  expect(() => vault.loadSession(origin, a.instanceId, deviceId)).toThrow(new CredentialError())
})

it('替换时遇到数据库错误仍保留原会话且不泄露故障详情', () => {
  const { vault } = fixture()
  vault.saveSession(session)
  db.exec(
    `CREATE TRIGGER reject BEFORE INSERT ON credentials BEGIN SELECT RAISE(ABORT,'synthetic-sensitive-error'); END`,
  )
  expect(() => vault.saveSession({ ...session, instanceId: other.instanceId })).toThrow(
    new CredentialError(),
  )
  expect(vault.loadSession(origin, a.instanceId, deviceId)).toEqual(session)
})

it.each([
  { ...session, origin: 'http://example.org' },
  { ...session, origin: origin + '/extra' },
  { ...session, deviceId: 'invalid' },
  { ...session, login: { ...session.login, expires_at: '2026-02-30T00:00:00.000000Z' } },
  { ...session, login: { ...session.login, password: 'never-persist' } },
  { ...session, login: { ...session.login, user: { ...session.login.user, id: 0 } } },
  { ...session, login: { ...session.login, user: { ...session.login.user, is_admin: 1 } } },
])('拒绝非规范的会话快照 #%#', (invalid) => {
  const { vault } = fixture()
  expect(() => vault.saveSession(invalid as typeof session)).toThrow(CredentialError)
  expect(vault.loadSession(origin, a.instanceId, deviceId)).toBeNull()
})
