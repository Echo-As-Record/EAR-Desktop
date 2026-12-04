import type { EarRecord } from '../shared/ear.js'

const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v)
const obj = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

const evidenceLimit = 10
const maxGroupPages = 3
const maxFollowups = 8
const validCursor = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 8192 &&
  !/[^!-~]/.test(v)

// Two workers, one initial page per group, and a shared cap on continuations.
export async function joinSpeakers(items: EarRecord[], raw: unknown[], get: (path: string) => Promise<unknown>,
  signal?: AbortSignal) {
  if (items.length > 20 || raw.length !== items.length) throw new Error('invalid speaker page')
  type Row = { item: EarRecord; audio: string; local: string; voice: string; version: number; start: number; end: number }
  const groups: Row[][] = []
  for (const [i, item] of items.entries()) {
    const source = obj(raw[i]), p = obj(source.payload)
    if (!p.voiceprint_id) continue
    item.speaker = { state: 'unverified' }
    if (typeof source.version !== 'number' || !Number.isSafeInteger(source.version) || source.version < 1 ||
      p.overlap !== false || !uuid(p.audio_ref_id) || !uuid(p.local_speaker_id) || !uuid(p.voiceprint_id)) continue
    const start = Date.parse(item.start ?? ''), end = Date.parse(item.end ?? '')
    if (!(end >= start && end - start <= 120000)) continue
    const row = { item, start, end, version: source.version, audio: p.audio_ref_id, local: p.local_speaker_id, voice: p.voiceprint_id }
    const g = groups.find(g => g.length < 10 && g[0].audio === row.audio &&
      Math.max(end, ...g.map(r => r.end)) - Math.min(start, ...g.map(r => r.start)) <= 120000)
    if (g) g.push(row); else groups.push([row])
  }
  let followups = 0
  async function next() {
    for (let rows; (rows = groups.shift());) {
      const q = new URLSearchParams({ start: new Date(Math.min(...rows.map(r => r.start)) - 1).toISOString(),
        end: new Date(Math.max(...rows.map(r => r.end)) + 1).toISOString(), limit: String(evidenceLimit) })
      const cursors = new Set<string>()
      const candidates = new Map<string, Record<string, unknown> | null>()
      let complete = false
      for (let page = 0; page < maxGroupPages && !signal?.aborted; page++) {
        if (page > 0) {
          if (followups >= maxFollowups) break
          followups++
        }
        const { items: hits, next_cursor: cursor } = obj(await get('/v1/evidence?' + q))
        if (signal?.aborted || !Array.isArray(hits) || hits.length > evidenceLimit) break
        const entries = hits.map(obj)
        if (entries.some(h => !uuid(h.transcript_segment_id))) break
        let repeated = false
        const pageEntries = new Map<string, Record<string, unknown>>()
        for (const h of entries) {
          const id = h.transcript_segment_id as string
          if (candidates.has(id) || pageEntries.has(id)) {
            candidates.set(id, null)
            repeated = true
          }
          pageEntries.set(id, h)
        }
        if (repeated || (cursor !== null && (!validCursor(cursor) || cursors.has(cursor) || entries.length === 0))) break
        for (const [id, h] of pageEntries) candidates.set(id, h)
        if (cursor === null) {
          complete = true
          break
        }
        if (rows.every(({ item }) => candidates.has(item.id))) break
        cursors.add(cursor)
        q.set('cursor', cursor)
      }
      for (const row of rows) {
        const h = candidates.get(row.item.id)
        if (!h) {
          if (h === null || !complete) row.item.speaker = { state: 'unavailable' }
          continue
        }
        const a = obj(h.attribution)
        if (h.transcript_segment_version !== row.version || h.audio_ref_id !== row.audio || h.local_speaker_id !== row.local || h.voiceprint_id !== row.voice ||
          h.attribution_status !== 'resolved' || !uuid(a.id) || !uuid(a.person_id) ||
          !Number.isSafeInteger(a.version) || Number(a.version) < 1 || !(a.name === null || (typeof a.name === 'string' && a.name.length <= 256))) continue
        row.item.speaker = { state: 'resolved', name: a.name }
      }
    }
  }
  await Promise.all([next(), next()])
}
