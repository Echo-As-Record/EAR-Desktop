import { useEffect, useState } from 'react'
import type { EarRecord, Result } from '../shared/ear.js'
import { SpeakerLabel } from './speaker-label.js'

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

function EvidenceTranscript({ citation, index }: { citation: Citation; index: number }) {
  const [result, setResult] = useState<Result<EarRecord> | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let current = true
    async function load() {
      try {
        const value = await window.ear.noteCitation(citation.artifact, citation.version, index, citation.receipt)
        if (current) setResult(value)
      } catch {
        if (current) setResult({ ok: false, error: 'connection' })
      }
    }
    void load()
    return () => { current = false }
  }, [citation.artifact, citation.version, citation.receipt, index, attempt])

  if (!result) return <p role="status">正在读取原转写…</p>
  if (!result.ok) return <>
    <p role="status">{['not_found', 'forbidden'].includes(result.error) ? '原转写不可见或已不存在。' : '暂时无法读取原转写。'}</p>
    <button type="button" onClick={() => { setResult(null); setAttempt(n => n + 1) }}>重试读取原转写</button>
  </>
  const item = result.value
  const first = item.start ?? item.end
  return <>
    {first && <p className="timeline-time"><time dateTime={first}>{clock.format(new Date(first))}</time>
      {item.end && item.end !== first && <>–<time dateTime={item.end}>{clock.format(new Date(item.end))}</time></>}
    </p>}
    <SpeakerLabel item={item} />
    <blockquote className="record-text">{item.text}</blockquote>
  </>
}

interface Citation { artifact: string; version: number; receipt: string | null }
export function NoteEvidence({ count, ...citation }: Citation & { count: number }) {
  const [index, setIndex] = useState<number | null>(null)
  const expanded = index !== null && index < count
  if (!count) return null
  return <section aria-label="转写依据">
    <button type="button" aria-expanded={expanded} onClick={() => setIndex(expanded ? null : 0)}>
      {expanded ? '收起依据' : '查看转写依据'}（{count}）
    </button>
    {expanded && index !== null && <div aria-live="polite">
      <p>依据 {index + 1} / {count}</p>
      <EvidenceTranscript key={index} citation={citation} index={index} />
      <button type="button" disabled={index === 0} onClick={() => setIndex(index - 1)}>上一条依据</button>{' '}
      <button type="button" disabled={index + 1 >= count} onClick={() => setIndex(index + 1)}>下一条依据</button>
    </div>}
  </section>
}
