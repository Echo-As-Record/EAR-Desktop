// Electron test entry only: replace the network before loading the real main process.
import { app, dialog, safeStorage, shell } from 'electron'
import { rename } from 'node:fs/promises'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { URL } from 'node:url'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { TEST_INSTANCE, TEST_ORIGIN } from '../../dist/contracts/desktop.js'
import { createRecordFixture } from './records.mjs'
const { Response } = globalThis
const user = { id: 1, username: 'test_user', display_name: 'Test', is_admin: false }
const token = 'synthetic-session'
const records = process.env.EAR_FAKE_STATE === 'records' ? createRecordFixture(user.id) : null
// Hosted CI uses Electron's OS-backed implementation with synthetic credentials.
// On developer machines never prompt for access to the personal login keychain.
if (process.env.GITHUB_ACTIONS !== 'true')
  Object.assign(safeStorage, {
    isEncryptionAvailable: () => true,
    encryptString: (key) => Buffer.from(key).reverse(),
    decryptString: (value) => Buffer.from(value).reverse().toString(),
  })
const alt = 'https://desktop-test.invalid'
const altId = '01941f29-7c00-7a31-8d92-34a6d38c1e71'
let stored
let remote
let bytes
const transferTest = process.env.EAR_FAKE_STATE === 'transfer'
dialog.showSaveDialog = async () => ({
  canceled: false,
  filePath: path.join(app.getPath('userData'), 'verified.m4a'),
})
// Tests must never touch the system trash or any external file.
const choices =
  process.env.EAR_FAKE_STATE === 'library'
    ? [0, 1, 0, 1]
    : process.env.EAR_FAKE_STATE === 'mic'
      ? [0, 1, 1, 1]
      : []
dialog.showMessageBox = async () => ({ response: transferTest ? 1 : (choices.shift() ?? 0) })
shell.trashItem = async (file) => {
  const profile = app.getPath('userData')
  if (!file.startsWith(profile + path.sep)) throw new Error('outside test profile')
  await rename(file, path.join(profile, 'trash-' + path.basename(file)))
}
let rejectFirst = process.env.EAR_FAKE_STATE === 'library'
let maintenance = process.env.EAR_FAKE_STATE === 'maintenance'
dialog.showOpenDialog = async () => ({
  canceled: false,
  filePaths: [path.join(import.meta.dirname, 'ear-synthetic.m4a')],
})
globalThis.fetch = async (url, init) => {
  if (process.env.EAR_FAKE_STATE === 'offline')
    throw new TypeError('offline', { cause: { code: 'ENETUNREACH' } })
  const origin = new URL(url).origin
  if (![TEST_ORIGIN, alt].includes(origin)) throw new Error('Unexpected origin')
  const prefix = origin + '/api/dev0-1'
  if (url === origin + '/info')
    return Response.json({
      mode: 'normal',
      api_versions: ['dev0-1'],
      server_version: 'test',
      instance_id: origin === alt ? altId : TEST_INSTANCE,
    })
  if (url === prefix + '/auth/register' && init.method === 'POST') {
    const fields = JSON.parse(init.body)
    if (
      fields.username !== user.username ||
      fields.display_name !== user.display_name ||
      fields.password !== 'synthetic-only'
    )
      return new Response(null, { status: 422 })
    return Response.json(user, { status: 201 })
  }
  if (url === prefix + '/auth/login') {
    const credentials = JSON.parse(init.body)
    if (credentials.username !== user.username || credentials.password !== 'synthetic-only')
      return Response.json(
        { status: 401, type: 'https://example.com/problems/invalid-credentials' },
        { status: 401, headers: { 'content-type': 'application/problem+json' } },
      )
    return Response.json({ user, access_token: token, expires_at: '2099-01-01T00:00:00.000000Z' })
  }
  if (init.headers.get('authorization') !== `Bearer ${token}`)
    return new Response(null, { status: 401 })
  if (url === prefix + '/users/me') {
    if (maintenance) {
      maintenance = false
      return new Response(null, { status: 503 })
    }
    if (process.env.EAR_FAKE_STATE === 'revoked')
      return Response.json(
        { status: 401, type: 'https://example.com/problems/unauthorized' },
        { status: 401, headers: { 'content-type': 'application/problem+json' } },
      )
    return Response.json(user)
  }
  if (url === prefix + '/auth/logout') return new Response(null, { status: 204 })
  if (records) return records(new URL(url), init.method, init.signal)
  if (transferTest && init.method === 'GET' && stored && url.startsWith(prefix + '/records?')) {
    const params = new URL(url).searchParams
    if (params.get('raw_data_id') !== stored.id || params.has('start') || params.has('end'))
      throw new Error('Expected uploaded source only')
    return Response.json({ items: [], next_cursor: null })
  }
  if (url.startsWith(prefix + '/raw-data?'))
    return Response.json({ items: remote ? [remote] : [], next_cursor: null })
  if (remote && url === `${prefix}/raw-data/${remote.id}`) return Response.json(remote)
  if (remote && url === `${prefix}/raw-data/${remote.id}/file`) return new Response(bytes)
  if (init.method === 'PUT') {
    if (rejectFirst) {
      rejectFirst = false
      return new Response(null, { status: 503 })
    }
    const meta = JSON.parse(init.body.get('metadata'))
    const file = init.body.get('file')
    const sha256 = createHash('sha256')
      .update(new Uint8Array(await file.arrayBuffer()))
      .digest('hex')
    if (
      url !== `${prefix}/raw-data/${meta.id}` ||
      Object.keys(meta).length !== 14 ||
      sha256 !== meta.sha256 ||
      meta.file_size_bytes !== file.size ||
      (process.env.EAR_FAKE_STATE === 'mic'
        ? meta.source_type !== 'microphone' ||
          meta.media_type !== 'audio/wav' ||
          !file.name.endsWith('.wav')
        : meta.source_type !== 'voice_recorder')
    )
      return new Response(null, { status: 422 })
    if (stored && stored.id !== meta.id) return new Response(null, { status: 409 })
    const status = stored ? 200 : 201
    stored ??= {
      id: meta.id,
      sha256,
      file_size_bytes: file.size,
      uploaded_at: '2026-12-18T00:00:00.000000Z',
    }
    bytes = new Uint8Array(await file.arrayBuffer())
    remote = {
      ...meta,
      started_at: meta.started_at.replace('Z', '000Z'),
      ended_at: meta.ended_at.replace('Z', '000Z'),
      user_id: user.id,
      uploaded_at: stored.uploaded_at,
    }
    return Response.json(stored, { status })
  }
  throw new Error('Unexpected test request')
}
await import('../../dist/shell/main/index.js')
