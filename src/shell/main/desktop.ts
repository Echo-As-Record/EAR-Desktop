import { BrowserWindow, dialog, ipcMain, safeStorage, session } from 'electron'
import { join } from 'node:path'
import { fileImport } from '../../collectors/file-import'
import { microphone } from '../../collectors/microphone'
import { WavRecorder } from '../../infrastructure/audio/recorder'
import { spaceKey, uuid7 } from '../../infrastructure/storage/identity'
import {
  TEST_INSTANCE,
  TEST_ORIGIN,
  type DesktopBridge,
  type Snapshot,
} from '../../contracts/desktop'
import { ApiError, EarApi, InstanceMismatch, discoverInstance } from '../../infrastructure/http'
import { httpsOrigin, type InstanceBinding } from '../../infrastructure/settings'
import { LocalStore, inspectAudio } from '../../infrastructure/storage'
import { failure, publicFailure } from './errors'
import { CaptureError, CaptureHost } from '../../modules/capture'
import { Identity, SessionError } from '../../modules/identity'
import { Transfer, TransferError } from '../../modules/transfer'
import { validCredentials, validForm, validRegistration } from '../ipc/validation'
import { libraryActions, libraryScope } from './library'
import { requireId, LibraryError } from '../../modules/raw-data'

export async function registerDesktop(
  root: string,
  pageURL: string,
  current: () => BrowserWindow | null,
) {
  const { store, settings, credentials, diagnostics } = LocalStore.openProfile(root, safeStorage)
  const initial = settings.selectedInstance(
    settings.ensureInstance(TEST_ORIGIN, TEST_INSTANCE, 'dev0-1'),
  )
  try {
    await store.recover()
  } catch (error) {
    diagnostics.record('startup', publicFailure(error).code)
    store.close()
    throw error
  }
  function bind(binding: InstanceBinding) {
    const { origin, instanceId } = binding
    const api = new EarApi(fetch, binding)
    const deviceId = store.deviceId
    const identity = new Identity(api, deviceId, instanceId, {
      read: () => credentials.loadSession(origin, instanceId, deviceId)?.login ?? null,
      save: (login) => credentials.saveSession({ origin, instanceId, deviceId, login }),
      clear: () => credentials.forgetSession(),
      classify(error) {
        if (error instanceof InstanceMismatch) return 'untrusted'
        if (error instanceof ApiError) {
          if (error.unauthorized) return 'revoked'
          if (error.code === 'network' || error.code === 'timeout') return 'offline'
        }
        return 'other'
      },
    })
    return { origin, api, identity, transfer: new Transfer(identity, store, api) }
  }
  let target = bind(initial)
  const capture = new CaptureHost(
    store,
    {
      'file-import': fileImport(inspectAudio),
      microphone: microphone(
        (id, minutes, submit, owner) =>
          new WavRecorder(join(root, 'capture-staging', spaceKey(owner)), id, minutes, submit),
      ),
    },
    uuid7,
    { read: () => settings.collectors(), save: (input) => settings.setCollectors(input) },
  )
  const mayRecord = (contents: Electron.WebContents | null) =>
    !!contents &&
    capture.recording &&
    contents === current()?.webContents &&
    contents.getURL() === pageURL
  session.defaultSession.setPermissionCheckHandler(
    (contents, permission, _origin, details) =>
      permission === 'media' &&
      details.isMainFrame &&
      details.mediaType === 'audio' &&
      mayRecord(contents),
  )
  session.defaultSession.setPermissionRequestHandler((contents, permission, reply, details) => {
    reply(
      permission === 'media' &&
        details.isMainFrame &&
        'mediaTypes' in details &&
        details.mediaTypes?.length === 1 &&
        details.mediaTypes[0] === 'audio' &&
        mayRecord(contents),
    )
  })
  const account = () => target.identity.account()
  const library = libraryActions(
    store,
    current,
    account,
    () => target.identity.user,
    () => target.origin,
  )
  let restorePending = true
  let preview: { origin: string; instanceId: string } | null = null
  const reset = () => {
    target.identity.lock()
    restorePending = true
    preview = null
    capture.clear()
  }
  function state(): Snapshot {
    const status = target.identity.status
    return {
      ...status,
      origin: target.origin,
      items: status.user ? store.list(target.identity.account()) : [],
      localItems: store.list('local'),
      collectors: capture.state,
    }
  }
  function signedOut() {
    if (target.identity.user) throw new SessionError('请先退出当前账号。')
  }
  const actions: Record<
    keyof DesktopBridge,
    (window: BrowserWindow, ...args: unknown[]) => unknown
  > = {
    state: async () => {
      if (restorePending) {
        restorePending = false
        await target.identity.restore()
      }
      return state()
    },
    connect: () => {
      signedOut()
      return target.identity.connect()
    },
    discover: async (window, input) => {
      signedOut()
      preview = null
      if (typeof input !== 'string') throw new SessionError('服务器地址无效。')
      const origin = httpsOrigin(input)
      const info = await discoverInstance(origin)
      if (current() !== window) throw new SessionError('窗口已关闭。')
      preview = { origin, instanceId: info.instance_id }
      return info
    },
    configure: async (window, input, id) => {
      signedOut()
      const pending = preview
      preview = null
      if (!pending || pending.origin !== input || pending.instanceId !== id)
        throw new SessionError('请重新检查服务器并确认身份。')
      const next = bind({ ...pending, protocol: 'dev0-1' })
      await next.identity.connect()
      if (current() !== window) throw new SessionError('窗口已关闭。')
      credentials.forgetSession()
      settings.selectInstance(pending.origin, pending.instanceId)
      target = next
      capture.clear()
      return state()
    },
    register: async (window, input) => {
      signedOut()
      if (!validRegistration(input))
        throw new SessionError(
          '用户名须为 3–32 位字母、数字、短横线或下划线，以字母或数字开头；密码 8–128 个字符，展示名最多 64 个字符。',
        )
      await target.identity.connect()
      if (current() !== window) throw new SessionError('窗口已关闭。')
      return target.api.register(input)
    },
    refresh: async () => {
      await target.identity.refresh()
      return state()
    },
    login: async (_window, username, password, remember) => {
      if (!validCredentials(username, password) || typeof remember !== 'boolean')
        throw new SessionError(
          '用户名需为 3–32 位英文字母、数字、短横线或下划线，以字母或数字开头。密码需为 8–128 个字符。',
        )
      capture.clear()
      preview = null
      await target.identity.login(String(username), String(password), remember)
      return state()
    },
    logout: async (_window, localOnly) => {
      if (typeof localOnly !== 'boolean') throw new SessionError('退出参数无效。')
      capture.clear()
      await target.identity.logout(localOnly)
      return state()
    },
    audit: async (_window, which) => {
      const owner = libraryScope(which, account)
      const result = await store.audit(owner)
      if (owner !== 'local') account()
      return { snapshot: state(), ...result }
    },
    select: async (window, which) => {
      capture.assertFileEnabled()
      const owner = libraryScope(which, account)
      capture.clear()
      const choice = await dialog.showOpenDialog(window, {
        title: '选择合成测试音频',
        properties: ['openFile'],
        filters: [{ name: 'M4A 音频', extensions: ['m4a'] }],
      })
      if (choice.canceled || !choice.filePaths[0]) return null
      if (owner !== 'local') account()
      return capture.select(owner, choice.filePaths[0])
    },
    save: async (_window, form, which) => {
      if (!validForm(form)) throw new CaptureError('请检查采集时间及说明。')
      await capture.save(libraryScope(which, account), form)
      return state()
    },
    configureCollectors: (_window, input, which) => {
      libraryScope(which, account)
      capture.configure(input)
      return state()
    },
    micBegin: async (window, which) => {
      const owner = libraryScope(which, account)
      if (!capture.state.settings.microphone.enabled)
        throw new CaptureError('请先启用麦克风采集器。')
      const result = await dialog.showMessageBox(window, {
        type: 'question',
        buttons: ['取消', '开始录音'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message: '允许使用麦克风录音？',
        detail: `保存位置：${owner === 'local' ? '本机未归属空间' : target.identity.user?.username}。仅本地保存，不会自动上传。请确认已取得相关人员同意。`,
      })
      if (result.response !== 1 || current() !== window) throw new CaptureError('已取消录音。')
      if (owner !== 'local') account()
      return capture.begin(owner)
    },
    micWrite: async (_window, id, data) => {
      await capture.write(id, data)
    },
    micStop: async (_window, id) => {
      await capture.stop(id)
      return state()
    },
    rename: (_window, which, id, name) => {
      if (typeof name !== 'string') throw new LibraryError('展示名无效。')
      store.rename(libraryScope(which, account), requireId(id), name)
      return state()
    },
    remove: async (window, which, id) => {
      await library.remove(window, which, id)
      return state()
    },
    claim: async (window, input) => {
      const id = requireId(input)
      if (settings.paused || target.identity.status.offline)
        throw new TransferError('请先恢复上传并重新验证当前账号。', 'paused')
      if (await library.claim(window, id)) await target.transfer.send(id)
      return state()
    },
    upload: async (_window, id) => {
      if (settings.paused) throw new TransferError('上传已全局暂停。', 'paused')
      await target.transfer.send(requireId(id))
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
        return failure('denied', '不允许的请求来源。')
      if (capture.recording && !['state', 'micWrite', 'micStop'].includes(name))
        return failure('busy', '请先停止录音。')
      if (busy && name !== 'micStop') return failure('busy', '操作进行中，请稍后再试。')
      const ownsLock = !busy
      busy = true
      try {
        const value = await action(window, ...args)
        if (current() !== window) {
          reset()
          return failure('closed', '窗口已关闭。')
        }
        return { ok: true, value }
      } catch (error) {
        if (current() !== window) reset()
        const result = publicFailure(error)
        diagnostics.record(name, result.code)
        return result
      } finally {
        if (ownsLock) busy = false
      }
    })
  }
  return {
    reset,
    recording: () => capture.recording,
    shutdown: () =>
      capture.shutdown().catch((error) => {
        diagnostics.record('micStop', publicFailure(error).code)
        dialog.showErrorBox('录音保存未完成', '请保留本机资料目录，检查存储空间和录音暂存文件。')
      }),
  }
}
