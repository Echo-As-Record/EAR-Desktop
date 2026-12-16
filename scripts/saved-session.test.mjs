import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { BootstrapMarkerStore, bootstrapAccountControls } from '../dist/main/cloud-bootstrap.js'
import { SavedSessionStore } from '../dist/main/saved-session.js'
import { cloudScopeKey } from '../dist/shared/ear.js'

const origin = 'https://ear.example.invalid'
const token = 'Fixture_' + 'a'.repeat(35)

async function fixture(t, name) {
  const root = await mkdtemp(join(tmpdir(), 'ear-session-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return join(root, name)
}

function makeCipher() {
  const key = randomBytes(32)
  return {
    available: true,
    isAvailable() { return this.available },
    encrypt(plain) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const value = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), value])
    },
    decrypt(data) {
      const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
      cipher.setAuthTag(data.subarray(12, 28))
      return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8')
    },
  }
}

test('logical scope follows the gateway ID across tunnel ports but needs an active origin', () => {
  const gateway = 'AB'.repeat(32)
  const settings = { mode: 'earlink_cloud', activeOrigin: 'http://127.0.0.1:31000', activeGatewayId: gateway }
  const scope = cloudScopeKey(settings)
  assert.equal(scope, 'earlink-gateway://' + gateway.toLowerCase())
  assert.equal(cloudScopeKey({ ...settings, activeOrigin: 'http://127.0.0.1:31001' }), scope)
  assert.notEqual(cloudScopeKey({ ...settings, activeGatewayId: 'c'.repeat(64) }), scope)
  assert.equal(cloudScopeKey({ ...settings, activeOrigin: null }), null)
  assert.equal(cloudScopeKey({ ...settings, activeGatewayId: 'invalid' }), null)
  assert.equal(cloudScopeKey({ ...settings, activeGatewayId: null }), null)
  for (const route of [{ ...settings, mode: 'ssh' },
    { ...settings, mode: 'domain', activeOrigin: origin }]) {
    assert.equal(cloudScopeKey(route), route.activeOrigin)
  }
})

test('saved sessions reopen by scope, persist preference and never write a raw token', async t => {
  const file = await fixture(t, 'saved.json')
  const cipher = makeCipher()
  const store = new SavedSessionStore(file, cipher)
  const other = 'earlink-gateway://' + 'a'.repeat(64)
  assert.deepEqual(store.status(origin), { encryptionAvailable: true, hasSavedSession: false, rememberPreference: false })
  store.forget(origin, false)
  await assert.rejects(() => stat(file), { code: 'ENOENT' })
  assert.equal(store.save(origin, token + '!'), false)
  assert.equal(store.save('', token), false)
  assert.equal(store.save('x'.repeat(513), token), false)
  assert.equal(store.save(origin, token), true)
  assert.equal(store.save(other, 'x'.repeat(43)), true)
  const stored = await readFile(file, 'utf8')
  assert.ok(!stored.includes(token))
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600)

  const reopened = new SavedSessionStore(file, cipher)
  assert.deepEqual(reopened.status(origin), { encryptionAvailable: true, hasSavedSession: true, rememberPreference: true })
  assert.equal(reopened.load(origin), token)
  assert.equal(reopened.load(null), null)
  cipher.available = false
  assert.deepEqual(reopened.status(origin), { encryptionAvailable: false, hasSavedSession: false, rememberPreference: false })
  assert.equal(reopened.load(origin), null)
  assert.equal(reopened.save(origin, token), false)
  cipher.available = true
  reopened.forget(origin, false)
  reopened.forget(other)
  assert.deepEqual(reopened.status(other), { encryptionAvailable: true, hasSavedSession: false, rememberPreference: false })
  assert.equal(reopened.load(origin), null)
})

test('corrupt ciphertext and invalid decrypted tokens are evicted independently', async t => {
  const file = await fixture(t, 'saved.json')
  const cipher = makeCipher()
  const store = new SavedSessionStore(file, cipher)
  assert.ok(store.save(origin, token))
  assert.ok(store.save('other', token))
  const data = JSON.parse(await readFile(file, 'utf8'))
  data.entries[origin].ciphertext = Buffer.from('invalid ciphertext').toString('base64')
  data.entries.bad = { ciphertext: cipher.encrypt(JSON.stringify({ v: 1, scope: 'bad', token: 'bad token' })).toString('base64'), updatedAt: Date.now() }
  data.entries.swapped = { ...data.entries.other }
  await writeFile(file, JSON.stringify(data))
  assert.equal(store.load(origin), null)
  assert.equal(store.load('bad'), null)
  assert.equal(store.load('swapped'), null)
  assert.equal(store.load('other'), token)
  assert.deepEqual(Object.keys(JSON.parse(await readFile(file, 'utf8')).entries), ['other'])
})

test('credential and marker stores reject symbolic links', async t => {
  const file = await fixture(t, 'link.json')
  const target = join(file, '..', 'target.json')
  const ciphertext = makeCipher()
  const real = new SavedSessionStore(target, ciphertext)
  assert.ok(real.save(origin, token))
  const before = await readFile(target, 'utf8')
  try { await symlink(target, file, 'file') } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) return t.skip('Windows symlink privilege unavailable')
    throw error
  }
  const linked = new SavedSessionStore(file, ciphertext)
  assert.equal(linked.load(origin), null)
  assert.equal(linked.save(origin, token), false)
  assert.throws(() => linked.forget(null, false))
  const markers = new BootstrapMarkerStore(file)
  markers.mark(origin, 'alice')
  assert.equal(markers.has(origin, 'alice'), false)
  assert.equal(await readFile(target, 'utf8'), before)
})

test('stores bound saved routes and account markers', async t => {
  const file = await fixture(t, 'saved.json')
  const markersFile = join(file, '..', 'markers.json')
  const sessions = new SavedSessionStore(file, makeCipher())
  const markers = new BootstrapMarkerStore(markersFile)
  for (let i = 0; i < 33; i++) assert.ok(sessions.save('route' + i, token))
  for (let i = 0; i < 129; i++) markers.mark(origin, 'account' + i)
  assert.equal(Object.keys(JSON.parse(await readFile(file, 'utf8')).entries).length, 32)
  assert.equal(Object.keys(JSON.parse(await readFile(markersFile, 'utf8')).accounts).length, 128)
  assert.equal(sessions.load('route32'), token)
  assert.ok(markers.has(origin, 'account128'))
})

const ok = value => ({ ok: true, value })
const fail = error => ({ ok: false, error })
const control = (id, extra) => ({ id, enabled: false, revision: 1, ...extra })

test('bootstrap enables untouched non-owned controls in order and persists an account and route marker', async t => {
  const file = await fixture(t, 'markers.json')
  const expected = ['raw_materials', 'recording_upload', 'location_upload', 'sequential_records', 'activity_notes', 'custom']
  const calls = []
  let reads = 0
  const api = {
    account: 'alice',
    async controls(scope) {
      assert.equal(scope, 'account')
      reads++
      return ok([control('custom'), ...expected.slice(0, -1).reverse().map(id => control(id)),
        control('owned', { owner: 'raw_materials', enabled: true, revision: 3 })])
    },
    async saveControl(scope, id, change) {
      assert.equal(scope, 'account')
      assert.deepEqual(change, { enabled: true, revision: 1 })
      calls.push(id)
      return ok(control(id, { enabled: true, revision: 2 }))
    },
  }
  assert.deepEqual(await bootstrapAccountControls(api, new BootstrapMarkerStore(file), origin), { bootstrapped: true, enabled: expected })
  assert.deepEqual(calls, expected)
  const reopened = new BootstrapMarkerStore(file)
  assert.deepEqual(await bootstrapAccountControls(api, reopened, origin), { bootstrapped: false, enabled: [] })
  assert.equal(reads, 1)
  assert.equal(reopened.has(origin, 'bob'), false)
  assert.equal(reopened.has('other', 'alice'), false)
})

test('bootstrap never writes for configured accounts, owned-only lists or unavailable policy endpoints', async t => {
  const store = new BootstrapMarkerStore(await fixture(t, 'markers.json'))
  for (const [index, response] of [
    ok([control('untouched'), control('enabled', { enabled: true })]),
    ok([control('untouched'), control('previously_changed', { revision: 2 })]),
    ok([control('owned', { owner: 'custom' })]), fail('forbidden'), fail('not_found'),
  ].entries()) {
    const account = String(index)
    const api = { account, controls: async () => response, saveControl: () => assert.fail('unexpected write') }
    assert.deepEqual(await bootstrapAccountControls(api, store, origin), { bootstrapped: false, enabled: [] })
    assert.ok(store.has(origin, account))
  }
})

test('bootstrap retries after transient failures only if nothing was enabled', async t => {
  const store = new BootstrapMarkerStore(await fixture(t, 'markers.json'))
  let readError = 'connection'
  let partial = false
  const api = { account: 'alice', controls: async () => readError ? fail(readError) : ok([control('recording_upload'), control('raw_materials')]),
    saveControl: async (_scope, id) => partial && id === 'raw_materials' ? ok({ enabled: true }) : fail('server') }
  const skipped = { bootstrapped: false, enabled: [] }
  assert.deepEqual(await bootstrapAccountControls(api, store, origin), skipped)
  assert.equal(store.has(origin, 'alice'), false)
  readError = ''
  assert.deepEqual(await bootstrapAccountControls(api, store, origin), skipped)
  assert.equal(store.has(origin, 'alice'), false)
  partial = true
  assert.deepEqual(await bootstrapAccountControls(api, store, origin), { bootstrapped: true, enabled: ['raw_materials'] })
  assert.ok(store.has(origin, 'alice'))
})

test('bootstrap initializes activity allow_model_calls and default maximal scope after enabling activity_notes', async t => {
  const store = new BootstrapMarkerStore(await fixture(t, 'markers.json'))
  const writes = []
  const api = {
    account: 'mys',
    async controls() {
      return ok([
        control('activity_notes'),
        control('activity', { owner: 'activity_notes', hasFields: true }),
      ])
    },
    async control(scope, id) {
      assert.equal(scope, 'account')
      assert.equal(id, 'activity')
      return ok({
        id: 'activity',
        enabled: true,
        revision: 2,
        hasFields: true,
        fields: {
          allow_model_calls: { type: 'boolean', label: '', description: '', apply: 'live' },
          window_start: { type: 'string', label: '', description: '', apply: 'live' },
          window_end: { type: 'string', label: '', description: '', apply: 'live' },
        },
        values: { allow_model_calls: false, window_start: '', window_end: '' },
        applyStatus: 'bound_module_read',
      })
    },
    async saveControl(scope, id, change) {
      assert.equal(scope, 'account')
      writes.push({ id, change })
      return ok(control(id, { enabled: true, revision: change.revision + 1 }))
    },
  }
  assert.deepEqual(await bootstrapAccountControls(api, store, origin), {
    bootstrapped: true,
    enabled: ['activity_notes', 'activity'],
  })
  assert.deepEqual(writes, [
    { id: 'activity_notes', change: { enabled: true, revision: 1 } },
    {
      id: 'activity',
      change: {
        enabled: true,
        revision: 2,
        values: {
          allow_model_calls: true,
          window_start: '1970-01-01T00:00:00Z',
          window_end: '2099-12-31T23:59:59Z',
        },
      },
    },
  ])
})
