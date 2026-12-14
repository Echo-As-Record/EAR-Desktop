import assert from 'node:assert/strict'
import { cp, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)

export async function stageHiddenApp({ dist, appRoot, origin, ingestOrigin = null }) {
  for (const endpoint of [origin, ingestOrigin]) {
    if (endpoint !== null) assert.match(endpoint, /^https:\/\/127\.0\.0\.1:\d+$/)
  }
  await cp(dist, join(appRoot, 'dist'), { recursive: true })
  await writeFile(join(appRoot, 'package.json'), JSON.stringify({ name: 'ear-electron-fixture', type: 'module', main: 'dist/main/main.js' }))
  await writeFile(join(appRoot, 'dist/main/ear-cloud.json'), JSON.stringify({ origin, ingestOrigin }))

  // Change only window options in the disposable build. Fail before launch
  // if it no longer matches; never fall back to the production window.
  const entry = join(appRoot, 'dist/main/main.js')
  let source = await readFile(entry, 'utf8')
  for (const [anchor, addition] of [
    ['const window = new BrowserWindow({', '\n        show: false, focusable: false, skipTaskbar: true, paintWhenInitiallyHidden: true,'],
    ["preload: join(import.meta.dirname, 'preload.cjs'),", ' backgroundThrottling: false,'],
  ]) {
    assert.equal(source.split(anchor).length, 2, 'Update hidden window fixture: ' + anchor)
    source = source.replace(anchor, anchor + addition)
  }
  const guard = 'const contents = window.webContents;\n    contents.session.setDisplayMediaRequestHandler'
  assert.equal(source.split(guard).length, 2, 'Update hidden window fixture guard')
  source = source.replace(guard, [
    "if (window.isVisible() || window.isFocused()) throw new Error('Expected hidden fixture window');",
    "window.on('show', () => { throw new Error('Fixture window became visible'); });",
    "window.on('focus', () => { throw new Error('Fixture window took focus'); });",
    guard,
  ].join('\n    '))
  await writeFile(entry, source)
}

export async function assertHiddenWindow(app, page) {
  const window = await app.browserWindow(page)
  assert.deepEqual(await window.evaluate(w => ({ visible: w.isVisible(), focused: w.isFocused() })),
    { visible: false, focused: false })
}

export async function launchHiddenApp({ appRoot, profile, env, offline = false }) {
  const { _electron } = require(process.env.EAR_NOTE_TEST_PLAYWRIGHT || 'playwright')
  const executablePath = process.env.EAR_NOTE_TEST_ELECTRON || require('electron')
  const childEnv = { ...env, NO_PROXY: '127.0.0.1,localhost' }
  delete childEnv.ELECTRON_RUN_AS_NODE
  const app = await _electron.launch({ executablePath, args: [appRoot, '--user-data-dir=' + profile, ...(offline ? ['--ear-offline-preview'] : [])], env: childEnv, timeout: 15_000 })
  try {
    await assertHiddenWindow(app, await app.firstWindow({ timeout: 8_000 }))
    return app
  } catch (error) {
    await app.close()
    throw error
  }
}
