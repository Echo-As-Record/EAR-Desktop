// Used only by the authenticated, in-process Electron test transport. There is
// no write endpoint and the renderer cannot select the simulated failure mode.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { URL } from 'node:url'

const { Response } = globalThis
const id = (n) => `019b4210-7d32-7000-8000-${String(n).padStart(12, '0')}`
const time = (date) => new Date(date).toISOString().replace('Z', '000Z')
const cursor = 'synthetic-page-2'

export function createRecordFixture(userId) {
  const file = readFileSync(new URL('./ear-synthetic.m4a', import.meta.url))
  const yesterday = new Date()
  yesterday.setDate(yesterday.getDate() - 1)
  yesterday.setHours(14, 0, 0, 123)
  const recent = yesterday.getTime()
  const raw = {
    id: id(1),
    user_id: userId,
    type: 'audio',
    source_type: 'voice_recorder',
    source_id: null,
    capture_device_id: id(2),
    started_at: time(recent),
    ended_at: time(recent + 1000),
    timezone: 'UTC',
    uploaded_at: time(recent + 2000),
    file_name: 'ear-synthetic.m4a',
    media_type: 'audio/mp4',
    format: null,
    file_size_bytes: file.length,
    sha256: createHash('sha256').update(file).digest('hex'),
    capture_note: '合成音频来源核对',
  }
  function item(n, start, content, source, base = false) {
    return {
      id: id(n),
      user_id: userId,
      started_at: time(start),
      ended_at: base ? time(start + 1000) : null,
      timezone: 'UTC',
      created_at: time(start + 3000),
      updated_at: time(start + 4000),
      revision: id(n + 10),
      raw_data_id: source,
      producer: base ? 'ear.core.main' : 'demo.speech.main',
      producer_version: '0.1.0',
      processing_id: base ? null : id(n + 20),
      type: base ? 'base' : 'speech',
      evidence: base ? 'observed' : 'inferred',
      content,
      format: null,
      data: null,
    }
  }
  const transcript = item(11, recent + 500, '合成语音片段：讨论本次排练的曲目顺序。', raw.id)
  const original = item(12, recent, '合成基础记录：已保存一份测试音频。', raw.id, true)
  const other = item(13, recent - 3_600_000, '另一个来源的合成记录。', id(3), true)
  const archive = item(
    14,
    new Date(2025, 3, 2, 10).getTime(),
    '合成归档记录：单日查询。',
    id(4),
    true,
  )
  const rows = [transcript, original, other, archive]
  const page = (items, next_cursor = null) => Response.json({ items, next_cursor })

  return ({ pathname, searchParams: query }, method, signal) => {
    if (method !== 'GET') throw new Error('Read-only records fixture')
    const route = pathname.slice('/api/dev0-1'.length)
    if (route === '/raw-data') return page([raw])
    if (route === `/raw-data/${raw.id}`) return Response.json(raw)
    if (route === `/raw-data/${other.raw_data_id}`) return new Response(null, { status: 404 })
    const row = rows.find((r) => route === `/records/${r.id}`)
    if (row) {
      if (row !== transcript) return Response.json(row)
      // A newer detail response must not be replaced by the list preview.
      return Response.json({
        ...row,
        revision: id(90),
        updated_at: time(recent + 6000),
        content: [
          row.content,
          '开场先合奏，再分声部练习。第二段放慢速度，最后回到原速。',
          '本次为合成样本，用于验证长正文、换行和纯文本展示。',
          '<em id="literal-tag">请保留原文</em>',
          'abcdef'.repeat(180),
          '正文结束。',
        ].join('\n'),
      })
    }
    if (
      route !== '/records' ||
      query.get('limit') !== '20' ||
      query.get('order') !== 'desc' ||
      query.get('sort_by') !== 'started_at'
    )
      throw new Error('Unexpected records request')
    const fault = process.env.EAR_RECORD_FAULT
    if (fault === 'expired')
      return Response.json(
        { status: 401, type: 'https://example.com/problems/unauthorized' },
        { status: 401, headers: { 'content-type': 'application/problem+json' } },
      )
    if (query.has('raw_data_id')) {
      if (query.has('start') || query.has('end') || query.has('time_match') || query.has('cursor'))
        throw new Error('Unexpected time or page constraint on source')
      return page(rows.filter((r) => r.raw_data_id === query.get('raw_data_id')))
    }
    const start = Date.parse(query.get('start')),
      end = Date.parse(query.get('end'))
    if (!(start < end) || query.get('time_match') !== 'overlaps') throw new Error('Invalid range')
    if (start === new Date(2025, 3, 2).getTime() && end === new Date(2025, 3, 3).getTime())
      return page([archive])
    if (start > recent - 3_600_000 || end <= recent + 500) return page([])
    if (!query.has('cursor'))
      return page(
        [
          fault === 'second-page' ? { ...transcript, content: '未收齐的第一页' } : transcript,
          original,
        ],
        cursor,
      )
    if (query.get('cursor') !== cursor) throw new Error('Unexpected records cursor')
    if (fault === 'hold')
      return new Promise((_, reject) => {
        signal.throwIfAborted()
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    if (fault === 'second-page') return new Response(null, { status: 503 })
    return page([original, other])
  }
}
