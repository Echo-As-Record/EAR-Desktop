import { useEffect, useState } from 'react'
import type { UpdatePhase, UpdateStatus, UpdaterBridge } from '../shared/updater.js'

declare global {
  interface Window {
    earUpdater: UpdaterBridge
  }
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

export function UpdateSettingsPanel({ offline }: { offline: boolean }) {
  const [status, setStatus] = useState<UpdateStatus | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string | null>(null)

  function accept(next: UpdateStatus) {
    setStatus(previous => previous && previous.revision > next.revision ? previous : next)
  }

  useEffect(() => {
    if (offline) return
    let live = true
    const receive = (next: UpdateStatus) => { if (live) accept(next) }
    const unsubscribe = window.earUpdater.onChanged(receive)
    void window.earUpdater.status().then(receive, () => {
      if (live) setError('无法读取更新状态。')
    })
    return () => {
      live = false
      unsubscribe()
    }
  }, [offline])

  async function run(action: () => Promise<void>) {
    setPending(true)
    setError(null)
    try {
      await action()
    } catch {
      setError('无法执行更新操作，请稍后重试。')
    } finally {
      setPending(false)
    }
  }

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
              void run(async () => {
                const result = await window.earUpdater.install(targetVersion, targetChannel)
                if (!result.ok) setError(result.message)
              })
            }}>
            重启并安装 v{status.downloadedVersion}
          </button>}
        </div>
      </>}
    </div>
  </section>
}
