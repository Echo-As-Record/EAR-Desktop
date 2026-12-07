import assert from 'node:assert/strict'
import test from 'node:test'
import { maxCaptureFrameBytes, parseCapturePublish } from '../dist/shared/capture-plugin.js'

function request(sample = {}) {
  return {
    jsonrpc: '2.0',
    id: 'req-1',
    method: 'capture/publish',
    params: {
      lease: 'lease-1',
      sample: {
        kind: 'manual_input.item',
        schema_version: 1,
        source_id: 'note-1',
        revision: 1,
        event_start: '2026-11-30T01:10:00Z',
        event_end: '2026-11-30T01:10:00.000000Z',
        payload: { text: '合成手记' },
        attachment_ids: ['attachment-1'],
        ...sample,
      },
    },
  }
}

test('accepts point and interval samples and drops caller-supplied envelope identity', () => {
  const point = request()
  assert.deepEqual(parseCapturePublish(JSON.stringify(point)), point)

  const interval = request({
    kind: 'browser.visit',
    event_start: '2026-11-30T01:10:00.000001Z',
    event_end: '2026-11-30T01:10:00.000002Z',
    payload: { origin: 'https://docs.example.org' },
  })
  const suppliedIdentity = { ...interval, plugin_id: 'other_plugin' }
  suppliedIdentity.params = { ...interval.params, installation_id: 'other_installation' }
  assert.deepEqual(parseCapturePublish(JSON.stringify(suppliedIdentity)), interval)
})

test('rejects invalid time, reversed microseconds, revisions, IDs and payloads', () => {
  const invalidSamples = [
    { event_start: '2026-02-30T00:00:00Z' },
    { event_start: '2026-11-30T02:10:00+01:00' },
    { event_start: '2026-11-30T01:10:00.000001Z' },
    { revision: 0 },
    { source_id: ' ' },
    { kind: 'manual_input' },
    { payload: [] },
    { attachment_ids: ['/private/example'] },
  ]
  for (const sample of invalidSamples) assert.equal(parseCapturePublish(JSON.stringify(request(sample))), null)
})

test('rejects malformed, oversized and non-publish frames', () => {
  assert.equal(parseCapturePublish('{'), null)
  assert.equal(parseCapturePublish(JSON.stringify([request()])), null)
  assert.equal(parseCapturePublish(JSON.stringify(request(), null, 2)), null)
  assert.equal(parseCapturePublish(JSON.stringify({ ...request(), method: 'plugin/start' })), null)
  assert.equal(parseCapturePublish(JSON.stringify(request({ payload: { text: '合'.repeat(maxCaptureFrameBytes / 2) } }))), null)
  assert.equal(parseCapturePublish(JSON.stringify(request()).replace('"合成手记"', '1e400')), null)
})
