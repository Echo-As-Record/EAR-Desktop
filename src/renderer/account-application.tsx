import { useEffect, useState } from 'react'
import type { ApplicationPage } from '../shared/ear.js'
import type { BuiltInApp } from '../shared/preview-apps.js'
import { dayRange, localDay, monday } from './calendar.js'
import { Icon } from './icon.js'
import './account-application.css'

export function AccountApplication({ app, configured, signedIn, onLogin, onBack }: {
  app: BuiltInApp; configured: boolean; signedIn: boolean; onLogin?: () => void; onBack(): void
}) {
  const [week, setWeek] = useState(() => monday(new Date()))
  const [revision, setRevision] = useState(0)
  const weekly = app.id === 'weekly_report'
  return <div className="app-page account-app">
    <header className="hosted-module-bar">
      <button type="button" aria-label="返回应用工作台" onClick={onBack}><Icon name="arrow-left" /></button>
      <h1>{app.name}</h1>
      {signedIn && <button onClick={() => setRevision(v => v + 1)}><Icon name="refresh" /> 刷新</button>}
    </header>
    {!onLogin ? <p className="muted">当前处于离线状态，暂无可显示的记录。</p>
      : !configured ? <><p>尚未配置 EAR 服务地址，无法读取账号数据。</p><button className="primary" onClick={onLogin}>设置服务地址</button></>
      : !signedIn ? <button onClick={onLogin}>登录 EAR 查看{app.name}</button>
      : <>
        {weekly && <div className="account-week">
          <button onClick={() => setWeek(localDay(week, -7))}>上一周</button>
          <strong>{week.toLocaleDateString()} – {localDay(week, 6).toLocaleDateString()}</strong>
          <button onClick={() => setWeek(localDay(week, 7))}>下一周</button>
          <button onClick={() => setWeek(monday(new Date()))}>本周</button>
        </div>}
        <AccountRecords key={week.toISOString() + revision} app={app} week={week} />
      </>}
  </div>
}

function AccountRecords({ app, week }: { app: BuiltInApp; week: Date }) {
  const [page, setPage] = useState<ApplicationPage>({ items: [], nextCursor: null })
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let current = true
    const range = app.id === 'weekly_report'
      ? { start: dayRange(week).start, end: dayRange(localDay(week, 6)).end } : undefined
    void window.ear.application(app.id, cursor, range).then(result => {
      if (!current) return
      if (!result.ok) { setFailed(true); return }
      setPage(old => {
        const items = new Map([...old.items, ...result.value.items].map(item => [item.id, item]))
        const rows = [...items.values()]
        if (app.id !== 'person_memory') rows.sort((a, b) =>
          (a.at ? Date.parse(a.at) : Infinity) - (b.at ? Date.parse(b.at) : Infinity))
        return { items: rows, nextCursor: result.value.nextCursor }
      })
    }).catch(() => { if (current) setFailed(true) }).finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [app, cursor, week])
  return <>
    {page.items.map(item => <article className="surface-panel" key={item.id}>
      {item.at && <time dateTime={item.at}>{new Date(item.at).toLocaleString()}</time>}
      <p>{item.title}</p>
      {item.detail && <small>{item.detail}</small>}
    </article>)}
    {loading ? <p role="status">正在读取 EAR 数据…</p>
      : failed ? <p role="alert">无法读取记录，请检查账号权限和连接后刷新。</p>
      : <>
        {!page.items.length && <p>{page.nextCursor ? '当前页没有符合条件的记录。' : '暂无符合条件的记录。'}</p>}
        {page.nextCursor && <button onClick={() => { setLoading(true); setCursor(page.nextCursor) }}>加载更多</button>}
      </>}
  </>
}
