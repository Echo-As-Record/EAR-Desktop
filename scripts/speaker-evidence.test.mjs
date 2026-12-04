import assert from 'node:assert/strict'
import test from 'node:test'
import { EarSession } from '../dist/main/ear-api.js'
import { joinSpeakers } from '../dist/main/speaker-evidence.js'

const id = n => '01950000-0000-7000-8000-' + String(n).padStart(12, '0')
const start = '2026-01-01T12:00:00Z', end = '2026-01-01T12:00:02Z'
const payload = { audio_ref_id: id(1), local_speaker_id: id(2), voiceprint_id: id(3), overlap: false }
const hit = { ...payload, transcript_segment_id: id(4), transcript_segment_version: 2,
  attribution_status: 'resolved', attribution: { id: id(5), version: 1, person_id: id(6), name: '合成说话人' } }

test('speaker evidence requires the same segment version, audio, local speaker and voiceprint', async () => {
  for (const [hits, overrides, state] of [
    [[hit], {}, 'resolved'], [[hit, hit], {}, 'unverified'],
    [[{ ...hit, transcript_segment_version: 1 }], {}, 'unverified'],
    [[{ ...hit, audio_ref_id: id(9) }], {}, 'unverified'],
    [[{ ...hit, local_speaker_id: id(9) }], {}, 'unverified'],
    [[{ ...hit, voiceprint_id: id(9) }], {}, 'unverified'],
    [[{ ...hit, attribution_status: 'ambiguous' }], {}, 'unverified'],
    [[{ ...hit, transcript_segment_version: undefined, attribution_status: undefined }], {}, 'unverified'],
    [[hit], { overlap: true }, 'unverified'],
  ]) {
    const item = { id: id(4), start, end }
    let calls = 0
    await joinSpeakers([item], [{ version: 2, payload: { ...payload, ...overrides } }], async path => {
      calls++
      assert.match(path, /^\/v1\/evidence\?start=.*&end=.*&limit=10$/)
      return { items: hits, next_cursor: 'ignored' }
    })
    assert.equal(calls, overrides.overlap ? 0 : 1)
    assert.deepEqual(item.speaker, state === 'resolved' ? { state, name: '合成说话人' } : { state })
  }
})

const day = { start: '2026-01-01T00:00:00Z', end: '2026-01-02T00:00:00Z' }
const rows = Array.from({ length: 20 }, (_, i) => ({ id: id(i + 4), data_type: 'transcript_segment',
  event_start: start, event_end: end, version: 2,
  payload: { ...payload, voiceprint_id: i < 15 ? payload.voiceprint_id : null, text: '合成转写' } }))

async function fixture(evidence) {
  const paths = []
  const session = new EarSession('https://ear.example.test', async (url, init) => {
    assert.equal(init.method, 'GET')
    paths.push(url.pathname)
    if (url.pathname === '/v1/me') return Response.json({ subject: 'fixture', role: 'user' })
    if (url.pathname === '/v1/records/transcript_segment') return Response.json({ items: rows, next_cursor: 'next-page' })
    if (url.pathname === '/v1/records/transcript_segment/' + id(4)) return Response.json(rows[0])
    return evidence(url)
  })
  assert.equal((await session.connect('x'.repeat(43))).ok, true)
  return { session, paths }
}

test('ordinary transcript list and detail stay readable when the exact Desktop evidence GET returns 413', async () => {
  const evidenceQueries = []
  const { session, paths } = await fixture(url => {
    evidenceQueries.push(Object.fromEntries(url.searchParams))
    return Response.json({ code: 'resource_limit' }, { status: 413 })
  })
  const page = await session.records('transcript_segment', null, day)
  assert.equal(page.ok, true)
  assert.equal(page.value.nextCursor, 'next-page')
  assert.equal(page.value.items.length, 20)
  assert.deepEqual(page.value.items.map(item => item.speaker?.state), [
    ...Array(15).fill('unavailable'), ...Array(5).fill(undefined),
  ])
  assert.equal(paths.filter(p => p === '/v1/evidence').length, 2)
  const detail = await session.transcript(id(4))
  assert.equal(detail.ok, true)
  assert.equal(detail.value.text, '合成转写')
  assert.deepEqual(detail.value.speaker, { state: 'unavailable' })
  assert.deepEqual(paths, ['/v1/me', '/v1/records/transcript_segment', '/v1/evidence', '/v1/evidence',
    '/v1/records/transcript_segment/' + id(4), '/v1/evidence'])
  assert.deepEqual(evidenceQueries, Array(3).fill({
    start: '2026-01-01T11:59:59.999Z', end: '2026-01-01T12:00:02.001Z', limit: '10',
  }))
})

test('an exact hit on a capped page resolves, but missing hits differ from a complete empty page', async () => {
  let evidenceCalls = 0
  const { session } = await fixture(() => ++evidenceCalls === 1
    ? Response.json({ items: [hit], next_cursor: 'capped' })
    : Response.json({ items: [], next_cursor: null }))
  const result = await session.records('transcript_segment', null, day)
  assert.equal(result.ok, true)
  const items = result.value.items
  assert.deepEqual(items[0].speaker, { state: 'resolved', name: '合成说话人' })
  assert.deepEqual(items.slice(1, 10).map(item => item.speaker.state), Array(9).fill('unavailable'))
  assert.deepEqual(items.slice(10, 15).map(item => item.speaker.state), Array(5).fill('unverified'))
  assert.equal(evidenceCalls, 2)
})

test('evidence 401 still expires the authenticated session', async () => {
  const { session } = await fixture(() => new Response(null, { status: 401 }))
  assert.deepEqual(await session.transcript(id(4)), { ok: false, error: 'unauthorized' })
  assert.deepEqual(await session.transcript(id(4)), { ok: false, error: 'disconnected' })
})
