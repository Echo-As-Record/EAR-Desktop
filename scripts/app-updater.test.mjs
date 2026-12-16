import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setImmediate as nextImmediate } from 'node:timers/promises'
import test from 'node:test'
import {
  AppUpdateService,
  compareReleaseVersions,
  DEV_FEED_URL,
  isEligibleCandidate,
  parseReleaseVersion,
  STABLE_FEED_URL,
  UpdaterSettingsStore,
} from '../dist/main/app-updater.js'

function settingsFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ear-app-updater-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'settings', 'updater.json')
}

const sampleSha512 = Buffer.alloc(64, 7).toString('base64')

function candidate(version) {
  const path = `EAR-Desktop-Setup-${version}-x64.exe`
  return { version, path, sha512: sampleSha512, files: [{ url: path, sha512: sampleSha512, size: 1024 }] }
}

class MockUpdater extends EventEmitter {
  autoDownload = true
  autoInstallOnAppQuit = true
  disableWebInstaller = false
  calls = []
  updateInfo = candidate('0.1.1-dev.5.1')
  #channel = null
  #allowPrerelease = false
  #allowDowngrade = false

  get channel() { return this.#channel }
  set channel(value) {
    this.calls.push(['channel', value])
    this.#channel = value
    this.allowDowngrade = true
  }

  get allowPrerelease() { return this.#allowPrerelease }
  set allowPrerelease(value) {
    this.calls.push(['allowPrerelease', value])
    this.#allowPrerelease = value
  }

  get allowDowngrade() { return this.#allowDowngrade }
  set allowDowngrade(value) {
    this.calls.push(['allowDowngrade', value])
    this.#allowDowngrade = value
  }

  setFeedURL(options) {
    this.calls.push(['setFeedURL', options])
  }

  async checkForUpdates() {
    this.calls.push(['checkForUpdates'])
    return { updateInfo: this.updateInfo, isUpdateAvailable: true }
  }

  async downloadUpdate() {
    this.calls.push(['downloadUpdate'])
    this.emit('download-progress', { percent: 50, transferred: 5, total: 10 })
    this.emit('update-downloaded', { version: this.updateInfo.version })
    return [this.updateInfo.path]
  }

  quitAndInstall(...args) {
    this.calls.push(['quitAndInstall', ...args])
  }
}

function createService(t, options = {}) {
  const updater = new MockUpdater()
  const service = new AppUpdateService({
    settingsFile: settingsFile(t),
    currentVersion: '0.1.0',
    isPackaged: true,
    platform: 'win32',
    updater,
    ...options,
  })
  return { service, updater }
}

test('parseReleaseVersion accepts stable and both dev forms', () => {
  for (const [raw, patch, devRun, devAttempt] of [
    ['0.1.0', 0n, null, null],
    ['0.1.1-dev.5', 1n, 5n, null],
    ['0.1.1-dev.5.1', 1n, 5n, 1n],
  ]) {
    assert.deepEqual(parseReleaseVersion(raw), {
      raw, major: 0n, minor: 1n, patch, isDev: devRun !== null, devRun, devAttempt,
    })
  }
})

test('parseReleaseVersion rejects noncanonical or unsupported versions', () => {
  for (const version of [
    '01.1.0', '0.1.0-dev.01', '0.1.0\n', 'v0.1.0', '0.1.0-alpha.1',
  ]) {
    assert.equal(parseReleaseVersion(version), null, JSON.stringify(version))
  }
})

test('compareReleaseVersions orders stable versions, dev runs and attempts', () => {
  const versions = [
    '0.1.0', '0.1.1-dev.5', '0.1.1-dev.5.1', '0.1.1-dev.6.1', '0.1.1',
  ].map(parseReleaseVersion)

  for (const [i, a] of versions.entries()) {
    for (const [j, b] of versions.entries()) {
      assert.equal(compareReleaseVersions(a, b), Math.sign(i - j), `${a.raw} vs ${b.raw}`)
    }
  }
})

test('isEligibleCandidate enforces channel and version ordering', () => {
  for (const [current, channel, version, reason] of [
    ['0.1.0', 'dev', '0.1.1-dev.5.1'],
    ['0.1.0', 'dev', '0.1.0', 'wrong-channel'],
    ['0.1.0', 'dev', '0.0.9-dev.9.1', 'not-newer'],
    ['0.1.1-dev.5.1', 'stable', '0.1.0'],
    ['0.1.1-dev.5.1', 'stable', '0.1.1'],
    ['0.1.1-dev.5.1', 'stable', '0.1.1-dev.6.1', 'wrong-channel'],
    ['0.1.2', 'stable', '0.1.0', 'not-newer'],
  ]) {
    assert.deepEqual(
      isEligibleCandidate(current, channel, candidate(version)),
      reason ? { ok: false, reason } : { ok: true, version },
      `${current} on ${channel}: ${version}`,
    )
  }
})

test('isEligibleCandidate requires exactly one canonical installer asset', () => {
  const info = candidate('0.1.1')
  for (const patch of [
    ...[
      `https://evil.example/${info.path}`,
      `/${info.path}`,
      `../${info.path}`,
      'EAR-Desktop-Setup-0.1.2-x64.exe',
    ].map(url => ({ files: [{ ...info.files[0], url }] })),
    { files: [...info.files, { ...info.files[0], url: 'extra.exe' }] },
    { files: [{ ...info.files[0], sha512: 'bad' }] },
    { files: [{ ...info.files[0], size: 0 }] },
    { files: [{ ...info.files[0], packageInfo: { path: 'pkg.7z' } }] },
    { sha512: Buffer.alloc(64, 9).toString('base64') },
    { path: 'different.exe' },
  ]) {
    assert.deepEqual(isEligibleCandidate('0.1.0', 'stable', { ...info, ...patch }), {
      ok: false,
      reason: 'invalid-asset',
    })
  }
})

test('UpdaterSettingsStore defaults to the installed version channel', t => {
  const file = settingsFile(t)
  for (const [version, channel] of [['0.1.0', 'stable'], ['0.1.1-dev.4.1', 'dev']]) {
    const store = new UpdaterSettingsStore(file, version)
    assert.equal(store.defaultChannel, channel)
    assert.equal(store.channel, channel)
    assert.equal(store.corrupted, false)
  }
})

test('UpdaterSettingsStore saves and replaces settings without leaving temporary files', t => {
  const file = settingsFile(t)
  const store = new UpdaterSettingsStore(file, '0.1.0')
  store.save('dev')
  assert.equal(store.channel, 'dev')
  assert.equal(new UpdaterSettingsStore(file, '0.1.0').channel, 'dev')
  store.save('stable')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { channel: 'stable' })
  assert.equal(new UpdaterSettingsStore(file, '0.1.1-dev.4.1').channel, 'stable')
  assert.deepEqual(readdirSync(dirname(file)), ['updater.json'])
})

test('UpdaterSettingsStore falls back on corruption and recovers on save', t => {
  const file = settingsFile(t)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, '{broken')
  const store = new UpdaterSettingsStore(file, '0.1.1-dev.4.1')
  assert.equal(store.channel, 'dev')
  assert.equal(store.corrupted, true)
  store.save('stable')
  assert.equal(store.channel, 'stable')
  assert.equal(store.corrupted, false)
  const reloaded = new UpdaterSettingsStore(file, '0.1.1-dev.4.1')
  assert.equal(reloaded.channel, 'stable')
  assert.equal(reloaded.corrupted, false)
})

test('AppUpdateService disables updates outside packaged Windows', async t => {
  for (const [options, phase] of [
    [{ isPackaged: false }, 'development'],
    [{ platform: 'linux' }, 'unsupported'],
  ]) {
    const { service, updater } = createService(t, options)
    assert.equal(service.status().phase, phase)
    assert.equal((await service.check()).phase, phase)
    assert.deepEqual(updater.calls, [])
  }
})

test('AppUpdateService configures Windows updates and disarms a download on channel switch', async t => {
  const phases = []
  const { service, updater } = createService(t, {
    currentVersion: '0.1.0-dev.4.1',
    onChange: ({ phase }) => {
      if (phase !== phases.at(-1)) phases.push(phase)
    },
  })
  assert.equal(updater.autoDownload, false)
  assert.equal(updater.autoInstallOnAppQuit, false)
  assert.equal(updater.disableWebInstaller, true)
  assert.equal(service.status().phase, 'idle')
  phases.push(service.status().phase)

  const checking = service.check()
  assert.equal(service.status().phase, 'checking')
  const duringCheck = service.setChannel('stable')
  assert.equal(duringCheck.channel, 'dev')
  assert.ok(duringCheck.message)
  const available = await checking
  assert.equal(available.phase, 'available')
  assert.equal(available.availableVersion, '0.1.1-dev.5.1')
  assert.deepEqual(updater.calls, [
    ['setFeedURL', {
      provider: 'generic', url: DEV_FEED_URL, channel: 'dev', useMultipleRangeRequest: false,
    }],
    ['channel', 'dev'],
    ['allowDowngrade', true],
    ['allowPrerelease', true],
    ['allowDowngrade', false],
    ['checkForUpdates'],
  ])
  assert.equal(updater.allowDowngrade, false)

  const downloading = service.download()
  assert.equal(service.status().phase, 'downloading')
  const duringDownload = service.setChannel('stable')
  assert.equal(duringDownload.channel, 'dev')
  assert.ok(duringDownload.message)
  const downloaded = await downloading
  assert.equal(downloaded.phase, 'downloaded')
  assert.equal(downloaded.downloadedVersion, '0.1.1-dev.5.1')
  assert.equal(downloaded.progressPercent, 100)
  assert.deepEqual(phases, ['idle', 'checking', 'available', 'downloading', 'downloaded'])

  const switched = service.setChannel('stable')
  assert.equal(switched.channel, 'stable')
  assert.equal(switched.phase, 'idle')
  assert.equal(switched.downloadedVersion, null)
  assert.equal(switched.availableVersion, null)
  assert.equal(service.install().ok, false)
})

test('AppUpdateService configures the stable feed and only enables downgrade from dev', async t => {
  for (const [currentVersion, allowDowngrade] of [
    ['0.1.0', false],
    ['0.1.2-dev.4.1', true],
  ]) {
    const { service, updater } = createService(t, { currentVersion })
    service.setChannel('stable')
    updater.updateInfo = candidate('0.1.1')
    assert.equal((await service.check()).phase, 'available')
    assert.deepEqual(updater.calls, [
      ['setFeedURL', {
        provider: 'generic', url: STABLE_FEED_URL, channel: 'latest', useMultipleRangeRequest: false,
      }],
      ['channel', 'latest'],
      ['allowDowngrade', true],
      ['allowPrerelease', false],
      ['allowDowngrade', allowDowngrade],
      ['checkForUpdates'],
    ])
    assert.equal(updater.allowPrerelease, false)
    assert.equal(updater.allowDowngrade, allowDowngrade)
  }
})

test('AppUpdateService blocks installation while recording and commits before quitting', async t => {
  let blocker = '正在录制，请先停止录制。'
  const { service, updater } = createService(t, {
    canInstall: () => blocker,
    onCommitInstall: () => updater.calls.push(['onCommitInstall']),
  })
  service.setChannel('dev')
  assert.equal((await service.check()).phase, 'available')
  assert.equal((await service.download()).phase, 'downloaded')
  updater.calls.length = 0

  assert.deepEqual(service.install('0.1.1-dev.5.1', 'stable'), {
    ok: false, message: '待安装的更新版本已变化，请确认界面上的最新版本后再安装。',
  })
  assert.deepEqual(service.install('0.1.1-dev.4.1', 'dev'), {
    ok: false, message: '待安装的更新版本已变化，请确认界面上的最新版本后再安装。',
  })

  assert.deepEqual(service.install('0.1.1-dev.5.1', 'dev'), { ok: false, message: blocker })
  await nextImmediate()
  assert.equal(service.status().phase, 'downloaded')
  assert.deepEqual(updater.calls, [])

  blocker = null
  assert.deepEqual(service.install('0.1.1-dev.5.1', 'dev'), { ok: true })
  assert.equal(service.status().phase, 'installing')
  assert.deepEqual(updater.calls, [['onCommitInstall']])
  await nextImmediate()
  assert.deepEqual(updater.calls, [['onCommitInstall'], ['quitAndInstall', false, true]])
})

test('AppUpdateService.checkOnStartup runs at most once and respects autoCheck / manual check', async t => {
  const { service, updater } = createService(t, { currentVersion: '0.1.0-dev.4.1' })
  const first = await service.checkOnStartup()
  assert.equal(first.phase, 'available')
  assert.equal(first.checkSource, 'startup')
  assert.equal(first.availableVersion, '0.1.1-dev.5.1')
  const callCountAfterFirst = updater.calls.length
  assert.ok(callCountAfterFirst > 0)

  // Calling checkOnStartup again (even after switching channels) must not re-fire automatically.
  const switched = service.setChannel('stable')
  assert.equal(switched.checkSource, undefined)
  updater.updateInfo = candidate('0.1.1')
  const second = await service.checkOnStartup()
  assert.equal(second.phase, 'idle')
  assert.equal(updater.calls.length, callCountAfterFirst)

  // Manual check sets checkSource to 'manual'.
  const manual = await service.check()
  assert.equal(manual.phase, 'available')
  assert.equal(manual.checkSource, 'manual')

  // Disabled via autoCheck: false (e.g. EAR_DISABLE_STARTUP_UPDATE_CHECK=1).
  const disabled = createService(t, { currentVersion: '0.1.0-dev.4.1', autoCheck: false })
  assert.equal((await disabled.service.checkOnStartup()).phase, 'idle')
  assert.deepEqual(disabled.updater.calls, [])

  // Already checked manually before startup trigger fires.
  const prechecked = createService(t, { currentVersion: '0.1.0-dev.4.1' })
  prechecked.updater.updateInfo = candidate('0.1.0-dev.4.1')
  assert.equal((await prechecked.service.check()).phase, 'not-available')
  const manualCalls = prechecked.updater.calls.length
  assert.equal((await prechecked.service.checkOnStartup()).phase, 'not-available')
  assert.equal(prechecked.updater.calls.length, manualCalls)
})

test('update prompt dialog state machine prompts on startup updates and stays silent on manual checks & background errors', async () => {
  const {
    acceptUpdatePrompt,
    beginRetryUpdatePrompt,
    dismissUpdatePrompt,
    initialUpdatePromptMemory,
    reconcileUpdatePromptMemory,
    shouldShowUpdatePrompt,
  } = await import('../dist/shared/updater.js')

  const baseStatus = {
    revision: 1,
    currentVersion: '0.1.1-dev.5.1',
    channel: 'dev',
    defaultChannel: 'dev',
    phase: 'idle',
    checkSource: 'startup',
    availableVersion: null,
    downloadedVersion: null,
    progressPercent: null,
    transferredBytes: null,
    totalBytes: null,
    checkedAtMs: null,
    message: null,
  }

  let memory = initialUpdatePromptMemory()

  // Silent during startup idle, checking, not-available, and background network error.
  for (const phase of ['development', 'unsupported', 'idle', 'checking', 'not-available', 'error']) {
    assert.equal(shouldShowUpdatePrompt({ ...baseStatus, phase, message: 'err' }, memory), false, phase)
  }

  // Available update from startup check triggers prompt, while manual check from Settings does not ambush with a modal.
  const availableV6 = { ...baseStatus, phase: 'available', availableVersion: '0.1.1-dev.6.1' }
  assert.equal(shouldShowUpdatePrompt(availableV6, memory), true)
  assert.equal(shouldShowUpdatePrompt({ ...availableV6, checkSource: 'manual' }, memory), false)

  // Dismissing ("暂不更新") remembers multiple dismissed versions across channel switches, while newer v7 still prompts.
  let dismissed = dismissUpdatePrompt(availableV6, memory)
  const stableV2 = { ...baseStatus, channel: 'stable', phase: 'available', availableVersion: '0.1.2' }
  assert.equal(shouldShowUpdatePrompt(stableV2, dismissed), true)
  dismissed = dismissUpdatePrompt(stableV2, dismissed)
  assert.equal(shouldShowUpdatePrompt(availableV6, dismissed), false)
  assert.equal(shouldShowUpdatePrompt(stableV2, dismissed), false)

  const availableV7 = { ...baseStatus, phase: 'available', availableVersion: '0.1.1-dev.7.1' }
  assert.equal(shouldShowUpdatePrompt(availableV7, dismissed), true)

  // Accepting ("立即更新") keeps modal open through downloading -> downloaded -> installing.
  memory = acceptUpdatePrompt(availableV7, dismissed)
  const downloadingV7 = { ...availableV7, phase: 'downloading', progressPercent: 42 }
  assert.equal(shouldShowUpdatePrompt(downloadingV7, memory), true)

  // Clicking "后台下载" hides downloading progress AND suppresses background download errors, then re-prompts once downloaded.
  memory = dismissUpdatePrompt(downloadingV7, memory)
  assert.equal(shouldShowUpdatePrompt(downloadingV7, memory), false)
  assert.equal(shouldShowUpdatePrompt({ ...baseStatus, phase: 'error', message: '后台断网' }, memory), false)
  const downloadedV7 = {
    ...downloadingV7,
    phase: 'downloaded',
    downloadedVersion: '0.1.1-dev.7.1',
    progressPercent: 100,
  }
  assert.equal(shouldShowUpdatePrompt(downloadedV7, memory, { suppressDownloadedAutoOpen: true }), true)

  // Dismissing downloaded ("稍后重启") hides it.
  const deferredInstall = dismissUpdatePrompt(downloadedV7, memory)
  assert.equal(shouldShowUpdatePrompt(downloadedV7, deferredInstall), false)

  // Unrelated newer target invalidates stale activeFlowKey so an unrelated error does not pop a modal.
  const staleFlow = acceptUpdatePrompt(availableV6, initialUpdatePromptMemory())
  const reconciledNewTarget = reconcileUpdatePromptMemory(availableV7, staleFlow)
  assert.equal(reconciledNewTarget.activeFlowKey, null)
  assert.equal(shouldShowUpdatePrompt({ ...baseStatus, phase: 'error' }, reconciledNewTarget), false)

  // Active foreground download failure surfaces error and allows retry; closing during retry keeps result closed.
  const activeMem = acceptUpdatePrompt(availableV7, initialUpdatePromptMemory())
  const failedDownload = { ...baseStatus, phase: 'error', message: '网络中断' }
  assert.equal(shouldShowUpdatePrompt(failedDownload, activeMem), true)
  const retrying = beginRetryUpdatePrompt(activeMem)
  const checkingRetry = { ...baseStatus, phase: 'checking', checkSource: 'manual' }
  assert.equal(shouldShowUpdatePrompt(checkingRetry, retrying), true)
  const closedDuringRetry = dismissUpdatePrompt(checkingRetry, retrying)
  assert.equal(shouldShowUpdatePrompt({ ...availableV7, checkSource: 'manual' }, closedDuringRetry), false)

  // If user keeps retry modal open, retry finding available shows modal, and up-to-date closes cleanly.
  const retryFound = reconcileUpdatePromptMemory({ ...availableV7, checkSource: 'manual' }, retrying)
  assert.equal(shouldShowUpdatePrompt({ ...availableV7, checkSource: 'manual' }, retryFound), true)
  const upToDate = { ...baseStatus, phase: 'not-available', checkSource: 'manual' }
  memory = reconcileUpdatePromptMemory(upToDate, retrying)
  assert.equal(memory.activeFlowKey, null)
  assert.equal(shouldShowUpdatePrompt(upToDate, memory), false)
})
