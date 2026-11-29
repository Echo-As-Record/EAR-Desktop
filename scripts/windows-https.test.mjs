import assert from 'node:assert/strict'
import test from 'node:test'
import { EarSession } from '../dist/main/ear-api.js'

function range(offset) {
  const now = new Date()
  const localMidnight = day => new Date(now.getFullYear(), now.getMonth(), now.getDate() + day).toISOString().replace('.000Z', 'Z')
  return { start: localMidnight(offset), end: localMidnight(offset + 1) }
}

function value(result) {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.value
}

test('Windows EAR session reads HTTPS coverage, notes and paginated evidence', async () => {
  const session = new EarSession(process.env.EAR_DESKTOP_API_URL)
  assert.equal((await session.connect('x'.repeat(43))).error, 'unauthorized')
  assert.equal((await session.connect('f'.repeat(43))).error, 'forbidden')
  assert.equal((await session.connect('r'.repeat(43))).error, 'redirect')
  assert.equal(value(await session.connect('s'.repeat(43))).subject, 'desktop-fixture')
  const first = value(await session.records('transcript_segment', null, range(0)))
  assert.equal(first.items.length, 1)
  assert.ok(first.nextCursor)
  const second = value(await session.records('transcript_segment', first.nextCursor, range(0)))
  assert.equal(second.items.length, 1)
  assert.notEqual(first.items[0].id, second.items[0].id)
  assert.equal(second.nextCursor, null)
  const notes = value(await session.records('artifact', null, range(0)))
  assert.equal(notes.items.length, 2)
  assert.match(notes.items[0].text, /^# /m)
  assert.equal(value(await session.transcript(notes.items[0].evidenceIds[0])).id, first.items[0].id)
  const week = value(await session.weekCoverage(Array.from({ length: 7 }, (_, i) => range(i - 6))))
  assert.equal(week.timeline.state, 'ready')
  assert.ok(week.timeline.days[6].includes('1'))
  session.disconnect()
  assert.equal((await session.records('artifact', null, range(0))).error, 'disconnected')
  assert.equal(value(await session.connect('t'.repeat(43))).subject, 'desktop-fixture-2')
  assert.deepEqual(value(await session.records('artifact', null, range(0))).items, [])
})
