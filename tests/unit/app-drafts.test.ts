import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { AppSnapshot } from '../../src/contracts/apps'
import { AppDraftError, AppDraftStore, type DraftScope } from '../../src/infrastructure/app-drafts'

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, renameSync: vi.fn(fs.renameSync) }
})

const uuid = (n: number) => `01941f29-7c00-7a31-8d92-${String(n).padStart(12, '0')}`
const scope: DraftScope = {
  origin: 'https://example.invalid:12345',
  instanceId: uuid(1),
  userId: 42,
  installationId: uuid(2),
  revision: uuid(3),
  pageId: 'sample_page',
  date: '2026-12-25',
}
const marker = '仅存于内存的合成内容 🧪\r\n **标记**  \n'
const list = [{ key: uuid(4), title: '', body: marker }]
const draft = { id: uuid(5), baseRevision: 'r1', original: [], list }
const intent = {
  date: scope.date,
  requestId: uuid(6),
  id: draft.id,
  baseRevision: draft.baseRevision,
}
const time = 1800000000000
const snapshot: AppSnapshot = { draft, pending: null }

let root: string
let dir: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ear-drafts-')))
  dir = join(root, 'app-drafts-v1')
})
afterEach(() => {
  vi.mocked(renameSync).mockReset()
  expect(dirname(root)).toBe(realpathSync(tmpdir()))
  expect(basename(root)).toMatch(/^ear-drafts-[a-zA-Z0-9]{6}$/)
  rmSync(root, { recursive: true, force: true })
})

function fixture() {
  // Opaque handles in memory only. No OS credentials or real account involved.
  const keys = new Map<string, string>()
  const storage = {
    isEncryptionAvailable: vi.fn(() => true),
    getSelectedStorageBackend: vi.fn(() => 'kwallet6'),
    encryptString: vi.fn((secret: string) => {
      const name = `handle-${keys.size}`
      keys.set(name, secret)
      return Buffer.from(name)
    }),
    decryptString: vi.fn((value: Buffer) => {
      const secret = keys.get(value.toString())
      if (!secret) throw Error(marker)
      return secret
    }),
  }
  return { storage, store: new AppDraftStore(root, storage, 'linux') }
}
const paths = () => readdirSync(dir).map((name) => join(dir, name))

it('未完成内容、空行和未决写请求经重建仍可恢复，明文和身份不写盘', () => {
  const { storage, store } = fixture()
  expect(store.read(scope)).toBeNull()
  expect(readdirSync(root)).toEqual([])
  const cases: AppSnapshot[] = [
    { draft: { ...draft, list: [], baseRevision: null }, pending: null },
    snapshot,
    { draft, pending: { time, request: { ...intent, slot: 'save', list } } },
    { draft: null, pending: { time, request: { ...intent, slot: 'delete' } } },
    {
      draft: null,
      pending: {
        time,
        request: {
          ...intent,
          slot: 'generate',
          timezone: 'Asia/Shanghai',
          id: null,
          baseRevision: null,
        },
      },
    },
  ]
  for (const value of cases) {
    store.write(scope, value)
    expect(new AppDraftStore(root, storage).read(scope)).toStrictEqual(value)
    const files = paths()
    expect(files).toHaveLength(1)
    const file = files[0]!
    expect(basename(file)).toMatch(/^[a-f0-9]{64}\.draft$/)
    if (process.platform !== 'win32') {
      expect(lstatSync(file).mode & 0o077).toBe(0)
      expect(lstatSync(dir).mode & 0o077).toBe(0)
    }
    const bytes = readFileSync(file)
    for (const field of [
      scope.pageId,
      scope.date,
      scope.origin,
      scope.installationId,
      draft.id,
      '合成内容',
      intent.requestId,
      storage.encryptString.mock.lastCall![0],
    ])
      expect(bytes.includes(field)).toBe(false)
  }
  expect(readdirSync(root)).toEqual(['app-drafts-v1'])
})

it.each([
  { origin: 'https://another.invalid' },
  { instanceId: uuid(15) },
  { userId: 43 },
  { installationId: uuid(10) },
  { revision: uuid(11) },
  { pageId: 'another_page' },
  { date: '2026-12-26' },
])('七维草稿隔离，移动有效密文也不能解密 #%#', (change) => {
  const { store } = fixture(),
    other = { ...scope, ...change }
  store.write(scope, snapshot)
  const first = paths()[0]!
  expect(store.read(other)).toBeNull()
  store.write(other, snapshot)
  const second = paths().find((path) => path !== first)!
  writeFileSync(second, readFileSync(first))
  expect(() => store.read(other)).toThrow(AppDraftError)
  store.remove(other)
  store.remove(other)
  expect(store.read(scope)).toEqual(snapshot)
})

it.each(['basic_text', 'unknown', ''])(
  '安全存储不可用或不可信不新建文件、不覆盖，允许显式丢弃：%s',
  (backend) => {
    const { store, storage } = fixture()
    storage.isEncryptionAvailable.mockReturnValue(false)
    expect(store.available()).toBe(false)
    expect(() => store.write(scope, snapshot)).toThrow(AppDraftError)
    expect(readdirSync(root)).toEqual([])
    storage.isEncryptionAvailable.mockReturnValue(true)
    store.write(scope, snapshot)
    storage.getSelectedStorageBackend.mockReturnValue(backend)
    expect(store.available()).toBe(false)
    expect(() => store.read(scope)).toThrow(AppDraftError)
    expect(() => store.write(scope, snapshot)).toThrow(AppDraftError)
    expect(storage.encryptString).toHaveBeenCalledTimes(1)
    expect(storage.decryptString).not.toHaveBeenCalled()
    store.remove(scope)
    expect(paths()).toEqual([])
  },
)

it('系统密钥或写入失败时保留已提交文件；错误不包含草稿或本机路径', () => {
  const { store, storage } = fixture()
  store.write(scope, snapshot)
  const original = paths()[0]!
  const previous = readFileSync(original)
  storage.encryptString
    .mockImplementationOnce((text) => Buffer.from(text))
    .mockImplementationOnce(() => {
      throw Error(marker)
    })
  expect(() => store.write(scope, snapshot)).toThrow(new AppDraftError())
  expect(() => store.write(scope, snapshot)).toThrow(new AppDraftError())
  vi.mocked(renameSync).mockImplementationOnce(() => {
    throw Error(root + marker)
  })
  expect(() => store.write(scope, { ...snapshot, draft: { ...draft, list: [] } })).toThrow(
    new AppDraftError(),
  )
  expect(paths()).toEqual([original])
  expect(readFileSync(original)).toEqual(previous)
  expect(store.read(scope)).toEqual(snapshot)
  storage.isEncryptionAvailable.mockImplementationOnce(() => {
    throw Error(marker)
  })
  expect(store.available()).toBe(false)
})

it('拒绝损坏、截断、超长文件及无效密钥，不会读取为无草稿', () => {
  const { store, storage } = fixture()
  store.write(scope, snapshot)
  const file = paths()[0]!
  storage.decryptString.mockReturnValueOnce('bad-key')
  expect(() => store.read(scope)).toThrow(AppDraftError)
  const data = readFileSync(file)
  data[data.length - 1] = data[data.length - 1]! ^ 1
  writeFileSync(file, data)
  expect(() => store.read(scope)).toThrow(AppDraftError)
  writeFileSync(file, Buffer.alloc(3))
  expect(() => store.read(scope)).toThrow(AppDraftError)
  truncateSync(file, 3 * 1024 * 1024)
  expect(() => store.read(scope)).toThrow(AppDraftError)
})

it('拒绝越界身份、非法日期、错误请求和凭据字段；超限不写盘', () => {
  const { store, storage } = fixture()
  for (const change of [
    { origin: 'https://host.invalid/path' },
    { userId: 0 },
    { date: '2026-02-29' },
    { pageId: '../foreign' },
    { revision: 'bad' },
    { instanceId: 'bad' },
    { installationId: 'bad' },
  ]) {
    expect(() => store.write({ ...scope, ...change }, snapshot)).toThrow(AppDraftError)
  }
  const request = { ...intent, slot: 'save', list }
  for (const bad of [
    null,
    {},
    { ...snapshot, access_token: 'test' },
    { draft: { ...draft, list: [{ field: 7 }] }, pending: null },
    { draft: { ...draft, list: Array(2) }, pending: null },
    { draft: { ...draft, list: Array(101).fill(list[0]) }, pending: null },
    { draft: { ...draft, baseRevision: 'x'.repeat(1025) }, pending: null },
    { draft: { ...draft, list: [{ body: '🧪'.repeat(530000) }] }, pending: null },
    ...[
      { slot: 'load' },
      { requestId: 'bad' },
      { date: '2026-12-26' },
      { id: uuid(19) },
      { baseRevision: null },
      { password: 'test' },
    ].map((change) => ({ draft, pending: { time, request: { ...request, ...change } } })),
  ])
    expect(() => store.write(scope, bad as AppSnapshot)).toThrow(AppDraftError)
  expect(storage.encryptString).not.toHaveBeenCalled()
  expect(readdirSync(root)).toEqual([])
})

it('有额外硬链接时拒绝读写与删除，保护外部文件', () => {
  const { store } = fixture()
  store.write(scope, snapshot)
  const file = paths()[0]!,
    external = join(root, 'unrelated')
  linkSync(file, external)
  const original = readFileSync(external)
  expect(() => store.read(scope)).toThrow(AppDraftError)
  expect(() => store.write(scope, snapshot)).toThrow(AppDraftError)
  expect(() => store.remove(scope)).toThrow(AppDraftError)
  expect(readFileSync(external)).toEqual(original)
})

it('目录是符号链接或联接时不跟随', () => {
  const { store } = fixture()
  const external = join(root, 'unrelated')
  mkdirSync(external, { mode: 0o700 })
  symlinkSync(external, dir, process.platform === 'win32' ? 'junction' : 'dir')
  expect(() => store.read(scope)).toThrow(AppDraftError)
  expect(() => store.write(scope, snapshot)).toThrow(AppDraftError)
  expect(() => store.remove(scope)).toThrow(AppDraftError)
  expect(readdirSync(external)).toEqual([])
})
