import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import type { UpdateChannel, UpdateCheckSource, UpdatePhase, UpdateStatus } from '../shared/updater.js'

const require = createRequire(import.meta.url)

export const STABLE_FEED_URL = 'https://github.com/Echo-As-Record/EAR-Desktop/releases/latest/download'
export const DEV_FEED_URL = 'https://github.com/Echo-As-Record/EAR-Desktop/releases/download/dev-latest'

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-dev\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?)?$/

export interface ReleaseVersion {
  raw: string
  major: bigint
  minor: bigint
  patch: bigint
  isDev: boolean
  devRun: bigint | null
  devAttempt: bigint | null
}

export function parseReleaseVersion(value: string): ReleaseVersion | null {
  const match = versionPattern.exec(value)
  if (!match || match[0] !== value) return null
  return {
    raw: value,
    major: BigInt(match[1]!),
    minor: BigInt(match[2]!),
    patch: BigInt(match[3]!),
    isDev: match[4] !== undefined,
    devRun: match[4] === undefined ? null : BigInt(match[4]),
    devAttempt: match[5] === undefined ? null : BigInt(match[5]),
  }
}

function compareNumber(a: bigint | null, b: bigint | null): -1 | 0 | 1 {
  if (a === b) return 0
  if (a === null) return -1
  if (b === null) return 1
  return a < b ? -1 : 1
}

export function compareReleaseVersions(a: ReleaseVersion, b: ReleaseVersion): -1 | 0 | 1 {
  return compareNumber(a.major, b.major)
    || compareNumber(a.minor, b.minor)
    || compareNumber(a.patch, b.patch)
    || (a.isDev !== b.isDev ? (a.isDev ? -1 : 1) : 0)
    || compareNumber(a.devRun, b.devRun)
    || compareNumber(a.devAttempt, b.devAttempt)
}

export interface CandidateFileInfo {
  url?: unknown
  sha512?: unknown
  size?: unknown
  packageInfo?: unknown
}

export interface CandidateInfo {
  version?: unknown
  path?: unknown
  sha512?: unknown
  files?: CandidateFileInfo[]
}

const sha512Pattern = /^[A-Za-z0-9+/]{86}==$/

export function isEligibleCandidate(
  currentVersion: string,
  channel: UpdateChannel,
  info: CandidateInfo,
): { ok: true; version: string } | { ok: false; reason: string } {
  const current = parseReleaseVersion(currentVersion)
  const candidate = typeof info?.version === 'string' ? parseReleaseVersion(info.version) : null
  if (!current || !candidate) return { ok: false, reason: 'invalid-version' }
  if (candidate.isDev !== (channel === 'dev')) return { ok: false, reason: 'wrong-channel' }

  const expectedInstaller = `EAR-Desktop-Setup-${candidate.raw}-x64.exe`
  const file = Array.isArray(info.files) && info.files.length === 1 ? info.files[0] : null
  if (!file || file.url !== expectedInstaller
    || typeof file.sha512 !== 'string' || !sha512Pattern.test(file.sha512)
    || typeof file.size !== 'number' || !Number.isSafeInteger(file.size) || file.size <= 0
    || file.packageInfo != null
    || (info.path !== undefined && info.path !== expectedInstaller)
    || (info.sha512 !== undefined && info.sha512 !== file.sha512)) {
    return { ok: false, reason: 'invalid-asset' }
  }

  const order = compareReleaseVersions(candidate, current)
  if (order <= 0 && !(order < 0 && channel === 'stable' && current.isDev)) {
    return { ok: false, reason: 'not-newer' }
  }
  return { ok: true, version: candidate.raw }
}

function isChannel(value: unknown): value is UpdateChannel {
  return value === 'stable' || value === 'dev'
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === 'object' && 'code' in error
    ? error.code : undefined
}

export class UpdaterSettingsStore {
  readonly defaultChannel: UpdateChannel
  private selected: UpdateChannel
  private invalid = false

  constructor(private readonly file: string, currentVersion: string) {
    this.defaultChannel = currentVersion.includes('-dev.') ? 'dev' : 'stable'
    this.selected = this.defaultChannel
    try {
      const data: unknown = JSON.parse(readFileSync(file, 'utf8'))
      if (data === null || typeof data !== 'object' || Array.isArray(data) || !('channel' in data)
        || !isChannel(data.channel)) {
        this.invalid = true
      } else {
        this.selected = data.channel
      }
    } catch (error) {
      this.invalid = errorCode(error) !== 'ENOENT'
    }
  }

  get channel(): UpdateChannel { return this.selected }
  get corrupted(): boolean { return this.invalid }

  save(channel: UpdateChannel): void {
    if (!isChannel(channel)) throw new TypeError('Invalid update channel')
    const temporary = `${this.file}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      writeFileSync(temporary, JSON.stringify({ channel }), {
        flag: 'wx', mode: 0o600, flush: true,
      })
      renameSync(temporary, this.file)
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') {
        try { unlinkSync(temporary) } catch { /* No temporary file to remove. */ }
      }
      throw error
    }
    this.selected = channel
    this.invalid = false
  }
}

export interface UpdaterDriver {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  disableWebInstaller: boolean
  allowPrerelease: boolean
  allowDowngrade: boolean
  channel: string | null
  setFeedURL(options: {
    provider: 'generic'
    url: string
    channel: string
    useMultipleRangeRequest: boolean
  }): void
  checkForUpdates(): Promise<{
    updateInfo?: CandidateInfo
    isUpdateAvailable?: boolean
  } | null>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(isSilent: boolean, isForceRunAfter: boolean): void
  on(event: 'download-progress', listener: (info: {
    percent: number
    transferred: number
    total: number
  }) => void): unknown
  on(event: 'update-downloaded', listener: (info: { version: string }) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}

interface AppUpdateOptions {
  settingsFile: string
  currentVersion: string
  isPackaged: boolean
  autoCheck?: boolean
  platform?: NodeJS.Platform
  updater?: UpdaterDriver
  canInstall?: () => string | null
  onCommitInstall?: () => void
  onChange?: (status: UpdateStatus) => void
}

const clearedUpdate = {
  availableVersion: null,
  downloadedVersion: null,
  progressPercent: null,
  transferredBytes: null,
  totalBytes: null,
} as const

const busyMessage = '正在检查或下载更新，请稍后再切换更新通道。'
const installError = '无法启动更新安装程序，请重新检查并下载更新。'

function requestMessage(error: unknown): string {
  const code = errorCode(error)
  const status = error !== null && typeof error === 'object' && 'statusCode' in error
    ? error.statusCode : undefined
  if (code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' || code === 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND'
    || code === 'HTTP_ERROR_404' || status === 404
    || (error instanceof Error && /\b404\b/.test(error.message))) {
    return '当前通道暂未发布可用更新包。'
  }
  return '检查或下载更新失败，请检查网络连接后重试。'
}

export class AppUpdateService {
  private readonly settings: UpdaterSettingsStore
  private readonly updater: UpdaterDriver | undefined
  private state: UpdateStatus
  private checking: Promise<UpdateStatus> | undefined
  private downloading: Promise<UpdateStatus> | undefined
  private downloadedEventVersion: string | null = null
  private startupChecked = false

  constructor(private readonly options: AppUpdateOptions) {
    this.settings = new UpdaterSettingsStore(options.settingsFile, options.currentVersion)
    const phase: UpdatePhase = !options.isPackaged ? 'development'
      : (options.platform ?? process.platform) !== 'win32' ? 'unsupported' : 'idle'
    this.state = {
      revision: 1,
      currentVersion: options.currentVersion,
      channel: this.settings.channel,
      defaultChannel: this.settings.defaultChannel,
      phase,
      ...clearedUpdate,
      checkedAtMs: null,
      message: null,
      ...(this.settings.corrupted ? { corrupted: true } : {}),
    }
    if (phase !== 'idle') return

    this.updater = options.updater ?? (require('electron-updater') as { autoUpdater: UpdaterDriver }).autoUpdater
    this.updater.autoDownload = false
    this.updater.autoInstallOnAppQuit = false
    this.updater.disableWebInstaller = true
    this.updater.on('download-progress', ({ percent, transferred, total }) => {
      if (this.state.phase !== 'downloading') return
      this.change({
        progressPercent: Number.isFinite(percent) ? Math.min(100, Math.max(0, percent)) : null,
        transferredBytes: Number.isFinite(transferred) && transferred >= 0 ? transferred : null,
        totalBytes: Number.isFinite(total) && total >= 0 ? total : null,
      })
    })
    this.updater.on('update-downloaded', ({ version }) => {
      if (this.state.phase === 'downloading' && version === this.state.availableVersion) {
        this.downloadedEventVersion = version
      }
    })
    this.updater.on('error', () => {
      if (this.state.phase === 'installing') this.fail(installError)
    })
  }

  status(): UpdateStatus { return { ...this.state } }

  private change(patch: Partial<UpdateStatus>): UpdateStatus {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 }
    if (!this.state.corrupted) delete this.state.corrupted
    if (!this.state.checkSource) delete this.state.checkSource
    this.options.onChange?.(this.status())
    return this.status()
  }

  private fail(message: string, patch: Partial<UpdateStatus> = {}): UpdateStatus {
    return this.change({ ...clearedUpdate, phase: 'error', message, ...patch })
  }

  setChannel(channel: unknown): UpdateStatus {
    if (!isChannel(channel)) return this.change({ message: '更新通道无效。' })
    if (this.checking || this.downloading || this.state.phase === 'installing') {
      return this.change({ message: busyMessage })
    }
    const changed = channel !== this.state.channel
    if (!changed && !this.settings.corrupted) return this.status()
    try {
      this.settings.save(channel)
    } catch {
      return this.change({ message: '无法保存更新通道，请稍后重试。' })
    }
    return this.change({
      channel,
      corrupted: false,
      message: null,
      ...(changed ? {
        ...clearedUpdate,
        checkSource: undefined,
        phase: this.updater ? 'idle' : this.state.phase,
        checkedAtMs: null,
      } : {}),
    })
  }

  checkOnStartup(): Promise<UpdateStatus> {
    if (this.startupChecked) return Promise.resolve(this.status())
    this.startupChecked = true
    if (this.options.autoCheck === false || !this.updater
      || this.state.phase !== 'idle' || this.state.checkedAtMs !== null) {
      return Promise.resolve(this.status())
    }
    return this.check('startup')
  }

  check(source: UpdateCheckSource = 'manual'): Promise<UpdateStatus> {
    if (this.checking) return this.checking
    const updater = this.updater
    if (!updater || this.downloading || this.state.phase === 'installing') {
      return Promise.resolve(this.status())
    }

    const channel = this.state.channel
    const currentVersion = this.state.currentVersion
    this.checking = Promise.resolve().then(async () => {
      try {
        const feedChannel = channel === 'dev' ? 'dev' : 'latest'
        updater.setFeedURL({
          provider: 'generic',
          url: channel === 'dev' ? DEV_FEED_URL : STABLE_FEED_URL,
          channel: feedChannel,
          useMultipleRangeRequest: false,
        })
        updater.channel = feedChannel
        updater.allowPrerelease = channel === 'dev'
        updater.allowDowngrade = channel === 'stable' && currentVersion.includes('-dev.')

        const result = await updater.checkForUpdates()
        const checkedAtMs = Date.now()
        const info = result?.updateInfo
        if (!info) return this.change({ phase: 'not-available', checkedAtMs, message: null })

        const candidate = isEligibleCandidate(currentVersion, channel, info)
        if (!candidate.ok) {
          if (candidate.reason === 'not-newer'
            || (candidate.reason === 'wrong-channel' && info.version === currentVersion)) {
            return this.change({ phase: 'not-available', checkedAtMs, message: null })
          }
          const message = candidate.reason === 'wrong-channel' ? '发布版本与所选更新通道不匹配。'
            : candidate.reason === 'invalid-asset' ? '更新包文件名或发布清单无效。'
              : '应用版本或发布版本格式无效。'
          return this.fail(message, { checkedAtMs })
        }
        if (result?.isUpdateAvailable === false) {
          return this.fail('更新程序未接受此发布版本，无法下载更新。', { checkedAtMs })
        }
        return this.change({
          phase: 'available', availableVersion: candidate.version, checkedAtMs, message: null,
        })
      } catch (error) {
        return this.fail(requestMessage(error), { checkedAtMs: Date.now() })
      }
    }).finally(() => { this.checking = undefined })

    this.change({ ...clearedUpdate, phase: 'checking', checkSource: source, message: null })
    return this.checking
  }

  download(expectedVersion?: unknown, expectedChannel?: unknown): Promise<UpdateStatus> {
    if (this.downloading) return this.downloading
    const updater = this.updater
    const version = this.state.availableVersion
    if (!updater || this.checking || this.state.phase !== 'available' || version === null) {
      return Promise.resolve(this.status())
    }
    if ((expectedVersion !== undefined && expectedVersion !== version)
      || (expectedChannel !== undefined && expectedChannel !== this.state.channel)) {
      return Promise.resolve(this.change({ message: '更新状态已变化，请核对当前通道与版本后重试。' }))
    }

    this.downloadedEventVersion = null
    this.downloading = Promise.resolve().then(async () => {
      try {
        await updater.downloadUpdate()
        if (this.downloadedEventVersion !== version) {
          return this.fail('下载结果与所选更新版本不匹配，请重新检查更新。')
        }
        return this.change({
          phase: 'downloaded', downloadedVersion: version, progressPercent: 100, message: null,
        })
      } catch (error) {
        return this.fail(requestMessage(error))
      }
    }).finally(() => {
      this.downloadedEventVersion = null
      this.downloading = undefined
    })

    this.change({ phase: 'downloading', progressPercent: 0, message: null })
    return this.downloading
  }

  install(expectedVersion?: unknown, expectedChannel?: unknown): { ok: true } | { ok: false; message: string } {
    const updater = this.updater
    if (!updater || this.state.phase !== 'downloaded' || this.state.downloadedVersion === null) {
      return { ok: false, message: '请先下载完成后再安装更新。' }
    }
    if ((expectedVersion !== undefined && expectedVersion !== this.state.downloadedVersion)
      || (expectedChannel !== undefined && expectedChannel !== this.state.channel)) {
      return { ok: false, message: '待安装的更新版本已变化，请确认界面上的最新版本后再安装。' }
    }
    let blocker: string | null
    try {
      blocker = this.options.canInstall?.() ?? null
    } catch {
      blocker = '无法确认录制或上传状态，请稍后重试。'
    }
    if (blocker !== null) return { ok: false, message: blocker }

    this.change({ phase: 'installing', message: null })
    try {
      this.options.onCommitInstall?.()
    } catch {
      this.fail(installError)
      return { ok: false, message: installError }
    }
    setImmediate(() => {
      try {
        updater.quitAndInstall(false, true)
      } catch {
        this.fail(installError)
      }
    })
    return { ok: true }
  }
}
