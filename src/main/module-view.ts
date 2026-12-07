import { BrowserWindow, WebContentsView, session } from 'electron'
import { pathToFileURL } from 'node:url'
import type { ViewBounds } from '../shared/modules.js'

export class ModuleView {
  private current: WebContentsView | null = null

  constructor(private readonly window: BrowserWindow, private readonly origin: string | null) {}

  async show(path: string, bounds: unknown): Promise<boolean> {
    if (!this.origin) return false
    const target = new URL(path, this.origin)
    const allowed = (url: string) => URL.parse(url)?.origin === this.origin
    if (!allowed(target.href)) return false
    return this.open(target, bounds, allowed)
  }

  showPreview(file: string, bounds: unknown): Promise<boolean> {
    return this.open(pathToFileURL(file), bounds, () => false)
  }

  private async open(target: URL, bounds: unknown, allowed: (url: string) => boolean): Promise<boolean> {
    this.close()
    const rectangle = this.rectangle(bounds)
    if (!rectangle) return false

    const isolated = session.fromPartition(`ear-module-${this.window.id}`, { cache: false })
    isolated.setPermissionCheckHandler(() => false)
    isolated.setPermissionRequestHandler((_contents, _permission, resolve) => resolve(false))
    const view = new WebContentsView({
      webPreferences: { session: isolated, contextIsolation: true, nodeIntegration: false, sandbox: true },
    })
    this.current = view
    const { webContents } = view
    webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    webContents.on('will-navigate', (event, url) => { if (!allowed(url)) event.preventDefault() })
    webContents.on('will-redirect', (event, url) => { if (!allowed(url)) event.preventDefault() })
    const denyDownload = (event: Electron.Event) => event.preventDefault()
    isolated.on('will-download', denyDownload)
    webContents.once('destroyed', () => isolated.removeListener('will-download', denyDownload))
    webContents.on('render-process-gone', () => { if (this.current === view) this.close() })

    view.setBounds(rectangle)
    const timeout = setTimeout(() => { if (this.current === view) this.close() }, 15_000)
    try {
      await webContents.loadURL(target.href)
      if (this.current !== view || this.window.isDestroyed()) return false
      this.window.contentView.addChildView(view)
      return true
    } catch {
      if (this.current === view) this.close()
      return false
    } finally {
      clearTimeout(timeout)
    }
  }

  resize(bounds: unknown): void {
    const rectangle = this.rectangle(bounds)
    this.current?.setVisible(rectangle !== null)
    if (rectangle) this.current?.setBounds(rectangle)
  }

  close(): void {
    const view = this.current
    if (!view) return
    this.current = null
    if (!this.window.isDestroyed()) this.window.contentView.removeChildView(view)
    if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false })
  }

  clear(): void {
    this.close()
    void session.fromPartition(`ear-module-${this.window.id}`, { cache: false }).clearStorageData().catch(() => {})
  }

  private rectangle(bounds: unknown): ViewBounds | null {
    if (!bounds || typeof bounds !== 'object' || this.window.isDestroyed()) return null
    const { x, y, width, height } = bounds as ViewBounds
    if (![x, y, width, height].every(Number.isSafeInteger) || x < 0 || y < 0 || width <= 0 || height <= 0) return null
    const [availableWidth, availableHeight] = this.window.getContentSize()
    if (x >= availableWidth || y >= availableHeight) return null
    return { x, y, width: Math.min(width, availableWidth - x), height: Math.min(height, availableHeight - y) }
  }
}
