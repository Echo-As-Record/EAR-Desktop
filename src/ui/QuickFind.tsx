import { useEffect, useMemo, useRef, useState } from 'react'
import type { AppSummary } from '../contracts/apps'
import type { Library, Snapshot } from '../contracts/desktop'
import { AppMark } from './apps/AppCatalog'
import { Icon } from './Icon'

type Destination = {
  label: string
  icon: 'library' | 'capture' | 'apps' | 'transfers' | 'gear'
  select: () => void
}
type Result = {
  key: string
  name: string
  detail: string
  icon: Destination['icon'] | 'audio'
  app?: AppSummary
  select: () => void
}

// Navigation and local projections only. Never query the server, inspect an app's
// private document, or persist a recent search across account changes.
export function QuickFind({
  snapshot,
  pages,
  apps,
  openApp,
  openItem,
  close,
}: {
  snapshot: Snapshot
  pages: Destination[]
  apps: AppSummary[]
  openApp: (app: AppSummary) => void
  openItem: (library: Library, id: string) => void
  close: () => void
}) {
  const modal = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const needle = query.trim().toLowerCase()
  const matches = (s: string) => s.toLowerCase().includes(needle)
  const results: Result[] = pages
    .filter((p) => matches(p.label))
    .map((p) => ({ key: p.icon, icon: p.icon, name: p.label, detail: '页面', select: p.select }))
  for (const app of apps) {
    if (matches(app.name))
      results.push({
        key: app.id,
        icon: 'apps',
        app,
        name: app.name,
        detail: '我的应用',
        select: () => openApp(app),
      })
  }
  const localMatches = useMemo(() => {
    const found: { library: Library; id: string; name: string; detail: string }[] = []
    if (!needle) return found
    for (const library of ['account', 'local'] as const) {
      if (library === 'account' && !snapshot.user) continue
      for (const item of library === 'account' ? snapshot.items : snapshot.localItems) {
        const m = item.metadata
        if (
          ![item.displayName, m.file_name, m.capture_note, m.id].some(
            (value) => value && value.toLowerCase().includes(needle),
          )
        )
          continue
        found.push({
          library,
          id: m.id,
          name: item.displayName || m.file_name,
          detail: `${library === 'account' ? '账号资料' : '本机资料'} · ${new Date(m.started_at).toLocaleDateString('zh-CN')}`,
        })
      }
    }
    return found
  }, [needle, snapshot.items, snapshot.localItems, snapshot.user])
  for (const { library, id, name, detail } of localMatches)
    results.push({
      key: library + id,
      name,
      detail,
      icon: 'audio',
      select: () => openItem(library, id),
    })
  const current = Math.max(0, Math.min(index, results.length - 1))
  const choose = (result: Result) => {
    modal.current?.close()
    close()
    result.select()
  }
  useEffect(() => {
    const node = modal.current!
    node.showModal()
    node.querySelector('input')?.focus()
    return () => node.close()
  }, [])
  useEffect(() => {
    modal.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [current, query])
  return (
    <dialog
      className="quick-find"
      ref={modal}
      aria-label="快速查找"
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div className="find-bar">
        <Icon name="search" size={20} />
        <input
          aria-label="查找页面、应用或本地资料"
          role="combobox"
          aria-expanded="true"
          aria-controls="found-items"
          aria-activedescendant={results.length ? `found-${current}` : undefined}
          value={query}
          placeholder="查找页面、应用或本地资料"
          onChange={(e) => {
            setQuery(e.target.value)
            setIndex(0)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || !results.length) return
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              setIndex(
                (current + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length,
              )
            } else if (e.key === 'Enter') {
              e.preventDefault()
              choose(results[current]!)
            }
          }}
        />
        <button className="plain" onClick={close} aria-label="关闭查找">
          <kbd>Esc</kbd>
        </button>
      </div>
      <div className="find-results" id="found-items" role="listbox" aria-label="查找结果">
        {!results.length && <p>未找到匹配的页面或资料</p>}
        {results.map((item, i) => (
          <button
            type="button"
            tabIndex={-1}
            key={item.key}
            id={`found-${i}`}
            role="option"
            aria-selected={current === i}
            onClick={() => choose(item)}
          >
            {item.app ? <AppMark app={item.app} /> : <Icon name={item.icon} size={18} />}
            <span>{item.name}</span>
            <small>{item.detail}</small>
          </button>
        ))}
      </div>
      <div className="find-hint">
        <span>仅在本机查找</span>
        <kbd>↑</kbd>
        <kbd>↓</kbd> 选择 <kbd>↵</kbd> 打开
      </div>
    </dialog>
  )
}
