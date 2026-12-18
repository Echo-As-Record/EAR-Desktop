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

// copyFile inherits the source mode. A read-only recorder export must not leave
// the managed copy read-only, or prevent syncing it on the next launch.
export async function copyExclusive(source: string, destination: string) {
  const input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const output = await open(destination, 'wx', 0o600)
    try {
      for await (const chunk of input.createReadStream({ autoClose: false }))
        await output.writeFile(chunk)
      await output.sync()
    } finally {
      await output.close()
    }
  } finally {
    await input.close()
  }
}

export async function digest(path: string, sync = false) {
  const flags = constants.O_NOFOLLOW ?? 0
  // Pre-fix copies may already be read-only. On filesystems permitting fsync
  // on a read handle, recover those bytes without chmod or a second copy.
  const file = sync
    ? await open(path, constants.O_RDWR | flags).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error
        return open(path, constants.O_RDONLY | flags)
      })
    : await open(path, constants.O_RDONLY | flags)
  try {
    const hash = createHash('sha256')
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
    if (sync) await file.sync()
    return hash.digest('hex')
  } finally {
    await file.close()
  }
}

export async function validateWave(path: string, size: number, durationMs: number) {
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const header = Buffer.alloc(44)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    const pcmBytes = size - header.length
    if (
      bytesRead !== 44 ||
      pcmBytes <= 0 ||
      pcmBytes % 2 !== 0 ||
      header.toString('latin1', 0, 4) !== 'RIFF' ||
      header.readUInt32LE(4) !== size - 8 ||
      header.toString('latin1', 8, 16) !== 'WAVEfmt ' ||
      header.readUInt32LE(16) !== 16 ||
      header.readUInt16LE(20) !== 1 ||
      header.readUInt16LE(22) !== 1 ||
      header.readUInt32LE(24) !== 16000 ||
      header.readUInt32LE(28) !== 32000 ||
      header.readUInt16LE(32) !== 2 ||
      header.readUInt16LE(34) !== 16 ||
      header.toString('latin1', 36, 40) !== 'data' ||
      header.readUInt32LE(40) !== pcmBytes ||
      Math.ceil(pcmBytes / 32) !== durationMs
    )
      throw new StorageError('录音分段格式或时长无效。')
  } finally {
    await file.close()
  }
}

export function managedName(meta: Pick<Metadata, 'id' | 'media_type'>) {
  if (!uuidPattern.test(meta.id)) throw new CopyError('copy-incomplete')
  if (meta.media_type === 'audio/wav') return `${meta.id}.wav`
  if (meta.media_type === 'audio/mp4') return `${meta.id}.m4a`
  throw new CopyError('copy-incomplete')
}

export function copyPath(dir: string, meta: Metadata) {
  if (!lstatSync(dir).isDirectory()) throw new CopyError('copy-incomplete')
  const path = join(dir, managedName(meta))
  const before = fingerprint(path)
  if (before.size !== meta.file_size_bytes) throw new CopyError('copy-incomplete')
  return { path, key: before.key }
}

export async function verifyFile(dir: string, meta: Metadata, sync: boolean) {
  const { path, key } = copyPath(dir, meta)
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
