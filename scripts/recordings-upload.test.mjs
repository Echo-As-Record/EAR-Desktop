import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as syncFs from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, truncate, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Recordings } from '../dist/main/recordings.js'

const id = '00000000-0000-4000-8000-000000000001'
const row = { id, startedAt: '2026-01-01T00:00:00Z', durationMs: 1000, state: 'saved' }
const pending = { ...row, state: 'upload-unconfirmed' }
const audio = 'synthetic upload bytes'
const MiB = 1024 * 1024

async function fixture(t, request) {
  const root = await mkdtemp(join(tmpdir(), 'ear-upload-test-'))
  const directory = join(root, id)
  const attachment = join(directory, 'segment_0001.m4a')
  const metadata = join(directory, 'recording.json')
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(directory)
  await writeFile(attachment, audio)
  await writeFile(metadata, JSON.stringify(row))
  const reopen = (send = request) => new Recordings(root, 'https://upload.example.test', send)
  return { store: reopen(), reopen, root, directory, attachment, metadata }
}

const receipt = () => Response.json({ ok: true, record_id: 'synthetic-receipt' })
const upload = store => store.upload(id, 'synthetic-test-token')
const activationDetail = 'Recording segment starts before native upload activation'
const genericBadRequest = /HTTP 400.*未能确认.*请勿重复上传/

test('upload deadline grows with actual attachment bytes and has a ceiling', async t => {
  const deadlines = []
  t.mock.method(AbortSignal, 'timeout', ms => {
    deadlines.push(ms)
    return new AbortController().signal
  })
  // Stop before reading the attachment; truncate creates fixtures without building large buffers.
  for (const bytes of [undefined, 32 * MiB, 256 * MiB, 300 * MiB]) {
    const { store, attachment } = await fixture(t, async () => new Response(null, { status: 413 }))
    if (bytes !== undefined) await truncate(attachment, bytes)
    await assert.rejects(upload(store), /413/)
  }
  assert.deepEqual(deadlines, [120_000, 188_000, 1_084_000, 1_200_000])
})

test('deadline covers both request and receipt; restart and repeat clicks cannot resend', async t => {
  let controller
  t.mock.method(AbortSignal, 'timeout', () => {
    controller = new AbortController()
    return controller.signal
  })
  for (const duringReceipt of [false, true]) {
    let commits = 0
    const { store, reopen, attachment } = await fixture(t, async (_url, { redirect, signal }) => {
      assert.equal(redirect, 'manual')
      assert.equal(signal, controller.signal)
      commits++ // synthetic endpoint committed before client deadline
      function expire() {
        controller.abort(new DOMException('synthetic deadline', 'TimeoutError'))
        signal.throwIfAborted()
      }
      if (duringReceipt) return { ok: true, json: async () => expire() }
      expire()
    })
    await assert.rejects(upload(store), /超时.*未能确认/)
    await assert.rejects(upload(reopen()), /请勿重复上传/)
    assert.deepEqual(store.list().items, [pending])
    assert.equal(commits, 1)
    assert.equal(await readFile(attachment, 'utf8'), audio)
  }
})

test('generic HTTP errors remain unknown even if canceling the response body fails', async t => {
  for (const status of [307, 401, 403, 404, 408, 409, 413, 422, 429, 503, 504]) {
    const { store } = await fixture(t, async () => new Response(new ReadableStream({
      cancel() { throw new Error('synthetic private response detail') },
    }), { status }))
    await assert.rejects(upload(store), new RegExp('HTTP ' + status + '.*未能确认'))
    assert.deepEqual(store.list().items, [pending])
  }
})

test('exact activation detail in a streamed 400 is localized and the recording stays saved', async t => {
  let attempts = 0
  const { store, attachment } = await fixture(t, async () => {
    if (++attempts > 1) return receipt()
    const bytes = new TextEncoder().encode(JSON.stringify({ detail: activationDetail }))
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 20))
        controller.enqueue(bytes.subarray(20))
        controller.close()
      },
    }), { status: 400, headers: { 'Content-Type': 'application/json' } })
  })
  await assert.rejects(upload(store), {
    message: '这段录音的开始时间早于上传功能的启用时间，无法上传。录音已保留在本机（HTTP 400）。',
  })
  assert.deepEqual(store.list().items, [row])
  assert.equal(await readFile(attachment, 'utf8'), audio)
  await upload(store)
  assert.deepEqual(store.list().items, [{ ...row, state: 'uploaded', recordId: 'synthetic-receipt' }])
})

test('only the exact activation refusal allows retry', async t => {
  for (const body of [null, activationDetail, JSON.stringify(activationDetail),
    JSON.stringify({ detail: [activationDetail] }),
    JSON.stringify({ detail: activationDetail + ' synthetic private detail' }),
    JSON.stringify({ nested: { detail: activationDetail } }),
    JSON.stringify({ detail: activationDetail }) + '<invalid>',
    JSON.stringify({ detail: 'synthetic private detail' }),
  ]) {
    const { store } = await fixture(t, async () => new Response(body, { status: 400 }))
    await assert.rejects(upload(store), genericBadRequest)
    assert.deepEqual(store.list().items, [pending])
  }
  const fault = await fixture(t, async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('synthetic private read error')) },
  }), { status: 400 }))
  await assert.rejects(upload(fault.store), genericBadRequest)
  const mismatched = await fixture(t, async () => Response.json({ detail: activationDetail }, { status: 422 }))
  await assert.rejects(upload(mismatched.store), /HTTP 422.*未能确认/)
})

test('only the exact authentication refusal allows retry with the same segment', async t => {
  const invalidToken = { detail: 'Invalid bearer token' }
  const headers = { 'WWW-Authenticate': 'Bearer' }
  for (const refusal of [
    Response.json(invalidToken, { status: 401 }),
    Response.json({ detail: 'Other rejection' }, { status: 401, headers }),
    Response.json(invalidToken, { status: 403, headers }),
  ]) {
    const { store } = await fixture(t, async () => refusal)
    await assert.rejects(upload(store), /未能确认.*请勿重复上传/)
    assert.deepEqual(store.list().items, [pending])
  }
  const sends = []
  const { store, reopen } = await fixture(t, async (_url, request) => {
    const { body, headers: requestHeaders } = request
    sends.push([body.get('group_id'), body.get('timestamp'), body.get('segment_meta'), await body.get('file').text()])
    return requestHeaders.Authorization === 'Bearer corrected-token'
      ? receipt() : Response.json(invalidToken, { status: 401, headers })
  })
  await assert.rejects(upload(store), /本次未受理.*更正令牌后重试/)
  assert.deepEqual(reopen().list().items, [row])
  await reopen().upload(id, 'corrected-token')
  assert.equal(sends.length, 2)
  assert.deepEqual(sends[0], sends[1])
  assert.equal(reopen().list().items[0].state, 'uploaded')
})

test('oversized and stalled 400 bodies are canceled without leaking details or waiting for cleanup', { timeout: 5000 }, async t => {
  let cancels = 0
  const cancel = () => {
    cancels++
    return new Promise(() => {})
  }
  const valid = JSON.stringify({ detail: activationDetail })
  const oversized = await fixture(t, async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(valid))
      controller.enqueue(new TextEncoder().encode(' '.repeat(8 * 1024)))
    },
    cancel,
  }), { status: 400 }))
  await assert.rejects(upload(oversized.store), genericBadRequest)
  assert.equal(cancels, 1)

  const stalled = await fixture(t, async () => new Response(new ReadableStream({ cancel }), { status: 400 }))
  await assert.rejects(upload(stalled.store), genericBadRequest)
  assert.equal(cancels, 2)
})

test('pre-connect failures and local attachment failures retain manual retry', async t => {
  let respond
  const { store, attachment } = await fixture(t, async () => respond())
  const fail = code => { throw new TypeError('synthetic private request detail', { cause: { code } }) }
  for (const [code, message] of [
    ['UND_ERR_CONNECT_TIMEOUT', /连接.*超时/], ['ENOTFOUND', /解析/],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', /证书/], ['ECONNREFUSED', /拒绝连接/],
  ]) {
    respond = () => fail(code)
    await assert.rejects(upload(store), message)
    assert.deepEqual(store.list().items, [row])
  }
  await unlink(attachment)
  await assert.rejects(upload(store), /读取本机录音/)
  assert.deepEqual(store.list().items, [row])
  await writeFile(attachment, audio)
  respond = receipt
  await upload(store)
  assert.equal(store.list().items[0].state, 'uploaded')
})

test('socket reset and missing, invalid or disconnected receipts never imply success', async t => {
  const fail = code => { throw new TypeError('synthetic', { cause: { code } }) }
  for (const request of [
    () => fail('UND_ERR_SOCKET'), () => fail('ETIMEDOUT'), () => fail('ERR_SSL_UNEXPECTED_EOF_WHILE_READING'),
    () => ({ ok: true, json: async () => fail('ENOTFOUND') }),
    ...['invalid JSON', '{}', '{"ok":true,"record_id":" "}'].map(body => () => new Response(body)),
  ]) {
    const { store, reopen } = await fixture(t, async () => request())
    await assert.rejects(upload(store), /未能确认/)
    assert.deepEqual(store.list().items, [pending])
    await assert.rejects(upload(reopen(() => assert.fail('duplicate POST'))), /请勿重复上传/)
  }
})

test('legacy saved, incomplete and uploaded rows are read without rewriting or inventing receipts', async t => {
  for (const state of ['saved', 'incomplete', 'uploaded']) {
    const { reopen, metadata, directory } = await fixture(t)
    const old = { ...row, state, ...(state === 'uploaded' ? { recordId: 'old-receipt' } : {}) }
    await writeFile(metadata, JSON.stringify(old, null, 2))
    await writeFile(join(directory, 'recording.tmp'), JSON.stringify({ ...row, state: 'uploaded', recordId: 'uncommitted' }))
    const store = reopen(() => assert.fail('unexpected POST'))
    assert.deepEqual(store.list().items, [old])
    assert.equal(await readFile(metadata, 'utf8'), JSON.stringify(old, null, 2))
    if (state === 'incomplete') await assert.rejects(upload(store), /无法上传/)
    if (state === 'uploaded') await upload(store)
  }
})

test('process exit after validating a successful response preserves the pre-POST marker', async t => {
  const { root, reopen, attachment } = await fixture(t)
  const module = new URL('../dist/main/recordings.js', import.meta.url)
  const result = spawnSync(process.execPath, ['--input-type=module', '-e',
    'const {Recordings}=await import(process.argv[1]); const store=new Recordings(process.argv[2],"https://upload.example.test",async()=>Response.json({ok:true,record_id:"synthetic-receipt"})); const save=store.save.bind(store); store.save=row=>{if(row.state==="uploaded")process.exit(42);save(row)};await store.upload(process.argv[3],"synthetic");',
    module.href, root, id], { encoding: 'utf8', timeout: 10_000 })
  assert.equal(result.status, 42, result.stderr)
  const restarted = reopen(() => assert.fail('duplicate POST'))
  assert.deepEqual(restarted.list().items, [pending])
  await assert.rejects(upload(restarted), /请勿重复上传/)
  assert.equal(await readFile(attachment, 'utf8'), audio)
})

test('failed atomic replacement sends nothing for the marker and keeps pending for the receipt', async t => {
  for (const failAt of ['upload-unconfirmed', 'uploaded']) {
    let posts = 0
    const { store, metadata } = await fixture(t, async () => { posts++; return receipt() })
    const save = store.save.bind(store)
    store.save = next => {
      if (next.state !== failAt) return save(next)
      // Force a real replace failure at the selected transition.
      const fs = syncFs
      const backup = metadata + '.test-backup'
      fs.renameSync(metadata, backup)
      fs.mkdirSync(metadata)
      try { save(next) } finally { fs.rmdirSync(metadata); fs.renameSync(backup, metadata) }
    }
    await assert.rejects(upload(store), failAt === 'uploaded' ? /回执未能保存/ : /本次未发送/)
    assert.equal(posts, failAt === 'uploaded' ? 1 : 0)
    assert.deepEqual(store.list().items, [failAt === 'uploaded' ? pending : row])
  }
})

test('parallel clicks issue one POST, after the marker is already visible on disk', async t => {
  let posts = 0
  const { store, metadata } = await fixture(t, async () => {
    posts++
    assert.deepEqual(JSON.parse(await readFile(metadata, 'utf8')), pending)
    return receipt()
  })
  const [first, duplicate] = await Promise.allSettled([upload(store), upload(store)])
  assert.equal(first.status, 'fulfilled')
  assert.match(duplicate.reason.message, /正在上传/)
  assert.equal(posts, 1)
})
