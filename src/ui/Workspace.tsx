import { useState, type FormEvent } from 'react'
import type { Selection, Library } from '../contracts/desktop'
import { Brand, Warning, Wave } from './Brand'
import { Icon } from './Icon'
import { Target, Message } from './Connection'
import type { Session } from './useSession'
import { LibraryList } from './LibraryList'
import { CaptureCenter } from './CaptureCenter'
import { TransferCenter } from './TransferCenter'
import { RemoteLibrary } from './RemoteLibrary'
import { RecordCenter, type RecordSource } from './RecordCenter'
import { useTransfers, type TransferView } from './useTransfers'
import { SettingsDialog, type SettingsGroup } from './SettingsDialog'
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || null
const bytes = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1048576
      ? `${(n / 1024).toFixed(1)} KB`
      : `${(n / 1048576).toFixed(2)} MB`
function duration(ms: number) {
  return `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(3).padStart(6, '0')}`
}

function ImportEditor({
  file,
  busy,
  save,
  cancel,
}: {
  file: Selection
  busy: boolean
  save: (startedAt: string, voiceRecorder: boolean, note: string) => void
  cancel: () => void
}) {
  const [validation, setValidation] = useState('')
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const input = String(fields.get('start'))
    const time = new Date(input)
    const local = Number.isFinite(time.valueOf())
      ? new Date(time.valueOf() - time.getTimezoneOffset() * 60000).toISOString().slice(0, 23)
      : ''
    if (!local.startsWith(input) || !local)
      return setValidation('该本地时间不存在，请核对录音开始时间。')
    const note = String(fields.get('note'))
    if (Array.from(note).length > 4096) return setValidation('采集说明不得超过 4096 个字符。')
    setValidation('')
    save(time.toISOString(), fields.get('source') === 'voice_recorder', note)
  }
  return (
    <form onSubmit={submit}>
      <div className="selected">
        <b>{file.fileName}</b>
        <span>
          {bytes(file.size)} · 时长 {duration(file.durationMs)}
        </span>
      </div>
      <label htmlFor="start">录音开始时间</label>
      <input type="datetime-local" id="start" name="start" step="0.001" required disabled={busy} />
      <small>按本机时区 {timezone} 输入准确的事件时间。</small>
      <label htmlFor="source">来源</label>
      <select id="source" name="source" disabled={busy}>
        <option value="unknown">未知来源</option>
        <option value="voice_recorder">录音笔</option>
      </select>
      <label htmlFor="note">采集说明</label>
      <textarea id="note" name="note" placeholder="选填，保存后不可修改" rows={2} disabled={busy} />
      {validation && <div role="alert">{validation}</div>}
      <div className="actions">
        <button type="button" className="quiet" onClick={cancel} disabled={busy}>
          取消
        </button>
        <button disabled={busy}>保存到本地</button>
      </div>
    </form>
  )
}

const tabs = {
  account: '账号资料',
  local: '本机资料',
  transfers: '传输中心',
  remote: '服务器上的原始数据',
  records: '服务器记录',
} as const
type Tab = keyof typeof tabs

export function Workspace({
  session,
  back,
  openServer,
}: {
  session: Session
  back: () => void
  openServer: () => void
}) {
  const { user } = session.snapshot
  const [{ tab, source }, setPage] = useState<{ tab: Tab; source?: RecordSource }>({
    tab: user ? 'account' : 'local',
  })
  const view = useTransfers(session)
  // Remount every library-bound form, filter and row when changing scope.
  return (
    <Space
      key={
        tab === 'records'
          ? `${tab}:${user?.id}:${session.snapshot.origin}:${session.snapshot.info?.instance_id}:${source?.id ?? ''}`
          : tab
      }
      tab={tab}
      source={source}
      session={session}
      change={(tab, source) => {
        setPage(source ? { tab, source } : { tab })
      }}
      back={back}
      view={view}
      openServer={openServer}
    />
  )
}

function Space({
  session,
  back,
  tab,
  source,
  change,
  view,
  openServer,
}: {
  session: Session
  back: () => void
  openServer: () => void
  tab: Tab
  source: RecordSource | undefined
  change: (tab: Tab, source?: RecordSource) => void
  view: TransferView
}) {
  const { pending, busy, sync, run, snapshot, localExit } = session
  const { user } = snapshot
  const [settings, setSettings] = useState<SettingsGroup | null>(null)
  function openSettings(group: SettingsGroup) {
    session.feedback('')
    setSettings(group)
  }
  const local = tab === 'local'
  const related = (id: string, name: string | null) => {
    session.feedback('')
    change('records', { id, name })
  }
  const transferring = /^[a-f0-9-]{36}$/.test(pending)
  const sending = view.status?.jobs.find((item) => item.state === 'sending')
  if (!user && !local) return null
  const logout = (localOnly: boolean) =>
    void run(localOnly ? 'local' : 'logout', () => window.ear.logout(localOnly), sync)
  const navigation = (scope: Tab, count?: number) => {
    const label = tabs[scope]
    if (!user && scope !== 'local')
      return (
        <div className="nav-disabled">
          <Icon name={scope} />
          {label}
        </div>
      )
    return (
      <button
        aria-label={label}
        disabled={busy && !(transferring && scope === 'transfers')}
        aria-current={scope === tab ? 'page' : undefined}
        onClick={() => {
          if (scope !== tab || source) {
            session.feedback('')
            change(scope)
          }
        }}
      >
        <Icon name={scope} size={18} />
        {label}
        {count !== undefined && count > 0 && <span className="counter">{count}</span>}
      </button>
    )
  }
  return (
    <div className="workspace">
      <div className="sidebar">
        <Brand />
        <nav aria-label="主导航">
          <div className="group-label">资料库</div>
          {navigation('account', snapshot.items.length)}
          {navigation('local', snapshot.localItems.length)}
          <div className="group-label">传输与服务</div>
          {navigation('transfers', view.status?.jobs.length)}
          {navigation('remote')}
          {user && navigation('records')}
          {!user && <small>登录后可上传和下载原件</small>}
        </nav>
        <button
          className="settings-trigger"
          disabled={busy || view.editing}
          aria-haspopup="dialog"
          onClick={() => openSettings('account')}
        >
          <Icon name="settings" size={18} />
          设置
        </button>
        <footer>
          {user ? (
            <>
              <div className="profile">
                <span aria-hidden="true">{user.username[0]?.toUpperCase()}</span>
                <div>
                  <b title={user.username}>{user.username}</b>
                  <small>{snapshot.remembered ? '已记住登录' : '仅本次登录'}</small>
                </div>
              </div>
              <small>
                有效期至
                <br />
                {new Date(snapshot.expiresAt!).toLocaleString('zh-CN')}
              </small>
              <button className="link" disabled={busy} onClick={() => session.refresh()}>
                <Icon name="refresh" />
                {pending === 'refresh' || pending === 'background' ? '验证中…' : '重新验证'}
              </button>
              <button className="link" disabled={busy} onClick={() => logout(false)}>
                <Icon name="logout" />
                退出登录
              </button>
            </>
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
          <h1>{tabs[tab]}</h1>
          {user ? <Target snapshot={snapshot} /> : <span className="guest">未登录 · 仅本机</span>}
        </header>
        <div className="content">
          {local && (
            <div className="local-privacy">
              <Icon name="local" />
              <span>
                <strong>未归属任何账号。</strong> 同一系统账户的使用者可查看。
                {user ? '确认转入账号后才会上传。' : '登录不会自动转入或上传。'}
              </span>
            </div>
          )}
          {snapshot.offline && (
            <aside>离线模式 · 可以导入和检查本地副本，重新验证后才能上传。</aside>
          )}
          {user && tab !== 'transfers' && (sending || view.status?.policy.paused) && (
            <div className="session-line transfer-hint">
              <span>
                {view.status?.policy.paused
                  ? '上传已全局暂停'
                  : sending &&
                    `正在上传 · ${sending.total > 0 ? Math.floor((100 * sending.sent) / sending.total) : 0}%`}
              </span>
              <button
                className="link"
                disabled={busy && !transferring}
                onClick={() => change('transfers')}
              >
                查看队列
              </button>
            </div>
          )}
          {!user && pending === 'init' ? (
            <div role="status">正在读取本机资料…</div>
          ) : (
            <Message session={session} />
          )}
          {localExit && (
            <div className="fallback">
              服务器退出未确认。仅退出本机后，远端会话可能仍有效。
              <button className="quiet" disabled={busy} onClick={() => logout(true)}>
                仅退出本机
              </button>
            </div>
          )}
          {tab === 'remote' ? (
            <RemoteLibrary session={session} view={view} related={related} />
          ) : tab === 'records' ? (
            <RecordCenter session={session} source={source} clear={() => change('records')} />
          ) : tab === 'transfers' ? (
            <TransferCenter session={session} view={view} openSettings={openSettings} />
          ) : (
            <div className="panels library-panels">
              <div className="library" inert={pending === 'mic' || pending === 'local-mic'}>
                <LibraryList
                  session={session}
                  library={tab}
                  onClaim={() => change('account')}
                  related={related}
                />
              </div>
              <CaptureCenter
                session={session}
                library={tab}
                policy={view.status?.policy}
                openSettings={() => openSettings('capture')}
                filePanel={<FileImport session={session} library={tab} />}
              />
            </div>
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

function FileImport({ session, library }: { session: Session; library: Library }) {
  const [file, setFile] = useState<Selection | null>(null)
  const { busy, run, sync } = session
  return (
    <>
      {file ? (
        <ImportEditor
          file={file}
          busy={busy}
          cancel={() => setFile(null)}
          save={(startedAt, voiceRecorder, note) =>
            void run(
              'save',
              () => window.ear.save({ startedAt, timezone, voiceRecorder, note }, library),
              (next) => {
                sync(next)
                setFile(null)
                session.feedback(
                  '',
                  '已保存到本地' +
                    (library === 'account' && next.items[0]?.pendingUpload
                      ? '，已按授权加入上传队列'
                      : ''),
                )
              },
            )
          }
        />
      ) : (
        <button
          className="pick"
          aria-label="选择 M4A 文件"
          disabled={busy}
          onClick={() => void run('select', () => window.ear.select(library), setFile)}
        >
          <Wave />
          <span>
            <Icon name="plus" />
            选择 M4A 文件
          </span>
          <small>保留源文件，创建本地副本</small>
        </button>
      )}
    </>
  )
}
