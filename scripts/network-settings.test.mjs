import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  connectionOrigin,
  defaultSshTunnelOrigin,
  EarSession,
  sshTunnelOrigin,
} from '../dist/main/ear-api.js'
import { NetworkSettingsStore } from '../dist/main/network-settings.js'

const sshOrigin = 'http://127.0.0.1:18187'
const domainOrigin = 'https://ear.example.org'
const token = 'A'.repeat(43)
const identity = { subject: 'test-account', role: 'user' }
const endpoint = 'a'.repeat(64)
const deviceId = `desktop_${'a'.repeat(32)}`
const invite = 'earlink-pair:AbCdEf0123456789'
const redemptionToken = 'B'.repeat(32)

const ok = value => ({ ok: true, value })
const failure = error => ({ ok: false, error })

function settingsFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ear-network-settings-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'network-settings.json')
}

function defaults(bakedOrigin, revision = 1) {
  const mode = bakedOrigin ? 'domain' : 'earlink'
  return {
    revision,
    mode,
    sshUrl: sshOrigin,
    domainUrl: bakedOrigin ?? '',
    activeOrigin: bakedOrigin,
    defaultMode: mode,
    bakedOrigin,
  }
}

test('sshTunnelOrigin accepts and normalizes only supported loopback origins', () => {
  assert.equal(defaultSshTunnelOrigin, sshOrigin)

  for (const [input, expected] of [
    [sshOrigin, sshOrigin],
    [`${sshOrigin}/`, sshOrigin],
    ['https://127.0.0.1:8443', 'https://127.0.0.1:8443'],
    ['http://[::1]:18187', 'http://[::1]:18187'],
    ['https://[::1]', 'https://[::1]'],
    [`  ${sshOrigin}/  `, sshOrigin],
  ]) {
    assert.equal(sshTunnelOrigin(input), expected, JSON.stringify(input))
  }

  for (const input of [
    'http://localhost:18187',
    'http://127.1:18187',
    'http://127.0.0.2:18187',
    'http://[0:0::1]:18187',
    'http://192.168.1.10:18187',
    'http://127.0.0.1:0',
    'http://127.0.0.1:65536',
    'http://127.0.0.1:080',
    `${sshOrigin}/v1`,
    `${sshOrigin}?x=1`,
    `${sshOrigin}#frag`,
    'http://user:pass@127.0.0.1:18187',
    'ftp://127.0.0.1:18187',
  ]) {
    assert.equal(sshTunnelOrigin(input), null, input)
  }
})

test('connectionOrigin remains HTTPS-only', () => {
  assert.equal(connectionOrigin(sshOrigin), null)
  assert.equal(connectionOrigin(domainOrigin), domainOrigin)
  assert.equal(connectionOrigin(`${domainOrigin}:20001`), `${domainOrigin}:20001`)
})

test('missing settings file uses the defaults for the build', t => {
  const file = settingsFile(t)
  for (const bakedOrigin of [null, domainOrigin]) {
    assert.deepEqual(new NetworkSettingsStore(file, bakedOrigin).current(), defaults(bakedOrigin))
  }
  assert.equal(existsSync(file), false)
})

test('settings persist across reloads; invalid saves preserve state and disk; reset removes the override', t => {
  const file = settingsFile(t)
  const store = new NetworkSettingsStore(file, domainOrigin)
  const customSsh = 'http://[::1]:18187'
  const customDomain = `${domainOrigin}:20001`

  let expectedRevision = 1
  for (const [input, fields] of [
    [
      { mode: 'ssh', sshUrl: ` ${customSsh}/ ` },
      { mode: 'ssh', sshUrl: customSsh, activeOrigin: customSsh },
    ],
    [
      { mode: 'domain', domainUrl: `${customDomain}/` },
      { mode: 'domain', sshUrl: customSsh, domainUrl: customDomain, activeOrigin: customDomain },
    ],
    [
      { mode: 'earlink' },
      { mode: 'earlink', sshUrl: customSsh, domainUrl: customDomain, activeOrigin: null },
    ],
  ]) {
    expectedRevision += 1
    const expected = { ...defaults(domainOrigin, expectedRevision), ...fields }
    assert.deepEqual(store.save(input), ok(expected))
    assert.deepEqual(store.current(), expected)
    assert.deepEqual(new NetworkSettingsStore(file, domainOrigin).current(), { ...expected, revision: 1 })
  }

  const before = store.current()
  const bytes = readFileSync(file)
  for (const input of [
    null,
    [],
    { mode: 'unknown' },
    { mode: 'ssh', sshUrl: 'http://localhost:18187' },
    { mode: 'ssh', sshUrl: '' },
    { mode: 'domain', domainUrl: sshOrigin },
    { mode: 'domain', domainUrl: '' },
    { mode: 'earlink', sshUrl: 18187 },
    { mode: 'earlink', domainUrl: false },
  ]) {
    assert.deepEqual(store.save(input), failure('invalid_input'), JSON.stringify(input))
    assert.deepEqual(store.current(), before)
    assert.deepEqual(readFileSync(file), bytes)
  }

  expectedRevision += 1
  assert.deepEqual(store.save({ mode: 'domain', reset: true }), ok(defaults(domainOrigin, expectedRevision)))
  assert.deepEqual(store.current(), defaults(domainOrigin, expectedRevision))
  assert.equal(existsSync(file), false)
  assert.deepEqual(new NetworkSettingsStore(file, domainOrigin).current(), defaults(domainOrigin))
})

test('corrupted settings fail closed and recover on save or reset', t => {
  const file = settingsFile(t)

  for (const contents of [
    '{',
    JSON.stringify({ mode: 'domain', sshUrl: sshOrigin, domainUrl: 42 }),
    JSON.stringify({ mode: 'domain', sshUrl: sshOrigin, domainUrl: sshOrigin }),
  ]) {
    for (const reset of [false, true]) {
      writeFileSync(file, contents)
      const store = new NetworkSettingsStore(file, domainOrigin)
      assert.deepEqual(store.current(), {
        ...defaults(domainOrigin),
        mode: 'earlink',
        activeOrigin: null,
        corrupted: true,
      })

      const expected = reset
        ? defaults(domainOrigin, 2)
        : { ...defaults(domainOrigin, 2), mode: 'ssh', activeOrigin: sshOrigin }
      assert.deepEqual(store.save({ mode: reset ? 'domain' : 'ssh', reset }), ok(expected))
      assert.deepEqual(store.current(), expected)
      assert.equal(existsSync(file), !reset)
      assert.deepEqual(new NetworkSettingsStore(file, domainOrigin).current(), { ...expected, revision: 1 })
    }
  }
})

test('setOrigin clears the account and invalidates view authorization from the old origin', async () => {
  const session = new EarSession(sshOrigin, async (input, init) => {
    assert.equal(String(input), `${sshOrigin}/v1/me`)
    assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${token}`)
    return Response.json(identity)
  })

  assert.deepEqual(await session.connect(token), ok(identity))
  assert.equal(session.account, identity.subject)
  const authorize = session.viewAuthorization()
  assert.equal(typeof authorize, 'function')
  assert.equal(authorize(), `Bearer ${token}`)

  const generation = session.generation
  session.setOrigin(domainOrigin)

  assert.equal(session.origin, domainOrigin)
  assert.ok(session.generation > generation)
  assert.equal(session.account, undefined)
  assert.equal(authorize(), null)
  assert.equal(session.viewAuthorization(), undefined)
})

test('setOrigin aborts and fences an in-flight connect even if fetch returns a late response', async () => {
  const started = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const session = new EarSession(sshOrigin, async (input, init) => {
    started.resolve({ url: String(input), signal: init?.signal })
    return reply.promise
  })

  const pending = session.connect(token)
  const { url, signal } = await started.promise
  assert.equal(url, `${sshOrigin}/v1/me`)
  assert.equal(signal?.aborted, false)
  const generation = session.generation

  session.setOrigin(null)
  assert.equal(signal.aborted, true)
  assert.ok(session.generation > generation)
  assert.equal(session.origin, null)
  reply.resolve(Response.json(identity))

  assert.deepEqual(await pending, failure('disconnected'))
  assert.equal(session.account, undefined)
})

function pairLink(entries) {
  return `ear-device-pair:?${new URLSearchParams(entries)}`
}

function v2Link(overrides = {}, extra = []) {
  return pairLink([
    ...Object.entries({ v: '2', invite, device_id: deviceId, ...overrides }),
    ...extra,
  ])
}

async function pairingSession(origin, link) {
  const calls = []
  const session = new EarSession(origin, async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    calls.push({ origin: url.origin, path: url.pathname, method, body: init?.body })

    switch (url.pathname) {
      case '/v1/me':
        return Response.json(identity)
      case '/v1/devices/invitations':
        return Response.json({ link }, { status: 201 })
      case '/v1/devices/redeem':
        return Response.json({ invite, device_id: deviceId })
      default:
        throw new Error(`Unexpected request: ${method} ${url}`)
    }
  })

  assert.deepEqual(await session.connect(token), ok(identity))
  calls.length = 0
  return { session, calls }
}

function assertPairingCalls(calls, origin, redeemed = false) {
  assert.deepEqual(calls.map(({ origin, path, method }) => ({ origin, path, method })), [
    { origin, path: '/v1/devices/invitations', method: 'POST' },
    ...(redeemed ? [{ origin, path: '/v1/devices/redeem', method: 'POST' }] : []),
  ])
  assert.deepEqual(JSON.parse(calls[0].body), { device_type: 'desktop' })
  if (redeemed) {
    assert.deepEqual(JSON.parse(calls[1].body), {
      token: redemptionToken,
      endpoint_id: endpoint,
      name: 'EAR Desktop',
    })
  }
}

test('pairDesktop v1 redeems a same-origin link and rejects a foreign origin', async () => {
  for (const linkOrigin of [domainOrigin, 'https://other.example.org']) {
    const link = pairLink({ origin: linkOrigin, token: redemptionToken })
    const { session, calls } = await pairingSession(domainOrigin, link)
    const sameOrigin = linkOrigin === domainOrigin

    assert.deepEqual(await session.pairDesktop(endpoint),
      sameOrigin ? ok({ invite, deviceId }) : failure('invalid_response'))
    assertPairingCalls(calls, domainOrigin, sameOrigin)
  }
})

test('pairDesktop v2 accepts direct invites over SSH with no origin or a matching origin', async () => {
  for (const fields of [{}, { origin: sshOrigin }]) {
    const { session, calls } = await pairingSession(sshOrigin, v2Link(fields))

    assert.deepEqual(await session.pairDesktop(endpoint), ok({ invite, deviceId }))
    assertPairingCalls(calls, sshOrigin)
  }
})

test('pairDesktop v2 rejects invalid links without attempting redemption', async t => {
  for (const [name, link] of [
    ['mismatched origin', v2Link({ origin: domainOrigin })],
    ['duplicate query parameter', v2Link({}, [['invite', invite]])],
    ['unknown query parameter', v2Link({}, [['unexpected', '1']])],
    ['short invite', v2Link({ invite: 'earlink-pair:short' })],
    ['malformed invite', v2Link({ invite: 'earlink-pair:AbCdEf012345678!' })],
    ['invalid device ID', v2Link({ device_id: `desktop_${'g'.repeat(32)}` })],
    ['unsupported version', v2Link({ v: '3' })],
    ['empty authority', v2Link().replace('ear-device-pair:?', 'ear-device-pair://?')],
    ['empty fragment', `${v2Link()}#`],
  ]) {
    await t.test(name, async () => {
      const { session, calls } = await pairingSession(sshOrigin, link)
      assert.deepEqual(await session.pairDesktop(endpoint), failure('invalid_response'))
      assertPairingCalls(calls, sshOrigin)
    })
  }
})

test('earlink_cloud mode derives activeOrigin dynamically from setTunnelOrigin without persisting the ephemeral port', t => {
  const file = settingsFile(t)
  const store = new NetworkSettingsStore(file, null)
  const saved = store.save({ mode: 'earlink_cloud' })
  assert.equal(saved.ok, true)
  assert.equal(saved.value.mode, 'earlink_cloud')
  assert.equal(saved.value.activeOrigin, null)

  const gwA = 'a'.repeat(64)
  const gwB = 'b'.repeat(64)
  const updated = store.setTunnelOrigin('http://127.0.0.1:54321', gwA)
  assert.ok(updated)
  assert.equal(updated.activeOrigin, 'http://127.0.0.1:54321')
  assert.equal(updated.activeGatewayId, gwA)
  assert.ok(updated.revision > saved.value.revision)
  // Duplicate call with same origin + gatewayId is a no-op
  assert.equal(store.setTunnelOrigin('http://127.0.0.1:54321', gwA), null)
  // Replacing gateway on same port still produces a new revision and route identity
  const replaced = store.setTunnelOrigin('http://127.0.0.1:54321', gwB)
  assert.ok(replaced)
  assert.equal(replaced.activeGatewayId, gwB)
  assert.ok(replaced.revision > updated.revision)
  // Non-loopback tunnel origin is rejected (normalized to null)
  const cleared = store.setTunnelOrigin('https://evil.example.org', gwB)
  assert.ok(cleared)
  assert.equal(cleared.activeOrigin, null)
  assert.equal(cleared.activeGatewayId, undefined)

  // Reloaded store preserves earlink_cloud mode with activeOrigin=null until runtime tunnel reports ready
  const reloaded = new NetworkSettingsStore(file, null)
  assert.equal(reloaded.current().mode, 'earlink_cloud')
  assert.equal(reloaded.current().activeOrigin, null)
})

test('pairDesktop over dynamic loopback tunnel accepts upstream loopback or HTTPS origin in link', async () => {
  const dynamicTunnelOrigin = 'http://127.0.0.1:54321'
  for (const upstream of [sshOrigin, domainOrigin]) {
    const v1 = pairLink({ origin: upstream, token: redemptionToken })
    const { session: s1, calls: c1 } = await pairingSession(dynamicTunnelOrigin, v1)
    assert.deepEqual(await s1.pairDesktop(endpoint), ok({ invite, deviceId }))
    assertPairingCalls(c1, dynamicTunnelOrigin, true)
  }

  const v2 = v2Link({ origin: sshOrigin })
  const { session: s2, calls: c2 } = await pairingSession(dynamicTunnelOrigin, v2)
  assert.deepEqual(await s2.pairDesktop(endpoint), ok({ invite, deviceId }))
  assertPairingCalls(c2, dynamicTunnelOrigin, false)
})
