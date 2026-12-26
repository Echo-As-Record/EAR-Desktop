import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Settings } from '../../src/infrastructure/settings'
import { StorageError } from '../../src/infrastructure/storage/identity'

const account = { instanceId: '018fcde1-0000-7000-8000-000000000001', userId: 7 }
const elsewhere = { ...account, instanceId: '018fcde1-0000-7000-8000-000000000002' }
const another = { ...account, userId: 8 }
const origin = 'https://ear.example.org'
let db: DatabaseSync
let settings: Settings

beforeEach(() => {
  db = new DatabaseSync(':memory:')
  db.exec(
    'CREATE TABLE settings (scope TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(scope,name)) STRICT',
  )
  settings = new Settings(db)
})
afterEach(() => db.close())

it('缺省不上传、永久保留；设置按实例、用户、采集器隔离，全局暂停不抹除授权', () => {
  expect(settings.paused).toBe(false)
  expect(settings.retention(account)).toBeNull()
  expect(settings.autoUpload(account, 'microphone')).toBe(false)
  settings.setAutoUpload(account, 'microphone', true)
  settings.setRetention(account, 30)
  settings.paused = true
  settings = new Settings(db)
  expect(settings.paused).toBe(true)
  for (const target of [another, elsewhere]) {
    expect(settings.autoUpload(target, 'microphone')).toBe(false)
    expect(settings.retention(target)).toBeNull()
  }
  expect(settings.autoUpload(account, 'file-import')).toBe(false)
  expect(settings.autoUpload(account, 'microphone')).toBe(true)
  expect(settings.retention(account)).toBe(30)
  settings.paused = false
  settings.setAutoUpload(account, 'microphone', false)
  expect(settings.paused).toBe(false)
  expect(settings.autoUpload(account, 'microphone')).toBe(false)
  for (const days of [90, 7, null] as const) {
    settings.setRetention(account, days)
    expect(settings.retention(account)).toBe(days)
  }
})

it('HTTPS origin 规范化；首次登记和冲突重试都不覆盖已知实例', () => {
  expect(settings.instance(origin)).toBeNull()
  const first = settings.ensureInstance(
    'https://EAR.example.org:443/',
    account.instanceId,
    'dev0-1',
  )
  expect(first).toEqual({ origin, instanceId: account.instanceId, protocol: 'dev0-1' })
  expect(settings.ensureInstance(origin, account.instanceId, 'dev0-1')).toEqual(first)
  expect(() => settings.ensureInstance(origin, elsewhere.instanceId, 'dev0-1')).toThrow(
    StorageError,
  )
  expect(settings.instance(origin)).toEqual(first)
  expect(settings.instance(origin + ':444')).toBeNull()
  expect(settings.ensureInstance(origin + ':444', elsewhere.instanceId, 'dev0-1').instanceId).toBe(
    elsewhere.instanceId,
  )
})

it('同实例升级协议不改上传授权，重启后不能降级或跨版本冒用实例', () => {
  const first = settings.selectInstance(origin, account.instanceId, 'dev0-1')
  settings.setAutoUpload(account, 'file-import', true)
  expect(() =>
    settings.ensureInstance('https://alias.example.org', first.instanceId, 'dev0-2'),
  ).toThrow(StorageError)
  expect(() => settings.upgradeInstance(origin, elsewhere.instanceId)).toThrow(StorageError)
  expect(settings.instance(origin)).toEqual(first)
  settings.upgradeInstance(origin, account.instanceId)
  settings = new Settings(db)
  expect(settings.selectedInstance(first)).toEqual({ ...first, protocol: 'dev0-2' })
  expect(settings.autoUpload(account, 'file-import')).toBe(true)
  expect(() => settings.selectInstance(origin, account.instanceId, 'dev0-1')).toThrow(StorageError)
  expect(() =>
    settings.ensureInstance('https://alias.example.org', first.instanceId, 'dev0-1'),
  ).toThrow(StorageError)
  expect(settings.instance(origin)?.protocol).toBe('dev0-2')
})

it('唯一选定的目标跨启动保留，拒绝其他主机冒用既有实例 ID', () => {
  const first = settings.ensureInstance(origin, account.instanceId, 'dev0-1')
  expect(settings.selectedInstance(first)).toEqual(first)
  const next = settings.selectInstance('https://next.example.org', elsewhere.instanceId)
  expect(() => settings.selectInstance('https://alias.example.org', account.instanceId)).toThrow(
    StorageError,
  )
  expect(() => settings.selectInstance(origin, another.instanceId.replace(/1$/, '3'))).toThrow(
    StorageError,
  )
  expect(new Settings(db).selectedInstance(first)).toEqual(next)
})

it('拒绝凭据、路径、无效协议、越域标识和非枚举输入，坏输入不入库', () => {
  for (const input of [
    'http://ear.example.org',
    'https://user:fake@ear.example.org',
    origin + '/path',
    origin + '?x',
    origin + '#',
    origin + '/..',
    'https://',
    'https://ex\nample.org',
  ]) {
    expect(() => settings.ensureInstance(input, account.instanceId, 'dev0-1')).toThrow(StorageError)
  }
  expect(() => settings.ensureInstance(origin, 'bad', 'dev0-1')).toThrow(StorageError)
  expect(() => settings.ensureInstance(origin, account.instanceId, 'dev0-10' as 'dev0-1')).toThrow(
    StorageError,
  )
  for (const collector of ['', '../', 'x:collector:y', 'user\0other', 'a'.repeat(129)]) {
    expect(() => settings.setAutoUpload(account, collector, true)).toThrow(StorageError)
  }
  expect(() => settings.setAutoUpload({ ...account, userId: 0 }, 'mic', true)).toThrow(StorageError)
  expect(() => settings.setAutoUpload(account, 'mic', 1 as unknown as boolean)).toThrow(
    StorageError,
  )
  expect(() => settings.setRetention(account, 14 as 7)).toThrow(StorageError)
  expect(() => {
    settings.paused = 'false' as unknown as boolean
  }).toThrow(StorageError)
  expect(db.prepare('SELECT * FROM settings').all()).toHaveLength(0)
})

it('损坏的值禁止自动上传、禁止清理、维持暂停，损坏的实例绑定不被替换', () => {
  settings.setAutoUpload(account, 'mic', true)
  settings.setRetention(account, 7)
  settings.paused = true
  settings.ensureInstance(origin, account.instanceId, 'dev0-1')
  db.exec("UPDATE settings SET value='unexpected'")
  expect(settings.autoUpload(account, 'mic')).toBe(false)
  expect(settings.retention(account)).toBeNull()
  expect(settings.paused).toBe(true)
  expect(() => settings.ensureInstance(origin, account.instanceId, 'dev0-1')).toThrow(StorageError)
  expect(db.prepare("SELECT value FROM settings WHERE name='binding'").get()?.value).toBe(
    'unexpected',
  )
  db.exec("UPDATE settings SET value='on' || char(0) || 'bad' WHERE name='auto_upload'")
  expect(() => settings.autoUpload(account, 'mic')).toThrow(StorageError)
})
