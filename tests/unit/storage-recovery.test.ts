import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DataScope } from '../../src/contracts/desktop'
import { LocalStore, inspectAudio, spaceKey, uuid7 } from '../../src/infrastructure/storage'
import { copyExclusive } from '../../src/infrastructure/storage/files'

const fault = vi.hoisted(() => ({ denied: '' }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    open: (...args: Parameters<typeof fs.open>) => {
      if (args[0] === fault.denied)
        throw Object.assign(new Error('synthetic failure'), { code: 'EACCES' })
      return fs.open(...args)
    },
  }
})

const a = { instanceId: '01941f29-7c00-7a31-8d92-34a6d38c1e71', userId: 1 }
const b = { ...a, userId: 2 }
const form = {
  startedAt: '2026-12-17T10:00:00Z',
  timezone: 'UTC',
  voiceRecorder: true,
  note: 'synthetic',
}
const fixture = join('tests', 'fixtures', 'ear-synthetic.m4a')
let root: string, store: LocalStore, db: DatabaseSync

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ear-recovery-'))
  store = new LocalStore(root)
  db = new DatabaseSync(join(root, 'desktop.sqlite'))
})
afterEach(() => {
  fault.denied = ''
  db.close()
  store.close()
  if (root.startsWith(join(tmpdir(), 'ear-recovery-')))
    rmSync(root, { recursive: true, force: true })
})

async function save(owner: DataScope = a, path = fixture) {
  const { durationMs } = await inspectAudio(path)
  const artifact = {
    taskId: uuid7(),
    segment: 1,
    collectorId: 'file-import' as const,
    form,
    durationMs,
    path,
  }
  await store.submit(owner, artifact)
  const item = store.list(owner)[0]!
  return { id: item.metadata.id, path: store.get(owner, item.metadata.id).path, item, artifact }
}
async function restart() {
  store.close()
  store = new LocalStore(root)
  await store.recover()
}
const noop = () => {}

it('只读源按原权限保留，受管副本可写且可重启，独占创建不会覆盖同名文件', async () => {
  const source = join(root, 'readonly.m4a')
  copyFileSync(fixture, source)
  chmodSync(source, 0o444)
  try {
    const mode = statSync(source).mode
    const { id, path, item } = await save(a, source)
    expect(statSync(source).mode).toBe(mode)
    expect(statSync(path).mode & 0o200).toBe(0o200)
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o077).toBe(0)
    await expect(copyExclusive(source, path)).rejects.toMatchObject({ code: 'EEXIST' })
    db.prepare("UPDATE local_copies SET state='writing' WHERE id=?").run(id)
    await restart()
    await restart()
    expect(store.recoveryWarning).toBeNull()
    expect(store.list(a)).toEqual([item])
    expect(readFileSync(path)).toEqual(readFileSync(fixture))
  } finally {
    chmodSync(source, 0o600)
  }
})

it('启动期单件拒读保留文件及恢复意图，不妨碍其他空间完成恢复，权限恢复后不补传', async () => {
  const first = await save(a),
    other = await save(b)
  db.exec("UPDATE local_copies SET state='writing'")
  fault.denied = first.path
  await restart()
  await restart()
  expect(store.recoveryWarning).toContain('恢复')
  expect(store.recoveryWarning).not.toContain(root)
  expect(store.list(a)).toEqual([])
  expect(store.list(b)).toEqual([other.item])
  expect(readFileSync(first.path)).toEqual(readFileSync(fixture))
  fault.denied = ''
  await restart()
  expect(store.recoveryWarning).toBeNull()
  expect(store.list(a)).toEqual([first.item])
  expect(store.jobs(a)).toEqual([])
})

it('旧版只读 writing 副本不会阻塞启动或改变权限；恢复只发布已核验的字节', async () => {
  const { id, path, item } = await save()
  db.prepare("UPDATE local_copies SET state='writing' WHERE id=?").run(id)
  chmodSync(path, 0o444)
  try {
    const mode = statSync(path).mode
    await restart()
    await restart()
    expect(statSync(path).mode).toBe(mode)
    expect(readFileSync(path)).toEqual(readFileSync(fixture))
    if (store.recoveryWarning) {
      // Some platforms require write access for fsync. Keep the file and
      // retry the journal after an operator restores access, never skip sync.
      expect(store.list(a)).toEqual([])
      chmodSync(path, 0o600)
      await restart()
    }
    expect(store.list(a)).toEqual([item])
  } finally {
    chmodSync(path, 0o600)
  }
})

it('旧元数据字段乱序和未知键不改变重试身份；损坏单条不影响其他记录', async () => {
  const first = await save(),
    second = await save()
  const raw = JSON.stringify({
    ...Object.fromEntries(Object.entries(first.item.metadata).reverse()),
    extension: true,
  })
  const update = db.prepare('UPDATE raw_data SET metadata=? WHERE id=?')
  update.run(raw, first.id)
  await restart()
  await inspectAudio(fixture)
  await store.submit(a, first.artifact)
  expect(store.list(a)).toEqual([second.item, first.item])
  expect((await store.verified(a, first.id)).metadata).toEqual(first.item.metadata)
  update.run(JSON.stringify({ ...first.item.metadata, sha256: 'bad' }), first.id)
  expect(store.list(a)).toEqual([second.item])
  expect(store.recoveryWarning).toContain('恢复')
  await expect(store.verified(a, first.id)).rejects.toThrow()
  expect(readFileSync(first.path)).toEqual(readFileSync(fixture))
})

it('回收已移走但未结算时，检查、读取、上传、入队均不能把日志中的副本标坏；其他 ID 正常工作', async () => {
  const first = await save(),
    other = await save()
  const destination = join(root, 'mock-trash')
  await store.remove(
    a,
    first.id,
    async (path) => {
      renameSync(path, destination)
      expect(await store.audit(a)).toEqual({ incomplete: 0, orphaned: 0 })
      expect(() => store.get(a, first.id)).toThrow('变更')
      expect(() => store.enqueue(a, first.id, null)).toThrow('变更')
      await expect(store.verified(a, first.id)).rejects.toThrow('变更')
      await expect(store.withUpload(a, first.id, async () => {})).rejects.toThrow('变更')
      await expect(store.submit(a, first.artifact)).rejects.toThrow('变更')
      expect((await store.verified(a, other.id)).path).toBe(other.path)
      store.enqueue(a, other.id, null)
      expect(db.prepare('SELECT state FROM local_copies WHERE id=?').get(first.id)?.state).toBe(
        'ready',
      )
    },
    noop,
  )
  await restart()
  await restart()
  expect(store.jobs(a).map((job) => job.id)).toEqual([other.id])
  expect(db.prepare('SELECT * FROM copy_operations').get()).toBeUndefined()
  expect(readFileSync(destination)).toEqual(readFileSync(fixture))
})

it('上传持有副本使用权直至回执提交，回收不能抢占；失败也释放锁', async () => {
  const { id, item } = await save()
  const trash = vi.fn(async (path: string) => renameSync(path, join(root, 'trash')))
  await store.withUpload(a, id, async ({ metadata }) => {
    await expect(store.remove(a, id, trash, noop)).rejects.toThrow('正在使用')
    expect(trash).not.toHaveBeenCalled()
    expect(item.metadata).toEqual(metadata)
    store.confirm(a, {
      id,
      sha256: metadata.sha256,
      file_size_bytes: metadata.file_size_bytes,
      uploaded_at: '2026-12-17T12:00:00Z',
    })
  })
  await expect(
    store.withUpload(a, id, async () => {
      throw new Error('offline')
    }),
  ).rejects.toThrow('offline')
  await store.remove(a, id, trash, noop)
  expect(trash).toHaveBeenCalledOnce()
})

it('转入同时保护本机和目标空间；回收及旧副本核验不会抢占', async () => {
  const { id } = await save('local')
  const transferring = store.claim(a, id, noop)
  expect(() => store.get(a, id)).toThrow('变更')
  await expect(store.remove('local', id, async () => {}, noop)).rejects.toThrow('变更')
  await expect(store.verified('local', id)).rejects.toThrow('变更')
  await transferring
  expect(store.list('local')).toEqual([])
  expect(store.list(a)).toHaveLength(1)
})

it.each([true, false])('恢复旧版 incomplete 删除日志，文件已移入回收站：%s', async (moved) => {
  const { id, path, item } = await save()
  db.prepare("INSERT INTO copy_operations VALUES (?,'remove',?,'prepared')").run(id, spaceKey(a))
  db.prepare("UPDATE local_copies SET state='incomplete' WHERE id=?").run(id)
  if (moved) renameSync(path, join(root, 'trash'))
  await restart()
  await restart()
  expect(db.prepare('SELECT * FROM copy_operations').get()).toBeUndefined()
  expect(existsSync(path)).toBe(!moved)
  await store.audit(a)
  expect(store.list(a)).toEqual(moved ? [] : [item])
})

it('启动不能判断的转入日志保留唯一文件，隔离该 ID 直至修复', async () => {
  const { id, path, item } = await save('local')
  const move = await save(a)
  const backup = join(root, 'pending-source')
  renameSync(path, backup)
  db.prepare("INSERT INTO copy_operations VALUES (?,'claim',?,'prepared')").run(id, spaceKey(a))
  db.prepare("INSERT INTO copy_operations VALUES (?,'remove',?,'prepared')").run(
    move.id,
    spaceKey(a),
  )
  await restart()
  expect(store.recoveryWarning).toContain('恢复')
  expect(store.list(a)).toEqual([move.item])
  expect(store.list('local')).toEqual([])
  expect(readFileSync(backup)).toEqual(readFileSync(fixture))
  expect(db.prepare('SELECT id FROM copy_operations').all()).toEqual([{ id }])
  renameSync(backup, path)
  await restart()
  expect(store.recoveryWarning).toBeNull()
  expect(store.list('local')).toEqual([item])
})
