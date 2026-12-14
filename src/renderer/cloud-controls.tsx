import { useEffect, useRef, useState } from 'react'
import type { Change, Control, Detail, Scope, Values } from '../shared/cloud.js'
import { categoryLabels, moduleRequest } from './applications.js'
import { message } from './originals.js'

const readiness = new Map(Object.entries({
  configuration_conflict: '配置不兼容', dependency_unavailable: '依赖不可用', view_available: '页面已提供',
  admission_configured: '已配置接收', module_ready: '模块已就绪', runtime_not_ready: '运行未就绪',
  runtime_not_configured: '未配置运行环境', runtime_not_observed: '尚未观测到运行状态',
}))
const apply = new Map(Object.entries({
  host_not_wired: '宿主尚未接入，参数暂不生效', provided_on_claim: '领取任务时提供参数',
  scheduled_placement: '由宿主调度应用', bound_module_read: '模块运行时读取参数',
}))

function Parameters({ detail, disabled, save }: { detail: Detail; disabled: boolean; save: (values: Values) => void }) {
  const [values, setValues] = useState(detail.values)
  return <form className="cloud-detail" onSubmit={e => { e.preventDefault(); save(values) }}>
    {detail.repair && <p role="alert">现有配置不兼容，下方显示建议替代值，请核对后保存。</p>}
    {Object.entries(detail.fields).map(([key, spec]) => {
      const change = (value: string | boolean | number) => setValues(current => ({ ...current, [key]: value }))
      return <label key={key} className="module-field">
        <span>{spec.label}{spec.apply === 'restart' && ' · 需重启'}<small>{spec.description}</small></span>
        {spec.type === 'boolean' ? <input type="checkbox" checked={values[key] === true} disabled={disabled}
          onChange={e => change(e.target.checked)} />
          : spec.choices ? <select disabled={disabled} value={String(values[key])} onChange={e => change(e.target.value)}>
            {spec.choices.map(choice => <option key={choice}>{choice}</option>)}</select>
          : spec.type === 'string' ? <textarea disabled={disabled} value={String(values[key])}
            required={!!spec.min_length} onChange={e => change(e.target.value)} />
          : <input type="number" disabled={disabled} min={spec.min} max={spec.max} required
            step={spec.type === 'integer' ? 1 : 'any'} value={Number.isFinite(values[key]) ? String(values[key]) : ''}
            onChange={e => change(e.target.valueAsNumber)} />}
      </label>
    })}
    <div className="cloud-actions"><button className="primary" disabled={disabled}>保存参数</button>
      <small>{apply.get(detail.applyStatus) ?? '保存后由服务端应用'}</small></div>
  </form>
}

export function CloudControls({ admin, changed }: { admin: boolean; changed: () => void }) {
  const [scope, setScope] = useState<Scope>('account')
  const [items, setItems] = useState<Control[]>([])
  const [detail, setDetail] = useState<Detail>()
  const [busy, setBusy] = useState(true)
  const [locked, lock] = useState(true)
  const [notice, setNotice] = useState('')
  const generation = useRef(0)
  const dirty = useRef(false)
  function canLeave() {
    return !dirty.current || window.confirm('参数尚未保存。要放弃这些修改吗？')
  }
  const system = scope === 'global'
  async function load(saved = '') {
    dirty.current = false
    const version = ++generation.current
    setDetail(undefined)
    setBusy(true)
    lock(true)
    setNotice('正在读取模块策略…')
    const result = await moduleRequest(window.ear.controls(scope))
    if (generation.current !== version) return
    setBusy(false)
    if (!result.ok) {
      setItems([])
      return setNotice(saved + message(result.error))
    }
    setItems(result.value)
    setNotice(saved || (result.value.length ? '' : '当前没有可管理的模块。'))
    lock(false)
  }
  useEffect(() => {
    setItems([])
    void load()
    return () => { generation.current++ }
  }, [scope])
  async function edit(item: Control) {
    if (!canLeave()) return
    dirty.current = false
    if (detail?.id === item.id) return setDetail(undefined)
    const version = ++generation.current
    setBusy(true)
    setDetail(undefined)
    const result = await moduleRequest(window.ear.control(scope, item.id))
    if (version !== generation.current) return
    setBusy(false)
    if (!result.ok) return setNotice(message(result.error))
    if (result.value.revision !== item.revision || result.value.category !== item.category) {
      lock(true)
      return setNotice('设置已经变化，请重新读取。')
    }
    setNotice('')
    setDetail(result.value)
  }
  async function save(item: Control, change: Change) {
    if (busy || locked) return
    if (!change.values && !canLeave()) return
    if (system && !window.confirm('此修改影响所有账号。确认修改「' + item.name + '」的全局策略或参数？')) return
    const version = ++generation.current
    setBusy(true)
    setNotice('正在保存…')
    const result = await moduleRequest(window.ear.saveControl(scope, item.id, change))
    if (result.ok) changed()
    if (version !== generation.current) return
    if (!result.ok) {
      setBusy(false)
      if (result.error === 'invalid_input') return setNotice('参数不符合要求，请检查后重试。')
      lock(true)
      return setNotice(result.error === 'conflict' ? '版本冲突。请重新读取后再修改。' : '未确认保存结果，请重新读取后核对。')
    }
    await load(change.values ? '参数已保存。' + (apply.get(result.value.applyStatus) ?? '') : '模块策略已保存。')
  }
  const groups = new Map<string, Control[]>()
  for (const item of items) {
    const category = item.owner === 'activity_notes' ? 'application' : item.category
    if (!groups.has(category)) groups.set(category, [])
    groups.get(category)!.push(item)
  }
  return <section className="module-management" aria-label="云端模块策略">
    <div className="cloud-actions">
      <h3>云端模块</h3>
      {admin && <>
        <button aria-pressed={!system} disabled={busy} onClick={() => { if (system && canLeave()) setScope('account') }}>个人设置</button>
        <button aria-pressed={system} disabled={busy} onClick={() => { if (!system && canLeave()) setScope('global') }}>全局策略</button>
      </>}
      <button disabled={busy} onClick={() => { if (canLeave()) { changed(); void load() } }}>重新读取</button>
    </div>
    <p className="muted">{system ? '全局禁止会限制所有账号。允许后仍由各账号选择是否启用。' : '账号开关决定你的偏好，实际启用还取决于全局策略和模块依赖。'}</p>
    {notice && <p role="status">{notice}</p>}
    {[...groups].map(([category, rows]) => <section key={category} className="module-setting-group">
      <h4>{Object.hasOwn(categoryLabels, category) ? categoryLabels[category as keyof typeof categoryLabels] : category}</h4>
      {rows.map(item => <article className="cloud-row" key={item.id}>
        <div className="cloud-actions"><strong>{item.name}</strong>
          {item.owner ? <span>跟随「{items.find(other => other.id === item.owner)?.name ?? item.owner}」</span> :
            <label className="cloud-toggle"><input type="checkbox" role="switch" aria-label={item.name}
              checked={item.enabled} disabled={busy || locked} onChange={() => void save(item, { enabled: !item.enabled, revision: item.revision })} />
              {system ? item.enabled ? '全局允许' : '全局禁止' : item.enabled ? '个人已开启' : '个人已关闭'}</label>}
          {item.hasFields && <button disabled={busy || locked} aria-expanded={detail?.id === item.id}
            onClick={() => void edit(item)}>{detail?.id === item.id ? '收起' : '参数'}</button>}
        </div>
        <p>{item.description}</p>
        {!system && <small>{item.effective ? '实际已启用' : item.enabled && !item.dependencies.length &&
          item.readiness !== 'configuration_conflict' && item.readiness !== 'dependency_unavailable' ? '受全局策略限制' : '实际未启用'}
          {' · '}{readiness.get(item.readiness ?? '') ?? (item.ready ? '已就绪' : '未就绪')}
          {item.dependencies.length > 0 && ' · 缺少依赖 ' + item.dependencies.join('、')}</small>}
        {item.repair && <p role="alert">需要修复不兼容的配置。</p>}
        {detail?.id === item.id && <div onChangeCapture={() => { dirty.current = true }}><Parameters detail={detail} disabled={busy || locked}
          save={values => void save(item, { revision: item.revision, enabled: item.enabled, values })} /></div>}
      </article>)}
    </section>)}
  </section>
}
