import assert from 'node:assert/strict'
import test from 'node:test'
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
    [[{ ...hit, attribution_status: 'ambiguous' }], {}, 'unverified'],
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
