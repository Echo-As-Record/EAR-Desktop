import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rmdir, truncate, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Recordings } from '../dist/main/recordings.js'

const id = '00000000-0000-4000-8000-000000000001'
const row = { id, startedAt: '2026-01-01T00:00:00Z', durationMs: 1000, state: 'saved' }
const audio = 'synthetic upload bytes'
const MiB = 1024 * 1024

async function fixture(t, request) {
  const root = await mkdtemp(join(tmpdir(), 'ear-upload-test-'))
  const directory = join(root, id)
  const attachment = join(directory, 'segment_0001.m4a')
  const metadata = join(directory, 'recording.json')
  t.after(async () => {
    for (const file of [attachment, metadata, join(directory, 'recording.tmp'), join(root, 'device-id')]) {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
    }
    await rmdir(directory)
    await rmdir(root)
  })
  await mkdir(directory)
  await writeFile(attachment, audio)
  await writeFile(metadata, JSON.stringify(row))
  return { store: new Recordings(root, 'https://upload.example.test', request), attachment }
}

const receipt = () => Response.json({ ok: true, record_id: 'synthetic-receipt' })
const upload = store => store.upload(id, 'synthetic-test-token')
const activationDetail = 'Recording segment starts before native upload activation'
const genericBadRequest = { message: '接收服务拒绝上传（HTTP 400），录音已保留。' }

test('upload deadline grows with actual attachment bytes and has a ceiling', async t => {
  const deadlines = []
  t.mock.method(AbortSignal, 'timeout', ms => {
    deadlines.push(ms)
    return new AbortController().signal
  })
  // Stop before reading the attachment; truncate creates fixtures without building large buffers.
  const { store, attachment } = await fixture(t, async () => new Response(null, { status: 413 }))
  for (const bytes of [undefined, 32 * MiB, 256 * MiB, 300 * MiB]) {
    if (bytes !== undefined) await truncate(attachment, bytes)
    await assert.rejects(upload(store), /413/)
  }
  assert.deepEqual(deadlines, [120_000, 188_000, 1_084_000, 1_200_000])
})

test('deadline covers both request and receipt, preserves audio, and allows a manual retry', async t => {
  let controller
  t.mock.method(AbortSignal, 'timeout', () => {
    controller = new AbortController()
    return controller.signal
  })
  const identities = []
  const { store, attachment } = await fixture(t, async (_url, { body, redirect, signal }) => {
    assert.equal(redirect, 'manual')
    assert.equal(signal, controller.signal)
    identities.push([body.get('group_id'), body.get('timestamp'), body.get('segment_meta')])
    function expire() {
      controller.abort(new DOMException('synthetic deadline', 'TimeoutError'))
      signal.throwIfAborted()
    }
    if (identities.length === 1) expire()
    if (identities.length === 2) return { ok: true, json: async () => expire() }
    return receipt()
  })
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(upload(store), /上传超时/)
    assert.deepEqual(store.list().items, [row])
    assert.equal(await readFile(attachment, 'utf8'), audio)
  }
  await upload(store)
  assert.deepEqual(store.list().items, [{ ...row, state: 'uploaded', recordId: 'synthetic-receipt' }])
  assert.deepEqual(identities, [identities[0], identities[0], identities[0]])
  assert.equal(identities[0][0], id)
})

test('HTTP status determines the message even if canceling the error body fails', async t => {
  let status
  const { store } = await fixture(t, async () => new Response(new ReadableStream({
    cancel() { throw new Error('synthetic private response detail') },
  }), { status }))
  for (const [code, message] of [
    [307, /重定向.*307/], [401, /上传令牌/], [403, /上传令牌/], [404, /上传地址.*404/],
    [408, /服务.*超时.*408/], [413, /文件.*大小.*413/], [429, /频繁.*429/],
    [504, /服务.*超时.*504/], [503, /服务.*暂时.*503/], [422, /拒绝.*422/],
  ]) {
    status = code
    await assert.rejects(upload(store), message)
    assert.deepEqual(store.list().items, [row])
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

test('other 400 bodies are generic and other HTTP statuses keep their original messages', async t => {
  let respond
  const { store } = await fixture(t, async () => respond())
  for (const body of [null, activationDetail, JSON.stringify(activationDetail),
    JSON.stringify({ detail: [activationDetail] }),
    JSON.stringify({ detail: activationDetail + ' synthetic private detail' }),
    JSON.stringify({ nested: { detail: activationDetail } }),
    JSON.stringify({ detail: activationDetail }) + '<invalid>',
    JSON.stringify({ detail: 'synthetic private detail' }),
  ]) {
    respond = () => new Response(body, { status: 400 })
    await assert.rejects(upload(store), genericBadRequest)
  }
  respond = () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('synthetic private read error')) },
  }), { status: 400 })
  await assert.rejects(upload(store), genericBadRequest)
  respond = () => Response.json({ detail: activationDetail }, { status: 422 })
  await assert.rejects(upload(store), { message: '接收服务拒绝上传（HTTP 422），录音已保留。' })
})

test('oversized and stalled 400 bodies are canceled without leaking details or waiting for cleanup', { timeout: 5000 }, async t => {
  let respond
  const { store } = await fixture(t, async () => respond())
  let cancels = 0
  const cancel = () => {
    cancels++
    return new Promise(() => {})
  }
  const valid = JSON.stringify({ detail: activationDetail })
  respond = () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(valid))
      controller.enqueue(new TextEncoder().encode(' '.repeat(8 * 1024)))
    },
    cancel,
  }), { status: 400 })
  await assert.rejects(upload(store), genericBadRequest)
  assert.equal(cancels, 1)

  respond = () => new Response(new ReadableStream({ cancel }), { status: 400 })
  await assert.rejects(upload(store), genericBadRequest)
  assert.equal(cancels, 2)
})

test('transport diagnostics and invalid receipts use safe, distinct messages', async t => {
  let respond
  const { store, attachment } = await fixture(t, async () => respond())
  const fail = code => { throw new TypeError('synthetic private request detail', { cause: { code } }) }
  for (const [code, message] of [
    ['UND_ERR_CONNECT_TIMEOUT', /连接.*超时/], ['ENOTFOUND', /解析/],
    ['UNABLE_TO_VERIFY_LEAF_SIGNATURE', /证书/], ['ECONNREFUSED', /拒绝连接/],
    ['UND_ERR_SOCKET', /连接.*中断/], ['UNKNOWN', /网络或代理/],
  ]) {
    respond = () => fail(code)
    await assert.rejects(upload(store), message)
  }
  respond = () => ({ ok: true, json: async () => fail('ECONNRESET') })
  await assert.rejects(upload(store), /连接.*中断/)
  for (const body of ['invalid JSON', '{}', '{"ok":true,"record_id":""}']) {
    respond = () => new Response(body)
    await assert.rejects(upload(store), /无效的回执|未返回有效回执/)
  }
  assert.deepEqual(store.list().items, [row])
  await unlink(attachment)
  await assert.rejects(upload(store), /读取本机录音/)
})
