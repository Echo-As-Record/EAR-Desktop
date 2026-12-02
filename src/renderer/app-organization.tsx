import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Icon } from './icon.js'

export type AppId = `sample:${string}` | `module:${string}`
const legacyApps = {
  'sample:relationships': 'module:person_memory',
  'sample:tasks': 'module:todo',
  'sample:weekly': 'module:weekly_report',
} as const

export interface AppLink { id: AppId; name: string; icon: string }
interface Category { id: string; name: string }
interface Organization {
  pinned: AppId[]
  categories: Category[]
  assignments: Partial<Record<AppId, string>>
}

const storageKey = 'ear-desktop:app-organization:v1'
const isAppId = (value: unknown): value is AppId =>
  typeof value === 'string' && /^(sample|module):[a-z][a-z0-9_-]*$/.test(value)
const currentAppId = (id: AppId): AppId => Object.hasOwn(legacyApps, id) ? legacyApps[id as keyof typeof legacyApps] : id

function readOrganization(): Organization {
  const empty: Organization = { pinned: [], categories: [], assignments: {} }
  try {
    const data = JSON.parse(window.localStorage.getItem(storageKey) ?? 'null')
    if (!data || !Array.isArray(data.pinned) || !Array.isArray(data.categories)) return empty
    const categories: Category[] = data.categories.filter((category: Category | null) =>
      category && typeof category.id === 'string' && typeof category.name === 'string' && category.name.trim())
    const categoryIds = new Set(categories.map(category => category.id))
    const assignments: Organization['assignments'] = {}
    for (const [app, category] of Object.entries(data.assignments ?? {})) {
      if (isAppId(app) && typeof category === 'string' && categoryIds.has(category)) assignments[app] = category
    }
    for (const [legacy, current] of Object.entries(legacyApps)) {
      const category = assignments[legacy as AppId]
      if (category) assignments[current] ??= category
      delete assignments[legacy as AppId]
    }
    return {
      pinned: [...new Set<AppId>(data.pinned.filter(isAppId).map(currentAppId))],
      categories,
      assignments,
    }
  } catch {
    return empty
  }
}

export function useAppOrganization() {
  const [data, setData] = useState(readOrganization)
  const [storageError, setStorageError] = useState(false)
  useEffect(() => {
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(data))
      setStorageError(false)
    } catch {
      setStorageError(true)
    }
  }, [data])

  return {
    ...data, storageError,
    togglePin: (app: AppId) => setData(previous => ({
      ...previous,
      pinned: previous.pinned.includes(app) ? previous.pinned.filter(id => id !== app) : [...previous.pinned, app],
    })),
    assign: (app: AppId, category: string) => setData(previous => {
      const assignments = { ...previous.assignments }
      if (category) assignments[app] = category
      else delete assignments[app]
      return { ...previous, assignments }
    }),
    saveCategory: (name: string, id?: string) => {
      const category = { id: id ?? crypto.randomUUID(), name }
      setData(previous => ({ ...previous, categories: id
        ? previous.categories.map(item => item.id === id ? category : item)
        : [...previous.categories, category] }))
    },
    removeCategory: (id: string) => setData(previous => ({
      ...previous,
      categories: previous.categories.filter(item => item.id !== id),
      assignments: Object.fromEntries(Object.entries(previous.assignments).filter(([, category]) => category !== id)),
    })),
  }
}

type Organizer = ReturnType<typeof useAppOrganization>
export type OrganizationEditor = { kind: 'app'; app: AppLink } | { kind: 'category'; category?: Category }

export function AppSidebar({ apps, organization, active, onOpen, onEdit }: {
  apps: AppLink[]
  organization: Organizer
  active: string
  onOpen: (id: AppId) => void
  onEdit: (editor: OrganizationEditor) => void
}) {
  const [collapsed, setCollapsed] = useState<string[]>([])
  const byId = new Map(apps.map(app => [app.id, app]))
  const pins = new Set(organization.pinned)
  const unpinned = apps.filter(app => !pins.has(app.id))
  const unfiled = unpinned.filter(app => !organization.assignments[app.id])
  const showPins = organization.pinned.some(id => byId.has(id))

  function appRow(app: AppLink) {
    return <div className="app-nav-row" key={app.id}>
      <button type="button" className="sidebar-item" aria-current={active === app.id ? 'page' : undefined}
        title={app.name} onClick={() => onOpen(app.id)}>
        <Icon name={app.icon} /><span className="sidebar-module-name">{app.name}</span>
      </button>
      <button type="button" className="app-nav-action" title={`整理 ${app.name}`} aria-label={`整理 ${app.name}`}
        onClick={() => onEdit({ kind: 'app', app })}><Icon name={pins.has(app.id) ? 'pinned' : 'ellipsis'} /></button>
    </div>
  }

  return <section className="sidebar-apps" aria-label="应用">
    <div className="app-nav-heading"><span>应用</span>
      <button type="button" className="app-nav-action" title="新建分类" aria-label="新建分类"
        onClick={() => onEdit({ kind: 'category' })}><Icon name="add" /></button>
    </div>
    {showPins && <div className="pinned-apps" role="group" aria-label="置顶应用">
      {organization.pinned.map(id => { const app = byId.get(id); return app ? appRow(app) : null })}
    </div>}
    {organization.categories.map(category => {
      const isOpen = !collapsed.includes(category.id)
      const children = unpinned.filter(app => organization.assignments[app.id] === category.id)
      const groupId = `apps-${category.id}`
      return <div className="app-category" key={category.id}>
        <div className="app-nav-row">
          <button type="button" className="sidebar-item app-category-toggle" title={category.name}
            aria-expanded={isOpen} aria-controls={groupId}
            onClick={() => setCollapsed(previous => isOpen ? [...previous, category.id] : previous.filter(id => id !== category.id))}>
            <Icon name={isOpen ? 'chevron-down' : 'chevron-right'} />
            <span className="sidebar-module-name">{category.name}</span>
          </button>
          <button type="button" className="app-nav-action" title={`管理分类 ${category.name}`} aria-label={`管理分类 ${category.name}`}
            onClick={() => onEdit({ kind: 'category', category })}><Icon name="ellipsis" /></button>
        </div>
        <div className="app-category-items" id={groupId} hidden={!isOpen}>
          {children.length ? children.map(appRow) : <p className="app-category-empty">暂无应用</p>}
        </div>
      </div>
    })}
    {unfiled.length > 0 && <div className="unfiled-apps" role="group" aria-label="未分类应用">
      {organization.categories.length > 0 && <p className="app-nav-sublabel">未分类</p>}
      {unfiled.map(appRow)}
    </div>}
    {organization.storageError && <p className="app-nav-sublabel error" role="alert">无法保存本机应用布局</p>}
  </section>
}

export function AppOrganizationDialog({ editor, organization, onClose }: {
  editor: OrganizationEditor
  organization: Organizer
  onClose: () => void
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useId()
  const [name, setName] = useState(editor.kind === 'category' ? editor.category?.name ?? '' : '')
  const [error, setError] = useState('')
  const [removing, setRemoving] = useState(false)

  useEffect(() => {
    const element = dialog.current
    element?.showModal()
    return () => element?.close()
  }, [])

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (editor.kind === 'app') organization.assign(editor.app.id, String(new FormData(event.currentTarget).get('category') ?? ''))
    else {
      const trimmed = name.trim()
      if (!trimmed) { setError('请输入分类名称。'); return }
      if (organization.categories.some(category => category.id !== editor.category?.id
        && category.name.toLocaleLowerCase() === trimmed.toLocaleLowerCase())) {
        setError('已有同名分类。')
        return
      }
      organization.saveCategory(trimmed, editor.category?.id)
    }
    onClose()
  }

  const title = editor.kind === 'app' ? editor.app.name : editor.category ? '管理分类' : '新建分类'
  const pinned = editor.kind === 'app' && organization.pinned.includes(editor.app.id)
  const categoryToRemove = editor.kind === 'category' && removing ? editor.category : undefined
  return <dialog ref={dialog} className="app-organizer-dialog" aria-labelledby={heading}
    onCancel={event => { event.preventDefault(); onClose() }}>
    <header><h2 id={heading}>{title}</h2>
      <button type="button" className="app-nav-action" aria-label="关闭" onClick={onClose}><Icon name="close" /></button>
    </header>
    {categoryToRemove ? <>
      <p>删除「{categoryToRemove.name}」后，其中的应用会回到未分类。</p>
      <div className="app-organizer-actions">
        <button type="button" onClick={() => setRemoving(false)}>返回</button>
        <button type="button" className="error" onClick={() => { organization.removeCategory(categoryToRemove.id); onClose() }}>确认删除分类</button>
      </div>
    </> : <form onSubmit={submit}>
      {editor.kind === 'app' ? <>
        <button type="button" className="app-pin-action" onClick={() => { organization.togglePin(editor.app.id); onClose() }}>
          <Icon name={pinned ? 'pinned' : 'pin'} />{pinned ? '取消置顶' : '置顶应用'}
        </button>
        <label>移动到分类
          <select name="category" defaultValue={organization.assignments[editor.app.id] ?? ''}>
            <option value="">未分类</option>
            {organization.categories.map(category => <option key={category.id} value={category.id}>{category.name}</option>)}
          </select>
        </label>
      </> : <label>分类名称
        <input autoFocus value={name} maxLength={24} required
          onChange={event => { setName(event.target.value); setError('') }} />
      </label>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="app-organizer-actions">
        {editor.kind === 'category' && editor.category && <button type="button" className="error app-remove-category"
          onClick={() => setRemoving(true)}>删除分类</button>}
        <button type="button" onClick={onClose}>取消</button>
        <button className="primary" type="submit">{editor.kind === 'category' && !editor.category ? '创建' : '保存'}</button>
      </div>
    </form>}
  </dialog>
}
