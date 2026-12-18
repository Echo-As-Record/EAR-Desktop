import { app, BrowserWindow, dialog } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerDesktop } from './desktop'

const page = join(__dirname, '../../ui/index.html')
let current: BrowserWindow | null = null
let host: Awaited<ReturnType<typeof registerDesktop>>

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
  let closing = false
  window.on('close', (event) => {
    if (!host.recording()) return
    event.preventDefault()
    if (closing) return
    closing = true
    void host.shutdown().then(() => {
      if (!window.isDestroyed()) window.close()
    })
  })
  window.webContents.on('render-process-gone', () => {
    host.reset()
    void host.shutdown()
  })
  window.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace && host.recording()) void host.shutdown()
  })
  window.on('closed', () => {
    current = null
    host.reset()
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

async function initialize() {
  host = await registerDesktop(
    join(app.getPath('userData'), 'desktop-dev0-1'),
    pathToFileURL(page).href,
    () => current,
  )
  app.on('before-quit', (event) => {
    if (host.recording()) {
      event.preventDefault()
      void host.shutdown().then(() => app.quit())
    }
  })
  openWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openWindow()
  })
}

if (!app.requestSingleInstanceLock()) app.quit()
else
  void app
    .whenReady()
    .then(initialize)
    .catch(() => {
      dialog.showErrorBox(
        'EAR Desktop 启动失败',
        '本地存储无法打开或升级，请保留数据目录并检查版本、磁盘空间和备份。',
      )
      app.exit(1)
    })
