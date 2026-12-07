import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Meetings } from '../dist/main/meetings.js'

const chunk = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0x80).buffer

test('meeting chunks are owned by the recording window and saved locally in order', t => {
  const root = mkdtempSync(join(tmpdir(), 'ear-test-meetings-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new Meetings(root)
  const row = store.start(1, true, false)
  assert.deepEqual(store.list(), [])
  assert.throws(() => store.start(1, false, false))
  assert.throws(() => store.append(2, row.id, chunk))
  assert.throws(() => store.append(1, row.id, Uint8Array.of(1, 2, 3).buffer))
  assert.throws(() => store.finish(2, row.id, true))
  store.append(1, row.id, chunk.slice(0, 1))
  store.append(1, row.id, chunk.slice(1))
  store.append(1, row.id, Uint8Array.of(0x81).buffer)
  const saved = store.finish(1, row.id, true)
  assert.equal(saved.state, 'saved')

  const restarted = new Meetings(root)
  assert.deepEqual(restarted.list(), [saved])
  assert.deepEqual(readFileSync(restarted.playbackPath(row.id)), Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x80, 0x81]))
  assert.throws(() => restarted.playbackPath('../other.webm'))
})

test('interrupted meetings retain captured media, while empty sessions stay out of history', t => {
  const root = mkdtempSync(join(tmpdir(), 'ear-test-meetings-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const store = new Meetings(root)
  const first = store.start(1, false, true)
  store.append(1, first.id, chunk)
  store.interrupt(2)
  assert.deepEqual(store.list(), [])
  store.interrupt(1)
  const empty = store.start(1, false, false)
  assert.equal(store.finish(1, empty.id, true), null)
  assert.deepEqual(new Meetings(root).list().map(row => [row.id, row.state, row.microphone]), [[first.id, 'interrupted', true]])
})
