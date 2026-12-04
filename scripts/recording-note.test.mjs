// Build first; set EAR_NOTE_TEST_DIST to test a staged build. EAR_NOTE_TEST_GUI=1 enables Electron.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
const syntheticUserToken = 's'.repeat(43)
const syntheticAdminToken = 'a'.repeat(43)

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
const automaticRow = {
  id: artifact, data_type: 'artifact', status: 'active', writer: 'extraction',
  root_feedback_id: feedback, depth: 0, request_event_id: null,
  payload: {
    source: 'automatic_upload_recording_note', manual: false,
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
  assert.deepEqual(await session.readAutomaticNote(receipt, artifact), { ok: true, value: automaticRow.payload.body_md })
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

let scratch, cert, key
before(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'ear-recording-note-test-'))
  cert = join(scratch, 'cert.pem')
  key = join(scratch, 'key.pem')
  const cnf = join(scratch, 'openssl.cnf')
  await writeFile(cnf, '[req]\ndistinguished_name = dn\n[dn]\n')
  execFileSync(process.env.EAR_NOTE_TEST_OPENSSL || 'openssl', ['req', '-config', cnf, '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'pipe' })
})
after(async () => {
  // scratch is the absolute, unique directory created under the OS temp directory.
  if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 5 })
})

async function fixture(t) {
  let note = ready
  let processing = { phase: 'transcribing', done: 7, total: 11 }
  let progressFailure = null
  let automaticResult = null
  let detail = automaticRow
  const posts = [], slots = new Map(), requests = [], uploads = []
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, async (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1')
    const send = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
    requests.push([req.method, url.pathname])
    if (req.method === 'GET' && url.pathname === '/v1/me') {
      return req.headers.authorization === 'Bearer ' + syntheticUserToken
        ? send(200, { subject: 'desktop-fixture', role: 'user' }) : send(401, {})
    }
    if (req.method === 'GET' && url.pathname === progressPath) {
      if (req.headers.authorization !== 'Bearer ' + syntheticUserToken) return send(403, { code: 'forbidden' })
      if (progressFailure !== null) return send(progressFailure, {})
      if (automaticResult) return send(200, { ...progress(note), ...automaticResult })
      return send(200, { ...progress(note), processing })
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
    setProgressFailure(value) { progressFailure = value } }
}

const clientEnv = () => ({ ...process.env, NODE_EXTRA_CA_CERTS: cert })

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
  { skip: process.env.EAR_NOTE_TEST_GUI !== '1', timeout: 35_000 }, async t => {
    const api = await fixture(t)
    const require = createRequire(import.meta.url)
    const electron = process.env.EAR_NOTE_TEST_ELECTRON || require('electron')
    const { _electron } = require(process.env.EAR_NOTE_TEST_PLAYWRIGHT || 'playwright')
    const appRoot = join(scratch, 'app'), profile = join(scratch, 'profile')
    await mkdir(profile, { recursive: true })
    await cp(dist, join(appRoot, 'dist'), { recursive: true })
    await writeFile(join(appRoot, 'package.json'), JSON.stringify({ name: 'ear-note-fixture', type: 'module', main: 'dist/main/main.js' }))
    await writeFile(join(appRoot, 'dist/main/ear-cloud.json'), JSON.stringify({ origin: api.origin, ingestOrigin: api.origin }))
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
    const env = clientEnv()
    delete env.ELECTRON_RUN_AS_NODE
    const app = await _electron.launch({ executablePath: electron, args: [appRoot, '--user-data-dir=' + profile], env })
    try {
      await app.evaluate(({ dialog }, path) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
      }, source)
      const page = await app.firstWindow()
      page.setDefaultTimeout(10_000)
      const errors = []
      page.on('pageerror', err => errors.push(err.message))
      await page.getByLabel('普通用户令牌').fill(syntheticUserToken)
      await page.getByRole('button', { name: '使用令牌登录' }).click()
      await page.getByText('采集', { exact: true }).click()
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
      assert.deepEqual(api.requests.slice(-2), [['GET', progressPath], ['GET', artifactPath]])
      await page.getByRole('button', { name: '停止跟踪' }).click()
      assert.equal(await body.count(), 0)
      await page.getByRole('button', { name: '查看处理进度' }).waitFor()
      assert.equal(await refresh.count(), 0)
      api.setProgressFailure(401)
      count = gets()
      await page.getByRole('button', { name: '查看处理进度' }).click()
      await page.clock.runFor(1)
      await page.getByLabel('普通用户令牌').waitFor()
      assert.equal(gets(), count + 1)
      await page.clock.runFor(120_000)
      assert.equal(gets(), count + 1)
      assert.equal(api.posts.length, 1)
      assert.deepEqual(errors, [])
    } finally {
      await app.close()
    }
  })
