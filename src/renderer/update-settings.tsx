import { useCallback, useEffect, useId, useRef, useState } from 'react'
import {
  acceptUpdatePrompt,
  beginRetryUpdatePrompt,
  dismissUpdatePrompt,
  initialUpdatePromptMemory,
  reconcileUpdatePromptMemory,
  shouldShowUpdatePrompt,
  type UpdateChannel,
  type UpdatePhase,
  type UpdatePromptMemory,
  type UpdateStatus,
  type UpdaterBridge,
} from '../shared/updater.js'
import { Icon } from './icon.js'

declare global {
  interface Window {
    earUpdater: UpdaterBridge
  }
}

const promptStorageKey = 'ear-desktop:update-prompt:v1'

const channelText: Record<UpdateChannel, string> = {
  stable: '稳定版',
  dev: '开发预览版',
}

const phaseText: Record<UpdatePhase, string> = {
  unsupported: '当前平台暂未启用内置自动更新。',
  development: '当前为源码开发运行模式，打包安装版支持自动差分更新。',
  idle: '尚未检查所选通道的更新。',
  checking: '正在检查更新…',
  available: '发现新版本，可按需下载更新。',
  'not-available': '当前已是所选通道的最新版本。',
  downloading: '正在下载更新…',
  downloaded: '更新已下载就绪，点击重启即可完成覆盖升级（本机录音与设置将保留）。',
  installing: '正在启动更新安装程序…',
  error: '检查或下载更新未成功。',
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function readSessionPromptMemory(): UpdatePromptMemory {
  const empty = initialUpdatePromptMemory()
  try {
    const data: unknown = JSON.parse(window.sessionStorage.getItem(promptStorageKey) ?? 'null')
    if (!data || typeof data !== 'object') return empty
    const record = data as Record<string, unknown>
    return {
      ...empty,
      dismissedAvailableKeys: stringArray(record.dismissedAvailableKeys),
      dismissedDownloadedKeys: stringArray(record.dismissedDownloadedKeys),
    }
  } catch {
    return empty
  }
}

function useUpdateStatus(offline: boolean) {
  const [status, setStatus] = useState<UpdateStatus | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)

  const accept = useCallback((next: UpdateStatus) => {
    setLoadError(null)
    setStatus(previous => previous && previous.revision > next.revision ? previous : next)
  }, [])

  useEffect(() => {
    if (offline) return
    if (!window.earUpdater) {
      setLoadError('更新服务不可用。')
      return
    }
    let live = true
    let received = false
    const receive = (next: UpdateStatus) => {
      if (!live) return
      received = true
      accept(next)
    }
    const unsubscribe = window.earUpdater.onChanged(receive)
    void window.earUpdater.status().then(receive, () => {
      if (live && !received) setLoadError('无法读取更新状态。')
    })
    return () => {
      live = false
      unsubscribe()
    }
  }, [offline, accept])

  return { status, accept, loadError }
}

export function UpdatePromptDialog({
  offline,
  suppressDownloadedAutoOpen = false,
  onOpenChange,
}: {
  offline: boolean
  suppressDownloadedAutoOpen?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const { status, accept } = useUpdateStatus(offline)
  const [memory, setMemory] = useState(readSessionPromptMemory)
  const [pending, setPending] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const requestId = useRef(0)

  useEffect(() => {
    setMemory(previous => reconcileUpdatePromptMemory(status, previous))
  }, [status])

  useEffect(() => {
    try {
      window.sessionStorage.setItem(promptStorageKey, JSON.stringify({
        dismissedAvailableKeys: memory.dismissedAvailableKeys,
        dismissedDownloadedKeys: memory.dismissedDownloadedKeys,
      }))
    } catch {
      // Session storage may be unavailable in restricted contexts.
    }
  }, [memory.dismissedAvailableKeys, memory.dismissedDownloadedKeys])

  useEffect(() => {
    setActionError(null)
  }, [status?.phase, status?.channel, status?.availableVersion, status?.downloadedVersion])

  const visible = !offline && shouldShowUpdatePrompt(status, memory, { suppressDownloadedAutoOpen })
  const onOpenChangeRef = useRef(onOpenChange)
  onOpenChangeRef.current = onOpenChange
  const wasVisibleRef = useRef(false)

  useEffect(() => {
    if (wasVisibleRef.current !== visible) {
      wasVisibleRef.current = visible
      onOpenChangeRef.current?.(visible)
    }
  }, [visible])

  useEffect(() => () => {
    if (wasVisibleRef.current) {
      wasVisibleRef.current = false
      onOpenChangeRef.current?.(false)
    }
  }, [])

  if (!visible || !status) return null

  async function run(action: (isCurrent: () => boolean) => Promise<void>) {
    const id = ++requestId.current
    const isCurrent = () => id === requestId.current
    setPending(true)
    setActionError(null)
    try {
      await action(isCurrent)
    } catch {
      if (isCurrent()) setActionError('无法执行更新操作，请稍后重试。')
    } finally {
      if (isCurrent()) setPending(false)
    }
  }

  function canDismissNow(): boolean {
    if (!status || status.phase === 'installing') return false
    if (pending && status.phase !== 'downloading' && status.phase !== 'checking') return false
    return true
  }

  function dismiss() {
    if (!canDismissNow()) return
    requestId.current += 1
    setPending(false)
    setActionError(null)
    setMemory(previous => dismissUpdatePrompt(status, previous))
  }

  function startDownload() {
    if (!status?.availableVersion) return
    const targetVersion = status.availableVersion
    const targetChannel = status.channel
    setMemory(previous => acceptUpdatePrompt(status, previous))
    void run(async () => accept(await window.earUpdater.download(targetVersion, targetChannel)))
  }

  function startInstall() {
    if (!status?.downloadedVersion) return
    const targetVersion = status.downloadedVersion
    const targetChannel = status.channel
    setMemory(previous => acceptUpdatePrompt(status, previous))
    void run(async isCurrent => {
      const result = await window.earUpdater.install(targetVersion, targetChannel)
      if (!result.ok && isCurrent()) setActionError(result.message)
    })
  }

  function retryCheck() {
    setMemory(previous => beginRetryUpdatePrompt(previous))
    void run(async () => accept(await window.earUpdater.check()))
  }

  return <UpdatePromptModal
    status={status}
    pending={pending}
    canDismiss={canDismissNow()}
    actionError={actionError}
    onDismiss={dismiss}
    onDownload={startDownload}
    onInstall={startInstall}
    onRetry={retryCheck}
  />
}

function UpdatePromptModal({
  status,
  pending,
  canDismiss,
  actionError,
  onDismiss,
  onDownload,
  onInstall,
  onRetry,
}: {
  status: UpdateStatus
  pending: boolean
  canDismiss: boolean
  actionError: string | null
  onDismiss: () => void
  onDownload: () => void
  onInstall: () => void
  onRetry: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const headingId = useId()
  const descriptionId = useId()

  useEffect(() => {
    const element = dialog.current
    if (element && !element.open) {
      element.showModal()
      element.querySelector<HTMLElement>('[data-initial-focus]')?.focus()
    }
    return () => {
      if (element?.open) element.close()
    }
  }, [])

  useEffect(() => {
    const element = dialog.current
    if (!element?.open) return
    const active = document.activeElement
    if (!active || active === element || !element.contains(active)) {
      const target = element.querySelector<HTMLElement>('[data-initial-focus]')
        ?? element.querySelector<HTMLElement>('h2')
      target?.focus()
    }
  }, [status.phase])

  const { phase } = status
  const installing = phase === 'installing'
  const busy = pending || phase === 'checking' || phase === 'downloading' || installing
  const title = phase === 'available' && status.availableVersion ? `发现新版本 v${status.availableVersion}`
    : phase === 'downloading' ? `正在下载更新${status.availableVersion ? ` v${status.availableVersion}` : ''}`
      : phase === 'downloaded' && status.downloadedVersion ? `更新已下载就绪 v${status.downloadedVersion}`
        : installing ? '正在安装更新…'
          : phase === 'checking' ? '正在检查更新…'
            : '更新未完成'

  return <dialog
    ref={dialog}
    className="app-organizer-dialog update-prompt-dialog"
    aria-labelledby={headingId}
    aria-describedby={descriptionId}
    onCancel={event => {
      event.preventDefault()
      if (canDismiss) onDismiss()
    }}
  >
    <div className="sr-only" role="status" aria-live="polite">{title}</div>
    <header>
      <h2 id={headingId} tabIndex={-1}>{title}</h2>
      {!installing && <button type="button" className="app-nav-action"
        disabled={!canDismiss}
        aria-label={phase === 'downloading' ? '后台下载' : '关闭'}
        onClick={onDismiss}><Icon name="close" /></button>}
    </header>

    {phase === 'available' && status.availableVersion && <>
      <p id={descriptionId}>
        检测到 {channelText[status.channel]}通道有新版本 <code>v{status.availableVersion}</code>（当前版本 <code>v{status.currentVersion}</code>）。是否现在下载并更新？
      </p>
      <p className="muted update-prompt-note">覆盖升级将自动保留本机录音、设备配对与登录设置。</p>
      {actionError && <p className="error" role="alert">{actionError}</p>}
      <div className="app-organizer-actions">
        <button type="button" disabled={busy} onClick={onDismiss}>暂不更新</button>
        <button type="button" className="primary" data-initial-focus disabled={busy} onClick={onDownload}>立即更新</button>
      </div>
    </>}

    {phase === 'downloading' && <>
      <p id={descriptionId} className="muted">正在下载新版本安装包，下载完成后将提示你重启安装。</p>
      <div className="update-settings-progress update-prompt-progress" role="status">
        <progress max={100} value={status.progressPercent ?? undefined} aria-label="更新下载进度" />
        {status.progressPercent !== null && <span>{Math.floor(status.progressPercent)}%</span>}
      </div>
      {actionError && <p className="error" role="alert">{actionError}</p>}
      <div className="app-organizer-actions">
        <button type="button" data-initial-focus onClick={onDismiss}>后台下载</button>
      </div>
    </>}

    {phase === 'downloaded' && status.downloadedVersion && <>
      <p id={descriptionId}>
        新版本 <code>v{status.downloadedVersion}</code> 已下载完成，立即重启即可完成覆盖升级（本机录音与设置将保留）。
      </p>
      {actionError && <p className="error" role="alert">{actionError}</p>}
      <div className="app-organizer-actions">
        <button type="button" disabled={busy} onClick={onDismiss}>稍后重启</button>
        <button type="button" className="primary" data-initial-focus disabled={busy} onClick={onInstall}>立即重启并安装</button>
      </div>
    </>}

    {installing && <p id={descriptionId} role="status">正在关闭应用并启动更新安装程序，请稍候…</p>}

    {phase === 'checking' && <>
      <p id={descriptionId} className="muted" role="status">正在连接更新源检查最新版本…</p>
      <div className="app-organizer-actions">
        <button type="button" data-initial-focus onClick={onDismiss}>关闭</button>
      </div>
    </>}

    {phase === 'error' && <>
      <p id={descriptionId} className="error" role="alert">
        {actionError ?? status.message ?? '下载或安装更新未成功，请检查网络连接后重试。'}
      </p>
      <div className="app-organizer-actions">
        <button type="button" disabled={busy} onClick={onDismiss}>关闭</button>
        <button type="button" className="primary" data-initial-focus disabled={busy} onClick={onRetry}>重试</button>
      </div>
    </>}
  </dialog>
}

export function UpdateSettingsPanel({ offline }: { offline: boolean }) {
  const { status, accept, loadError } = useUpdateStatus(offline)
  const [pending, setPending] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const requestId = useRef(0)

  async function run(action: (isCurrent: () => boolean) => Promise<void>) {
    const id = ++requestId.current
    const isCurrent = () => id === requestId.current
    setPending(true)
    setActionError(null)
    try {
      await action(isCurrent)
    } catch {
      if (isCurrent()) setActionError('无法执行更新操作，请稍后重试。')
    } finally {
      if (isCurrent()) setPending(false)
    }
  }

  const error = actionError ?? loadError
  const phase = status?.phase
  const busy = pending || phase === 'checking' || phase === 'downloading' || phase === 'installing'
  const canCheck = phase === 'idle' || phase === 'not-available' || phase === 'error' || phase === 'available'

  return <section className="settings-group update-settings" aria-labelledby="update-settings-heading">
    <h3 id="update-settings-heading">软件版本与更新</h3>
    <div className="network-settings-panel">
      {offline ? <p className="muted">离线预览模式不检查软件更新。</p> : !status ? (
        <p className="muted" role="status">{error ?? '正在读取版本信息…'}</p>
      ) : <>
        <div className="update-settings-fields">
          <div>当前版本 <code>v{status.currentVersion}</code></div>
          <label>
            <span>更新通道</span>
            <select value={status.channel} disabled={busy} onChange={event => {
              const channel = event.currentTarget.value === 'dev' ? 'dev' : 'stable'
              void run(async () => accept(await window.earUpdater.setChannel(channel)))
            }}>
              <option value="stable">稳定版（正式 Release）</option>
              <option value="dev">开发预览版（跟随 dev 每次合入）</option>
            </select>
          </label>
        </div>
        <div role="status">
          <p className="muted">{phaseText[status.phase]}</p>
          {status.message && <p className={status.phase === 'error' ? 'error' : 'muted'}>{status.message}</p>}
          {status.corrupted && <p className="error">更新通道设置无法读取，已回退至默认通道。</p>}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        {phase === 'downloading' && <div className="update-settings-progress">
          <progress max={100} value={status.progressPercent ?? undefined} aria-label="更新下载进度" />
          {status.progressPercent !== null && <span>{Math.floor(status.progressPercent)}%</span>}
        </div>}
        <div className="connection-actions update-settings-actions">
          {canCheck && <button type="button" disabled={busy}
            onClick={() => void run(async () => accept(await window.earUpdater.check()))}>
            检查更新
          </button>}
          {phase === 'available' && status.availableVersion && <button type="button" className="primary" disabled={busy}
            onClick={() => {
              const targetVersion = status.availableVersion!
              const targetChannel = status.channel
              void run(async () => accept(await window.earUpdater.download(targetVersion, targetChannel)))
            }}>
            下载更新 v{status.availableVersion}
          </button>}
          {phase === 'downloaded' && status.downloadedVersion && <button type="button" className="primary" disabled={busy}
            onClick={() => {
              const targetVersion = status.downloadedVersion!
              const targetChannel = status.channel
              void run(async isCurrent => {
                const result = await window.earUpdater.install(targetVersion, targetChannel)
                if (!result.ok && isCurrent()) setActionError(result.message)
              })
            }}>
            重启并安装 v{status.downloadedVersion}
          </button>}
        </div>
      </>}
    </div>
  </section>
}
