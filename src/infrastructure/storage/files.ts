import { createHash } from 'node:crypto'
import { constants, lstatSync } from 'node:fs'
import { open, readdir, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import type { Metadata } from '../../contracts/desktop'
import { StorageError, uuidPattern } from './identity'

const messages = {
  'storage-full': '本地存储空间不足，请释放空间后重试。不会自动删除原件。',
  'copy-incomplete': '本地副本缺失或校验失败，请从备份恢复后重新检查。',
  'storage-io': '无法访问本地存储，请检查设备和读写权限。',
}

export class CopyError extends StorageError {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code])
  }
}

export function fileError(error: unknown): StorageError {
  if (error instanceof StorageError) return error
  const { code, errcode } = (error ?? {}) as { code?: string; errcode?: number }
  if (code === 'ENOSPC' || code === 'EDQUOT' || (code === 'ERR_SQLITE_ERROR' && errcode === 13)) {
    return new CopyError('storage-full')
  }
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP')
    return new CopyError('copy-incomplete')
  return new CopyError('storage-io')
}

// Check unprivileged free space. Allocation races, quotas and SQLite writes can still fail.
export async function checkSpace(root: string, bytes: number) {
  const { bavail, bsize } = await statfs(root, { bigint: true })
  if (bavail * bsize < BigInt(bytes)) throw new CopyError('storage-full')
}

export function fingerprint(path: string) {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile() || stat.size < 1 || stat.size > Number.MAX_SAFE_INTEGER) {
    throw new CopyError('copy-incomplete')
  }
  return {
    size: Number(stat.size),
    key: `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
  }
}

export async function digest(path: string, sync = false) {
  const file = await open(
    path,
    (sync ? constants.O_RDWR : constants.O_RDONLY) | (constants.O_NOFOLLOW ?? 0),
  )
  try {
    const hash = createHash('sha256')
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
    if (sync) await file.sync()
    return hash.digest('hex')
  } finally {
    await file.close()
  }
}

export function copyPath(dir: string, id: string, size: number) {
  if (!uuidPattern.test(id) || !lstatSync(dir).isDirectory()) throw new CopyError('copy-incomplete')
  const path = join(dir, `${id}.m4a`)
  const before = fingerprint(path)
  if (before.size !== size) throw new CopyError('copy-incomplete')
  return { path, key: before.key }
}

export async function verifyFile(dir: string, meta: Metadata, sync: boolean) {
  const { path, key } = copyPath(dir, meta.id, meta.file_size_bytes)
  if ((await digest(path, sync)) !== meta.sha256 || fingerprint(path).key !== key)
    throw new CopyError('copy-incomplete')
  return path
}

export async function countUnknown(dir: string, known: Set<string>) {
  try {
    if (!lstatSync(dir).isDirectory()) throw new CopyError('storage-io')
    const entries = await readdir(dir, { withFileTypes: true })
    return entries.filter((entry) => entry.isFile() && !known.has(entry.name)).length
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw fileError(error)
  }
}
