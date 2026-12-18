import { useState, type FormEvent } from 'react'
import type { Selection, Library } from '../contracts/desktop'
import { Brand, Warning, Wave } from './Brand'
import { Target, Message } from './Connection'
import type { Session } from './useSession'
import { LibraryList } from './LibraryList'
import { CaptureCenter } from './CaptureCenter'
import { TransferCenter } from './TransferCenter'
import { RemoteLibrary } from './RemoteLibrary'
import { useTransfers, type TransferView } from './useTransfers'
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
  remote: '服务端原件',
} as const
type Tab = keyof typeof tabs

export function Workspace({ session, back }: { session: Session; back?: () => void }) {
  const { user } = session.snapshot
  const [tab, setTab] = useState<Tab>(user ? 'account' : 'local')
  const view = useTransfers(session)
  // Remount every library-bound form, filter and row when changing scope.
  return <Space key={tab} tab={tab} session={session} change={setTab} back={back} view={view} />
}

function Space({
  session,
  back,
  tab,
  change,
  view,
}: {
  session: Session
  back: (() => void) | undefined
  tab: Tab
  change: (tab: Tab) => void
  view: TransferView
}) {
  const { pending, busy, sync, run, snapshot, localExit } = session
  const { user } = snapshot
  const local = tab === 'local'
  const transferring = /^[a-f0-9-]{36}$/.test(pending)
  const sending = view.status?.jobs.find((item) => item.state === 'sending')
  if (!user && !local) return null
  const logout = (localOnly: boolean) =>
    void run(localOnly ? 'local' : 'logout', () => window.ear.logout(localOnly), sync)
  return (
    <div className="workspace">
      <header>
        <Brand />
        <div className="account">
          {user ? (
            <>
              <b>{user.username}</b>
              <button className="quiet" disabled={busy} onClick={() => logout(false)}>
                退出登录
              </button>
            </>
          ) : (
            <button className="quiet" disabled={busy && pending !== 'init'} onClick={back}>
              返回登录
            </button>
          )}
        </div>
      </header>
      <div className="heading">
        <h1>{user ? '音频工作台' : '本机资料'}</h1>
        {user && <Target snapshot={snapshot} />}
      </div>
      {user && (
        <div className="session-line">
          <span>
            {snapshot.remembered ? '已记住登录' : '仅本次登录'} · 有效期至{' '}
            {new Date(snapshot.expiresAt!).toLocaleString('zh-CN')}
          </span>
          <button className="link" disabled={busy} onClick={() => session.refresh()}>
            {pending === 'refresh' || pending === 'background' ? '验证中…' : '重新验证'}
          </button>
        </div>
      )}
      {user && (
        <nav aria-label="资料空间" className="space-switch">
          {(Object.keys(tabs) as Tab[]).map((scope) => (
            <button
              key={scope}
              disabled={busy && !(transferring && scope === 'transfers')}
              aria-pressed={scope === tab}
              onClick={() => {
                session.feedback('')
                change(scope)
              }}
            >
              {tabs[scope]}
            </button>
          ))}
        </nav>
      )}
      {local && (
        <div className="local-privacy">
          <strong>未归属任何账号</strong> ·
          共用此系统账户的人也可查看。资料只保存在这台电脑，登录不会自动转入或上传。
          {user ? '转入账号后将从本机未归属列表移出。' : '请先登录，再选择要转入的资料。'}
        </div>
      )}
      {snapshot.offline && <aside>离线模式 · 可以导入和检查本地副本，重新验证后才能上传。</aside>}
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
      <Warning />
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
        <RemoteLibrary session={session} view={view} />
      ) : tab === 'transfers' ? (
        <TransferCenter session={session} view={view} />
      ) : (
        <div className="panels">
          <CaptureCenter
            session={session}
            library={tab}
            policy={view.status?.policy}
            filePanel={<FileImport session={session} library={tab} />}
          />
          <div inert={pending === 'mic' || pending === 'local-mic'}>
            <LibraryList session={session} library={tab} onClaim={() => change('account')} />
          </div>
        </div>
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
        <div className="pick">
          <Wave />
          <button
            disabled={busy}
            onClick={() => void run('select', () => window.ear.select(library), setFile)}
          >
            选择 M4A 文件
          </button>
        </div>
      )}
    </>
  )
}
