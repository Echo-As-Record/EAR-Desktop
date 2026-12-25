import { useRef, useState } from 'react'
import type { AppSummary, AppView } from '../contracts/apps'
import type { CollectorId, Library, Selection } from '../contracts/desktop'
import { Brand, Warning } from './Brand'
import { Icon } from './Icon'
import { Target, Message } from './Connection'
import type { Session } from './useSession'
import { LibraryList } from './LibraryList'
import { CaptureCenter } from './CaptureCenter'
import { TransferCenter } from './TransferCenter'
import { RemoteLibrary } from './RemoteLibrary'
import { useTransfers, type TransferView } from './useTransfers'
import { SettingsDialog, type SettingsGroup } from './SettingsDialog'
import { AppCatalog, AppMark, useCatalog } from './apps/AppCatalog'
import { AppEditor } from './apps/AppEditor'
import './workspace.css'

type Page = 'library' | 'capture' | 'sync' | 'catalog' | 'app'
const titles = { library: '资料', capture: '采集', sync: '同步', catalog: '应用', app: '应用' }
const locations = { account: '账号资料', local: '本机资料', remote: '服务器' }

function syncLabel(view: TransferView, offline: boolean) {
  if (offline) return '等待联网'
  if (!view.status) return view.problem ? '暂不可用' : '正在检查'
  const { policy, jobs, downloading } = view.status
  if (downloading) return '下载中'
  if (policy.paused) return '已暂停'
  if (jobs.some((j) => j.state === 'blocked')) return '需要处理'
  if (jobs.some((j) => j.state === 'sending')) return `上传中 · ${jobs.length}`
  if (jobs.length && jobs.every((j) => j.state === 'paused')) return '任务已暂停'
  return jobs.length ? `${jobs.length} 项待上传` : '无待上传'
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
  const [active, setActive] = useState<AppView | null>(null)
  const canLeave = useRef(() => true)
  const catalog = useCatalog(session)
  const view = useTransfers(session)
  const destination: Library = location === 'local' || !user ? 'local' : 'account'
  const transferring = /^[a-f0-9-]{36}$/.test(pending)
  const selected = page === 'library' ? location : page
  const enabled = catalog.items.filter((m) => m.enabled)
  const activeName = active?.app.name
  function leave() {
    if (!canLeave.current()) return false
    if (file && !window.confirm('放弃本次导入？已填写的信息不会保留，源文件不会被修改。'))
      return false
    setFile(null)
    if (active) {
      void window.ear.appClose(active.ticket)
      setActive(null)
    }
    feedback('')
    return true
  }
  function go(next: Page) {
    if (next === page && next !== 'catalog') return
    if (!leave()) return
    setPage(next)
    if (next === 'catalog') void catalog.refresh()
    if (next === 'capture' && location === 'remote') setLocation('account')
  }
  function openApp(app: AppSummary) {
    if (busy || !leave()) return
    setPage('catalog')
    void run(
      'appOpen',
      () => window.ear.appOpen(app.installation_id),
      (view) => {
        setActive(view)
        setPage('app')
      },
    )
  }
  function closeApp() {
    if (active) void window.ear.appClose(active.ticket)
    setActive(null)
    setPage('catalog')
    void catalog.refresh()
    feedback('应用或访问资格已变化，请核对后重新打开。')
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
    setLocation(destination)
    setPage('library')
  }
  const logout = (localOnly: boolean) => {
    if (!leave()) return
    setPage('library')
    void run(localOnly ? 'local' : 'logout', () => window.ear.logout(localOnly), sync)
  }
  const syncStatus = syncLabel(view, offline)
  return (
    <div className="workspace">
      <div className="sidebar">
        <Brand />
        <nav aria-label="主导航">
          <button
            aria-current={page === 'library' ? 'page' : undefined}
            disabled={busy}
            onClick={() => go('library')}
          >
            <Icon name="library" size={19} />
            资料
          </button>
          <button
            aria-current={page === 'capture' ? 'page' : undefined}
            disabled={busy}
            onClick={() => {
              if (page !== 'capture') setMethod('microphone')
              go('capture')
            }}
          >
            <Icon name="capture" size={19} />
            采集
          </button>
          {user && (
            <>
              <div className="group-label">我的应用</div>
              {enabled.map((app) => (
                <button
                  key={app.installation_id}
                  aria-label={app.name}
                  title={app.name}
                  className="app-link"
                  aria-current={
                    active?.app.installation_id === app.installation_id ? 'page' : undefined
                  }
                  disabled={busy || offline || app.availability === 'unavailable'}
                  onClick={() => openApp(app)}
                >
                  <AppMark app={app} />
                  <span>{app.name}</span>
                  {app.availability === 'unavailable' && <small>不可用</small>}
                </button>
              ))}
              <button
                className="add-app"
                aria-current={page === 'catalog' ? 'page' : undefined}
                disabled={busy}
                onClick={() => go('catalog')}
              >
                <Icon name="plus" size={19} />
                添加应用
              </button>
            </>
          )}
        </nav>
        {user && (
          <button
            className="sync-link"
            aria-label="同步"
            title={syncStatus}
            aria-current={page === 'sync' ? 'page' : undefined}
            disabled={busy && !transferring}
            onClick={() => go('sync')}
          >
            <Icon name="transfers" size={18} />
            同步<small>{syncStatus}</small>
          </button>
        )}
        <button
          className="settings-trigger"
          disabled={busy || view.editing || !!file}
          aria-haspopup="dialog"
          onClick={() => openSettings('account')}
        >
          <Icon name="settings" size={18} />
          设置
        </button>
        <footer>
          {user ? (
            <div className="profile">
              <span aria-hidden="true">{user.username[0]?.toUpperCase()}</span>
              <div>
                <b title={user.username}>{user.username}</b>
                <small>{snapshot.remembered ? '已记住登录' : '仅本次登录'}</small>
              </div>
              <button
                className="exit"
                title="退出登录"
                aria-label="退出登录"
                disabled={busy}
                onClick={() => logout(false)}
              >
                <Icon name="logout" />
              </button>
            </div>
          ) : (
            <button className="quiet wide" disabled={busy && pending !== 'init'} onClick={back}>
              <Icon name="back" />
              返回登录
            </button>
          )}
        </footer>
      </div>
      <div className="page">
        <header>
          <h1 title={activeName}>{activeName ?? titles[page]}</h1>
          {user ? <Target snapshot={snapshot} /> : <span className="guest">未登录 · 仅本机</span>}
        </header>
        <div className="content" key={active?.ticket ?? selected}>
          {offline && (
            <aside className="offline-note">
              离线时可以在本机采集和查看资料。
              <button className="link" disabled={busy} onClick={() => session.refresh()}>
                重新验证
              </button>
            </aside>
          )}
          {!user && pending === 'init' ? (
            <div role="status">正在读取本机资料…</div>
          ) : (
            <Message session={session} />
          )}
          {session.localExit && (
            <div className="fallback">
              服务器退出未确认。仅退出本机后，远端会话可能仍有效。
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
                          setLocation(k)
                        }}
                      >
                        {locations[k]}
                      </button>
                    ))}
                  </nav>
                ) : (
                  <b>本机资料</b>
                )}
                {location !== 'remote' && (
                  <div className="quick-capture">
                    <button
                      className="quiet"
                      disabled={busy}
                      onClick={() => {
                        setMethod('microphone')
                        go('capture')
                      }}
                    >
                      <Icon name="mic" />
                      录音
                    </button>
                    <button
                      disabled={busy}
                      onClick={() => {
                        if (snapshot.collectors.settings['file-import'].enabled) chooseFile()
                        else {
                          setMethod('file-import')
                          go('capture')
                        }
                      }}
                    >
                      <Icon name="import" />
                      导入 M4A
                    </button>
                  </div>
                )}
              </div>
              {destination === 'local' && (
                <div className="local-privacy">
                  <Icon name="local" />
                  <span>仅保存在这台电脑，不自动上传。同一系统账户的使用者也能查看。</span>
                </div>
              )}
              {location === 'remote' && user ? (
                <RemoteLibrary session={session} view={view} />
              ) : (
                <div className="panels server-panel library">
                  <LibraryList
                    session={session}
                    library={destination}
                    onClaim={() => setLocation('account')}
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
            <TransferCenter session={session} view={view} openSettings={openSettings} />
          )}
          {page === 'catalog' && user && !offline && (
            <AppCatalog catalog={catalog} open={openApp} busy={busy} />
          )}
          {page === 'app' && active && user && (
            <AppEditor
              key={active.ticket}
              offline={offline}
              view={active}
              invoke={catalog.invoke}
              canLeave={canLeave}
              close={closeApp}
              manage={() => go('catalog')}
            />
          )}
        </div>
        <Warning />
      </div>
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
