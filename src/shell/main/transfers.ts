import { dialog, shell, type BrowserWindow } from 'electron'
import { dirname, relative, isAbsolute, sep } from 'node:path'
import { realpath } from 'node:fs/promises'
import {
  TEST_INSTANCE,
  TEST_ORIGIN,
  type Policy,
  type Transfers,
  type RemoteItem,
  type Account,
} from '../../contracts/desktop'
import { ApiError, type EarApi } from '../../infrastructure/http'
import type { Settings } from '../../infrastructure/settings'
import type { LocalStore } from '../../infrastructure/storage'
import { Identity, SessionError } from '../../modules/identity'
import { requireId, sameSpace } from '../../modules/raw-data'
import { Transfer, TransferError, UploadQueue, runRetention } from '../../modules/transfer'
import { publicFailure } from './errors'

type ActiveDownload = { controller: AbortController; id: string; received: number; total: number }

function validPolicy(input: unknown): input is Policy {
  if (!input || typeof input !== 'object') return false
  const p = input as Partial<Policy>
  return (
    typeof p.paused === 'boolean' &&
    !!p.auto &&
    typeof p.auto.microphone === 'boolean' &&
    typeof p.auto['file-import'] === 'boolean' &&
    (p.retention === null || p.retention === 7 || p.retention === 30 || p.retention === 90)
  )
}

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
  let policyOpen = false
  let cleaning: AbortController | null = null
  let nextCleanup = 0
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
        network: code === 'network' || code === 'timeout',
        ...(status !== undefined ? { status } : code === 'session' ? { status: 401 } : {}),
        ...(retryAfterMs !== undefined && { retryAfterMs }),
      }
    },
  })
  const allowed = (owner: Account) => origin !== TEST_ORIGIN && owner.instanceId !== TEST_INSTANCE
  function status(): Transfers {
    const owner = identity.account()
    const progress = downloading
      ? { id: downloading.id, received: downloading.received, total: downloading.total }
      : null
    return {
      policy: policy(),
      cleanupAllowed: allowed(owner),
      jobs: queue.jobs(),
      downloading: progress,
      revision: queue.revision + changes,
    }
  }
  function suspend() {
    queue.suspend()
    downloading?.controller.abort()
    cleaning?.abort()
    nextCleanup = 0
  }
  async function configure(window: BrowserWindow, input: unknown) {
    if (!validPolicy(input) || policyOpen) throw new TransferError('传输设置无效或正在确认。')
    const owner = identity.account()
    if (input.retention !== null && !allowed(owner))
      throw new TransferError('该联调实例禁止自动清理。')
    const previous = policy()
    const additions = (['file-import', 'microphone'] as const).filter(
      (k) => input.auto[k] && !previous.auto[k],
    )
    const shorter =
      input.retention !== null &&
      (previous.retention === null || input.retention < previous.retention)
    if (additions.length || shorter) {
      policyOpen = true
      try {
        const response = await dialog.showMessageBox(window, {
          type: 'warning',
          defaultId: 0,
          cancelId: 0,
          buttons: ['取消', '确认修改'],
          message: '确认当前账号的传输设置？',
          detail: [
            origin,
            `账号：${identity.user?.username}（${owner.userId}）`,
            additions.length
              ? `仅新产生的${additions.map((k) => (k === 'microphone' ? '麦克风录音' : '导入文件')).join('和')}会自动上传，不补发历史资料。请勿将真实录音发送至共享测试环境。`
              : '',
            shorter
              ? `已确认上传满 ${input.retention} 天的副本也将纳入清理。仅在线核对远端完整内容后移到系统回收站。`
              : '',
          ]
            .filter(Boolean)
            .join('\n'),
        })
        if (window.isDestroyed() || !sameSpace(owner, identity.account()))
          throw new SessionError('会话已变化。')
        if (response.response !== 1) return status()
      } finally {
        policyOpen = false
      }
    }
    cleaning?.abort()
    settings.setTransferPolicy(owner, input)
    queue.syncPolicy()
    nextCleanup = 0
    changes++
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
        title: '另存服务器原件（请选择新文件）',
        defaultPath: defaultFilename(item),
      })
      if (result.canceled || !result.filePath || job.controller.signal.aborted) return null
      const dest = result.filePath
      const rel = relative(await realpath(root), await realpath(dirname(dest)))
      if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
        throw new TransferError('请选择 Desktop 资料目录之外的位置。')
      return await identity.authorized(owner, (t) =>
        api.download(t, item, dest, job.controller.signal, (n) => {
          job.received = n
        }),
      )
    } finally {
      downloading = null
      changes++
    }
  }
  async function tick(idle: () => boolean) {
    if (!identity.user) {
      suspend()
      return
    }
    if (identity.status.offline || cleaning || !idle()) return
    await queue.tick()
    if (
      !identity.user ||
      !idle() ||
      cleaning ||
      downloading ||
      queue.jobs().length ||
      Date.now() < nextCleanup
    )
      return
    const owner = identity.account(),
      days = policy().retention
    if (!allowed(owner) || !days || identity.status.offline) return
    nextCleanup = Date.now() + 60 * 60_000
    const guard = new AbortController()
    cleaning = guard
    try {
      await runRetention({
        account: owner,
        days,
        eligible: () =>
          !guard.signal.aborted &&
          idle() &&
          !downloading &&
          !policyOpen &&
          !!identity.user &&
          !identity.status.offline &&
          sameSpace(owner, identity.account()) &&
          policy().retention === days &&
          queue.jobs().length === 0,
        due: (before) => store.due(owner, before),
        detail,
        check: (item) =>
          identity.authorized(owner, (t) => api.download(t, item, null, guard.signal, () => {})),
        remove: async (id, verify) => {
          await store.remove(owner, id, (path) => shell.trashItem(path), verify)
          changes++
        },
      })
    } finally {
      cleaning = null
    }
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
    stopCleaning: () => cleaning?.abort(),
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
