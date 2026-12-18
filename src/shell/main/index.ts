import { app, BrowserWindow, session } from 'electron'
import { join } from 'node:path'

async function createWindow() {
  const window = new BrowserWindow({
    title: 'EAR Desktop',
    width: 1120,
    height: 760,
    show: false,
    backgroundColor: '#ffffff',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  })

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => event.preventDefault())
  await window.loadFile(join(__dirname, '../../ui/index.html'))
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
  session.defaultSession.setPermissionCheckHandler(() => false)
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, reply) =>
    reply(false),
  )
  openWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openWindow()
  })
})
