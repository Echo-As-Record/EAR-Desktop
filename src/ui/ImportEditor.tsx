import { useState, type FormEvent } from 'react'
import type { Selection } from '../contracts/desktop'
import { bytes } from './TransferCenter'
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || null
function duration(ms: number) {
  return `${Math.floor(ms / 60000)}:${((ms % 60000) / 1000).toFixed(3).padStart(6, '0')}`
}

export function ImportEditor({
  file,
  busy,
  save,
  cancel,
}: {
  file: Selection
  busy: boolean
  save: (startedAt: string, voiceRecorder: boolean, note: string) => void
  cancel: () => void
}) {
  const [validation, setValidation] = useState('')
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const input = String(fields.get('start'))
    const time = new Date(input)
    const local = Number.isFinite(time.valueOf())
      ? new Date(time.valueOf() - time.getTimezoneOffset() * 60000).toISOString().slice(0, 23)
      : ''
    if (!local.startsWith(input) || !local)
      return setValidation('该本地时间不存在，请核对录音开始时间。')
    const note = String(fields.get('note'))
    if (Array.from(note).length > 4096) return setValidation('采集说明不得超过 4096 个字符。')
    setValidation('')
    save(time.toISOString(), fields.get('source') === 'voice_recorder', note)
  }
  return (
    <form className="import-editor" onSubmit={submit}>
      <div className="selected">
        <b>{file.fileName}</b>
        <span>
          {bytes(file.size)} · 时长 {duration(file.durationMs)}
        </span>
      </div>
      <div className="import-options">
        <div>
          <label htmlFor="start">录音开始时间</label>
          <input
            type="datetime-local"
            id="start"
            name="start"
            step="0.001"
            required
            disabled={busy}
          />
        </div>
        <div>
          <label htmlFor="source">来源</label>
          <select id="source" name="source" disabled={busy}>
            <option value="unknown">未知来源</option>
            <option value="voice_recorder">录音笔</option>
          </select>
        </div>
      </div>
      <small>按本机时区 {timezone} 填写录音开始时间。</small>
      <label htmlFor="note">采集说明</label>
      <textarea id="note" name="note" placeholder="选填，保存后不可修改" rows={2} disabled={busy} />
      {validation && <div role="alert">{validation}</div>}
      <div className="actions">
        <button type="button" className="quiet" onClick={cancel} disabled={busy}>
          取消
        </button>
        <button disabled={busy}>保存到本地</button>
      </div>
    </form>
  )
}
