import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { MeetingMonitor } from '../dist/main/meeting-monitor.js'

const tencent = { provider: 'tencent', pid: 1024, windowId: 50 }

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'ear-meeting-monitor-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'preferences.json')
  let result = { state: 'ready', meeting: null }
  const probe = async () => result
  const detector = new MeetingMonitor(path, probe, probe, () => {})
  return { detector, probe, path, set: (meeting, state = 'ready', continuation) => { result = { state, meeting, continuation } } }
}

test('off by default, requires repeat evidence, skips once, and resets after a meeting ends', async t => {
  const { detector, set, probe, path } = fixture(t)
  assert.equal(detector.status().settings.enabled, false)
  assert.equal(detector.status().settings.microphone, true)
  const settings = { ...detector.status().settings, enabled: true, microphone: false }
  detector.save(settings)
  await setImmediate()
  set(tencent)
  await detector.poll()
  assert.equal(detector.status().candidate, null)
  await detector.poll()
  const first = detector.status().candidate
  assert.equal(first.provider, 'tencent')
  assert.equal(await detector.resolve(first.id, 'skip'), null)
  await detector.poll()
  assert.equal(detector.status().candidate.responded, true)
  assert.equal(await detector.resolve(first.id, 'confirm'), null)
  set(null)
  for (let count = 0; count < 3; count++) await detector.poll()
  assert.equal(detector.status().candidate, null)
  set(tencent)
  await detector.poll()
  await detector.poll()
  assert.notEqual(detector.status().candidate.id, first.id)
  assert.deepEqual(new MeetingMonitor(path, probe, probe, () => {}).status().settings, settings)
})

test('a recording startup failure can release the confirmation for the same meeting', async t => {
  const { detector, set } = fixture(t)
  detector.save({ ...detector.status().settings, enabled: true })
  await setImmediate()
  set(tencent)
  await detector.poll()
  await detector.poll()
  const { id } = detector.status().candidate
  assert.deepEqual(await detector.resolve(id, 'confirm'), tencent)
  detector.retryConfirmation('another meeting')
  assert.equal(detector.status().candidate.responded, true)
  detector.retryConfirmation(id)
  assert.equal(detector.status().candidate.responded, false)
  assert.deepEqual(await detector.resolve(id, 'confirm'), tencent)
})

test('automatic recording needs opt-in and a freshly confirmed exact window', async t => {
  const { detector, set } = fixture(t)
  detector.save({ ...detector.status().settings, enabled: true })
  await setImmediate()
  set({ ...tencent, windowId: null })
  await detector.poll()
  await detector.poll()
  const id = detector.status().candidate.id
  assert.equal(detector.status().candidate.exactWindow, false)
  assert.equal(await detector.resolve(id, 'auto'), null)
  set(tencent)
  await detector.poll()
  assert.equal(await detector.resolve(id, 'auto'), null)
  detector.save({ ...detector.status().settings, mode: 'auto' })
  await setImmediate()
  set({ ...tencent, windowId: null })
  assert.equal(await detector.resolve(id, 'auto'), null)
})

test('disabling the provider hides its candidate and permission problems are observable', async t => {
  const { detector, set } = fixture(t)
  detector.save({ ...detector.status().settings, enabled: true, providers: { tencent: false, feishu: true } })
  await setImmediate()
  set(tencent)
  await detector.poll()
  await detector.poll()
  assert.equal(detector.status().candidate, null)
  set(null, 'permission_required')
  assert.equal((await detector.permission()).state, 'permission_required')
  assert.throws(() => detector.save({ enabled: true }))
})

test('weaker evidence only keeps the already-confirmed exact window alive', async t => {
  const { detector, set } = fixture(t)
  detector.save({ ...detector.status().settings, enabled: true, mode: 'auto' })
  await setImmediate()
  set(null, 'ready', tencent)
  await detector.poll()
  await detector.poll()
  assert.equal(detector.status().candidate, null)

  set(tencent)
  await detector.poll()
  await detector.poll()
  const id = detector.status().candidate.id
  set(null, 'ready', tencent)
  for (let count = 0; count < 5; count++) await detector.poll()
  assert.equal(detector.status().candidate.id, id)
  assert.equal(detector.status().candidate.confirmed, false)
  assert.equal(await detector.resolve(id, 'auto'), null)
  set(tencent)
  await detector.poll()
  assert.equal(detector.status().candidate.confirmed, true)
  assert.equal(detector.status().candidate.id, id)

  set(null, 'ready', { ...tencent, windowId: 54 })
  for (let count = 0; count < 3; count++) await detector.poll()
  assert.equal(detector.status().candidate, null)
})
