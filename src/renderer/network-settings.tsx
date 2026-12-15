import { useEffect, useRef, useState, type FormEvent } from 'react'
import { networkRouteKey, type NetworkMode, type NetworkSettings, type NetworkUpdate } from '../shared/ear.js'
import type { EarLinkStatus } from '../shared/earlink.js'

const options = [
  {
    mode: 'earlink',
    title: '仅 EarLink / 本机模式',
    description: '默认启用本机录音与手机 EarLink 互联接收，不连接云端 Web 服务。',
  },
  {
    mode: 'earlink_cloud',
    title: 'EarLink 云端连接（免域名）',
    description: '通过加密的 EarLink 隧道直连云端服务器，无需公网域名或手动维护 SSH 转发。',
  },
  {
    mode: 'domain',
    title: 'HTTPS 域名 / 公网地址',
    description: '连接配置好 TLS 证书的正式域名或公网 HTTPS 地址。',
  },
  {
    mode: 'ssh',
    title: 'SSH 本机隧道',
    description: '调试模式，通过本机回环地址连接已手动转发的服务器 Web API。',
  },
] as const

const saveError = '无法保存网络设置，请稍后重试。'
const presetDomainOrigin = 'https://vps-hw.hangjuan.cn:20001'
const sshHint = '仅支持 127.0.0.1 或 [::1] 本机回环地址；请先建立可信 SSH 端口转发再输入账号令牌。'
const earLinkCloudHint = '在服务器生成一次性网关配对码（earlink-pair:...）粘贴在此绑定；首次连接前请确保本机与服务器网关均已在中继管理页批准。'

function shortEndpoint(id: string | null): string {
  return id && id.length >= 16 ? `${id.slice(0, 8)}…${id.slice(-8)}` : ''
}

function draftRouteKey(
  mode: NetworkMode,
  sshUrl: string,
  domainUrl: string,
  gatewayOrigin: string | null,
  gatewayId: string | null,
): string {
  if (mode === 'earlink') return networkRouteKey({ mode, activeOrigin: null })
  if (mode === 'earlink_cloud') {
    return networkRouteKey({ mode, activeOrigin: gatewayOrigin, activeGatewayId: gatewayId })
  }
  const value = (mode === 'ssh' ? sshUrl : domainUrl).trim()
  let activeOrigin = value
  try {
    activeOrigin = new URL(value).origin
  } catch { /* Keep raw draft string so invalid drafts still differ from active route. */ }
  return networkRouteKey({ mode, activeOrigin })
}

export function NetworkSettingsPanel({
  settings,
  earLinkStatus,
  signedIn,
  offline,
  onSaved,
  onEarLinkStatus,
  onOpenEarLink,
}: {
  settings: NetworkSettings | null
  earLinkStatus: EarLinkStatus
  signedIn: boolean
  offline: boolean
  onSaved: (next: NetworkSettings) => void
  onEarLinkStatus: (next: EarLinkStatus) => void
  onOpenEarLink: () => void
}) {
  const savedRevision = settings?.revision ?? 0
  const savedMode = settings?.mode ?? 'earlink'
  const savedSshUrl = settings?.sshUrl ?? ''
  const savedDomainUrl = settings?.domainUrl ?? ''
  const [mode, setMode] = useState<NetworkMode>(savedMode)
  const [sshUrl, setSshUrl] = useState(savedSshUrl)
  const [domainUrl, setDomainUrl] = useState(savedDomainUrl)
  const [gatewayInvite, setGatewayInvite] = useState('')
  const [replacingGateway, setReplacingGateway] = useState(false)
  const [busy, setBusy] = useState(false)
  const [gatewayBusy, setGatewayBusy] = useState(false)
  const saving = useRef(false)
  const latestRevision = useRef(savedRevision)
  const lastSavedFields = useRef({ mode: savedMode, sshUrl: savedSshUrl, domainUrl: savedDomainUrl })
  const [error, setError] = useState('')
  const [confirmation, setConfirmation] = useState('')

  useEffect(() => {
    if (savedRevision < latestRevision.current) return
    latestRevision.current = savedRevision
    const prev = lastSavedFields.current
    if (prev.mode !== savedMode || prev.sshUrl !== savedSshUrl || prev.domainUrl !== savedDomainUrl) {
      lastSavedFields.current = { mode: savedMode, sshUrl: savedSshUrl, domainUrl: savedDomainUrl }
      setMode(savedMode)
      setSshUrl(savedSshUrl)
      setDomainUrl(savedDomainUrl)
    }
  }, [savedRevision, savedMode, savedSshUrl, savedDomainUrl])

  const cloudGateway = earLinkStatus.cloudGateway
  const gatewayReady = earLinkStatus.state === 'ready' && cloudGateway?.state === 'ready'
  const gatewayOrigin = gatewayReady ? cloudGateway.localOrigin : null
  const gatewayId = gatewayReady ? cloudGateway.endpointId : null
  const disabled = offline || settings === null || busy || gatewayBusy
  const willSignOut = signedIn && settings !== null &&
    draftRouteKey(mode, sshUrl, domainUrl, gatewayOrigin, gatewayId) !== networkRouteKey(settings)
  const immediateGatewayActionSignsOut = signedIn && settings?.mode === 'earlink_cloud' && gatewayReady

  function clearFeedback() {
    setError('')
    setConfirmation('')
  }

  async function save(update: NetworkUpdate, customConfirmation?: string) {
    if (offline || settings === null || saving.current) return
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
        lastSavedFields.current = { mode: next.mode, sshUrl: next.sshUrl, domainUrl: next.domainUrl }
        setMode(next.mode)
        setSshUrl(next.sshUrl)
        setDomainUrl(next.domainUrl)
        onSaved(next)
        setConfirmation(customConfirmation ?? (update.reset ? '已恢复默认网络设置。' : '网络设置已保存。'))
      }
    } catch {
      setError(saveError)
    } finally {
      saving.current = false
      setBusy(false)
    }
  }

  async function handlePairGateway() {
    if (disabled) return
    const trimmed = gatewayInvite.trim()
    if (!trimmed.startsWith('earlink-pair:')) {
      setError('请输入以 earlink-pair: 开头的服务器网关配对码。')
      return
    }
    setGatewayBusy(true)
    clearFeedback()
    try {
      const nextStatus = await window.earLink.pairGateway(trimmed)
      onEarLinkStatus(nextStatus)
      setGatewayInvite('')
      setReplacingGateway(false)
      setConfirmation(settings?.mode === 'earlink_cloud'
        ? '云端网关配对成功，现在可使用账号令牌登录。'
        : '云端网关配对成功，请点击下方“保存网络设置”切换至 EarLink 云端连接。')
    } catch (err) {
      const detail = err instanceof Error && err.message ? err.message : ''
      if (detail.includes('Pairing refused') || detail.includes('Invite invalid')) {
        setError('网关配对码无效或已过期，请在服务器重新生成后重试。')
      } else if (detail.includes('Gateway unreachable') || detail.includes('did not respond')) {
        setError('暂时无法连接云端网关，请确认本机与服务器网关均已在 EarLink 中继管理页批准通过。')
      } else if (/^[\u3400-\u9fff]/.test(detail)) {
        setError(detail)
      } else {
        setError('云端网关配对失败，请核对配对码与中继审批状态后重试。')
      }
    } finally {
      setGatewayBusy(false)
    }
  }

  async function handleUnpairGateway() {
    if (disabled) return
    setGatewayBusy(true)
    clearFeedback()
    try {
      const nextStatus = await window.earLink.unpairGateway()
      onEarLinkStatus(nextStatus)
      setReplacingGateway(false)
      setConfirmation('已解除云端网关绑定。')
    } catch {
      setError('无法解除云端网关绑定，请稍后重试。')
    } finally {
      setGatewayBusy(false)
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
          {mode === option.mode && option.mode === 'earlink_cloud' && <div className="network-url-input">
            {earLinkStatus.state === 'starting' && <p className="muted" role="status">正在启动本机 EarLink 组件…</p>}
            {(earLinkStatus.state === 'missing' || earLinkStatus.state === 'failed') && <p className="error" role="alert">
              本机 EarLink 组件未就绪，请点击下方“管理 EarLink 设备与中继”检查状态。
            </p>}
            {earLinkStatus.state === 'ready' && gatewayReady && !replacingGateway ? <>
              <p role="status">
                已绑定网关：<strong>{cloudGateway.name ?? '云端网关'}</strong>
                {cloudGateway.endpointId && <>（<code>{shortEndpoint(cloudGateway.endpointId)}</code>）</>}
                {cloudGateway.localOrigin && <> · 本机桥接 <code>{cloudGateway.localOrigin}</code></>}
              </p>
              {cloudGateway.error && <small className="muted">最近连接提示：{cloudGateway.error}</small>}
              {immediateGatewayActionSignsOut && <small className="muted">更换或解除当前云端网关绑定将立即退出当前云端登录会话。</small>}
              <div className="connection-actions">
                <button type="button" onClick={() => { setReplacingGateway(true); clearFeedback() }}>更换网关配对码</button>
                <button type="button" onClick={() => void handleUnpairGateway()}>解除网关绑定</button>
              </div>
            </> : earLinkStatus.state === 'ready' && <>
              {cloudGateway?.state === 'error' && cloudGateway.error && <p className="error" role="alert">
                云端网关配置异常：{cloudGateway.error}
              </p>}
              <label htmlFor="network-earlink-invite">服务器网关配对码</label>
              <input id="network-earlink-invite" type="text" placeholder="earlink-pair:..."
                autoComplete="off" spellCheck={false} aria-describedby="network-earlink-cloud-hint"
                value={gatewayInvite} onChange={event => { setGatewayInvite(event.target.value); clearFeedback() }} />
              <small id="network-earlink-cloud-hint" className="muted">{earLinkCloudHint}</small>
              {immediateGatewayActionSignsOut && <small className="muted">提交新网关配对码后将立即退出当前云端登录会话。</small>}
              <div className="connection-actions">
                <button type="button" onClick={() => void handlePairGateway()} disabled={!gatewayInvite.trim()}>
                  {gatewayBusy ? '正在配对网关…' : '配对并连接网关'}
                </button>
                {gatewayReady && <button type="button" onClick={() => { setReplacingGateway(false); setGatewayInvite('') }}>
                  取消更换
                </button>}
              </div>
            </>}
          </div>}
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
            {domainUrl.trim() !== presetDomainOrigin && <button className="settings-chip" type="button" disabled={disabled}
              onClick={() => { clearFeedback(); setDomainUrl(presetDomainOrigin) }}>
              填入华为云测试实例（{presetDomainOrigin}）
            </button>}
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
