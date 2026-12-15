import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { CloudSync, hasPersistedPendingCapture } from '../dist/main/cloud-sync.js'
import { EarSession } from '../dist/main/ear-api.js'
import { Recordings } from '../dist/main/recordings.js'
import { trayIconPng } from '../dist/main/tray-icon.js'
import { TraySettingsStore } from '../dist/main/tray-settings.js'

const origin = 'https://ear.example.invalid'
const token = 't'.repeat(43)
const deviceId = 'desktop_' + 'd'.repeat(32)

test('accountModel handles omitted allow_public_https, key preservation, clear and 409/422 errors', async () => {
  const sentBodies = []
  let nextStatus = 200
  let stored = {
    revision: 1,
    configured: false,
    base_url: null,
    model: null,
    has_api_key: false,
    approved_base_urls: ['https://models.example.invalid/v1'],
    // Server omits allow_public_https when false
  }
  const api = new EarSession(origin, async (url, { method, body }) => {
    if (url.pathname === '/v1/me') return Response.json({ subject: 'mys', role: 'user' })
    assert.equal(url.pathname, '/v1/settings/account-model')
    if (method === 'GET') return Response.json(stored)
    assert.equal(method, 'PUT')
    const parsed = JSON.parse(body)
    sentBodies.push(parsed)
    if (nextStatus !== 200) return Response.json({ code: 'err' }, { status: nextStatus })
    if (parsed.clear === true) {
      stored = { ...stored, revision: stored.revision + 1, configured: false, base_url: null, model: null, has_api_key: false }
      return Response.json(stored)
    }
    stored = {
      ...stored,
      revision: stored.revision + 1,
      configured: true,
      base_url: parsed.base_url,
      model: parsed.model,
      has_api_key: Boolean(parsed.api_key) || stored.has_api_key,
    }
    return Response.json(stored)
  })
  assert.ok((await api.connect(token, 'account')).ok)

  const initial = await api.accountModel()
  assert.equal(initial.ok, true)
  assert.equal(initial.value.allowPublicHttps, false)
  assert.equal(initial.value.configured, false)
  assert.deepEqual(initial.value.approvedBaseUrls, ['https://models.example.invalid/v1'])

  const configured = await api.saveAccountModel({
    revision: 1, baseUrl: 'https://models.example.invalid/v1', model: 'gpt-6-luna', apiKey: 'sk-test-secret',
  })
  assert.equal(configured.ok, true)
  assert.equal(configured.value.configured, true)
  assert.equal(configured.value.revision, 2)
  assert.deepEqual(sentBodies[0], {
    expected_revision: 1, base_url: 'https://models.example.invalid/v1', model: 'gpt-6-luna', api_key: 'sk-test-secret',
  })

  // Updating model without supplying apiKey must omit api_key completely (never send null)
  const renamed = await api.saveAccountModel({
    revision: 2, baseUrl: 'https://models.example.invalid/v1', model: 'gpt-6-sol', apiKey: '   ',
  })
  assert.equal(renamed.ok, true)
  assert.equal(Object.hasOwn(sentBodies[1], 'api_key'), false)

  nextStatus = 409
  assert.equal((await api.saveAccountModel({ revision: 2, clear: true })).error, 'conflict')
  nextStatus = 422
  assert.equal((await api.saveAccountModel({ revision: 3, baseUrl: 'https://unapproved.invalid/v1', model: 'm' })).error, 'invalid_input')
  nextStatus = 200
  const cleared = await api.saveAccountModel({ revision: 3, clear: true })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.value.configured, false)
})

test('shared EarLink identity avoids second approval and falls back to profile identity on conflict', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-shared-id-'))
  const sharedDir = join(root, 'earlink')
  const audioPath = join(root, 'segment_0001.m4a')
  await mkdir(sharedDir, { recursive: true })
  await writeFile(audioPath, 'synthetic')
  t.after(() => rm(root, { recursive: true, force: true }))

  const sharedEndpoint = '1'.repeat(64)
  const profileEndpoint = '2'.repeat(64)
  const peerId = '9'.repeat(64)
  const recordings = { cloudSource: () => ({ path: audioPath, row: { startedAt: '2026-01-01T00:00:00Z', durationMs: 1000 } }) }

  let conflictShared = false
  let handshakeRejectShared = false
  const sendProfiles = []
  const helper = async req => {
    if (req.op === 'identity') return { endpoint: req.profile === sharedDir ? sharedEndpoint : profileEndpoint }
    if (req.op === 'pair') {
      if (handshakeRejectShared && req.profile === sharedDir) return { error: 'rejected' }
      return { id: peerId, relay: '', addrs: [] }
    }
    if (req.op === 'send') {
      sendProfiles.push(req.profile)
      return { id: randomUUID(), state: 'dispatched', duplicate: false }
    }
    throw new Error('unexpected op')
  }

  // Account 1 uses sharedIdentityDir directly
  const api1 = {
    origin, account: 'alice',
    pairDesktop: async ep => ep === sharedEndpoint && conflictShared
      ? { ok: false, error: 'conflict' }
      : { ok: true, value: { deviceId, invite: 'inv' } },
    checkDevice: async () => ({ ok: true, value: true }),
  }
  const sync1 = new CloudSync(root, api1, recordings, helper, origin, sharedDir)
  await sync1.pair()
  assert.equal(sync1.status().paired, true)
  assert.equal(sync1.status().endpointId, sharedEndpoint)
  const rec1 = randomUUID()
  await sync1.enqueue(rec1)
  await new Promise(r => setTimeout(r, 80))
  assert.deepEqual(sendProfiles, [sharedDir])
  sync1.close()

  // Account 2 on the same PC hits HTTP conflict on sharedEndpoint -> falls back to profileEndpoint
  conflictShared = true
  const sync2 = new CloudSync(root, { ...api1, account: 'bob' }, recordings, helper, origin, sharedDir)
  await sync2.pair()
  assert.equal(sync2.status().paired, true)
  assert.equal(sync2.status().endpointId, profileEndpoint)
  sync2.close()

  // Account 3 hits v2 handshake rejection on sharedEndpoint -> also falls back to profileEndpoint
  conflictShared = false
  handshakeRejectShared = true
  const sync3 = new CloudSync(root, { ...api1, account: 'carol' }, recordings, helper, origin, sharedDir)
  await sync3.pair()
  assert.equal(sync3.status().paired, true)
  assert.equal(sync3.status().endpointId, profileEndpoint)
  sync3.close()
})

test('local recording stageReplacementCapture, deleteRecording, and offline pending queue guard', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-rec-manage-'))
  const recRoot = join(root, 'recordings')
  const syncRoot = join(root, 'cloud-sync')
  t.after(() => rm(root, { recursive: true, force: true }))

  const store = new Recordings(recRoot, null)
  const id = randomUUID()
  const recDir = join(recRoot, id)
  await mkdir(recDir, { recursive: true })
  await writeFile(join(recDir, 'segment_0001.m4a'), 'audio-bytes-fixture')
  await writeFile(join(recDir, 'recording.json'), JSON.stringify({
    id, filename: 'slice.m4a', startedAt: '2026-10-23T05:57:08.000Z', durationMs: 600000, state: 'saved',
  }))

  assert.equal(store.list().items.length, 1)
  const staged = await store.stageReplacementCapture(id)
  assert.notEqual(staged.nextId, id)
  assert.equal(await readFile(join(recRoot, staged.nextId, 'segment_0001.m4a'), 'utf8'), 'audio-bytes-fixture')
  await staged.commit()

  const afterReissue = store.list().items
  assert.equal(afterReissue.length, 1)
  assert.equal(afterReissue[0].id, staged.nextId)

  // Persisted pending task guard blocks deletion while queued in another offline profile
  const foreignProfile = join(syncRoot, 'a'.repeat(64))
  await mkdir(foreignProfile, { recursive: true })
  await writeFile(join(foreignProfile, 'queue.json'), JSON.stringify({
    binding: { endpoint: '1'.repeat(64), deviceId, peer: { id: '9'.repeat(64) } },
    tasks: {
      [staged.nextId]: {
        state: 'queued',
        deviceId,
        attempts: 0,
        args: {
          material: {
            kind: 'recording_audio', version: 1, capture_id: staged.nextId,
            material_id: staged.nextId + '.audio', media_type: 'audio/mp4',
            captured_at: '2026-10-23T05:57:08.000Z',
          },
          attachment: { name: 'segment_0001.m4a', size: 19, sha256: 'c'.repeat(64) },
        },
      },
    },
  }))
  assert.equal(hasPersistedPendingCapture(syncRoot, staged.nextId), true)
  assert.equal(hasPersistedPendingCapture(syncRoot, randomUUID()), false)

  assert.equal(await store.deleteRecording(staged.nextId), true)
  assert.equal(store.list().items.length, 0)
  assert.equal(await store.deleteRecording(staged.nextId), false)
})

test('TraySettingsStore persists preference and trayIconPng emits a valid 16x16 RGBA PNG', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-tray-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'tray-settings.json')

  const store = new TraySettingsStore(file, true)
  assert.equal(store.status().supported, true)
  assert.equal(store.setCloseToTray(false).closeToTray, false)
  const reopened = new TraySettingsStore(file, true)
  assert.equal(reopened.closeToTray(), false)

  const png = trayIconPng()
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  assert.equal(png.subarray(12, 16).toString('ascii'), 'IHDR')
  assert.equal(png.readUInt32BE(16), 16)
  assert.equal(png.readUInt32BE(20), 16)
  assert.equal(png.subarray(png.length - 8, png.length - 4).toString('ascii'), 'IEND')
})
