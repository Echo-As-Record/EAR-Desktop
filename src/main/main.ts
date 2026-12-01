import { app, BrowserWindow, clipboard, ipcMain, screen, shell, type IpcMainInvokeEvent } from 'electron'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { channels } from '../shared/ear.js'
import { earLinkChannels } from '../shared/earlink.js'
import { recordingChannels } from '../shared/recording.js'
import { Recordings } from './recordings.js'
import { supportsMicrophone } from './recording-encoder.js'
import { EarSession, connectionOrigin } from './ear-api.js'
import { EarLinkService, earLinkCommand, earLinkRelayAdmin } from './earlink.js'

const renderer = join(import.meta.dirname, '../renderer/index.html')
const rendererUrl = pathToFileURL(renderer).href
const sessions = new Map<number, EarSession>()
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
let earLink: EarLinkService | undefined

function earLinkRelayArgs(): string[] {
  try {
    const config = JSON.parse(readFileSync(join(import.meta.dirname, 'earlink-config.json'), 'utf8'))
    const relay = typeof config.relay === 'string' ? connectionOrigin(config.relay) : null
    if (!relay) return []
    const port = config.relayQuicPort
    return Number.isInteger(port) && port >= 1 && port <= 65535
      ? ['--relay', relay, '--relay-quic-port', String(port)] : ['--relay', relay]
  } catch {
    return []
  }
}

function recordingStore(event: IpcMainInvokeEvent): Recordings {
  sessionFor(event)
  return recordings ??= new Recordings(join(app.getPath('userData'), 'recordings'), ingestOrigin)
}

function sessionFor(event: IpcMainInvokeEvent): EarSession {
  const session = sessions.get(event.sender.id)
  if (!session || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== rendererUrl) {
    throw new Error('Unexpected EAR request source')
  }
  return session
}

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

ipcMain.handle(channels.configured, event => sessionFor(event).origin !== null)
ipcMain.handle(channels.connect, (event, token: unknown) => sessionFor(event).connect(token))
ipcMain.handle(channels.disconnect, event => sessionFor(event).disconnect())
ipcMain.handle(channels.records, (event, kind: unknown, cursor: unknown, day: unknown) =>
  sessionFor(event).records(kind, cursor, day))
ipcMain.handle(channels.weekCoverage, (event, days: unknown) => sessionFor(event).weekCoverage(days))
ipcMain.handle(channels.transcript, (event, id: unknown) => sessionFor(event).transcript(id))

ipcMain.handle(recordingChannels.list, event => recordingStore(event).list())
ipcMain.handle(recordingChannels.start, event => recordingStore(event).start(event.sender.id))
ipcMain.handle(recordingChannels.append, (event, data: unknown) => recordingStore(event).append(event.sender.id, data))
ipcMain.handle(recordingChannels.finish, event => recordingStore(event).finish(event.sender.id))
ipcMain.handle(recordingChannels.upload, (event, id: unknown, token: unknown) => recordingStore(event).upload(id, token))

ipcMain.handle(earLinkChannels.status, event => earLinkFor(event).status())
ipcMain.handle(earLinkChannels.retry, event => {
  const link = earLinkFor(event)
  link.start()
  return link.status()
})
ipcMain.handle(earLinkChannels.invite, event => earLinkFor(event).invite())
ipcMain.handle(earLinkChannels.copyInvite, event => clipboard.writeText(earLinkFor(event).inviteCode()))
ipcMain.handle(earLinkChannels.respond, (event, requestId: unknown, approved: unknown) => earLinkFor(event).respond(requestId, approved))
ipcMain.handle(earLinkChannels.remove, (event, endpointId: unknown) => earLinkFor(event).remove(endpointId))
ipcMain.handle(earLinkChannels.recordings, event => earLinkFor(event).recordings())
ipcMain.handle(earLinkChannels.openRecording, async (event, endpointId: unknown, id: unknown) => {
  const file = await earLinkFor(event).recordingPath(endpointId, id)
  if (await shell.openPath(file)) throw new Error('Could not open the EarLink recording.')
})
ipcMain.handle(earLinkChannels.relayApproval, event => earLinkFor(event).relayApproval())
ipcMain.handle(earLinkChannels.copyRelayApprovalId, event => clipboard.writeText(relayApprovalId(event)))
ipcMain.handle(earLinkChannels.openRelayAdmin, event => {
  relayApprovalId(event)
  return shell.openExternal(earLinkRelayAdmin)
})
ipcMain.handle(earLinkChannels.dismissRelayApproval, event => earLinkFor(event).dismissRelayApproval())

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
    const session = new EarSession(cloudOrigin, fetch, () => {
      if (!window.webContents.isDestroyed()) window.webContents.send(channels.sessionExpired)
    })
    sessions.set(contentsId, session)
    window.webContents.once('destroyed', () => {
      session.disconnect()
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
  if (!offlinePreview) {
    earLink = new EarLinkService(join(app.getPath('userData'), 'earlink'),
      () => earLinkCommand(process.resourcesPath, app.getAppPath(), app.isPackaged), earLinkRelayArgs(), () => {
        for (const window of BrowserWindow.getAllWindows()) {
          const contents = window.webContents
          if (!contents.isDestroyed() && sessions.has(contents.id)) contents.send(earLinkChannels.changed)
        }
      })
    earLink.start()
  }
  openWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openWindow()
  })
})

app.once('before-quit', () => earLink?.stop())

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
