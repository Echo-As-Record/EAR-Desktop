import { useState, type FormEvent } from 'react'
import type { Selection } from '../contracts/desktop'
import { bytes } from './TransferCenter'
import { Icon } from './Icon'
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
    if (!local.startsWith(input) || !local) return setValidation('请选择有效的录音开始时间。')
    const note = String(fields.get('note'))
    if (Array.from(note).length > 4096) return setValidation('备注最多 4096 个字。')
    setValidation('')
    save(time.toISOString(), fields.get('source') === 'voice_recorder', note)
  }
  return (
    <form className="capture-import" onSubmit={submit}>
      <div className="capture-summary">
        <span className="capture-file-icon">
          <Icon name="audio" size={24} />
        </span>
        <div>
          <b title={file.fileName} dir="auto">
            {file.fileName}
          </b>
          <small>
            M4A · {bytes(file.size)} · 时长 {duration(file.durationMs)}
          </small>
        </div>
      </div>
      <div className="capture-fields">
        <div>
          <label htmlFor="start">录音开始时间</label>
          <input
            type="datetime-local"
            id="start"
            name="start"
            step="0.001"
            aria-describedby="capture-timezone"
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
      <small id="capture-timezone">本机时间{timezone && ` · ${timezone}`}</small>
      <label htmlFor="note">录音备注（选填，导入后不可修改）</label>
      <textarea
        id="note"
        name="note"
        placeholder="例如：周末排练，第一遍合奏"
        rows={2}
        disabled={busy}
      />
      {validation && <div role="alert">{validation}</div>}
      <div className="capture-commit">
        <small>原文件不变</small>
        <button type="button" className="quiet" onClick={cancel} disabled={busy}>
          取消
        </button>
        <button disabled={busy}>{busy ? '正在导入…' : '确认导入'}</button>
      </div>
    </form>
  )
}
