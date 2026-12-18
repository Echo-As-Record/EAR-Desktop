import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { inspectAudio, LocalStore, StorageError } from '../../src/infrastructure/storage'

const parseFile = vi.hoisted(() => vi.fn())
vi.mock('music-metadata', () => ({ parseFile }))

const account = { instanceId: '018fcde1-0000-7000-8000-000000000001', userId: 7 }
const other = { ...account, userId: 8 }
const form = {
  startedAt: '2026-01-01T10:00:00.000+08:00',
  timezone: 'Asia/Shanghai',
  voiceRecorder: true,
  note: '合成\n样例',
}
const uuid7 = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
let root: string
let path: string
let store: LocalStore

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ear-storage-'))
  path = join(root, '合成.m4a')
  writeFileSync(path, 'abc')
  parseFile.mockResolvedValue({
    format: { container: 'M4A/isom/mp42', numberOfChannels: 1, duration: 1.25 },
  })
  store = new LocalStore(root)
})

afterEach(() => {
  store.close()
  rmSync(root, { recursive: true, force: true })
})

it('原件独立保存，身份、14 个字段和已核对的回执可跨重启恢复', async () => {
  const selected = await inspectAudio(path)
  expect(selected).toEqual({ fileName: '合成.m4a', size: 3, durationMs: 1250 })
  await store.save(account, path, selected.durationMs, form)
  const item = store.list(account)[0]!
  const id = item.metadata.id
  const deviceId = store.deviceId
  expect(item.capture).toEqual({
    collectorId: 'file-import',
    taskId: expect.stringMatching(uuid7),
    segment: 1,
  })
  expect(id).toMatch(uuid7)
  expect(deviceId).toMatch(uuid7)
  expect(id).not.toBe(deviceId)
  const sha256 = createHash('sha256').update('abc').digest('hex')
  expect(item.metadata).toEqual({
    id,
    type: 'audio',
    capture_device_id: deviceId,
    source_type: 'voice_recorder',
    source_id: null,
    started_at: form.startedAt,
    ended_at: '2026-01-01T02:00:01.250Z',
    timezone: form.timezone,
    file_name: '合成.m4a',
    media_type: 'audio/mp4',
    format: null,
    file_size_bytes: 3,
    sha256,
    capture_note: form.note,
  })
  const receipt = { id, sha256, file_size_bytes: 3, uploaded_at: '2026-01-01T02:00:02.000000Z' }
  expect(() => store.confirm(account, { ...receipt, sha256: '0'.repeat(64) })).toThrow(StorageError)
  expect(() => store.confirm(account, { ...receipt, file_size_bytes: 4 })).toThrow(StorageError)
  expect(store.list(account)[0]?.receipt).toBeNull()
  store.confirm(account, receipt)
  writeFileSync(path, 'changed')
  store.close()
  store = new LocalStore(root)
  expect(store.deviceId).toBe(deviceId)
  expect(store.list(account)).toEqual([{ metadata: item.metadata, receipt, capture: item.capture }])
  expect(readFileSync(store.get(account, id).path, 'utf8')).toBe('abc')
  for (const target of [
    other,
    { ...account, instanceId: '018fcde1-0000-7000-8000-000000000002' },
  ]) {
    expect(store.list(target)).toEqual([])
    expect(() => store.get(target, id)).toThrow(StorageError)
    expect(() => store.confirm(target, receipt)).toThrow(StorageError)
  }
})

it('拒绝选择后被替换的文件，不登记损坏的副本', async () => {
  await inspectAudio(path)
  writeFileSync(path, 'different')
  await expect(store.save(account, path, 1250, form)).rejects.toThrow(StorageError)
  expect(store.list(account)).toEqual([])
})

it('拒绝假后缀、错误容器和非正音频时长', async () => {
  await expect(inspectAudio(path + '.mp3')).rejects.toThrow(StorageError)
  for (const format of [
    { container: 'WAVE', duration: 2, numberOfChannels: 1 },
    { container: 'M4A', duration: 0, numberOfChannels: 1 },
  ]) {
    parseFile.mockResolvedValueOnce({ format })
    await expect(inspectAudio(path)).rejects.toThrow(StorageError)
  }
})

it('禁止无时区或无效日期；按 Unicode 码点计数；未知来源显式留空', async () => {
  await inspectAudio(path)
  const note = '🎙'.repeat(4096)
  for (const invalid of [
    { startedAt: '2026-02-30T01:00:00Z' },
    { startedAt: '2026-01-01T05:00:00' },
    { timezone: 'not/a/zone' },
    { note: note + 'x' },
  ]) {
    await expect(store.save(account, path, 1250, { ...form, ...invalid })).rejects.toThrow(
      StorageError,
    )
  }
  await store.save(account, path, 1250, { ...form, voiceRecorder: false, note, timezone: null })
  expect(store.list(account)[0]?.metadata).toMatchObject({
    capture_note: note,
    source_type: null,
    source_id: null,
    timezone: null,
  })
})
