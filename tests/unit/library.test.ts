import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LocalStore, inspectAudio } from '../../src/infrastructure/storage'
import { CaptureHost } from '../../src/modules/capture'
import { fileImport } from '../../src/collectors/file-import'
import { microphone } from '../../src/collectors/microphone'
import { uuid7 } from '../../src/infrastructure/storage/identity'
import { TEST_INSTANCE } from '../../src/contracts/desktop'

const a = { instanceId: TEST_INSTANCE, userId: 1 }
const b = { ...a, userId: 2 }
const key = `${a.instanceId}_${a.userId}`
const fixture = join('tests', 'fixtures', 'ear-synthetic.m4a')
const form = {
  startedAt: '2026-12-17T06:00:00Z',
  timezone: 'Asia/Shanghai',
  voiceRecorder: true,
  note: '合成样例',
}
let root: string
let store: LocalStore
let db: DatabaseSync
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ear-library-'))
  store = new LocalStore(root)
  db = new DatabaseSync(join(root, 'desktop.sqlite'))
})
afterEach(() => {
  db.close()
  store.close()
  if (root.startsWith(join(tmpdir(), 'ear-library-')))
    rmSync(root, { recursive: true, force: true })
})
async function local() {
  const capture = new CaptureHost(
    store,
    {
      'file-import': fileImport(inspectAudio),
      microphone: microphone(() => {
        throw new Error('unexpected mic')
      }),
    },
    uuid7,
    {
      read: () => ({
        'file-import': { enabled: true },
        microphone: { enabled: false, segmentMinutes: 30 },
      }),
      save: () => {},
    },
  )
  await capture.select('local', fixture)
  await expect(capture.save(a, form)).rejects.toThrow('重新选择')
  await capture.save('local', form)
  const { metadata, capture: task } = store.list('local')[0]!
  expect(task).toMatchObject({ collectorId: 'file-import', segment: 1 })
  const id = metadata.id
  const source = store.get('local', id).path
  return { id, metadata, task, source, target: join(root, key, id + '.m4a') }
}
async function restart() {
  store.close()
  store = new LocalStore(root)
  await store.recover()
  await store.recover()
}

it('登录不转入，展示名与原件分离，转移与待上传状态持久化且仅由原账号回执解除', async () => {
  const { id, metadata, source, target } = await local()
  const capture = store.list('local')[0]?.capture
  expect(capture).toMatchObject({ collectorId: 'file-import', segment: 1 })
  expect(() => store.rename(a, id, 'fail')).toThrow()
  expect(() => store.rename('local', id, 'a\n')).toThrow()
  store.rename('local', id, '临时展示')
  store.rename('local', id, '')
  expect(store.list('local')[0]?.displayName).toBeUndefined()
  store.rename('local', id, '合成演示')
  await restart()
  expect(store.list(a)).toEqual([])
  expect(store.list('local')[0]?.metadata).toEqual(metadata)
  await store.claim(a, id, () => {})
  await restart()
  expect(store.jobs(a)).toMatchObject([{ id, state: 'queued', auto: null }])
  expect(existsSync(source)).toBe(false)
  expect(readFileSync(target)).toEqual(readFileSync(fixture))
  expect(store.list('local')).toEqual([])
  expect(store.list(b)).toEqual([])
  expect(store.list(a)).toEqual([
    { metadata, displayName: '合成演示', pendingUpload: true, receipt: null, capture },
  ])
  const receipt = {
    id,
    file_size_bytes: metadata.file_size_bytes,
    sha256: metadata.sha256,
    uploaded_at: '2026-12-17T06:01:00Z',
  }
  expect(() => store.confirm(b, receipt)).toThrow()
  expect(store.list(a)[0]?.pendingUpload).toBe(true)
  store.confirm(a, receipt)
  expect(store.list(a)).toEqual([{ metadata, displayName: '合成演示', receipt, capture }])
  await store.remove(
    a,
    id,
    async (p) => renameSync(p, join(root, 'trash')),
    () => {},
  )
  expect(store.list(a)).toEqual([])
  expect(db.prepare('SELECT id FROM upload_receipts').get()?.id).toBe(id)
  expect(existsSync(fixture)).toBe(true)
})

it('目标已有同 ID 或同名文件时拒绝覆盖，不创建上传任务', async () => {
  const { id, source, target } = await local()
  mkdirSync(join(root, key))
  writeFileSync(target, 'keep')
  await expect(store.claim(a, id, () => {})).rejects.toThrow('同 ID')
  expect(readFileSync(target, 'utf8')).toBe('keep')
  expect(existsSync(source)).toBe(true)
  expect(db.prepare('SELECT * FROM pending_uploads').get()).toBeUndefined()
})

it('转入过程中账号失效或事务失败可回滚，不留下目标文件', async () => {
  const { id, source, target } = await local()
  let calls = 0
  await expect(
    store.claim(a, id, () => {
      if (++calls === 2) throw new Error('expired')
    }),
  ).rejects.toThrow('expired')
  db.exec(
    "CREATE TRIGGER stop_insert BEFORE INSERT ON pending_uploads BEGIN SELECT RAISE(ABORT,'rollback'); END",
  )
  await expect(store.claim(a, id, () => {})).rejects.toThrow('rollback')
  await restart()
  expect(existsSync(target)).toBe(false)
  expect(existsSync(source)).toBe(true)
  expect(store.list(a)).toHaveLength(0)
  expect(store.list('local')).toHaveLength(1)
})

it.each(['before-link', 'prepared', 'committed'])(
  '重启恢复转入 %s，始终仅一个可见空间和一个目录项',
  async (phase) => {
    const { id, source, target } = await local()
    const done = phase === 'committed'
    if (done) {
      await store.claim(a, id, () => {})
      linkSync(target, source)
    } else {
      mkdirSync(join(root, key))
      if (phase === 'prepared') linkSync(source, target)
    }
    db.prepare("INSERT INTO copy_operations VALUES (?,'claim',?,?)").run(
      id,
      key,
      done ? 'committed' : 'prepared',
    )
    await restart()
    expect(existsSync(source)).toBe(!done)
    expect(existsSync(target)).toBe(done)
    expect(store.list(a)).toHaveLength(Number(done))
    expect(store.list('local')).toHaveLength(Number(!done))
    expect(db.prepare('SELECT count(*) AS n FROM pending_uploads').get()?.n).toBe(Number(done))
    expect(db.prepare('SELECT * FROM copy_operations').get()).toBeUndefined()
  },
)

it('回收站失败或账号错配不删除；重启只核对已完成的移除，不重放删除', async () => {
  const { id, source } = await local()
  const trash = vi.fn(async () => {
    throw new Error('unavailable')
  })
  await expect(store.remove(b, id, trash, () => {})).rejects.toThrow()
  expect(trash).not.toHaveBeenCalled()
  await expect(store.remove('local', id, trash, () => {})).rejects.toThrow()
  expect(store.list('local')).toHaveLength(1)
  const prepare = () =>
    db.prepare("INSERT INTO copy_operations VALUES (?,'remove','local','prepared')").run(id)
  prepare()
  await restart()
  expect(existsSync(source)).toBe(true)
  prepare()
  renameSync(source, join(root, 'trash'))
  await restart()
  expect(store.list('local')).toHaveLength(0)
  expect(readFileSync(join(root, 'trash'))).toEqual(readFileSync(fixture))
})
