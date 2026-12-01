import { useEffect, useRef, useState } from 'react'
import type { CloudModule, ModuleCategory, ViewBounds } from '../shared/modules.js'
import type { Failure, Result } from '../shared/ear.js'
import type { AppId } from './app-organization.js'
import { Icon } from './icon.js'

export const categoryLabels: Record<ModuleCategory, string> = {
  infrastructure: '基础设施',
  collection: '采集渠道',
  preprocessing: '预处理模块',
  extraction: '活动提取',
  application: '应用',
}

export const categoryIcons: Record<ModuleCategory, string> = {
  infrastructure: 'server',
  collection: 'mic',
  preprocessing: 'filter',
  extraction: 'symbol-event',
  application: 'extensions',
}

const tasks = [
  { title: '发出访谈提纲', detail: '来自「用户访谈筹备」活动的动作建议', date: '今天' },
  { title: '确认下一次设计评审时间', detail: '来自「产品设计评审」活动的动作建议', date: '明天' },
  { title: '补齐工作台原型的空状态', detail: '来自「桌面端原型讨论」的动作建议', date: '本周' },
]

const sections = [
  { title: '推进桌面端原型', detail: '完成导航梳理和录音入口整理，标注了工作台的主要使用场景。', source: '产物 · 工作台原型评审笔记' },
  { title: '准备下一轮访谈', detail: '整理出三项待验证的需求，下一步确认访谈对象和时间。', source: '活动 · 用户访谈筹备' },
]

const contacts = [
  { name: '设计组', detail: '一起审阅了工作台布局，约定补齐空状态和窄窗口体验。', source: '活动 · 产品设计评审' },
  { name: '研究组', detail: '讨论了访谈提纲和后续分工，等待确认下一次同步时间。', source: '活动 · 用户访谈筹备' },
]

export const sampleApps = [
  { id: 'tasks', name: '待办', icon: 'checklist', color: 'blue', source: '动作建议',
    description: '把活动中的后续事项整理成可勾选的清单。' },
  { id: 'weekly', name: '周报', icon: 'notebook', color: 'violet', source: '活动 · 产物',
    description: '汇总本周进展，保留对应的活动和产物。' },
  { id: 'relationships', name: '社交关系分析', icon: 'organization', color: 'teal', source: '时序记录 · 活动',
    description: '回顾近期联系和协作，找回互动的上下文。' },
] as const

export type SampleId = typeof sampleApps[number]['id']

export function ModuleIcon({ icon, color }: { icon: string; color?: string }) {
  return <span className="module-icon" data-color={color ?? 'blue'}><Icon name={icon} /></span>
}

export function catalogMessage(error: Failure): string {
  switch (error) {
    case 'not_found': return '当前服务未提供对应接口。'
    case 'unconfigured': return '此版本尚未配置 EAR 云端。'
    case 'forbidden': return '当前凭据无权访问此功能。'
    case 'unauthorized': return '令牌无效或已失效，请重新授权。'
    case 'invalid_token': return '请输入 43 位管理员令牌。'
    case 'invalid_response': return '服务返回的数据格式不受当前版本支持。'
    case 'conflict': return '配置已被其他操作更新。请重新读取配置后再修改。'
    case 'invalid_input': return '配置包含无效值，请检查字段说明。'
    case 'disconnected': return '会话已关闭，请重新连接。'
    default: return '暂时无法完成请求。请检查云端连接，稍后重试。'
  }
}

export async function moduleRequest<T>(request: Promise<Result<T>>): Promise<Result<T>> {
  try { return await request } catch { return { ok: false, error: 'connection' } }
}

export function Applications({ modules, catalog, preview, completed, pinned, onOrganize, onSample, onModule, onRefresh, onSettings }: {
  modules: CloudModule[]
  catalog: Result<CloudModule[]> | null
  preview: boolean
  completed: string[]
  pinned: AppId[]
  onOrganize: (id: AppId) => void
  onSample: (id: SampleId) => void
  onModule: (id: string) => void
  onRefresh: () => void
  onSettings: () => void
}) {
  const apps = modules.filter(item => item.category === 'application' && item.frontend && item.enabled !== false)
  const summaries = [`${tasks.length - completed.length} 项待处理`, `${sections.length} 项进展`, `${contacts.length} 个协作小组`]

  function organize(id: AppId, name: string) {
    return <button type="button" className="app-card-organize" title={`整理 ${name}`} aria-label={`整理 ${name}`}
      onClick={() => onOrganize(id)}><Icon name={pinned.includes(id) ? 'pinned' : 'ellipsis'} /></button>
  }

  return <div className="applications-page">
    <header className="applications-header">
      <div><h1>应用工作台</h1><p>从活动、产物和动作建议继续工作。</p></div>
      <button type="button" onClick={onSettings}><Icon name="settings-gear" />模块设置</button>
    </header>
    {!preview && <section aria-labelledby="connected-apps">
      <div className="applications-section-heading">
        <h2 id="connected-apps">已接入应用</h2>
        <button type="button" onClick={onRefresh} disabled={catalog === null}>
          <Icon name="refresh" />刷新目录
        </button>
      </div>
      {apps.length > 0 && <div className="application-cards">
        {apps.map(item => <div className="application-card-wrapper" key={item.id}>
          <button type="button" className="application-card connected-card" onClick={() => onModule(item.id)}>
            <ModuleIcon icon={categoryIcons[item.category]} />
            <span className="application-card-copy"><strong>{item.frontend?.label}</strong>
              {item.description && <small>{item.description}</small>}</span>
          </button>
          {organize(`module:${item.id}`, item.frontend?.label ?? item.name)}
        </div>)}
      </div>}
      {!apps.length && <div className="applications-empty" role="status">
        <ModuleIcon icon="plug" />
        <div><strong>{catalog === null ? '正在读取应用目录…' : '暂无可打开的云端应用'}</strong>
          <p>{catalog && !catalog.ok ? catalogMessage(catalog.error)
              : catalog ? '当前服务未发布可打开的应用视图。' : '正在查询 EAR 云端。'}</p></div>
      </div>}
    </section>}
    <section aria-labelledby="sample-apps">
      <div className="applications-section-heading">
        <h2 id="sample-apps">应用</h2><span>合成数据</span>
      </div>
      <div className="application-cards">
        {sampleApps.map((item, index) => <div className="application-card-wrapper" key={item.id}>
          <button type="button" className="application-card sample-card" onClick={() => onSample(item.id)}>
            <span className="application-card-top"><ModuleIcon icon={item.icon} color={item.color} /></span>
            <span className="application-card-copy"><strong>{item.name}</strong><small>{item.description}</small></span>
            <span className="application-card-bottom"><span>{item.source}</span><strong>{summaries[index]}</strong></span>
          </button>
          {organize(`sample:${item.id}`, item.name)}
        </div>)}
      </div>
    </section>
  </div>
}

export function SampleView({ id, completed, onToggle, onBack }: {
  id: SampleId
  completed: string[]
  onToggle: (title: string) => void
  onBack: () => void
}) {
  const app = sampleApps.find(item => item.id === id)!
  return <div className="applications-page sample-detail">
    <button type="button" className="module-back" onClick={onBack}><Icon name="arrow-left" />应用工作台</button>
    <header className="applications-header">
      <ModuleIcon icon={app.icon} color={app.color} />
      <div><h1>{app.name}</h1><p>{app.description}</p></div>
      <span className="module-muted-label">示例应用 · 合成数据</span>
    </header>
    {id === 'tasks' ? <section aria-labelledby="sample-list">
      <div className="applications-section-heading"><h2 id="sample-list">待办清单</h2><span>{completed.length} / {tasks.length} 已完成</span></div>
      <ul className="sample-list">{tasks.map(task => <li key={task.title}>
        <label><input type="checkbox" checked={completed.includes(task.title)} onChange={() => onToggle(task.title)} />
          <span><strong>{task.title}</strong><small>{task.detail}</small></span><small>{task.date}</small>
        </label>
      </li>)}</ul>
    </section> : <section aria-labelledby="sample-list">
      <div className="applications-section-heading"><h2 id="sample-list">{id === 'weekly' ? '本周进展' : '近期协作'}</h2></div>
      <div className="sample-list">{(id === 'weekly' ? sections.map(item => ({ ...item, name: item.title })) : contacts)
        .map(item => <details key={item.name} open={id === 'weekly'}>
          <summary>{item.name}</summary><p>{item.detail}</p><small>{item.source}</small>
        </details>)}</div>
    </section>}
  </div>
}

export function HostedModule({ item, covered, onBack }: { item: CloudModule; covered: boolean; onBack: () => void }) {
  const target = useRef<HTMLDivElement>(null)
  const resize = useRef<(() => void) | null>(null)
  const coveredRef = useRef(covered)
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')

  useEffect(() => {
    const element = target.current
    if (!element) return
    let active = true
    const bounds = (): ViewBounds => {
      const rect = element.getBoundingClientRect()
      const x = Math.ceil(rect.x)
      const y = Math.ceil(rect.y)
      return { x, y, width: Math.floor(rect.right) - x, height: Math.floor(rect.bottom) - y }
    }
    const updateBounds = () => {
      const rectangle = bounds()
      if (coveredRef.current) rectangle.width = 0
      void window.earModules.resizeView(rectangle).catch(() => {})
    }
    resize.current = updateBounds
    const observer = new ResizeObserver(updateBounds)
    observer.observe(element)
    window.addEventListener('resize', updateBounds)
    void window.earModules.showView(item.id, bounds()).then(
      loaded => { if (active) { updateBounds(); setState(loaded ? 'ready' : 'failed') } },
      () => { if (active) setState('failed') },
    )
    return () => {
      active = false
      observer.disconnect()
      resize.current = null
      window.removeEventListener('resize', updateBounds)
      void window.earModules.closeView().catch(() => {})
    }
  }, [item.id, attempt])

  useEffect(() => {
    coveredRef.current = covered
    resize.current?.()
  }, [covered])

  return <div className="hosted-module">
    <header className="hosted-module-bar">
      <button type="button" aria-label="返回应用工作台" onClick={onBack}><Icon name="arrow-left" /></button>
      <h1>{item.frontend?.label ?? item.name}</h1>
      <span>EAR 云端页面</span>
    </header>
    <div className="hosted-module-target" ref={target}>
      {state === 'loading' && <p role="status">正在打开云端页面…</p>}
      {state === 'failed' && <div role="alert"><p>无法打开此云端页面。</p>
        <button type="button" onClick={() => { setState('loading'); setAttempt(attempt + 1) }}>重试</button></div>}
    </div>
  </div>
}
