import { it, expect } from 'vitest'
import { TEST_INSTANCE, TEST_ORIGIN, type Metadata } from '../../src/contracts/desktop'
import { environmentFor, profileFor, build } from '../../src/shell/main/environment'
import { decodeMetadata } from '../../src/modules/raw-data'

const origin = 'https://service.invalid'
const instanceId = '01941f29-7c00-7a31-8d92-34a6d38c1e71'
const release = { channel: 'release', production: { origin, instanceId } } as const
it('内测、正式构建目录独立，只认配置的来源与实例组合，不从 normal 推断用途', () => {
  expect(profileFor(build).directory).toBe('desktop-dev0-1')
  expect(profileFor(release).directory).not.toBe(profileFor(build).directory)
  expect(environmentFor(TEST_ORIGIN, TEST_INSTANCE)).toBe('staging')
  expect(environmentFor(origin, instanceId)).toBe('unverified')
  expect(environmentFor(origin, instanceId, release)).toBe('production')
  expect(environmentFor(TEST_ORIGIN, instanceId, release)).toBe('unverified')
  expect(environmentFor(origin, TEST_INSTANCE, release)).toBe('unverified')
})
it.each([
  { origin: TEST_ORIGIN, instanceId },
  { origin, instanceId: TEST_INSTANCE },
  { origin, instanceId: '' },
  { origin: 'http://ear.invalid', instanceId },
])('正式配置拒绝缺失或联调绑定 #%#', (production) => {
  expect(() => profileFor({ channel: 'release', production })).toThrow()
})

const original: Metadata = {
  id: instanceId,
  type: 'audio',
  source_type: null,
  source_id: null,
  capture_device_id: TEST_INSTANCE,
  started_at: '2026-12-17T14:00:00+08:00',
  ended_at: '2026-12-17T06:01:00.000000Z',
  timezone: 'Asia/Shanghai',
  file_name: '音频.m4a',
  media_type: 'audio/mp4',
  format: null,
  file_size_bytes: 20,
  sha256: '1'.repeat(64),
  capture_note: null,
}
it('旧行和扩展字段映射为既有十四字段，不重写时间、文件名或原始字节信息', () => {
  const extra = { ...original, server_added: 'ignore' }
  expect(
    decodeMetadata(JSON.stringify(Object.fromEntries(Object.entries(extra).reverse()))),
  ).toEqual(original)
  expect(Object.keys(original)).toHaveLength(14)
})
it.each([
  { capture_device_id: null },
  { sha256: '' },
  { file_name: '../bad' },
  { ended_at: null },
  { file_size_bytes: -1 },
  { type: 'other' },
  { capture_note: 123 },
])('不可用记录不能进入原件传输 #%#', (bad) => {
  expect(() => decodeMetadata(JSON.stringify({ ...original, ...bad }))).toThrow()
})
