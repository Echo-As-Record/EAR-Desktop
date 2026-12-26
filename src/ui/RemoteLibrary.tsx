import { useEffect, useRef, useState } from 'react'
import type { Receipt, RemoteItem } from '../contracts/desktop'
import { Details } from './LibraryList'
import { FileSummary, LibraryBrowser } from './LibraryBrowser'
import { Icon } from './Icon'
import { Progress } from './TransferCenter'
import type { Session } from './useSession'
import type { TransferView } from './useTransfers'

export function RemoteLibrary({ session, view }: { session: Session; view: TransferView }) {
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
  const unavailable = snapshot.offline
    ? '当前离线，无法查询服务器或下载原件。'
    : !rows
      ? pending === 'remoteList' || !loaded.current
        ? '正在读取服务器…'
        : '暂时无法读取服务器资料'
      : undefined
  return (
    <div className="panels server-panel library">
      {snapshot.offline && !!rows?.length && <aside>{unavailable}</aside>}
      {downloadActive && (
        <div className="lb-progress">
          <div className="row">
            <b>{downloading ? '下载并核验原件' : '准备下载…'}</b>
            <button className="quiet" disabled={canceling} onClick={() => void cancel()}>
              取消下载
            </button>
          </div>
          {downloading && <Progress done={downloading.received} total={downloading.total} />}
        </div>
      )}
      <LibraryBrowser
        scope="remote"
        items={rows ?? []}
        unavailable={unavailable}
        tools={
          <button className="link" disabled={disabled} onClick={() => list()}>
            <Icon name="refresh" size={15} />
            {pending === 'remoteList' ? '正在读取服务器…' : '刷新'}
          </button>
        }
        more={
          cursor !== null && (
            <button className="quiet wide" disabled={disabled} onClick={() => list(cursor)}>
              加载更多
            </button>
          )
        }
      >
        {(row) => (
          <>
            <FileSummary item={row} status="已保存到服务器" />
            <small>下载仅导出原件，不会新建本地资料。</small>
            <div className="lb-actions">
              <button disabled={disabled} onClick={() => download(row.id)}>
                <Icon name="download" size={15} />
                下载原件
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
            </div>
            {receipt?.id === row.id && (
              <details className="lb-receipt">
                <summary>下载校验回执</summary>
                <code>
                  原始数据 ID：{receipt.id}
                  <br />
                  {receipt.file_size_bytes} 字节
                  <br />
                  SHA-256：{receipt.sha256}
                </code>
              </details>
            )}
            {details?.id === row.id && (
              <>
                <small>
                  账号 ID：{details.user_id} · 服务器保存时间：{details.uploaded_at}
                </small>
                <Details metadata={details} />
              </>
            )}
          </>
        )}
      </LibraryBrowser>
    </div>
  )
}
