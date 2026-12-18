import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { LocalStore, inspectAudio } from '../../src/infrastructure/storage'

const faults = vi.hoisted(() => ({ low: false, copy: false, denied: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    open: (...args: Parameters<typeof fs.open>) => {
      if (faults.denied) throw Object.assign(new Error('private-path'), { code: 'EACCES' })
      return fs.open(...args)
    },
    statfs: (...args: Parameters<typeof fs.statfs>) =>
      faults.low ? Promise.resolve({ bavail: 0n, bsize: 4096n }) : fs.statfs(...args),
    copyFile: (...args: Parameters<typeof fs.copyFile>) => {
      if (faults.copy) throw Object.assign(new Error('ENOSPC: private-name'), { code: 'ENOSPC' })
      return fs.copyFile(...args)
    },
  }
})

const account = { instanceId: '018fcde1-0000-7000-8000-000000000001', userId: 7 }
const other = { ...account, userId: 8 }
const form = { startedAt: '2026-01-01T00:00:00Z', timezone: 'UTC', note: '', voiceRecorder: true }
const fixture = join('tests', 'fixtures', 'ear-synthetic.m4a')
const audio = readFileSync(fixture)
let root: string
let store: LocalStore
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ear-copies-'))
  store = new LocalStore(root)
})
afterEach(() => {
  faults.low = false
  faults.copy = false
  faults.denied = false
  store.close()
  if (root.startsWith(join(tmpdir(), 'ear-copies-'))) rmSync(root, { recursive: true, force: true })
})
async function save(target = account) {
  const selected = await inspectAudio(fixture)
  await store.save(target, fixture, selected.durationMs, form)
  return store.get(target, store.list(target)[0]!.metadata.id)
}

it.each(['low', 'copy'] as const)('磁盘空间不足 %s：不发布，不操作外部原件', async (failure) => {
  faults[failure] = true
  await expect(save()).rejects.toMatchObject({
    code: 'storage-full',
    message: expect.not.stringContaining('private-name'),
  })
  expect(store.list(account)).toEqual([])
  expect(readFileSync(fixture)).toEqual(audio)
  expect(await store.audit(account)).toEqual({ incomplete: failure === 'low' ? 0 : 1, orphaned: 0 })
})

it('上传前拦截同大小损坏，主动检查可恢复原件与既有回执', async () => {
  const { path, metadata } = await save()
  const capture = store.list(account)[0]?.capture
  expect(capture).toMatchObject({ collectorId: 'file-import', segment: 1 })
  const receipt = {
    id: metadata.id,
    sha256: metadata.sha256,
    file_size_bytes: audio.length,
    uploaded_at: '2026-12-01T10:00:00.123456Z',
  }
  store.confirm(account, receipt)
  const damaged = Buffer.alloc(audio.length)
  writeFileSync(path, damaged)
  expect(store.list(account)).toHaveLength(1)
  await expect(store.verified(account, metadata.id)).rejects.toMatchObject({
    code: 'copy-incomplete',
  })
  expect(store.list(account)).toEqual([])
  expect(await store.audit(account)).toEqual({ incomplete: 1, orphaned: 0 })
  expect(readFileSync(path)).toEqual(damaged)
  writeFileSync(path, audio)
  expect(await store.audit(account)).toEqual({ incomplete: 0, orphaned: 0 })
  expect(store.list(account)).toEqual([{ metadata, receipt, capture }])
  expect((await store.verified(account, metadata.id)).metadata.sha256).toBe(
    createHash('sha256').update(audio).digest('hex'),
  )
})

it('只统计当前空间无人认领的文件，不自动猜测归属或删除', async () => {
  const a = await save()
  const b = await save(other)
  const backup = a.path + '.backup'
  renameSync(a.path, backup)
  writeFileSync(b.path, Buffer.alloc(audio.length))
  expect(await store.audit(account)).toEqual({ incomplete: 1, orphaned: 1 })
  expect(store.list(account)).toEqual([])
  expect(store.list(other)).toHaveLength(1)
  expect(readFileSync(backup)).toEqual(audio)
  expect(await store.audit(other)).toEqual({ incomplete: 1, orphaned: 0 })
  renameSync(backup, a.path)
  expect(await store.audit(account)).toEqual({ incomplete: 0, orphaned: 0 })
  expect(store.list(account)[0]?.metadata).toEqual(a.metadata)
  expect(store.list(other)).toEqual([])
})

it('查询缺失文件时不暴露路径，原件恢复到原路径后可重新校验', async () => {
  const { path, metadata } = await save()
  renameSync(path, join(root, 'backup'))
  expect(() => store.get(account, metadata.id)).toThrow('本地副本缺失或校验失败')
  expect(store.list(account)).toEqual([])
  expect(await store.audit(account)).toEqual({ incomplete: 1, orphaned: 0 })
  expect(await store.audit(other)).toEqual({ incomplete: 0, orphaned: 0 })
  renameSync(join(root, 'backup'), path)
  expect(await store.audit(account)).toEqual({ incomplete: 0, orphaned: 0 })
  expect(store.list(account)[0]?.metadata).toEqual(metadata)
})

it('权限错误不当作文件损坏，也不泄露路径', async () => {
  const { metadata } = await save()
  faults.denied = true
  await expect(store.audit(account)).rejects.toMatchObject({
    code: 'storage-io',
    message: expect.not.stringContaining('private-path'),
  })
  expect(store.list(account)[0]?.metadata).toEqual(metadata)
})
