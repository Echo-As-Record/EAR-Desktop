import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { AppSnapshot } from '../../contracts/apps'
import type { SecureStorage } from '../credentials'
import { httpsOrigin } from '../settings'
import { uuidPattern } from '../storage/identity'

export type DraftScope = {
  origin: string
  instanceId: string
  userId: number
  moduleId: string
  revision: string
  pageId: string
  date: string
}

export class AppDraftError extends Error {
  constructor() {
    super('无法安全存取应用草稿，请检查系统安全存储和本机资料目录。')
  }
}

const maxDraft = 2 * 1024 * 1024
const maxWrapped = 64 * 1024
const overhead = 4 + 12 + 16 // wrapped-key size, IV, authentication tag

function guarded<T>(operation: () => T): T {
  try {
    return operation()
  } catch {
    // Neither OS provider errors nor paths or input validation details may escape.
    throw new AppDraftError()
  }
}

function requireValid(value: unknown): asserts value {
  if (!value) throw new AppDraftError()
}

function uuid(value: unknown) {
  return typeof value === 'string' && uuidPattern.test(value)
}

function slug(value: unknown) {
  return (
    typeof value === 'string' &&
    value.length <= 64 &&
    /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/.test(value) &&
    value !== 'constructor' &&
    value !== 'prototype'
  )
}

function binding(scope: DraftScope) {
  const { origin, instanceId, userId, moduleId, revision, pageId, date } = scope
  requireValid(
    httpsOrigin(origin) === origin &&
      uuid(instanceId) &&
      Number.isSafeInteger(userId) &&
      userId > 0 &&
      typeof moduleId === 'string' &&
      moduleId.length <= 194 &&
      moduleId.split('.').length === 3 &&
      moduleId.split('.').every(slug) &&
      typeof revision === 'string' &&
      /^[a-f0-9]{64}$/.test(revision) &&
      slug(pageId) &&
      typeof date === 'string' &&
      /^\d{4}-\d\d-\d\d$/.test(date) &&
      !date.startsWith('0000') &&
      new Date(date).toISOString().slice(0, 10) === date,
  )
  // The same document slot survives a restart or re-admission. A different
  // contract must see a locked draft, not an empty slot it could overwrite.
  const identity = ['ear-app-draft-v2', origin, instanceId, userId, moduleId, pageId, date]
  return {
    filename: createHash('sha256').update(JSON.stringify(identity)).digest('hex') + '.draft',
    aad: Buffer.from(JSON.stringify([...identity, revision])),
  }
}

function object(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

function fields(value: unknown, names: string[]): value is Record<string, unknown> {
  return (
    object(value) &&
    Object.keys(value).length === names.length &&
    names.every((name) => Object.hasOwn(value, name))
  )
}

function rows(value: unknown) {
  return (
    Array.isArray(value) &&
    value.length <= 100 &&
    Object.keys(value).length === value.length &&
    value.every(
      (row) =>
        object(row) &&
        Object.keys(row).length <= 9 &&
        Object.entries(row).every(([key, text]) => slug(key) && typeof text === 'string'),
    )
  )
}

function revision(value: unknown) {
  return (
    value === null ||
    (typeof value === 'string' &&
      value.length <= 2048 &&
      !!value.trim() &&
      !/[\p{Cc}\p{Cs}]/u.test(value) &&
      [...value].length <= 1024)
  )
}

// The host checks page-specific keys and permissions. Persist unfinished text too;
// a draft does not have to satisfy a business save's required-field constraints.
function validate(snapshot: unknown, date: string): asserts snapshot is AppSnapshot {
  requireValid(fields(snapshot, ['draft', 'pending']))
  const { draft, pending } = snapshot
  if (draft !== null) {
    requireValid(
      fields(draft, ['id', 'baseRevision', 'list', 'original']) &&
        uuid(draft.id) &&
        revision(draft.baseRevision) &&
        rows(draft.list) &&
        rows(draft.original),
    )
  }
  if (pending === null) return
  requireValid(
    fields(pending, ['request', 'time']) &&
      typeof pending.time === 'number' &&
      Number.isSafeInteger(pending.time) &&
      pending.time >= 0,
  )
  const r = pending.request
  requireValid(object(r) && r.date === date && uuid(r.requestId) && revision(r.baseRevision))
  const common = ['slot', 'date', 'id', 'baseRevision', 'requestId']
  if (r.slot === 'save') {
    requireValid(
      fields(r, [...common, 'list']) &&
        draft &&
        r.id === draft.id &&
        r.baseRevision === draft.baseRevision &&
        rows(r.list),
    )
  } else if (r.slot === 'delete') {
    requireValid(fields(r, common) && uuid(r.id) && r.baseRevision !== null)
  } else {
    requireValid(
      r.slot === 'generate' &&
        fields(r, [...common, 'timezone']) &&
        typeof r.timezone === 'string' &&
        r.timezone.length <= 255 &&
        /^[A-Za-z][\w.\-+/]*$/.test(r.timezone) &&
        (r.id === null ? r.baseRevision === null : uuid(r.id) && r.baseRevision !== null),
    )
  }
}

function seal(storage: SecureStorage, aad: Buffer, plain: Buffer) {
  const key = randomBytes(32)
  try {
    const secret = key.toString('base64')
    const wrapped = storage.encryptString(secret)
    requireValid(
      Buffer.isBuffer(wrapped) &&
        wrapped.length &&
        wrapped.length <= maxWrapped &&
        !wrapped.includes(secret) &&
        !wrapped.includes(key),
    )
    const header = Buffer.alloc(4)
    header.writeUInt32BE(wrapped.length)
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    cipher.setAAD(aad)
    const body = Buffer.concat([cipher.update(plain), cipher.final()])
    return Buffer.concat([header, wrapped, iv, cipher.getAuthTag(), body])
  } finally {
    key.fill(0)
  }
}

function unseal(storage: SecureStorage, aad: Buffer, data: Buffer): unknown {
  const length = data.readUInt32BE(0)
  requireValid(
    length > 0 &&
      length <= maxWrapped &&
      data.length > length + overhead &&
      data.length <= length + overhead + maxDraft,
  )
  const offset = length + 4
  const secret = storage.decryptString(data.subarray(4, offset))
  const key = Buffer.from(secret, 'base64')
  try {
    requireValid(key.length === 32 && key.toString('base64') === secret)
    const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(offset, offset + 12))
    decipher.setAAD(aad)
    decipher.setAuthTag(data.subarray(offset + 12, offset + 28))
    const text = Buffer.concat([decipher.update(data.subarray(offset + 28)), decipher.final()])
    return JSON.parse(text.toString('utf8'))
  } finally {
    key.fill(0)
  }
}

// The profile root is supplied by the host, never by IPC. Neither the file nor
// its parent can be a link. Reads validate the opened descriptor before use.
function target(root: string, scope: DraftScope, create = false) {
  const { filename, aad } = binding(scope)
  requireValid(isAbsolute(root) && lstatSync(root).isDirectory())
  // Never enumerate, import or clean the old installation-ID namespace.
  const dir = join(root, 'app-drafts-v2')
  if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 })
  const parent = lstatSync(dir, { throwIfNoEntry: false })
  if (parent) {
    requireValid(parent.isDirectory())
    if (process.getuid) requireValid(parent.uid === process.getuid() && !(parent.mode & 0o077))
  }
  const path = join(dir, filename)
  const file = lstatSync(path, { throwIfNoEntry: false, bigint: true })
  if (file) requireValid(file.isFile() && file.nlink === 1n)
  return { dir, path, file, aad }
}

export class AppDraftStore {
  constructor(
    private readonly root: string,
    private readonly storage: SecureStorage,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  available() {
    try {
      if (!this.storage.isEncryptionAvailable()) return false
      if (this.platform !== 'linux') return true
      const backend = this.storage.getSelectedStorageBackend?.()
      return !!backend && backend !== 'basic_text' && backend !== 'unknown'
    } catch {
      return false
    }
  }

  private existing(
    { path, file, aad }: ReturnType<typeof target>,
    date: string,
  ): AppSnapshot | null {
    if (!file) return null
    requireValid(this.available())
    const fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    let data: Buffer
    try {
      const actual = fstatSync(fd, { bigint: true })
      requireValid(
        actual.isFile() &&
          actual.nlink === 1n &&
          actual.ino === file.ino &&
          actual.dev === file.dev &&
          actual.size <= maxDraft + maxWrapped + overhead,
      )
      data = Buffer.alloc(Number(actual.size))
      let n = 0
      while (n < data.length) {
        const count = readSync(fd, data, n, data.length - n, null)
        requireValid(count > 0)
        n += count
      }
    } finally {
      closeSync(fd)
    }
    const snapshot = unseal(this.storage, aad, data)
    validate(snapshot, date)
    return snapshot
  }

  read(scope: DraftScope): AppSnapshot | null {
    return guarded(() => this.existing(target(this.root, scope), scope.date))
  }

  write(scope: DraftScope, value: AppSnapshot): void {
    guarded(() => {
      requireValid(this.available())
      validate(value, scope.date)
      const plain = Buffer.from(JSON.stringify(value))
      requireValid(plain.length <= maxDraft)
      const destination = target(this.root, scope, true)
      this.existing(destination, scope.date)
      const data = seal(this.storage, destination.aad, plain)
      const { dir, path } = destination
      const temp = join(dir, randomUUID() + '.tmp')
      const fd = openSync(temp, 'wx', 0o600)
      try {
        try {
          writeFileSync(fd, data)
          fsyncSync(fd)
        } finally {
          closeSync(fd)
        }
        renameSync(temp, path)
      } catch (error) {
        try {
          unlinkSync(temp)
        } catch {
          /* Leave only an unpublished encrypted file if cleanup fails. */
        }
        throw error
      }
    })
  }

  remove(scope: DraftScope): void {
    guarded(() => {
      const destination = target(this.root, scope)
      if (this.existing(destination, scope.date)) unlinkSync(destination.path)
    })
  }
}
