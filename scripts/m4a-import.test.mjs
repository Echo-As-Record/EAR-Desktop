import assert from 'node:assert/strict'
import { open, mkdtemp, readFile, readdir, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { maxImportBytes } from '../dist/main/m4a-import.js'
import { Recordings } from '../dist/main/recordings.js'

function box(type, ...parts) {
  const header = Buffer.alloc(8)
  header.writeUInt32BE(8 + parts.reduce((size, part) => size + part.length, 0))
  header.write(type, 4, 4)
  return Buffer.concat([header, ...parts])
}

const mp4Seconds = iso => BigInt(Date.parse(iso) / 1000) + 2_082_844_800n

function fixture({ movieTime = 0n, audioTime = 0n, audio = true, version = 0 } = {}) {
  const mvhd = Buffer.alloc(version ? 112 : 100)
  mvhd[0] = version
  if (version) {
    mvhd.writeBigUInt64BE(movieTime, 4)
    mvhd.writeUInt32BE(1000, 20)
    mvhd.writeBigUInt64BE(1234n, 24)
  } else {
    mvhd.writeUInt32BE(Number(movieTime), 4)
    mvhd.writeUInt32BE(1000, 12)
    mvhd.writeUInt32BE(1234, 16)
  }
  const mdhd = Buffer.alloc(24)
  mdhd.writeUInt32BE(Number(audioTime), 4)
  const hdlr = Buffer.alloc(24)
  hdlr.write(audio ? 'soun' : 'vide', 8)
  return Buffer.concat([
    box('ftyp', Buffer.from('M4A \0\0\0\0isom')), box('mdat', Buffer.from([1, 2, 3])),
    box('moov', box('mvhd', mvhd), box('trak', box('mdia', box('mdhd', mdhd), box('hdlr', hdlr)))),
  ])
}

async function withStore(run, request) {
  const scratch = await mkdtemp(join(tmpdir(), 'ear-m4a-test-'))
  const root = join(scratch, 'recordings')
  const origin = request ? 'https://ear.example.test' : null
  try { await run(new Recordings(root, origin, request), scratch, root) }
  finally { await rm(scratch, { recursive: true, force: true, maxRetries: 5 }) }
}

test('imports unchanged bytes, persists separate times, and uses the embedded time for manual upload', async () => {
  const startedAt = '2025-11-20T07:47:50.000Z'
  const bytes = fixture({ audioTime: mp4Seconds(startedAt), movieTime: mp4Seconds('2025-11-22T00:00:00Z') })
  const filename = '示例（2）.M4A'
  let requestCount = 0
  await withStore(async (store, scratch, root) => {
    const source = join(scratch, filename)
    await writeFile(source, bytes)
    const before = Date.now()
    await store.importM4a(source)
    const [saved] = new Recordings(root, null).list().items
    assert.equal(saved.filename, filename)
    assert.equal(saved.startedAt, startedAt)
    assert.equal(saved.timeSource, 'embedded')
    assert.ok(Date.parse(saved.importedAt) >= before && Date.parse(saved.importedAt) <= Date.now())
    assert.equal(saved.state, 'saved')
    assert.equal(saved.durationMs, 1234)
    assert.deepEqual(await readFile(source), bytes)
    assert.deepEqual(await readFile(join(root, saved.id, 'segment_0001.m4a')), bytes)
    assert.equal(requestCount, 0)
    await store.upload(saved.id, 'synthetic')
    assert.equal(requestCount, 1)
    assert.equal(store.list().items[0].state, 'uploaded')
  }, async (url, { body }) => {
    requestCount++
    assert.equal(url.href, 'https://ear.example.test/api/v1/record')
    assert.equal(body.get('timestamp'), startedAt)
    assert.equal(body.get('segment_end_ms'), '1234')
    assert.equal(body.get('file').name, 'segment_0001.m4a')
    assert.deepEqual(Buffer.from(await body.get('file').arrayBuffer()), bytes)
    return Response.json({ ok: true, record_id: 'synthetic' })
  })
})

test('supports 64-bit movie creation time, and marks missing or unusable times as a fallback', async () => {
  await withStore(async (store, scratch) => {
    const time = '2025-10-30T12:30:00.000Z'
    for (const [name, bytes, expected] of [
      ['movie.m4a', fixture({ version: 1, movieTime: mp4Seconds(time) }), time],
      ['missing.m4a', fixture(), undefined],
      ['invalid-time.m4a', fixture({ movieTime: 0xffffffffn, audioTime: mp4Seconds('2039-01-01T00:00:00Z') }), undefined],
    ]) {
      const path = join(scratch, name)
      await writeFile(path, bytes)
      await store.importM4a(path)
      const item = store.list().items.find(row => row.filename === name)
      assert.equal(item.startedAt, expected ?? item.importedAt)
      assert.equal(item.timeSource, expected ? 'embedded' : 'import-time-fallback')
    }
  })
})

test('rejects wrong extension, empty, malformed, video-only, truncated, and oversize files without creating rows', async () => {
  await withStore(async (store, scratch, root) => {
    for (const [name, bytes, error] of [
      ['wrong.mp4', fixture(), /扩展名/],
      ['empty.m4a', Buffer.alloc(0), /非空/],
      ['renamed.m4a', Buffer.from('not audio'), /有效的 M4A/],
      ['video.m4a', fixture({ audio: false }), /有效的 M4A/],
      ['truncated.m4a', fixture().subarray(0, -1), /有效的 M4A/],
      ['oversize.m4a', fixture(), /256 MiB/],
    ]) {
      const path = join(scratch, name)
      await writeFile(path, bytes)
      if (name === 'oversize.m4a') await truncate(path, maxImportBytes + 1)
      await assert.rejects(store.importM4a(path), error)
    }
    assert.deepEqual(store.list().items, [])
    assert.deepEqual(await readdir(root), ['device-id'])
  })
})


test('a real 32 MiB import uses the same upload budget and activation diagnostic', async t => {
  const deadlines = [], identities = []
  const size = 32 * 1024 * 1024
  const startedAt = '2025-11-20T07:47:50.000Z'
  t.mock.method(AbortSignal, 'timeout', ms => {
    deadlines.push(ms)
    return new AbortController().signal
  })
  await withStore(async (store, scratch, root) => {
    const source = join(scratch, 'large-synthetic.m4a')
    const header = fixture({ audioTime: mp4Seconds(startedAt) })
    const free = Buffer.alloc(8)
    free.writeUInt32BE(size - header.length)
    free.write('free', 4)
    const file = await open(source, 'wx')
    try {
      await file.writeFile(Buffer.concat([header, free]))
      await file.truncate(size)
    } finally { await file.close() }
    await store.importM4a(source)
    const [saved] = store.list().items
    assert.equal(identities.length, 0)
    await assert.rejects(store.upload(saved.id, 'synthetic'), /早于上传功能的启用时间/)
    assert.deepEqual(store.list().items, [saved])
    assert.equal((await readFile(join(root, saved.id, 'segment_0001.m4a'))).byteLength, size)
    await store.upload(saved.id, 'synthetic')
    assert.equal(store.list().items[0].recordId, 'synthetic-receipt')
    assert.deepEqual(deadlines, [188_000, 188_000])
    assert.deepEqual(identities, [[saved.id, startedAt, size], [saved.id, startedAt, size]])
  }, async (_url, { body }) => {
    identities.push([body.get('group_id'), body.get('timestamp'), body.get('file').size])
    return identities.length === 1
      ? Response.json({ detail: 'Recording segment starts before native upload activation' }, { status: 400 })
      : Response.json({ ok: true, record_id: 'synthetic-receipt' })
  })
})
