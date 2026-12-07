import { useEffect, useRef, useState } from 'react'
import type { EarLinkBridge } from '../shared/earlink.js'

declare global {
  interface Window { earLink: EarLinkBridge }
}

export function EarLinkRelayApproval() {
  const dialog = useRef<HTMLDialogElement>(null)
  const [endpointId, setEndpointId] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    let latest = 0
    function refresh() {
      const id = ++latest
      const receive = (value: string | null) => {
        if (!active || id !== latest) return
        setEndpointId(value)
        if (!value) {
          setCopied(false)
          setError('')
        }
      }
      void window.earLink.relayApproval().then(receive, () => receive(null))
    }
    const unsubscribe = window.earLink.onChanged(refresh)
    refresh()
    return () => { active = false; unsubscribe() }
  }, [])

  useEffect(() => {
    const element = dialog.current
    if (endpointId && !element?.open) element?.showModal()
    if (!endpointId && element?.open) element.close()
  }, [endpointId])

  async function act(action: () => Promise<void>, failure: string) {
    setError('')
    try { await action() } catch { setError(failure) }
  }

  function dismiss() {
    void act(() => window.earLink.dismissRelayApproval(), '无法关闭提示，请重试。')
  }

  return <dialog ref={dialog} className="earlink-approval" aria-labelledby="earlink-approval-title"
    aria-describedby="earlink-approval-description" onCancel={event => { event.preventDefault(); dismiss() }}>
    <h2 id="earlink-approval-title">中继尚未连接</h2>
    <p id="earlink-approval-description">如果这台设备尚未审批，请在中继审批页批准以下设备 ID。</p>
    <code className="earlink-device-id">{endpointId}</code>
    <div className="earlink-actions">
      <button type="button" onClick={() => void act(async () => {
        await window.earLink.copyRelayApprovalId()
        setCopied(true)
      }, '无法复制设备 ID。')}>{copied ? '已复制' : '复制设备 ID'}</button>
      <button type="button" className="primary" onClick={() => void act(
        () => window.earLink.openRelayAdmin(), '无法打开中继审批页。',
      )}>打开审批页</button>
      <button type="button" autoFocus onClick={dismiss}>关闭</button>
    </div>
    {error && <p className="error recording-message" role="alert">{error}</p>}
  </dialog>
}
