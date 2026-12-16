// Build first; set EAR_NOTE_TEST_DIST to test a staged build. EAR_NOTE_TEST_GUI=1 enables Electron.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { assertHiddenWindow, launchHiddenApp, stageHiddenApp } from './hidden-electron-fixture.mjs'
import { createSyntheticApi } from './synthetic-api.mjs'
const syntheticUserToken = 's'.repeat(43)
const syntheticAdminToken = 'a'.repeat(43)

function openMicrophone(page) {
  return page.locator('#capture-sources').getByRole('button', { name: /^桌面麦克风/ }).click()
}

const dist = process.env.EAR_NOTE_TEST_DIST || fileURLToPath(new URL('../dist', import.meta.url))
const moduleUrl = pathToFileURL(resolve(dist, 'main/ear-api.js')).href
const { EarSession } = await import(moduleUrl)
const [receipt, request, target, rule, feedback, artifact] = Array.from({ length: 6 }, (_, i) =>
  '01950000-0000-7000-8000-00000000000' + (i + 1))
const interval = { start: '2026-01-01T12:00:00.123456Z', end: '2026-01-01T12:05:00.654321Z' }
const ready = { status: 'ready', artifact_id: null, request_id: request, target_id: target, rule_id: rule, expected_version: 2, interval }
const expected = { request_id: request, module: 'extraction',
  command: { kind: 'recording_note', target_id: target, rule_id: rule, expected_version: 2, interval } }
const automatic = { status: 'succeeded', artifact_id: artifact }
const [citationA, citationB] = Array.from({ length: 2 }, (_, i) => '01950000-0000-7000-8000-00000000001' + i)
const local = '01950000-0000-4000-8000-000000000007'
const audioPath = '/v1/records/audio_ref/' + target
const citationPath = id => '/v1/records/transcript_segment/' + id
const audioRow = { id: target, version: 1, data_type: 'audio_ref', event_start: interval.start, event_end: interval.end,
  payload: { upstream: { record_id: receipt } } }
const cited = (id, text) => ({ id, version: 1, data_type: 'transcript_segment', event_start: interval.start,
  event_end: interval.end, payload: { audio_ref_id: target, text } })
const automaticRow = {
  id: artifact, data_type: 'artifact', status: 'active', writer: 'extraction', version: 2,
  event_start: interval.start, event_end: interval.end,
  root_feedback_id: feedback, depth: 0, request_event_id: null,
  payload: {
    source: 'automatic_upload_recording_note', manual: false, evidence_ids: [citationA, citationB],
    provenance: { scope: 'recording', upload_id: receipt, recording: { data_type: 'audio_ref', id: target, version: 1 } },
    body_md: "# 合成录音笔记\n\n[禁止跳转](https://example.invalid) ![禁止加载](https://example.invalid/a.png)\n\n<iframe src=\"https://example.invalid\"></iframe>",
  },
}
const artifactPath = '/v1/records/artifact/' + artifact
const progressPath = '/v1/dev/recording-progress/' + receipt
const progress = manual_note => ({ record_id: receipt, stage: 'transcripts_available', transcripts: 5, notes: null, manual_note })
const accepted = { status: 'accepted', feedback_id: feedback, business_status: 'pending' }
const launchNode = promisify(execFile)
const failure = error => ({ ok: false, error })

test('optional endpoint refuses redirects, receipt mismatch and oversized responses; accepts verified automatic note', async () => {
  let reply = () => Response.json({}, { status: 404 })
  const session = new EarSession('https://127.0.0.1', async (url, options) => {
    assert.equal(url.origin, 'https://127.0.0.1')
    assert.equal(options.redirect, 'manual')
    if (url.pathname === '/v1/me') return Response.json({ subject: 'fixture', role: 'user' })
    assert.equal(url.pathname, progressPath)
    assert.equal(options.method, 'GET')
    return reply()
  })
  await session.connect(syntheticUserToken)
  assert.deepEqual(await session.uploadProgress(receipt), failure('not_found'))
  assert.deepEqual(await session.requestRecordingNote(receipt), failure('not_found'))
  reply = () => Response.redirect('https://redirect.example.test')
  assert.deepEqual(await session.uploadProgress(receipt), failure('redirect'))
  reply = () => Response.json({ ...progress(null), record_id: target })
  assert.deepEqual(await session.uploadProgress(receipt), failure('invalid_response'))
  reply = () => Response.json({ ...progress(null), padding: 'x'.repeat(65536) })
  assert.deepEqual(await session.uploadProgress(receipt), failure('invalid_response'))
  reply = () => Response.json({ ...progress(ready), automatic_note: { status: 'succeeded', artifact_id: artifact } })
  assert.deepEqual(await session.requestRecordingNote(receipt), failure('invalid_response'))
  reply = () => Response.json({ ...progress(null), stage: 'succeeded', notes: 2 })
  assert.deepEqual(await session.uploadProgress(receipt), { ok: true, value: {
    stage: 'succeeded', transcripts: 5, analysisNotes: 2, automaticNote: null, manualNote: null,
  } })
  reply = () => Response.json({ ...progress(null), stage: 'blocked', notes: 1, automatic_note: automatic })
  assert.deepEqual(await session.uploadProgress(receipt), { ok: true, value: {
    stage: 'blocked', transcripts: 5, analysisNotes: 0, automaticNote: { artifactId: artifact }, manualNote: null,
  } })
})

test('only transient progress HTTP errors are marked for retry; 401 expires the session', async () => {
  let status = 503, expired = 0
  const session = new EarSession('https://127.0.0.1', async (url, options) => {
    if (url.pathname === '/v1/me') return Response.json({ subject: 'fixture', role: 'user' })
    assert.equal(url.pathname, progressPath)
    assert.equal(options.method, 'GET')
    if (status === 0) throw new TypeError('fixture transport failure')
    return Response.json({}, { status })
  }, () => { expired++ })
  assert.equal((await session.connect(syntheticUserToken)).ok, true)
  for (const [code, error] of [[503, 'progress_unavailable'], [502, 'progress_unavailable'],
    [504, 'progress_unavailable'], [500, 'progress_unavailable'], [408, 'progress_unavailable'],
    [0, 'connection'], [400, 'server'], [403, 'forbidden'], [404, 'not_found'],
    [200, 'invalid_response'], [422, 'invalid_input'], [401, 'unauthorized']]) {
    status = code
    assert.deepEqual(await session.uploadProgress(receipt), failure(error), String(code))
  }
  assert.equal(expired, 1)
  assert.deepEqual(await session.uploadProgress(receipt), failure('disconnected'))
})

test('processing only exposes known analyzing substages to the renderer', async () => {
  let processing
  const session = new EarSession('https://127.0.0.1', async url => url.pathname === '/v1/me'
    ? Response.json({ subject: 'fixture', role: 'user' })
    : Response.json({ ...progress(null), processing }))
  assert.equal((await session.connect(syntheticUserToken)).ok, true)

  for (const [wire, projected] of [
    [undefined, undefined],
    [{ phase: 'analyzing' }, { phase: 'analyzing' }],
    [{ phase: 'analyzing', substage: 'attribution', done: 7, total: 11, detail: 'fixture' },
      { phase: 'analyzing', substage: 'attribution' }],
    [{ phase: 'analyzing', substage: 'asr_complete' }, { phase: 'analyzing', substage: 'asr_complete' }],
    ...['unknown', 'constructor', 'Attribution', '<b>fixture</b>', ['attribution'], true, null].map(substage =>
      [{ phase: 'analyzing', substage }, { phase: 'analyzing' }]),
    ...['queued', 'blocked', 'failed', 'complete'].flatMap(phase => ['asr_complete', 'attribution'].map(substage =>
      [{ phase, substage }, { phase }])),
    [{ phase: 'transcribing', substage: 'asr_complete', done: 7, total: 11 },
      { phase: 'transcribing', done: 7, total: 11 }],
    [{ phase: 'future', substage: 'attribution' }, undefined],
  ]) {
    processing = wire
    const result = await session.uploadProgress(receipt)
    assert.equal(result.ok, true)
    assert.deepEqual(result.value.processing, projected, JSON.stringify(wire))
  }
})

test('a receipt without a recognized phase stays received; only the matching receipt can show transcription', async () => {
  let reply = { record_id: receipt, stage: 'received', transcripts: 0, notes: null }
  const session = new EarSession('https://127.0.0.1', async url => url.pathname === '/v1/me'
    ? Response.json({ subject: 'fixture', role: 'user' }) : Response.json(reply))
  assert.equal((await session.connect(syntheticUserToken)).ok, true)
  for (const processing of [undefined, { phase: 'unknown' }]) {
    reply = { ...reply, processing }
    const result = await session.uploadProgress(receipt)
    assert.equal(result.ok, true)
    assert.equal(result.value.stage, 'received')
    assert.equal(result.value.processing, undefined)
  }
  reply = { ...reply, processing: { phase: 'transcribing', done: 1, total: 4 } }
  assert.deepEqual((await session.uploadProgress(receipt)).value.processing, reply.processing)
  reply = { ...reply, record_id: target }
  assert.deepEqual(await session.uploadProgress(receipt), failure('invalid_response'))
})

test('automatic detail requires fresh receipt binding and active ordinary artifact provenance', async () => {
  let progressReply = { ...progress(null), notes: 1, automatic_note: automatic }
  let detailReply = () => Response.json(automaticRow)
  const calls = []
  const session = new EarSession('https://127.0.0.1', async (url, options) => {
    if (url.pathname === '/v1/me') return Response.json({ subject: 'fixture', role: 'user' })
    assert.equal(options.method, 'GET')
    assert.equal(options.redirect, 'manual')
    assert.equal(options.headers.Authorization, 'Bearer ' + syntheticUserToken)
    calls.push(url.pathname)
    if (url.pathname === progressPath) return Response.json(progressReply)
    if (url.pathname === audioPath) return Response.json(audioRow)
    assert.equal(url.pathname, artifactPath)
    return detailReply()
  })
  await session.connect(syntheticUserToken)
  assert.deepEqual(await session.readAutomaticNote('../bad', artifact), failure('invalid_input'))
  assert.deepEqual(await session.readAutomaticNote(receipt, target), failure('conflict'))
  progressReply.record_id = target
  assert.deepEqual(await session.readAutomaticNote(receipt, artifact), failure('invalid_response'))
  progressReply.record_id = receipt
  progressReply.automatic_note = null
  assert.deepEqual(await session.readAutomaticNote(receipt, artifact), failure('not_found'))
  assert.deepEqual(calls, [progressPath, progressPath, progressPath])

  progressReply.automatic_note = automatic
  assert.deepEqual(await session.readAutomaticNote(receipt, artifact), { ok: true, value: { text: automaticRow.payload.body_md, citationVersion: 2, citationCount: 2 } })
  for (const mutate of [
    row => { row.id = target }, row => { row.data_type = 'activity' }, row => { row.status = 'invalidated' },
    row => { row.payload.provenance.upload_id = target }, row => { row.payload.provenance.scope = 'other' },
    row => { row.payload.provenance.recording = undefined }, row => { row.payload.manual = true },
    row => { row.payload.source = 'analysis' }, row => { row.payload.body_md = ' ' },
  ]) {
    const row = structuredClone(automaticRow)
    mutate(row)
    detailReply = () => Response.json(row)
    assert.deepEqual(await session.readAutomaticNote(receipt, artifact), failure('invalid_response'))
  }
  detailReply = () => Response.json({}, { status: 404 })
  assert.deepEqual(await session.readAutomaticNote(receipt, artifact), failure('not_found'))
  detailReply = () => Response.redirect('https://redirect.example.test')
  assert.deepEqual(await session.readAutomaticNote(receipt, artifact), failure('redirect'))
  detailReply = () => Response.json({ ...automaticRow, padding: 'x'.repeat(65536) })
  assert.deepEqual(await session.readAutomaticNote(receipt, artifact), failure('invalid_response'))
})

test('citation checks current membership, both source bindings, versions, and ordinary ACL', async () => {
  const raw = cited(citationA, '合成原转写 A')
  const calls = []
  const rows = new Map([[artifactPath, automaticRow], [audioPath, audioRow], [citationPath(citationA), raw],
    [progressPath, { ...progress(null), automatic_note: automatic }]])
  let expire = 0
  const session = new EarSession('https://127.0.0.1', async (url, options) => {
    if (url.pathname === '/v1/me') return Response.json({ subject: 'fixture', role: 'user' })
    assert.equal(options.headers.Authorization, 'Bearer ' + syntheticUserToken)
    assert.equal(options.method, 'GET')
    assert.equal(url.search, url.pathname.startsWith('/v1/records/transcript_segment/') ? '?version=1' : '')
    calls.push(url.pathname)
    const row = rows.get(url.pathname)
    return typeof row === 'number' ? Response.json({}, { status: row }) : Response.json(row)
  }, () => expire++)
  await session.connect(syntheticUserToken)
  const read = (version = 2, index = 0, scope = receipt) => session.noteCitation(artifact, version, index, scope)
  for (const scope of [receipt, null]) {
    calls.length = 0
    assert.equal((await read(2, 0, scope)).value.text, raw.payload.text)
    assert.deepEqual(calls, [...(scope === null ? [] : [progressPath]), artifactPath, audioPath, citationPath(citationA)])
  }
  calls.length = 0
  assert.deepEqual(await read(1), failure('conflict'))
  assert.deepEqual(calls, [progressPath, artifactPath])
  calls.length = 0
  assert.deepEqual(await read(2, 2), failure('not_found'))
  assert.deepEqual(calls, [progressPath, artifactPath, audioPath])
  assert.deepEqual(await read(2, -1), failure('invalid_input'))
  for (const [path, mutate, error = 'invalid_response'] of [
    [artifactPath, row => { delete row.payload.evidence_ids }],
    [artifactPath, row => { row.payload.evidence_ids.push(citationA) }],
    [artifactPath, row => { delete row.payload.provenance.upload_id }],
    [artifactPath, row => { row.payload.provenance.recording.version++ }],
    [audioPath, row => { row.payload.upstream.record_id = request }],
    [audioPath, row => { row.version++ }],
    [audioPath, row => { row.id = request }],
    [citationPath(citationA), row => { row.payload.audio_ref_id = request }],
    [citationPath(citationA), row => { row.version++ }],
    [citationPath(citationA), row => { row.id = citationB }],
    [citationPath(citationA), row => { row.event_end = '2026-01-01T12:30:00Z' }],
    [citationPath(citationA), row => { row.event_end = '2026-01-01T12:05:00.654322Z' }],
    [citationPath(citationA), row => { row.event_start = '2026-01-01T12:00:00.123455Z' }],
    [artifactPath, () => 403, 'forbidden'], [audioPath, () => 403, 'forbidden'],
    [citationPath(citationA), () => 403, 'forbidden'],
  ]) {
    const original = rows.get(path)
    const changed = structuredClone(original)
    rows.set(path, mutate(changed) ?? changed)
    assert.deepEqual(await read(2, 0, null), failure(error), path + ' ' + mutate)
    rows.set(path, original)
  }
  rows.set(citationPath(citationA), 401)
  assert.deepEqual(await read(), failure('unauthorized'))
  assert.equal(expire, 1)
  assert.deepEqual(await read(), failure('disconnected'))
})

let scratch, cert, key
before(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ear-recording-note-test-'))
  cert = join(scratch, 'cert.pem')
  key = join(scratch, 'key.pem')
  const cnf = join(scratch, 'openssl.cnf')
  await writeFile(cnf, '[req]\ndistinguished_name = dn\n[dn]\n')
  execFileSync(process.env.EAR_NOTE_TEST_OPENSSL || 'openssl', ['req', '-config', cnf, '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'pipe', windowsHide: true, env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } })
})
after(async () => {
  // scratch is the absolute, unique directory created under the OS temp directory.
  if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 5 })
})

async function fixture(t) {
  let note = ready
  let processing = { phase: 'transcribing', done: 7, total: 11 }
  let receiptOnly = false
  let progressFailure = null
  let automaticResult = null
  let detail = automaticRow
  const posts = [], slots = new Map(), requests = [], uploads = []
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, async (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1')
    const send = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    if (url.pathname === '/v1/session') return send(200, { test_no_auth: false })
    requests.push([req.method, url.pathname])
    if (req.method === 'GET' && url.pathname === '/v1/me') {
      return req.headers.authorization === 'Bearer ' + syntheticUserToken
        ? send(200, { subject: 'desktop-fixture', role: 'user' }) : send(401, {})
    }
    if (req.method === 'GET' && url.pathname === progressPath) {
      if (req.headers.authorization !== 'Bearer ' + syntheticUserToken) return send(403, { code: 'forbidden' })
      if (progressFailure !== null) return send(progressFailure, {})
      if (automaticResult) return send(200, { ...progress(note), ...automaticResult })
      // A manual note cannot be ready before any transcript exists.
      return send(200, { ...progress(receiptOnly ? null : note), ...(receiptOnly ? { stage: 'received', transcripts: 0 } : {}), processing })
    }
    if (req.method === 'GET' && url.pathname === audioPath) {
      return req.headers.authorization === 'Bearer ' + syntheticUserToken ? send(200, audioRow) : send(403, {})
    }
    if (req.method === 'GET' && url.pathname === artifactPath) {
      return req.headers.authorization === 'Bearer ' + syntheticUserToken ? send(200, detail) : send(403, {})
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/record') {
      if (req.headers.authorization !== 'Bearer synthetic-upload') return send(401, {})
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const form = await new Response(Buffer.concat(chunks), { headers: { 'Content-Type': req.headers['content-type'] } }).formData()
      uploads.push({ group: form.get('group_id'), timestamp: form.get('timestamp'),
        meta: form.get('segment_meta'), bytes: Buffer.from(await form.get('file').arrayBuffer()) })
      return uploads.length === 1
        ? send(400, { detail: 'Recording segment starts before native upload activation' })
        : send(200, { ok: true, record_id: receipt })
    }
    if (req.method === 'POST' && url.pathname === '/v1/feedback') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const wire = Buffer.concat(chunks).toString()
      posts.push(wire)
      if (req.headers.authorization !== 'Bearer ' + syntheticUserToken) return send(403, { code: 'forbidden' })
      const slot = 'desktop-fixture:' + JSON.parse(wire).request_id
      if (slots.has(slot) && slots.get(slot) !== wire) return send(409, { code: 'conflict' })
      slots.set(slot, wire)
      return send(202, accepted)
    }
    return send(404, {})
  })
  await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes) })
  t.after(() => { server.closeAllConnections(); return new Promise(yes => server.close(yes)) })
  return { origin: 'https://127.0.0.1:' + server.address().port, posts, slots, requests, uploads, setNote(value) { note = value }, setAutomatic(value) { automaticResult = value },
    setDetail(value) { detail = value }, setProcessing(value) { processing = value },
    setReceiptOnly(value) { receiptOnly = value },
    setProgressFailure(value) { progressFailure = value } }
}

const clientEnv = () => ({ ...process.env, NODE_EXTRA_CA_CERTS: cert })

test('Electron: a late dialogue artifact appears on the selected day without a manual refresh',
  { skip: process.env.EAR_NOTE_TEST_GUI !== '1', timeout: 60_000 }, async t => {
    const row = { id: artifact, data_type: 'artifact', status: 'active', writer: 'extraction',
      version: 1, event_start: '2026-01-05T09:00:00Z', event_end: '2026-01-05T09:12:18Z',
      payload: { body_md: '周末看房安排', source: 'automatic', evidence_ids: [citationA, citationB],
        source_evidence_ids: [citationA, citationB] } }
    let ready = false
    const server = createSyntheticApi({ cert: await readFile(cert), key: await readFile(key) }, (req, res, url) => {
      if (url.pathname !== '/v1/records/artifact') return
      assert.equal(req.headers.authorization, 'Bearer ' + syntheticUserToken)
      const at = Date.parse(row.event_start)
      const matches = Date.parse(url.searchParams.get('start')) <= at && at < Date.parse(url.searchParams.get('end'))
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        items: matches && ready ? [row] : [], next_cursor: null,
      }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => { server.closeAllConnections(); server.close() })
    const appRoot = join(scratch, 'dialogue-notes')
    await stageHiddenApp({ dist, appRoot, origin: 'https://127.0.0.1:' + server.address().port })
    const app = await launchHiddenApp({ appRoot, profile: join(scratch, 'notes-profile'), env: clientEnv() })
    try {
      const page = await app.firstWindow()
      page.setDefaultTimeout(8_000)
      await page.clock.install({ time: new Date(row.event_start) })
      await page.evaluate(() => Object.defineProperty(document, 'hidden', { value: false }))
      await page.getByLabel('账号令牌').fill(syntheticUserToken)
      await page.getByRole('button', { name: '使用令牌登录' }).click()
      await page.getByRole('button', { name: '分析笔记', exact: true }).click()
      await page.getByText('当天没有可查看的分析笔记。').waitFor()
      ready = true
      await page.clock.fastForward(31_000)
      await page.locator('.timeline-body').getByText(row.payload.body_md).waitFor()
      assert.equal(await page.locator('.timeline-entry').count(), 1)
    } finally { await app.close() }
  })

test('Electron: selected Codex evidence reaches isolated intake and cloud apps stay in the main window',
  { skip: process.env.EAR_NOTE_TEST_GUI !== '1', timeout: 100_000 }, async t => {
    const posts = []
    const server = createSyntheticApi({ cert: await readFile(cert), key: await readFile(key) }, async (req, res, url) => {
      if (url.pathname === '/v1/web-views') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ modules: [
          { id: 'activity_notes', category: 'application',
            frontend: { label: '活动与笔记', view_id: 'activity-notes', assets: ['activity-notes.js'] } },
        ] }))
        return
      }
      if (url.pathname.startsWith('/v1/records/')) {
        const kind = url.pathname.split('/').pop()
        const payload = { action_suggestion: { state: 'pending', action: { title: '联系房东' } },
          person: { name: '阿远', references: [] }, artifact: { body_md: '周末看房安排', evidence_ids: [] } }[kind]
        if (payload) {
          assert.equal(req.headers.authorization, 'Bearer ' + syntheticUserToken)
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ items: [
            { id: receipt, data_type: kind, payload, event_start: interval.start, status: 'active' },
          ], next_cursor: null }))
          return
        }
      }
      if (url.pathname !== '/v1/source-evidence') return
      const bytes = []
      for await (const part of req) bytes.push(part)
      posts.push({ auth: req.headers.authorization, channel: req.headers['x-ear-source-channel'],
        body: JSON.parse(Buffer.concat(bytes).toString()) })
      res.writeHead(201, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: receipt, outcome: 'written' }))
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => { server.closeAllConnections(); server.close() })
    const origin = 'https://127.0.0.1:' + server.address().port
    const appRoot = join(scratch, 'dialogues'), profile = join(scratch, 'dialogue-profile')
    const claude = join(scratch, 'synthetic-claude')
    const project = join(claude, 'projects', 'flat-viewing')
    await mkdir(project, { recursive: true })
    await writeFile(join(project, receipt + '.jsonl'), JSON.stringify({
      timestamp: interval.start, type: 'user', message: { role: 'user', content: '周六下午看房' },
    }))
    const home = join(scratch, 'synthetic-codex')
    const day = join(home, 'sessions', '2026', '01', '01')
    await mkdir(day, { recursive: true })
    await writeFile(join(home, 'session_index.jsonl'), JSON.stringify({ id: receipt, thread_name: '测试对话', updated_at: interval.start }))
    const file = join(day, 'rollout-2026-01-01T10-00-00-' + receipt + '.jsonl')
    const output = join(scratch, 'selected.ndjson')
    await writeFile(file, ['user_message', 'agent_message'].map(type => JSON.stringify({
      timestamp: interval.start, type: 'event_msg', payload: { type: 'item_completed', item: {
        type: type === 'user_message' ? 'UserMessage' : 'AgentMessage',
        content: [{ type: type === 'user_message' ? 'text' : 'Text', text: 'synthetic ' + type }],
      } },
    })).join('\n'))
    await stageHiddenApp({ dist, appRoot, origin: null })
    const app = await launchHiddenApp({ appRoot, profile, env: { ...clientEnv(),
      CODEX_HOME: home, CLAUDE_CONFIG_DIR: claude, EAR_DESKTOP_DIALOGUE_URL: origin, EAR_DESKTOP_DIALOGUE_SUBJECT: 'desktop-fixture',
      EAR_DESKTOP_DIALOGUE_TOKEN: 'synthetic-channel' } })
    try {
      await app.evaluate(({ app, dialog }, { file, output, origin }) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] })
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: output })
        dialog.showMessageBox = async () => ({ response: 1 })
        app.on('certificate-error', (event, _contents, url, _error, _cert, callback) => {
          if (new URL(url).origin === origin) { event.preventDefault(); callback(true) }
        })
      }, { file, output, origin })
      const page = await app.firstWindow()
      page.setDefaultTimeout(6500)
      const button = name => page.getByRole('button', { name, exact: true })
      const address = page.getByLabel('EAR 服务地址')
      await address.fill('http://127.0.0.1')
      await button('下一步').click()
      await page.getByText(/请输入完整的 HTTPS/).waitFor()
      assert.equal(await page.evaluate(() => window.ear.configure('https://example.invalid/v1/me')), null)
      assert.equal(await page.getByLabel('账号令牌').count(), 0)
      await address.fill(origin)
      await button('下一步').click()
      await page.getByLabel('账号令牌').fill(syntheticUserToken)
      assert.equal(await page.evaluate(() => window.ear.address()), origin)
      assert.equal(await page.evaluate(() => window.ear.configure('https://other.invalid')), null)
      await button('使用令牌登录').click()
      await button('分析笔记').waitFor()
      await page.locator('#capture-sources').getByRole('button', { name: /^AI 对话/ }).click()
      await page.getByRole('button', { name: /^最近的 Codex/ }).click()
      await page.getByRole('button', { name: /^测试对话/ }).click()
      await page.getByText('synthetic user_message').click()
      await button('保存到本机').click()
      await page.getByText(/已保存 1 条 EAR/).waitFor()
      assert.equal(posts.length, 0)
      const saved = JSON.parse(await readFile(output, 'utf8'))
      assert.equal(saved.text, 'synthetic user_message')
      await button('发送到 EAR（1）').click()
      await page.getByText('EAR 已确认 1 条。').waitFor()
      assert.deepEqual(posts, [{ auth: 'Bearer synthetic-channel', channel: 'desktop_dialogue', body: saved }])
      await button('关闭对话').click()
      await page.getByRole('button', { name: /^最近的 Claude Code/ }).click()
      await page.getByRole('button', { name: /^flat-viewing/ }).click()
      await page.getByText('周六下午看房').waitFor()
      await button('关闭对话').click()
      await page.getByRole('button', { name: /^最近的 Claude Code/ }).click()
      await page.getByRole('button', { name: /^同步全部 Claude Code/ }).click()
      await page.getByText(/EAR 已确认 1 条消息/).waitFor()
      assert.equal(posts[1].body.text, '周六下午看房')
      await button('应用工作台').click()
      for (const [name, label] of [['待办', '联系房东'], ['人物记忆', '阿远'], ['周报', '周末看房安排']]) {
        await page.locator('.sample-card').filter({ hasText: name }).click()
        await page.locator('.account-app article').getByText(label).waitFor()
        await button('返回应用工作台').click()
      }
      await page.locator('.connected-card').filter({ hasText: '活动与笔记' }).click()
      await page.locator('.hosted-module-target [role=status]').waitFor({ state: 'hidden' })
      const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
      assert.equal(await windows(), 1)
      const text = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]
        .contentView.children[0].webContents.executeJavaScript('document.body.innerText'))
      assert.match(text, /合成云端页面/)
      assert.equal(await page.evaluate(() => window.earModules.showView('unknown', { x: 0, y: 0, width: 50, height: 50 })), false)
      await button('账号').click()
      await button('退出登录').click()
      await page.getByLabel('账号令牌').waitFor()
      assert.equal(await windows(), 1)
    } finally { await app.close() }
  })

test('Electron: both citation entries reject stale or foreign data and never render a late old-account response',
  { skip: process.env.EAR_NOTE_TEST_GUI !== '1', timeout: 90_000 }, async t => {
    const otherToken = 'b'.repeat(43)
    const original = '合成原转写 A', next = '合成原转写 B', leak = '旧或不匹配的转写不得出现'
    const history = []
    let detail = automaticRow, source = audioRow, rowA = cited(citationA, original), hold = null
    const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, async (req, res) => {
      const url = new URL(req.url, 'https://127.0.0.1')
      const send = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
      if (url.pathname === '/v1/session') return send(200, { test_no_auth: false })
      const acct = req.headers.authorization === 'Bearer ' + syntheticUserToken ? 'first'
        : req.headers.authorization === 'Bearer ' + otherToken ? 'second' : 'none'
      history.push([req.method, url.pathname, acct])
      if (req.method !== 'GET') return send(405, {})
      if (acct === 'none') return send(401, {})
      if (url.pathname === '/v1/me') return send(200, { subject: acct, role: 'user' })
      if (url.pathname === '/v1/records/artifact') return send(200, { items: acct === 'first' ? [automaticRow] : [], next_cursor: null })
      if (url.pathname === '/v1/records/transcript_segment') return send(200, { items: [], next_cursor: null })
      if (acct === 'second') return send(403, {})
      if (url.pathname === progressPath) return send(200, { ...progress(null), automatic_note: automatic })
      if (url.pathname === artifactPath) return send(200, detail)
      if (url.pathname === audioPath) return send(200, source)
      if (url.pathname === citationPath(citationB)) return send(200, cited(citationB, next))
      if (url.pathname === citationPath(citationA)) {
        const pending = hold
        if (pending) { hold = null; pending.arrived(); await pending.wait; return send(200, cited(citationA, leak)) }
        return typeof rowA === 'number' ? send(rowA, {}) : send(200, rowA)
      }
      return send(404, {})
    })
    function holdA() {
      let arrived, release
      const started = new Promise(resolve => { arrived = resolve })
      hold = { arrived, wait: new Promise(resolve => { release = resolve }) }
      return { started, release }
    }
    await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes) })
    t.after(() => { server.closeAllConnections(); return new Promise(yes => server.close(yes)) })
    const appRoot = join(scratch, 'citations-app'), profile = join(scratch, 'citations-profile')
    const rowDir = join(profile, 'recordings', local)
    await mkdir(rowDir, { recursive: true })
    await stageHiddenApp({ dist, appRoot, origin: 'https://127.0.0.1:' + server.address().port })
    await writeFile(join(rowDir, 'recording.json'), JSON.stringify({ id: local, state: 'uploaded', recordId: receipt,
      startedAt: interval.start, durationMs: 300_531, filename: 'synthetic.m4a' }))
    const app = await launchHiddenApp({ appRoot, profile, env: clientEnv() })
    try {
      const page = await app.firstWindow()
      page.setDefaultTimeout(8_000)
      const errors = []
      page.on('pageerror', err => errors.push(err.message))
      const button = name => page.getByRole('button', { name, exact: true })
      const absent = async value => assert.equal(await page.getByText(value, { exact: true }).count(), 0, value)
      const has = value => page.getByText(value, { exact: true }).waitFor()
      const login = async token => {
        await page.getByLabel('账号令牌').fill(token)
        await button('使用令牌登录').click()
        await button('分析笔记').waitFor()
      }
      const seen = path => history.filter(([, p]) => p === path).length
      const evidence = '查看转写依据（2）'
      await login(syntheticUserToken)
      await button('分析笔记').click()
      await button(evidence).waitFor()
      assert.equal(seen(citationPath(citationA)), 0)
      const delayed = holdA()
      await button(evidence).click()
      await delayed.started
      await button('下一条依据').click()
      await has(next)
      delayed.release()
      await button('上一条依据').click()
      await has(original)
      await absent(leak)
      assert.equal(await page.locator('blockquote').innerText(), original)
      await button('收起依据（2）').click()
      await absent(original)
      for (const broken of [
        { ...rowA, payload: { audio_ref_id: request, text: leak } },
        { ...rowA, version: 3, payload: { ...rowA.payload, text: leak } }, 403,
      ]) {
        rowA = broken
        await button(evidence).click()
        await has(broken === 403 ? '原转写不可见或已不存在。' : '暂时无法读取原转写。')
        await absent(leak)
        await absent(original)
        await button('收起依据（2）').click()
      }
      rowA = cited(citationA, original)
      detail = { ...automaticRow, version: 3 }
      const beforeConflict = seen(citationPath(citationA))
      await button(evidence).click()
      await has('暂时无法读取原转写。')
      assert.equal(seen(citationPath(citationA)), beforeConflict)
      await absent('已核实')
      await button('收起依据（2）').click()
      detail = automaticRow

      await openMicrophone(page)
      await button('查看处理进度').click()
      const open = '查看自动录音笔记'
      const readFailed = '无法读取这条回执的自动录音笔记。请刷新进度后重试。'
      const automaticBody = page.getByRole('region', { name: '自动录音笔记正文' })
      source = { ...audioRow, payload: { upstream: { record_id: request } } }
      await button(open).click()
      await has(readFailed)
      assert.equal(await automaticBody.count(), 0)
      source = audioRow
      detail = { ...automaticRow, payload: { ...automaticRow.payload, evidence_ids: [] } }
      await button(open).click()
      await automaticBody.getByRole('heading', { name: '合成录音笔记' }).waitFor()
      assert.equal(await automaticBody.getByRole('button', { name: /转写依据/ }).count(), 0)
      await absent('已核实')
      await button('收起自动录音笔记').click()
      detail = automaticRow
      await button(open).click()
      await automaticBody.getByRole('button', { name: evidence }).click()
      await automaticBody.getByText(original, { exact: true }).waitFor()
      await button('下一条依据').click()
      await automaticBody.getByText(next, { exact: true }).waitFor()
      const oldAccount = holdA()
      await button('上一条依据').click()
      await oldAccount.started
      await button('账号').click()
      await button('退出登录').click()
      await login(otherToken)
      oldAccount.release()
      await button('分析笔记').click()
      await has('当天没有可查看的分析笔记。')
      await openMicrophone(page)
      const follow = button('查看处理进度')
      if (await follow.count()) await follow.click()
      await has('暂时查不到最新状态，请手动刷新。')
      assert.equal(await automaticBody.count(), 0)
      await absent(original)
      await absent(next)
      await absent(leak)
      assert.ok(history.some(([, path, acct]) => path === progressPath && acct === 'second'))
      assert.ok(history.every(([method]) => method === 'GET'))
      assert.deepEqual(errors, [])
    } finally { await app.close() }
  })


test('two separate client processes reuse the identical server ID and POST body on stale ready', async t => {
  const api = await fixture(t)
  const child = [
    'import assert from "node:assert/strict";',
    'const { EarSession } = await import(process.argv[1]);',
    'const client = new EarSession(process.argv[2]);',
    'assert.equal((await client.connect(process.argv[3])).value.role, "user");',
    'assert.deepEqual(await client.requestRecordingNote(process.argv[4]), {ok: true, value: {status: "pending"}});',
    'assert.equal((await client.uploadProgress(process.argv[4])).value.manualNote.status, "pending");',
    'console.log(process.pid);',
  ].join('\n')
  const run = async () => Number((await launchNode(process.execPath, ['--input-type=module', '-e', child, moduleUrl, api.origin,
    syntheticUserToken, receipt], { env: clientEnv(), timeout: 15_000, windowsHide: true })).stdout.trim())
  const first = await run()
  const second = await run()
  assert.ok(first > 0 && second > 0 && first !== second)
  assert.deepEqual(api.posts, [JSON.stringify(expected), JSON.stringify(expected)])
  assert.equal(api.slots.size, 1)
  assert.deepEqual(api.requests.filter(([, path]) => path === progressPath || path === '/v1/feedback'), [
    ['GET', progressPath], ['POST', '/v1/feedback'], ['GET', progressPath],
    ['GET', progressPath], ['POST', '/v1/feedback'], ['GET', progressPath],
  ])
})

function inMemorySession(note, ackStatus = 202) {
  const posts = []
  const session = new EarSession('https://127.0.0.1', async (url, options) => {
    if (url.pathname === '/v1/me') return Response.json({ subject: 'desktop-fixture', role: options.headers.Authorization.endsWith(syntheticAdminToken) ? 'admin' : 'user' })
    if (url.pathname === '/v1/settings/modules') return Response.json({})
    if (url.pathname === progressPath && options.method === 'GET') return Response.json(progress(note.current))
    if (url.pathname === '/v1/feedback' && options.method === 'POST') {
      posts.push(JSON.parse(options.body))
      return Response.json(accepted, { status: ackStatus })
    }
    throw new Error('unexpected request')
  })
  return { session, posts }
}

test('invalid server IDs fail closed; submit rechecks readiness and rejects admin', async () => {
  const note = { current: ready }
  const { session, posts } = inMemorySession(note)
  assert.equal((await session.connect(syntheticUserToken)).ok, true)
  assert.deepEqual((await session.uploadProgress(receipt)).value.manualNote, { status: 'ready' })
  for (const requestId of [undefined, null, 123, '', '01950000-0000-4000-8000-000000000002',
    '01950000-0000-7000-7000-000000000002', '01950000-0000-7000-8000-00000000000A']) {
    note.current = { ...ready, request_id: requestId }
    assert.deepEqual(await session.requestRecordingNote(receipt), failure('invalid_response'))
  }
  note.current = { status: 'queued', artifact_id: null }
  assert.deepEqual(await session.requestRecordingNote(receipt), failure('conflict'))
  note.current = ready
  assert.equal((await session.connect(syntheticAdminToken, 'admin')).ok, true)
  assert.deepEqual(await session.requestRecordingNote(receipt), failure('forbidden'))
  assert.deepEqual(posts, [])
})

test('concurrent clicks post once; accepted and ambiguous submissions suppress stale ready', async () => {
  for (const [code, state] of [[202, 'pending'], [503, 'submission_unknown'], [200, 'submission_unknown']]) {
    const note = { current: ready }
    const { session, posts } = inMemorySession(note, code)
    assert.equal((await session.connect(syntheticUserToken)).ok, true)
    const responses = await Promise.all([session.requestRecordingNote(receipt), session.requestRecordingNote(receipt)])
    assert.deepEqual(responses, [{ ok: true, value: { status: state } }, failure('conflict')])
    assert.equal((await session.connect(syntheticUserToken)).ok, true)
    assert.equal((await session.uploadProgress(receipt)).value.manualNote.status, state)
    assert.deepEqual(await session.requestRecordingNote(receipt), failure('conflict'))
    note.current = { status: 'running', artifact_id: null }
    assert.equal((await session.uploadProgress(receipt)).value.manualNote.status, 'running')
    note.current = { status: 'succeeded', artifact_id: null }
    assert.deepEqual(await session.uploadProgress(receipt), failure('invalid_response'))
    note.current.artifact_id = artifact
    assert.deepEqual((await session.uploadProgress(receipt)).value.manualNote, { status: 'succeeded' })
    assert.deepEqual(posts, [expected])
  }
})

test('needs_review is readable and a stale Generate attempt cannot POST', async () => {
  const note = { current: ready }
  const { session, posts } = inMemorySession(note)
  assert.equal((await session.connect(syntheticUserToken)).ok, true)
  assert.equal((await session.uploadProgress(receipt)).value.manualNote.status, 'ready')
  note.current = { status: 'needs_review', artifact_id: null }
  assert.deepEqual(await session.requestRecordingNote(receipt), failure('conflict'))
  assert.deepEqual((await session.uploadProgress(receipt)).value.manualNote, { status: 'needs_review' })
  assert.deepEqual(posts, [])
})

test('desktop follows a receipt through read retries, then reads its automatic note',
  { skip: process.env.EAR_NOTE_TEST_GUI !== '1', timeout: 90_000 }, async t => {
    const api = await fixture(t)
    const appRoot = join(scratch, 'app'), profile = join(scratch, 'profile')
    await mkdir(profile, { recursive: true })
    await stageHiddenApp({ dist, appRoot, origin: api.origin, ingestOrigin: api.origin })
    const source = join(scratch, 'synthetic.m4a')
    function box(type, ...parts) {
      const h = Buffer.alloc(8)
      h.writeUInt32BE(8 + parts.reduce((total, p) => total + p.length, 0))
      h.write(type, 4)
      return Buffer.concat([h, ...parts])
    }
    const movie = Buffer.alloc(100), handler = Buffer.alloc(24)
    movie.writeUInt32BE(Date.parse(interval.start) / 1000 + 2_082_844_800, 4)
    movie.writeUInt32BE(1000, 12)
    movie.writeUInt32BE(1000, 16)
    handler.write('soun', 8)
    const audio = Buffer.concat([box('ftyp', Buffer.from('M4A    isom ')), box('mdat', Buffer.from([1])),
      box('moov', box('mvhd', movie), box('trak', box('mdia', box('hdlr', handler))))])
    await writeFile(source, audio)
    const app = await launchHiddenApp({ appRoot, profile, env: clientEnv() })
    try {
      await app.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
      }, source)
      const page = await app.firstWindow()
      page.setDefaultTimeout(10_000)
      const errors = []
      page.on('pageerror', err => errors.push(err.message))
      await page.getByLabel('账号令牌').fill(syntheticUserToken)
      await page.getByRole('button', { name: '使用令牌登录' }).click()
      await openMicrophone(page)
      await page.getByRole('button', { name: '导入 M4A' }).click()
      await page.getByText('synthetic.m4a', { exact: true }).waitFor()
      await page.getByText(/封装时间/).waitFor()
      assert.equal(api.uploads.length, 0)
      await page.getByLabel('上传令牌', { exact: true }).fill('synthetic-upload')
      const upload = page.getByRole('button', { name: '上传', exact: true })
      await upload.click()
      await page.getByRole('alert').filter({ hasText: '早于上传功能的启用时间' }).waitFor()
      await page.getByText('本机已保存', { exact: true }).waitFor()
      await upload.click()
      await page.getByText('已上传', { exact: true }).waitFor()
      assert.equal(api.uploads.length, 2)
      assert.deepEqual(api.uploads[1], api.uploads[0])
      assert.deepEqual(api.uploads[0].bytes, audio)
      assert.equal(api.uploads[0].timestamp, '2026-01-01T12:00:00.000Z')
      await page.getByText('收件回执', { exact: true }).click()
      await page.getByText(receipt, { exact: true }).waitFor()
      await page.getByRole('button', { name: '查看处理进度' }).click()
      const generate = page.getByRole('button', { name: '生成录音笔记' })
      await page.getByRole('progressbar', { name: '转写分段进度' }).waitFor()
      assert.equal(await page.getByRole('progressbar').getAttribute('value'), '7')
      assert.deepEqual(api.posts, [])
      await generate.waitFor()
      const refresh = page.getByRole('button', { name: '刷新处理进度' })
      const serverStatus = page.getByText(/^服务器：/)
      const received = page.getByText('服务器已收到录音，尚未确认开始转写。', { exact: true })
      api.setReceiptOnly(true)
      api.setProcessing(undefined)
      await refresh.click()
      await received.waitFor()
      assert.equal(await generate.count(), 0)
      assert.equal(await serverStatus.count(), 0)
      await page.getByText(/每 15 秒刷新/).waitFor()
      api.setProcessing({ phase: 'transcribing', done: 7, total: 11 })
      await refresh.click()
      await page.getByText('服务器：正在转写', { exact: true }).waitFor()
      await received.waitFor({ state: 'hidden' })
      api.setReceiptOnly(false)
      for (const [processing, label] of [
        [{ phase: 'analyzing', substage: 'asr_complete' }, '转写已完成，正在分析'],
        [{ phase: 'analyzing', substage: 'attribution', done: 7, total: 11 }, '正在进行说话人归属'],
        [{ phase: 'analyzing', substage: 'unknown_substage' }, '正在分析'],
        [{ phase: 'failed', substage: 'attribution' }, '处理失败'],
        [{ phase: 'analyzing' }, '正在分析'],
      ]) {
        api.setProcessing(processing)
        await refresh.click()
        await serverStatus.filter({ hasText: new RegExp('^服务器：' + label + '$') }).waitFor()
        assert.equal(await page.getByRole('progressbar').count(), 0)
        if (processing.phase === 'analyzing') await page.getByText(/每 15 秒刷新/).waitFor()
      }
      api.setProcessing(undefined)
      await refresh.click()
      await serverStatus.waitFor({ state: 'hidden' })
      await page.getByText('已入库转写 5 条', { exact: true }).waitFor()

      // Use Electron's real UI and HTTPS requests, advancing only the renderer clock.
      await page.clock.install()
      await page.clock.pauseAt(new Date(Date.now() + 1_000))
      const gets = () => api.requests.filter(([method, path]) => method === 'GET' && path === progressPath).length
      const retrying = page.getByText('暂时查不到最新状态，将自动重试。', { exact: true })
      const paused = page.getByText('暂时查不到最新状态，请手动刷新。', { exact: true })
      async function afterDelay(delay, requestCount) {
        await page.clock.runFor(delay - 1)
        assert.equal(gets(), requestCount)
        await page.clock.runFor(1)
        // The refresh button is enabled again after the GET has settled.
        await refresh.locator(':scope:enabled').waitFor()
        assert.equal(gets(), requestCount + 1)
      }
      async function setHidden(value) {
        await page.evaluate(hidden => {
          Object.defineProperty(document, 'hidden', { configurable: true, value: hidden })
          document.dispatchEvent(new Event('visibilitychange'))
        }, value)
      }
      api.setProgressFailure(503)
      await refresh.click()
      await retrying.waitFor()
      await afterDelay(5_000, gets())
      await retrying.waitFor()
      await setHidden(true)
      let count = gets()
      await page.clock.runFor(30_000)
      assert.equal(gets(), count)
      api.setProgressFailure(null)
      api.setProcessing({ phase: 'analyzing', substage: 'attribution' })
      await setHidden(false)
      await page.clock.runFor(1)
      await page.getByText('服务器：正在进行说话人归属', { exact: true }).waitFor()
      assert.equal(gets(), count + 1)

      // Sustained failure exhausts the budget; a success above reset the delay to five seconds.
      api.setProgressFailure(503)
      await afterDelay(15_000, gets())
      for (const delay of [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]) {
        await retrying.waitFor()
        await afterDelay(delay, gets())
      }
      await paused.waitFor()
      count = gets()
      await page.clock.runFor(120_000)
      assert.equal(gets(), count)

      for (const [status, label] of [[404, '此服务未提供该回执的处理状态。'], [200, '暂时查不到最新状态，请手动刷新。']]) {
        api.setProgressFailure(status)
        await refresh.click()
        await page.getByText(label, { exact: true }).waitFor()
        count = gets()
        await page.clock.runFor(120_000)
        assert.equal(gets(), count)
      }
      api.setProgressFailure(null)
      api.setProcessing({ phase: 'complete' })
      await refresh.click()
      await page.getByText('服务器：流程已结束', { exact: true }).waitFor()
      count = gets()
      await page.clock.runFor(120_000)
      assert.equal(gets(), count)
      assert.deepEqual(api.posts, [])

      // Track recovery without reopening the progress panel or clicking refresh between states.
      api.setAutomatic({ stage: 'waiting_attribution', processing: { phase: 'analyzing' } })
      await refresh.click()
      await page.getByText('分析：等待确认归属', { exact: true }).waitFor()
      await page.getByText(/间隔检查是否恢复/).waitFor()
      count = gets()
      await page.clock.runFor(59_999)
      assert.equal(gets(), count)
      await setHidden(true)
      await page.clock.runFor(300_000)
      assert.equal(gets(), count)
      api.setAutomatic({ stage: 'transcripts_available', processing: { phase: 'failed' } })
      await setHidden(false)
      await page.clock.runFor(1)
      await page.getByText('服务器：处理失败', { exact: true }).waitFor()
      assert.equal(gets(), count + 1)

      api.setAutomatic({ stage: 'transcripts_available', processing: { phase: 'blocked' } })
      await afterDelay(120_000, gets())
      await page.getByText('服务器：处理受阻', { exact: true }).waitFor()

      // The server may report complete on note readback before independent analysis settles.
      api.setAutomatic({ stage: 'transcripts_available', automatic_note: automatic, manual_note: null, notes: 1,
        processing: { phase: 'complete' } })
      await afterDelay(240_000, gets())
      await page.getByText('自动录音笔记：已生成', { exact: true }).waitFor()
      await page.getByText(/分析：已有转写，尚未返回分析结果/).waitFor()
      await page.getByText(/间隔检查是否恢复/).waitFor()
      await afterDelay(300_000, gets())
      await page.getByText(/已暂停自动检查，可手动刷新/).waitFor()
      count = gets()
      await page.clock.runFor(600_000)
      assert.equal(gets(), count)
      assert.deepEqual(api.posts, [])
      assert.equal(api.requests.filter(([, path]) => path === artifactPath).length, 0)

      // Manual refresh restarts the recovery budget. The next GET sees a stable result.
      await refresh.click()
      await page.getByText(/间隔检查是否恢复/).waitFor()
      assert.equal(gets(), count + 1)
      api.setAutomatic({ stage: 'succeeded', automatic_note: automatic, manual_note: null, notes: 3,
        processing: { phase: 'complete' } })
      await afterDelay(60_000, gets())
      await page.getByText('分析：已完成 · 分析产物 2 份', { exact: true }).waitFor()
      count = gets()
      await page.clock.runFor(600_000)
      assert.equal(gets(), count)
      assert.deepEqual(api.posts, [])
      api.setAutomatic(null)

      api.setNote({ status: 'needs_review', artifact_id: null })
      await refresh.click()
      await page.getByText('手动录音笔记：存在多条处理记录，待核对；请勿重复提交', { exact: true }).waitFor()
      assert.equal(await generate.count(), 0)
      assert.equal(api.posts.length, 0)
      api.setNote(ready)
      await refresh.click()
      await generate.click()
      const pending = page.getByText('手动录音笔记：已提交，等待处理', { exact: true })
      await pending.waitFor()
      await refresh.click()
      await pending.waitFor()
      assert.equal(await generate.count(), 0)
      api.setNote({ status: 'succeeded', artifact_id: artifact })
      await refresh.click()
      await page.getByText('手动录音笔记：已生成，可在「总结 → 分析笔记」查看', { exact: true }).waitFor()
      assert.deepEqual(api.posts, [JSON.stringify(expected)])
      assert.deepEqual(api.requests.filter(([method, path]) => method !== 'GET' && path !== '/api/v1/record'), [['POST', '/v1/feedback']])
      const open = page.getByRole('button', { name: '查看自动录音笔记' })
      api.setAutomatic({ stage: 'succeeded', automatic_note: null, notes: 2, processing: { phase: 'complete' } })
      await refresh.click()
      await page.getByText('分析：已完成 · 分析产物 2 份', { exact: true }).waitFor()
      await page.getByText('自动录音笔记：服务尚未确认生成', { exact: true }).waitFor()
      assert.equal(await open.count(), 0)
      api.setAutomatic({ stage: 'blocked', automatic_note: automatic, notes: 1, processing: { phase: 'complete' } })
      await refresh.click()
      await page.getByText('分析：受阻 · 分析产物 0 份', { exact: true }).waitFor()
      await page.getByText('自动录音笔记：已生成', { exact: true }).waitFor()
      assert.equal(api.requests.filter(([, path]) => path === artifactPath).length, 0)
      const wrongReceipt = structuredClone(automaticRow)
      wrongReceipt.payload.provenance.upload_id = target
      api.setDetail(wrongReceipt)
      await open.click()
      await page.getByText('无法读取这条回执的自动录音笔记。请刷新进度后重试。').waitFor()
      const body = page.getByRole('region', { name: '自动录音笔记正文' })
      assert.equal(await body.count(), 0)
      api.setDetail(automaticRow)
      await open.click()
      await body.getByRole('heading', { name: '合成录音笔记' }).waitFor()
      assert.equal(await body.locator('a, img, iframe').count(), 0)
      assert.deepEqual(api.requests.slice(-3), [['GET', progressPath], ['GET', artifactPath], ['GET', audioPath]])
      await page.getByRole('button', { name: '停止跟踪' }).click()
      assert.equal(await body.count(), 0)
      await page.getByRole('button', { name: '查看处理进度' }).waitFor()
      assert.equal(await refresh.count(), 0)
      api.setProgressFailure(401)
      count = gets()
      await page.getByRole('button', { name: '查看处理进度' }).click()
      await page.clock.runFor(1)
      await page.getByLabel('账号令牌').waitFor()
      assert.equal(gets(), count + 1)
      await page.clock.runFor(120_000)
      assert.equal(gets(), count + 1)
      assert.equal(api.posts.length, 1)
      assert.deepEqual(errors, [])
    } finally {
      await app.close()
    }
  })

test('Electron: a committed upload with a lost receipt stays pending after restart',
  { skip: process.env.EAR_NOTE_TEST_GUI !== '1', timeout: 55_000 }, async t => {
    const appRoot = join(scratch, 'lost-receipt-app')
    const profile = join(scratch, 'lost-receipt-profile')
    const rowDir = join(profile, 'recordings', local)
    const metadata = join(rowDir, 'recording.json')
    const commit = join(scratch, 'accepted-upload.bin')
    const audioPath = join(rowDir, 'segment_0001.m4a')
    const audio = Buffer.from('synthetic upload fixture bytes')
    const row = { id: local, state: 'saved', startedAt: interval.start,
      durationMs: 1000, filename: 'lost-receipt.m4a' }
    let posts = 0, commits = 0, dropped = 0
    const failures = []
    const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, async (req, res) => {
      const path = new URL(req.url, 'https://127.0.0.1').pathname
      // Isolate the fault to the POST socket, independent of GET socket reuse.
      const send = body => res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' }).end(JSON.stringify(body))
      if (path === '/v1/session') return send({ test_no_auth: false })
      if (req.method === 'GET' && path === '/v1/me') {
        if (req.headers.authorization === 'Bearer ' + syntheticUserToken) return send({ subject: 'synthetic', role: 'user' })
        return res.writeHead(401).end()
      }
      if (req.method === 'GET') return send({ items: [], next_cursor: null })
      if (req.method !== 'POST' || path !== '/api/v1/record') return res.writeHead(404).end()
      posts++
      try {
        assert.equal(posts, 1, 'duplicate POST reached the service')
        assert.equal(req.headers.authorization, 'Bearer synthetic-upload')
        const parts = []
        for await (const chunk of req) parts.push(chunk)
        assert.ok(req.complete)
        const form = await new Response(Buffer.concat(parts), { headers: { 'Content-Type': req.headers['content-type'] } }).formData()
        assert.equal(form.get('group_id'), local)
        assert.equal(form.get('timestamp'), row.startedAt)
        assert.deepEqual(Buffer.from(await form.get('file').arrayBuffer()), audio)
        await writeFile(commit, audio, { flag: 'wx', flush: true })
        commits++
        assert.equal(res.headersSent, false)
        req.socket.destroy()
        dropped++
      } catch (error) {
        failures.push(error.message)
        res.destroy()
      }
    })
    await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes) })
    t.after(() => { server.closeAllConnections(); return new Promise(yes => server.close(yes)) })
    const origin = 'https://127.0.0.1:' + server.address().port
    await mkdir(rowDir, { recursive: true })
    await writeFile(metadata, JSON.stringify(row))
    await writeFile(audioPath, audio)
    await stageHiddenApp({ dist, appRoot, origin, ingestOrigin: origin })
    const errors = []
    const pids = []
    const uploads = page => page.getByRole('button', { name: '上传', exact: true })
    async function withApp(run) {
      const app = await launchHiddenApp({ appRoot, profile, env: clientEnv() })
      try {
        pids.push(app.process().pid)
        const page = await app.firstWindow()
        page.setDefaultTimeout(8_000)
        page.on('pageerror', error => errors.push(error.message))
        const window = await app.browserWindow(page)
        await assertHiddenWindow(app, page)
        await page.getByLabel('账号令牌').fill(syntheticUserToken)
        await page.getByRole('button', { name: '使用令牌登录' }).click()
        await openMicrophone(page)
        await page.getByText(row.filename, { exact: true }).waitFor()
        await run(page)
        await assertHiddenWindow(app, page)
      } finally { await app.close() }
    }
    function counts() { return { posts, commits, dropped } }
    const expected = { posts: 1, commits: 1, dropped: 1 }
    await withApp(async page => {
      await page.getByText('本机已保存', { exact: true }).waitFor()
      assert.equal(posts, 0)
      await page.getByLabel('上传令牌', { exact: true }).fill('synthetic-upload')
      await uploads(page).click()
      await page.getByRole('alert').filter({ hasText: '未能确认接收端是否已收件' }).waitFor()
      await page.getByText('收件待确认', { exact: true }).waitFor()
      await page.getByText('录音仍在本机。请先核实接收端是否已收件，勿重复上传。', { exact: true }).waitFor()
      assert.equal(await uploads(page).count(), 0)
      assert.deepEqual(counts(), expected)
    })
    assert.deepEqual(JSON.parse(await readFile(metadata, 'utf8')), { ...row, state: 'upload-unconfirmed' })
    await withApp(async page => {
      await page.getByText('收件待确认', { exact: true }).waitFor()
      await page.getByText('录音仍在本机。请先核实接收端是否已收件，勿重复上传。', { exact: true }).waitFor()
      assert.equal(await page.getByText('已上传', { exact: true }).count(), 0)
      await page.getByLabel('上传令牌', { exact: true }).fill('synthetic-upload')
      assert.equal(await uploads(page).count(), 0)
      // Exercise the actual IPC guard independently of the missing button.
      const refused = await page.evaluate(async (id) => {
        try { await window.earRecording.upload(id, 'synthetic-upload'); return null }
        catch (error) { return error.message }
      }, row.id)
      assert.match(refused, /请勿重复上传/)
      assert.deepEqual(counts(), expected)
    })
    assert.notEqual(pids[0], pids[1], 'restart should launch a new Electron process')
    assert.deepEqual(await readFile(audioPath), audio)
    assert.deepEqual(await readFile(commit), audio)
    assert.deepEqual(JSON.parse(await readFile(metadata, 'utf8')), { ...row, state: 'upload-unconfirmed' })
    assert.deepEqual(failures, [])
    assert.deepEqual(errors, [])
    console.log('lost-receipt evidence:', JSON.stringify({ ...counts(), pids, state: 'upload-unconfirmed',
      visible: false, focused: false, uploadButtonsAfterRestart: 0, ipcRetry: 'refused', audioUnchanged: true }))
  })

test('Electron: managed initialization and hosted application reuse the signed-in account',
  { skip: process.env.EAR_NOTE_TEST_GUI !== '1', timeout: 30_000 }, async t => {
    let initialized = false, reused = false
    const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, (req, res) => {
      const url = new URL(req.url, 'https://127.0.0.1')
      const json = body => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
      if (url.pathname === '/v1/session') {
        if (req.headers.authorization && !initialized) return res.writeHead(503).end(JSON.stringify({ code: 'personal_lane_unavailable' }))
        return json({ multiuser: true, managed_accounts: true, managed_account_runtime: true })
      }
      if (url.pathname === '/results/') {
        return res.writeHead(200, { 'Content-Type': 'text/html' }).end(`
          <form hidden id="connect-form"><input id="token"></form>
          <script>
            const form = document.querySelector('form')
            form.onsubmit = event => {
              event.preventDefault()
              const value = document.querySelector('input').value
              fetch('/v1/check?alias=' + (value !== '${syntheticUserToken}' && value.length === 43),
                { headers: { Authorization: 'Bearer ' + value } })
            }
            setTimeout(() => { form.hidden = false }, 100)
          </script>`)
      }
      if (req.headers.authorization !== 'Bearer ' + syntheticUserToken) return res.writeHead(401).end()
      if (url.pathname === '/v1/check') reused = url.searchParams.get('alias') === 'true'
      if (url.pathname === '/v1/me') return json({ subject: 'fixture', role: 'user' })
      if (url.pathname === '/v1/settings/account-runtime') {
        if (req.method === 'POST') initialized = true
        return json({ state: initialized ? 'ready' : 'uninitialized' })
      }
      if (url.pathname === '/v1/web-views') return json({ modules: initialized ? [
        { id: 'sample', category: 'application', frontend: { label: 'Sample', view_id: 'sample', assets: ['sample.js'] } },
      ] : [] })
      return json({ items: [], next_cursor: null })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => { server.closeAllConnections(); server.close() })
    const origin = 'https://127.0.0.1:' + server.address().port
    const appRoot = join(scratch, 'managed-app'), profile = join(scratch, 'managed-profile')
    await stageHiddenApp({ dist, appRoot, origin })
    const app = await launchHiddenApp({ appRoot, profile, env: clientEnv() })
    try {
      await app.evaluate(({ app }, origin) => {
        app.on('certificate-error', (event, _contents, url, _error, _cert, callback) => {
          if (new URL(url).origin === origin) { event.preventDefault(); callback(true) }
        })
      }, origin)
      const page = await app.firstWindow()
      page.setDefaultTimeout(6000)
      await page.getByLabel('账号令牌').fill(syntheticUserToken)
      await page.getByRole('button', { name: '使用令牌登录' }).click()
      await page.getByRole('button', { name: '初始化个人空间' }).click()
      await page.getByRole('button', { name: '分析笔记' }).waitFor()
      assert.ok(initialized)
      const opened = await page.evaluate(async () => {
        await window.earModules.views()
        return window.earModules.showView('sample', { x: 5, y: 5, width: 400, height: 300 })
      })
      assert.ok(opened)
      for (let i = 0; i < 60 && !reused; i++) await new Promise(resolve => setTimeout(resolve, 50))
      assert.ok(reused)
    } finally { await app.close() }
  })

test('Electron: originals display independent processors and policy refresh removes a disabled application',
  { skip: process.env.EAR_NOTE_TEST_GUI !== '1', timeout: 30_000 }, async t => {
    const original = { id: receipt, source: 'desktop:fixture', kind: 'recording_audio', version: 1,
      media_type: 'audio/mp4', captured_at: interval.start, ended_at: interval.end, size: 100, state: 'dispatched' }
    const task = { state: 'succeeded', attempts: 1, error: null }
    let enabled = true, writes = 0, deleted = false
    const row = () => ({ id: 'activity_notes', name: '合成笔记', category: 'application', enabled, revision: writes + 1,
      description: '合成测试', ready: true, readiness: 'view_available', effective_enabled: enabled, has_fields: true })
    const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, async (req, res) => {
      const url = new URL(req.url, 'https://127.0.0.1')
      const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
      if (url.pathname === '/v1/session') return json({ test_no_auth: false })
      if (req.headers.authorization !== 'Bearer ' + syntheticUserToken) return res.writeHead(401).end()
      if (url.pathname === '/v1/me') return json({ subject: 'fixture', role: 'user' })
      if (url.pathname === '/v1/materials') return json({ items: deleted ? [] : [original], next_before: null })
      if (url.pathname === '/v1/materials/' + receipt) {
        if (req.method === 'DELETE') {
          if (req.headers.origin !== origin) return res.writeHead(403).end()
          deleted = true
          return res.writeHead(204).end()
        }
        return json(original)
      }
      if (url.pathname === '/v1/materials/' + receipt + '/content') {
        return res.writeHead(200, { 'Content-Length': original.size, 'Content-Type': original.media_type }).end(Buffer.alloc(original.size, 42))
      }
      if (url.pathname === '/v1/materials/' + receipt + '/processing') return json({ id: receipt, state: 'dispatched',
        job: { ...task, id: target, processors: [{ ...task, phase: 'speech' }, { ...task, state: 'failed', phase: 'ambient' }] } })
      if (url.pathname === '/v1/materials/' + receipt + '/records') return json({
        transcript: { items: [{ ...interval, id: target, text: '合成录音正文' }], next_cursor: null } })
      if (url.pathname === '/v1/web-views') return json({ modules: enabled ? [
        { id: 'activity_notes', category: 'application', frontend: { label: '合成应用入口', view_id: 'sample', assets: ['sample.js'] } },
      ] : [] })
      if (url.pathname === '/v1/settings/module-controls') return json({ scope: 'account', modules: [
        row(), { ...row(), id: 'activity', name: '活动提取', category: 'extraction', switch_owner: 'activity_notes' },
      ] })
      if (url.pathname === '/v1/settings/module-controls/activity_notes') {
        if (req.method === 'PUT') {
          let body = ''
          for await (const chunk of req) body += chunk
          const data = JSON.parse(body)
          if (data.expected_revision !== 1 || data.enabled !== false) return res.writeHead(409).end()
          enabled = false
          writes++
        }
        return json({ ...row(), scope: 'account', fields: {
          count: { type: 'integer', default: 1, label: '测试数量', description: '', apply: 'live' },
        }, values: { count: 1 }, apply_status: 'provided_on_claim', restart_required: false, effective_revision: null })
      }
      return json({ items: [], next_cursor: null })
    })
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    t.after(() => { server.closeAllConnections(); server.close() })
    const origin = 'https://127.0.0.1:' + server.address().port
    const appRoot = join(scratch, 'cloud-app'), profile = join(scratch, 'cloud-profile')
    await stageHiddenApp({ dist, appRoot, origin })
    const app = await launchHiddenApp({ appRoot, profile, env: clientEnv() })
    try {
      const page = await app.firstWindow()
      page.setDefaultTimeout(6000)
      const button = name => page.getByRole('button', { name, exact: true })
      await page.getByLabel('账号令牌').fill(syntheticUserToken)
      await button('使用令牌登录').click()
      await button('云端原件').click()
      await page.getByText('desktop:fixture').click()
      await page.locator('.cloud-progress p').filter({ hasText: /环境音.*失败/ }).waitFor()
      await button('查看转写').click()
      await page.getByText('合成录音正文').waitFor()
      const output = join(scratch, 'original-test.m4a')
      await app.evaluate(({ dialog }, filePath) => {
        dialog.showSaveDialog = async () => ({ canceled: false, filePath })
        dialog.showMessageBox = async () => ({ response: 1 })
      }, output)
      await button('导出原件').click()
      await page.getByText('已导出原件。').waitFor()
      assert.deepEqual(await readFile(output), Buffer.alloc(original.size, 42))
      await button('删除云端原件').click()
      await page.getByText('没有符合条件的云端原件。').waitFor()
      assert.ok(deleted)
      await button('设置').click()
      await page.getByText('跟随「合成笔记」').waitFor()
      assert.equal(await page.getByRole('switch', { name: '活动提取' }).count(), 0)
      await page.locator('.cloud-row').filter({ hasText: '合成测试' }).first().getByText('参数', { exact: true }).click()
      const input = page.getByLabel('测试数量')
      await input.fill('3')
      const toggle = page.getByRole('switch', { name: '合成笔记' })
      await page.evaluate(() => {
        window.confirm = message => { window.lastConfirmation = message; return false }
      })
      await toggle.click()
      assert.match(await page.evaluate(() => window.lastConfirmation), /参数尚未保存/)
      assert.equal(await input.inputValue(), '3')
      assert.equal(writes, 0)
      await page.evaluate(() => { window.confirm = () => true })
      await toggle.click()
      await page.getByText('模块策略已保存。').waitFor()
      assert.equal(writes, 1)
      await page.getByText('合成应用入口', { exact: true }).first().waitFor({ state: 'hidden' })
      await button('MCP').click()
      await page.getByText(/未找到 ear-mcp/).waitFor()
      const mcpDir = join(appRoot, 'release', 'mcp', process.platform + '-' + process.arch, 'ear-mcp')
      await mkdir(mcpDir, { recursive: true })
      // Only exercise configuration display. No subprocess is started by opening this panel.
      await writeFile(join(mcpDir, process.platform === 'win32' ? 'ear-mcp.exe' : 'ear-mcp'), '')
      await button('重新检测').click()
      const template = page.locator('.mcp-card pre')
      await template.waitFor()
      assert.ok((await template.innerText()).includes('[mcp_servers.ear]'))
      await button('Claude Code').click()
      const json = JSON.parse(await template.innerText())
      assert.equal(json.mcpServers.ear.env.EAR_API_URL, origin)
      assert.ok(!JSON.stringify(json).includes(syntheticUserToken))
      await page.reload()
      await page.getByLabel('账号令牌').waitFor()
      const afterReload = await page.evaluate(() => window.ear.runtime(false))
      assert.deepEqual(afterReload, { ok: false, error: 'disconnected' })
    } finally { await app.close() }
  })

test('Electron: unconfigured desktop opens all three inline without showing synthetic records',
  { skip: process.env.EAR_NOTE_TEST_GUI !== '1', timeout: 30_000 }, async () => {
    const appRoot = join(scratch, 'sample-app'), profile = join(scratch, 'sample-profile')
    await stageHiddenApp({ dist, appRoot, origin: null })
    const app = await launchHiddenApp({ appRoot, profile, env: clientEnv() })
    try {
      const page = await app.firstWindow()
      page.setDefaultTimeout(6000)
      const sidebar = page.locator('.sidebar-apps')
      await page.getByRole('button', { name: '应用工作台', exact: true }).click()
      await page.locator('#sample-apps').waitFor()
      assert.equal(await page.locator('.sample-card').count(), 3)
      assert.equal(await page.getByText('独立窗口').count(), 0)
      for (const name of ['待办', '周报', '人物记忆']) {
        const row = sidebar.getByRole('button', { name, exact: true })
        await row.waitFor()
        for (const target of [row, page.locator('.sample-card').filter({ hasText: name })]) {
          await target.click()
          await page.getByRole('heading', { name, exact: true }).waitFor()
          await page.getByText(/尚未配置 EAR 服务地址/).waitFor()
          assert.equal(await row.getAttribute('aria-current'), 'page')
          assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), 1)
          assert.equal(await page.getByText('合成数据').count(), 0)
          await page.getByRole('button', { name: '返回应用工作台' }).click()
        }
      }
    } finally { await app.close() }
  })

test('Electron: all three offline applications remain empty and refuse legacy sample views',
  { skip: process.env.EAR_NOTE_TEST_GUI !== '1', timeout: 50_000 }, async () => {
    const appRoot = join(scratch, 'offline-app'), profile = join(scratch, 'offline-profile')
    await stageHiddenApp({ dist, appRoot, origin: null })
    const app = await launchHiddenApp({ appRoot, profile, env: clientEnv(), offline: true })
    try {
      const page = await app.firstWindow()
      page.setDefaultTimeout(8000)
      await page.locator('#sample-apps').waitFor()
      assert.equal(await page.getByLabel('账号令牌').count(), 0)
      const forbidden = /桌面离线示例|合成数据|示例数据|本机示例|离线预览|模拟登录|发出访谈提纲|访谈提纲|桌面端联调/
      assert.doesNotMatch(await page.locator('body').innerText(), forbidden)
      for (const [id, name] of [['todo', '待办'], ['weekly_report', '周报'], ['person_memory', '人物记忆']]) {
        await page.locator('.sidebar-apps').getByRole('button', { name, exact: true }).click()
        await page.getByRole('heading', { name, exact: true }).waitFor()
        await page.getByText(/暂无可显示的记录/).waitFor()
        assert.doesNotMatch(await page.locator('body').innerText(), forbidden)
        assert.equal(await page.evaluate(id => window.earModules.showView('sample:' + id,
          { x: 5, y: 5, width: 400, height: 300 }), id), false)
        assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].contentView.children.length), 0)
      }
    } finally { await app.close() }
  })
