import { useEffect, useRef, useState } from 'react'
import type { Receipt, RemoteItem } from '../contracts/desktop'
import { Details } from './LibraryList'
import { Empty, Icon } from './Icon'
import { bytes, Progress } from './TransferCenter'
import type { Session } from './useSession'
import type { TransferView } from './useTransfers'

export function RemoteLibrary({
  session,
  view,
  related,
}: {
  session: Session
  view: TransferView
  related: (id: string, name: string | null) => void
}) {
  const { run, busy, pending, feedback, snapshot } = session
  const [rows, setRows] = useState<RemoteItem[] | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [details, setDetails] = useState<RemoteItem | null>(null)
  const [receipt, setReceipt] = useState<Receipt | null>(null)
  const [canceling, setCanceling] = useState(false)
  const loaded = useRef(false)
  const downloading = view.status?.downloading
  const disabled = busy || snapshot.offline
  const downloadActive = pending === 'download'

  function list(next?: string) {
    void run(
      'remoteList',
      () => window.ear.remoteList(next),
      (page) => {
        const unique = new Map((next ? (rows ?? []) : []).map((item) => [item.id, item]))
        for (const row of page.items) unique.set(row.id, row)
        setRows([...unique.values()])
        setCursor(page.next_cursor)
        if (!next) setDetails(null)
      },
    )
  }
  useEffect(() => {
    if (!disabled && !loaded.current) {
      loaded.current = true
      list()
    }
  }, [disabled])

  function download(id: string) {
    setReceipt(null)
    setCanceling(false)
    void run(
      'download',
      () => window.ear.download(id),
      (result) => {
        setReceipt(result)
        feedback('', result ? '下载完成，SHA-256 校验通过' : '已取消下载')
      },
    )
  }

  async function cancel() {
    setCanceling(true)
    try {
      const response = await window.ear.cancelDownload()
      if (!response.ok) feedback(response.error)
    } catch {
      feedback('未确认取消，请检查下载进度。')
    } finally {
      setCanceling(false)
    }
  }
  return (
    <div className="panels server-panel">
      <section>
        <div className="row library-heading">
          <h2>原始数据列表 {rows && <span className="count">已加载 {rows.length}</span>}</h2>
          <button className="quiet" disabled={disabled} onClick={() => list()}>
            <Icon name="refresh" size={15} />
            刷新
          </button>
        </div>
        <p>当前账号在服务器上保存的原始数据。下载仅导出原件，不会新建本地资料。</p>
        {snapshot.offline && <aside>当前离线，无法查询服务器或下载原件。</aside>}
        {downloadActive && (
          <div className="selected">
            <div className="row">
              <b>{downloading ? '下载并核验原件' : '准备下载…'}</b>
              <button className="quiet" disabled={canceling} onClick={() => void cancel()}>
                取消下载
              </button>
            </div>
            {downloading && <Progress done={downloading.received} total={downloading.total} />}
          </div>
        )}
        {receipt && (
          <div className="selected">
            <b>下载校验回执</b>
            <small>
              原始数据 ID：{receipt.id} · {receipt.file_size_bytes} 字节
            </small>
            <code>SHA-256：{receipt.sha256}</code>
          </div>
        )}
        {rows?.length === 0 && !cursor && (
          <Empty icon="remote" title="服务器尚无原始数据" hint="可从账号资料中选择资料上传" />
        )}
        {rows?.map((row) => (
          <article key={row.id}>
            <div className="row">
              <span className="audio-icon">
                <Icon name={row.type === 'audio' ? 'audio' : 'remote'} size={20} />
              </span>
              <div className="file-title">
                <b>{row.file_name ?? row.id}</b>
                <small>
                  {new Date(row.started_at).toLocaleString('zh-CN')} · {row.type} ·{' '}
                  {bytes(row.file_size_bytes)}
                </small>
              </div>
              <div className="actions remote-actions">
                <button
                  className="link"
                  disabled={disabled}
                  onClick={() => related(row.id, row.file_name)}
                >
                  关联记录
                </button>
                <button
                  className="quiet"
                  disabled={disabled}
                  aria-expanded={details?.id === row.id}
                  onClick={() => {
                    if (details?.id === row.id) setDetails(null)
                    else void run('detail', () => window.ear.remoteDetail(row.id), setDetails)
                  }}
                >
                  {details?.id === row.id ? '收起详情' : '详情'}
                </button>
                <button disabled={disabled} onClick={() => download(row.id)}>
                  <Icon name="download" size={15} />
                  下载原件
                </button>
              </div>
            </div>
            {details?.id === row.id && (
              <>
                <small>
                  账号 ID：{details.user_id} · 服务器保存时间：{details.uploaded_at}
                </small>
                <Details metadata={details} />
              </>
            )}
          </article>
        ))}
        {pending === 'remoteList' && <div className="empty">正在读取服务器…</div>}
        {cursor !== null && (
          <button className="quiet wide" disabled={disabled} onClick={() => list(cursor)}>
            加载更多
          </button>
        )}
      </section>
    </div>
  )
}
