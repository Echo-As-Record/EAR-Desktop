import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Login } from '../../contracts/desktop'
import { transaction } from '../storage/database'
import { uuidPattern } from '../storage/identity'

export type SavedSession = { origin: string; instanceId: string; deviceId: string; login: Login }

/** Provided by the main process after Electron is ready. Never sent across IPC. */
export interface SecureStorage {
  isEncryptionAvailable(): boolean
  getSelectedStorageBackend?(): string
  encryptString(value: string): Buffer
  decryptString(value: Buffer): string
}

export class CredentialError extends Error {
  constructor() {
    super('无法安全存取账号凭据，请检查系统安全存储。')
  }
}

// Never include the provider/SQLite error or its cause: it could contain private data.
function guarded<T>(operation: () => T): T {
  try {
    return operation()
  } catch {
    throw new CredentialError()
  }
}

function validToken(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9._~+/-]+=*$/.test(value)
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  )
}

function validate(value: unknown): asserts value is SavedSession {
  if (!fields(value, ['origin', 'instanceId', 'deviceId', 'login'])) throw new CredentialError()
  const { origin, instanceId, deviceId, login } = value
  if (
    typeof origin !== 'string' ||
    !origin.startsWith('https://') ||
    new URL(origin).origin !== origin ||
    typeof instanceId !== 'string' ||
    !uuidPattern.test(instanceId) ||
    typeof deviceId !== 'string' ||
    !uuidPattern.test(deviceId) ||
    !fields(login, ['access_token', 'user', 'expires_at'])
  )
    throw new CredentialError()
  const { user, expires_at } = login
  if (
    !validToken(login.access_token) ||
    typeof expires_at !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(expires_at) ||
    new Date(expires_at).toISOString().slice(0, 23) !== expires_at.slice(0, 23) ||
    !fields(user, ['id', 'username', 'display_name', 'is_admin']) ||
    typeof user.id !== 'number' ||
    !Number.isSafeInteger(user.id) ||
    user.id <= 0 ||
    typeof user.username !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{2,31}$/.test(user.username) ||
    typeof user.display_name !== 'string' ||
    !user.display_name.trim() ||
    [...user.display_name].length > 64 ||
    /\p{Cc}/u.test(user.display_name) ||
    typeof user.is_admin !== 'boolean'
  )
    throw new CredentialError()
}

// Authenticate the expected binding as well as the encrypted data. Some OS
// providers protect secret keys but do not promise integrity for arbitrary text.
function binding(origin: string, instanceId: string, deviceId: string, userId: number) {
  return Buffer.from(JSON.stringify(['ear-session-v2', origin, instanceId, deviceId, userId]))
}

/** Expiry and remote session validation belong to Identity. */
export class CredentialVault {
  constructor(
    private readonly db: DatabaseSync,
    private readonly storage: SecureStorage,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  private requireEncryption() {
    if (!this.storage.isEncryptionAvailable()) throw new CredentialError()
    if (this.platform === 'linux') {
      const backend = this.storage.getSelectedStorageBackend?.()
      if (!backend || backend === 'basic_text' || backend === 'unknown') throw new CredentialError()
    }
  }

  saveSession(session: SavedSession): void {
    guarded(() => {
      validate(session)
      this.requireEncryption()
      const {
        origin,
        instanceId,
        deviceId,
        login: {
          user: { id },
        },
      } = session
      const key = randomBytes(32)
      const secret = key.toString('base64')
      const wrapped = this.storage.encryptString(secret)
      if (!Buffer.isBuffer(wrapped) || !wrapped.length || wrapped.includes(secret))
        throw new CredentialError()
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(binding(origin, instanceId, deviceId, id))
      const encrypted = Buffer.concat([
        cipher.update(JSON.stringify(session), 'utf8'),
        cipher.final(),
      ])
      // [4 byte wrapped key length][wrapped key][12 byte IV][16 byte tag][ciphertext]
      const header = Buffer.alloc(4)
      header.writeUInt32BE(wrapped.length)
      const payload = Buffer.concat([header, wrapped, iv, cipher.getAuthTag(), encrypted])
      transaction(this.db, () => {
        this.db.exec('DELETE FROM credentials')
        this.db
          .prepare('INSERT INTO credentials(instance_id,user_id,ciphertext) VALUES(?,?,?)')
          .run(instanceId, id, payload)
      })
    })
  }

  loadSession(origin: string, instanceId: string, deviceId: string): SavedSession | null {
    return guarded(() => {
      const rows = this.db
        .prepare('SELECT instance_id,user_id,ciphertext FROM credentials LIMIT 2')
        .all()
      const row = rows[0]
      if (!row) return null
      if (
        rows.length !== 1 ||
        row.instance_id !== instanceId ||
        typeof row.user_id !== 'number' ||
        !(row.ciphertext instanceof Uint8Array)
      )
        throw new CredentialError()
      this.requireEncryption()
      const data = Buffer.from(row.ciphertext)
      const end = 4 + data.readUInt32BE(0)
      if (end <= 4 || end + 28 >= data.length) throw new CredentialError()
      const secret = this.storage.decryptString(data.subarray(4, end))
      const key = Buffer.from(secret, 'base64')
      if (key.length !== 32 || key.toString('base64') !== secret) throw new CredentialError()
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(end, end + 12))
      decipher.setAAD(binding(origin, instanceId, deviceId, row.user_id))
      decipher.setAuthTag(data.subarray(end + 12, end + 28))
      const session: unknown = JSON.parse(
        Buffer.concat([decipher.update(data.subarray(end + 28)), decipher.final()]).toString(
          'utf8',
        ),
      )
      validate(session)
      if (
        session.origin !== origin ||
        session.instanceId !== instanceId ||
        session.deviceId !== deviceId ||
        session.login.user.id !== row.user_id
      )
        throw new CredentialError()
      return session
    })
  }

  forgetSession(): void {
    guarded(() => this.db.exec('DELETE FROM credentials'))
  }
}
