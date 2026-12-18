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
  vault.set(a, sample)
  expect(vault.get(a)).toBe(sample)
  expect(storage.getSelectedStorageBackend).not.toHaveBeenCalled()
})

it('按实例和账号隔离，更新或退出不影响其他空间，数据库只保存密文', () => {
  const { vault, storage } = fixture()
  expect(vault.get(a)).toBeNull()
  vault.set(a, sample)
  vault.set(b, 'synthetic-second')
  vault.set(other, 'synthetic-other')
  expect(
    db
      .prepare(
        'SELECT CAST(ciphertext AS TEXT) AS value FROM credentials WHERE user_id = 1 AND instance_id = ?',
      )
      .get(a.instanceId)?.value,
  ).toBe('handle-0')
  expect(new CredentialVault(db, storage).get(a)).toBe(sample)
  vault.set(a, 'synthetic-replaced')
  expect(vault.get(a)).toBe('synthetic-replaced')
  vault.clear(a)
  expect(vault.get(a)).toBeNull()
  expect(vault.get(b)).toBe('synthetic-second')
  expect(vault.get(other)).toBe('synthetic-other')
})

it.each([b, other])('拒绝被调换到其他用户或实例的密文', (target) => {
  const { vault } = fixture()
  vault.set(a, sample)
  db.prepare('UPDATE credentials SET instance_id=?,user_id=?').run(target.instanceId, target.userId)
  expect(() => vault.get(target)).toThrow(CredentialError)
})

it.each(['basic_text', 'unknown', 'unavailable'])('拒绝 %s 后端，仍允许本地退出', (backend) => {
  const { vault, storage } = fixture()
  vault.set(a, sample)
  storage.getSelectedStorageBackend.mockReturnValue(backend)
  storage.isEncryptionAvailable.mockReturnValue(backend !== 'unavailable')
  expect(() => vault.set(a, 'synthetic-replaced')).toThrow(CredentialError)
  expect(() => vault.get(a)).toThrow(CredentialError)
  expect(storage.encryptString).toHaveBeenCalledTimes(1)
  expect(storage.decryptString).not.toHaveBeenCalled()
  vault.clear(a)
  expect(vault.get(a)).toBeNull()
})

it('加密失败或返回原文不能覆盖已有密文，异常不泄露凭据', () => {
  const { vault, storage } = fixture()
  vault.set(a, sample)
  storage.encryptString
    .mockImplementationOnce((text) => {
      throw new Error(text)
    })
    .mockImplementationOnce((text) => Buffer.from(text))
  expect(() => vault.set(a, 'synthetic-replaced')).toThrow(new CredentialError())
  expect(() => vault.set(a, 'synthetic-replaced')).toThrow(CredentialError)
  expect(vault.get(a)).toBe(sample)
  storage.decryptString.mockReturnValueOnce('not-json')
  expect(() => vault.get(a)).toThrow(CredentialError)
  db.exec("UPDATE credentials SET ciphertext=x'0001'")
  expect(() => vault.get(a)).toThrow(new CredentialError())
})
