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
    [[hit], {}, 'resolved'], [[hit, hit], {}, 'unavailable'],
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
      return { items: hits, next_cursor: null }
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

const evidenceHit = (i, overrides = {}) => ({ ...hit, transcript_segment_id: rows[i].id, ...overrides })

test('ordinary list follows the opaque cursor with the same window and limit', async () => {
  const cursor = 'opaque+/=&cursor=literal', queries = []
  let firstPages = 0
  const { session } = await fixture(url => {
    queries.push(Object.fromEntries(url.searchParams))
    if (url.searchParams.has('cursor')) return Response.json({ items: [evidenceHit(6), evidenceHit(7),
      evidenceHit(8, { transcript_segment_version: 1 }), evidenceHit(9, { audio_ref_id: id(90) }),
      { ...hit, transcript_segment_id: id(91) }], next_cursor: null })
    return ++firstPages === 1
      ? Response.json({ items: [...Array.from({ length: 6 }, (_, i) => evidenceHit(i)),
        ...Array.from({ length: 4 }, (_, i) => ({ ...hit, transcript_segment_id: id(80 + i) }))], next_cursor: cursor })
      : Response.json({ items: Array.from({ length: 5 }, (_, i) => evidenceHit(i + 10)), next_cursor: null })
  })
  const result = await session.records('transcript_segment', null, day)
  assert.equal(result.ok, true)
  assert.deepEqual(result.value.items.map(item => item.speaker?.state), [
    ...Array(8).fill('resolved'), ...Array(2).fill('unverified'), ...Array(5).fill('resolved'), ...Array(5).fill(undefined),
  ])
  assert.equal(queries.length, 3)
  assert.deepEqual(queries.filter(q => 'cursor' in q), [{ ...queries[0], cursor }])
})

test('incomplete evidence stays distinct from a complete empty response', async () => {
  for (const [second, first, missing] of [
    [null, 'resolved', 'unavailable'],
    [{ items: [], next_cursor: 'more' }, 'resolved', 'unavailable'],
    [{ items: [evidenceHit(1)], next_cursor: 'x'.repeat(8193) }, 'resolved', 'unavailable'],
    [{ items: [evidenceHit(1)], next_cursor: 'bad\n' }, 'resolved', 'unavailable'],
    [{ items: Array(11).fill(hit), next_cursor: null }, 'resolved', 'unavailable'],
    [{ items: [hit, evidenceHit(1)], next_cursor: null }, 'unavailable', 'unavailable'],
    [{ items: [], next_cursor: null }, 'resolved', 'unverified'],
  ]) {
    const items = rows.slice(0, 2).map(x => ({ id: x.id, start, end }))
    let calls = 0
    await joinSpeakers(items, rows.slice(0, 2), async () => ++calls === 1
      ? { items: [hit], next_cursor: 'more' } : second)
    assert.equal(calls, 2)
    assert.equal(items[0].speaker.state, first)
    assert.equal(items[1].speaker.state, missing)
  }
})

test('a cursor that points back to a previous page cannot supply a new identity', async () => {
  const items = rows.slice(0, 2).map(x => ({ id: x.id, start, end }))
  const requests = []
  const pages = [
    { items: [hit], next_cursor: 'a' },
    { items: [{ ...hit, transcript_segment_id: id(90) }], next_cursor: 'b' },
    { items: [evidenceHit(1)], next_cursor: 'a' },
  ]
  await joinSpeakers(items, rows.slice(0, 2), async path => {
    const url = new URL(path, 'https://ear.example.test')
    requests.push(url.searchParams.get('cursor'))
    return pages.shift()
  })
  assert.deepEqual(requests, [null, 'a', 'b'])
  assert.deepEqual(items.map(item => item.speaker.state), ['resolved', 'unavailable'])
})

test('group and shared list budgets bound paging even with continually advancing cursors', async () => {
  const foreign = n => ({ ...hit, transcript_segment_id: id(n) })
  let calls = 0
  const one = [{ id: hit.transcript_segment_id, start, end }]
  await joinSpeakers(one, rows.slice(0, 1), async () => ({ items: [foreign(100 + calls)], next_cursor: String(++calls) }))
  assert.equal(calls, 3)
  assert.equal(one[0].speaker.state, 'unavailable')

  calls = 0
  const items = rows.map(x => ({ id: x.id, start, end }))
  const raw = rows.map((x, i) => ({ ...x, payload: { ...payload, audio_ref_id: id(1000 + i) } }))
  const queries = []
  await joinSpeakers(items, raw, async path => {
    queries.push(new URL(path, 'https://ear.example.test').searchParams)
    return { items: Array.from({ length: 10 }, (_, i) => foreign(100 + calls * 10 + i)), next_cursor: String(++calls) }
  })
  assert.equal(queries.filter(q => !q.has('cursor')).length, 20)
  assert.equal(calls, 28)
  assert.ok(items.every(item => item.speaker.state === 'unavailable'))
})

test('an expired shared lookup cycle never starts a continuation', async () => {
  const abort = new AbortController()
  const items = rows.slice(0, 2).map(x => ({ id: x.id, start, end }))
  let calls = 0
  await joinSpeakers(items, rows.slice(0, 2), async () => {
    calls++
    abort.abort()
    return { items: [{ ...hit, transcript_segment_id: id(90) }], next_cursor: 'more' }
  }, abort.signal)
  assert.equal(calls, 1)
  assert.ok(items.every(item => item.speaker.state === 'unavailable'))
})

test('evidence 401 still expires the authenticated session', async () => {
  const { session } = await fixture(url => url.searchParams.has('cursor') ? new Response(null, { status: 401 })
    : Response.json({ items: [{ ...hit, transcript_segment_id: id(90) }], next_cursor: 'more' }))
  assert.deepEqual(await session.transcript(id(4)), { ok: false, error: 'unauthorized' })
  assert.deepEqual(await session.transcript(id(4)), { ok: false, error: 'disconnected' })
})
