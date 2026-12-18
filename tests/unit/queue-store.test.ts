import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import type { DataScope, Metadata } from '../../src/contracts/desktop'
import { LocalStore, inspectAudio } from '../../src/infrastructure/storage'
import { scope, uuid7 } from '../../src/infrastructure/storage/identity'

const account = { instanceId: '01941f29-7c00-7a31-8d92-34a6d38c1e71', userId: 8 }
const other = { ...account, userId: 9 }
const elsewhere = { ...account, instanceId: '01941f29-7c00-7a31-8d92-34a6d38c1e72' }
const file = join('tests', 'fixtures', 'ear-synthetic.m4a')
const unavailable = {
  isEncryptionAvailable: () => false,
  encryptString: () => Buffer.alloc(0),
  decryptString: () => '',
}
let root: string
let profile: ReturnType<typeof LocalStore.openProfile>
let db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ear-queue-'))
  profile = LocalStore.openProfile(root, unavailable)
  db = new DatabaseSync(join(root, 'desktop.sqlite'))
})
afterEach(() => {
  vi.restoreAllMocks()
  db.close()
  profile.store.close()
  if (root.startsWith(join(tmpdir(), 'ear-queue-'))) rmSync(root, { recursive: true, force: true })
})

async function restart() {
  profile.store.close()
  profile = LocalStore.openProfile(root, unavailable)
  await profile.store.recover()
}

async function save(owner: DataScope = account, taskId = uuid7()) {
  const { durationMs } = await inspectAudio(file)
  await profile.store.submit(owner, {
    path: file,
    durationMs,
    form: { startedAt: '2026-01-01T00:00:00Z', timezone: 'UTC', note: '', voiceRecorder: false },
    collectorId: 'file-import',
    taskId,
    segment: 1,
  })
  return profile.store.list(owner).find((x) => x.capture?.taskId === taskId)!.metadata
}

function receipt(
  { id, file_size_bytes, sha256 }: Metadata,
  uploaded_at = '2026-12-17T00:00:00.000000Z',
) {
  return { id, file_size_bytes, sha256, uploaded_at }
}

it('自动上传仅在首次发布时按采集器、实例和用户授权入队；暂停不丢任务', async () => {
  const { store, settings } = profile
  const oldTask = uuid7()
  settings.setAutoUpload(account, 'microphone', true)
  const old = await save(account, oldTask)
  settings.setAutoUpload(account, 'file-import', true)
  await save(account, oldTask)
  store.enqueue(account, old.id, 'file-import')
  await save('local')
  await save(other)
  await save(elsewhere)
  expect(store.jobs(account)).toEqual([])
  expect(store.jobs(other)).toEqual([])
  expect(store.jobs(elsewhere)).toEqual([])
  expect(store.list('local')[0]?.pendingUpload).toBeUndefined()
  settings.paused = true
  const task = uuid7()
  const fresh = await save(account, task)
  expect(store.jobs(account)).toEqual([
    {
      id: fresh.id,
      state: 'queued',
      attempts: 0,
      retryAt: null,
      error: null,
      auto: 'file-import',
      sent: 0,
      total: fresh.file_size_bytes,
    },
  ])
  store.cancelJob(account, fresh.id)
  await save(account, task)
  expect(store.jobs(account)).toEqual([])
  expect(store.list(account)[0]?.pendingUpload).toBeUndefined()
})

it('写入尚未开始时没有授权，途中开启不追认；授权中途撤销也不入队', async () => {
  const { store, settings } = profile
  const { durationMs } = await inspectAudio(file)
  const start = () =>
    store.save(account, file, durationMs, {
      startedAt: '2026-01-01T00:00:00Z',
      timezone: 'UTC',
      note: '',
      voiceRecorder: false,
    })
  const first = start()
  settings.setAutoUpload(account, 'file-import', true)
  await first
  const second = start()
  settings.setAutoUpload(account, 'file-import', false)
  await second
  expect(store.list(account)).toHaveLength(2)
  expect(store.jobs(account)).toEqual([])
})

it('自动入队失败回滚 ready，重启只核验原件，不为历史或中断数据创建任务', async () => {
  profile.settings.setAutoUpload(account, 'file-import', true)
  db.exec(
    "CREATE TRIGGER fail_queue BEFORE INSERT ON pending_uploads BEGIN SELECT RAISE(ABORT,'stop'); END",
  )
  await expect(save()).rejects.toThrow()
  expect(profile.store.list(account)).toEqual([])
  expect(db.prepare('SELECT state FROM local_copies').get()?.state).toBe('writing')
  db.exec('DROP TRIGGER fail_queue')
  await restart()
  expect(profile.store.list(account)).toHaveLength(1)
  expect(profile.store.jobs(account)).toEqual([])
})

it('重启仅恢复在途任务；保留服务端重试下限、手动暂停与阻塞状态', async () => {
  const { store } = profile
  const states = ['sending', 'waiting', 'paused', 'blocked'] as const
  const ids = []
  for (const state of states) {
    const { id } = await save()
    ids.push(id)
    store.enqueue(account, id, null)
    const job = store.jobs(account).find((j) => j.id === id)!
    store.updateJob(account, {
      ...job,
      state,
      attempts: 2,
      retryAt: state === 'waiting' ? 6000 : null,
      error: 'timeout',
      sent: 42,
      ...(state === 'waiting' ? { retryNotBefore: 5500 } : {}),
    })
  }
  await restart()
  const jobs = profile.store.jobs(account)
  expect(jobs.map((j) => j.id)).toEqual(ids)
  expect(jobs.map((j) => j.state)).toEqual(['queued', 'waiting', 'paused', 'blocked'])
  expect(jobs[1]).toMatchObject({
    attempts: 2,
    retryAt: 6000,
    retryNotBefore: 5500,
    error: 'timeout',
    sent: 0,
  })
  const stale = jobs[1]!
  profile.store.cancelJob(account, stale.id)
  profile.store.updateJob(account, stale)
  expect(profile.store.jobs(account)).toHaveLength(3)
})

it('同 ID 仅更新本账号，拒绝跨空间入队；损坏副本不允许进入上传流程', async () => {
  const { store } = profile
  const meta = await save()
  expect(() => store.enqueue(other, meta.id, null)).toThrow()
  store.enqueue(account, meta.id, null)
  const job = store.jobs(account)[0]!
  store.updateJob(other, { ...job, state: 'sending' })
  store.cancelJob(elsewhere, meta.id)
  expect(store.jobs(account)).toEqual([job])
  expect(store.jobs(other)).toEqual([])
  writeFileSync(store.get(account, meta.id).path, Buffer.alloc(meta.file_size_bytes))
  await expect(store.verified(account, meta.id)).rejects.toThrow()
  expect(() => store.enqueue(account, meta.id, null)).toThrow()
})

it('手动重传保留回执，取消不清历史；本地首次确认不续期，重建服务器副本后重计', async () => {
  const { store } = profile
  const meta = await save()
  const original = receipt(meta)
  const time = vi.spyOn(Date, 'now').mockReturnValue(1000)
  store.enqueue(account, meta.id, null)
  store.confirm(account, original)
  expect(store.jobs(account)).toEqual([])
  expect(store.due(account, 999)).toEqual([])
  expect(store.due(account, 1000)).toEqual(store.list(account))
  expect(store.due(elsewhere, 1000)).toEqual([])
  time.mockReturnValue(2000)
  store.enqueue(account, meta.id, null)
  expect(store.list(account)[0]).toMatchObject({ pendingUpload: true, receipt: original })
  expect(store.due(account, 2000)).toEqual([])
  store.cancelJob(account, meta.id)
  expect(store.list(account)[0]?.pendingUpload).toBeUndefined()
  expect(store.due(account, 1000)[0]?.receipt).toEqual(original)
  store.enqueue(account, meta.id, null)
  store.confirm(account, original)
  expect(store.due(account, 1000)).toHaveLength(1)
  store.confirm(account, receipt(meta, '2026-12-18T00:00:00.000000Z'))
  expect(store.due(account, 1999)).toEqual([])
  expect(store.due(account, 2000)).toHaveLength(1)
  db.prepare("UPDATE local_copies SET state='incomplete' WHERE space=?").run(scope(account))
  expect(store.due(account, 2000)).toEqual([])
})

it('回执和任务状态原子提交，异常不会误报完成', async () => {
  const { store } = profile
  const meta = await save()
  store.enqueue(account, meta.id, null)
  db.exec(
    "CREATE TRIGGER fail_confirm BEFORE DELETE ON pending_uploads BEGIN SELECT RAISE(ABORT,'stop'); END",
  )
  expect(() => store.confirm(account, receipt(meta))).toThrow()
  expect(store.list(account)[0]).toMatchObject({ receipt: null, pendingUpload: true })
  expect(store.jobs(account)).toHaveLength(1)
})
