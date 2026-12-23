import { app, BrowserWindow, ipcMain, session } from 'electron'
import { join, resolve, relative } from 'node:path'
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import process from 'node:process'
import assert from 'node:assert/strict'
import { cache } from '../scripts/paths.mjs'

const profile = process.env.LAB_HOME
assert(profile && resolve(profile) === realpathSync(profile))
assert.match(relative(realpathSync(join(cache, 'runs')), profile), /^lab-[a-z0-9]{6}[\\/]profile$/i)
assert(process.env.LAB_INSTANCE)
app.setPath('userData', profile)
app.setPath('sessionData', profile)
const url = pathToFileURL(join(cache, 'built', 'index.html')).href

async function launch() {
  const { connect } = await import('./client.mjs')
  const { drafts } = await import('./drafts.mjs')
  const { createSession } = await import('./session.mjs')
  const api = await connect(Number(process.env.LAB_PORT))
  assert.equal(api.info.instance_id, process.env.LAB_INSTANCE)
  const db = drafts(profile, api.info.instance_id)
  const { handlers, invalidate } = createSession(api, db)
  app.once('will-quit', () => {
    invalidate()
    db.close()
  })
  session.defaultSession.setPermissionCheckHandler(() => false)
  session.defaultSession.setPermissionRequestHandler((_wc, _name, reply) => reply(false))
  const win = new BrowserWindow({
    width: 1160,
    height: 780,
    minWidth: 320,
    minHeight: 500,
    show: false,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      preload: join(cache, 'preload.cjs'),
    },
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.on('did-start-navigation', invalidate)
  win.webContents.on('render-process-gone', invalidate)
  for (const [name, op] of Object.entries(handlers)) {
    ipcMain.handle(`lab:${name}`, async (event, ...args) => {
      try {
        assert(
          !win.isDestroyed() &&
            event.sender === win.webContents &&
            event.senderFrame === win.webContents.mainFrame &&
            event.senderFrame.url === url,
        )
        return { ok: true, value: await op(...args) }
      } catch (error) {
        return {
          ok: false,
          code: error.status ? error.code : 'preview-failed',
          status: error.status ?? 0,
        }
      }
    })
  }
  await win.loadURL(url)
  win.show()
}
app.on('window-all-closed', () => app.quit())
app
  .whenReady()
  .then(launch)
  .catch(() => {
    console.error('本机预览启动失败，请检查模拟实例及实验构建。')
    app.exit(1)
  })
