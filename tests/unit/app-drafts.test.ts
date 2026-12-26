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
  moduleId: 'example.daylist.main',
  revision: 'a'.repeat(64),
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
  dir = join(root, 'app-drafts-v2')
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
      scope.moduleId,
      scope.revision,
      draft.id,
      '合成内容',
      intent.requestId,
      storage.encryptString.mock.lastCall![0],
    ])
      expect(bytes.includes(field)).toBe(false)
  }
  expect(readdirSync(root)).toEqual(['app-drafts-v2'])
})

it.each([
  { origin: 'https://another.invalid' },
  { instanceId: uuid(15) },
  { userId: 43 },
  { moduleId: 'demo.daylist.main' },
  { moduleId: 'example.other.main' },
  { moduleId: 'example.daylist.another' },
  { pageId: 'another_page' },
  { date: '2026-12-26' },
])('稳定身份按来源、实例、账号、完整模块名、页面、日期隔离，移动密文不可复用 #%#', (change) => {
  const { store } = fixture(),
    other = { ...scope, ...change }
  store.write(scope, snapshot)
  const first = paths()[0]!
  expect(store.read(other)).toBeNull()
  store.write(other, snapshot)
  const second = paths().find((path) => path !== first)!
  const moved = readFileSync(first)
  writeFileSync(second, moved)
  expect(() => store.read(other)).toThrow(AppDraftError)
  expect(() => store.write(other, snapshot)).toThrow(AppDraftError)
  expect(() => store.remove(other)).toThrow(AppDraftError)
  expect(readFileSync(second)).toEqual(moved)
  expect(store.read(scope)).toEqual(snapshot)
})

it('同一模块重新准入后恢复原请求；指纹变化时拒绝读取、覆盖、删除或新建并行草稿', () => {
  const { store, storage } = fixture()
  const pending: AppSnapshot = {
    draft,
    pending: { time, request: { ...intent, slot: 'save', list } },
  }
  store.write(scope, pending)
  const file = paths()[0]!
  const original = readFileSync(file)
  const restarted = new AppDraftStore(root, storage)
  const changed = { ...scope, revision: 'a'.repeat(63) + 'b' }
  expect(() => restarted.read(changed)).toThrow(AppDraftError)
  expect(() => restarted.write(changed, snapshot)).toThrow(AppDraftError)
  expect(() => restarted.remove(changed)).toThrow(AppDraftError)
  expect(paths()).toEqual([file])
  expect(readFileSync(file)).toEqual(original)
  expect(restarted.read({ ...scope })).toStrictEqual(pending)
  restarted.remove(scope)
  restarted.remove(scope)
  expect(paths()).toEqual([])
})

it('旧安装 ID 下的 v1 密文和暂存文件不被读取、认领、覆盖或清理', () => {
  const { store, storage } = fixture()
  const legacy = join(root, 'app-drafts-v1')
  mkdirSync(legacy, { mode: 0o700 })
  const files = ['1'.repeat(64) + '.draft', uuid(1) + '.tmp']
  const bytes = Buffer.from('既有不透明的合成文件')
  for (const file of files) writeFileSync(join(legacy, file), bytes)
  expect(store.read(scope)).toBeNull()
  store.remove(scope)
  expect(storage.decryptString).not.toHaveBeenCalled()
  store.write(scope, snapshot)
  expect(store.read(scope)).toStrictEqual(snapshot)
  store.remove(scope)
  expect(readdirSync(legacy).sort()).toEqual(files.sort())
  for (const file of files) expect(readFileSync(join(legacy, file))).toEqual(bytes)
})

it.each(['basic_text', 'unknown', ''])(
  '安全存储不可用或不可信不新建、不覆盖，未核实原稿时不删除：%s',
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
    expect(() => store.remove(scope)).toThrow(AppDraftError)
    storage.getSelectedStorageBackend.mockReturnValue('kwallet6')
    expect(store.read(scope)).toEqual(snapshot)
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
    { revision: uuid(3) },
    { revision: 'A'.repeat(64) },
    { revision: 'f'.repeat(63) },
    { revision: '0'.repeat(65) },
    { instanceId: 'bad' },
    { moduleId: 'bad' },
    { moduleId: 'example.daylist' },
    { moduleId: 'example.daylist.main.extra' },
    { moduleId: 'Example.daylist.main' },
    { moduleId: 'example..main' },
    { moduleId: 'example.daylist.main/../../escape' },
    { moduleId: uuid(2) },
    { moduleId: 'a'.repeat(65) + '.b.c' },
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
