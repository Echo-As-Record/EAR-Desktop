import { useState, type FormEvent } from 'react'
import type { Selection, Item } from '../contracts/desktop'
import { Brand, Warning, Wave } from './Brand'
import { Target, Message } from './Connection'
import type { Session } from './useSession'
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

function Row({
  item,
  upload,
  busy,
  active,
}: {
  item: Item
  upload: () => void
  busy: boolean
  active: boolean
}) {
  const { metadata: m, receipt: r } = item
  return (
    <article>
      <div className="row">
        <div>
          <b>{m.file_name}</b>
          <small>
            {new Date(m.started_at).toLocaleString('zh-CN')} · {bytes(m.file_size_bytes)}
          </small>
        </div>
        <button className={r ? 'quiet' : ''} disabled={busy} onClick={upload}>
          {active ? '上传中…' : r ? '重传验证' : '上传'}
        </button>
      </div>
      {r ? (
        <details>
          <summary>已上传 · {new Date(r.uploaded_at).toLocaleString('zh-CN')} · 查看回执</summary>
          <code>
            ID：{r.id}
            <br />
            大小：{r.file_size_bytes} 字节
            <br />
            SHA-256：{r.sha256}
            <br />
            上传时间：{r.uploaded_at}
          </code>
        </details>
      ) : (
        <small>已保存到本地 · 待上传</small>
      )}
    </article>
  )
}

export function Workspace({ session }: { session: Session }) {
  const { pending, busy, sync, run, snapshot, localExit } = session
  const { user, items } = snapshot
  const [file, setFile] = useState<Selection | null>(null)
  if (!user) return null
  const setNotice = (success: string) => session.feedback('', success)
  const logout = (localOnly: boolean) =>
    void run(localOnly ? 'local' : 'logout', () => window.ear.logout(localOnly), sync)
  return (
    <div className="workspace">
      <header>
        <Brand />
        <div className="account">
          <b>{user.username}</b>
          <button className="quiet" disabled={busy} onClick={() => logout(false)}>
            退出登录
          </button>
        </div>
      </header>
      <div className="heading">
        <h1>音频工作台</h1>
        <Target snapshot={snapshot} />
      </div>
      <div className="session-line">
        <span>
          {snapshot.remembered ? '已记住登录' : '仅本次登录'} · 有效期至{' '}
          {new Date(snapshot.expiresAt!).toLocaleString('zh-CN')}
        </span>
        <button className="link" disabled={busy} onClick={() => session.refresh()}>
          {pending === 'refresh' || pending === 'background' ? '验证中…' : '重新验证'}
        </button>
      </div>
      {snapshot.offline && <aside>离线模式 · 可以导入和检查本地副本，重新验证后才能上传。</aside>}
      <Warning />
      <Message session={session} />
      {localExit && (
        <div className="fallback">
          服务器退出未确认。仅退出本机后，远端会话可能仍有效。
          <button className="quiet" disabled={busy} onClick={() => logout(true)}>
            仅退出本机
          </button>
        </div>
      )}
      <div className="panels">
        <section>
          <h2>导入录音</h2>
          <p>先保存本地副本，不会自动上传。</p>
          {file ? (
            <ImportEditor
              file={file}
              busy={busy}
              cancel={() => setFile(null)}
              save={(startedAt, voiceRecorder, note) =>
                void run(
                  'save',
                  () => window.ear.save({ startedAt, timezone, voiceRecorder, note }),
                  (next) => {
                    sync(next)
                    setFile(null)
                    setNotice('已保存到本地')
                  },
                )
              }
            />
          ) : (
            <div className="pick">
              <Wave />
              <button
                disabled={busy}
                onClick={() => void run('select', () => window.ear.select(), setFile)}
              >
                选择 M4A 文件
              </button>
            </div>
          )}
        </section>
        <section>
          <h2>
            本地副本 <span className="count">{items.length}</span>
          </h2>
          <p>点击上传，将所选录音发送至当前测试账号。</p>
          <button
            className="quiet"
            disabled={busy}
            onClick={() =>
              void run(
                'audit',
                () => window.ear.audit(),
                ({ snapshot, incomplete, orphaned }) => {
                  sync(snapshot)
                  setNotice(
                    `检查完成：${snapshot.items.length} 份可用，${incomplete} 份缺失或损坏，${orphaned} 个未登记文件。未删除任何文件。`,
                  )
                },
              )
            }
          >
            {pending === 'audit' ? '正在检查…' : '检查副本'}
          </button>
          {items.length === 0 ? (
            <div className="empty">暂无录音</div>
          ) : (
            items.map((item) => (
              <Row
                key={item.metadata.id}
                item={item}
                busy={busy || snapshot.offline}
                active={pending === item.metadata.id}
                upload={() =>
                  void run(
                    item.metadata.id,
                    () => window.ear.upload(item.metadata.id),
                    (next) => {
                      sync(next)
                      setNotice('上传成功')
                    },
                  )
                }
              />
            ))
          )}
        </section>
      </div>
    </div>
  )
}
