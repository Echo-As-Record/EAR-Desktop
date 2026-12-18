import { BrowserWindow, dialog, ipcMain } from 'electron'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import type { DesktopBridge, Snapshot } from '../../contracts/desktop'
import { ApiError, EarApi, InstanceMismatch } from '../../infrastructure/http'
import { LocalStore, StorageError, inspectAudio } from '../../infrastructure/storage'
import { CaptureError, FileImport } from '../../modules/capture'
import { Identity, SessionError } from '../../modules/identity'
import { Transfer, TransferError } from '../../modules/transfer'
import { validCredentials, validForm } from '../ipc/validation'

async function digest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

export function registerDesktop(
  root: string,
  pageURL: string,
  current: () => BrowserWindow | null,
) {
  const api = new EarApi()
  const store = new LocalStore(root)
  const identity = new Identity(api, store.deviceId)
  const capture = new FileImport(store, inspectAudio)
  const transfer = new Transfer(identity, store, api, digest)
  const reset = () => {
    identity.lock()
    capture.clear()
  }
  function state(): Snapshot {
    const user = identity.user
    if (!user) capture.clear()
    return { user, info: identity.info, items: user ? store.list(identity.account()) : [] }
  }
  const actions: Record<
    keyof DesktopBridge,
    (window: BrowserWindow, ...args: unknown[]) => unknown
  > = {
    state,
    connect: () => identity.connect(),
    login: async (_window, username, password) => {
      if (!validCredentials(username, password))
        throw new SessionError(
          '用户名需为 3–32 位英文字母、数字、短横线或下划线，以字母或数字开头。密码需为 8–128 个字符。',
        )
      capture.clear()
      await identity.login(String(username), String(password))
      return state()
    },
    logout: async (_window, localOnly) => {
      if (typeof localOnly !== 'boolean') throw new SessionError('退出参数无效。')
      try {
        await identity.logout(localOnly)
      } catch (e) {
        if (!(e instanceof ApiError && e.unauthorized)) throw e
        reset()
      }
      return state()
    },
    select: async (window) => {
      const account = identity.account()
      capture.clear()
      const choice = await dialog.showOpenDialog(window, {
        title: '选择合成测试音频',
        properties: ['openFile'],
        filters: [{ name: 'M4A 音频', extensions: ['m4a'] }],
      })
      if (choice.canceled || !choice.filePaths[0]) return null
      return capture.select(account, choice.filePaths[0])
    },
    save: async (_window, form) => {
      if (!validForm(form)) throw new CaptureError('请检查采集时间及说明。')
      await capture.save(identity.account(), form)
      return state()
    },
    upload: async (_window, id) => {
      if (
        typeof id !== 'string' ||
        !/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
      )
        throw new TransferError('原件编号无效。')
      await transfer.send(id)
      return state()
    },
  }
  let busy = false
  for (const [name, action] of Object.entries(actions)) {
    ipcMain.handle(`ear:${name}`, async (event, ...args: unknown[]) => {
      const window = current()
      const frame = event.senderFrame
      if (
        !window ||
        window.isDestroyed() ||
        window.webContents !== event.sender ||
        !frame ||
        frame !== event.sender.mainFrame ||
        frame.url !== pageURL
      )
        return { ok: false, error: '不允许的请求来源。' }
      if (busy) return { ok: false, error: '操作进行中，请稍后再试。' }
      busy = true
      try {
        const value = await action(window, ...args)
        if (current() !== window) {
          reset()
          return { ok: false, error: '窗口已关闭。' }
        }
        return { ok: true, value }
      } catch (error) {
        if (error instanceof InstanceMismatch || (error instanceof ApiError && error.unauthorized))
          reset()
        const safe =
          error instanceof ApiError ||
          error instanceof SessionError ||
          error instanceof CaptureError ||
          error instanceof TransferError ||
          error instanceof StorageError
        return { ok: false, error: safe ? error.message : '操作未完成，请检查本地文件和存储空间。' }
      } finally {
        busy = false
      }
    })
  }
  return reset
}
