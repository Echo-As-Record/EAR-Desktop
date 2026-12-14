import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import type { Identity, Result } from '../shared/ear.js'
import type { CloudModule, ModuleRevision, ModuleSettings, SettingField, SettingValue } from '../shared/modules.js'
import { desktopRecording } from './desktop-recording.js'
import { catalogMessage, categoryIcons, categoryLabels, ModuleIcon, moduleRequest } from './applications.js'
import { Icon } from './icon.js'

export function useModuleAdmin(allowed: boolean, account: Identity | null, activeOrigin: string | null = null) {
  const [identity, setIdentity] = useState<Identity | null>(null)
  const [settings, setSettings] = useState<Result<ModuleRevision[]> | null>(null)
  const generation = useRef(0)

  const reset = useCallback(() => {
    generation.current++
    setIdentity(null)
    setSettings(null)
  }, [])

  useEffect(() => {
    if (!allowed) return
    return window.earModules.onAdminExpired(reset)
  }, [allowed, reset])

  async function refresh() {
    const run = ++generation.current
    setSettings(null)
    const result = await moduleRequest(window.earModules.settings())
    if (run === generation.current) setSettings(result)
  }

  async function connect(token: string): Promise<Result<Identity>> {
    reset()
    if (!activeOrigin) return { ok: false, error: 'unconfigured' }
    const run = generation.current
    const result = await moduleRequest(window.earModules.adminConnect(token, activeOrigin))
    if (result.ok && run === generation.current) {
      setIdentity(result.value)
      void refresh()
    }
    return result
  }

  async function disconnect() {
    await window.earModules.adminDisconnect()
    reset()
  }

  const shared = account?.role === 'admin'
  useEffect(() => {
    reset()
  }, [account, reset])

  return { identity: shared ? account : identity, shared, settings, connect, disconnect, refresh, reset,
    update: (update: ModuleRevision) => setSettings(previous => previous?.ok
      ? { ok: true, value: previous.value.map(item => item.module_id === update.module_id ? update : item) }
      : previous) }
}

const sampleModule: CloudModule = {
  id: 'sample_recording_processor', category: 'preprocessing', name: '录音预处理器（示例）',
  description: '将录音原材料转换为转写、说话人和环境音时序记录。', frontend: null, enabled: null,
}

const sampleInitial: ModuleSettings = {
  module_id: sampleModule.id, revision: 1, effective_revision: 1, restart_required: false,
  fields: {
    ambient_sound: {
      type: 'boolean', label: '保留环境音标签', description: '将环境音标签附加到时序记录。', apply: 'live',
      min: null, max: null, min_length: null, max_length: null,
    },
    batch_size: {
      type: 'integer', label: '每批处理录音数', description: '每批纳入处理的录音数量。', apply: 'restart',
      min: 1, max: 20, min_length: null, max_length: null,
    },
  },
  stored: { ambient_sound: true, batch_size: 4 },
  effective: { ambient_sound: true, batch_size: 4 },
}

function Field({ name, field, value, onChange, disabled }: {
  name: string
  field: SettingField
  value: string | boolean | null
  onChange: (value: string | boolean) => void
  disabled: boolean
}) {
  const numeric = field.type === 'integer' || field.type === 'number'
  const credential = field.type === 'credential_ref'
  return <label className="module-field">
    <span><strong>{field.label}</strong><small id={`field-${name}`}>{field.description}
      {credential && ' 使用 env:VARIABLE 形式，留空可清除引用。'}
      {field.apply === 'restart' && ' 需要模块重启。'}</small></span>
    {field.type === 'boolean' ? <input type="checkbox" checked={value === true}
      onChange={event => onChange(event.target.checked)} aria-describedby={`field-${name}`} disabled={disabled} />
      : <input type={numeric ? 'number' : 'text'} value={String(value ?? '')}
        onChange={event => onChange(event.target.value)} aria-describedby={`field-${name}`}
        min={field.min ?? undefined} max={field.max ?? undefined} required={numeric}
        step={field.type === 'integer' ? 1 : 'any'} minLength={field.min_length ?? undefined}
        maxLength={credential ? 68 : field.max_length ?? 512} pattern={credential ? 'env:[A-Z][A-Z0-9_]{0,63}' : undefined}
        autoComplete="off" spellCheck={false} disabled={disabled} />}
  </label>
}

function SettingsEditor({ id, preview, sample, onSample, onSaved }: {
  id: string
  preview: boolean
  sample: ModuleSettings
  onSample: (sample: ModuleSettings) => void
  onSaved: (revision: ModuleRevision) => void
}) {
  const [detail, setDetail] = useState<ModuleSettings | null>(preview ? sample : null)
  const [draft, setDraft] = useState<Record<string, string | boolean | null>>({})
  const [busy, setBusy] = useState(!preview)
  const [feedback, setFeedback] = useState<{ text: string; error: boolean } | null>(null)
  const [refresh, setRefresh] = useState(0)
  const current = useRef(false)

  useEffect(() => {
    let active = true
    current.current = true
    if (!preview) {
      void moduleRequest(window.earModules.detail(id)).then(result => {
        if (!active) return
        setBusy(false)
        if (result.ok) setDetail(result.value)
        else setFeedback({ text: catalogMessage(result.error), error: true })
      })
    }
    return () => { active = false; current.current = false }
  }, [id, preview, refresh])

  function reload() {
    setFeedback(null)
    setDetail(null)
    setDraft({})
    setBusy(true)
    setRefresh(value => value + 1)
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!detail || busy) return
    const values = Object.fromEntries(Object.entries(detail.fields).map(([key, field]) => {
      const value = Object.hasOwn(draft, key) ? draft[key] : detail.stored[key]
      if (field.type === 'integer' || field.type === 'number') return [key, Number(value)]
      if (field.type === 'credential_ref') return [key, value || null]
      return [key, value]
    })) as Record<string, SettingValue>
    setFeedback(null)
    setBusy(true)
    if (preview) {
      const stored = { ...detail, stored: values, revision: detail.revision + 1,
        restart_required: values.batch_size !== detail.effective?.batch_size }
      onSample(stored)
      setDetail(stored)
    } else {
      const result = await moduleRequest(window.earModules.save(id, detail.revision, values))
      if (!current.current) return
      if (!result.ok) {
        setFeedback({ text: catalogMessage(result.error), error: true })
        setBusy(false)
        return
      }
      setDetail(result.value)
      onSaved(result.value)
    }
    setDraft({})
    setBusy(false)
    setFeedback({ text: preview ? '示例配置已保存。' : '配置已保存。', error: false })
  }

  return <div className="module-editor">
    {detail ? <form onSubmit={event => void save(event)}>
      <p className="muted">保存版本 {detail.revision} · {detail.effective_revision === null
        ? '尚无已应用版本' : `已确认应用版本 ${detail.effective_revision}`}{detail.restart_required ? ' · 需要重启' : ''}</p>
      {Object.entries(detail.fields).map(([key, field]) => <Field key={key} name={key} field={field}
        value={Object.hasOwn(draft, key) ? draft[key] : field.type === 'boolean' ? detail.stored[key] === true : String(detail.stored[key] ?? '')}
        onChange={value => setDraft(previous => ({ ...previous, [key]: value }))} disabled={busy} />)}
      <div className="module-actions">
        <button type="submit" className="primary" disabled={busy || !Object.keys(draft).length}>保存配置</button>
        {!preview && <button type="button" disabled={busy} onClick={reload}>重新读取</button>}
      </div>
    </form> : busy ? <p role="status">正在读取配置…</p>
      : <button type="button" disabled={busy} onClick={reload}>重新读取</button>}
    {feedback && <p className={feedback.error ? 'error' : 'muted'} role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
  </div>
}

export function ModuleSettingsPanel({ admin, modules, preview, configured, uploadAvailable, uploadToken, onUploadToken, onCapture }: {
  admin: ReturnType<typeof useModuleAdmin>
  modules: CloudModule[]
  preview: boolean
  configured: boolean | null
  uploadAvailable: boolean
  uploadToken: string
  onUploadToken: (token: string) => void
  onCapture: () => void
}) {
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [sample, setSample] = useState(sampleInitial)
  const revisions = new Set(admin.settings?.ok ? admin.settings.value.map(item => item.module_id) : [])
  const byId = new Map(modules.map(module => [module.id, module]))
  const unclassified = [...revisions].filter(id => !byId.has(id))

  async function authorize(event: FormEvent) {
    event.preventDefault()
    setError('')
    setBusy(true)
    const result = await admin.connect(token)
    setToken('')
    setBusy(false)
    if (!result.ok) setError(catalogMessage(result.error))
  }

  function moduleRow(item: Pick<CloudModule, 'id' | 'name' | 'description' | 'enabled'>, icon: string) {
    const editable = revisions.has(item.id) || item.id === sampleModule.id
    return <div className="module-setting-row" key={item.id}>
      <div className="module-setting-header">
        <ModuleIcon icon={icon} />
        <div><strong>{item.name}</strong>{item.description && <p>{item.description}</p>}</div>
        {item.enabled === false && <span className="module-muted-label">已停用</span>}
        {editable && <button type="button" aria-label={`配置 ${item.name}`} aria-expanded={selected === item.id}
          onClick={() => setSelected(selected === item.id ? null : item.id)}>{selected === item.id ? '收起' : '配置'}</button>}
      </div>
      {editable && selected === item.id && <SettingsEditor key={item.id} id={item.id} preview={preview}
        sample={sample} onSample={setSample} onSaved={admin.update} />}
    </div>
  }

  return <section className="module-management" aria-labelledby="module-settings-heading">
    <h3 id="module-settings-heading">本机采集与兼容设置</h3>
    <div className="module-setting-row">
      <div className="module-setting-header">
        <ModuleIcon icon={desktopRecording.icon} />
        <div><strong>{desktopRecording.name}</strong><p>{desktopRecording.description}</p></div>
        <button type="button" onClick={onCapture}><Icon name="arrow-right" />打开采集</button>
      </div>
      <div className="module-editor">
        <p className="muted">麦克风使用系统默认输入。</p>
        {uploadAvailable && <label className="module-field">
          <span><strong>旧版 HTTPS 上传令牌</strong><small>仅用于兼容上传，EarLink 无需填写。</small></span>
          <input type="password" value={uploadToken} autoComplete="off" spellCheck={false}
            onChange={event => onUploadToken(event.target.value)} />
        </label>}
      </div>
    </div>
    <details className="module-settings-auth" open={preview || undefined} onToggle={event => {
      if (event.currentTarget.open && admin.shared && !admin.settings) void admin.refresh()
    }}>
      <summary>旧版模块配置</summary>
      <strong>{preview ? '离线预览 · 示例配置' : admin.identity ? `管理会话 · ${admin.identity.subject}` : '云端模块管理'}</strong>
      {preview ? <p>示例修改在关闭预览后清空。</p> : admin.identity ? <>
        <div className="module-actions">
          <button type="button" onClick={() => { setSelected(null); void admin.refresh() }} disabled={!admin.settings}>刷新配置</button>
          {!admin.shared && <button type="button" onClick={() => {
            setSelected(null)
            void admin.disconnect().catch(() => setError('无法退出管理会话，请重试。'))
          }}>退出管理</button>}
        </div>
        {!admin.settings && <p role="status">正在读取配置目录…</p>}
        {admin.settings && !admin.settings.ok && <p className="error" role="alert">模块配置。{catalogMessage(admin.settings.error)}</p>}
        {admin.settings?.ok && !admin.settings.value.length && <p>服务端尚未登记可编辑的模块配置。</p>}
      </> : configured ? <form onSubmit={event => void authorize(event)}>
        <label htmlFor="module-admin-token">管理员令牌</label>
        <div className="module-actions">
          <input id="module-admin-token" type="password" autoComplete="off" spellCheck={false} required
            value={token} onChange={event => setToken(event.target.value)} disabled={busy} />
          <button type="submit" disabled={busy}>{busy ? '正在验证…' : '解锁云端设置'}</button>
        </div>
        <p>管理会话与读取总结的账号独立。</p>
      </form> : <p>{configured === null ? '正在读取云端连接配置…' : '此版本尚未配置 EAR 云端。'}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {Object.entries(categoryLabels).map(([key, name]) => {
        const category = key as CloudModule['category']
        const group = modules.filter(item => item.category === category)
        if (preview && category === sampleModule.category) group.push(sampleModule)
        if (!group.length) return null
        return <section className="module-setting-group" key={category}>
          <h4>{name}</h4>
          {group.map(item => moduleRow(item, categoryIcons[category]))}
        </section>
      })}
      {unclassified.length > 0 && <section className="module-setting-group">
        <h4>其他可配置模块</h4>
        {unclassified.map(id => moduleRow({ id, name: id, description: '', enabled: null }, 'gear'))}
      </section>}
    </details>
  </section>
}
