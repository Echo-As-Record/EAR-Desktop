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
    if (!local.startsWith(input) || !local)
      return setValidation('该本地时间不存在，请核对录音开始时间。')
    const note = String(fields.get('note'))
    if (Array.from(note).length > 4096) return setValidation('采集说明不得超过 4096 个字符。')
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
      <small id="capture-timezone">
        请按本机时区{timezone && `（${timezone}）`}填写录音开始时间。
      </small>
      <label htmlFor="note">采集说明</label>
      <textarea
        id="note"
        name="note"
        placeholder="选填，例如录音场景或用途。保存后不可修改。"
        rows={2}
        disabled={busy}
      />
      {validation && <div role="alert">{validation}</div>}
      <div className="capture-commit">
        <small>保留源文件，创建本地副本。</small>
        <button type="button" className="quiet" onClick={cancel} disabled={busy}>
          取消
        </button>
        <button disabled={busy}>保存到本地</button>
      </div>
    </form>
  )
}
