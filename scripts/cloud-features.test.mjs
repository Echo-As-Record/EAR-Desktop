import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { EarSession } from '../dist/main/ear-api.js'
import {
  formatElapsedSeconds,
  isPendingWork,
  summarizeOriginalProgress,
  workStateLabel,
} from '../dist/shared/cloud-progress.js'

const origin = 'https://example.invalid'
const token = 'x'.repeat(43)
const sample = { id: randomUUID(), source: 'desktop:sample', kind: 'recording_audio', version: 1,
  media_type: 'audio/mp4', captured_at: '2026-01-03T01:02:03Z', ended_at: null, size: 3, state: 'dispatched' }
const base = '/v1/materials/' + sample.id
async function session(handler, role = 'user') {
  const api = new EarSession(origin, (url, options) => {
    assert.equal(url.origin, origin)
    assert.equal(options.headers.Authorization, 'Bearer ' + token)
    assert.equal(options.redirect, 'manual')
    if (options.method !== 'GET') assert.equal(options.headers.Origin, origin)
    if (url.pathname === '/v1/me') return Response.json({ subject: 'example', role })
    return handler(url, options)
  })
  assert.ok((await api.connect(token, 'account')).ok)
  return api
}

test('material paging preserves filters and independently reads split processing and record cursors', async () => {
  const filter = { kind: sample.kind, source: sample.source, since: sample.captured_at, until: '' }
  const task = { state: 'succeeded', attempts: 1, error: null }
  const api = await session(url => {
    const q = url.searchParams
    if (url.pathname === '/v1/materials') {
      for (const [key, value] of Object.entries(filter)) assert.equal(q.get(key), value || null)
      if (q.get('before') === sample.id) return Response.json({ items: [], next_before: null })
      return Response.json({ items: [...Array.from({ length: 24 }, () => ({ ...sample, id: randomUUID() })), sample], next_before: sample.id })
    }
    if (url.pathname === base + '/processing') return Response.json({ id: sample.id, state: sample.state,
      job: { ...task, id: randomUUID(), processors: [{ ...task, phase: 'speech' }, { ...task, phase: 'ambient', state: 'blocked' }] } })
    assert.equal(url.pathname, base + '/records')
    const part = q.get('part')
    assert.equal(q.get('cursor'), part === 'ambient' ? 'ambient+1' : null)
    return Response.json({ [part]: { items: [{ id: randomUUID(), text: 'Synthetic line', label: 'Synthetic sound',
      start: sample.captured_at, end: sample.captured_at }], next_cursor: null } })
  })
  const page = (await api.originals(filter, null)).value
  assert.equal(page.next, sample.id)
  assert.equal((await api.originals(filter, page.next)).value.next, null)
  assert.equal((await api.progress(sample.id)).value.job.processors[1].state, 'blocked')
  assert.equal((await api.lines(sample.id, 'transcript', null)).value.items[0].text, 'Synthetic line')
  assert.equal((await api.lines(sample.id, 'ambient', 'ambient+1')).value.items[0].text, 'Synthetic sound')
  assert.equal((await api.original('../me')).error, 'invalid_response')
})

test('audio and export reject truncated data, preserve existing files and require confirmation to delete', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-material-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'sample.m4a')
  let body = 'xy', deletes = 0
  const api = await session((url, options) => {
    if (url.pathname === base + '/content') return new Response(body, { headers: { 'Content-Length': '3' } })
    assert.equal(url.pathname, base)
    if (options.method === 'DELETE') return new Response(null, { status: ++deletes === 1 ? 409 : 204 })
    return Response.json(sample)
  })
  assert.equal((await api.audio(sample.id)).error, 'invalid_response')
  assert.equal((await api.exportOriginal(sample.id, async () => file)).ok, false)
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  body = 'abc'
  assert.equal(new TextDecoder().decode((await api.audio(sample.id)).value), body)
  assert.ok((await api.exportOriginal(sample.id, async () => file)).value)
  body = 'xyz'
  assert.equal((await api.exportOriginal(sample.id, async () => file)).ok, false)
  assert.equal(await readFile(file, 'utf8'), 'abc')
  assert.equal((await api.deleteOriginal(sample.id, async () => false)).value, false)
  assert.equal(deletes, 0)
  assert.equal((await api.deleteOriginal(sample.id, async () => true)).error, 'conflict')
  assert.ok((await api.deleteOriginal(sample.id, async () => true)).value)
  assert.equal(deletes, 2)
})

test('module policy checks scope, ownership, revision, parameter ranges and role', async () => {
  let puts = 0
  const api = await session((url, options) => {
    const id = url.pathname.split('/').at(-1)
    const row = { id, category: 'application', name: 'Example', description: '', revision: 1, enabled: true,
      ready: true, readiness: 'view_available', effective_enabled: true, has_fields: true,
      ...(id === 'activity' ? { switch_owner: 'activity_notes' } : {}) }
    if (id === 'module-controls') return Response.json({ scope: 'account', modules: [{ ...row, id: 'sample' }] })
    const detail = { ...row, scope: 'account', effective_revision: null, apply_status: 'provided_on_claim', restart_required: false,
      fields: { count: { type: 'integer', default: 2, label: 'Count', description: '', apply: 'live', min: 1, max: 4 } }, values: { count: 2 } }
    if (options.method === 'GET') return Response.json(detail)
    assert.equal(options.method, 'PUT')
    const body = JSON.parse(options.body)
    assert.deepEqual(body, ++puts === 1 ? { enabled: false, expected_revision: 1 }
      : { enabled: true, expected_revision: 1, values: { count: 3 } })
    return Response.json({ ...detail, revision: 2, enabled: body.enabled, values: body.values ?? detail.values })
  })
  assert.equal((await api.controls('account')).value.length, 1)
  assert.equal((await api.controls('global')).error, 'forbidden')
  const save = (id, enabled, revision = 1, values) => api.saveControl('account', id, { enabled, revision, values })
  assert.equal((await save('sample', false, 3)).error, 'conflict')
  assert.equal((await save('activity', false)).error, 'invalid_input')
  assert.equal((await save('sample', true, 1, { count: 5 })).error, 'invalid_input')
  assert.equal(puts, 0)
  assert.equal((await save('sample', false)).value.enabled, false)
  assert.equal((await save('sample', true, 1, { count: 3 })).value.values.count, 3)
  assert.equal(puts, 2)
  const admin = await session(url => {
    assert.equal(url.pathname, '/v1/settings/system/module-controls')
    return Response.json({ scope: 'global', modules: [] })
  }, 'admin')
  assert.ok((await admin.controls('global')).ok)
  const wrong = await session(() => Response.json({ scope: 'global', modules: [] }))
  assert.equal((await wrong.controls('account')).error, 'invalid_response')
})

test('rejects partial continuation pages, wrong filters, exclusive end and repeated records', async () => {
  const filter = { source: sample.source, kind: sample.kind, since: '', until: '' }
  let page = { items: [sample], next_before: sample.id }
  const api = await session(() => Response.json(page))
  const invalid = async (change = {}, before = null) =>
    assert.equal((await api.originals({ ...filter, ...change }, before)).error, 'invalid_response')
  await invalid()
  page.next_before = null
  await invalid({ source: 'phone:other' })
  await invalid({ kind: 'recording_context' })
  await invalid({ until: sample.captured_at })
  await invalid({}, sample.id)
  const line = { id: randomUUID(), text: 'fixture', start: sample.captured_at, end: sample.captured_at }
  page = { transcript: { items: [line, line], next_cursor: null } }
  assert.equal((await api.lines(sample.id, 'transcript', null)).error, 'invalid_response')
})

test('global parameter writes check the definition, apply mode and version before saving', async () => {
  const field = { type: 'string', label: 'Mode', description: '', apply: 'restart', default: 'first', choices: ['first', 'second'] }
  const detail = { id: 'sample', scope: 'global', category: 'application', name: 'Fixture', description: '',
    revision: 4, enabled: true, ready: null, readiness: null, effective_enabled: null, has_fields: true,
    fields: { mode: field }, values: { mode: 'first' }, apply_status: 'bound_module_read',
    restart_required: true, effective_revision: null }
  let writes = 0
  const admin = await session((url, options) => {
    assert.equal(url.pathname, '/v1/settings/system/module-controls/sample')
    if (options.method === 'GET') return Response.json(detail)
    writes++
    assert.deepEqual(JSON.parse(options.body), { expected_revision: 4, enabled: true, values: { mode: 'second' } })
    return Response.json({ ...detail, revision: 5, values: { mode: 'second' } })
  }, 'admin')
  const save = () => admin.saveControl('global', 'sample', { enabled: true, revision: 4, values: { mode: 'second' } })
  detail.restart_required = false
  assert.equal((await save()).error, 'invalid_response')
  detail.restart_required = true
  field.default = 'missing'
  assert.equal((await save()).error, 'invalid_response')
  field.default = 'first'
  assert.equal(writes, 0)
  assert.equal((await save()).value.revision, 5)
  assert.equal(writes, 1)
})

test('summarizeOriginalProgress tracks stage weights, tones, active polling and archive-only items', () => {
  const handoff = summarizeOriginalProgress({ state: 'accepted', job: null })
  assert.equal(handoff.visible, true)
  assert.equal(handoff.active, true)
  assert.equal(handoff.shouldPoll, true)
  assert.equal(handoff.tone, 'active')
  assert.equal(handoff.percent, 12)
  assert.equal(handoff.headline, '等待交接至预处理队列')
  assert.equal(handoff.stages.length, 0)

  const archived = summarizeOriginalProgress({ state: 'dispatched', job: null })
  assert.equal(archived.visible, false)
  assert.equal(archived.active, false)
  assert.equal(archived.shouldPoll, false)
  assert.match(archived.headline, /仅作为原件归档/)

  const haltedAnchor = summarizeOriginalProgress({
    state: 'dispatched',
    job: {
      id: randomUUID(),
      state: 'failed',
      attempts: 1,
      error: 'anchor failed',
      processors: [
        { phase: 'speech', state: 'queued', attempts: 0, error: null },
        { phase: 'ambient', state: 'queued', attempts: 0, error: null },
      ],
    },
  })
  assert.equal(haltedAnchor.active, false)
  assert.equal(haltedAnchor.shouldPoll, false)
  assert.equal(haltedAnchor.tone, 'error')
  assert.equal(haltedAnchor.percent, 0)
  assert.equal(haltedAnchor.headline, '处理未全部完成（存在失败阶段）')
  assert.equal(haltedAnchor.stages[1].tone, 'idle')
  assert.equal(haltedAnchor.stages[1].pending, false)

  const siblingRunningWithFailure = summarizeOriginalProgress({
    state: 'dispatched',
    job: {
      id: randomUUID(),
      state: 'succeeded',
      attempts: 1,
      error: null,
      processors: [
        { phase: 'speech', state: 'failed', attempts: 1, error: 'asr error' },
        { phase: 'ambient', state: 'processing', attempts: 1, error: null },
      ],
    },
  })
  assert.equal(siblingRunningWithFailure.active, true)
  assert.equal(siblingRunningWithFailure.shouldPoll, true)
  assert.equal(siblingRunningWithFailure.tone, 'error')
  assert.equal(siblingRunningWithFailure.headline, '正在处理：环境音（部分阶段失败）')

  const acceptedWithCompletedJob = summarizeOriginalProgress({
    state: 'accepted',
    job: {
      id: randomUUID(),
      state: 'succeeded',
      attempts: 1,
      error: null,
      processors: [],
    },
  })
  assert.equal(acceptedWithCompletedJob.active, false)
  assert.equal(acceptedWithCompletedJob.shouldPoll, true)
  assert.equal(acceptedWithCompletedJob.percent, 100)

  const running = summarizeOriginalProgress({
    state: 'dispatched',
    job: {
      id: randomUUID(),
      state: 'succeeded',
      attempts: 1,
      error: null,
      processors: [
        { phase: 'speech', state: 'processing', attempts: 1, error: null },
        { phase: 'ambient', state: 'queued', attempts: 0, error: null },
      ],
    },
  })
  assert.equal(running.visible, true)
  assert.equal(running.active, true)
  assert.equal(running.tone, 'active')
  assert.equal(running.completed, 1)
  assert.equal(running.total, 3)
  assert.equal(running.percent, 53)
  assert.equal(running.headline, '正在处理：语音转写')
  assert.deepEqual(running.stages.map(stage => [stage.label, stage.stateLabel, stage.tone]), [
    ['录音引用', '已完成', 'success'],
    ['语音转写', '处理中', 'active'],
    ['环境音', '排队中', 'idle'],
  ])

  const allQueued = summarizeOriginalProgress({
    state: 'dispatched',
    job: {
      id: randomUUID(),
      state: 'queued',
      attempts: 0,
      error: null,
      processors: [{ phase: 'speech', state: 'queued', attempts: 0, error: null }],
    },
  })
  assert.equal(allQueued.active, true)
  assert.equal(allQueued.percent, 8)
  assert.equal(allQueued.stages[0].tone, 'active')
  assert.equal(allQueued.stages[1].tone, 'idle')

  const partialFailure = summarizeOriginalProgress({
    state: 'dispatched',
    job: {
      id: randomUUID(),
      state: 'succeeded',
      attempts: 1,
      error: null,
      processors: [
        { phase: 'speech', state: 'succeeded', attempts: 1, error: null },
        { phase: 'ambient', state: 'failed', attempts: 2, error: 'ambient crash' },
      ],
    },
  })
  assert.equal(partialFailure.active, false)
  assert.equal(partialFailure.tone, 'error')
  assert.equal(partialFailure.completed, 2)
  assert.equal(partialFailure.percent, 67)
  assert.equal(partialFailure.stages[2].error, 'ambient crash')

  const done = summarizeOriginalProgress({
    state: 'dispatched',
    job: {
      id: randomUUID(),
      state: 'succeeded',
      attempts: 1,
      error: null,
      processors: [
        { phase: 'speech', state: 'succeeded', attempts: 1, error: null },
        { phase: 'ambient', state: 'succeeded', attempts: 1, error: null },
      ],
    },
  })
  assert.equal(done.active, false)
  assert.equal(done.tone, 'success')
  assert.equal(done.percent, 100)
  assert.equal(done.headline, '全部处理已完成')

  assert.equal(workStateLabel('committing'), '正在保存')
  assert.equal(workStateLabel('unexpected'), '未知状态')
  assert.equal(isPendingWork({ state: 'committing' }), true)
  assert.equal(isPendingWork({ state: 'blocked' }), false)
  assert.equal(formatElapsedSeconds(0), '0:00')
  assert.equal(formatElapsedSeconds(65.9), '1:05')
  assert.equal(formatElapsedSeconds(3661), '1:01:01')
})

test('extractDayActivity submits day intervals under wide scope, preserves request_id on retry, and falls back for legacy servers', async () => {
  const fid1 = '0199f0a0-0009-7aaa-9bbb-000000000011'
  const fid2 = '0199f0a0-0009-7aaa-9bbb-000000000022'
  const runId = '0199f0a0-0009-7aaa-9bbb-000000000033'
  const day1 = { start: '2026-10-23T00:00:00Z', end: '2026-10-24T00:00:00Z' }
  const day2 = { start: '2026-10-24T00:00:00Z', end: '2026-10-25T00:00:00Z' }
  const fields = {
    allow_model_calls: { type: 'boolean', label: 'Allow', description: '', apply: 'live', default: false },
    window_start: { type: 'string', label: 'Start', description: '', apply: 'live', default: '1970-01-01T00:00:00Z' },
    window_end: { type: 'string', label: 'End', description: '', apply: 'live', default: '2099-12-31T23:59:59Z' },
  }
  let legacyServer = false
  let failNextSubmit = true
  let revision = 2
  let values = { allow_model_calls: false, window_start: '1970-01-01T00:00:00Z', window_end: '2099-12-31T23:59:59Z' }
  const puts = []
  const submits = []

  const makeDetail = () => {
    const wide = values.window_end === '2099-12-31T23:59:59Z'
    const projectTask = values.allow_model_calls && (!legacyServer || !wide)
    return {
      id: 'activity',
      scope: 'account',
      category: 'extraction',
      name: '活动提取',
      description: '',
      revision,
      enabled: true,
      ready: true,
      readiness: 'module_ready',
      effective_enabled: true,
      switch_owner: 'activity_notes',
      has_fields: true,
      fields,
      values,
      apply_status: 'bound_module_read',
      restart_required: false,
      effective_revision: null,
      ...(projectTask ? { manual_task: { kind: 'extract', global_revision: 1, interval: { start: values.window_start, end: values.window_end } } } : {}),
    }
  }

  const user = await session((url, options) => {
    if (url.pathname === '/v1/settings/module-controls/activity') {
      if (options.method === 'GET') return Response.json(makeDetail())
      const body = JSON.parse(options.body)
      puts.push(body)
      revision++
      values = body.values
      return Response.json(makeDetail())
    }
    if (url.pathname === '/v1/settings/module-controls/activity/actions/submit') {
      const body = JSON.parse(options.body)
      submits.push(body)
      if (failNextSubmit) {
        failNextSubmit = false
        return new Response('unavailable', { status: 503 })
      }
      const fid = body.interval.start === day1.start ? fid1 : fid2
      return Response.json({ status: 'accepted', business_status: 'pending', integration: 'existing_command', feedback_id: fid, root_feedback_id: fid }, { status: 202 })
    }
    if (url.pathname === `/v1/feedback/${fid1}/status`) {
      return Response.json({ feedback_id: fid1, integration: 'existing_command', completion_source: 'extraction_run', run_id: runId, status: 'succeeded' })
    }
    assert.fail('unexpected path ' + url.pathname)
  })

  // First attempt enables wide standing scope, encounters transient 503, and keeps requestId.
  const first = await user.extractDayActivity(day1)
  assert.deepEqual(first, { ok: true, value: { status: 'submission_unknown', feedbackId: null, interval: day1 } })
  assert.equal(puts.length, 1)
  assert.equal(puts[0].values.window_end, '2099-12-31T23:59:59Z')
  assert.equal(submits.length, 1)

  // Retry reuses the exact same UUIDv7 request_id and no longer sends a second PUT.
  const recovered = await user.extractDayActivity(day1)
  assert.deepEqual(recovered, { ok: true, value: { status: 'pending', feedbackId: fid1, interval: day1 } })
  assert.equal(puts.length, 1)
  assert.equal(submits.length, 2)
  assert.equal(submits[1].request_id, submits[0].request_id)

  const done = await user.activityExtractionStatus(fid1, day1)
  assert.deepEqual(done, { ok: true, value: { status: 'succeeded', feedbackId: fid1, interval: day1 } })

  // Against a legacy exact-window server, Day 2 falls back cleanly to exact 24h day authorization.
  legacyServer = true
  values = { allow_model_calls: false, window_start: '', window_end: '' }
  const legacyRun = await user.extractDayActivity(day2)
  assert.deepEqual(legacyRun, { ok: true, value: { status: 'pending', feedbackId: fid2, interval: day2 } })
  assert.deepEqual(values, { allow_model_calls: true, window_start: day2.start, window_end: day2.end })
})
