import { existsSync, readFileSync } from 'node:fs'
import { app, BrowserWindow, clipboard, desktopCapturer, dialog, ipcMain, Menu, nativeImage, nativeTheme, powerMonitor, safeStorage, screen, shell, systemPreferences, Tray, type DesktopCapturerSource, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { channels, cloudScopeKey, networkRouteKey, type Identity, type NetworkSettings, type Result } from '../shared/ear.js'
import { earLinkChannels } from '../shared/earlink.js'
import { desktopActivityChannels } from '../shared/desktop-activity.js'
import { confirmedMeetingCaptureEvent, meetingChannels, type MeetingPromptChoice } from '../shared/meeting.js'
import { moduleChannels } from '../shared/modules.js'
import { uploadLabels, type UploadSource } from '../shared/auto-upload.js'
import { recordingChannels } from '../shared/recording.js'
import { updaterChannels } from '../shared/updater.js'
import { AppUpdateService } from './app-updater.js'
import { DesktopActivity } from './desktop-activity.js'
import { Meetings } from './meetings.js'
import { MeetingMonitor } from './meeting-monitor.js'
import { probeMeeting, requestMeetingProbePermission } from './meeting-probe.js'
import { MeetingPrompt } from './meeting-prompt.js'
import { configuration as mcpConfiguration, executablePath as mcpExecutable } from './mcp.js'
import { CloudSync, cloudHelper, hasPersistedPendingCapture } from './cloud-sync.js'
import { BootstrapMarkerStore, bootstrapAccountControls } from './cloud-bootstrap.js'
import { SavedSessionStore } from './saved-session.js'
import { Recordings } from './recordings.js'
import { supportsMicrophone } from './recording-encoder.js'
import { EarSession, connectionOrigin } from './ear-api.js'
import { EarLinkService, earLinkCommand, earLinkRelayAdmin, relaySettingsArgs } from './earlink.js'
import { ModuleView } from './module-view.js'
import { NetworkSettingsStore } from './network-settings.js'
import { TraySettingsStore, trayPlatform } from './tray-settings.js'
import { trayIconPng } from './tray-icon.js'
import { DialogueCapture } from './dialogue-capture.js'
import { builtInApps } from '../shared/preview-apps.js'

// The former Windows remote launcher used a separate user-data directory.
// Use the same instance lock as a normal launch when sharing the EarLink journal.
if (process.platform === 'win32' && process.env.LOCALAPPDATA && process.env.APPDATA) {
  const legacy = join(process.env.LOCALAPPDATA, 'EAR-Desktop-Remote', 'profile')
  if (join(app.getPath('userData')).toLowerCase() === legacy.toLowerCase()) {
    const normal = join(process.env.APPDATA, 'ear-desktop')
    if (existsSync(normal)) app.setPath('userData', normal)
  }
}

// Keep one writer for recording metadata and upload attempts per profile.
if (!app.requestSingleInstanceLock()) app.exit(0)

const renderer = join(import.meta.dirname, '../renderer/index.html')
const rendererUrl = pathToFileURL(renderer).href
const transfers = new Map<number, CloudSync>()
const automaticRecordings = new Map<number, CloudSync>()
const failedQueues = new Set<number>()
function stopTransfers(id: number) {
  automaticRecordings.delete(id)
  failedQueues.delete(id)
  transfers.get(id)?.close()
  transfers.delete(id)
}

const sessions = new Map<number, { business: EarSession; admin: EarSession; view: ModuleView; dialogues: DialogueCapture; authenticatedScope: string | null }>()
const previewViews = new Map<number, ModuleView>()
const initialPreview = builtInApps.find(item => process.argv.includes(`--ear-offline-preview=${item.view}`))
const offlinePreview = Boolean(initialPreview) || process.argv.includes('--ear-offline-preview')
const previewQuery = { mode: 'offline-preview', app: initialPreview?.view ?? '' }
const [osMajor, osMinor] = process.getSystemVersion().split('.').map(Number)
const meetingAvailable = !offlinePreview && process.platform === 'darwin' && (osMajor > 14 || osMajor === 14 && osMinor >= 2)
const meetingSelections = new Map<number, { source: DesktopCapturerSource; systemAudio: boolean; until: number }>()
const automaticMeetingGrants = new Map<number, number>()
const desktopSources = () => desktopCapturer.getSources({ types: ['window', 'screen'], thumbnailSize: { width: 0, height: 0 } })
const screenAuthorized = () => meetingAvailable && systemPreferences.getMediaAccessStatus('screen') === 'granted'

function readCloudConfig(): Record<string, unknown> {
  try {
    const config = JSON.parse(readFileSync(join(import.meta.dirname, 'ear-cloud.json'), 'utf8'))
    return config && typeof config === 'object' ? config : {}
  } catch {
    return {}
  }
}

const cloudConfig = readCloudConfig()
function readCloudOrigin(key: string): string | null {
  const value = cloudConfig[key]
  return typeof value === 'string' ? connectionOrigin(value) : null
}

const cloudOrigin = readCloudOrigin('origin')
const ingestOrigin = readCloudOrigin('ingestOrigin')
let networkStore: NetworkSettingsStore | undefined
let appliedRouteKey: string | undefined
let savedSessions: SavedSessionStore | undefined
let bootstrapMarkers: BootstrapMarkerStore | undefined
const bootstraps = new Map<string, ReturnType<typeof bootstrapAccountControls>>()
const readyAccounts = new WeakMap<EarSession, number>()

function networkSettingsStore(): NetworkSettingsStore {
  return networkStore ??= new NetworkSettingsStore(join(app.getPath('userData'), 'network-settings.json'), cloudOrigin)
}

function savedSessionsStore(): SavedSessionStore {
  return savedSessions ??= new SavedSessionStore(join(app.getPath('userData'), 'saved-sessions.json'), {
    isAvailable: () => safeStorage.isEncryptionAvailable() &&
      (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text'),
    encrypt: token => safeStorage.encryptString(token),
    decrypt: ciphertext => safeStorage.decryptString(ciphertext),
  })
}

function effectiveIngestOrigin(activeOrigin: string | null): string | null {
  return activeOrigin !== null && activeOrigin === cloudOrigin ? ingestOrigin : null
}

function broadcastNetworkSettings(next: NetworkSettings): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (window.isDestroyed()) continue
    const contents = window.webContents
    if (contents.isDestroyed() || !sessions.has(contents.id)) continue
    contents.send(channels.networkChanged, next)
  }
}

function applyNetworkSnapshot(next: NetworkSettings): void {
  const nextRouteKey = networkRouteKey(next)
  if (appliedRouteKey !== undefined && nextRouteKey !== appliedRouteKey) {
    const nextOrigin = next.activeOrigin
    recordings?.setIngestOrigin(effectiveIngestOrigin(nextOrigin))
    for (const [id, entry] of sessions) {
      stopTransfers(id)
      entry.authenticatedScope = null
      entry.view.setOrigin(nextOrigin)
      entry.business.setOrigin(nextOrigin)
      entry.admin.setOrigin(nextOrigin)
    }
  }
  appliedRouteKey = nextRouteKey
  broadcastNetworkSettings(next)
}

let recordings: Recordings | undefined
let earLink: EarLinkService | undefined
let meetings: Meetings | undefined
let meetingMonitor: MeetingMonitor | undefined
let meetingPrompt: MeetingPrompt | undefined
let desktopActivity: DesktopActivity | undefined
let appUpdates: AppUpdateService | undefined
let installingUpdate = false
let quittingApp = false
let tray: Tray | undefined
let trayStore: TraySettingsStore | undefined

function hasActiveWork(): boolean {
  return Boolean(recordings?.isBusy() || meetings?.isBusy() || [...transfers.values()].some(transfer => {
    if (transfer.isBusy()) return true
    const status = transfer.status()
    return status.tasks.some(task => task.state === 'queued' || task.state === 'retry')
  }))
}

function showMainWindow(): void {
  const window = BrowserWindow.getAllWindows().find(item => sessions.has(item.webContents.id) || previewViews.has(item.webContents.id))
  if (!window) { openWindow(); return }
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

function refreshTrayMenu(): void {
  if (!tray || !trayStore) return
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 EAR Desktop', click: showMainWindow },
    { type: 'separator' },
    { label: '关闭窗口时最小化到托盘', type: 'checkbox', checked: trayStore.closeToTray(), click: item => {
      try { saveTraySettings(item.checked) }
      catch { refreshTrayMenu() }
    } },
    { type: 'separator' },
    { label: '退出 EAR Desktop', click: () => { quittingApp = true; app.quit() } },
  ]))
}

function saveTraySettings(enabled: boolean) {
  const status = trayStore?.setCloseToTray(enabled) ?? { supported: false, closeToTray: false }
  refreshTrayMenu()
  for (const window of BrowserWindow.getAllWindows()) {
    const contents = window.webContents
    if (!contents.isDestroyed() && sessions.has(contents.id)) contents.send(channels.traySettingsChanged, status)
  }
  return status
}

function assertNotInstallingUpdate(): void {
  if (installingUpdate) throw new Error('正在安装更新，暂时无法开始录制或上传。')
}

function updatesFor(event: IpcMainInvokeEvent): AppUpdateService {
  sessionFor(event)
  if (!appUpdates) throw new Error('软件更新不可用。')
  return appUpdates
}

function monitorFor(event: IpcMainInvokeEvent): MeetingMonitor {
  sessionFor(event)
  if (!meetingMonitor) throw new Error('会议检测不可用。')
  return meetingMonitor
}

function mayCaptureDisplay(owner: number): boolean {
  return meetingAvailable && ((meetingSelections.get(owner)?.until ?? 0) > Date.now() || (automaticMeetingGrants.get(owner) ?? 0) > Date.now())
}

async function meetingSource(windowId: number | null): Promise<DesktopCapturerSource | null> {
  if (windowId === null || !screenAuthorized()) return null
  return (await desktopSources()).find(source => source.id.startsWith(`window:${windowId}:`)) ?? null
}

async function respondToMeetingPrompt(owner: BrowserWindow, id: string, choice: MeetingPromptChoice): Promise<void> {
  const monitor = meetingMonitor
  if (!monitor) return
  if (choice === 'skip') {
    await monitor.resolve(id, choice)
    return
  }
  if (!screenAuthorized()) throw new Error('请在 macOS 系统设置中允许屏幕录制，再试一次。')

  monitor.retryConfirmation(id)
  const contents = owner.webContents
  const ownerId = contents.id
  try {
    const observation = await monitor.resolve(id, choice)
    if (!observation) throw new Error('会议信号已变化，请回到会议窗口后重试。')
    const source = await meetingSource(observation.windowId)
    if (!source) throw new Error('暂时无法定位会议窗口，请打开会议窗口后重试。')
    const { candidate, settings } = monitor.status()
    if (candidate?.id !== id || contents.isDestroyed() || !sessions.has(ownerId) || contents.mainFrame.url !== rendererUrl) {
      throw new Error('会议已结束或录制窗口已关闭。')
    }
    const selection = { source, systemAudio: true, until: Date.now() + 5000 }
    meetingSelections.set(ownerId, selection)
    try {
      const details = JSON.stringify({ candidateId: id, sourceId: source.id, microphone: settings.microphone })
      // The prompt click and the recorder live in different webContents. Activate only the one granted source.
      const problem = await contents.executeJavaScript(`new Promise(finish => {
        const handled = !window.dispatchEvent(new CustomEvent(${JSON.stringify(confirmedMeetingCaptureEvent)}, {
          cancelable: true, detail: { ...${details}, finish },
        }))
        if (!handled) finish('录制服务正在启动，请稍后重试。')
      })`, true)
      if (problem) throw new Error(problem)
    } finally {
      if (meetingSelections.get(ownerId) === selection) meetingSelections.delete(ownerId)
    }
  } catch (error) {
    monitor.retryConfirmation(id)
    throw error
  }
}

function meetingStore(event: IpcMainInvokeEvent): Meetings {
  sessionFor(event)
  if (!meetingAvailable) throw new Error('当前系统不支持会议录制。')
  return meetings ??= new Meetings(join(app.getPath('userData'), 'local-captures', 'meetings'))
}

function activityFor(event: IpcMainInvokeEvent): DesktopActivity {
  sessionFor(event)
  if (!desktopActivity) throw new Error('桌面操作采集不可用。')
  return desktopActivity
}

function earLinkRelayArgs(root: string): { active: string[]; preferred?: string[] } {
  try {
    const config = JSON.parse(readFileSync(join(root, 'relay-settings.json'), 'utf8'))
    const preferred = relaySettingsArgs(config.url, config.quicPort)
    return { active: config.enabled === false ? [] : preferred, preferred }
  } catch {
    // Older installs use the deployment defaults until a setting is saved.
  }
  try {
    const config = JSON.parse(readFileSync(join(import.meta.dirname, 'earlink-config.json'), 'utf8'))
    const relay = typeof config.relay === 'string' ? connectionOrigin(config.relay) : null
    if (!relay) return { active: [] }
    const port = config.relayQuicPort
    return { active: Number.isInteger(port) && port >= 1 && port <= 65535
      ? ['--relay', relay, '--relay-quic-port', String(port)] : ['--relay', relay] }
  } catch {
    return { active: [] }
  }
}

function recordingStore(event: IpcMainInvokeEvent): Recordings {
  sessionFor(event)
  return recordings ??= new Recordings(
    join(app.getPath('userData'), 'recordings'),
    effectiveIngestOrigin(networkSettingsStore().current().activeOrigin),
  )
}

function windowSession(event: IpcMainInvokeEvent) {
  const session = sessions.get(event.sender.id)
  if (!session || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== rendererUrl) {
    throw new Error('Unexpected EAR request source')
  }
  return session
}

function sessionFor(event: IpcMainInvokeEvent): EarSession { return windowSession(event).business }

function earLinkFor(event: IpcMainInvokeEvent): EarLinkService {
  sessionFor(event)
  if (!earLink) throw new Error('EarLink is unavailable.')
  return earLink
}

function relayApprovalId(event: IpcMainInvokeEvent): string {
  const endpointId = earLinkFor(event).relayApproval()
  if (!endpointId) throw new Error('No pending EarLink relay approval.')
  return endpointId
}

function mcpPath() {
  return mcpExecutable(process.resourcesPath, app.getAppPath(), app.isPackaged)
}
ipcMain.handle('mcp:config', event => mcpConfiguration(mcpPath(), sessionFor(event).origin))
ipcMain.handle('mcp:copy', (event, client: unknown) => {
  const config = mcpConfiguration(mcpPath(), sessionFor(event).origin)
  if (!config || (client !== 'codex' && client !== 'claude')) return false
  clipboard.writeText(config[client])
  return true
})
ipcMain.handle('mcp:check', event => sessionFor(event).checkMcp(mcpPath()))

ipcMain.handle('dialogue:link', event => windowSession(event).dialogues.link())
ipcMain.handle('dialogue:recent', (event, source) => windowSession(event).dialogues.recent(source))
ipcMain.handle('dialogue:send-all', event => windowSession(event).dialogues.sendAll())
ipcMain.handle('dialogue:open-recent', (event, id) => windowSession(event).dialogues.openRecent(id))
ipcMain.handle('dialogue:choose', (event, source) => windowSession(event).dialogues.choose(source))
ipcMain.handle('dialogue:save', (event, ticket, ids) => windowSession(event).dialogues.save(ticket, ids))
ipcMain.handle('dialogue:send', (event, ticket, ids) => windowSession(event).dialogues.send(ticket, ids))
ipcMain.handle('dialogue:discard', (event, ticket) => windowSession(event).dialogues.discard(ticket))
ipcMain.handle(channels.configured, event => sessionFor(event).origin !== null)
ipcMain.handle(channels.traySettings, event => {
  windowSession(event)
  return trayStore?.status() ?? { supported: false, closeToTray: false }
})
ipcMain.handle(channels.saveTraySettings, (event, enabled: unknown) => {
  windowSession(event)
  if (typeof enabled !== 'boolean') throw new Error('托盘设置无效。')
  return saveTraySettings(enabled)
})
ipcMain.handle(channels.networkSettings, event => {
  windowSession(event)
  return networkSettingsStore().current()
})
ipcMain.handle(channels.saveNetworkSettings, (event, input: unknown) => {
  windowSession(event)
  const store = networkSettingsStore()
  const previous = store.current()
  const result = store.save(input)
  if (!result.ok) return result

  const next = result.value
  if (next.mode === previous.mode && next.sshUrl === previous.sshUrl &&
      next.domainUrl === previous.domainUrl && next.corrupted === previous.corrupted) return result

  applyNetworkSnapshot(next)
  return result
})
async function connectWindowAccount(
  event: IpcMainInvokeEvent,
  rawToken: unknown,
  expectedOrigin: unknown,
  expectedRouteKey?: unknown,
): Promise<{ result: Result<Identity>; scope: string | null }> {
  const entry = windowSession(event)
  const { business, admin, view } = entry
  entry.dialogues.discard()
  const snapshot = networkSettingsStore().current()
  const routeKey = networkRouteKey(snapshot)
  const scope = cloudScopeKey(snapshot)
  if (typeof expectedOrigin !== 'string' || !business.origin || business.origin !== expectedOrigin || !scope ||
      typeof expectedRouteKey !== 'string' || expectedRouteKey !== routeKey) {
    return { result: { ok: false, error: business.origin && scope ? 'conflict' : 'unconfigured' }, scope: null }
  }
  entry.authenticatedScope = null
  view.clear()
  admin.disconnect()
  const id = event.sender.id
  stopTransfers(id)
  const connection = business.connect(rawToken, 'account')
  const expectedGen = business.generation
  const result = await connection
  if (result.ok) {
    if (business.generation !== expectedGen || business.account !== result.value.subject ||
        event.sender.isDestroyed() || networkRouteKey(networkSettingsStore().current()) !== routeKey) {
      business.disconnect()
      return { result: { ok: false, error: 'disconnected' }, scope: null }
    }
    entry.authenticatedScope = scope
    const command = earLinkCommand(process.resourcesPath, app.getAppPath(), app.isPackaged)
    if (command && scope) {
      try {
        transfers.set(id, new CloudSync(join(app.getPath('userData'), 'cloud-sync'), business,
          recordingStore(event), cloudHelper(command), scope, join(app.getPath('userData'), 'earlink'), (settings, notice) => {
            if (!event.sender.isDestroyed()) event.sender.send('uploads:changed', settings, notice)
          }, cloudConfig.dialogueTransport === 'earlink'))
      } catch { failedQueues.add(id) }
    }
  }
  return { result, scope }
}

ipcMain.handle(channels.connect, async (event, token: unknown, expectedOrigin: unknown, remember: unknown, expectedRouteKey: unknown) => {
  const business = sessionFor(event)
  const connection = connectWindowAccount(event, token, expectedOrigin, expectedRouteKey)
  const generation = business.generation
  const { result, scope } = await connection
  if (result.ok && typeof token === 'string' && business.generation === generation && scope) {
    if (remember === true) savedSessionsStore().save(scope, token.trim())
    else if (remember === false) {
      try { savedSessionsStore().forget(scope, false) } catch { /* keep the active manual session */ }
    }
  }
  return result
})
ipcMain.handle(channels.savedSession, event => {
  windowSession(event)
  return savedSessionsStore().status(cloudScopeKey(networkSettingsStore().current()))
})
ipcMain.handle(channels.resumeSession, async (event, expectedOrigin: unknown, expectedRouteKey: unknown) => {
  const business = sessionFor(event)
  const snapshot = networkSettingsStore().current()
  const routeKey = networkRouteKey(snapshot)
  const scope = cloudScopeKey(snapshot)
  if (typeof expectedOrigin !== 'string' || !business.origin || business.origin !== expectedOrigin || !scope ||
      typeof expectedRouteKey !== 'string' || expectedRouteKey !== routeKey) {
    return { ok: false, error: business.origin && scope ? 'conflict' : 'unconfigured' }
  }
  const store = savedSessionsStore()
  const savedToken = store.load(scope)
  if (!savedToken) return { ok: false, error: 'unauthorized' }
  const { result } = await connectWindowAccount(event, savedToken, expectedOrigin, routeKey)
  if (!result.ok && ['unauthorized', 'forbidden', 'invalid_token'].includes(result.error) && store.load(scope) === savedToken) {
    try { store.forget(scope) } catch { /* report the original login failure */ }
  }
  return result
})

ipcMain.handle(channels.bootstrapControls, event => {
  const entry = windowSession(event)
  const api = entry.business
  const generation = api.generation
  const scope = entry.authenticatedScope
  const account = api.account
  if (!account || !scope || readyAccounts.get(api) !== generation) return { bootstrapped: false, enabled: [] }
  const key = JSON.stringify([event.sender.id, generation, scope, account])
  const active = bootstraps.get(key)
  if (active) return active

  bootstrapMarkers ??= new BootstrapMarkerStore(join(app.getPath('userData'), 'cloud-bootstrap.json'))
  const request = bootstrapAccountControls({
    account,
    controls: s => api.generation === generation && readyAccounts.get(api) === generation
      ? api.controls(s) : Promise.resolve({ ok: false, error: 'disconnected' }),
    control: (s, id) => api.generation === generation && readyAccounts.get(api) === generation
      ? api.control(s, id) : Promise.resolve({ ok: false, error: 'disconnected' }),
    // Never continue writing with a different session or unready runtime after an awaited request.
    saveControl: (s, id, change) => api.generation === generation && readyAccounts.get(api) === generation
      ? api.saveControl(s, id, change) : Promise.resolve({ ok: false, error: 'disconnected' }),
  }, bootstrapMarkers, scope).finally(() => bootstraps.delete(key))
  bootstraps.set(key, request)
  return request
})
ipcMain.handle('cloud:originals', (event, filter, before) => sessionFor(event).originals(filter, before))
ipcMain.handle('cloud:original', (event, id) => sessionFor(event).original(id))
ipcMain.handle('cloud:progress', (event, id) => sessionFor(event).progress(id))
ipcMain.handle('cloud:lines', (event, id, part, cursor) => sessionFor(event).lines(id, part, cursor))
ipcMain.handle('cloud:audio', (event, id) => sessionFor(event).audio(id))
ipcMain.handle('cloud:controls', (event, scope) => sessionFor(event).controls(scope))
ipcMain.handle('cloud:control', (event, scope, id) => sessionFor(event).control(scope, id))
ipcMain.handle('cloud:save', (event, scope, id, change) => sessionFor(event).saveControl(scope, id, change))
ipcMain.handle('cloud:export', (event, id) => sessionFor(event).exportOriginal(id, async item => {
  const extension = item.mediaType === 'audio/mp4' ? '.m4a' : item.mediaType === 'audio/wav' ? '.wav'
    : item.kind === 'recording_context' ? '.jsonl.gz' : '.bin'
  const choice = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender)!, {
    title: '另存云端原件（请选择新文件）', defaultPath: item.id + extension,
  })
  return choice.canceled ? undefined : choice.filePath
}))
ipcMain.handle('cloud:delete', (event, id) => sessionFor(event).deleteOriginal(id, async item => {
  const choice = await dialog.showMessageBox(BrowserWindow.fromWebContents(event.sender)!, {
    type: 'warning', buttons: ['取消', '删除云端原件'], cancelId: 0, defaultId: 0,
    message: '永久删除这份云端原件？',
    detail: [item.captured, item.source, item.id, '已发布的记录和本机文件将保留。重复上传同一份材料无法恢复原件。'].join('\n'),
  })
  return choice.response === 1
}))
ipcMain.handle(channels.runtime, async (event, initialize: unknown) => {
  const api = sessionFor(event)
  const generation = api.generation
  const result = await api.runtime(initialize === true)
  if (api.generation === generation) {
    if (result.ok && result.value === 'ready') readyAccounts.set(api, generation)
    else readyAccounts.delete(api)
  }
  return result
})
ipcMain.handle(channels.accountModel, event => {
  const api = sessionFor(event)
  return readyAccounts.get(api) === api.generation ? api.accountModel() : { ok: false, error: 'disconnected' }
})
ipcMain.handle(channels.saveAccountModel, (event, change: unknown) => {
  const api = sessionFor(event)
  return readyAccounts.get(api) === api.generation ? api.saveAccountModel(change) : { ok: false, error: 'disconnected' }
})
ipcMain.handle(channels.disconnect, event => {
  const entry = windowSession(event)
  const scopeToForget = entry.authenticatedScope
  entry.authenticatedScope = null
  entry.dialogues.discard()
  stopTransfers(event.sender.id)
  entry.view.clear()
  entry.business.disconnect()
  entry.admin.disconnect()
  try { savedSessionsStore().forget(scopeToForget) } catch { /* in-memory session is already cleared */ }
})
ipcMain.handle(channels.application, (event, app, cursor, range) => sessionFor(event).application(app, cursor, range))
ipcMain.handle(channels.records, (event, kind: unknown, cursor: unknown, day: unknown) =>
  sessionFor(event).records(kind, cursor, day))
ipcMain.handle(channels.weekCoverage, (event, days: unknown) => sessionFor(event).weekCoverage(days))
ipcMain.handle(channels.uploadProgress, (event, id: unknown) => sessionFor(event).uploadProgress(id))
ipcMain.handle(channels.readAutomaticNote, (event, receipt: unknown, expectedArtifactId: unknown) =>
  sessionFor(event).readAutomaticNote(receipt, expectedArtifactId))
ipcMain.handle(channels.noteCitation, (event, artifact: unknown, version: unknown, index: unknown, receipt: unknown) =>
  sessionFor(event).noteCitation(artifact, version, index, receipt))
ipcMain.handle(channels.requestRecordingNote, (event, id: unknown) => sessionFor(event).requestRecordingNote(id))
ipcMain.handle(channels.extractDayActivity, (event, day: unknown) => {
  const api = sessionFor(event)
  return readyAccounts.get(api) === api.generation ? api.extractDayActivity(day) : { ok: false, error: 'disconnected' }
})
ipcMain.handle(channels.activityExtractionStatus, (event, feedbackId: unknown, day: unknown) => {
  const api = sessionFor(event)
  return readyAccounts.get(api) === api.generation ? api.activityExtractionStatus(feedbackId, day) : { ok: false, error: 'disconnected' }
})
ipcMain.handle(channels.transcript, (event, id: unknown) => sessionFor(event).transcript(id))

ipcMain.handle(updaterChannels.status, event => updatesFor(event).status())
ipcMain.handle(updaterChannels.setChannel, (event, channel: unknown) => updatesFor(event).setChannel(channel))
ipcMain.handle(updaterChannels.check, event => updatesFor(event).check())
ipcMain.handle(updaterChannels.download, (event, expectedVersion: unknown, expectedChannel: unknown) =>
  updatesFor(event).download(expectedVersion, expectedChannel))
ipcMain.handle(updaterChannels.install, (event, expectedVersion: unknown, expectedChannel: unknown) =>
  updatesFor(event).install(expectedVersion, expectedChannel))

ipcMain.handle(moduleChannels.views, event => sessionFor(event).views())
ipcMain.handle(moduleChannels.adminConnect, async (event, token: unknown, expectedOrigin: unknown) => {
  const { admin } = windowSession(event)
  const snapshot = networkSettingsStore().current()
  const routeKey = networkRouteKey(snapshot)
  const scope = cloudScopeKey(snapshot)
  if (typeof expectedOrigin !== 'string' || !admin.origin || admin.origin !== expectedOrigin || !scope) {
    return { ok: false, error: admin.origin && scope ? 'conflict' : 'unconfigured' }
  }
  const expectedGen = admin.generation
  const result = await admin.connect(token, 'admin')
  if (result.ok && (admin.generation !== expectedGen || networkRouteKey(networkSettingsStore().current()) !== routeKey)) {
    admin.disconnect()
    return { ok: false, error: 'disconnected' }
  }
  return result
})
ipcMain.handle(moduleChannels.adminDisconnect, event => {
  const { admin } = windowSession(event)
  admin.disconnect()
})
function managementFor(event: IpcMainInvokeEvent) {
  const { business, admin } = windowSession(event)
  return business.isAdmin ? business : admin
}
ipcMain.handle(moduleChannels.settings, event => managementFor(event).settings())
ipcMain.handle(moduleChannels.detail, (event, id: unknown) => managementFor(event).moduleSetting(id))
ipcMain.handle(moduleChannels.save, (event, id: unknown, revision: unknown, values: unknown) =>
  managementFor(event).saveSetting(id, revision, values))
ipcMain.handle(moduleChannels.showView, (event, id: unknown, bounds: unknown) => {
  if (typeof id !== 'string') return false
  if (offlinePreview || id.startsWith('sample:')) return false
  const { business, view } = windowSession(event)
  const path = business.moduleView(id)
  return path ? view.show(path, bounds, business.viewAuthorization()) : false
})
ipcMain.handle(moduleChannels.resizeView, (event, bounds: unknown) => windowSession(event).view.resize(bounds))
ipcMain.handle(moduleChannels.closeView, event => windowSession(event).view.close())

function transferFor(event: IpcMainInvokeEvent) {
  sessionFor(event)
  const transfer = transfers.get(event.sender.id)
  if (!transfer) throw new Error('请先登录并确认 EarLink 已安装。')
  return transfer
}
ipcMain.handle('uploads:settings', event => {
  const session = sessionFor(event)
  return session.isAdmin ? null : transfers.get(event.sender.id)?.auto.settings() ?? null
})
ipcMain.handle('uploads:change', async (event, input: unknown, enabled: unknown) => {
  if (typeof input !== 'string' || !Object.hasOwn(uploadLabels, input) || typeof enabled !== 'boolean') throw new Error('无效的上传设置。')
  const source = input as UploadSource
  const { business } = windowSession(event)
  const link = transferFor(event)
  const id = event.sender.id
  const owner = BrowserWindow.fromWebContents(event.sender)
  if (!owner || !business.account || business.isAdmin || (source !== 'microphone' && cloudConfig.dialogueTransport !== 'earlink')) return null
  if (enabled && !link.auto.enabled(source)) {
    if (!link.status().paired) return null
    const decision = await dialog.showMessageBox(owner, {
      type: 'question', message: '允许自动上传' + uploadLabels[source] + '？',
      detail: '账号 ' + business.account + ' · ' + business.origin + '\n' +
        (source === 'microphone' ? '从下一次手动开始录音起，停止并保存后自动发送。不包含已保存或导入的文件。'
          : '将定期发送开启后新增的提问和回复（上传前自动遮盖常见凭据）、时间及来源编号，可能包含私人信息。历史消息不补传。开启对话分析后，EAR 会在对话结束后生成笔记。') +
        '\n此选择保存在这台电脑上，登录同一账号时生效，可随时关闭。',
      buttons: ['取消', '开启自动上传'], defaultId: 0, cancelId: 0,
    })
    if (transfers.get(id) !== link || owner.isDestroyed()) return null
    if (decision.response !== 1 || !link.status().paired) return link.auto.settings()
  }
  link.auto.change(source, enabled)
  if (source === 'microphone' && !enabled) automaticRecordings.delete(id)
  return link.auto.settings()
})
ipcMain.handle(recordingChannels.cloudStatus, event => {
  sessionFor(event)
  if (failedQueues.has(event.sender.id)) return { unreadable: true, paired: false, pairing: false, revoked: false, tasks: [] }
  return transfers.get(event.sender.id)?.status() ?? null
})
ipcMain.handle(recordingChannels.cloudCopyId, event => {
  sessionFor(event)
  const id = transfers.get(event.sender.id)?.currentEndpointId()
  if (!id || !/^[0-9a-f]{64}$/.test(id)) return false
  clipboard.writeText(id)
  return true
})
ipcMain.handle(recordingChannels.cloudPair, event => {
  const transfer = transferFor(event)
  assertNotInstallingUpdate()
  return transfer.pair()
})
ipcMain.handle(recordingChannels.cloudSend, (event, id: unknown) => {
  if (typeof id !== 'string') throw new Error('录音编号无效。')
  assertNotInstallingUpdate()
  return transferFor(event).enqueue(id)
})
async function checkDeletableTransfer(event: IpcMainInvokeEvent, id: string): Promise<void> {
  const cloudRoot = join(app.getPath('userData'), 'cloud-sync')
  for (;;) {
    windowSession(event)
    assertNotInstallingUpdate()
    if (failedQueues.has(event.sender.id)) throw new Error('无法核对云端传输队列，暂时不能删除或替换录音。')
    const transfer = transfers.get(event.sender.id)
    if (transfer) {
      await transfer.waitReady()
      if (transfer !== transfers.get(event.sender.id)) continue
      if (transfer.isTaskActive(id)) throw new Error('这段录音正在等待或执行云端传输，暂时不能删除。')
    }
    if (hasPersistedPendingCapture(cloudRoot, id, transfer?.profileDirectory())) {
      throw new Error('这段录音在未登录或其它账号的离线队列中仍有待传任务，暂时不能删除。')
    }
    return
  }
}
ipcMain.handle(recordingChannels.deleteLocal, async (event, id: unknown) => {
  if (typeof id !== 'string') throw new Error('录音编号无效。')
  await checkDeletableTransfer(event, id)
  const window = BrowserWindow.fromWebContents(event.sender)
  if (!window) return false
  const { response } = await dialog.showMessageBox(window, {
    type: 'warning', buttons: ['取消', '删除本机录音'], defaultId: 0, cancelId: 0,
    message: '删除这条本机录音？', detail: '本机音频文件将被永久删除；已上传到云端的原件与转写记录不会受影响。',
  })
  if (response !== 1) return false
  await checkDeletableTransfer(event, id)
  assertNotInstallingUpdate()
  const transfer = transfers.get(event.sender.id)
  if (transfer?.isTaskActive(id)) throw new Error('这段录音正在等待或执行云端传输，暂时不能删除。')
  const deleted = await recordingStore(event).deleteRecording(id)
  if (deleted && transfers.get(event.sender.id) === transfer) transfer?.forgetTask(id)
  return deleted
})
ipcMain.handle(recordingChannels.cloudResend, async (event, id: unknown) => {
  if (typeof id !== 'string') throw new Error('录音编号无效。')
  await checkDeletableTransfer(event, id)
  const transfer = transferFor(event)
  await transfer.waitReady()
  assertNotInstallingUpdate()
  const status = transfer.status()
  if (transferFor(event) !== transfer || !status.paired || status.pairing) throw new Error('请先配对这台电脑。')
  if (transfer.isTaskActive(id)) throw new Error('这段录音已在传输队列中。')
  const staged = await recordingStore(event).stageReplacementCapture(id)
  try {
    assertNotInstallingUpdate()
    if (transferFor(event) !== transfer) throw new Error('登录状态已变化，请重新后再试。')
    await transfer.enqueue(staged.nextId)
  } catch (error) {
    await staged.rollback()
    throw error
  }
  await staged.commit()
  if (transfers.get(event.sender.id) === transfer) transfer.forgetTask(id)
})
ipcMain.handle(recordingChannels.list, event => recordingStore(event).list())
let selectingRecording = false
ipcMain.handle(recordingChannels.importM4a, async event => {
  const store = recordingStore(event)
  assertNotInstallingUpdate()
  const window = BrowserWindow.fromWebContents(event.sender)
  if (!window || selectingRecording) return false
  selectingRecording = true
  try {
    const selected = await dialog.showOpenDialog(window, {
      title: '选择要导入的 M4A 录音', properties: ['openFile'],
      filters: [{ name: 'M4A', extensions: ['m4a'] }],
    })
    if (selected.canceled || selected.filePaths.length !== 1 || window.isDestroyed()) return false
    assertNotInstallingUpdate()
    await store.importM4a(selected.filePaths[0])
    return true
  } catch (error) {
    if (error instanceof Error && /^[\u3400-\u9fff]/.test(error.message)) throw error
    throw new Error('无法导入这段录音。')
  } finally { selectingRecording = false }
})
ipcMain.handle(recordingChannels.start, event => {
  assertNotInstallingUpdate()
  const id = event.sender.id
  recordingStore(event).start(id)
  automaticRecordings.delete(id)
  const link = transfers.get(id)
  if (link?.auto.enabled('microphone') && !sessionFor(event).isAdmin) automaticRecordings.set(id, link)
})
ipcMain.handle(recordingChannels.append, (event, data: unknown) => recordingStore(event).append(event.sender.id, data))
ipcMain.handle(recordingChannels.finish, async (event, complete: unknown) => {
  const id = event.sender.id
  const link = automaticRecordings.get(id)
  automaticRecordings.delete(id)
  const recording = await recordingStore(event).finish(id)
  if (complete !== true || !recording || !link || transfers.get(id) !== link || !link.auto.enabled('microphone')) return
  try { await link.enqueue(recording) }
  catch { link.auto.report('microphone', '已保存到本机，未能加入上传队列。请检查配对后手动重试。', true) }
})
ipcMain.handle(recordingChannels.upload, async (event, id: unknown, token: unknown) => {
  const store = recordingStore(event)
  assertNotInstallingUpdate()
  if (failedQueues.has(event.sender.id)) throw new Error('无法核对云端队列，已暂停上传。')
  const activeTransfer = transfers.get(event.sender.id)
  if (activeTransfer) await activeTransfer.waitReady()
  assertNotInstallingUpdate()
  if (typeof id === 'string' && transfers.get(event.sender.id)?.has(id)) {
    throw new Error('这段录音已加入云端传输队列。')
  }
  return store.upload(id, token)
})

ipcMain.handle(meetingChannels.list, event => {
  sessionFor(event)
  return { available: meetingAvailable, items: meetingAvailable ? meetingStore(event).list() : [] }
})
ipcMain.handle(meetingChannels.sources, async event => {
  sessionFor(event)
  if (!meetingAvailable) return []
  return (await desktopSources()).map(({ id, name }) => ({ id, name }))
})
ipcMain.handle(meetingChannels.select, async (event, id: unknown, systemAudio: unknown) => {
  sessionFor(event)
  if (!meetingAvailable || typeof id !== 'string' || typeof systemAudio !== 'boolean') throw new Error('画面选择无效。')
  const owner = event.sender.id
  meetingSelections.delete(owner)
  const source = (await desktopSources()).find(candidate => candidate.id === id)
  if (!source) throw new Error('所选窗口或屏幕已关闭，请重新选择。')
  if (event.sender.isDestroyed() || !sessions.has(owner)) throw new Error('采集窗口已关闭。')
  meetingSelections.set(owner, { source, systemAudio, until: Date.now() + 5000 })
})
ipcMain.handle(meetingChannels.start, (event, systemAudio: unknown, microphone: unknown) => {
  const store = meetingStore(event)
  assertNotInstallingUpdate()
  automaticMeetingGrants.delete(event.sender.id)
  return store.start(event.sender.id, systemAudio, microphone)
})
ipcMain.handle(meetingChannels.append, (event, id: unknown, chunk: unknown) => meetingStore(event).append(event.sender.id, id, chunk))
ipcMain.handle(meetingChannels.finish, (event, id: unknown, complete: unknown) => meetingStore(event).finish(event.sender.id, id, complete))
ipcMain.handle(meetingChannels.open, async (event, id: unknown) => {
  const file = meetingStore(event).playbackPath(id)
  const player = new BrowserWindow({ title: '会议录制', width: 900, height: 560, backgroundColor: '#1c1c1e',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'meeting-playback' },
  })
  player.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  player.webContents.on('will-navigate', navigation => navigation.preventDefault())
  player.on('page-title-updated', title => title.preventDefault())
  try { await player.loadFile(join(import.meta.dirname, '../renderer/meeting-player.html'), { query: { video: pathToFileURL(file).href } }) }
  catch {
    if (!player.isDestroyed()) player.destroy()
    throw new Error('无法播放这段会议录制。')
  }
})

ipcMain.handle(meetingChannels.automationStatus, event => ({ ...monitorFor(event).status(), screenAuthorized: screenAuthorized() }))
ipcMain.handle(meetingChannels.automationSave, (event, settings: unknown) => {
  const monitor = monitorFor(event)
  automaticMeetingGrants.delete(event.sender.id)
  return { ...monitor.save(settings), screenAuthorized: screenAuthorized() }
})
ipcMain.handle(meetingChannels.automationPermission, async event => ({ ...await monitorFor(event).permission(), screenAuthorized: screenAuthorized() }))
ipcMain.handle(meetingChannels.automationScreenSettings, event => {
  monitorFor(event)
  return shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
})
ipcMain.handle(meetingChannels.promptPresent, (event, id: unknown) => {
  const { candidate, settings, state } = monitorFor(event).status()
  const owner = BrowserWindow.fromWebContents(event.sender)
  if (!owner) return
  if (typeof id === 'string' && candidate?.id === id && candidate.confirmed && settings.enabled && state === 'ready') {
    meetingPrompt?.show(owner, candidate)
  } else {
    meetingPrompt?.close(owner, true)
  }
})
ipcMain.handle(meetingChannels.automationResolve, async (event, id: unknown, choice: unknown) => {
  const monitor = monitorFor(event)
  if (choice !== 'auto' || !screenAuthorized()) return null
  const observation = await monitor.resolve(id, choice)
  if (!observation || event.sender.isDestroyed()) return null
  const { microphone } = monitor.status().settings
  const source = await meetingSource(observation.windowId)
  const current = monitor.status()
  const candidate = current.candidate
  if (event.sender.isDestroyed() || !candidate || candidate.id !== id || !current.settings.enabled
    || current.settings.mode !== 'auto' || !candidate.confirmed) return null
  if (source) automaticMeetingGrants.set(event.sender.id, Date.now() + 5000)
  return { id: source?.id ?? null, microphone }
})

ipcMain.handle(desktopActivityChannels.status, event => activityFor(event).status())
ipcMain.handle(desktopActivityChannels.start, event => activityFor(event).start())
ipcMain.handle(desktopActivityChannels.stop, event => activityFor(event).stop())
ipcMain.handle(desktopActivityChannels.recent, (event, limit: unknown) =>
  activityFor(event).recent(typeof limit === 'number' ? limit : undefined))

ipcMain.handle(earLinkChannels.status, event => earLinkFor(event).status())
ipcMain.handle(earLinkChannels.retry, event => {
  const link = earLinkFor(event)
  link.start()
  return link.status()
})
ipcMain.handle(earLinkChannels.checkRelay, event => earLinkFor(event).checkRelay())
ipcMain.handle(earLinkChannels.saveRelay, (event, url: unknown, port: unknown, enabled: unknown) =>
  earLinkFor(event).saveRelay(url, port, enabled))
ipcMain.handle(earLinkChannels.copyDeviceId, (event, endpointId: unknown) =>
  clipboard.writeText(earLinkFor(event).knownDeviceId(endpointId)))
ipcMain.handle(earLinkChannels.invite, event => earLinkFor(event).invite())
ipcMain.handle(earLinkChannels.copyInvite, event => clipboard.writeText(earLinkFor(event).inviteCode()))
ipcMain.handle(earLinkChannels.respond, (event, requestId: unknown, approved: unknown) => earLinkFor(event).respond(requestId, approved))
ipcMain.handle(earLinkChannels.remove, (event, endpointId: unknown) => earLinkFor(event).remove(endpointId))
ipcMain.handle(earLinkChannels.recordings, event => earLinkFor(event).recordings())
ipcMain.handle(earLinkChannels.setReceivingEnabled, (event, enabled: unknown) => earLinkFor(event).setReceivingEnabled(enabled))
ipcMain.handle(earLinkChannels.openRecording, async (event, endpointId: unknown, id: unknown) => {
  const file = await earLinkFor(event).recordingPath(endpointId, id)
  if (await shell.openPath(file)) throw new Error('Could not open the EarLink recording.')
})
ipcMain.handle(earLinkChannels.revealRecording, async (event, endpointId: unknown, id: unknown) => {
  const file = await earLinkFor(event).recordingPath(endpointId, id)
  shell.showItemInFolder(file)
})
ipcMain.handle(earLinkChannels.exportRecording, async (event, endpointId: unknown, id: unknown) => {
  const link = earLinkFor(event)
  const window = BrowserWindow.fromWebContents(event.sender)
  if (!window) return false
  const selection = await dialog.showOpenDialog(window, { title: '保存录音原件', properties: ['openDirectory', 'createDirectory'] })
  if (selection.canceled || !selection.filePaths[0]) return false
  await link.exportRecording(endpointId, id, selection.filePaths[0])
  return true
})
ipcMain.handle(earLinkChannels.relayApproval, event => earLinkFor(event).relayApproval())
ipcMain.handle(earLinkChannels.copyRelayApprovalId, event => clipboard.writeText(relayApprovalId(event)))
ipcMain.handle(earLinkChannels.openRelayAdmin, event => {
  if (!earLinkFor(event).usesManagedRelay()) throw new Error('No managed EarLink relay is configured.')
  return shell.openExternal(earLinkRelayAdmin)
})
ipcMain.handle(earLinkChannels.dismissRelayApproval, event => earLinkFor(event).dismissRelayApproval())
ipcMain.handle(earLinkChannels.pairGateway, (event, invite: unknown) => earLinkFor(event).pairGateway(invite))
ipcMain.handle(earLinkChannels.unpairGateway, event => earLinkFor(event).unpairGateway())

function openWindow(): void {
  const workArea = screen.getPrimaryDisplay().workAreaSize
  const window = new BrowserWindow({
    title: initialPreview ? 'EAR Desktop · ' + initialPreview.name : 'EAR Desktop',
    width: Math.min(1280, workArea.width),
    height: Math.min(820, workArea.height),
    minWidth: Math.min(400, workArea.width),
    minHeight: Math.min(420, workArea.height),
    backgroundColor: '#f2f2f7',
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: offlinePreview || !tray,
    },
  })

  if (offlinePreview) window.on('page-title-updated', event => event.preventDefault())
  const contents = window.webContents
  contents.session.setDisplayMediaRequestHandler((request, respond) => {
    if (contents.isDestroyed() || request.frame !== contents.mainFrame || request.frame?.url !== rendererUrl
      || !request.userGesture || !request.videoRequested || !meetingAvailable) return respond(null)
    const selection = meetingSelections.get(contents.id)
    meetingSelections.delete(contents.id)
    if (!selection || selection.until < Date.now() || request.audioRequested !== selection.systemAudio) return respond(null)
    respond({ video: selection.source, audio: selection.systemAudio ? 'loopback' : undefined })
  })
  contents.session.setPermissionCheckHandler((sender, permission, _origin, details) => {
    if (offlinePreview || sender !== contents || !details.isMainFrame || details.requestingUrl !== rendererUrl) return false
    if (permission === 'display-capture') return mayCaptureDisplay(contents.id)
    return supportsMicrophone(process.platform) && permission === 'media' && details.mediaType === 'audio'
  })
  contents.session.setPermissionRequestHandler((sender, permission, resolve, details) => {
    if (offlinePreview || sender !== contents || !details.isMainFrame || details.requestingUrl !== rendererUrl) return resolve(false)
    if (permission === 'display-capture') return resolve(mayCaptureDisplay(contents.id))
    resolve(supportsMicrophone(process.platform) && permission === 'media' && 'mediaTypes' in details
      && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio')
  })
  if (offlinePreview) {
    const contentsId = contents.id
    const view = new ModuleView(window, null)
    previewViews.set(contentsId, view)
    window.on('close', () => view.clear())
    contents.once('destroyed', () => previewViews.delete(contentsId))
  } else {
    const contentsId = contents.id
    const currentSettings = networkSettingsStore().current()
    const origin = currentSettings.activeOrigin
    appliedRouteKey ??= networkRouteKey(currentSettings)
    const view = new ModuleView(window, origin)
    const admin = new EarSession(origin, fetch, () => {
      if (!contents.isDestroyed()) contents.send(moduleChannels.adminExpired)
    })
    const business = new EarSession(origin, fetch, () => {
      const entry = sessions.get(contentsId)
      const expiredScope = entry?.authenticatedScope ?? null
      if (entry) entry.authenticatedScope = null
      stopTransfers(contentsId)
      view.clear()
      admin.disconnect()
      try { savedSessionsStore().forget(expiredScope) }
      catch { /* still expire the active window session */ }
      if (!contents.isDestroyed()) contents.send(channels.sessionExpired)
    })
    const dialogues = new DialogueCapture(window, business,
      cloudConfig.dialogueTransport === 'earlink' ? () => transfers.get(contentsId) : undefined)
    sessions.set(contentsId, { business, admin, view, dialogues, authenticatedScope: null })
    function clearWindowAccount() {
      const entry = sessions.get(contentsId)
      if (entry) entry.authenticatedScope = null
      dialogues.discard()
      stopTransfers(contentsId)
      business.disconnect()
      admin.disconnect()
      view.clear()
    }
    window.on('close', event => {
      if (!quittingApp && !installingUpdate && tray && trayStore?.closeToTray()) {
        event.preventDefault()
        window.hide()
        return
      }
      if (!installingUpdate && hasActiveWork()) {
        // A tray-initiated quit can target a hidden window. Show it so the dialog is reachable.
        window.show()
        const choice = dialog.showMessageBoxSync(window, {
          type: 'warning', buttons: ['保持后台运行', '仍然退出并中断'], defaultId: 0, cancelId: 0,
          message: '当前正在录音或传输云端材料', detail: '现在退出将中断正在进行的录音或云端上传。',
        })
        if (choice === 0) {
          event.preventDefault()
          quittingApp = false
          if (tray) window.hide()
          return
        }
      }
      clearWindowAccount()
    })
    // A new document starts with an empty React session. Revoke the old
    // document's capabilities before it can hand them to the new renderer.
    contents.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
      if (!isMainFrame || isSameDocument) return
      clearWindowAccount()
      void recordings?.finish(contentsId).catch(() => {})
    })
    contents.on('did-start-loading', () => { meetingPrompt?.close(window) })
    contents.on('did-finish-load', () => {
      meetingMonitor?.start()
      void appUpdates?.checkOnStartup().catch(() => {})
    })
    contents.once('destroyed', () => {
      clearWindowAccount()
      sessions.delete(contentsId)
      meetingSelections.delete(contentsId)
      automaticMeetingGrants.delete(contentsId)
      meetingPrompt?.close(window)
      meetingMonitor?.stop()
      void recordings?.finish(contentsId).catch(() => {})
      try { meetings?.interrupt(contentsId) } catch { /* The on-disk recording remains interrupted. */ }
      void desktopActivity?.stop().catch(() => {})
    })
    contents.on('render-process-gone', () => {
      clearWindowAccount()
      void recordings?.finish(contentsId).catch(() => {})
      meetingSelections.delete(contentsId)
      automaticMeetingGrants.delete(contentsId)
      meetingPrompt?.close(window)
      meetingMonitor?.stop()
      try { meetings?.interrupt(contentsId) } catch { /* The on-disk recording remains interrupted. */ }
      void desktopActivity?.stop().catch(() => {})
    })
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  const options = offlinePreview ? { query: previewQuery } : undefined
  void window.loadFile(renderer, options).catch(() => {
    console.error('EAR Desktop could not load its local interface.')
    app.quit()
  })
}

void app.whenReady().then(() => {
  nativeTheme.themeSource = 'light'
  if (!offlinePreview) {
    if (trayPlatform) {
      try {
        const image = nativeImage.createFromBuffer(trayIconPng())
        if (!image.isEmpty()) {
          tray = new Tray(image)
          tray.setToolTip('EAR Desktop')
          tray.on('click', showMainWindow)
          tray.on('double-click', showMainWindow)
          tray.on('right-click', refreshTrayMenu)
        }
      } catch {
        tray?.destroy()
        tray = undefined
      }
    }
    trayStore = new TraySettingsStore(join(app.getPath('userData'), 'tray-settings.json'), Boolean(tray))
    try { refreshTrayMenu() }
    catch {
      tray?.destroy()
      tray = undefined
      trayStore = new TraySettingsStore(join(app.getPath('userData'), 'tray-settings.json'), false)
    }
    appUpdates = new AppUpdateService({
      settingsFile: join(app.getPath('userData'), 'updater-settings.json'),
      currentVersion: app.getVersion(),
      isPackaged: app.isPackaged,
      autoCheck: process.env.EAR_DISABLE_STARTUP_UPDATE_CHECK !== '1',
      canInstall: () => {
        if (recordings?.isBusy()) return '请等待本机录音、编码或上传完成后再安装更新。'
        if (meetings?.isBusy()) return '请先结束会议录制再安装更新。'
        for (const transfer of transfers.values()) {
          if (transfer.isBusy()) {
            return '请等待 EarLink 配对或上传完成后再安装更新。'
          }
        }
        return null
      },
      onCommitInstall: () => {
        installingUpdate = true
        for (const id of [...transfers.keys()]) stopTransfers(id)
      },
      onChange: status => {
        if (status.phase === 'error') installingUpdate = false
        for (const window of BrowserWindow.getAllWindows()) {
          const contents = window.webContents
          if (!contents.isDestroyed() && sessions.has(contents.id)) {
            contents.send(updaterChannels.changed, status)
          }
        }
      },
    })
    if (meetingAvailable) {
      meetingPrompt = new MeetingPrompt(respondToMeetingPrompt)
      meetingMonitor = new MeetingMonitor(join(app.getPath('userData'), 'local-captures', 'meeting-settings.json'), probeMeeting,
        requestMeetingProbePermission, () => {
          for (const window of BrowserWindow.getAllWindows()) {
            const contents = window.webContents
            if (contents.isDestroyed() || !sessions.has(contents.id)) continue
            contents.send(meetingChannels.automationChanged)
          }
        })
    }
    desktopActivity = new DesktopActivity(join(app.getPath('userData'), 'local-captures', 'desktop-activity'), powerMonitor)
    desktopActivity.onChanged(() => {
      for (const window of BrowserWindow.getAllWindows()) {
        const contents = window.webContents
        if (!contents.isDestroyed() && sessions.has(contents.id)) contents.send(desktopActivityChannels.changed)
      }
    })
    const linkRoot = join(app.getPath('userData'), 'earlink')
    const relay = earLinkRelayArgs(linkRoot)
    earLink = new EarLinkService(linkRoot,
      () => earLinkCommand(process.resourcesPath, app.getAppPath(), app.isPackaged), relay.active, () => {
        const route = earLink?.cloudGatewayRoute() ?? { origin: null, endpointId: null }
        const updatedNetwork = networkSettingsStore().setTunnelOrigin(route.origin, route.endpointId)
        if (updatedNetwork) applyNetworkSnapshot(updatedNetwork)
        for (const window of BrowserWindow.getAllWindows()) {
          const contents = window.webContents
          if (!contents.isDestroyed() && sessions.has(contents.id)) contents.send(earLinkChannels.changed)
        }
      }, relay.preferred)
    earLink.start()
  }
  openWindow()
  app.on('second-instance', showMainWindow)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 || !offlinePreview && !sessions.size) openWindow()
  })
})

app.on('before-quit', () => { quittingApp = true })

app.once('will-quit', () => {
  tray?.destroy()
  earLink?.stop()
  meetingMonitor?.stop()
  meetingPrompt?.close()
  void desktopActivity?.dispose().catch(() => {})
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
