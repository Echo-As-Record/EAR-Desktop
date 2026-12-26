import { BrowserWindow, dialog, ipcMain, safeStorage, session } from 'electron'
import { join } from 'node:path'
import { fileImport } from '../../collectors/file-import'
import { microphone } from '../../collectors/microphone'
import { WavRecorder } from '../../infrastructure/audio'
import { build, environmentFor, profileFor } from './environment'
import { type DesktopBridge, type Snapshot } from '../../contracts/desktop'
import {
  ApiError,
  EarApi,
  InstanceMismatch,
  discoverInstance,
  preferredProtocol,
} from '../../infrastructure/http'
import { httpsOrigin, type InstanceBinding } from '../../infrastructure/settings'
import { LocalStore, inspectAudio, spaceKey, uuid7 } from '../../infrastructure/storage'
import { failure, publicFailure } from './errors'
import { CaptureError, CaptureHost } from '../../modules/capture'
import { Identity, SessionError } from '../../modules/identity'
import { TransferError } from '../../modules/transfer'
import { transferActions } from './transfers'
import { validCredentials, validForm, validRegistration } from '../ipc/validation'
import { libraryActions, libraryScope } from './library'
import { requireId, LibraryError } from '../../modules/raw-data'
import { AppHost } from '../../modules/apps'
import { AppDraftStore } from '../../infrastructure/app-drafts'
import type { AppSnapshot } from '../../contracts/apps'

export async function registerDesktop(
  root: string,
  pageURL: string,
  current: () => BrowserWindow | null,
) {
  const { store, settings, credentials, diagnostics } = LocalStore.openProfile(root, safeStorage)
  const drafts = new AppDraftStore(root, safeStorage)
  const { defaultTarget } = profileFor(build)
  const initial = settings.selectedInstance(
    settings.ensureInstance(defaultTarget.origin, defaultTarget.instanceId, 'dev0-2'),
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
    const api = new EarApi(fetch, binding, () => settings.upgradeInstance(origin, instanceId))
    const deviceId = store.deviceId
    const identity = new Identity(api, deviceId, instanceId, {
      read: () => credentials.loadSession(origin, instanceId, deviceId)?.login ?? null,
      save: (login) => credentials.saveSession({ origin, instanceId, deviceId, login }),
      clear: () => credentials.forgetSession(),
      requiresOnline: () => settings.requiresOnline,
      requireOnline: (required) => {
        settings.requiresOnline = required
      },
      classify(error) {
        if (error instanceof InstanceMismatch) return 'untrusted'
        if (error instanceof ApiError) {
          if (error.unauthorized) return 'revoked'
          if (
            error.status === 408 ||
            error.status === 429 ||
            (error.status !== undefined && error.status >= 500 && error.status < 600)
          )
            return 'temporary'
          if (error.code === 'network' || error.code === 'timeout') return 'offline'
        }
        return 'other'
      },
    })
    return {
      origin,
      environment: environmentFor(origin, instanceId),
      api,
      identity,
      apps: new AppHost(identity, {
        api,
        ticket: uuid7,
        available: () => drafts.available(),
        draft(scope, input) {
          const key = { ...scope, origin }
          if (input === undefined) return drafts.read(key)
          if (input === null) drafts.remove(key)
          else drafts.write(key, input as AppSnapshot)
          return null
        },
        classify(error) {
          if (!(error instanceof ApiError)) return {}
          return {
            ...(error.status !== undefined && { status: error.status }),
            ...(error.problem && { problem: error.problem }),
            ...(error.permission && { permission: error.permission }),
          }
        },
        async confirm(title, message, button) {
          const win = current()
          if (!win || win.isDestroyed()) return false
          const result = await dialog.showMessageBox(win, {
            type: 'question',
            buttons: ['取消', button],
            cancelId: 0,
            defaultId: 0,
            noLink: true,
            message: title,
            detail: `${identity.user?.username} · ${origin}\n\n${message}`,
          })
          return result.response === 1 && current() === win && !win.isDestroyed()
        },
      }),
      transfer: transferActions(root, origin, store, settings, identity, api),
    }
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
  let preview: InstanceBinding | null = null
  const reset = () => {
    target.apps.reset()
    target.transfer.suspend()
    target.identity.lock()
    restorePending = true
    preview = null
    capture.clear()
  }
  function state(): Snapshot {
    const status = target.identity.status
    return {
      ...status,
      warning: [status.warning, store.recoveryWarning].filter(Boolean).join(' ') || null,
      environment: target.environment,
      pendingRecheck: target.identity.pendingRecheck,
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
    Exclude<keyof DesktopBridge, 'onMicShutdown'>,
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
      preview = { origin, instanceId: info.instance_id, protocol: preferredProtocol(info) }
      return info
    },
    configure: async (window, input, id) => {
      signedOut()
      const pending = preview
      preview = null
      if (!pending || pending.origin !== input || pending.instanceId !== id)
        throw new SessionError('请重新检查服务器并确认身份。')
      const prior = settings.instance(pending.origin)
      if (
        prior &&
        (prior.instanceId !== pending.instanceId ||
          (prior.protocol === 'dev0-2' && pending.protocol !== 'dev0-2'))
      )
        throw new SessionError('已确认的服务器身份或协议发生变化。')
      const next = bind(pending)
      await next.identity.connect()
      if (current() !== window) throw new SessionError('窗口已关闭。')
      settings.ensureInstance(pending.origin, pending.instanceId, next.api.protocol)
      if (next.api.protocol === 'dev0-2')
        settings.upgradeInstance(pending.origin, pending.instanceId)
      settings.selectInstance(pending.origin, pending.instanceId, next.api.protocol)
      credentials.forgetSession()
      target.transfer.suspend()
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
      target.apps.reset()
      capture.clear()
      preview = null
      await target.identity.login(String(username), String(password), remember)
      return state()
    },
    logout: async (_window, localOnly) => {
      if (typeof localOnly !== 'boolean') throw new SessionError('退出参数无效。')
      target.apps.reset()
      target.transfer.suspend()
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
      if (!validForm(form)) throw new CaptureError('请检查录音开始时间和备注。')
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
        throw new CaptureError('请先在「录音与导入」设置中开启麦克风录音。')
      const result = await dialog.showMessageBox(window, {
        type: 'question',
        buttons: ['取消', '开始录音'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
        message: '允许使用麦克风录音？',
        detail: [
          owner === 'local'
            ? '保存到：仅本机'
            : `保存到：账号文件 · ${target.identity.user?.username}`,
          owner !== 'local' && settings.autoUpload(owner, 'microphone')
            ? `自动上传至：${target.origin}`
            : '不会自动上传',
          '隐藏窗口会停止录音。请先征得同意，仅使用合成音源。',
        ].join('\n'),
      })
      if (result.response !== 1 || current() !== window) throw new CaptureError('已取消录音。')
      if (owner !== 'local') account()
      return capture.begin(owner)
    },
    micWrite: async (_window, id, data, capturedAt) => {
      await capture.write(id, data, capturedAt)
    },
    micStop: async (_window, id, incomplete) => {
      await capture.stop(id, incomplete)
      return state()
    },
    rename: (_window, which, id, name) => {
      if (typeof name !== 'string') throw new LibraryError('文件名称无效。')
      store.rename(libraryScope(which, account), requireId(id), name)
      return state()
    },
    remove: async (window, which, id) => {
      if (which === 'account') target.transfer.assertRemovable(id)
      await library.remove(window, which, id)
      return state()
    },
    claim: async (window, input) => {
      const id = requireId(input)
      if (settings.paused || target.identity.status.offline)
        throw new TransferError('请先恢复上传并重新验证当前账号。', 'paused')
      if (await library.claim(window, id)) await target.transfer.manual(id)
      return state()
    },
    upload: async (_window, id) => {
      if (settings.paused) throw new TransferError('请先在「上传管理」中恢复上传。', 'paused')
      await target.transfer.manual(requireId(id))
      return state()
    },
    transfers: () => target.transfer.status(),
    setPolicy: (window, input) => target.transfer.configure(window, input),
    control: (_w, id, command) => target.transfer.control(id, command),
    remoteList: (_w, cursor) => target.transfer.list(cursor),
    remoteDetail: (_w, id) => target.transfer.detail(id),
    download: (window, id) => target.transfer.download(window, id),
    cancelDownload: () => target.transfer.cancelDownload(),
    appsList: () => target.apps.list(),
    appGrants: () => target.apps.grants(),
    appRemove: (_w, id, revision) => target.apps.remove(id, revision),
    appOpen: (_w, id) => target.apps.open(id),
    appChange: (_w, id, delivery, policy, action) =>
      target.apps.change(id, delivery, policy, action),
    appCall: (_w, ticket, request) => target.apps.call(ticket, request),
    appDraft: (_w, ticket, date, input) => target.apps.draft(ticket, date, input),
    appClose: (_w, ticket) => target.apps.close(ticket),
  }
  let busy = false
  let ticking = false
  const idle = () => !busy && !capture.recording && !!current() && !restorePending
  setInterval(() => {
    if (!target.identity.user) target.transfer.cancelDownload()
    if (ticking || !idle()) return
    ticking = true
    void target.transfer
      .tick(idle)
      .catch((error) => diagnostics.record('retention', publicFailure(error).code))
      .finally(() => {
        ticking = false
      })
  }, 1000).unref()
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
      const concurrent = [
        'transfers',
        'control',
        'cancelDownload',
        'setPolicy',
        'appDraft',
        'appClose',
        'appsList',
        'appGrants',
        'appCall',
      ].includes(name)
      if (
        capture.recording &&
        !['state', 'micWrite', 'micStop', 'transfers', 'control', 'cancelDownload'].includes(name)
      )
        return failure('busy', '请先停止录音。')
      if (busy && !concurrent && name !== 'micStop')
        return failure('busy', '操作进行中，请稍后再试。')
      if (!['transfers', 'state', 'appsList', 'appGrants', 'appDraft', 'appClose'].includes(name))
        target.transfer.stopCleaning()
      const ownsLock = !busy && !concurrent
      if (ownsLock) busy = true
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
        if (!target.identity.user) {
          target.transfer.suspend()
          target.apps.reset()
        }
        diagnostics.record(name, result.code)
        return result
      } finally {
        if (ownsLock) busy = false
      }
    })
  }
  return {
    reset,
    awaitMicStop: () => capture.awaitStop(),
    recording: () => capture.recording,
    shutdown: () =>
      capture.shutdown().catch((error) => {
        diagnostics.record('micStop', publicFailure(error).code)
        dialog.showErrorBox('录音保存未完成', '请保留本机资料目录，检查存储空间和录音暂存文件。')
      }),
  }
}
