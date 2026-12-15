import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { CloudSync } from '../dist/main/cloud-sync.js'
import { EarSession } from '../dist/main/ear-api.js'

const origin = 'https://ear.example.invalid'
const endpoint = 'a'.repeat(64)
const token = 's'.repeat(43)
const deviceId = 'desktop_' + 'c'.repeat(32)

test('managed account, authenticated discovery, same-origin enrollment and expiration', async () => {
  let foreign = true, expired = false, redeemed = 0, initialized = false
  const api = new EarSession(origin, async (url, { headers, method, body }) => {
    assert.equal(url.origin, origin)
    const path = url.pathname
    const anonymous = ['/v1/session', '/v1/devices/redeem'].includes(path)
    assert.equal(headers.Authorization, anonymous ? undefined : 'Bearer ' + token)
    if (method === 'POST') assert.equal(headers.Origin, origin)
    if (expired) return Response.json({}, { status: 401 })
    switch (path) {
      case '/v1/me': return Response.json({ subject: 'alice', role: 'admin' })
      case '/v1/session': return Response.json({ managed_account_runtime: true })
      case '/v1/settings/account-runtime':
        if (method === 'POST') {
          assert.equal(body, '{}')
          initialized = true
          return Response.json({ state: 'pending' }, { status: 202 })
        }
        return Response.json({ state: initialized ? 'ready' : 'uninitialized' })
      case '/v1/web-views': return Response.json({ modules: [{ id: 'devices', category: 'client_support',
        frontend: { view_id: 'devices', label: 'Devices', assets: ['devices.js'] } }] })
      case '/v1/devices/invitations':
        assert.deepEqual(JSON.parse(body), { device_type: 'desktop' })
        return Response.json({ link: 'ear-device-pair:?' + new URLSearchParams({
          origin: foreign ? 'https://other.example.invalid' : origin, token: 'i'.repeat(32),
        }) }, { status: 201 })
      case '/v1/devices/redeem':
        redeemed++
        assert.equal(JSON.parse(body).endpoint_id, endpoint)
        return Response.json({ device_id: deviceId, invite: 'earlink-pair:synthetic' })
      case '/v1/devices': return Response.json({ devices: [{ endpoint_id: endpoint, device_type: 'desktop', device_id: deviceId }] })
      default: throw Error()
    }
  })
  assert.ok((await api.connect(token, 'account')).ok)
  assert.ok(api.isAdmin)
  const authorize = api.viewAuthorization()
  assert.equal((await api.runtime(false)).value, 'uninitialized')
  assert.equal((await api.runtime(true)).value, 'pending')
  assert.equal((await api.runtime(false)).value, 'ready')
  assert.equal((await api.views()).value[0].category, 'client_support')
  assert.equal(api.moduleView('devices'), '/results/?view=module&item=devices')
  assert.equal((await api.pairDesktop(endpoint)).ok, false)
  assert.equal(redeemed, 0)
  foreign = false
  assert.equal((await api.pairDesktop(endpoint)).value.deviceId, deviceId)
  assert.equal((await api.checkDevice(endpoint, deviceId)).value, true)
  expired = true
  assert.equal((await api.views()).error, 'unauthorized')
  assert.equal(authorize(), null)
  assert.equal(api.moduleView('devices'), undefined)
})

async function until(predicate) {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (predicate()) return
    await wait(25)
  }
  assert.fail('transfer timeout')
}

test('retry after restart uses original material, isolates accounts and stops on revocation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-cloud-'))
  const path = join(root, 'segment_0001.m4a')
  await writeFile(path, 'synthetic')
  const id = randomUUID(), receipt = randomUUID()
  let valid = true
  const api = { account: 'alice', origin,
    pairDesktop: async () => ({ ok: true, value: { deviceId, invite: 'private-invite' } }),
    checkDevice: async () => ({ ok: true, value: valid }) }
  const recordings = { cloudSource: () => ({ path, row: { startedAt: '2026-01-01T00:00:00Z', durationMs: 1000 } }) }
  const sends = []
  const helper = async request => {
    if (request.op === 'identity') return { endpoint }
    if (request.op === 'pair') return { id: 'b'.repeat(64), relay: '', addrs: [] }
    sends.push(request.args)
    if (sends.length === 1) throw Error('lost receipt')
    return { id: receipt, state: 'accepted', duplicate: true }
  }
  const start = (session = api) => new CloudSync(root, session, recordings, helper)
  let queue = start()
  t.after(async () => { queue.close(); await rm(root, { recursive: true, force: true }) })
  await queue.pair()
  await Promise.all([queue.enqueue(id), queue.enqueue(id)])
  await until(() => queue.status().tasks[0].state === 'retry')
  queue.close()
  const file = join(root, (await readdir(root)).find(entry => entry.length === 64), 'queue.json')
  assert.ok(!(await readFile(file, 'utf8')).includes('private-invite'))
  for (const session of [{ ...api, account: 'bob' }, { ...api, origin: 'https://second.example.invalid' }]) {
    queue = start(session)
    await queue.waitReady()
    assert.equal(queue.status().paired, false)
    assert.deepEqual(queue.status().tasks, [])
    queue.close()
  }
  queue = start()
  await until(() => queue.status().tasks[0].receipt === receipt)
  await queue.enqueue(id)
  assert.equal(sends.length, 2)
  assert.deepEqual(sends[0], sends[1])
  valid = false
  await queue.enqueue(randomUUID())
  await until(() => queue.status().revoked)
  assert.equal(sends.length, 2)
})

test('a late directory cannot restore a disabled view, older servers can omit session capabilities', async () => {
  let first = true, release
  const held = new Promise(resolve => { release = resolve })
  const api = new EarSession(origin, async url => {
    if (url.pathname === '/v1/me') return Response.json({ subject: 'example', role: 'user' })
    if (url.pathname === '/v1/session') return Response.json({}, { status: 404 })
    if (!first) return Response.json({ modules: [] })
    first = false
    await held
    return Response.json({ modules: [{ id: 'notes', category: 'application', frontend: { label: 'Notes', path: '/notes/' } }] })
  })
  assert.ok((await api.connect(token)).ok)
  assert.equal((await api.runtime(false)).value, 'unsupported')
  const previous = api.views()
  assert.deepEqual((await api.views()).value, [])
  release()
  assert.equal((await previous).error, 'disconnected')
  assert.equal(api.moduleView('notes'), undefined)
})

test('identity changes stop pending transfers before consuming a second invitation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-binding-'))
  const path = join(root, 'sample.m4a')
  await writeFile(path, 'synthetic')
  let invites = 0, key = endpoint
  const api = { origin, account: 'alice', pairDesktop: async () => {
    invites++
    return { ok: true, value: { invite: 'test', deviceId } }
  }, checkDevice: async () => ({ ok: true, value: false }) }
  const recordings = { cloudSource: () => ({ path, row: { startedAt: '2026-01-01T00:00:00Z', durationMs: 10 } }) }
  const queue = new CloudSync(root, api, recordings, async request =>
    request.op === 'identity' ? { endpoint: key } : { id: 'b'.repeat(64), relay: '', addrs: [] })
  t.after(async () => { queue.close(); await rm(root, { recursive: true, force: true }) })
  await queue.pair()
  await queue.enqueue(randomUUID())
  await until(() => queue.status().revoked)
  key = 'd'.repeat(64)
  await assert.rejects(queue.pair(), /原设备密钥/)
  assert.equal(invites, 1)
  assert.equal(queue.status().paired, false)
  assert.equal(queue.status().tasks.length, 1)
})

test('only a missing personal lane authorizes provisioning, readiness requires authenticated access', async () => {
  let failure = '', state = 'uninitialized', posts = 0, reads = 0, standby = true
  const api = new EarSession(origin, async (url, { headers, method }) => {
    if (url.pathname === '/v1/me') return Response.json({ subject: 'fixture', role: 'admin' })
    if (url.pathname === '/v1/session') {
      if (!headers.Authorization) return Response.json({ multiuser: true, managed_accounts: true, managed_account_runtime: true })
      assert.equal(headers.Authorization, 'Bearer ' + token)
      if (failure === 'expired') return Response.json({}, { status: 401 })
      return failure ? Response.json({ code: failure }, { status: 503 }) : Response.json({ multiuser: true })
    }
    assert.equal(url.pathname, '/v1/settings/account-runtime')
    if (method === 'GET') { reads++; return Response.json({ state }) }
    posts++
    if (standby) return Response.json({ code: 'standby_slot_unavailable' }, { status: 503 })
    return Response.json({ state: 'pending' }, { status: 200 })
  })
  assert.ok((await api.connect(token, 'account')).ok)
  assert.equal((await api.runtime(true)).value, 'ready')
  failure = 'server_busy'
  assert.equal((await api.runtime(true)).error, 'server')
  assert.equal(reads, 0)
  failure = 'personal_lane_unavailable'
  state = 'pending'
  assert.equal((await api.runtime(true)).value, 'pending')
  state = 'ready'
  assert.equal((await api.runtime(true)).value, 'unavailable')
  assert.equal(posts, 0)
  state = 'uninitialized'
  assert.equal((await api.runtime(true)).value, 'standby')
  standby = false
  assert.equal((await api.runtime(true)).error, 'invalid_response')
  assert.equal(posts, 2)
  failure = 'expired'
  assert.equal((await api.runtime(false)).error, 'unauthorized')
  assert.equal((await api.runtime(false)).error, 'disconnected')
})

test('revocation during transfer resumes the same task after pairing and damaged queues stay intact', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-revoke-'))
  const path = join(root, 'fixture.m4a')
  await writeFile(path, 'synthetic')
  let active = true
  const api = { origin, account: 'fixture', pairDesktop: async () => ({ ok: true, value: { deviceId, invite: 'fixture' } }),
    checkDevice: async () => ({ ok: true, value: active }) }
  const recordings = { cloudSource: () => ({ path, row: { startedAt: '2026-01-01T00:00:00Z', durationMs: 10 } }) }
  const sends = [], id = randomUUID(), receipt = randomUUID()
  const start = () => new CloudSync(root, api, recordings, async request => {
    if (request.op === 'identity') return { endpoint }
    if (request.op === 'pair') return { id: 'a'.repeat(64), relay: '', addrs: [] }
    sends.push(request.args)
    if (sends.length === 1) active = false
    return sends.length !== 2 ? { error: 'forbidden' } : { id: receipt, state: 'accepted', duplicate: true }
  })
  const queue = start()
  t.after(async () => { queue.close(); await rm(root, { recursive: true, force: true }) })
  await queue.pair()
  await queue.enqueue(id)
  await until(() => queue.status().revoked)
  active = true
  await queue.pair()
  await until(() => queue.status().tasks[0].receipt === receipt)
  assert.deepEqual(sends[0], sends[1])
  await queue.enqueue(randomUUID())
  await until(() => queue.status().tasks[1].state === 'blocked')
  assert.ok(queue.status().paired)
  queue.close()
  const file = join(root, (await readdir(root)).find(entry => entry.length === 64), 'queue.json')
  const saved = JSON.parse(await readFile(file, 'utf8'))
  const reopened = start()
  assert.equal(reopened.status().tasks[0].receipt, receipt)
  reopened.close()
  saved.tasks[id].args.material.capture_id = randomUUID()
  const damaged = JSON.stringify(saved)
  await writeFile(file, damaged)
  assert.throws(start)
  assert.equal(await readFile(file, 'utf8'), damaged)
  assert.equal(sends.length, 3)
})

test('migrates only proven same-account loopback predecessors to gateway scope and retires source queue', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-migrate-'))
  const path = join(root, 'fixture.m4a')
  await writeFile(path, 'synthetic')
  t.after(() => rm(root, { recursive: true, force: true }))
  const recordings = { cloudSource: () => ({ path, row: { startedAt: '2026-01-01T00:00:00Z', durationMs: 10 } }) }
  const oldLoopback = 'http://127.0.0.1:43125'
  const newLoopback = 'http://127.0.0.1:51982'
  const gatewayScope = 'earlink-gateway://' + 'f'.repeat(64)
  const peerId = 'b'.repeat(64)
  const adopted = []
  const helper = async request => {
    if (request.op === 'identity') return { endpoint }
    if (request.op === 'pair') return { id: peerId, relay: '', addrs: [] }
    if (request.op === 'adopt_identity') {
      adopted.push(request)
      return { endpoint: request.endpoint }
    }
    throw Error('unexpected helper call')
  }

  // Legacy 0.1.1-dev.7.2 paired under ephemeral loopback port
  const legacyApi = {
    origin: oldLoopback, account: 'mys',
    pairDesktop: async () => ({ ok: true, value: { deviceId, invite: 'fixture' } }),
    checkDevice: async () => ({ ok: true, value: true }),
  }
  const legacy = new CloudSync(root, legacyApi, recordings, helper)
  await legacy.pair()
  legacy.close()

  // Another account ('bob') must NOT adopt mys's loopback profile even if server checkDevice says true
  const bob = new CloudSync(root, { ...legacyApi, origin: newLoopback, account: 'bob' }, recordings, helper, gatewayScope)
  await bob.waitReady()
  assert.equal(bob.status().paired, false)
  assert.equal(adopted.length, 0)
  bob.close()

  // Same account ('mys') on new loopback port with gatewayScope adopts once and retires legacy queue.json
  const upgraded = new CloudSync(root, { ...legacyApi, origin: newLoopback }, recordings, helper, gatewayScope)
  await upgraded.waitReady()
  assert.equal(upgraded.status().paired, true)
  assert.equal(upgraded.status().endpointId, endpoint)
  assert.equal(adopted.length, 1)
  upgraded.close()
})
