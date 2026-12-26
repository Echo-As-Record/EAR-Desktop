import { dialog, shell, type BrowserWindow } from 'electron'
import { dirname, relative, isAbsolute, sep } from 'node:path'
import { realpath } from 'node:fs/promises'
import type { Transfers, RemoteItem } from '../../contracts/desktop'
import { environmentFor } from './environment'
import { ApiError, type EarApi } from '../../infrastructure/http'
import { CopyError } from '../../infrastructure/storage'
import type { Settings } from '../../infrastructure/settings'
import type { LocalStore } from '../../infrastructure/storage'
import { Identity, SessionError } from '../../modules/identity'
import { requireId, sameSpace } from '../../modules/raw-data'
import { Transfer, TransferError, UploadQueue, TransferPolicy } from '../../modules/transfer'
import { publicFailure } from './errors'

type ActiveDownload = { controller: AbortController; id: string; received: number; total: number }

function defaultFilename(item: RemoteItem) {
  const extension =
    item.media_type === 'audio/mp4' ? 'm4a' : item.media_type === 'audio/wav' ? 'wav' : 'bin'
  return `ear-${item.id}.${extension}`
}

export function transferActions(
  root: string,
  origin: string,
  store: LocalStore,
  settings: Settings,
  identity: Identity,
  api: EarApi,
) {
  const transfer = new Transfer(identity, store, api)
  const policy = () => settings.transferPolicy(identity.account())
  let downloading: ActiveDownload | null = null
  let changes = 0
  const queue = new UploadQueue({
    store,
    account: () => (identity.user ? identity.account() : null),
    policy,
    send: (account, id, signal, onBytes) => transfer.send(account, id, signal, onBytes),
    classify(error) {
      const { code, error: message } = publicFailure(error)
      const status = error instanceof ApiError ? error.status : undefined
      const retryAfterMs = error instanceof ApiError ? error.retryAfterMs : undefined
      return {
        message,
        network:
          code === 'network' ||
          code === 'timeout' ||
          (error instanceof ApiError && error.retryableUpload),
        ...(status !== undefined ? { status } : code === 'session' ? { status: 401 } : {}),
        ...(retryAfterMs !== undefined && { retryAfterMs }),
      }
    },
  })
  const coordinator = new TransferPolicy({
    queue,
    account: () => (identity.user ? identity.account() : null),
    online: () => !identity.status.offline,
    trusted: (owner) => environmentFor(origin, owner.instanceId) === 'production',
    read: (owner) => settings.transferPolicy(owner),
    save: (owner, next) => settings.setTransferPolicy(owner, next),
    due: (owner, before) => store.due(owner, before),
    detail: (owner, id, signal) =>
      identity.authorized(owner, (t) => {
        signal.throwIfAborted()
        return api.detail(t, owner.userId, id)
      }),
    check: (owner, item, signal) =>
      identity.authorized(owner, (t, guard) =>
        api.download(t, item, null, signal, () => {}, guard),
      ),
    remove: (owner, id, guard) => store.remove(owner, id, (path) => shell.trashItem(path), guard),
    classify: (error) =>
      (error instanceof ApiError && (error.status === 404 || error.code === 'integrity')) ||
      (error instanceof CopyError && error.code === 'copy-incomplete')
        ? 'item'
        : 'stop',
  })
  function status(): Transfers {
    const owner = identity.account()
    const progress = downloading
      ? { id: downloading.id, received: downloading.received, total: downloading.total }
      : null
    return {
      policy: coordinator.policyFor(owner),
      cleanupAllowed: coordinator.cleanupAllowed,
      jobs: queue.jobs(),
      downloading: progress,
      revision: coordinator.revision + changes,
    }
  }
  function suspend() {
    coordinator.suspend()
    downloading?.controller.abort()
  }
  async function configure(window: BrowserWindow, input: unknown) {
    await coordinator.configure(input, async ({ owner, additions, shorter, next }) => {
      const response = await dialog.showMessageBox(window, {
        type: 'warning',
        defaultId: 0,
        cancelId: 0,
        buttons: ['取消', additions.length ? '开启自动上传' : '更改保留时间'],
        message: additions.length ? '为这个账号开启自动上传？' : '缩短本地文件保留时间？',
        detail: [
          origin,
          `账号：${identity.user?.username}（${owner.userId}）`,
          additions.length
            ? `仅自动上传今后新增的${additions.map((k) => (k === 'microphone' ? '麦克风录音' : '导入文件')).join('和')}。不会补传旧文件。请勿上传真实录音。`
            : '',
          shorter
            ? `已确认上传满 ${next.retention} 天的副本也将纳入清理。仅在线核对远端完整内容后移到系统回收站。`
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
      })
      if (window.isDestroyed() || !sameSpace(owner, identity.account()))
        throw new SessionError('会话已变化。')
      return response.response === 1
    })
    return status()
  }
  async function list(cursor: unknown) {
    if (
      cursor !== undefined &&
      (typeof cursor !== 'string' || !cursor.length || cursor.length > 4096)
    )
      throw new TransferError('分页参数无效。')
    const owner = identity.account()
    return identity.authorized(owner, (t) => api.list(t, owner.userId, cursor))
  }
  async function detail(input: unknown) {
    const owner = identity.account(),
      id = requireId(input)
    return identity.authorized(owner, (t) => api.detail(t, owner.userId, id))
  }
  async function download(window: BrowserWindow, input: unknown) {
    if (downloading) throw new TransferError('已有下载正在进行。')
    const owner = identity.account(),
      id = requireId(input)
    const job = { controller: new AbortController(), id, received: 0, total: 0 }
    downloading = job
    try {
      const item = await detail(id)
      job.total = item.file_size_bytes
      if (window.isDestroyed() || job.controller.signal.aborted) return null
      const result = await dialog.showSaveDialog(window, {
        title: '下载到电脑（请使用新文件名）',
        defaultPath: defaultFilename(item),
      })
      if (result.canceled || !result.filePath || job.controller.signal.aborted) return null
      const dest = result.filePath
      const rel = relative(await realpath(root), await realpath(dirname(dest)))
      if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
        throw new TransferError('请选择 Desktop 资料目录之外的位置。')
      return await identity.authorized(owner, (t, guard) =>
        api.download(
          t,
          item,
          dest,
          job.controller.signal,
          (n) => {
            job.received = n
          },
          () => {
            guard()
            if (window.isDestroyed() || downloading !== job)
              throw new SessionError('窗口已关闭，未发布下载。')
          },
        ),
      )
    } finally {
      downloading = null
      changes++
    }
  }
  async function tick(idle: () => boolean) {
    await coordinator.tick(() => idle() && !downloading)
  }
  return {
    status,
    suspend,
    tick,
    configure,
    download,
    detail,
    list,
    cancelDownload: () => {
      downloading?.controller.abort()
    },
    stopCleaning: () => coordinator.stopCleaning(),
    manual: (id: string) => queue.manual(id),
    control: (id: unknown, command: unknown) => {
      if (command !== 'pause' && command !== 'resume' && command !== 'cancel')
        throw new TransferError('未知操作。')
      queue.control(requireId(id), command)
      return status()
    },
    assertRemovable: (id: unknown) => {
      if (queue.jobs().some((job) => job.id === id && job.state === 'sending'))
        throw new TransferError('请先暂停或取消正在进行的上传。')
    },
  }
}
