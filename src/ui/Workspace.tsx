import { useEffect, useRef, useState } from 'react'
import type { AppSummary, AppView } from '../contracts/apps'
import type { CollectorId, Library, Selection } from '../contracts/desktop'
import { Brand, Warning } from './Brand'
import { Icon } from './Icon'
import { Target, Message, environmentLabel } from './Connection'
import { QuickFind } from './QuickFind'
import type { Session } from './useSession'
import { CheckFiles, LibraryList } from './LibraryList'
import { CaptureCenter } from './CaptureCenter'
import { TransferCenter } from './TransferCenter'
import { RemoteLibrary } from './RemoteLibrary'
import { useTransfers, type TransferView } from './useTransfers'
import { SettingsDialog, type SettingsGroup } from './SettingsDialog'
import { AppCatalog, AppMark, useCatalog } from './apps/AppCatalog'
import { AppEditor } from './apps/AppEditor'
import './workspace.css'

type Page = 'library' | 'capture' | 'sync' | 'catalog' | 'app'
const titles = {
  library: '资料库',
  capture: '录音与导入',
  sync: '上传管理',
  catalog: '应用',
  app: '应用',
}
const locations = { account: '账号文件', local: '仅本机', remote: '服务器文件' }

function syncLabel(view: TransferView, offline: boolean) {
  if (offline) return '等待联网'
  if (!view.status) return view.problem ? '暂不可用' : '正在检查'
  const { policy, jobs, downloading } = view.status
  if (downloading) return '下载中'
  if (policy.paused) return '已暂停'
  if (jobs.some((j) => j.state === 'blocked')) return '需要处理'
  if (jobs.some((j) => j.state === 'sending')) return `上传中 · ${jobs.length}`
  if (jobs.length && jobs.every((j) => j.state === 'paused')) return '任务已暂停'
  return jobs.length ? `${jobs.length} 项待上传` : ''
}

export function Workspace({
  session,
  back,
  openServer,
}: {
  session: Session
  back: () => void
  openServer: () => void
}) {
  const { snapshot, run, sync, busy, pending, feedback } = session
  const { user, offline } = snapshot
  const [page, setPage] = useState<Page>('library')
  const [location, setLocation] = useState<keyof typeof locations>(user ? 'account' : 'local')
  const [method, setMethod] = useState<CollectorId>('microphone')
  const [file, setFile] = useState<Selection | null>(null)
  const [settings, setSettings] = useState<SettingsGroup | null>(null)
  const [collapsed, setCollapsed] = useState(false)
  const [search, setSearch] = useState(false)
  const [focusItem, setFocusItem] = useState<{ id: string } | null>(null)
  const [inspectApp, setInspectApp] = useState<string | null>(null)
  const accountPanel = useRef<HTMLDivElement>(null)
  const [active, setActive] = useState<AppView | null>(null)
  const [opening, setOpening] = useState<AppSummary | null>(null)
  const canLeave = useRef(() => true)
  const catalog = useCatalog(session)
  const view = useTransfers(session)
  const destination: Library = location === 'local' || !user ? 'local' : 'account'
  const transferring = /^[a-f0-9-]{36}$/.test(pending)
  const selected = page === 'library' ? location : page
  const enabled = catalog.items.filter((m) => m.enabled)
  const displayed = active?.app ?? opening
  const activeName = displayed?.name
  const canSearch = !busy && !settings && !view.editing
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (
        !canSearch ||
        e.isComposing ||
        e.repeat ||
        e.altKey ||
        (!e.metaKey && !e.ctrlKey) ||
        e.key.toLowerCase() !== 'k'
      )
        return
      if (document.querySelector('dialog[open]') && !search) return
      e.preventDefault()
      accountPanel.current?.hidePopover()
      setSearch(!search)
    }
    document.addEventListener('keydown', shortcut)
    return () => document.removeEventListener('keydown', shortcut)
  }, [canSearch, search])
  function leave() {
    if (!canLeave.current()) return false
    if (file && !window.confirm('放弃本次导入？已填写的信息不会保留，源文件不会被修改。'))
      return false
    setFile(null)
    setFocusItem(null)
    setInspectApp(null)
    if (active) {
      void window.ear.appClose(active.ticket)
      setActive(null)
    }
    feedback('')
    return true
  }
  function go(next: Page, inspect: string | null = null) {
    if (next === page && next !== 'catalog') return
    if (!leave()) return
    setPage(next)
    if (next === 'catalog') {
      setInspectApp(inspect)
      void catalog.refresh()
    }
    if (next === 'capture' && location === 'remote') setLocation('account')
  }
  function openApp(app: AppSummary) {
    if (app.id === active?.app.id) return
    if (busy || !leave()) return
    setOpening(app)
    setPage('catalog')
    void run(
      'appOpen',
      () => window.ear.appOpen(app.id),
      (view) => {
        setActive(view)
        setPage('app')
      },
    ).finally(() => setOpening(null))
  }
  function closeApp() {
    if (active) void window.ear.appClose(active.ticket)
    setActive(null)
    setPage('catalog')
    void catalog.refresh()
    feedback('应用或权限有变，请重新打开。')
  }
  function openSettings(group: SettingsGroup) {
    if (!canLeave.current()) return
    feedback('')
    setSettings(group)
  }
  function chooseFile() {
    void run(
      'select',
      () => window.ear.select(destination),
      (selected) => {
        if (!selected) return
        setFile(selected)
        setMethod('file-import')
        setLocation(destination)
        setPage('capture')
      },
    )
  }
  function saved() {
    setFile(null)
    setFocusItem(null)
    setLocation(destination)
    setPage('library')
  }
  const logout = (localOnly: boolean) => {
    if (!leave()) return
    setPage('library')
    void run(localOnly ? 'local' : 'logout', () => window.ear.logout(localOnly), sync)
  }
  const syncStatus = syncLabel(view, offline)
  const emptyLibrary =
    destination === 'local' ? !snapshot.localItems.length : !snapshot.items.length
  const captureActions = (
    <div className="new-audio">
      <button
        className="quiet"
        disabled={busy}
        title="选择 M4A 文件"
        onClick={() => {
          if (snapshot.collectors.settings['file-import'].enabled) chooseFile()
          else {
            setMethod('file-import')
            go('capture')
          }
        }}
      >
        <Icon name="import" />
        导入音频
      </button>
      <button
        disabled={busy}
        onClick={() => {
          setMethod('microphone')
          go('capture')
        }}
      >
        <Icon name="mic" />
        新建录音
      </button>
    </div>
  )
  const toggleLabel = collapsed ? '展开侧栏' : '收起侧栏'
  const accountAction = (fn: () => void) => {
    accountPanel.current?.hidePopover()
    fn()
  }
  return (
    <div className="workspace" data-collapsed={collapsed}>
      <div className="sidebar">
        <div className="rail-head">
          <Brand />
          <button
            type="button"
            className="plain rail-switch"
            aria-label={toggleLabel}
            title={toggleLabel}
            onClick={() => setCollapsed(!collapsed)}
          >
            <Icon name="sidebar" size={17} />
          </button>
        </div>
        <nav aria-label="主导航">
          <button
            className="find-trigger"
            aria-label="快速查找"
            aria-haspopup="dialog"
            aria-keyshortcuts="Meta+K Control+K"
            title="快速查找 (⌘ / Ctrl + K)"
            disabled={!canSearch}
            onClick={() => setSearch(true)}
          >
            <Icon name="search" size={18} />
            <span className="rail-text">快速查找</span>
            <kbd>{navigator.platform.startsWith('Mac') ? '⌘ K' : 'Ctrl K'}</kbd>
          </button>
          <button
            aria-label={titles.library}
            title={titles.library}
            aria-current={page === 'library' ? 'page' : undefined}
            disabled={busy}
            onClick={() => go('library')}
          >
            <Icon name="library" size={19} />
            <span className="rail-text">{titles.library}</span>
          </button>
          <button
            aria-label={titles.capture}
            title={titles.capture}
            aria-current={page === 'capture' ? 'page' : undefined}
            disabled={busy}
            onClick={() => {
              if (page !== 'capture') setMethod('microphone')
              go('capture')
            }}
          >
            <Icon name="capture" size={19} />
            <span className="rail-text">{titles.capture}</span>
          </button>
          {user && catalog.supported && (
            <>
              <div className="group-label">我的应用</div>
              {enabled.map((app) => (
                <button
                  key={app.id}
                  aria-label={app.name}
                  title={app.name}
                  className="app-link"
                  aria-current={displayed?.id === app.id ? 'page' : undefined}
                  disabled={busy || offline}
                  onClick={() => openApp(app)}
                >
                  <AppMark app={app} />
                  <span className="rail-text">{app.name}</span>
                </button>
              ))}
              <button
                className="add-app"
                aria-label="添加应用"
                title="添加应用"
                aria-current={page === 'catalog' && !opening ? 'page' : undefined}
                disabled={busy}
                onClick={() => go('catalog')}
              >
                <Icon name="plus" size={19} />
                <span className="rail-text">添加应用</span>
              </button>
            </>
          )}
        </nav>
        {user && (
          <button
            className="sync-link"
            aria-label={titles.sync}
            title={syncStatus ? `${titles.sync} · ${syncStatus}` : titles.sync}
            aria-current={page === 'sync' ? 'page' : undefined}
            disabled={busy && !transferring}
            onClick={() => go('sync')}
          >
            <Icon name="upload" size={19} />
            <span className="rail-text">{titles.sync}</span>
            {syncStatus && <small>{syncStatus}</small>}
          </button>
        )}
        <button
          className="settings-trigger"
          title="设置"
          aria-label="设置"
          disabled={busy || view.editing || !!file}
          aria-haspopup="dialog"
          onClick={() => openSettings('account')}
        >
          <Icon name="gear" size={18} />
          <span className="rail-text">设置</span>
        </button>
        <footer>
          {user ? (
            <>
              <button
                className="profile"
                aria-label="账号菜单"
                aria-haspopup="dialog"
                title={`${user.username} · ${snapshot.origin}`}
                popoverTarget="current-account"
                disabled={busy || view.editing}
              >
                <span className="avatar" aria-hidden="true">
                  {user.username[0]?.toUpperCase()}
                </span>
                <span className="rail-text">
                  <b>{user.username}</b>
                  <small data-online={!!snapshot.info && !offline}>
                    {offline ? '离线' : environmentLabel(snapshot)}
                  </small>
                </span>
                <Icon name="expand" size={15} />
              </button>
              <div
                ref={accountPanel}
                popover="auto"
                id="current-account"
                className="account-pop"
                role="dialog"
                aria-label="当前账号"
              >
                <div>
                  <b>{user.username}</b>
                  <small>{snapshot.remembered ? '已记住登录' : '仅本次登录'}</small>
                </div>
                <Target snapshot={snapshot} />
                <button
                  disabled={busy || !!file}
                  onClick={() => accountAction(() => openSettings('account'))}
                >
                  <Icon name="person" />
                  账号设置
                </button>
                <button disabled={busy} onClick={() => accountAction(() => session.refresh())}>
                  <Icon name="refresh" />
                  重新验证
                </button>
                <button disabled={busy} onClick={() => accountAction(() => logout(false))}>
                  <Icon name="logout" />
                  退出登录
                </button>
              </div>
            </>
          ) : (
            <button
              className="quiet wide"
              title="返回登录"
              aria-label="返回登录"
              disabled={busy && pending !== 'init'}
              onClick={() => {
                if (leave()) back()
              }}
            >
              <Icon name="back" />
              <span className="rail-text">返回登录</span>
            </button>
          )}
        </footer>
      </div>
      <div className="page" data-page={page}>
        <header>
          <div className="page-title">
            {displayed && <AppMark app={displayed} />}
            <h1 title={activeName}>{activeName ?? titles[page]}</h1>
            {!user && <span className="guest">未登录</span>}
          </div>
          <div id="page-actions">
            {page === 'library' &&
              location !== 'remote' &&
              (emptyLibrary ? (
                <CheckFiles session={session} library={destination} />
              ) : (
                captureActions
              ))}
            {page === 'catalog' && user && !offline && !opening && (
              <button
                className="plain"
                disabled={busy || catalog.pending}
                onClick={() => void catalog.refresh()}
              >
                <Icon name="refresh" size={16} />
                刷新
              </button>
            )}
            {page === 'sync' && user && (
              <button
                className="plain"
                disabled={busy || view.editing}
                onClick={() => openSettings('receiver')}
                aria-haspopup="dialog"
              >
                <Icon name="settings" size={16} />
                自动上传设置
              </button>
            )}
          </div>
        </header>
        <div className="content" key={active?.ticket ?? selected}>
          {offline && (
            <aside className="offline-note">
              已离线，仍可录音和查看本机文件。
              <button className="link" disabled={busy} onClick={() => session.refresh()}>
                重新连接
              </button>
            </aside>
          )}
          {!user && pending === 'init' ? (
            <div role="status">正在读取本机资料…</div>
          ) : (
            !settings && <Message session={session} />
          )}
          {session.localExit && (
            <div className="fallback">
              服务器未确认退出。仅退出本机后，服务器上的登录可能仍有效。
              <button className="quiet" disabled={busy} onClick={() => logout(true)}>
                仅退出本机
              </button>
            </div>
          )}
          {page === 'library' && (
            <>
              <div className="library-tools">
                {user ? (
                  <nav className="library-locations" aria-label="资料位置">
                    {(Object.keys(locations) as (keyof typeof locations)[]).map((k) => (
                      <button
                        key={k}
                        aria-current={k === location ? 'page' : undefined}
                        disabled={busy}
                        onClick={() => {
                          feedback('')
                          setFocusItem(null)
                          setLocation(k)
                        }}
                      >
                        <Icon name={k} size={16} />
                        {locations[k]}
                      </button>
                    ))}
                  </nav>
                ) : (
                  <b className="local-title">
                    <Icon name="local" /> {locations.local}
                  </b>
                )}
              </div>
              {destination === 'local' && (
                <div className="local-privacy">
                  <Icon name="local" />
                  <span>不自动上传。共用此电脑账户的人也能看到这些文件。</span>
                </div>
              )}
              {location === 'remote' && user ? (
                <RemoteLibrary session={session} view={view} />
              ) : (
                <div className="panels server-panel library">
                  <LibraryList
                    transfers={view.status}
                    manageUploads={() => go('sync')}
                    emptyActions={captureActions}
                    session={session}
                    library={destination}
                    focusItem={focusItem}
                    onClaim={(id: string) => {
                      setFocusItem({ id })
                      setLocation('account')
                    }}
                  />
                </div>
              )}
            </>
          )}
          {page === 'capture' && (
            <CaptureCenter
              session={session}
              library={destination}
              changeLibrary={setLocation}
              method={method}
              changeMethod={setMethod}
              policy={view.status?.policy}
              openSettings={() => openSettings('capture')}
              chooseFile={chooseFile}
              file={file}
              cancel={() => setFile(null)}
              saved={saved}
            />
          )}
          {page === 'sync' && user && (
            <TransferCenter
              session={session}
              view={view}
              openSettings={openSettings}
              browse={() => {
                setLocation('account')
                go('library')
              }}
            />
          )}
          {page === 'catalog' &&
            user &&
            !offline &&
            (opening ? (
              <div className="empty" aria-live="polite">
                正在打开应用…
              </div>
            ) : (
              <AppCatalog catalog={catalog} open={openApp} busy={busy} inspect={inspectApp} />
            ))}
          {page === 'app' && active && user && (
            <AppEditor
              key={active.ticket}
              offline={offline}
              view={active}
              invoke={catalog.invoke}
              canLeave={canLeave}
              close={closeApp}
              manage={() => go('catalog', active.app.id)}
            />
          )}
        </div>
        <Warning />
      </div>
      {search && canSearch && (
        <QuickFind
          snapshot={snapshot}
          close={() => setSearch(false)}
          apps={offline ? [] : enabled}
          openApp={openApp}
          openItem={(library, id) => {
            if (!leave()) return
            setLocation(library)
            setFocusItem({ id })
            setPage('library')
          }}
          pages={[
            { label: titles.library, icon: 'library', select: () => go('library') },
            { label: titles.capture, icon: 'capture', select: () => go('capture') },
            ...(user && catalog.supported && !offline
              ? [{ label: '添加应用', icon: 'apps' as const, select: () => go('catalog') }]
              : []),
            ...(user
              ? [{ label: titles.sync, icon: 'transfers' as const, select: () => go('sync') }]
              : []),
            ...(!file
              ? [{ label: '设置', icon: 'gear' as const, select: () => openSettings('account') }]
              : []),
          ]}
        />
      )}
      {settings && (
        <SettingsDialog
          initial={settings}
          session={session}
          view={view}
          close={() => setSettings(null)}
          login={back}
          openServer={openServer}
        />
      )}
    </div>
  )
}
