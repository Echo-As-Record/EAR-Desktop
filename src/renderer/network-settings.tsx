import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { NetworkMode, NetworkSettings, NetworkUpdate } from '../shared/ear.js'

const options = [
  {
    mode: 'earlink',
    title: '仅 EarLink / 本机模式',
    description: '默认启用 EarLink 设备互联与本机录音，不连接云端 Web 服务。',
  },
  {
    mode: 'ssh',
    title: 'SSH 本机隧道',
    description: '免域名调试，通过本机回环地址连接已转发的服务器 Web API。',
  },
  {
    mode: 'domain',
    title: 'HTTPS 域名 / 公网地址',
    description: '连接配置好 TLS 的正式域名或公网 HTTPS 地址。',
  },
] as const

const saveError = '无法保存网络设置，请稍后重试。'
const sshHint = '仅支持 127.0.0.1 或 [::1] 本机回环地址；请先建立可信 SSH 端口转发再输入账号令牌。'

function draftOrigin(mode: NetworkMode, sshUrl: string, domainUrl: string): string | null {
  if (mode === 'earlink') return null
  const value = (mode === 'ssh' ? sshUrl : domainUrl).trim()
  try {
    return new URL(value).origin
  } catch {
    return value
  }
}

export function NetworkSettingsPanel({ settings, signedIn, offline, onSaved, onOpenEarLink }: {
  settings: NetworkSettings | null
  signedIn: boolean
  offline: boolean
  onSaved: (next: NetworkSettings) => void
  onOpenEarLink: () => void
}) {
  const savedRevision = settings?.revision ?? 0
  const savedMode = settings?.mode ?? 'earlink'
  const savedSshUrl = settings?.sshUrl ?? ''
  const savedDomainUrl = settings?.domainUrl ?? ''
  const [mode, setMode] = useState<NetworkMode>(savedMode)
  const [sshUrl, setSshUrl] = useState(savedSshUrl)
  const [domainUrl, setDomainUrl] = useState(savedDomainUrl)
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const latestRevision = useRef(savedRevision)
  const [error, setError] = useState('')
  const [confirmation, setConfirmation] = useState('')

  useEffect(() => {
    if (savedRevision < latestRevision.current) return
    latestRevision.current = savedRevision
    setMode(savedMode)
    setSshUrl(savedSshUrl)
    setDomainUrl(savedDomainUrl)
  }, [savedRevision, savedMode, savedSshUrl, savedDomainUrl])

  const disabled = offline || settings === null || busy
  const willSignOut = signedIn && settings !== null &&
    draftOrigin(mode, sshUrl, domainUrl) !== settings.activeOrigin

  function clearFeedback() {
    setError('')
    setConfirmation('')
  }

  async function save(update: NetworkUpdate) {
    if (disabled || saving.current) return
    saving.current = true
    setBusy(true)
    clearFeedback()
    try {
      const result = await window.ear.saveNetworkSettings(update)
      if (!result.ok) {
        setError(result.error !== 'invalid_input' || update.reset ? saveError
          : update.mode === 'ssh'
            ? '请输入有效的本机回环地址，例如 http://127.0.0.1:18187。仅支持 127.0.0.1 或 [::1]，不要包含凭据、路径、查询参数或片段。'
            : update.mode === 'domain'
              ? '请输入有效的 HTTPS 服务地址，例如 https://ear.example.org。不要包含凭据、路径、查询参数或片段。'
              : '网络设置无效，请检查后重试。')
        return
      }
      const next = result.value
      if (next.revision >= latestRevision.current) {
        latestRevision.current = next.revision
        setMode(next.mode)
        setSshUrl(next.sshUrl)
        setDomainUrl(next.domainUrl)
        onSaved(next)
        setConfirmation(update.reset ? '已恢复默认网络设置。' : '网络设置已保存。')
      }
    } catch {
      setError(saveError)
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    void save(mode === 'ssh' ? { mode, sshUrl }
      : mode === 'domain' ? { mode, domainUrl }
        : { mode })
  }

  return <section className="settings-group" aria-labelledby="network-settings-heading">
    <h3 id="network-settings-heading" tabIndex={-1}>网络与云端连接</h3>
    <form className="network-settings-panel" onSubmit={submit} noValidate>
      {settings?.corrupted && <p className="error" role="alert">
        无法读取已保存的网络设置，当前已回退到 EarLink / 本机模式。请选择并保存连接方式，或恢复默认设置。
      </p>}
      {offline ? <p className="muted">离线预览中无法修改网络设置。</p>
        : settings === null && <p className="muted" role="status">网络设置暂不可用。</p>}
      <fieldset disabled={disabled}>
        <legend>连接方式</legend>
        {options.map(option => <div className="network-mode-option" key={option.mode}>
          <label>
            <input type="radio" name="network-mode" value={option.mode} checked={mode === option.mode}
              onChange={() => { setMode(option.mode); clearFeedback() }} />
            <span><strong>{option.title}</strong><small className="muted">{option.description}</small></span>
          </label>
          {mode === option.mode && option.mode === 'ssh' && <div className="network-url-input">
            <label htmlFor="network-ssh-url">SSH 本机隧道地址</label>
            <input id="network-ssh-url" type="url" placeholder="http://127.0.0.1:18187"
              autoComplete="off" spellCheck={false} aria-describedby="network-ssh-hint"
              value={sshUrl} onChange={event => { setSshUrl(event.target.value); clearFeedback() }} />
            <small id="network-ssh-hint" className="muted">{sshHint}</small>
          </div>}
          {mode === option.mode && option.mode === 'domain' && <div className="network-url-input">
            <label htmlFor="network-domain-url">HTTPS 服务地址</label>
            <input id="network-domain-url" type="url" placeholder="https://ear.example.org"
              autoComplete="off" spellCheck={false}
              value={domainUrl} onChange={event => { setDomainUrl(event.target.value); clearFeedback() }} />
          </div>}
        </div>)}
      </fieldset>
      <div className="connection-actions">
        <span className="muted">EarLink 传输服务在所有模式下均默认开启。</span>
        <button type="button" onClick={onOpenEarLink}>管理 EarLink 设备与中继</button>
      </div>
      {willSignOut && <p role="status">保存后将退出当前云端登录会话。</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {confirmation && <p role="status">{confirmation}</p>}
      <div className="connection-actions">
        <button type="submit" className="primary" disabled={disabled}>保存网络设置</button>
        <button type="button" disabled={disabled} onClick={() => {
          if (settings) void save({ mode: settings.defaultMode, reset: true })
        }}>恢复默认</button>
      </div>
    </form>
  </section>
}
