import assert from 'node:assert/strict'
import test from 'node:test'
import { EarSession } from '../dist/main/ear-api.js'
import { syntheticAdminToken, syntheticUserToken } from './synthetic-api.mjs'

function range(offset) {
  const now = new Date()
  const localMidnight = day => new Date(now.getFullYear(), now.getMonth(), now.getDate() + day).toISOString().replace('.000Z', 'Z')
  return { start: localMidnight(offset), end: localMidnight(offset + 1) }
}

function value(result) {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.value
}

test('Windows EAR session reads HTTPS coverage, notes and paginated evidence', async () => {
  const session = new EarSession(process.env.EAR_DESKTOP_API_URL)
  assert.equal((await session.connect('x'.repeat(43))).error, 'unauthorized')
  assert.equal((await session.connect('f'.repeat(43))).error, 'forbidden')
  assert.equal((await session.connect('r'.repeat(43))).error, 'redirect')
  assert.equal(value(await session.connect('s'.repeat(43))).subject, 'desktop-fixture')
  const first = value(await session.records('transcript_segment', null, range(0)))
  assert.equal(first.items.length, 1)
  assert.ok(first.nextCursor)
  const second = value(await session.records('transcript_segment', first.nextCursor, range(0)))
  assert.equal(second.items.length, 1)
  assert.notEqual(first.items[0].id, second.items[0].id)
  assert.equal(second.nextCursor, null)
  const notes = value(await session.records('artifact', null, range(0)))
  assert.equal(notes.items.length, 2)
  assert.match(notes.items[0].text, /^# /m)
  assert.equal(value(await session.transcript(notes.items[0].evidenceIds[0])).id, first.items[0].id)
  const week = value(await session.weekCoverage(Array.from({ length: 7 }, (_, i) => range(i - 6))))
  assert.equal(week.timeline.state, 'ready')
  assert.ok(week.timeline.days[6].includes('1'))
  session.disconnect()
  assert.equal((await session.records('artifact', null, range(0))).error, 'disconnected')
  assert.equal(value(await session.connect('t'.repeat(43))).subject, 'desktop-fixture-2')
  assert.ok(value(await session.views()).length)
  assert.equal(session.account, 'desktop-fixture-2')
  assert.deepEqual(value(await session.records('artifact', null, range(0))).items, [])
})

test('Administrator stays connected when personal data access is denied', async () => {
  const session = new EarSession(process.env.EAR_DESKTOP_API_URL)
  assert.equal(value(await session.connect(syntheticAdminToken, 'account')).role, 'admin')
  assert.ok(value(await session.views()).length)
  assert.equal((await session.records('artifact', null, range(0))).error, 'forbidden')
  assert.ok(session.isAdmin)
})

test('Desktop discovers hosted modules and saves settings in a separate admin session', async () => {
  const origin = process.env.EAR_DESKTOP_API_URL
  const business = new EarSession(origin)
  const admin = new EarSession(origin)
  assert.equal((await business.connect(syntheticAdminToken)).error, 'forbidden')
  assert.equal(value(await business.connect(syntheticUserToken)).role, 'user')
  assert.deepEqual(value(await business.views()).map(item => item.id), [
    'activity_notes', 'sequential_records', 'person_memory', 'weekly_report', 'todo',
  ])
  assert.equal(business.moduleView('activity_notes'), '/results/?view=module&item=activity-notes')
  assert.equal(business.moduleView('sequential_records'), '/results/?view=module&item=sequential-records')
  assert.equal(business.moduleView('person_memory'), '/results/?view=module&item=person-memory')
  assert.equal(business.moduleView('weekly_report'), '/results/?view=module&item=weekly-report')
  assert.equal(business.moduleView('todo'), '/results/?view=module&item=todo')
  assert.equal((await business.settings()).error, 'forbidden')
  assert.equal((await admin.connect(syntheticUserToken, 'admin')).error, 'forbidden')
  assert.equal(value(await admin.connect(syntheticAdminToken, 'admin')).role, 'admin')
  const [entry] = value(await admin.settings())
  const detail = value(await admin.moduleSetting(entry.module_id))
  assert.equal(detail.fields.batch_size.max, 20)
  const changed = value(await admin.saveSetting(entry.module_id, detail.revision, { batch_size: 8 }))
  assert.equal(changed.revision, detail.revision + 1)
  assert.deepEqual(changed.stored, { batch_size: 8 })
  assert.deepEqual(changed.effective, { batch_size: 4 })
  assert.equal(changed.restart_required, true)
  assert.equal((await admin.saveSetting(entry.module_id, detail.revision, detail.stored)).error, 'conflict')
  assert.equal((await admin.saveSetting(entry.module_id, changed.revision, { batch_size: 100 })).error, 'invalid_input')
  assert.equal((await admin.moduleSetting('../invalid')).error, 'invalid_input')
  admin.disconnect()
  assert.equal((await admin.settings()).error, 'disconnected')
  assert.equal(value(await business.records('artifact', null, range(0))).items.length, 2)
})

test('Desktop only discovers the full module center in explicitly enabled loopback mode', async () => {
  const requested = []
  const request = async (url, init) => {
    assert.equal(init.headers.Authorization, undefined)
    requested.push(url.pathname)
    if (url.pathname === '/v1/web-views') return Response.json({ modules: [{
      id: 'notes', category: 'application', frontend: { label: 'Notes', path: '/notes/' },
    }] })
    if (url.pathname === '/v1/session') return Response.json({ module_center: true, test_no_auth: true })
    return Response.json({ modules: [
      { id: 'notes', name: 'Notes', description: 'Example', category: 'application', frontend: null, enabled: false },
      { id: 'processor', name: 'Processor', description: 'Example', category: 'preprocessing', frontend: null },
    ] })
  }
  const remote = new EarSession('https://ear.example.test', request)
  assert.equal(value(await remote.views()).length, 1)
  assert.deepEqual(requested, ['/v1/web-views'])
  const local = new EarSession('https://127.0.0.1:8443', request)
  const directory = value(await local.views())
  assert.ok(requested.includes('/v1/module-center'))
  assert.equal(directory.find(module => module.id === 'processor').frontend, null)
  assert.equal(directory.find(module => module.id === 'notes').enabled, false)
  assert.equal(local.moduleView('notes'), undefined)
})

test('Desktop rejects unsafe module view paths and can still connect to a server without a view directory', async () => {
  const session = new EarSession('https://ear.example.test', async url => {
    if (url.pathname === '/v1/me') return Response.json({ role: 'user', subject: 'fixture' })
    return Response.json({ modules: [{
      id: 'unsafe', category: 'application', frontend: { label: 'Unsafe', path: '//other.example/' },
    }] })
  })
  assert.equal((await session.views()).error, 'invalid_response')
  assert.equal(session.moduleView('unsafe'), undefined)
  const older = new EarSession('https://ear.example.test', async url => url.pathname === '/v1/me'
    ? Response.json({ role: 'user', subject: 'older-fixture' })
    : new Response(null, { status: 404 }))
  assert.equal((await older.views()).error, 'not_found')
  assert.equal(value(await older.connect(syntheticUserToken)).subject, 'older-fixture')
})
