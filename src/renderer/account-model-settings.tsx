import { useRef, useState, type FormEvent } from 'react'
import type { AccountModelStatus, AccountModelUpdate, Result } from '../shared/ear.js'

export function AccountModelPanel({ status, onChanged, onReload }: {
  status: Result<AccountModelStatus> | null
  onChanged: (next: AccountModelStatus) => void
  onReload: () => void
}) {
  const [confirmation, setConfirmation] = useState('')
  return <section className="settings-group" aria-labelledby="account-model-heading">
    <h3 id="account-model-heading" tabIndex={-1}>个人分析模型（活动与笔记）</h3>
    {status === null ? <p className="settings-list" role="status">正在读取模型配置…</p>
      : status.ok ? <ModelEditor key={status.value.revision} status={status.value} onReload={onReload}
        onChanged={(next, cleared) => { onChanged(next); setConfirmation(cleared ? '模型配置已清除。' : '模型配置已保存。') }}
        onSaving={() => setConfirmation('')} />
      : <div className="settings-list account-model-form">
        <p role="status">{status.error === 'not_found' ? '此版本的 EAR 服务未提供个人模型设置。' : '暂时无法读取个人模型配置。'}</p>
        <button type="button" className="settings-chip" onClick={onReload}>重新读取</button>
      </div>}
    {confirmation && <p role="status">{confirmation}</p>}
  </section>
}

function ModelEditor({ status, onChanged, onReload, onSaving }: {
  status: AccountModelStatus
  onChanged: (next: AccountModelStatus, cleared: boolean) => void
  onReload: () => void
  onSaving: () => void
}) {
  const [baseUrl, setBaseUrl] = useState(status.baseUrl ?? '')
  const [model, setModel] = useState(status.model ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const keyInput = useRef<HTMLInputElement>(null)
  const canKeepKey = status.hasApiKey && baseUrl.trim() === status.baseUrl

  async function save(change: AccountModelUpdate) {
    onSaving()
    setBusy(true)
    setError('')
    if (keyInput.current) keyInput.current.value = ''
    try {
      const result = await window.ear.saveAccountModel(change)
      if (result.ok) onChanged(result.value, 'clear' in change)
      else if (result.error === 'conflict') {
        setConflict(true)
        setError('模型配置已在别处更新。请重新读取后再编辑。')
      } else if (result.error === 'invalid_input') {
        setError('无法保存，请检查接口地址、模型名称和 API 密钥是否符合服务器要求。')
      } else setError('暂时无法保存模型配置，请稍后重试。')
    } catch { setError('暂时无法保存模型配置，请稍后重试。') }
    finally { setBusy(false) }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const apiKey = keyInput.current?.value.trim()
    if (busy || conflict) return
    if (!canKeepKey && !apiKey) { setError('请为这个接口地址输入 API 密钥。'); return }
    void save({ revision: status.revision, baseUrl, model, ...(apiKey ? { apiKey } : {}) })
  }

  return <form className="settings-list account-model-form" onSubmit={submit}>
    <p role="status">{status.configured ? <>已配置 · {status.model}</>
      : '未配置（语音转写仍正常可用，开启 AI 活动笔记需配置模型）'}</p>
    <fieldset disabled={busy || conflict}>
      <label htmlFor="account-model-url">接口地址 (Base URL)</label>
      {status.allowPublicHttps ? <>
        <input id="account-model-url" type="url" placeholder="https://api.example.org/v1" value={baseUrl}
          onChange={event => setBaseUrl(event.target.value)} autoComplete="off" spellCheck={false} required />
        {status.approvedBaseUrls.length > 0 && <div className="connection-actions">
          {status.approvedBaseUrls.map(url => <button key={url} className="settings-chip" type="button" onClick={() => setBaseUrl(url)}>{url}</button>)}
        </div>}
      </> : <select id="account-model-url" value={baseUrl} onChange={event => setBaseUrl(event.target.value)} required>
        <option value="" disabled>请选择服务器批准的接口地址</option>
        {status.baseUrl && !status.approvedBaseUrls.includes(status.baseUrl) && <option disabled>{status.baseUrl}</option>}
        {status.approvedBaseUrls.map(url => <option key={url}>{url}</option>)}
      </select>}
      <label htmlFor="account-model-name">模型名称 (例如 gpt-6-luna)</label>
      <input id="account-model-name" value={model} onChange={event => setModel(event.target.value)} maxLength={128} required />
      <label htmlFor="account-model-key">API 密钥</label>
      <input id="account-model-key" ref={keyInput} type="password" placeholder={canKeepKey ? '留空保持现有密钥不变' : '输入 Bearer API Key'}
        autoComplete="new-password" spellCheck={false} />
      <div className="connection-actions">
        <button className="primary" type="submit" disabled={!baseUrl || (!status.allowPublicHttps && !status.approvedBaseUrls.includes(baseUrl))}>保存模型配置</button>
        {(status.hasApiKey || status.configured) && <button type="button" onClick={() => void save({ revision: status.revision, clear: true })}>清除模型配置</button>}
      </div>
    </fieldset>
    {error && <p className="error" role="alert">{error}</p>}
    {conflict && <button type="button" className="settings-chip" onClick={onReload}>重新读取</button>}
  </form>
}
