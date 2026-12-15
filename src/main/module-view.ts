import { BrowserWindow, WebContentsView, session } from 'electron'
import { randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import type { ViewBounds } from '../shared/modules.js'

export class ModuleView {
  private current: WebContentsView | null = null
  private partition?: Electron.Session
  private generation = 0

  constructor(private readonly window: BrowserWindow, private currentOrigin: string | null) {}

  setOrigin(origin: string | null): void {
    this.generation++
    this.clear()
    this.currentOrigin = origin
  }

  async show(path: string, bounds: unknown, authorize?: () => string | null): Promise<boolean> {
    const origin = this.currentOrigin
    const expectedGen = this.generation
    if (!origin) return false
    const target = new URL(path, origin)
    const allowed = (url: string) => this.generation === expectedGen &&
      this.currentOrigin === origin && URL.parse(url)?.origin === origin
    if (!allowed(target.href)) return false
    const hosted = target.pathname === '/results/' && target.searchParams.get('view') === 'module'
    return this.open(target, bounds, allowed, hosted ? authorize : undefined)
  }

  showPreview(file: string, bounds: unknown): Promise<boolean> {
    return this.open(pathToFileURL(file), bounds, () => false)
  }

  private async open(target: URL, bounds: unknown, allowed: (url: string) => boolean, authorize?: () => string | null): Promise<boolean> {
    const origin = this.currentOrigin
    const expectedGen = this.generation
    const isCurrentOrigin = () => this.generation === expectedGen && this.currentOrigin === origin
    this.close()
    const rectangle = this.rectangle(bounds)
    if (!rectangle) return false

    const isolated = this.partition ??= session.fromPartition('ear-module-' + randomBytes(16).toString('hex'), { cache: false })
    isolated.setPermissionCheckHandler(() => false)
    isolated.setPermissionRequestHandler((_contents, _permission, resolve) => resolve(false))
    const view = new WebContentsView({
      webPreferences: { session: isolated, contextIsolation: true, nodeIntegration: false, sandbox: true },
    })
    this.current = view
    const { webContents } = view
    // Only the registered results shell sees this short-lived alias. Resolve it
    // at the network boundary, never in the page, preload, URL or storage.
    const alias = authorize ? randomBytes(32).toString('base64url') : null
    if (alias && authorize) {
      isolated.webRequest.onBeforeSendHeaders((details, done) => {
        if (!isCurrentOrigin()) return done({ cancel: true })
        const headers = details.requestHeaders
        const key = Object.keys(headers).find(name => name.toLowerCase() === 'authorization')
        if (!key || headers[key] !== 'Bearer ' + alias) return done({})
        const url = new URL(details.url)
        const page = URL.parse(webContents.getURL())
        const authorization = authorize()
        if (!authorization || this.current !== view || details.webContentsId !== webContents.id ||
            details.frame !== webContents.mainFrame || page?.origin !== target.origin || page.pathname !== '/results/' ||
            url.origin !== target.origin || !url.pathname.startsWith('/v1/')) return done({ cancel: true })
        headers[key] = authorization
        done({ requestHeaders: headers })
      })
      isolated.webRequest.onHeadersReceived((details, done) => {
        done({ cancel: details.statusCode >= 300 && details.statusCode < 400 &&
          details.statusCode !== 304 && new URL(details.url).pathname.startsWith('/v1/') })
      })
    }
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
      if (!isCurrentOrigin() || this.current !== view || this.window.isDestroyed()) {
        if (this.current === view) this.close()
        return false
      }
      if (alias && authorize?.() && new URL(webContents.getURL()).origin === target.origin) {
        await webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: `(() => {
          if (location.pathname !== '/results/') return
          const form = document.querySelector('#connect-form')
          const input = form?.querySelector('#token')
          if (!input) return
          const submit = () => {
            if (form.hidden) return
            observer.disconnect()
            if (input.value || document.activeElement === input) return
            input.value = ${JSON.stringify(alias)}
            form.requestSubmit()
          }
          const observer = new MutationObserver(submit)
          observer.observe(form, { attributes: true, attributeFilter: ['hidden'] })
          setTimeout(() => observer.disconnect(), 15000)
          submit()
        })()` }])
        if (!isCurrentOrigin() || this.current !== view || this.window.isDestroyed() || !authorize()) {
          if (this.current === view) this.close()
          return false
        }
      }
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
    this.partition?.webRequest.onBeforeSendHeaders(null)
    this.partition?.webRequest.onHeadersReceived(null)
    if (!this.window.isDestroyed()) this.window.contentView.removeChildView(view)
    if (!view.webContents.isDestroyed()) view.webContents.close({ waitForBeforeUnload: false })
  }

  clear(): void {
    this.generation++
    this.close()
    const previous = this.partition
    this.partition = undefined
    void previous?.clearStorageData().catch(() => {})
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
