import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { appendFile, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DesktopActivity } from '../dist/main/desktop-activity.js'

const writer = { appName: '合成编辑器', appId: 'test.writer' }
const reader = { appName: '合成阅览器', appId: 'test.reader' }

class Power extends EventEmitter {
  idleState = 'active'
  getSystemIdleState(threshold) {
    assert.equal(threshold, 60)
    return this.idleState
  }
}

async function fixture(t, probe) {
  const folder = await mkdtemp(join(tmpdir(), 'ear-desktop-activity-'))
  const root = join(folder, 'activity')
  const power = new Power()
  const activity = new DesktopActivity(root, power, probe)
  t.after(async () => {
    await activity.dispose()
    await rm(folder, { recursive: true, force: true })
  })
  return { activity, power, root }
}

test('starts off, coalesces foreground polls, and stores app-free idle, locked and suspended intervals', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: new Date('2026-12-01T11:00:00.000Z') })
  let foreground = writer
  let samples = 0
  const { activity, power, root } = await fixture(t, async () => { samples++; return foreground })
  const changed = () => new Promise(resolve => {
    const unsubscribe = activity.onChanged(() => { unsubscribe(); resolve() })
  })
  async function transition(signal, state) {
    const event = changed()
    t.mock.timers.tick(10)
    signal()
    await event
    return assert.equal((await activity.status()).state, state)
  }

  assert.equal((await activity.status()).enabled, false)
  assert.deepEqual(await activity.recent(), [])
  assert.equal(samples, 0)
  const initial = await activity.start()
  assert.equal(initial.state, 'active')
  assert.equal(initial.current.appId, writer.appId)
  t.mock.timers.tick(2_000)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal((await activity.status()).current.id, initial.current.id)

  foreground = reader
  await transition(() => t.mock.timers.tick(2_000), 'active')
  assert.equal((await activity.status()).current.appId, reader.appId)
  power.idleState = 'idle'
  await transition(() => t.mock.timers.tick(2_000), 'idle')
  await transition(() => power.emit('lock-screen'), 'locked')
  await transition(() => power.emit('suspend'), 'suspended')
  await transition(() => power.emit('resume'), 'locked')
  power.idleState = 'active'
  await transition(() => power.emit('unlock-screen'), 'active')
  assert.equal(samples, 4)

  t.mock.timers.tick(10)
  assert.equal((await activity.stop()).state, 'stopped')
  const reopened = new DesktopActivity(root, power, async () => writer)
  assert.equal((await reopened.status()).enabled, false)
  const rows = await reopened.recent()
  assert.deepEqual(rows.map(row => row.kind), ['application', 'locked', 'suspended', 'locked', 'idle', 'application', 'application'])
  assert.deepEqual(rows.map(row => row.appId), [reader.appId, null, null, null, null, reader.appId, writer.appId])
  assert.ok(rows.every((row, index) => row.endedAtMs > row.startedAtMs && (!index || row.endedAtMs <= rows[index - 1].startedAtMs)))
  assert.equal(power.listenerCount('lock-screen'), 0)
  assert.deepEqual(await reopened.recent(2), rows.slice(0, 2))
  const path = join(root, 'intervals.jsonl')
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600)
  const stored = (await readFile(path, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(Object.keys(stored[0]).sort(), ['appId', 'appName', 'endedAtMs', 'id', 'kind', 'startedAtMs'])
  await appendFile(path, '{corrupt}\n')
  assert.deepEqual(await reopened.recent(), rows)
})

test('stopping while a native sample is pending cancels it and prevents late collection', async t => {
  let request
  const { activity, power } = await fixture(t, signal => new Promise(resolve => { request = { signal, resolve } }))
  const starting = activity.start()
  assert.equal((await activity.stop()).enabled, false)
  assert.equal(request.signal.aborted, true)
  request.resolve(writer)
  assert.equal((await starting).state, 'stopped')
  power.emit('unlock-screen')
  assert.deepEqual(await activity.recent(), [])
  assert.equal((await activity.status()).current, null)
})

test('unsupported systems cannot enable capture', async t => {
  const { activity } = await fixture(t, null)
  const status = await activity.start()
  assert.equal(status.available, false)
  assert.equal(status.enabled, false)
  assert.equal(status.state, 'unavailable')
  assert.deepEqual(await activity.recent(), [])
})
