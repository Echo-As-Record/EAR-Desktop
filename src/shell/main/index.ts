import { app, BrowserWindow, session } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerDesktop } from './desktop'

const page = join(__dirname, '../../ui/index.html')
let current: BrowserWindow | null = null
let reset: () => void

async function createWindow() {
  const window = new BrowserWindow({
    title: 'EAR Desktop',
    width: 1120,
    height: 760,
    minWidth: 800,
    minHeight: 640,
    show: false,
    backgroundColor: '#ffffff',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  })

  current = window
  window.on('closed', () => {
    current = null
    reset()
  })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  await window.loadFile(page)
  if (!window.isDestroyed()) window.show()
}

function openWindow() {
  void createWindow().catch(() => {
    console.error('EAR Desktop 窗口加载失败，请检查构建产物。')
    app.exit(1)
  })
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

void app.whenReady().then(() => {
  reset = registerDesktop(
    join(app.getPath('userData'), 'desktop-dev0-1'),
    pathToFileURL(page).href,
    () => current,
  )
  session.defaultSession.setPermissionCheckHandler(() => false)
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, reply) =>
    reply(false),
  )
  openWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openWindow()
  })
})
