import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import type { SavedSessionInfo } from '../shared/ear.js'

export type SessionCipher = {
  isAvailable(): boolean
  encrypt(plain: string): Buffer
  decrypt(cipher: Buffer): string
}

type Entry = { ciphertext: string; updatedAt: number }
type Sessions = { version: 1; rememberPreference?: boolean; entries: Record<string, Entry> }
type Payload = { v: 1; scope: string; token: string }
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const validScope = (key: string) => key.length > 0 && key.length <= 512
const noFollow = 'O_NOFOLLOW' in constants ? constants.O_NOFOLLOW : 0

function assertNotSymlinkOrSpecial(file: string): boolean {
  try {
    const stat = lstatSync(file)
    if (!stat.isFile()) throw new Error('Expected a regular file')
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

export function readPrivateJson(file: string): unknown {
  if (!assertNotSymlinkOrSpecial(file)) return null
  const fd = openSync(file, constants.O_RDONLY | noFollow)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid private JSON file')
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
}

export function writePrivateJson(file: string, data: unknown): void {
  assertNotSymlinkOrSpecial(file)
  const temporary = file + '.' + randomUUID()
  try {
    writeFileSync(temporary, JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temporary, file)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* temporary file may not exist */ }
    throw error
  }
}

export class SavedSessionStore {
  constructor(private readonly filePath: string, private readonly cipher: SessionCipher) {}

  private readStrict(): Sessions {
    const data: Sessions = { version: 1, entries: Object.create(null) }
    const stored = readPrivateJson(this.filePath) as Partial<Sessions> | null
    if (stored === null) return data
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored) || stored.version !== 1) {
      throw new Error('Unsupported saved session store format')
    }
    if (stored.rememberPreference !== undefined) {
      if (typeof stored.rememberPreference !== 'boolean') throw new Error('Invalid rememberPreference')
      data.rememberPreference = stored.rememberPreference
    }
    if (stored.entries !== undefined) {
      if (!stored.entries || typeof stored.entries !== 'object' || Array.isArray(stored.entries)) {
        throw new Error('Invalid saved session entries')
      }
      for (const [key, entry] of Object.entries(stored.entries)) {
        if (validScope(key) && typeof entry?.ciphertext === 'string' && Number.isFinite(entry.updatedAt)) {
          data.entries[key] = { ciphertext: entry.ciphertext, updatedAt: entry.updatedAt }
        }
      }
    }
    return data
  }

  private readSafe(): Sessions {
    try {
      return this.readStrict()
    } catch {
      return { version: 1, entries: Object.create(null) }
    }
  }

  status(scopeKey: string | null): SavedSessionInfo {
    const encryptionAvailable = this.cipher.isAvailable()
    const data = this.readSafe()
    return {
      encryptionAvailable,
      hasSavedSession: Boolean(encryptionAvailable && scopeKey && Object.hasOwn(data.entries, scopeKey)),
      rememberPreference: Boolean(encryptionAvailable && data.rememberPreference),
    }
  }

  save(scopeKey: string, token: string): boolean {
    if (!validScope(scopeKey) || !tokenPattern.test(token) || !this.cipher.isAvailable()) return false
    try {
      const data = this.readStrict()
      const payload: Payload = { v: 1, scope: scopeKey, token }
      const entries = Object.entries(data.entries).filter(([key]) => key !== scopeKey)
        .sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, 31)
      entries.push([scopeKey, {
        ciphertext: this.cipher.encrypt(JSON.stringify(payload)).toString('base64'),
        updatedAt: Date.now(),
      }])
      writePrivateJson(this.filePath, { version: 1, rememberPreference: true, entries: Object.fromEntries(entries) })
      return true
    } catch { return false }
  }

  forget(scopeKey: string | null, updatePreference?: boolean): void {
    const data = this.readStrict()
    const hasEntry = scopeKey !== null && Object.hasOwn(data.entries, scopeKey)
    const currentPreference = data.rememberPreference ?? false
    if (!hasEntry && (updatePreference === undefined || updatePreference === currentPreference)) return
    if (hasEntry && scopeKey !== null) delete data.entries[scopeKey]
    if (updatePreference !== undefined) data.rememberPreference = updatePreference
    writePrivateJson(this.filePath, data)
  }

  load(scopeKey: string | null): string | null {
    if (!scopeKey || !this.cipher.isAvailable()) return null
    let data: Sessions
    try {
      data = this.readStrict()
    } catch {
      return null
    }
    const entry = data.entries[scopeKey]
    if (!entry) return null
    const ciphertext = Buffer.from(entry.ciphertext, 'base64')
    if (!ciphertext.length || ciphertext.toString('base64') !== entry.ciphertext) {
      try { this.forget(scopeKey) } catch { /* ignore */ }
      return null
    }
    let plain: string
    try {
      plain = this.cipher.decrypt(ciphertext)
    } catch {
      try { this.forget(scopeKey) } catch { /* ignore */ }
      return null
    }
    try {
      const parsed = JSON.parse(plain) as Partial<Payload>
      if (parsed?.v === 1 && parsed.scope === scopeKey && typeof parsed.token === 'string' && tokenPattern.test(parsed.token)) {
        return parsed.token
      }
    } catch { /* fall through to evict malformed payload */ }
    try { this.forget(scopeKey) } catch { /* still treat the entry as unusable */ }
    return null
  }
}
