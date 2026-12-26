import { dialog, shell, type BrowserWindow } from 'electron'
import type { Account, DataScope, User } from '../../contracts/desktop'
import {
  findItem,
  LibraryError,
  requireId,
  sameSpace,
  type LibraryStore,
} from '../../modules/raw-data'

export function libraryScope(input: unknown, current: () => Account): DataScope {
  if (input === 'local') return 'local'
  if (input === 'account') return current()
  throw new LibraryError('请明确选择资料空间。')
}

export function libraryActions(
  store: LibraryStore,
  current: () => BrowserWindow | null,
  account: () => Account,
  user: () => User | null,
  origin: () => string,
) {
  function guard(window: BrowserWindow, owner: DataScope) {
    return () => {
      if (
        current() !== window ||
        window.isDestroyed() ||
        (owner !== 'local' && !sameSpace(owner, account()))
      )
        throw new LibraryError('窗口或账号已变化，操作已取消。')
    }
  }
  return {
    async remove(window: BrowserWindow, library: unknown, input: unknown) {
      const owner = libraryScope(library, account)
      const id = requireId(input)
      const item = findItem(store, owner, id)
      const location = owner === 'local' ? '仅本机' : `${origin()} · ${user()?.username}`
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        buttons: ['取消', '移到回收站'],
        cancelId: 0,
        defaultId: 0,
        noLink: true,
        message: '删除本地副本？',
        detail: [
          location,
          item.displayName ?? item.metadata.file_name,
          `原始文件：${item.metadata.file_name}`,
          `原始数据 ID：${id}`,
          item.receipt
            ? '文件曾经上传过，但服务器上可能已没有这份文件。'
            : '尚未确认上传成功，这可能是唯一一份文件。',
          item.pendingUpload ? '此操作还会取消待上传任务。' : '',
          '只删除 EAR 中的本地副本，不影响原文件或服务器。清空回收站后可能无法恢复。',
        ]
          .filter(Boolean)
          .join('\n'),
      })
      if (response === 1)
        await store.remove(owner, id, (path) => shell.trashItem(path), guard(window, owner))
    },
    async claim(window: BrowserWindow, input: unknown) {
      const owner = account(),
        id = requireId(input)
      const item = findItem(store, 'local', id)
      const { response } = await dialog.showMessageBox(window, {
        type: 'question',
        buttons: ['取消', '移入账号并上传'],
        cancelId: 0,
        defaultId: 0,
        noLink: true,
        message: `移入「${user()?.username}」并上传？`,
        detail: [
          item.displayName ?? item.metadata.file_name,
          `原始文件：${item.metadata.file_name}`,
          `原始数据 ID：${id}`,
          `服务器：${origin()}`,
          `实例：${owner.instanceId}`,
          `账号：${user()?.username}（${owner.userId}）`,
          '文件会从「仅本机」移到「账号文件」，并上传原文件和录音信息。若上传失败，请在该账号下重试。',
        ].join('\n'),
      })
      if (response !== 1) return false
      const verify = guard(window, owner)
      await store.claim(owner, id, verify)
      verify()
      return true
    },
  }
}
