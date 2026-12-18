import { StrictMode, useEffect, useRef, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import {
  TEST_ORIGIN,
  type DesktopBridge,
  type Reply,
  type Selection,
  type Snapshot,
  type Item,
} from '../contracts/desktop'
import './styles.css'

declare global {
  interface Window {
    ear: DesktopBridge
  }
}

const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || null
const empty: Snapshot = { info: null, user: null, items: [] }
const bytes = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1048576
      ? `${(n / 1024).toFixed(1)} KB`
      : `${(n / 1048576).toFixed(2)} MB`
function duration(ms: number) {
  return `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(3).padStart(6, '0')}`
}

function Brand() {
  return (
    <div className="brand">
      <svg width="38" height="38" viewBox="0 0 40 40" fill="none" aria-hidden="true">
        <rect width="40" height="40" rx="13" fill="#146657" />
        <path
          stroke="#c1f9d6"
          strokeWidth="3.4"
          strokeLinecap="round"
          d="M8 18v5m6-11v16m6-20v24m6-17v10m6-8v5"
        />
      </svg>
      EAR <span>Desktop</span>
    </div>
  )
}

function Wave() {
  return (
    <svg className="wave" aria-hidden="true" viewBox="0 0 480 220" fill="none">
      {Array.from({ length: 81 }, (_, i) => {
        const t = i / 80
        const shape =
          Math.exp(-((t - 0.35) ** 2) / 0.013) + 0.64 * Math.exp(-((t - 0.69) ** 2) / 0.018)
        const h = 2 + shape * (41 + 31 * Math.sin(i * 7) ** 2 + 18 * Math.cos(i * 13) ** 2)
        return (
          <path
            key={i}
            d={`M${i * 6} ${110 - h}V${110 + h}`}
            stroke={i === 38 ? '#e3fa9c' : 'currentColor'}
            strokeWidth="3"
            strokeLinecap="round"
            opacity={i > 38 ? 0.58 : 1}
          />
        )
      })}
      <path d="M228 6V214" stroke="#e3fa9c" />
      <circle cx="228" cy="6" r="4" fill="#e3fa9c" />
    </svg>
  )
}

function Warning() {
  return (
    <aside>
      <svg
        width="18"
        height="18"
        viewBox="0 0 20 20"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        aria-hidden="true"
      >
        <path d="M10 2 19 18H1Z" strokeLinejoin="round" />
        <path d="M10 7v5m0 1.5V15" />
      </svg>
      <div>
        <strong>仅限合成样本</strong>
        <br />
        请使用测试账号，禁止导入或上传真实录音及个人信息。
      </div>
    </aside>
  )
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

function App() {
  const [snapshot, setSnapshot] = useState(empty)
  const [pending, setPending] = useState('init')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [localExit, setLocalExit] = useState(false)
  const [file, setFile] = useState<Selection | null>(null)
  const initialized = useRef(false)
  const busy = Boolean(pending)
  const { info, user, items } = snapshot
  function sync(next: Snapshot) {
    setSnapshot(next)
    if (!next.user) {
      setFile(null)
      setLocalExit(false)
    }
  }
  async function run<T>(key: string, action: () => Promise<Reply<T>>, apply: (value: T) => void) {
    setPending(key)
    setError('')
    setNotice('')
    try {
      const response = await action()
      if (response.ok) apply(response.value)
      else {
        setError(
          response.code === 'copy-incomplete'
            ? `${response.error} 可使用「检查副本」重新核验。`
            : response.error,
        )
        if (key === 'logout') setLocalExit(true)
        const current = await window.ear.state()
        sync(current.ok ? current.value : empty)
      }
    } catch {
      sync(empty)
      setError('无法读取桌面服务状态，请重新连接。')
    } finally {
      setPending('')
    }
  }
  function connect() {
    void run(
      'connect',
      async () => {
        const current = await window.ear.state()
        if (!current.ok || current.value.user) return current
        const result = await window.ear.connect()
        if (!result.ok) return result
        return { ok: true as const, value: { ...current.value, info: result.value } }
      },
      sync,
    )
  }
  useEffect(() => {
    if (!initialized.current) {
      initialized.current = true
      connect()
    }
  }, [])
  useEffect(() => {
    if (!user || busy) return
    let active = true
    const interval = window.setInterval(() => {
      void window.ear
        .state()
        .then((current) => {
          if (active && current.ok && !current.value.user) {
            sync(current.value)
            setNotice('')
            setError('会话已失效，请重新登录。')
          }
        })
        .catch(() => {
          /* 下次操作仍会在主进程校验身份 */
        })
    }, 45000)
    return () => {
      active = false
      window.clearInterval(interval)
    }
  }, [user, busy])
  function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!info || busy) return
    const fields = new FormData(event.currentTarget)
    const password = event.currentTarget.querySelector<HTMLInputElement>('#password')
    if (password) password.value = ''
    void run(
      'login',
      () => window.ear.login(String(fields.get('username')), String(fields.get('password'))),
      sync,
    )
  }
  const logout = (localOnly: boolean) =>
    void run(localOnly ? 'local' : 'logout', () => window.ear.logout(localOnly), sync)
  const target = (
    <div className="target">
      <span className={info ? 'online' : ''}>{info ? '已连接' : busy ? '连接中…' : '未连接'}</span>
      <code>{TEST_ORIGIN}</code>
    </div>
  )
  const message = error ? (
    <div role="alert">{error}</div>
  ) : notice ? (
    <div role="status">{notice}</div>
  ) : null
  return (
    <main aria-label="EAR Desktop">
      {!user ? (
        <div className="login">
          <section className="art">
            <Brand />
            <div className="graphic">
              <Wave />
              <div className="scale">
                00:00<span>00:15</span>00:30
              </div>
            </div>
            <div>
              <div className="eyebrow">EAR / AUDIO WORKSPACE</div>
              <h1>音频工作台</h1>
              <p>导入 M4A · 保存本地副本 · 手动上传</p>
            </div>
          </section>
          <section className="signin">
            <div>
              <div className="eyebrow">测试环境</div>
              <h2>登录 EAR</h2>
              {target}
              <Warning />
              {message}
              <form onSubmit={login} autoComplete="off">
                <label htmlFor="username">用户名</label>
                <input
                  id="username"
                  name="username"
                  placeholder="测试账号用户名"
                  autoComplete="off"
                  required
                  disabled={busy}
                />
                <label htmlFor="password">密码</label>
                <input
                  id="password"
                  type="password"
                  name="password"
                  autoComplete="off"
                  placeholder="输入密码"
                  required
                  disabled={busy}
                />
                <button className="wide" disabled={!info || busy}>
                  {pending === 'login' ? '登录中…' : '登录'}
                </button>
              </form>
              {!info && !busy && (
                <button className="quiet wide" onClick={connect}>
                  重新连接
                </button>
              )}
              <small>会话令牌仅保存在内存中，关闭应用后需重新登录。</small>
            </div>
          </section>
        </div>
      ) : (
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
            {target}
          </div>
          <Warning />
          {message}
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
                    busy={busy}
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
      )}
    </main>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('缺少根节点')
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
