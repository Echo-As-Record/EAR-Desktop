import { app, BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from 'electron'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { channels } from '../shared/ear.js'
import { moduleChannels } from '../shared/modules.js'
import { recordingChannels } from '../shared/recording.js'
import { Recordings } from './recordings.js'
import { supportsMicrophone } from './recording-encoder.js'
import { EarSession, connectionOrigin } from './ear-api.js'
import { ModuleView } from './module-view.js'
import { previewApps } from '../shared/preview-apps.js'

const renderer = join(import.meta.dirname, '../renderer/index.html')
const rendererUrl = pathToFileURL(renderer).href
const sessions = new Map<number, { business: EarSession; admin: EarSession; view: ModuleView }>()
const previewViews = new Map<number, ModuleView>()
const initialPreview = previewApps.find(item => process.argv.includes(`--ear-offline-preview=${item.view}`))
const offlinePreview = Boolean(initialPreview) || process.argv.includes('--ear-offline-preview')
const previewQuery = { mode: 'offline-preview', app: initialPreview?.view ?? '' }
const previewUrl = rendererUrl + '?' + new URLSearchParams(previewQuery)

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

function moduleViewFor(event: IpcMainInvokeEvent): ModuleView {
  if (!offlinePreview) return windowSession(event).view
  const view = previewViews.get(event.sender.id)
  if (!view || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== previewUrl) {
    throw new Error('Unexpected EAR preview request source')
  }
  return view
}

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
  if (offlinePreview) {
    const view = moduleViewFor(event)
    const app = previewApps.find(item => item.id === id)
    if (!app) return false
    const file = join(import.meta.dirname, '../renderer/application-preview', app.view + '.html')
    return existsSync(file) ? view.showPreview(file, bounds) : false
  }
  const { business, view } = windowSession(event)
  if (typeof id !== 'string') return false
  const path = business.moduleView(id)
  return path ? view.show(path, bounds) : false
})
ipcMain.handle(moduleChannels.resizeView, (event, bounds: unknown) => moduleViewFor(event).resize(bounds))
ipcMain.handle(moduleChannels.closeView, event => moduleViewFor(event).close())

ipcMain.handle(recordingChannels.list, event => recordingStore(event).list())
ipcMain.handle(recordingChannels.start, event => recordingStore(event).start(event.sender.id))
ipcMain.handle(recordingChannels.append, (event, data: unknown) => recordingStore(event).append(event.sender.id, data))
ipcMain.handle(recordingChannels.finish, event => recordingStore(event).finish(event.sender.id))
ipcMain.handle(recordingChannels.upload, (event, id: unknown, token: unknown) => recordingStore(event).upload(id, token))

function openWindow(): void {
  const workArea = screen.getPrimaryDisplay().workAreaSize
  const window = new BrowserWindow({
    title: initialPreview ? 'EAR Desktop · ' + initialPreview.name : offlinePreview ? 'EAR Desktop · 离线预览' : 'EAR Desktop',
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

  if (offlinePreview) window.on('page-title-updated', event => event.preventDefault())
  const contents = window.webContents
  contents.session.setPermissionCheckHandler((sender, permission, _origin, details) =>
    !offlinePreview && supportsMicrophone(process.platform) && sender === contents && permission === 'media' && details.isMainFrame
    && details.requestingUrl === rendererUrl && details.mediaType === 'audio')
  contents.session.setPermissionRequestHandler((sender, permission, resolve, details) => {
    resolve(!offlinePreview && supportsMicrophone(process.platform) && sender === contents && permission === 'media' && details.isMainFrame
      && details.requestingUrl === rendererUrl && 'mediaTypes' in details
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
  const options = offlinePreview ? { query: previewQuery } : undefined
  void window.loadFile(renderer, options).catch(() => {
    console.error('EAR Desktop could not load its local interface.')
    app.quit()
  })
}

void app.whenReady().then(() => {
  openWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
