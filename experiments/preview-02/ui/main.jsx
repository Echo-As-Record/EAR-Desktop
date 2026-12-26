import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { errorText, request } from './bridge.mjs'
import { Access } from './Access.jsx'
import { Editor } from './Editor.jsx'
import './lab.css'

function today() {
  const now = new Date()
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
}

function App() {
  const [user, setUser] = useState('alpha')
  const [modules, setModules] = useState([])
  const [active, setActive] = useState(null)
  const [settings, setSettings] = useState(null)
  const [date, setDate] = useState(today)
  const [problem, setProblem] = useState('')
  const [loading, setLoading] = useState(false)
  const generation = useRef(0)
  const canLeave = useRef(() => true)

  // Invalidate the old view synchronously before switching the simulated account,
  // opening a different installation, or handing control to permission settings.
  function reset(reason = '') {
    setActive(null)
    setSettings(null)
    setProblem(reason)
    setLoading(false)
    return ++generation.current
  }

  async function catalog(who = user, reason = '') {
    const id = reset(reason)
    setModules([])
    setUser(who)
    setLoading(true)
    try {
      const list = await request('list', who)
      if (id !== generation.current) return
      setModules(list)
      return list
    } catch (error) {
      if (id === generation.current) setProblem(errorText(error))
    } finally {
      if (id === generation.current) setLoading(false)
    }
  }

  async function open(mod) {
    const id = reset()
    setLoading(true)
    try {
      const selection = await request('open', mod.installation_id)
      if (id === generation.current && selection.user === user) setActive(selection)
    } catch (error) {
      if (id === generation.current) await catalog(user, errorText(error))
    } finally {
      if (id === generation.current) setLoading(false)
    }
  }

  useEffect(() => {
    void catalog()
    return () => {
      generation.current++
    }
  }, [])

  function manage(mod) {
    if (!canLeave.current()) return
    reset()
    setSettings(mod)
  }

  async function saveAccess(body) {
    const id = ++generation.current
    const updated = await request('access', settings.installation_id, body)
    if (generation.current !== id) return
    const list = await catalog()
    const current = list?.find((m) => m.installation_id === updated.installation_id)
    if (
      generation.current === id + 1 &&
      current?.enabled &&
      current.availability !== 'unavailable'
    ) {
      await open(current)
    }
  }

  return (
    <main>
      <aside>
        <h1>
          EAR <span>Preview</span>
        </h1>
        <label>
          模拟账号
          <select
            aria-label="模拟账号"
            value={user}
            onChange={(e) => {
              if (canLeave.current()) void catalog(e.target.value)
            }}
          >
            <option>alpha</option>
            <option>beta</option>
          </select>
        </label>
        <div className="bar">
          <b>应用目录</b>
          <button
            aria-label="刷新目录"
            onClick={() => {
              if (canLeave.current()) void catalog()
            }}
          >
            ↻
          </button>
        </div>
        <nav aria-label="模拟应用">
          {modules.map((mod) => {
            const current = active?.mod.installation_id === mod.installation_id
            const unavailable = mod.availability === 'unavailable'
            return (
              <div className="entry" key={mod.installation_id}>
                <button
                  aria-label={mod.name}
                  className={current ? 'current' : ''}
                  aria-current={current ? 'page' : undefined}
                  disabled={!mod.enabled || unavailable}
                  onClick={() => {
                    if (canLeave.current()) void open(mod)
                  }}
                >
                  {mod.name}
                  <small>
                    {!mod.enabled
                      ? '未启用'
                      : unavailable
                        ? '暂不可用'
                        : mod.availability === 'partial'
                          ? '部分可用'
                          : '已启用'}
                  </small>
                </button>
                <button aria-label={mod.name + '权限'} onClick={() => manage(mod)}>
                  权限
                </button>
              </div>
            )
          })}
        </nav>
        <footer>
          <b>本机模拟 · 0.2</b>
          <p>
            仅限合成数据
            <br />
            不连接正式服务
          </p>
        </footer>
      </aside>
      <div className="page">
        <header>
          <h1>{settings ? '应用权限' : (active?.page.title ?? '应用实验室')}</h1>
          <span>本地预览 · 仅限合成数据</span>
        </header>
        {problem && <p role="alert">{problem}</p>}
        {settings ? (
          <Access
            key={settings.installation_id}
            mod={settings}
            cancel={() => catalog()}
            done={saveAccess}
          />
        ) : active ? (
          <Editor
            key={JSON.stringify([active.ticket, date])}
            selection={active}
            date={date}
            canLeave={canLeave}
            selectDate={setDate}
            access={() => manage(active.mod)}
            refreshCatalog={(why) => catalog(user, why)}
          />
        ) : (
          <section className="sheet">
            <h2>{loading ? '正在读取…' : '选择一个应用'}</h2>
            <p>从应用目录打开已启用的应用，或查看各应用的独立权限。</p>
            <p>仅使用虚构内容。草稿保存在本轮实验的临时目录，不提供正式数据保护。</p>
          </section>
        )}
      </div>
    </main>
  )
}

createRoot(document.getElementById('root')).render(<App />)
