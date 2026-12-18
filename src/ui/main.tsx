import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { Brand, Wave, Warning } from './Brand'
import { Connection } from './Connection'
import { Workspace } from './Workspace'
import { useSession } from './useSession'
import './styles.css'

function App() {
  const session = useSession()
  const { user, origin } = session.snapshot
  return (
    <main aria-label="EAR Desktop">
      {user ? (
        <Workspace session={session} key={`${origin}/${user.id}`} />
      ) : (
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
              <Warning />
              {session.pending === 'init' ? (
                <div role="status">正在核验会话…</div>
              ) : (
                <Connection session={session} key={origin} />
              )}
            </div>
          </section>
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
