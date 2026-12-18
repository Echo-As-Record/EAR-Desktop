import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Account, DataScope } from '../../contracts/desktop'

export class StorageError extends Error {}
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function uuid7() {
  const bytes = randomBytes(16)
  bytes.writeUIntBE(Date.now(), 0, 6)
  bytes[6] = (bytes.readUInt8(6) & 15) | 0x70
  bytes[8] = (bytes.readUInt8(8) & 63) | 0x80
  const hex = bytes.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function installationId(db: DatabaseSync): string {
  const id = db.prepare('SELECT id FROM installation WHERE singleton = 1').get()?.id
  if (typeof id !== 'string' || !uuidPattern.test(id)) {
    throw new StorageError('本机身份缺失或损坏，请检查本地数据。')
  }
  return id
}

export function scope({ instanceId, userId }: Account) {
  if (!uuidPattern.test(instanceId) || !Number.isSafeInteger(userId) || userId < 1) {
    throw new StorageError('账号信息无效。')
  }
  return `${instanceId}_${userId}`
}

export function spaceKey(target: DataScope): string {
  return target === 'local' ? 'local' : scope(target)
}

export function parseScope(value: string): Account {
  const [instanceId = '', user] = value.split('_')
  const account = { instanceId, userId: Number(user) }
  if (scope(account) !== value) throw new StorageError('本地空间标识损坏。')
  return account
}
