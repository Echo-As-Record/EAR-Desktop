import { useState } from 'react'
import { Empty, Icon } from './Icon'
import type { Policy, Transfers, UploadJob } from '../contracts/desktop'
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

function Preferences({
  status,
  view,
  session,
}: {
  status: Transfers
  view: TransferView
  session: Session
}) {
  const [draft, setDraft] = useState(status.policy)
  const { auto, retention } = draft
  const { busy, snapshot, feedback } = session
  const changed = (a: Policy, b: Policy) =>
    a.retention !== b.retention ||
    a.auto['file-import'] !== b.auto['file-import'] ||
    a.auto.microphone !== b.auto.microphone
  async function save() {
    const next = { ...draft, paused: status.policy.paused }
    const result = await view.control(() => window.ear.setPolicy(next))
    if (!result) return
    setDraft(result.policy)
    if (!changed(next, result.policy)) feedback('', '传输设置已保存')
    else feedback('', '传输设置未变更')
  }
  return (
    <section className="transfer-preferences">
      <h2>传输设置</h2>
      <p>
        仅针对当前账号 {snapshot.user?.username}
        ；只自动上传开启后新采集的账号资料，不补传历史或未归属文件。
      </p>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        {snapshot.collectors.modules.map(({ id, name }) => (
          <label className="remember" key={id}>
            <input
              type="checkbox"
              checked={auto[id]}
              disabled={busy || view.editing}
              onChange={(e) => setDraft({ ...draft, auto: { ...auto, [id]: e.target.checked } })}
            />
            {name}自动上传
          </label>
        ))}
        <small>关闭时暂停该来源尚未完成的自动任务。启用自动上传须再次确认。</small>
        <label htmlFor="retention">本地保留期限</label>
        <select
          id="retention"
          value={status.cleanupAllowed ? (retention ?? 'forever') : 'forever'}
          disabled={busy || view.editing || !status.cleanupAllowed}
          onChange={(e) => {
            const n = Number(e.target.value)
            setDraft({ ...draft, retention: n === 7 || n === 30 || n === 90 ? n : null })
          }}
        >
          <option value="forever">永久保留</option>
          {[7, 30, 90].map((n) => (
            <option key={n} value={n}>
              {n} 天
            </option>
          ))}
        </select>
        <small>
          {status.cleanupAllowed
            ? '从首次确认服务器保存时起算。到期后须再次核验远端副本，缩短保留期须确认。'
            : '联调或用途未确认的服务不允许自动清理，本机原件将继续保留。'}
        </small>
        <button className="wide" disabled={busy || view.editing || !changed(draft, status.policy)}>
          保存传输设置
        </button>
      </form>
    </section>
  )
}

export function TransferCenter({ view, session }: { view: TransferView; session: Session }) {
  const { status, problem, editing, control } = view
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
            <button
              className="quiet"
              disabled={editing}
              onClick={() =>
                void control(() => window.ear.setPolicy({ ...policy, paused: !policy.paused }))
              }
            >
              <Icon name={policy.paused ? 'play' : 'pause'} size={15} />
              {policy.paused ? '全部恢复' : '全部暂停'}
            </button>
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
        <Preferences
          key={JSON.stringify([policy.auto, policy.retention, status.cleanupAllowed])}
          view={view}
          status={status}
          session={session}
        />
      </div>
    </>
  )
}
