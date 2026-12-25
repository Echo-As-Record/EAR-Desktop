import { useState, type FormEvent } from 'react'
import { Empty, Icon } from './Icon'
import type { Item, Library, Metadata, RemoteItem, Snapshot } from '../contracts/desktop'
import type { Session } from './useSession'

const fields = {
  file_name: '原始文件名',
  type: '数据类型',
  source_type: '来源类别',
  source_id: '来源 ID',
  started_at: '开始时间',
  ended_at: '结束时间',
  timezone: '时区',
  file_size_bytes: '文件大小（字节）',
  media_type: '媒体类型',
  format: '格式',
  capture_note: '采集说明',
  id: '原始数据 ID',
  capture_device_id: '采集设备 ID',
  sha256: 'SHA-256',
} satisfies Record<keyof Metadata, string>

export function Details({ metadata }: { metadata: Metadata | RemoteItem }) {
  return (
    <dl className="fields">
      {(Object.keys(fields) as (keyof Metadata)[]).map((key) => (
        <div key={key}>
          <dt>{fields[key]}</dt>
          <dd>{metadata[key] ?? '—'}</dd>
        </div>
      ))}
    </dl>
  )
}

function Rename({
  name,
  busy,
  save,
  cancel,
}: {
  name: string
  busy: boolean
  save: (name: string) => void
  cancel: () => void
}) {
  const [error, setError] = useState('')
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const input = String(new FormData(event.currentTarget).get('name'))
    const value = input.trim()
    if (/\p{Cc}/u.test(input) || [...value].length > 128 || (input && !value))
      return setError('展示名限 1–128 个字符，不能含控制字符或仅有空格。')
    setError('')
    save(value)
  }
  return (
    <form className="rename" onSubmit={submit}>
      <label>
        展示名
        <input
          name="name"
          defaultValue={name}
          autoFocus
          disabled={busy}
          placeholder="清空以恢复原始文件名"
        />
      </label>
      <small>只改本地展示名，不修改原始文件名。清空并保存可恢复原名。</small>
      {error && <div role="alert">{error}</div>}
      <div className="actions">
        <button type="button" className="quiet" onClick={cancel} disabled={busy}>
          取消
        </button>
        <button disabled={busy}>保存名称</button>
      </div>
    </form>
  )
}

type LibraryProps = {
  session: Session
  library: Library
  onClaim: () => void
  related: (id: string, name: string) => void
}
const records = (s: Snapshot, library: Library) => (library === 'local' ? s.localItems : s.items)

function Row({ session, library, item, onClaim, related }: LibraryProps & { item: Item }) {
  const { run, busy, pending, snapshot, sync, feedback } = session
  const { metadata: m, receipt: r, displayName, pendingUpload } = item
  const local = library === 'local'
  const [details, setDetails] = useState(false)
  const [editing, setEditing] = useState(false)
  const active = pending === m.id
  const status = local
    ? '本机未归属'
    : pendingUpload
      ? '已入队 · 上传待确认'
      : r
        ? '已上传'
        : '待上传'

  function remove() {
    void run(
      'remove',
      () => window.ear.remove(library, m.id),
      (next) => {
        sync(next)
        if (!records(next, library).some((row) => row.metadata.id === m.id) && (local || next.user))
          feedback('', '已删除本地副本')
      },
    )
  }
  function submit() {
    if (!local) {
      void run(
        m.id,
        () => window.ear.upload(m.id),
        (next) => {
          sync(next)
          if (next.user) feedback('', '上传成功')
        },
      )
      return
    }
    void run(
      m.id,
      async () => {
        const result = await window.ear.claim(m.id)
        if (!result.ok) {
          const current = await window.ear.state()
          if (
            current.ok &&
            current.value.user &&
            !current.value.localItems.some((row) => row.metadata.id === m.id) &&
            current.value.items.some((row) => row.metadata.id === m.id)
          ) {
            sync(current.value)
            onClaim()
            return {
              ...result,
              error: `已转入账号，上传未确认。${result.error} 可在账号资料中重试。`,
            }
          }
        }
        return result
      },
      (next) => {
        sync(next)
        if (!next.user || next.localItems.some((row) => row.metadata.id === m.id)) return
        const target = next.items.find((row) => row.metadata.id === m.id)
        if (!target) return
        onClaim()
        if (target.receipt && !target.pendingUpload) feedback('', '已转入账号并上传成功')
        else feedback('已转入账号，上传未确认，请在账号资料中重试。')
      },
    )
  }
  return (
    <article>
      <div className="row">
        <span className="audio-icon">
          <Icon name={m.source_type === 'microphone' ? 'mic' : 'audio'} size={20} />
        </span>
        <div className="file-title">
          <b>{displayName || m.file_name}</b>
          <small>
            <time dateTime={m.started_at} title={new Date(m.started_at).toLocaleString('zh-CN')}>
              {new Date(m.started_at).toLocaleString('zh-CN', {
                dateStyle: 'short',
                timeStyle: 'short',
              })}
            </time>{' '}
            ·{' '}
            <span>
              {(m.file_size_bytes / 1024).toLocaleString('zh-CN', { maximumFractionDigits: 1 })} KB
            </span>{' '}
            ·{' '}
            <span>
              {m.source_type === 'voice_recorder'
                ? '录音笔'
                : m.source_type === 'microphone'
                  ? '麦克风'
                  : '未知来源'}
            </span>
          </small>
        </div>
        {snapshot.user && (
          <button className={r ? 'quiet' : ''} disabled={busy || snapshot.offline} onClick={submit}>
            <Icon name={r ? 'refresh' : 'upload'} size={15} />
            {active
              ? '上传中…'
              : local
                ? '转入并上传'
                : pendingUpload
                  ? '重试上传'
                  : r
                    ? '重传验证'
                    : '上传'}
          </button>
        )}
      </div>
      {r && !local ? (
        <details>
          <summary>已上传 · {new Date(r.uploaded_at).toLocaleString('zh-CN')} · 查看回执</summary>
          <code>
            原始数据 ID：{r.id}
            <br />
            大小：{r.file_size_bytes} 字节
            <br />
            SHA-256：{r.sha256}
            <br />
            上传时间：{r.uploaded_at}
          </code>
        </details>
      ) : (
        <small className={pendingUpload ? 'awaiting' : ''}>{status}</small>
      )}
      <div className="row-actions">
        <button
          className="link"
          disabled={busy}
          aria-expanded={details}
          onClick={() => setDetails(!details)}
        >
          {details ? '收起详情' : '详情'}
        </button>
        <button className="link" disabled={busy || editing} onClick={() => setEditing(true)}>
          改名
        </button>
        {!local && r && (
          <button
            className="link"
            disabled={busy || snapshot.offline || editing}
            onClick={() => related(m.id, displayName || m.file_name)}
          >
            关联记录
          </button>
        )}
        <button className="link danger" disabled={busy || editing} onClick={remove}>
          删除本地副本
        </button>
      </div>
      {editing && (
        <Rename
          name={displayName || m.file_name}
          busy={busy}
          cancel={() => setEditing(false)}
          save={(name) =>
            void run(
              'rename',
              () => window.ear.rename(library, m.id, name),
              (next) => {
                sync(next)
                setEditing(false)
                feedback('', '已更新展示名')
              },
            )
          }
        />
      )}
      {details && (
        <>
          <Details metadata={m} />
          {item.capture && (
            <div className="task-info">
              <small>
                本地采集任务 · {item.capture.collectorId === 'microphone' ? '麦克风' : '文件导入'} ·
                分段 {item.capture.segment}
              </small>
              <code>{item.capture.taskId}</code>
            </div>
          )}
        </>
      )}
    </article>
  )
}

export function LibraryList(props: LibraryProps) {
  const { session, library } = props
  const { snapshot, busy, pending, run, sync, feedback } = session
  const items = records(snapshot, library)
  const local = library === 'local'
  const [query, setQuery] = useState('')
  const [source, setSource] = useState('all')
  const [state, setState] = useState('all')
  const normalized = query.trim().toLocaleLowerCase()
  const visible = items.filter(
    ({ metadata: m, displayName, receipt }) =>
      (source === 'all' || source === (m.source_type ?? 'unknown')) &&
      (state === 'all' || state === (receipt ? 'uploaded' : 'pending')) &&
      (!normalized ||
        [displayName, m.file_name, m.capture_note, m.id].some((v) =>
          v?.toLocaleLowerCase().includes(normalized),
        )),
  )
  function audit() {
    void run(
      'audit',
      () => window.ear.audit(library),
      ({ snapshot: next, incomplete, orphaned }) => {
        sync(next)
        feedback(
          '',
          `检查完成：${records(next, library).length} 份可用，${incomplete} 份缺失或损坏，${orphaned} 个未登记文件。未删除任何文件。`,
        )
      },
    )
  }
  return (
    <section>
      <div className="row library-heading">
        <h2>
          {local ? '未归属资料' : '本地副本'}{' '}
          <span className="count">
            {visible.length === items.length ? items.length : `${visible.length}/${items.length}`}
          </span>
        </h2>
        <button className="quiet" disabled={busy} onClick={audit}>
          <Icon name="check" size={15} />
          {pending === 'audit' ? '正在检查…' : '检查副本'}
        </button>
      </div>
      <div className="filters">
        <div className="search">
          <Icon name="search" size={16} />
          <input
            aria-label="搜索资料"
            type="search"
            value={query}
            placeholder="搜索名称、说明或 ID"
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <select aria-label="筛选来源" value={source} onChange={(e) => setSource(e.target.value)}>
          <option value="all">全部来源</option>
          <option value="voice_recorder">录音笔</option>
          <option value="microphone">麦克风</option>
          <option value="unknown">未知来源</option>
        </select>
        {!local && (
          <select aria-label="筛选状态" value={state} onChange={(e) => setState(e.target.value)}>
            <option value="all">全部状态</option>
            <option value="pending">待上传</option>
            <option value="uploaded">已上传</option>
          </select>
        )}
      </div>
      {visible.length === 0 ? (
        <Empty
          title={items.length ? '没有匹配的资料' : '暂无录音'}
          hint={items.length ? '请调整搜索或筛选条件' : '从采集中心导入文件或开始录音'}
        />
      ) : (
        visible.map((item) => <Row key={item.metadata.id} {...props} item={item} />)
      )}
    </section>
  )
}
