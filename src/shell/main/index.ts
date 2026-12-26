import { app, BrowserWindow, dialog } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { registerDesktop } from './desktop'
import { build, profileFor } from './environment'

const page = join(__dirname, '../../ui/index.html')
let current: BrowserWindow | null = null
let host: Awaited<ReturnType<typeof registerDesktop>>
let closing = false
let quitting = false

async function drainRecording(window: BrowserWindow | null) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    if (window && !window.isDestroyed() && !window.webContents.isCrashed()) {
      window.webContents.send('ear:micShutdown')
      await Promise.race([
        host.awaitMicStop(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('录音收尾超时')), 5000)
        }),
      ])
      return
    }
  } catch {
    // The renderer may have failed to drain, or the final archive may have failed.
  } finally {
    clearTimeout(timer)
  }
  if (host.recording()) await host.shutdown()
  dialog.showErrorBox(
    '未确认录音完整保存',
    '录音末尾可能不完整。请保留录音暂存并检查已保存的分段。',
  )
}

// A quit may race a native close. Only one renderer drain is necessary.
function requestClose(window: BrowserWindow | null, quit: boolean) {
  quitting ||= quit
  if (closing) return
  closing = true
  void drainRecording(window).finally(() => {
    closing = false
    if (quitting) {
      quitting = false
      app.quit()
    } else if (window && !window.isDestroyed()) window.close()
  })
}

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
  window.on('close', (event) => {
    if (!host.recording() && !closing) return
    event.preventDefault()
    requestClose(window, false)
  })
  window.webContents.on('render-process-gone', () => {
    host.reset()
    if (host.recording()) {
      void host.shutdown()
      dialog.showErrorBox(
        '录音窗口异常关闭',
        '正在封存已收到的音频，末尾可能不完整。请保留暂存并核对分段。',
      )
    }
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
    join(app.getPath('userData'), profileFor(build).directory),
    pathToFileURL(page).href,
    () => current,
  )
  app.on('before-quit', (event) => {
    if (host.recording() || closing) {
      event.preventDefault()
      requestClose(current, true)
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
