import { Empty, Icon } from './Icon'
import type { UploadJob } from '../contracts/desktop'
import type { SettingsGroup } from './SettingsDialog'
import type { Session } from './useSession'
import type { TransferView } from './useTransfers'

const states = {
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
      action === 'cancel' ? '已取消本次上传，服务端可能已保存原件。' : '',
    )
  return (
    <article className="transfer-job">
      <div className="row">
        <b>{name}</b>
        <span className="count">{states[job.state]}</span>
      </div>
      <small>
        {job.auto ? '自动上传' : '手动上传'} · 尝试 {job.attempts} 次
        {job.retryAt && job.state === 'waiting'
          ? ` · 下次尝试 ${new Date(job.retryAt).toLocaleString('zh-CN')}`
          : ''}
      </small>
      <Progress done={job.sent} total={job.total} />
      {job.sent === job.total && job.state === 'sending' && (
        <small>正在等待服务器确认，不代表已保存。</small>
      )}
      {job.error && <small className="awaiting">{job.error}</small>}
      <div className="row-actions">
        <button
          className="link"
          disabled={view.editing || (resume && view.status?.policy.paused)}
          onClick={() => command(resume ? 'resume' : 'pause')}
        >
          {resume ? '恢复' : '暂停'}
        </button>
        <button className="link danger" disabled={view.editing} onClick={() => command('cancel')}>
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
      {policy.paused ? '全部恢复' : '全部暂停'}
    </button>
  )
}

export function TransferCenter({
  view,
  session,
  openSettings,
}: {
  view: TransferView
  session: Session
  openSettings: (group: SettingsGroup) => void
}) {
  const { status, problem, editing } = view
  const names = new Map(
    session.snapshot.items.map((item) => [
      item.metadata.id,
      item.displayName || item.metadata.file_name,
    ]),
  )
  if (!status) return <div className="empty">{problem || '正在读取传输队列…'}</div>
  const { jobs, policy } = status
  return (
    <>
      {problem && <div role="alert">{problem}</div>}
      <div className="panels transfer-panels">
        <section>
          <div className="row library-heading">
            <h2>
              上传队列 <span className="count">{jobs.length}</span>
            </h2>
            <PauseUploads view={view} />
          </div>
          <p>
            {policy.paused ? '已暂停全部上传，保留任务与原有授权。' : '全局暂停适用于所有账号。'}
            取消任务不代表服务器没有收到原件。
          </p>
          {jobs.length ? (
            jobs.map((job) => (
              <Job key={job.id} job={job} name={names.get(job.id) ?? job.id} view={view} />
            ))
          ) : (
            <Empty
              title="暂无待上传任务"
              icon="transfers"
              hint="已完成的上传可在账号资料中查看回执"
            />
          )}
        </section>
        <section className="transfer-preferences">
          <div className="row">
            <h2>接收方</h2>
            <button
              className="link"
              aria-haspopup="dialog"
              disabled={session.busy || editing}
              onClick={() => openSettings('receiver')}
            >
              <Icon name="settings" size={15} />
              传输设置
            </button>
          </div>
          <p>{session.snapshot.user?.username} · 当前账号</p>
          {session.snapshot.collectors.modules.map(({ id, name }) => (
            <div key={id} className="summary-row">
              <span>{name}</span>
              <b>{policy.auto[id] ? '自动上传' : '仅手动'}</b>
            </div>
          ))}
          <button
            className="link summary-row"
            aria-label="本地保存"
            aria-haspopup="dialog"
            disabled={session.busy || editing}
            onClick={() => openSettings('retention')}
          >
            本地保存
            <span>
              {policy.retention ? `${policy.retention} 天` : '永久保留'}{' '}
              <Icon name="forward" size={14} />
            </span>
          </button>
          <small>暂停保留上传授权。关闭某个来源的自动上传后，关闭期间的数据不自动补传。</small>
        </section>
      </div>
    </>
  )
}
