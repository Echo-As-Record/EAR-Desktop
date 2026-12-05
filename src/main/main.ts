import { app, BrowserWindow, dialog, ipcMain, screen, type IpcMainInvokeEvent } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { channels } from '../shared/ear.js'
import { moduleChannels } from '../shared/modules.js'
import { recordingChannels } from '../shared/recording.js'
import { Recordings } from './recordings.js'
import { supportsMicrophone } from './recording-encoder.js'
import { EarSession, connectionOrigin } from './ear-api.js'
import { ModuleView } from './module-view.js'

// Keep one writer for recording metadata and upload attempts per profile.
if (!app.requestSingleInstanceLock()) app.exit(0)

const renderer = join(import.meta.dirname, '../renderer/index.html')
const rendererUrl = pathToFileURL(renderer).href
const sessions = new Map<number, { business: EarSession; admin: EarSession; view: ModuleView }>()
const offlinePreview = process.argv.includes('--ear-offline-preview')

function readCloudOrigin(key: string): string | null {
  try {
    const config = JSON.parse(readFileSync(join(import.meta.dirname, 'ear-cloud.json'), 'utf8'))
    return typeof config[key] === 'string' ? connectionOrigin(config[key]) : null
  } catch {
    return null
  }
}

const cloudOrigin = readCloudOrigin('origin')
const ingestOrigin = readCloudOrigin('ingestOrigin')
let recordings: Recordings | undefined

function recordingStore(event: IpcMainInvokeEvent): Recordings {
  sessionFor(event)
  return recordings ??= new Recordings(join(app.getPath('userData'), 'recordings'), ingestOrigin)
}

function windowSession(event: IpcMainInvokeEvent) {
  const session = sessions.get(event.sender.id)
  if (!session || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== rendererUrl) {
    throw new Error('Unexpected EAR request source')
  }
  return session
}

function sessionFor(event: IpcMainInvokeEvent): EarSession { return windowSession(event).business }

ipcMain.handle(channels.configured, event => sessionFor(event).origin !== null)
ipcMain.handle(channels.connect, (event, token: unknown) => sessionFor(event).connect(token))
ipcMain.handle(channels.disconnect, event => {
  const { business, admin, view } = windowSession(event)
  view.clear()
  business.disconnect()
  admin.disconnect()
})
ipcMain.handle(channels.records, (event, kind: unknown, cursor: unknown, day: unknown) =>
  sessionFor(event).records(kind, cursor, day))
ipcMain.handle(channels.weekCoverage, (event, days: unknown) => sessionFor(event).weekCoverage(days))
ipcMain.handle(channels.uploadProgress, (event, id: unknown) => sessionFor(event).uploadProgress(id))
ipcMain.handle(channels.readAutomaticNote, (event, receipt: unknown, expectedArtifactId: unknown) =>
  sessionFor(event).readAutomaticNote(receipt, expectedArtifactId))
ipcMain.handle(channels.noteCitation, (event, artifact: unknown, version: unknown, index: unknown, receipt: unknown) =>
  sessionFor(event).noteCitation(artifact, version, index, receipt))
ipcMain.handle(channels.requestRecordingNote, (event, id: unknown) => sessionFor(event).requestRecordingNote(id))
ipcMain.handle(channels.transcript, (event, id: unknown) => sessionFor(event).transcript(id))

ipcMain.handle(moduleChannels.views, event => sessionFor(event).views())
ipcMain.handle(moduleChannels.adminConnect, (event, token: unknown) => {
  const { admin } = windowSession(event)
  return admin.connect(token, 'admin')
})
ipcMain.handle(moduleChannels.adminDisconnect, event => {
  const { admin } = windowSession(event)
  admin.disconnect()
})
ipcMain.handle(moduleChannels.settings, event => windowSession(event).admin.settings())
ipcMain.handle(moduleChannels.detail, (event, id: unknown) => windowSession(event).admin.moduleSetting(id))
ipcMain.handle(moduleChannels.save, (event, id: unknown, revision: unknown, values: unknown) =>
  windowSession(event).admin.saveSetting(id, revision, values))
ipcMain.handle(moduleChannels.showView, (event, id: unknown, bounds: unknown) => {
  const { business, view } = windowSession(event)
  if (typeof id !== 'string') return false
  const path = business.moduleView(id)
  return path ? view.show(path, bounds) : false
})
ipcMain.handle(moduleChannels.resizeView, (event, bounds: unknown) => windowSession(event).view.resize(bounds))
ipcMain.handle(moduleChannels.closeView, event => windowSession(event).view.close())

ipcMain.handle(recordingChannels.list, event => recordingStore(event).list())
let selectingRecording = false
ipcMain.handle(recordingChannels.importM4a, async event => {
  const store = recordingStore(event)
  const window = BrowserWindow.fromWebContents(event.sender)
  if (!window || selectingRecording) return false
  selectingRecording = true
  try {
    const selected = await dialog.showOpenDialog(window, {
      title: '选择要导入的 M4A 录音', properties: ['openFile'],
      filters: [{ name: 'M4A', extensions: ['m4a'] }],
    })
    if (selected.canceled || selected.filePaths.length !== 1 || window.isDestroyed()) return false
    await store.importM4a(selected.filePaths[0])
    return true
  } catch (error) {
    if (error instanceof Error && /^[\u3400-\u9fff]/.test(error.message)) throw error
    throw new Error('无法导入这段录音。')
  } finally { selectingRecording = false }
})
ipcMain.handle(recordingChannels.start, event => recordingStore(event).start(event.sender.id))
ipcMain.handle(recordingChannels.append, (event, data: unknown) => recordingStore(event).append(event.sender.id, data))
ipcMain.handle(recordingChannels.finish, event => recordingStore(event).finish(event.sender.id))
ipcMain.handle(recordingChannels.upload, (event, id: unknown, token: unknown) => recordingStore(event).upload(id, token))

function openWindow(): void {
  const workArea = screen.getPrimaryDisplay().workAreaSize
  const window = new BrowserWindow({
    title: offlinePreview ? 'EAR Desktop · 离线预览' : 'EAR Desktop',
    width: Math.min(1280, workArea.width),
    height: Math.min(820, workArea.height),
    minWidth: Math.min(400, workArea.width),
    minHeight: Math.min(420, workArea.height),
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  const contents = window.webContents
  contents.session.setPermissionCheckHandler((sender, permission, _origin, details) =>
    !offlinePreview && supportsMicrophone(process.platform) && sender === contents && permission === 'media' && details.isMainFrame
    && details.requestingUrl === rendererUrl && details.mediaType === 'audio')
  contents.session.setPermissionRequestHandler((sender, permission, resolve, details) => {
    resolve(!offlinePreview && supportsMicrophone(process.platform) && sender === contents && permission === 'media' && details.isMainFrame
      && details.requestingUrl === rendererUrl && 'mediaTypes' in details
      && details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio')
  })
  if (!offlinePreview) {
    const contentsId = contents.id
    const view = new ModuleView(window, cloudOrigin)
    const admin = new EarSession(cloudOrigin, fetch, () => {
      if (!contents.isDestroyed()) contents.send(moduleChannels.adminExpired)
    })
    const business = new EarSession(cloudOrigin, fetch, () => {
      view.clear()
      admin.disconnect()
      if (!contents.isDestroyed()) contents.send(channels.sessionExpired)
    })
    sessions.set(contentsId, { business, admin, view })
    window.on('close', () => view.clear())
    contents.once('destroyed', () => {
      business.disconnect()
      admin.disconnect()
      sessions.delete(contentsId)
      void recordings?.finish(contentsId).catch(() => {})
    })
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  const options = offlinePreview ? { query: { mode: 'offline-preview' } } : undefined
  void window.loadFile(renderer, options).catch(() => {
    console.error('EAR Desktop could not load its local interface.')
    app.quit()
  })
}

void app.whenReady().then(() => {
  openWindow()
  app.on('second-instance', () => {
    const window = BrowserWindow.getAllWindows()[0]
    if (!window) { openWindow(); return }
    if (window.isMinimized()) window.restore()
    window.focus()
  })
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
