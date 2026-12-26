import { useState, type FormEvent } from 'react'
import type { Info, Snapshot } from '../contracts/desktop'
import type { Session } from './useSession'
import { Icon } from './Icon'

export function environmentLabel(snapshot: Snapshot) {
  return snapshot.environment === 'staging'
    ? '联调实例'
    : snapshot.environment === 'production'
      ? '正式实例'
      : '用途未核实'
}

export function Target({ snapshot }: { snapshot: Snapshot }) {
  const { offline, info, origin } = snapshot
  return (
    <div className="target">
      <span className={offline ? 'offline' : info ? 'online' : ''}>
        {offline ? '离线' : info ? '已连接' : '未连接'}
      </span>
      <code title={origin}>{origin}</code>
      <small>{environmentLabel(snapshot)}</small>
    </div>
  )
}

export function Message({ session }: { session: Session }) {
  const { error, notice, snapshot } = session
  return (
    <>
      {snapshot.warning && <aside>{snapshot.warning}</aside>}
      {error ? (
        <div role="alert">{error}</div>
      ) : notice ? (
        <div role="status" className="session-notice">
          {notice}
          <button className="plain" aria-label="关闭提示" onClick={() => session.feedback('')}>
            <Icon name="close" size={14} />
          </button>
        </div>
      ) : null}
    </>
  )
}

export function ServerForm({ session, back }: { session: Session; back: () => void }) {
  const [candidate, setCandidate] = useState<{ origin: string; info: Info } | null>(null)
  const [address, setAddress] = useState('')
  const { run, busy, pending, sync, feedback } = session
  function discover(event: FormEvent) {
    event.preventDefault()
    if (candidate || busy) return
    const input = address.trim()
    if (!/^https:\/\/[^\s@/?#\\%]+\/?$/i.test(input) || !URL.canParse(input))
      return feedback('请输入 HTTPS 服务器地址，不含账号、路径或参数。')
    const origin = new URL(input).origin
    void run(
      'discover',
      () => window.ear.discover(origin),
      (info) => setCandidate({ origin, info }),
    )
  }
  return (
    <>
      <h2>更换服务器</h2>
      <p>仅连接可信的 HTTPS 服务。检查时不发送账号或密码。</p>
      <Message session={session} />
      <form onSubmit={discover}>
        <label htmlFor="origin">服务器地址</label>
        <input
          id="origin"
          type="url"
          autoComplete="off"
          placeholder="https://ear.example.org"
          value={address}
          required
          disabled={busy}
          onChange={(e) => {
            setAddress(e.target.value)
            setCandidate(null)
            feedback('')
          }}
        />
        {!candidate && (
          <button className="wide" disabled={busy}>
            {pending === 'discover' ? '检查中…' : '检查服务器'}
          </button>
        )}
      </form>
      {candidate && (
        <div className="confirmed">
          <dl>
            <dt>将连接到</dt>
            <dd>
              <code>{candidate.origin}</code>
            </dd>
            <dt>实例 ID</dt>
            <dd>
              <code>{candidate.info.instance_id}</code>
            </dd>
            <dt>版本与模式</dt>
            <dd>
              {candidate.info.server_version} ·{' '}
              {candidate.info.api_versions.includes('dev0-2') ? 'dev0-2' : 'dev0-1'} ·{' '}
              {candidate.info.mode}
            </dd>
          </dl>
          <p>请与管理员核对以上信息。切换后需重新登录，不迁移原账号的本地副本。</p>
          <button
            className="wide"
            disabled={busy}
            onClick={() =>
              void run(
                'configure',
                () => window.ear.configure(candidate.origin, candidate.info.instance_id),
                (next) => {
                  back()
                  sync(next)
                  feedback('', '服务器已切换，请登录。')
                },
              )
            }
          >
            {pending === 'configure' ? '切换中…' : '确认切换'}
          </button>
        </div>
      )}
      <button className="quiet wide" disabled={busy} onClick={back}>
        返回登录
      </button>
    </>
  )
}

export function Connection({ session }: { session: Session }) {
  const [mode, setMode] = useState<'server' | 'login' | 'register'>('login')
  const { snapshot, pending, busy, run, sync, feedback, connect } = session
  const registering = mode === 'register'
  function change(next: typeof mode) {
    setMode(next)
    feedback('')
  }
  if (mode === 'server') return <ServerForm session={session} back={() => change('login')} />
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!snapshot.info || busy) return
    const form = event.currentTarget
    const fields = new FormData(form)
    const username = String(fields.get('username'))
    const password = String(fields.get('password'))
    if (registering && fields.get('confirm') !== password) return feedback('两次输入的密码不一致。')
    for (const field of form.querySelectorAll<HTMLInputElement>('input[type=password]'))
      field.value = ''
    if (registering) {
      const displayName = String(fields.get('displayName')).trim()
      void run(
        'register',
        () => window.ear.register({ username, password, ...(displayName ? { displayName } : {}) }),
        () => {
          setMode('login')
          feedback('', '注册成功，请使用新账号登录。')
        },
      )
    } else {
      const remember = fields.has('remember')
      void run('login', () => window.ear.login(username, password, remember), sync)
    }
  }
  return (
    <>
      <h2>{registering ? '注册 EAR 账号' : '登录 EAR'}</h2>
      <div className="server-line">
        <Target snapshot={snapshot} />
        <button className="link" disabled={busy} onClick={() => change('server')}>
          更换服务器
        </button>
      </div>
      <Message session={session} />
      {snapshot.pendingRecheck && !registering && (
        <div className="actions">
          <button disabled={busy} onClick={() => session.refresh()}>
            重新验证已保存的登录
          </button>
          <button
            disabled={busy}
            className="quiet"
            onClick={() => void run('local', () => window.ear.logout(true), sync)}
          >
            忘记此登录
          </button>
        </div>
      )}
      <form key={mode} onSubmit={submit} autoComplete="off">
        <label htmlFor="username">用户名</label>
        <input
          id="username"
          name="username"
          placeholder={registering ? '3–32 位字母、数字、短横线或下划线' : '测试账号用户名'}
          required
          autoComplete="off"
          disabled={busy}
        />
        {registering && (
          <>
            <label htmlFor="displayName">展示名（选填）</label>
            <input
              id="displayName"
              name="displayName"
              placeholder="默认使用用户名"
              disabled={busy}
            />
          </>
        )}
        <label htmlFor="password">密码</label>
        <input
          id="password"
          name="password"
          type="password"
          required
          autoComplete="off"
          placeholder={registering ? '8–128 个字符，使用专用测试密码' : '输入密码'}
          disabled={busy}
        />
        {registering ? (
          <>
            <label htmlFor="confirm">确认密码</label>
            <input
              id="confirm"
              type="password"
              name="confirm"
              autoComplete="off"
              placeholder="再次输入密码"
              required
              disabled={busy}
            />
          </>
        ) : (
          <label className="remember">
            <input type="checkbox" name="remember" disabled={busy} />
            记住登录
          </label>
        )}
        <button className="wide" disabled={busy || !snapshot.info}>
          {registering
            ? pending === 'register'
              ? '注册中…'
              : '创建账号'
            : pending === 'login'
              ? '登录中…'
              : '登录'}
        </button>
      </form>
      {!snapshot.info && !busy && (
        <button className="quiet wide" onClick={() => connect()}>
          重新连接
        </button>
      )}
      <small>
        {registering ? '注册不会保存密码或自动登录。' : '仅在私人电脑上记住登录。EAR 不保存密码。'}
      </small>
      <button
        className="link switch"
        disabled={busy || (!registering && !snapshot.info)}
        onClick={() => change(registering ? 'login' : 'register')}
      >
        {registering ? '返回登录' : '注册账号'}
      </button>
    </>
  )
}
