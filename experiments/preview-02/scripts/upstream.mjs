// Never execute downloaded code at setup. Export only blobs from the pinned tree,
// verify all bytes, and never overwrite an existing (possibly edited) checkout.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { cache, prepare, upstream } from './paths.mjs'

export const commit = '810269f5550f90edd7644f9d2fc62fc3f8c40a08'
const tree = '620e3415c1b4ee19a5b579065adfb555e286ab8f'
const digest = '7d22824df8e5f00f3dea1294a43cba540134403deb5101d43db5fc4ab6d7395c'
const remote = 'https://github.com/Echo-As-Record/Echo-As-Record.git'
const git = (repo, ...args) =>
  execFileSync('git', ['-C', repo, ...args], {
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_REPLACE_OBJECTS: '1',
      GIT_NO_LAZY_FETCH: '1',
    },
    maxBuffer: 8 * 1024 * 1024,
  })

function files(dir, prefix = '') {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const name = prefix + entry.name
    if (entry.isDirectory()) return files(join(dir, entry.name), name + '/')
    if (!entry.isFile()) throw Error('预览输入不应包含链接或特殊文件。')
    return [name]
  })
}

export function verify(dir = upstream) {
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
    throw Error('未找到固定预览，请在实验目录执行 npm run setup。')
  const sum = createHash('sha256')
  const names = files(dir).sort()
  for (const name of names) {
    sum.update(name + '\0').update(
      createHash('sha256')
        .update(readFileSync(join(dir, name)))
        .digest(),
    )
  }
  if (names.length !== 63 || sum.digest('hex') !== digest)
    throw Error('预览文件集不匹配，拒绝执行。请先另存修改并移走旧副本，再运行 setup。')
  return names.length
}

function setup(args) {
  const local = args[0] === '--from' && args.length === 2 ? resolve(args[1]) : null
  const check = args.length === 1 && args[0] === '--verify'
  if (args.length && !local && !check)
    throw Error('用法：npm run setup [-- --from <已有 Server Git 仓库>] 或 npm run verify')
  prepare()
  if (!check && !lstatSync(upstream, { throwIfNoEntry: false })) {
    const repo = local ?? mkdtempSync(join(cache, 'git-'))
    if (!local) {
      git(repo, 'init', '-q', '--bare')
      git(repo, 'remote', 'add', 'origin', remote)
      git(
        repo,
        '-c',
        'remote.origin.promisor=true',
        'fetch',
        '--no-tags',
        '--depth=1',
        '--filter=blob:none',
        'origin',
        commit,
      )
      git(repo, 'config', 'remote.origin.promisor', 'true')
      git(repo, 'config', 'remote.origin.partialclonefilter', 'blob:none')
    }
    if (git(repo, 'rev-parse', `${commit}:developer-preview`).toString().trim() !== tree)
      throw Error('上游树与固定版本不符。')
    const folder = mkdtempSync(join(cache, 'export-'))
    const entries = git(repo, 'ls-tree', '-r', '-z', tree).toString().split('\0').filter(Boolean)
    if (entries.length !== 63) throw Error('预览文件数量不匹配。')
    // cat-file --batch supplies the original Git bytes, including LF on Windows.
    const blobs = entries.map((line) => {
      const match = /^(100644|100755) blob ([0-9a-f]{40})\t([a-zA-Z0-9_./-]+)$/.exec(line)
      if (!match || match[3].split('/').some((n) => ['', '..', '.'].includes(n)))
        throw Error('非预期的文件条目')
      return { mode: match[1], oid: match[2], name: match[3] }
    })
    if (!local) {
      execFileSync(
        'git',
        [
          '-C',
          repo,
          'fetch',
          '--no-tags',
          '--no-write-fetch-head',
          '--no-recurse-submodules',
          '--stdin',
          'origin',
        ],
        {
          input: blobs.map((b) => b.oid + '\n').join(''),
          env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        },
      )
    }
    const bytes = execFileSync('git', ['-C', repo, 'cat-file', '--batch'], {
      input: blobs.map((b) => b.oid + '\n').join(''),
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' },
      maxBuffer: 8 * 1024 * 1024,
    })
    let cursor = 0
    for (const item of blobs) {
      const pos = bytes.indexOf(10, cursor)
      const [oid, kind, size] = bytes.subarray(cursor, pos).toString().split(' ')
      if (oid !== item.oid || kind !== 'blob' || !/^\d+$/.test(size))
        throw Error('缺少预览对象，请使用含完整预览子树的仓库。')
      const target = join(folder, item.name)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, bytes.subarray(pos + 1, pos + 1 + Number(size)), {
        flag: 'wx',
        mode: item.mode === '100755' ? 0o700 : 0o600,
      })
      cursor = pos + 2 + Number(size)
    }
    verify(folder)
    renameSync(folder, upstream)
  }
  console.log(`Preview 0.2 ${commit.slice(0, 7)}: verified ${verify()} files`)
}
if (process.argv[1] === fileURLToPath(import.meta.url)) setup(process.argv.slice(2))
