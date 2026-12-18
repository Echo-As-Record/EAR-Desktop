import type { DatabaseSync } from 'node:sqlite'
import type { Account } from '../../contracts/desktop'
import { scope } from '../storage/identity'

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

/** Stores only encrypted bearer tokens; expiry and remote session validation belong to Identity. */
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

  set(account: Account, token: string): void {
    guarded(() => {
      const owner = scope(account)
      if (!validToken(token)) throw new CredentialError()
      this.requireEncryption()
      const plaintext = JSON.stringify({ version: 1, owner, token })
      const ciphertext = this.storage.encryptString(plaintext)
      if (
        !Buffer.isBuffer(ciphertext) ||
        !ciphertext.length ||
        ciphertext.includes(plaintext) ||
        ciphertext.equals(Buffer.from(token))
      ) {
        throw new CredentialError()
      }
      this.db
        .prepare(
          `INSERT INTO credentials (instance_id, user_id, ciphertext) VALUES (?, ?, ?)
        ON CONFLICT(instance_id, user_id) DO UPDATE SET ciphertext = excluded.ciphertext`,
        )
        .run(account.instanceId, account.userId, ciphertext)
    })
  }

  get(account: Account): string | null {
    return guarded(() => {
      const owner = scope(account)
      const row = this.db
        .prepare('SELECT ciphertext FROM credentials WHERE instance_id = ? AND user_id = ?')
        .get(account.instanceId, account.userId)
      if (!row) return null
      this.requireEncryption()
      if (!(row.ciphertext instanceof Uint8Array) || !row.ciphertext.length)
        throw new CredentialError()
      const envelope = JSON.parse(this.storage.decryptString(Buffer.from(row.ciphertext)))
      if (envelope.version !== 1 || envelope.owner !== owner || !validToken(envelope.token)) {
        throw new CredentialError()
      }
      return envelope.token
    })
  }

  // Logout must still be able to remove the local credential if the OS store is locked.
  clear(account: Account): void {
    guarded(() => {
      scope(account)
      this.db
        .prepare('DELETE FROM credentials WHERE instance_id = ? AND user_id = ?')
        .run(account.instanceId, account.userId)
    })
  }
}
