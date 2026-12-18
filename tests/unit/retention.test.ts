import { expect, it, vi } from 'vitest'
import { TEST_INSTANCE, type Item, type RemoteItem } from '../../src/contracts/desktop'
import { runRetention } from '../../src/modules/transfer'

const now = Date.UTC(2026, 11, 18)
function setup() {
  const account = { userId: 1, instanceId: '01941f29-7c00-7a31-8d92-34a6d38c1e72' }
  const metadata: Item['metadata'] = {
    id: '01941f29-7c00-7a31-8d92-34a6d38c1e71',
    type: 'audio',
    source_type: null,
    source_id: null,
    capture_device_id: account.instanceId,
    started_at: '2026-11-01T12:00:00.000000Z',
    ended_at: '2026-11-01T12:01:00.000000Z',
    timezone: 'UTC',
    file_name: 'synthetic.m4a',
    media_type: 'audio/mp4',
    format: null,
    file_size_bytes: 3,
    sha256: 'a'.repeat(64),
    capture_note: null,
  }
  const receipt = {
    id: metadata.id,
    file_size_bytes: 3,
    sha256: metadata.sha256,
    uploaded_at: '2026-11-01T13:00:00.000000Z',
  }
  const item: Item = { metadata, receipt }
  const remote: RemoteItem = { ...metadata, user_id: 1, uploaded_at: receipt.uploaded_at }
  const port = {
    account,
    days: 7 as const,
    trusted: true,
    classify: () => 'stop' as const,
    eligible: vi.fn(() => true),
    due: vi.fn<(before: number) => Item[]>(() => [item]),
    detail: vi.fn(async () => remote),
    check: vi.fn(async () => receipt),
    remove: vi.fn(async (id: string, guard: () => void) => {
      expect(id).toBe(item.metadata.id)
      guard()
    }),
  }
  return { item, remote, receipt, port }
}

it.each([7, 30, 90] as const)('期限 %i 天，删除前重查条件和字节证据', async (days) => {
  const { port } = setup()
  expect(await runRetention({ ...port, days }, now)).toBe(1)
  expect(port.due).toHaveBeenCalledWith(now - days * 86400000)
  expect(port.check).toHaveBeenCalledOnce()
  expect(port.remove).toHaveBeenCalledOnce()
})

it.each([
  'test',
  'untrusted',
  'offline',
  'pending',
  'no-receipt',
  'wrong-user',
  'recreated',
  'mismatch',
  'busy',
])('不满足清理条件 %s 时保留本地副本', async (reason) => {
  const { item, remote, receipt, port } = setup()
  if (reason === 'test') port.account.instanceId = TEST_INSTANCE
  if (reason === 'untrusted') port.trusted = false
  if (reason === 'offline') port.eligible.mockReturnValue(false)
  if (reason === 'pending') item.pendingUpload = true
  if (reason === 'no-receipt') item.receipt = null
  if (reason === 'wrong-user') remote.user_id = 2
  if (reason === 'recreated') remote.uploaded_at = '2026-12-18T00:00:00.000000Z'
  if (reason === 'mismatch') port.check.mockResolvedValue({ ...receipt, sha256: 'b'.repeat(64) })
  if (reason === 'busy')
    port.check.mockImplementation(async () => {
      port.eligible.mockReturnValue(false)
      return receipt
    })
  expect(await runRetention(port, now)).toBe(0)
  expect(port.remove).not.toHaveBeenCalled()
})

it('清理期间新增待传依赖，最终 guard 阻止回收', async () => {
  const { port } = setup()
  const trash = vi.fn()
  port.remove.mockImplementation(async (_id, guard) => {
    port.due.mockReturnValue([])
    guard()
    trash()
  })
  await expect(runRetention(port, now)).rejects.toThrow('清理条件')
  expect(trash).not.toHaveBeenCalled()
})
