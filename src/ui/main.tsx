import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Brand, Wave, Warning } from './Brand'
import { Connection } from './Connection'
import { Workspace } from './Workspace'
import { useSession, type Session } from './useSession'
import './styles.css'

function App() {
  const session = useSession()
  const { user } = session.snapshot
  const [local, setLocal] = useState(false)
  const change = (next: boolean) => {
    session.feedback('')
    setLocal(next)
  }
  return (
    <main aria-label="EAR Desktop">
      {user || local || session.pending === 'local-mic' ? (
        <Workspace session={session} back={() => change(false)} />
      ) : (
        <SignedOut session={session} change={change} />
      )}
    </main>
  )
}

function SignedOut({ session, change }: { session: Session; change: (next: boolean) => void }) {
  return (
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
          <p>导入 M4A · 麦克风采集 · 原件传输</p>
        </div>
      </section>
      <section className="signin">
        <div>
          <div className="server-line">
            <div className="eyebrow">
              {session.snapshot.environment === 'staging'
                ? '内部联调'
                : session.snapshot.environment === 'production'
                  ? '正式服务'
                  : '自定义服务 · 用途未核实'}
            </div>
            <button
              className="quiet local-entry"
              disabled={session.busy && session.pending !== 'init'}
              onClick={() => change(true)}
            >
              本机资料
            </button>
          </div>
          <Warning />
          {session.pending === 'init' ? (
            <div role="status">正在核验会话…</div>
          ) : (
            <Connection session={session} key={session.snapshot.origin} />
          )}
        </div>
      </section>
    </div>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('缺少根节点')
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
