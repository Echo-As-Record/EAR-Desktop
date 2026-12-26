import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AppSummary, AppGrant, AppChange, AppPermission } from '../../contracts/apps'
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
  const { user, origin, offline, info } = session.snapshot
  const supported = !!info?.api_versions.includes('dev0-2')
  const [items, setItems] = useState<AppSummary[]>([])
  const [grants, setGrants] = useState<AppGrant[]>([])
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
    if (!current.current.snapshot.user || current.current.snapshot.offline || !supported) {
      setItems([])
      setGrants([])
      setPending(false)
      return
    }
    setPending(true)
    setIssue('')
    try {
      const [list, personal] = await Promise.allSettled([
        invoke(() => window.ear.appsList()),
        invoke(() => window.ear.appGrants()),
      ])
      if (generation !== seq.current) return
      setItems(list.status === 'fulfilled' ? list.value : [])
      setGrants(personal.status === 'fulfilled' ? personal.value : [])
      if (list.status === 'rejected') setIssue('未能读取在线应用。已保留本机草稿，请稍后刷新。')
      else if (personal.status === 'rejected') setIssue('个人授权列表未能加载，暂时不能移除应用。')
    } catch (error) {
      if (generation === seq.current) {
        setIssue((error as { error?: string }).error ?? '暂时无法获取应用，请重试。')
        setItems([])
        setGrants([])
      }
    } finally {
      if (generation === seq.current) setPending(false)
    }
  }, [invoke, supported])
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
  async function remove(grant: AppGrant) {
    if (pending || current.current.busy) return
    const epoch = lifetime.current
    await current.current.run(
      'appRemove',
      () => window.ear.appRemove(grant.id, grant.policy_revision),
      () => {
        setItems((list) => list.filter((m) => m.id !== grant.id))
        setGrants((list) => list.filter((m) => m.id !== grant.id))
        current.current.feedback('', '已撤销授权，已有文档仍保留。')
      },
    )
    if (epoch === lifetime.current) await refresh()
  }
  async function change(app: AppSummary, action: AppChange) {
    if (pending || current.current.busy) return
    const epoch = lifetime.current
    setIssue('')
    await current.current.run(
      'appChange',
      () => window.ear.appChange(app.id, app.app_revision, app.policy_revision, action),
      (next) => {
        setItems((list) => list.map((item) => (item.id === next.id ? next : item)))
        current.current.feedback(
          '',
          action === 'add' ? `已添加「${app.name}」，可从侧栏打开。` : '已撤回授权。',
        )
      },
    )
    if (epoch === lifetime.current) await refresh()
  }
  return { items, grants, supported, pending, issue, refresh, invoke, change, remove }
}

function Permissions({ grant }: { grant: AppGrant }) {
  return (
    <div className="app-grants">
      {grant.granted_permissions.length ? (
        <>
          <b>已允许</b> {grant.granted_permissions.map((k) => labels[k]).join('、')}
          {grant.granted_scopes.map((s) => (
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
  )
}

export function AppCatalog({
  catalog,
  open,
  busy,
  inspect,
}: {
  catalog: ReturnType<typeof useCatalog>
  open: (app: AppSummary) => void
  busy: boolean
  inspect: string | null
}) {
  const { items, grants, issue, pending, change, remove } = catalog
  const [query, setQuery] = useState('')
  const [expanded, setExpanded] = useState(inspect)
  const term = query.trim().toLowerCase()
  const visible = items.filter((m) =>
    [m.name, m.description, m.id].some((text) => text?.toLowerCase().includes(term)),
  )
  const retained = grants.filter(
    (g) => !items.some((app) => app.id === g.id && app.enabled) && g.id.includes(term),
  )
  function group(enabled: boolean) {
    const list = visible.filter((app) => app.enabled === enabled)
    if (!list.length) return null
    return (
      <section className="catalog-group">
        <h3>
          {enabled ? '已添加' : '可添加'}
          <span>{list.length}</span>
        </h3>
        {list.map((app) => {
          const grant = grants.find((g) => g.id === app.id)
          const disabled = busy || pending
          const details = expanded === app.id
          return (
            <article key={app.id}>
              <div className="catalog-line">
                <AppMark app={app} />
                <div className="catalog-title">
                  <h2>{app.name}</h2>
                  <small>{app.description || `版本 ${app.version}`}</small>
                </div>
                {enabled ? (
                  <button className="quiet" disabled={disabled} onClick={() => open(app)}>
                    打开
                  </button>
                ) : (
                  <button
                    className="add-choice"
                    disabled={disabled}
                    onClick={() => void change(app, 'add')}
                  >
                    <Icon name="plus" size={15} />
                    添加
                  </button>
                )}
                <button
                  className="plain inspect"
                  aria-label="应用详情"
                  title="详情与权限"
                  aria-expanded={details}
                  onClick={() => setExpanded(details ? null : app.id)}
                >
                  <Icon name="more" size={18} />
                </button>
              </div>
              {details && (
                <div className="catalog-details">
                  <small>
                    <code>{app.id}</code> · 版本 {app.version}
                  </small>
                  <Permissions grant={app} />
                  {enabled ? (
                    <div className="actions">
                      {!!app.granted_permissions.length && (
                        <button
                          className="link"
                          disabled={disabled}
                          onClick={() => void change(app, 'revoke')}
                        >
                          撤回授权
                        </button>
                      )}
                      <button
                        className="danger link"
                        disabled={disabled || !grant}
                        onClick={() => grant && void remove(grant)}
                      >
                        移除
                      </button>
                    </div>
                  ) : (
                    <small>添加不会授予额外权限。需要使用其他数据时，会单独向你确认。</small>
                  )}
                </div>
              )}
            </article>
          )
        })}
      </section>
    )
  }
  return (
    <div className="app-catalog">
      <div className="search">
        <Icon name="search" />
        <input
          type="search"
          aria-label="搜索应用"
          placeholder="搜索应用"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      {issue ? (
        <div role="alert">{issue}</div>
      ) : visible.length === 0 && retained.length === 0 ? (
        <Empty
          icon="apps"
          title={pending ? '正在查找应用…' : term ? '没有匹配的应用' : '这台服务器还没有可用应用'}
          hint={pending ? '' : term ? '试试应用名称或关键词' : '服务器提供应用后，可在这里添加。'}
        />
      ) : null}
      {group(true)}
      {group(false)}
      {!!retained.length && (
        <section className="catalog-group">
          <h3>
            已保留的授权<span>{retained.length}</span>
          </h3>
          <p>应用未启用或暂时不在线。撤销授权不会删除文档和草稿。</p>
          {retained.map((grant) => (
            <article key={grant.id} className="catalog-line">
              <div className="catalog-title">
                <b>{grant.id}</b>
                <Permissions grant={grant} />
              </div>
              <button
                className="link danger"
                disabled={pending || busy}
                onClick={() => void remove(grant)}
              >
                撤销授权
              </button>
            </article>
          ))}
        </section>
      )}
      {!!visible.length && (
        <p className="catalog-note">
          <Icon name="check" size={15} />
          添加到侧栏即可使用。需要额外权限时，应用会单独询问。
        </p>
      )}
    </div>
  )
}
