import { Empty, Icon } from './Icon'
import type { UploadJob } from '../contracts/desktop'
import type { SettingsGroup } from './SettingsDialog'
import type { Session } from './useSession'
import type { TransferView } from './useTransfers'

export const states = {
  queued: '排队中',
  sending: '上传中',
  waiting: '等待重试',
  paused: '已暂停',
  blocked: '需要处理',
}

export function bytes(n: number) {
  if (n < 1024) return `${n} B`
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 ** 2).toFixed(2)} MB`
}

export function Progress({ done, total }: { done: number; total: number }) {
  const percentage = total > 0 ? Math.min(100, Math.floor((100 * done) / total)) : 0
  return (
    <div className="transfer-progress">
      <progress value={percentage} max={100} aria-label="传输进度" />
      <small>
        {percentage}% · {bytes(done)} / {bytes(total)}
      </small>
    </div>
  )
}

function Job({ job, name, view }: { job: UploadJob; name: string; view: TransferView }) {
  const resume = job.state === 'paused' || job.state === 'blocked'
  const command = (action: 'pause' | 'resume' | 'cancel') =>
    void view.control(
      () => window.ear.control(job.id, action),
      action === 'cancel' ? '已取消上传，服务器可能已收到文件。' : '',
    )
  return (
    <article className="transfer-job">
      <div className="row">
        <b>{name}</b>
        <span className="count">{states[job.state]}</span>
      </div>
      <small>
        {job.auto ? '自动上传' : '手动上传'}
        {job.attempts > 1 && ` · 第 ${job.attempts} 次尝试`}
        {job.retryAt && job.state === 'waiting'
          ? ` · 下次尝试 ${new Date(job.retryAt).toLocaleString('zh-CN')}`
          : ''}
      </small>
      <Progress done={job.sent} total={job.total} />
      {job.sent === job.total && job.state === 'sending' && <small>正在等待服务器确认…</small>}
      {job.error && <small className="awaiting">{job.error}</small>}
      <div className="row-actions">
        <button
          className="link"
          disabled={view.editing || (resume && view.status?.policy.paused)}
          onClick={() => command(resume ? 'resume' : 'pause')}
        >
          {resume ? '恢复' : '暂停'}
        </button>
        <button
          className="link danger"
          disabled={view.editing}
          title="不会删除服务器已收到的文件"
          onClick={() => command('cancel')}
        >
          取消上传
        </button>
      </div>
    </article>
  )
}

export function PauseUploads({
  view,
  disabled = false,
}: {
  view: TransferView
  disabled?: boolean
}) {
  const policy = view.status?.policy
  if (!policy) return null
  return (
    <button
      type="button"
      className="quiet"
      disabled={view.editing || disabled}
      onClick={() =>
        void view.control(() => window.ear.setPolicy({ ...policy, paused: !policy.paused }))
      }
    >
      <Icon name={policy.paused ? 'play' : 'pause'} size={15} />
      {policy.paused ? '恢复所有账号上传' : '暂停所有账号上传'}
    </button>
  )
}

export function TransferCenter({
  view,
  session,
  openSettings,
  browse,
}: {
  view: TransferView
  session: Session
  openSettings: (group: SettingsGroup) => void
  browse: () => void
}) {
  const { status, problem } = view
  const names = new Map(
    session.snapshot.items.map((item) => [
      item.metadata.id,
      item.displayName || item.metadata.file_name,
    ]),
  )
  if (!status) return <div className="empty">{problem || '正在查看上传进度…'}</div>
  const { jobs, policy } = status
  return (
    <>
      {problem && <div role="alert">{problem}</div>}
      <div className="panels transfer-panels">
        <section>
          <div className="row library-heading">
            <h2>上传进度 {jobs.length > 0 && <span className="count">{jobs.length}</span>}</h2>
            <PauseUploads view={view} />
          </div>
          {policy.paused && <p>上传已暂停，自动上传的文件会排队等候。</p>}
          {jobs.length ? (
            jobs.map((job) => (
              <Job key={job.id} job={job} name={names.get(job.id) ?? job.id} view={view} />
            ))
          ) : (
            <div className="upload-empty">
              <Empty title="当前没有上传任务" icon="upload" />
              <button className="quiet" disabled={session.busy} onClick={browse}>
                <Icon name="library" />
                查看账号文件
              </button>
            </div>
          )}
        </section>
        <section className="transfer-preferences">
          <h2>上传到</h2>
          <p>{session.snapshot.user?.username}</p>
          <code>{session.snapshot.origin}</code>
          {session.snapshot.collectors.modules.map(({ id }) => (
            <div key={id} className="summary-row">
              <span>{id === 'microphone' ? '麦克风录音' : '导入的音频'}</span>
              <b>{policy.auto[id] ? '自动上传' : '手动上传'}</b>
            </div>
          ))}
          <button
            className="link summary-row"
            aria-label="文件保留时间"
            aria-haspopup="dialog"
            disabled={session.busy || view.editing}
            onClick={() => openSettings('retention')}
          >
            文件保留时间
            <span>
              {policy.retention ? `${policy.retention} 天` : '永久保留'}{' '}
              <Icon name="forward" size={14} />
            </span>
          </button>
        </section>
      </div>
    </>
  )
}
