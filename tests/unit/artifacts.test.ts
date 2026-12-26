import { createHash } from 'node:crypto'
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { AudioArtifact } from '../../src/contracts/capture'
import { LocalStore, StorageError, inspectAudio } from '../../src/infrastructure/storage'

const account = { instanceId: '01941f29-7c00-7a31-8d92-34a6d38c1e71', userId: 5 }
const taskId = '01941f29-7c00-7a31-8d92-34a6d38c1e72'
const form = {
  startedAt: '2026-12-17T01:00:00.000Z',
  timezone: 'UTC',
  note: '合成信号',
  voiceRecorder: true,
}
function wave() {
  // 17 silent samples span just over a millisecond: a 2 ms half-open interval.
  const data = Buffer.alloc(44 + 34)
  data.write('RIFF')
  data.writeUInt32LE(data.length - 8, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(1, 22)
  data.writeUInt32LE(16000, 24)
  data.writeUInt32LE(32000, 28)
  data.writeUInt16LE(2, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(34, 40)
  return data
}
let root: string
let store: LocalStore
let artifact: AudioArtifact
let db: DatabaseSync
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ear-wave-'))
  store = new LocalStore(root)
  db = new DatabaseSync(join(root, 'desktop.sqlite'))
  artifact = {
    path: join(root, 'synthetic.tmp'),
    collectorId: 'microphone',
    taskId,
    segment: 1,
    durationMs: 2,
    form,
  }
  writeFileSync(artifact.path, wave())
})
afterEach(() => {
  db.close()
  store.close()
  if (root.startsWith(join(tmpdir(), 'ear-wave-'))) rmSync(root, { recursive: true, force: true })
})

it('麦克风提交、转入、重启、回执和本地移除保留原始 14 字段及本地采集关系', async () => {
  await store.submit('local', artifact)
  const [item] = store.list('local')
  const { metadata, capture } = item!
  const { id } = metadata
  expect(capture).toEqual({ taskId, collectorId: 'microphone', segment: 1 })
  expect(metadata).toEqual({
    id,
    type: 'audio',
    source_type: 'microphone',
    source_id: null,
    capture_device_id: store.deviceId,
    started_at: form.startedAt,
    ended_at: '2026-12-17T01:00:00.002Z',
    timezone: 'UTC',
    file_name: `mic-${id}.wav`,
    media_type: 'audio/wav',
    format: null,
    file_size_bytes: wave().length,
    sha256: createHash('sha256').update(wave()).digest('hex'),
    capture_note: form.note,
  })
  const source = join(root, 'local', id + '.wav')
  expect(store.get('local', id).path).toBe(source)
  await store.claim(account, id, () => {})
  expect(store.list(account)).toEqual([{ ...item, pendingUpload: true }])
  const target = join(root, `${account.instanceId}_5`, id + '.wav')
  linkSync(target, source)
  db.prepare("INSERT INTO copy_operations VALUES (?,'claim',?,'committed')").run(
    id,
    `${account.instanceId}_5`,
  )
  store.close()
  store = new LocalStore(root)
  await store.recover()
  expect(existsSync(source)).toBe(false)
  expect(await store.audit(account)).toEqual({ incomplete: 0, orphaned: 0 })
  expect((await store.verified(account, id)).path).toBe(target)
  const receipt = {
    id,
    sha256: metadata.sha256,
    file_size_bytes: metadata.file_size_bytes,
    uploaded_at: '2026-12-18T06:00:00Z',
  }
  store.confirm(account, receipt)
  expect(store.list(account)).toEqual([{ metadata, capture, receipt }])
  await store.remove(
    account,
    id,
    async (p) => renameSync(p, join(root, 'trash')),
    () => {},
  )
  expect(store.list(account)).toEqual([])
  expect(readFileSync(join(root, 'trash'))).toEqual(wave())
  expect(readFileSync(artifact.path)).toEqual(wave())
})

it('并发提交同一段和重启后重试都只产生一个 ID，拒绝同段不同字段或字节', async () => {
  await Promise.all([store.submit(account, artifact), store.submit(account, artifact)])
  const [first] = store.list(account)
  store.close()
  store = new LocalStore(root)
  await store.submit(account, artifact)
  await expect(
    store.submit(account, { ...artifact, form: { ...form, note: '不同' } }),
  ).rejects.toThrow('不一致')
  const changed = wave()
  changed.writeInt16LE(2, 44)
  writeFileSync(artifact.path, changed)
  await expect(store.submit(account, artifact)).rejects.toThrow('不一致')
  expect(store.list(account)).toEqual([first])
  await store.submit(account, { ...artifact, segment: 2 })
  expect(store.list(account).map((i) => i.capture?.segment)).toEqual([2, 1])
  await store.submit('local', artifact)
  expect(store.list('local')[0]?.metadata.id).not.toBe(first?.metadata.id)
})

it('写入中断后保留未发布分段；缺文件可原 ID 重试，损坏文件不覆盖', async () => {
  await store.submit('local', artifact)
  const item = store.list('local')[0]!
  const destination = store.get('local', item.metadata.id).path
  db.exec("UPDATE local_copies SET state='writing'")
  writeFileSync(destination, 'partial')
  await store.recover()
  expect(store.list('local')).toEqual([])
  await expect(store.submit('local', artifact)).rejects.toThrow(StorageError)
  expect(readFileSync(destination, 'utf8')).toBe('partial')
  renameSync(destination, join(root, 'backup'))
  await store.submit('local', artifact)
  expect(store.list('local')).toEqual([item])
  db.exec("UPDATE local_copies SET state='writing'")
  await store.recover()
  expect(store.list('local')).toEqual([item])
})

it('M4A 走相同提交契约并核对选择时指纹；任务字段不进入上传元数据', async () => {
  const path = join('tests', 'fixtures', 'ear-synthetic.m4a')
  const { durationMs } = await inspectAudio(path)
  const input = { ...artifact, path, durationMs, collectorId: 'file-import' as const }
  await store.submit(account, input)
  await store.submit(account, input)
  const items = store.list(account)
  expect(items).toHaveLength(1)
  expect(items[0]?.capture).toEqual({ taskId, segment: 1, collectorId: 'file-import' })
  expect(Object.keys(items[0]!.metadata)).toHaveLength(14)
  await expect(store.submit(account, { ...input, path: artifact.path })).rejects.toThrow('重新选择')
})

it.each([0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40])(
  '拒绝非法 WAV 头字段 @%i',
  async (offset) => {
    const invalid = wave()
    invalid[offset] = invalid[offset]! ^ 1
    writeFileSync(artifact.path, invalid)
    await expect(store.submit('local', artifact)).rejects.toThrow(StorageError)
    expect(store.list('local')).toEqual([])
  },
)

it('拒绝错误时长、非 UUIDv7 任务与无效段号', async () => {
  for (const delta of [
    { durationMs: 1 },
    { segment: 0 },
    { segment: 1.5 },
    { taskId: '../test' },
  ]) {
    await expect(store.submit(account, { ...artifact, ...delta })).rejects.toThrow(StorageError)
  }
  expect(store.list(account)).toEqual([])
})
