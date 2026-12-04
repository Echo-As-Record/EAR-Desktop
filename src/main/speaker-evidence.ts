import type { EarRecord } from '../shared/ear.js'

const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v)
const obj = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

// Each group spans at most two minutes, ten segments and one evidence GET.
// No cursor chase, phrase query, person directory, or voiceprint detail read.
export async function joinSpeakers(items: EarRecord[], raw: unknown[], get: (path: string) => Promise<unknown>) {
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
  async function next() {
    for (let rows; (rows = groups.shift());) {
      const q = new URLSearchParams({ start: new Date(Math.min(...rows.map(r => r.start)) - 1).toISOString(),
        end: new Date(Math.max(...rows.map(r => r.end)) + 1).toISOString(), limit: '10' })
      const { items: hits, next_cursor: cursor } = obj(await get('/v1/evidence?' + q))
      if (!Array.isArray(hits) || hits.length > 10 ||
          (cursor !== null && (typeof cursor !== 'string' || !cursor))) {
        for (const row of rows) row.item.speaker = { state: 'unavailable' }
        continue
      }
      const candidates = hits.map(obj)
      for (const row of rows) {
        const matches = candidates.filter(h => h.transcript_segment_id === row.item.id)
        // A bounded page can verify a returned hit, but cannot rule out an absent one.
        if (matches.length === 0 && cursor !== null) row.item.speaker = { state: 'unavailable' }
        if (matches.length !== 1) continue
        const h = matches[0], a = obj(h.attribution)
        if (h.transcript_segment_version !== row.version || h.audio_ref_id !== row.audio || h.local_speaker_id !== row.local || h.voiceprint_id !== row.voice ||
          h.attribution_status !== 'resolved' || !uuid(a.id) || !uuid(a.person_id) ||
          !Number.isSafeInteger(a.version) || Number(a.version) < 1 || !(a.name === null || (typeof a.name === 'string' && a.name.length <= 256))) continue
        row.item.speaker = { state: 'resolved', name: a.name }
      }
    }
  }
  await Promise.all([next(), next()])
}
