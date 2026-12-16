import { useEffect, useState } from 'react'
import { uploadLabels, type UploadBridge, type UploadInfo, type UploadSettings, type UploadSource } from '../shared/auto-upload.js'

declare global { interface Window { earUploads: UploadBridge } }

export function UploadNotice() {
  const [notice, setNotice] = useState<UploadInfo>()
  useEffect(() => window.earUploads.onChange((_, info) => { if (info) setNotice(info) }), [])
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(undefined), notice.error ? 15000 : 7500)
    return () => clearTimeout(timer)
  }, [notice])
  return notice ? <div className="upload-notice" data-error={notice.error} role={notice.error ? 'alert' : 'status'}>
    <div><strong>{uploadLabels[notice.source]}</strong><div>{notice.message}</div></div>
    <button onClick={() => setNotice(undefined)} aria-label="关闭上传提示">×</button>
  </div> : null
}

export function UploadControls({ sources, paired }: { sources: UploadSource[]; paired: boolean }) {
  const [state, setState] = useState<UploadSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => {
    let fresh = true
    const off = window.earUploads.onChange(next => { fresh = false; setState(next) })
    void window.earUploads.settings().then(next => { if (fresh) setState(next) }).catch(() => setError('无法读取同步设置。'))
    return () => { fresh = false; off() }
  }, [])
  async function toggle(source: UploadSource, value: boolean) {
    setBusy(true)
    setError('')
    try {
      const next = await window.earUploads.change(source, value)
      if (next) setState(next)
      else setError('请先登录并配对这台电脑。')
    } catch { setError('设置未保存，请核对账号、配对和存储空间。') }
    finally { setBusy(false) }
  }
  if (!state) return error ? <p role="alert">{error}</p> : null
  return <div className="auto-upload">
    {sources.map(source => {
      const last = state.latest[source]
      return <div key={source} className="auto-source">
        <label><input type="checkbox" checked={state.enabled[source]} disabled={busy || (!paired && !state.enabled[source])}
          onChange={event => void toggle(source, event.target.checked)} />
          {source === 'microphone' ? '停止录音后自动上传' : '自动上传新增的 ' + uploadLabels[source] + ' 对话'}</label>
        {state.enabled[source] && <small>{!paired ? '等待重新配对。' : source === 'microphone'
          ? '从下一次开始录音生效，已有录音和导入文件仍需手动发送。'
          : '登录后每 30 秒检查一次，自动遮盖常见凭据后发送新增提问和回复。'}</small>}
        {last && <div className={last.error ? 'error' : 'muted'}><time>{new Date(last.at).toLocaleString('zh-CN')}</time> · {last.message}
          {last.receipt && <details><summary>查看最近回执</summary><code>{last.receipt}</code></details>}
        </div>}
      </div>
    })}
    {error && <p role="alert" className="error">{error}</p>}
  </div>
}
