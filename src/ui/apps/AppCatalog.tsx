import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AppSummary, AppChange, AppPermission } from '../../contracts/apps'
import type { Reply } from '../../contracts/desktop'
import type { Session } from '../useSession'
import { Empty, Icon } from '../Icon'

const labels: Record<AppPermission, string> = {
  'records.read': '全部记录（含未来类型）',
  'raw_data.read_metadata': '原始数据列表及信息',
  'raw_data.read_content': '已知原始文件内容',
  'model.invoke': '模型调用',
  'data.egress': '指定范围外发',
  'background.run': '后台运行',
}

export function AppMark({ app }: { app: AppSummary }) {
  const color = Array.from(app.id).reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 4, 0)
  return (
    <span className="app-mark" aria-hidden="true" data-color={color}>
      {Array.from(app.name)[0]}
    </span>
  )
}

export function useCatalog(session: Session) {
  const { user, origin, offline } = session.snapshot
  const [items, setItems] = useState<AppSummary[]>([])
  const [pending, setPending] = useState(false)
  const [issue, setIssue] = useState('')
  const seq = useRef(0)
  const lifetime = useRef(0)
  useLayoutEffect(
    () => () => {
      lifetime.current++
    },
    [origin, user?.id],
  )
  const current = useRef(session)
  current.current = session
  const invoke = useCallback(async <T,>(operation: () => Promise<Reply<T>>): Promise<T> => {
    const epoch = lifetime.current
    const account = current.current.snapshot.user?.id
    const reply = await operation()
    if (lifetime.current !== epoch || current.current.snapshot.user?.id !== account)
      throw { code: 'session', error: '账号已切换。' }
    if (reply.ok) return reply.value
    if (reply.code === 'session' || reply.code === 'instance-mismatch')
      current.current.lock(reply.error)
    else if (reply.code === 'network' || reply.code === 'timeout') {
      const state = await window.ear.state()
      if (
        state.ok &&
        lifetime.current === epoch &&
        current.current.snapshot.user?.id === account &&
        state.value.user?.id === account
      )
        current.current.sync(state.value)
    }
    throw reply
  }, [])
  const refresh = useCallback(async () => {
    const generation = ++seq.current
    if (!current.current.snapshot.user || current.current.snapshot.offline) {
      setItems([])
      setPending(false)
      return
    }
    setPending(true)
    setIssue('')
    try {
      const list = await invoke(() => window.ear.appsList())
      if (generation === seq.current) setItems(list)
    } catch (error) {
      if (generation === seq.current) {
        setIssue((error as { error?: string }).error ?? '暂时无法获取应用，请重试。')
        setItems([])
      }
    } finally {
      if (generation === seq.current) setPending(false)
    }
  }, [invoke])
  useEffect(() => {
    let mounted = true
    void Promise.resolve().then(() => {
      if (mounted) void refresh()
    })
    return () => {
      mounted = false
      seq.current++
    }
  }, [user?.id, origin, offline, refresh])
  async function change(app: AppSummary, action: AppChange) {
    if (pending || current.current.busy) return
    const epoch = lifetime.current
    setIssue('')
    await current.current.run(
      'appChange',
      () =>
        window.ear.appChange(app.installation_id, app.app_revision, app.policy_revision, action),
      (next) => {
        setItems((list) =>
          list.map((item) => (item.installation_id === next.installation_id ? next : item)),
        )
        current.current.feedback(
          '',
          action === 'add'
            ? `已添加「${app.name}」，可从侧栏打开。`
            : action === 'remove'
              ? '已移除应用，已有文档仍保留。'
              : '已撤回授权。',
        )
      },
    )
    if (epoch === lifetime.current) await refresh()
  }
  return { items, pending, issue, refresh, invoke, change }
}

export function AppCatalog({
  catalog,
  open,
  busy,
}: {
  catalog: ReturnType<typeof useCatalog>
  open: (app: AppSummary) => void
  busy: boolean
}) {
  const { items, issue, pending, refresh, change } = catalog
  return (
    <div className="app-catalog">
      <div className="row">
        <p>添加到侧栏即可使用。需要额外权限时，应用会单独询问。</p>
        <button className="quiet" disabled={busy || pending} onClick={() => void refresh()}>
          <Icon name="refresh" size={15} />
          刷新
        </button>
      </div>
      {issue ? (
        <div role="alert">{issue}</div>
      ) : items.length === 0 ? (
        <Empty
          icon="apps"
          title={pending ? '正在查找应用…' : '这台服务器还没有可用应用'}
          hint={pending ? '' : '服务器提供应用后，可在这里添加。'}
        />
      ) : null}
      <div className="app-grid">
        {items.map((app) => {
          const disabled = busy || pending
          const unavailable = app.availability === 'unavailable'
          return (
            <article key={app.installation_id}>
              <div className="catalog-title">
                <AppMark app={app} />
                <div>
                  <h2>{app.name}</h2>
                  <small>
                    版本 {app.version} ·{' '}
                    {unavailable
                      ? '暂不可用'
                      : app.availability === 'partial'
                        ? '部分功能可用'
                        : app.enabled
                          ? '已添加'
                          : '可添加'}
                  </small>
                </div>
              </div>
              <div className="app-grants">
                {app.granted_permissions.length ? (
                  <>
                    <b>已允许</b> {app.granted_permissions.map((k) => labels[k]).join('、')}
                    {app.egress_scopes
                      .filter((s) => app.granted_scope_ids.includes(s.id))
                      .map((s) => (
                        <small key={s.id}>
                          {s.target} · {s.purpose} · {s.categories.join('、')}
                        </small>
                      ))}
                  </>
                ) : (
                  <span>
                    <Icon name="check" size={16} />
                    未授予额外权限
                  </span>
                )}
              </div>
              <div className="actions">
                {app.enabled ? (
                  <>
                    <button
                      className="link danger"
                      disabled={disabled}
                      onClick={() => void change(app, 'remove')}
                    >
                      移除
                    </button>
                    {app.granted_permissions.length > 0 && (
                      <button
                        className="link"
                        disabled={disabled}
                        onClick={() => void change(app, 'revoke')}
                      >
                        撤回授权
                      </button>
                    )}
                    <button disabled={disabled || unavailable} onClick={() => open(app)}>
                      打开
                    </button>
                  </>
                ) : (
                  <button
                    disabled={disabled || unavailable}
                    onClick={() => void change(app, 'add')}
                  >
                    <Icon name="plus" size={15} />
                    添加
                  </button>
                )}
              </div>
            </article>
          )
        })}
      </div>
    </div>
  )
}
