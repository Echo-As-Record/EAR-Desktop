import './styles.css'
import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Brand, Wave, Warning } from './Brand'
import { Icon } from './Icon'
import { Connection, ServerForm } from './Connection'
import { Workspace } from './Workspace'
import { useSession, type Session } from './useSession'

function App() {
  const session = useSession()
  const { user } = session.snapshot
  const [local, setLocal] = useState(false)
  const [server, setServer] = useState(false)
  const change = (next: boolean) => {
    session.feedback('')
    setServer(false)
    setLocal(next)
  }
  return (
    <main aria-label="EAR Desktop">
      {user || local || session.pending === 'local-mic' ? (
        <Workspace
          session={session}
          back={() => change(false)}
          openServer={() => {
            change(false)
            setServer(true)
          }}
        />
      ) : (
        <SignedOut session={session} change={change} server={server} />
      )}
    </main>
  )
}

function SignedOut({
  session,
  change,
  server,
}: {
  session: Session
  change: (next: boolean) => void
  server: boolean
}) {
  return (
    <div className="login">
      <section className="art">
        <Brand />
        <div className="intro">
          <h1>你的录音资料库</h1>
          <div className="graphic">
            <Wave />
          </div>
        </div>
        <button
          className="local-entry"
          aria-label="不登录，直接使用"
          disabled={session.busy && session.pending !== 'init'}
          onClick={() => change(true)}
        >
          <Icon name="local" size={22} />
          <span>
            不登录，直接使用<small>录音和导入的文件仅存本机</small>
          </span>
          <Icon name="forward" size={20} />
        </button>
      </section>
      <section className="signin">
        <div>
          {session.pending === 'init' ? (
            <div role="status">正在登录…</div>
          ) : server ? (
            <ServerForm session={session} back={() => change(false)} />
          ) : (
            <Connection session={session} key={session.snapshot.origin} />
          )}
          <Warning />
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
