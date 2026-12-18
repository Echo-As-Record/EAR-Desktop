// Electron test entry only: replace the network before loading the real main process.
import { dialog } from 'electron'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { TEST_INSTANCE, TEST_ORIGIN } from '../../dist/contracts/desktop.js'
const { Response } = globalThis
const user = { id: 1, username: 'test_user', display_name: 'Test', is_admin: false }
const token = 'synthetic-session'
let stored
dialog.showOpenDialog = async () => ({
  canceled: false,
  filePaths: [path.join(import.meta.dirname, 'ear-synthetic.m4a')],
})
globalThis.fetch = async (url, init) => {
  const prefix = TEST_ORIGIN + '/api/dev0-1'
  if (url === TEST_ORIGIN + '/info')
    return Response.json({
      mode: 'normal',
      api_versions: ['dev0-1'],
      server_version: 'test',
      instance_id: TEST_INSTANCE,
    })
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
  if (url === prefix + '/users/me') return Response.json(user)
  if (url === prefix + '/auth/logout') return new Response(null, { status: 204 })
  if (init.method === 'PUT') {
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
      meta.source_type !== 'voice_recorder'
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
    return Response.json(stored, { status })
  }
  throw new Error('Unexpected test request')
}
await import('../../dist/shell/main/index.js')
