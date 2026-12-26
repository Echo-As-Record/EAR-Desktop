// Electron test entry only: replace the network before loading the real main process.
import { app, dialog, safeStorage, shell } from 'electron'
import { rename } from 'node:fs/promises'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { URL } from 'node:url'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { TEST_INSTANCE, TEST_ORIGIN } from '../../dist/contracts/desktop.js'
import { createAppsFixture } from './apps.mjs'
const { Response } = globalThis
const user = { id: 1, username: 'test_user', display_name: 'Test', is_admin: false }
const token = 'synthetic-session'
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
const legacyAlt = process.env.EAR_FAKE_STATE === 'legacy-alt'
const apps = process.env.EAR_FAKE_STATE === 'apps' ? createAppsFixture() : null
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
dialog.showMessageBox = async (...args) => ({
  response: apps ? apps.confirm(args.at(-1)) : transferTest ? 1 : (choices.shift() ?? 0),
})
shell.trashItem = async (file) => {
  const profile = app.getPath('userData')
  if (!file.startsWith(profile + path.sep)) throw new Error('outside test profile')
  await rename(file, path.join(profile, 'trash-' + path.basename(file)))
}
let rejectFirst = process.env.EAR_FAKE_STATE === 'library'
let maintenance = process.env.EAR_FAKE_STATE === 'maintenance'
// The first two authorized directory requests can still be rechecking /info
// when the transfer poll reads a fresh snapshot. Reproduce real network timing.
let rechecks = 0
let verified = false
dialog.showOpenDialog = async () => ({
  canceled: false,
  filePaths: [path.join(import.meta.dirname, 'ear-synthetic.m4a')],
})
globalThis.fetch = async (url, init) => {
  if (process.env.EAR_FAKE_STATE === 'offline')
    throw new TypeError('offline', { cause: { code: 'ENETUNREACH' } })
  const origin = new URL(url).origin
  if (![TEST_ORIGIN, alt].includes(origin)) throw new Error('Unexpected origin')
  const legacy = legacyAlt && origin === alt
  const versions = legacy ? ['dev0-1'] : apps || transferTest ? ['dev0-2', 'dev0-1'] : ['dev0-2']
  const prefix = origin + '/api/' + versions[0]
  if (apps && verified && url === origin + '/info' && rechecks++ < 2)
    await new Promise((resolve) => globalThis.setTimeout(resolve, 180))
  if (url === origin + '/info')
    return Response.json({
      mode: 'normal',
      api_versions: versions,
      server_version: 'test',
      instance_id: origin === alt ? altId : TEST_INSTANCE,
    })
  if (!url.startsWith(prefix + '/')) throw new Error('Unexpected protocol')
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
    verified = true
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
  if (legacy && !url.startsWith(prefix + '/raw-data'))
    throw new Error('Legacy target only supports basic resources')
  if (apps) return apps.respond(url.slice(prefix.length), init)
  if (url === prefix + '/modules' && init.method === 'GET') return Response.json({ modules: [] })
  if (url === prefix + '/users/me/module-grants' && init.method === 'GET')
    return Response.json({ grants: [] })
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
