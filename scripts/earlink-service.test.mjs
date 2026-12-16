import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EarLinkService, earLinkCommand } from '../dist/main/earlink.js'

test('the bundled EarLink helper takes precedence in the stock Electron preview', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-desktop-earlink-command-'))
  const previous = process.env.EAR_DESKTOP_EARLINK_HELPER
  t.after(async () => {
    if (previous === undefined) delete process.env.EAR_DESKTOP_EARLINK_HELPER
    else process.env.EAR_DESKTOP_EARLINK_HELPER = previous
    await rm(root, { recursive: true, force: true })
  })
  const resources = join(root, 'Resources')
  const override = join(root, 'dev-helper')
  await writeFile(override, '')
  process.env.EAR_DESKTOP_EARLINK_HELPER = override
  assert.equal(earLinkCommand(resources, root, true), null)
  assert.deepEqual(earLinkCommand(resources, root, false), { executable: override, args: [] })

  const binary = join(resources, 'earlink', process.platform === 'win32' ? 'earlink-desktop.exe' : 'earlink-desktop')
  await mkdir(join(resources, 'earlink'), { recursive: true })
  await writeFile(binary, '')
  assert.deepEqual(earLinkCommand(resources, root, true), { executable: binary, args: [] })
  assert.deepEqual(earLinkCommand(resources, root, false), { executable: binary, args: [] })
})

test('only committed EarLink recording IDs resolve to files inside the profile', { timeout: 5_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-desktop-earlink-test-'))
  const endpoint = 'a'.repeat(64)
  const id = 'b'.repeat(32)
  const foreignId = 'c'.repeat(32)
  const relative = `imports/${endpoint}/${id}/recording.m4a`
  const media = join(root, relative)
  await mkdir(join(root, 'imports', endpoint, id), { recursive: true })
  await writeFile(media, 'synthetic recording')
  const recordingDirectory = join(root, 'imports', endpoint, id)
  const manifest = JSON.stringify({ request: { id, context: 'd'.repeat(32) } })
  await writeFile(join(recordingDirectory, 'recording.json'), manifest)
  await writeFile(join(recordingDirectory, 'context.jsonl.gz'), 'synthetic context')

  const fixture = join(root, 'helper.mjs')
  await writeFile(fixture, `
    import { createInterface } from 'node:readline'
    const status = { endpoint_id: '${endpoint}', peers: [] }
    const recording = { endpoint_id: '${endpoint}', id: '${id}', name: 'Test.m4a',
      started_at_ms: 1, ended_at_ms: 2, size: 19, path: '${relative}' }
    const send = value => console.log(JSON.stringify(value))
    send({ method: 'ready', params: status })
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line)
      if (method === 'shutdown') break
      const result = method === 'status' ? status : { recordings: [
        recording, { ...recording, id: '${foreignId}', path: '../../outside.m4a' },
      ] }
      send({ id, result })
    }
  `)

  const ready = Promise.withResolvers()
  let changes = 0
  const link = new EarLinkService(root, () => ({ executable: process.execPath, args: [fixture] }), [], () => {
    if (++changes === 2) ready.resolve()
  })
  t.after(async () => {
    link.stop()
    await rm(root, { recursive: true, force: true })
  })
  link.start()
  await ready.promise
  assert.equal((await link.status()).state, 'ready')
  assert.deepEqual((await link.recordings()).map(item => item.id), [id])
  assert.equal(await link.recordingPath(endpoint, id), await realpath(media))
  await assert.rejects(link.recordingPath(endpoint, foreignId), /Unknown EarLink recording/)
  await assert.rejects(link.recordingPath(endpoint, '../../outside.m4a'), /Unknown EarLink recording/)

  const exported = await link.exportRecording(endpoint, id, root)
  assert.equal(await readFile(join(exported, 'recording.m4a'), 'utf8'), 'synthetic recording')
  assert.equal(await readFile(join(exported, 'context.jsonl.gz'), 'utf8'), 'synthetic context')
  assert.equal(await readFile(join(exported, 'recording.json'), 'utf8'), manifest)
  assert.notEqual(await link.exportRecording(endpoint, id, root), exported)

  if (process.platform !== 'win32') {
    const unrelated = join(root, 'unrelated.m4a')
    await writeFile(unrelated, 'unrelated content')
    await rm(media)
    await symlink(unrelated, media)
    await assert.rejects(link.recordingPath(endpoint, id), /recording is unavailable/)
  }
})

test('relay approval requires the production relay and the running endpoint', { timeout: 5_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-desktop-earlink-admission-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const endpoint = 'a'.repeat(64)
  const other = 'b'.repeat(64)
  const fixture = join(root, 'helper.mjs')
  await writeFile(fixture, `
    import { createInterface } from 'node:readline'
    const status = { endpoint_id: '${endpoint}', peers: [] }
    const events = [
      { endpoint_id: '${other}', state: 'approval_pending' }, null,
      { endpoint_id: '${endpoint}', state: 'unavailable' },
      { endpoint_id: '${endpoint}', state: 'approval_pending' },
      { endpoint_id: '${endpoint}', state: 'approval_pending' },
      { endpoint_id: '${endpoint}', state: 'unavailable' },
      { endpoint_id: '${endpoint}', state: 'approval_pending' },
      { endpoint_id: '${endpoint}', state: 'online' },
      { endpoint_id: '${endpoint}', state: 'approval_pending' },
      { endpoint_id: '${endpoint}', state: 'online' },
    ]
    const send = value => console.log(JSON.stringify(value))
    send({ method: 'ready', params: status })
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line)
      if (method === 'shutdown') break
      send({ method: 'relay.admission', params: events.shift() })
      send({ id, result: status })
    }
  `)

  function start(relayArgs) {
    let changes = 0
    const ready = Promise.withResolvers()
    const link = new EarLinkService(root, () => ({ executable: process.execPath, args: [fixture] }), relayArgs, () => {
      if (++changes === 2) ready.resolve()
    })
    t.after(() => link.stop())
    link.start()
    return { link, ready: ready.promise, changeCount: () => changes }
  }

  const { link, ready, changeCount } = start(['--relay', 'https://relay.mythlink.cn:30000'])
  await ready
  const expected = [null, null, null, endpoint, endpoint, null, null, null, endpoint, null]
  for (const [index, approval] of expected.entries()) {
    await link.status()
    assert.equal(link.relayApproval(), approval)
    if (index === 4) link.dismissRelayApproval()
  }
  assert.equal(changeCount(), 6)

  const custom = start(['--relay', 'https://relay.example.org'])
  await custom.ready
  for (let i = 0; i < 5; i++) await custom.link.status()
  assert.equal(custom.link.relayApproval(), null)
  assert.equal(custom.changeCount(), 2)
})

test('relay checks expose the last result and saving restarts with the same device storage', { timeout: 5_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-desktop-earlink-settings-'))
  const endpoint = 'a'.repeat(64)
  const fixture = join(root, 'helper.mjs')
  const checked = 'https://relay.fixture.test:30000'
  await writeFile(fixture, `
    import { createInterface } from 'node:readline'
    const endpoint_id = '${endpoint}'
    const status = { endpoint_id, peers: [] }
    const send = value => console.log(JSON.stringify(value))
    send({ method: 'ready', params: status })
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method } = JSON.parse(line)
      if (method === 'shutdown') break
      const result = method === 'relay.check'
        ? { state: process.argv.includes('${checked}') ? 'online' : 'unavailable' }
        : status
      send({ id, result })
    }
  `)
  const ready = Array.from({ length: 4 }, () => Promise.withResolvers())
  let readyTransitions = 0
  let lastState
  const link = new EarLinkService(root, () => ({ executable: process.execPath, args: [fixture] }), [], async () => {
    const { state } = await link.status()
    if (state === 'ready' && lastState !== 'ready') {
      ready[readyTransitions++]?.resolve()
    }
    lastState = state
  })
  t.after(async () => {
    link.stop()
    await rm(root, { recursive: true, force: true })
  })
  link.start()
  await ready[0].promise
  assert.equal(link.knownDeviceId(endpoint), endpoint)
  assert.throws(() => link.knownDeviceId('b'.repeat(64)), /Unknown EarLink device/)
  await assert.rejects(link.saveRelay('https://relay.fixture.test/not-an-origin', 30001, true))
  assert.equal((await link.status()).relay.state, 'disabled')
  await link.saveRelay(checked + '/', 30001, true)
  await ready[1].promise
  const status = await link.checkRelay()
  assert.equal(status.endpointId, endpoint)
  assert.equal(status.relay.url, checked)
  assert.equal(status.relay.quicPort, 30001)
  assert.equal(status.relay.state, 'online')
  assert.ok(status.relay.checkedAtMs > 0)
  assert.deepEqual(JSON.parse(await readFile(join(root, 'relay-settings.json'), 'utf8')), {
    enabled: true, url: checked, quicPort: 30001,
  })

  const disabled = await link.saveRelay(checked, 30001, false)
  assert.equal(disabled.relay.state, 'disabled')
  assert.equal(disabled.relay.url, null)
  assert.equal(disabled.relay.preferredUrl, checked)
  assert.equal(disabled.relay.preferredQuicPort, 30001)
  assert.deepEqual(JSON.parse(await readFile(join(root, 'relay-settings.json'), 'utf8')), {
    enabled: false, url: checked, quicPort: 30001,
  })
  await ready[2].promise
  await link.saveRelay(disabled.relay.preferredUrl, disabled.relay.preferredQuicPort, true)
  await ready[3].promise
  const restored = await link.status()
  assert.equal(restored.endpointId, endpoint)
  assert.equal(restored.relay.url, checked)
  assert.equal(restored.relay.quicPort, 30001)
})

test('cloud gateway pairing, local_origin validation, and unpair update cloudGatewayOrigin', { timeout: 5_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-desktop-earlink-gateway-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const endpoint = 'a'.repeat(64)
  const gatewayId = 'c'.repeat(64)
  const fixture = join(root, 'helper.mjs')
  await writeFile(fixture, `
    import { createInterface } from 'node:readline'
    let cloud_gateway = {
      state: 'unpaired', endpoint_id: null, name: null, relay: null,
      local_origin: null, connected: false, error: null,
    }
    const status = () => ({ endpoint_id: '${endpoint}', peers: [], cloud_gateway })
    const send = value => console.log(JSON.stringify(value))
    send({ method: 'ready', params: status() })
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line)
      if (method === 'shutdown') break
      if (method === 'gateway.pair') {
        if (!params.invite.startsWith('earlink-pair:valid')) {
          send({ id, error: { message: 'Invite invalid, expired or unavailable' } })
          continue
        }
        cloud_gateway = {
          state: 'ready', endpoint_id: '${gatewayId}', name: 'EAR Huawei Gateway',
          relay: 'https://relay.mythlink.cn:30000', local_origin: 'http://127.0.0.1:51234',
          connected: true, error: null,
        }
        send({ method: 'gateway.changed', params: cloud_gateway })
      } else if (method === 'gateway.unpair') {
        cloud_gateway = {
          state: 'unpaired', endpoint_id: null, name: null, relay: null,
          local_origin: null, connected: false, error: null,
        }
        send({ method: 'gateway.changed', params: cloud_gateway })
      }
      send({ id, result: status() })
    }
  `)
  const ready = Promise.withResolvers()
  let changes = 0
  const link = new EarLinkService(root, () => ({ executable: process.execPath, args: [fixture] }), [], () => {
    if (++changes === 2) ready.resolve()
  })
  t.after(() => link.stop())
  link.start()
  await ready.promise

  assert.equal(link.cloudGatewayOrigin(), null)
  await assert.rejects(link.pairGateway('not-an-invite'), /有效的 EarLink 网关配对码/)
  await assert.rejects(link.pairGateway('earlink-pair:bad_token_1234567890'), /Invite invalid/)

  const paired = await link.pairGateway('earlink-pair:valid_token_1234567890')
  assert.equal(link.cloudGatewayOrigin(), 'http://127.0.0.1:51234')
  assert.equal(paired.cloudGateway?.name, 'EAR Huawei Gateway')
  assert.equal(link.knownDeviceId(gatewayId), gatewayId)

  const unpaired = await link.unpairGateway()
  assert.equal(link.cloudGatewayOrigin(), null)
  assert.equal(unpaired.cloudGateway?.state, 'unpaired')
})
