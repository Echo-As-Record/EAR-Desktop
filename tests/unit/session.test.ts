import { expect, it, vi } from 'vitest'
import { TEST_INSTANCE, type Info } from '../../src/contracts/desktop'
import { Identity } from '../../src/modules/identity'
import { validCredentials, validForm } from '../../src/shell/ipc/validation'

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
