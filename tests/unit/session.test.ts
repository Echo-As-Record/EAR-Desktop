import { expect, it, vi } from 'vitest'
import { TEST_INSTANCE, type Info, type Login } from '../../src/contracts/desktop'
import { Identity, type SessionPolicy } from '../../src/modules/identity'
import { validCredentials, validForm, validRegistration } from '../../src/shell/ipc/validation'

const user = { id: 2, username: 'test_user', display_name: 'Test', is_admin: false }
function setup() {
  const api = {
    info: async (): Promise<Info> => ({
      instance_id: TEST_INSTANCE,
      mode: 'normal',
      server_version: 'test',
      api_versions: ['dev0-1'],
    }),
    login: async () => ({
      user,
      access_token: 'synthetic-session',
      expires_at: '2099-01-01T00:00:00Z',
    }),
    logout: async () => {},
    me: vi.fn(async () => user),
  }
  return { api, identity: new Identity(api, '01941f29-7c00-7a31-8d92-34a6d38c1e72') }
}

it('上传前重新核验身份，不向不匹配的账号发送', async () => {
  const { identity, api } = setup()
  await identity.login(user.username, 'test-only')
  const send = vi.fn()
  const target = identity.account()
  await expect(identity.authorized({ ...target, userId: 3 }, send)).rejects.toThrow()
  api.me.mockResolvedValue({ ...user, id: 3 })
  await expect(identity.authorized(target, send)).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
  expect(identity.user).toBeNull()
})

it('即使同一账号再次登录，也不接受已退出会话的回执', async () => {
  const { identity } = setup()
  await identity.login(user.username, 'test-only')
  await expect(
    identity.authorized(identity.account(), async () => {
      await identity.logout(true)
      await identity.login(user.username, 'test-only')
      return 'stale'
    }),
  ).rejects.toThrow('会话已变化')
  expect(identity.user).toEqual(user)
})

it('拒绝 IPC 越界输入并按 Unicode 码点统计说明', () => {
  const input = { username: 'test_user', password: 'synthetic-only' }
  expect(validRegistration(input)).toBe(true)
  expect(validRegistration({ ...input, is_admin: true })).toBe(false)
  expect(validRegistration({ ...input, displayName: '\n' })).toBe(false)
  expect(validCredentials(' test_user', 'synthetic')).toBe(false)
  expect(validCredentials('test_user', {})).toBe(false)
  const form = {
    startedAt: '2026-12-17T14:00:00Z',
    timezone: null,
    voiceRecorder: false,
    note: '🎙'.repeat(4096),
  }
  expect(validForm(form)).toBe(true)
  expect(validForm({ ...form, path: 'not-allowed' })).toBe(false)
  expect(validForm({ ...form, note: form.note + 'a' })).toBe(false)
})

function remembered() {
  let saved: Login | null = null
  const { api } = setup()
  const policy: SessionPolicy = {
    read: () => saved,
    save: (value) => {
      saved = structuredClone(value)
    },
    clear: () => {
      saved = null
    },
    classify: (e) =>
      e === 'offline'
        ? 'offline'
        : e === 'revoked'
          ? 'revoked'
          : e === 'untrusted'
            ? 'untrusted'
            : 'other',
  }
  const open = () => new Identity(api, 'device', TEST_INSTANCE, policy)
  return { api, policy, open }
}

it('会话精确到期后即使断网也不可恢复或上传', async () => {
  vi.useFakeTimers()
  try {
    const { api, open, policy } = remembered()
    const first = open()
    await first.login(user.username, 'synthetic', true)
    const account = first.account()
    vi.setSystemTime(Date.parse('2099-01-01T00:00:00Z'))
    api.info = async () => {
      throw 'offline'
    }
    const next = open()
    await next.restore()
    expect(next.status.user).toBeNull()
    expect(policy.read()).toBeNull()
    const send = vi.fn()
    await expect(first.authorized(account, send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('存储不可用仅保持内存会话，未勾选时也不会保留旧账号', async () => {
  const { policy, open } = remembered()
  const identity = open()
  await identity.login(user.username, 'synthetic', true)
  identity.lock()
  expect(policy.read()).not.toBeNull()
  await identity.login(user.username, 'synthetic', false)
  expect(policy.read()).toBeNull()
  identity.lock()
  policy.save = () => {
    throw new Error('synthetic')
  }
  await identity.login(user.username, 'synthetic', true)
  expect(identity.status).toMatchObject({
    remembered: false,
    user,
    warning: expect.stringContaining('安全存储'),
  })
  expect(policy.read()).toBeNull()
})

it.each(['untrusted', 'revoked', 'invalid-response'])(
  '离线重连遇到 %s 时不继续显示旧资料',
  async (reason) => {
    const { api, open, policy } = remembered()
    await open().login(user.username, 'synthetic', true)
    api.me.mockRejectedValueOnce('offline').mockRejectedValueOnce(reason)
    const identity = open()
    await identity.restore()
    expect(identity.status).toMatchObject({ offline: true, user })
    await expect(identity.refresh()).rejects.toBe(reason)
    expect(identity.user).toBeNull()
    expect(policy.read()).toBeNull()
  },
)

it('恢复中关闭窗口，迟到的核验不能重新激活会话', async () => {
  const { open, policy } = remembered()
  await open().login(user.username, 'synthetic', true)
  const next = open()
  const pending = next.restore()
  next.lock()
  await expect(pending).rejects.toThrow('会话已变化')
  expect(next.user).toBeNull()
  expect(policy.read()).not.toBeNull()
})

it('认证服务器返回已失效时仍完成本地退出', async () => {
  const { open, api, policy } = remembered()
  const identity = open()
  await identity.login(user.username, 'synthetic', true)
  api.logout = async () => {
    throw 'revoked'
  }
  await identity.logout(false)
  expect(identity.user).toBeNull()
  expect(policy.read()).toBeNull()
})

it('切换账号后只能打开新空间，旧目标不能继续上传', async () => {
  const { open, api, policy } = remembered()
  const identity = open()
  await identity.login(user.username, 'synthetic', true)
  const old = identity.account()
  await expect(identity.login('other', 'synthetic')).rejects.toThrow('退出')
  await identity.logout(false)
  const second = { ...user, id: 8, username: 'other' }
  api.login = async () => ({
    user: second,
    expires_at: '2099-01-01T00:00:00Z',
    access_token: 'synthetic-other',
  })
  api.me.mockResolvedValue(second)
  await identity.login('other', 'synthetic', true)
  const send = vi.fn()
  await expect(identity.authorized(old, send)).rejects.toThrow()
  expect(send).not.toHaveBeenCalled()
  expect(policy.read()?.user.id).toBe(8)
  const restored = open()
  await restored.restore()
  expect(restored.account().userId).toBe(8)
})
