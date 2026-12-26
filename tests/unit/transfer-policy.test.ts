import { mkdtempSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TEST_INSTANCE, type Account, type RemoteItem } from '../../src/contracts/desktop'
import { LocalStore, inspectAudio } from '../../src/infrastructure/storage'
import { Identity } from '../../src/modules/identity'
import {
  Transfer,
  TransferPolicy,
  UploadQueue,
  type TransferPolicyPort,
} from '../../src/modules/transfer'

const account = { instanceId: '01941f29-7c00-7a31-8d92-34a6d38c1e75', userId: 4 }
const fixture = join('tests', 'fixtures', 'ear-synthetic.m4a')
const week = 7 * 86_400_000
const idle = () => true
const unavailable = {
  isEncryptionAvailable: () => false,
  encryptString: () => Buffer.alloc(0),
  decryptString: () => '',
}
let root: string
let profile: ReturnType<typeof LocalStore.openProfile>

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ear-policy-'))
  profile = LocalStore.openProfile(root, unavailable)
})
afterEach(() => {
  profile.store.close()
  if (root.startsWith(join(tmpdir(), 'ear-policy-'))) rmSync(root, { recursive: true, force: true })
})

async function addCopy() {
  const { durationMs } = await inspectAudio(fixture)
  await profile.store.save(account, fixture, durationMs, {
    startedAt: '2026-11-01T00:00:00Z',
    timezone: 'UTC',
    note: '',
    voiceRecorder: false,
  })
  const m = profile.store.list(account)[0]!.metadata
  profile.store.confirm(account, {
    id: m.id,
    sha256: m.sha256,
    file_size_bytes: m.file_size_bytes,
    uploaded_at: '2026-11-01T00:01:00.000000Z',
  })
  return m.id
}

function setup() {
  const { store, settings } = profile
  const state = {
    active: account as Account | null,
    online: true,
    trusted: true,
    now: Date.now() + week + 1000,
  }
  const queue = new UploadQueue({
    store,
    account: () => state.active,
    policy: () => settings.transferPolicy(account),
    send: async () => {
      throw new Error('Unexpected upload')
    },
    classify: () => ({ message: '失败' }),
  })
  const detail = vi.fn<TransferPolicyPort['detail']>(async (owner, id) => {
    const row = store.list(owner).find((i) => i.metadata.id === id)!
    return { ...row.metadata, user_id: owner.userId, uploaded_at: row.receipt!.uploaded_at }
  })
  const check = vi.fn<TransferPolicyPort['check']>(async (_owner, item: RemoteItem) => item)
  const trash = vi.fn(async (path: string) => {
    expect(path.startsWith(join(root, `${account.instanceId}_${account.userId}`))).toBe(true)
    renameSync(path, join(root, `mock-trash-${trash.mock.calls.length}`))
  })
  const coordinator = new TransferPolicy({
    queue,
    account: () => state.active,
    online: () => state.online,
    trusted: () => state.trusted,
    read: (owner) => settings.transferPolicy(owner),
    save: (owner, next) => settings.setTransferPolicy(owner, next),
    due: (owner, before) => store.due(owner, before),
    detail,
    check,
    remove: (owner, id, guard) => store.remove(owner, id, trash, guard),
    classify: (error) => (error === 404 ? 'item' : 'stop'),
    now: () => state.now,
  })
  return { coordinator, state, queue, detail, check, trash }
}

it('上传持锁直至回执入库：网络阶段不能同时回收，同一副本仍可确认', async () => {
  const { store } = profile
  const id = await addCopy()
  store.enqueue(account, id, null)
  const user = { id: account.userId, username: 'demo', display_name: 'Synthetic', is_admin: false }
  const identity = new Identity(
    {
      info: async () => ({
        instance_id: account.instanceId,
        mode: 'normal',
        server_version: 'test',
        api_versions: ['dev0-1'],
      }),
      login: async () => ({
        user,
        expires_at: '2099-01-01T00:00:00.000000Z',
        access_token: 'synthetic',
      }),
      me: async () => user,
      logout: async () => {},
    },
    store.deviceId,
    account.instanceId,
  )
  await identity.login('demo', 'synthetic')
  const trash = vi.fn(async () => {})
  const transfer = new Transfer(identity, store, {
    upload: async (_token, meta) => {
      await expect(store.remove(account, id, trash, () => {})).rejects.toThrow()
      return {
        id,
        sha256: meta.sha256,
        file_size_bytes: meta.file_size_bytes,
        uploaded_at: '2026-12-17T01:00:00.000000Z',
      }
    },
  })
  await transfer.send(account, id, new AbortController().signal, () => {})
  expect(trash).not.toHaveBeenCalled()
  expect(store.list(account)[0]?.receipt?.uploaded_at).toBe('2026-12-17T01:00:00.000000Z')
  expect(store.jobs(account)).toEqual([])
})

it.each(['paused', 'blocked'] as const)(
  '无关 %s 任务和首件 404 不拦截其他到期副本，重启保留有依赖的原件',
  async (status) => {
    const held = await addCopy()
    await addCopy()
    await addCopy()
    profile.store.enqueue(account, held, null)
    profile.store.updateJob(account, { ...profile.store.jobs(account)[0]!, state: status })
    profile.settings.setRetention(account, 7)
    profile.store.close()
    profile = LocalStore.openProfile(root, unavailable)
    await profile.store.recover()
    const { coordinator, detail, check, trash, state } = setup()
    const [first, second] = profile.store
      .due(account, state.now - week)
      .map((row) => row.metadata.id)
    detail.mockRejectedValueOnce(404)
    await coordinator.tick(idle)
    expect(detail.mock.calls.map(([, id]) => id)).toEqual([first, second])
    expect(check.mock.calls.map(([, item]) => item.id)).toEqual([second])
    expect(trash).toHaveBeenCalledOnce()
    expect(coordinator.revision).toBe(1)
    expect(
      profile.store
        .list(account)
        .map((i) => i.metadata.id)
        .sort(),
    ).toEqual([held, first].sort())
    expect(profile.store.jobs(account)[0]?.state).toBe(status)
    await coordinator.tick(idle)
    expect(detail).toHaveBeenCalledTimes(2)
    state.now += 3_600_000
    await coordinator.tick(idle)
    expect(trash).toHaveBeenCalledTimes(2)
    expect(profile.store.list(account).map((i) => i.metadata.id)).toEqual([held])
  },
)

it.each(['offline', 'switched', 'logout', 'trust', 'policy', 'cancel'])(
  '复核中断：%s 时整个批次终止且保留两份副本',
  async (reason) => {
    await addCopy()
    await addCopy()
    const { coordinator, state, detail, check, trash } = setup()
    profile.settings.setRetention(account, 7)
    check.mockImplementationOnce(async (_owner, item, signal) => {
      if (reason === 'offline') state.online = false
      if (reason === 'switched') state.active = { ...account, userId: 5 }
      if (reason === 'logout') {
        coordinator.suspend()
        expect(signal.aborted).toBe(true)
      }
      if (reason === 'trust') state.trusted = false
      if (reason === 'policy') profile.settings.setRetention(account, 90)
      if (reason === 'cancel') {
        coordinator.stopCleaning()
        signal.throwIfAborted()
      }
      return item
    })
    await coordinator.tick(idle)
    expect(detail).toHaveBeenCalledOnce()
    expect(trash).not.toHaveBeenCalled()
    expect(profile.store.list(account)).toHaveLength(2)
  },
)

it('远端校验期间出现单件 404 可跳过；认证失败则中止', async () => {
  await addCopy()
  await addCopy()
  const { coordinator, detail, check, trash } = setup()
  profile.settings.setRetention(account, 7)
  check.mockRejectedValueOnce(404).mockRejectedValueOnce(401)
  await expect(coordinator.tick(idle)).rejects.toBe(401)
  expect(detail).toHaveBeenCalledTimes(2)
  expect(trash).not.toHaveBeenCalled()
})

it('默认不因 normal 放行，旧有限保留不能阻挡撤销上传授权', async () => {
  await addCopy()
  const { coordinator, state, detail } = setup()
  const { settings } = profile
  state.trusted = false
  settings.setRetention(account, 7)
  settings.setAutoUpload(account, 'file-import', true)
  expect(coordinator.cleanupAllowed).toBe(false)
  expect(coordinator.policyFor(account).retention).toBeNull()
  await coordinator.tick(idle)
  expect(detail).not.toHaveBeenCalled()
  const confirm = vi.fn(async () => true)
  const next = { paused: true, retention: 7, auto: { microphone: false, 'file-import': false } }
  await expect(coordinator.configure(next, confirm)).resolves.toBe(true)
  expect(settings.transferPolicy(account)).toEqual({ ...next, retention: null })
  await expect(coordinator.configure(next, confirm)).rejects.toThrow('未获准')
  state.active = { ...account, instanceId: TEST_INSTANCE }
  state.trusted = true
  await expect(coordinator.configure(next, confirm)).rejects.toThrow('未获准')
  expect(confirm).not.toHaveBeenCalled()
})

it('只扩权、缩短保留期需要确认，取消不生效；关闭来源暂停任务', async () => {
  const { coordinator, queue } = setup()
  const next = { auto: { microphone: false, 'file-import': true }, retention: 30, paused: false }
  const confirm = vi.fn(async () => false)
  await expect(coordinator.configure(next, confirm)).resolves.toBe(false)
  expect(confirm).toHaveBeenCalledWith({
    next,
    owner: account,
    additions: ['file-import'],
    shorter: true,
  })
  expect(coordinator.revision).toBe(0)
  expect(profile.settings.retention(account)).toBeNull()
  confirm.mockResolvedValue(true)
  await coordinator.configure(next, confirm)
  const { durationMs } = await inspectAudio(fixture)
  await profile.store.save(account, fixture, durationMs, {
    startedAt: '2026-12-01T00:00:00Z',
    timezone: 'UTC',
    voiceRecorder: false,
    note: '',
  })
  expect(queue.jobs()[0]).toMatchObject({ state: 'queued', auto: 'file-import' })
  await coordinator.configure(
    { ...next, retention: 90, auto: { microphone: false, 'file-import': false } },
    confirm,
  )
  expect(queue.jobs()[0]?.state).toBe('paused')
  expect(confirm).toHaveBeenCalledTimes(2)
  expect(coordinator.revision).toBeGreaterThan(2)
})

it.each(['epoch', 'owner', 'trust', 'settings'])(
  '等待用户确认时出现 %s 变化，不接受迟到授权',
  async (reason) => {
    const { coordinator, state } = setup()
    const next = { ...profile.settings.transferPolicy(account), retention: 7 }
    await expect(
      coordinator.configure(next, async () => {
        if (reason === 'epoch') coordinator.suspend()
        if (reason === 'owner') state.active = { ...account, userId: 99 }
        if (reason === 'trust') state.trusted = false
        if (reason === 'settings') profile.settings.paused = true
        return true
      }),
    ).rejects.toThrow('变化')
    expect(profile.settings.retention(account)).toBeNull()
  },
)
