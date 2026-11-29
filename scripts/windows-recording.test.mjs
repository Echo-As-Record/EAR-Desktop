import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Recordings } from '../dist/main/recordings.js'

test('Windows records AAC M4A and retries upload with the same identity', async () => {
  assert.equal(process.platform, 'win32')
  const scratch = await mkdtemp(join(tmpdir(), 'ear-win-recording-'))
  const requests = []
  try {
    const store = new Recordings(scratch, 'https://ear.example.test', async (url, request) => {
      assert.equal(url.href, 'https://ear.example.test/api/v1/record')
      assert.equal(request.headers['X-Device-Id'], store.deviceId)
      const form = request.body
      assert.equal(form.get('type'), 'richVoice')
      const attachment = form.get('file')
      assert.equal(attachment.type, 'audio/mp4')
      assert.equal(attachment.name, 'segment_0001.m4a')
      requests.push({
        group: form.get('group_id'), timestamp: form.get('timestamp'),
        meta: form.get('segment_meta'), audio: Buffer.from(await attachment.arrayBuffer()),
      })
      return requests.length === 1
        ? new Response(null, { status: 401 })
        : Response.json({ ok: true, record_id: 'synthetic-receipt' })
    })
    assert.equal(store.list().available, true, 'Set EAR_DESKTOP_FFMPEG_PATH or add FFmpeg to PATH')
    const samples = new Int16Array(16_000)
    for (let i = 0; i < samples.length; i++) samples[i] = Math.round(10_000 * Math.sin(i * Math.PI * 440 / 8_000))
    store.start(1)
    store.append(1, samples.buffer)
    await store.finish(1)
    const [saved] = store.list().items
    assert.equal(saved.state, 'saved')
    assert.equal(saved.durationMs, 1000)
    const directory = join(scratch, saved.id)
    assert.deepEqual((await readdir(directory)).sort(), ['recording.json', 'segment_0001.m4a'])
    const audioPath = join(directory, 'segment_0001.m4a')
    const bytes = await readFile(audioPath)
    assert.equal(bytes.toString('ascii', 4, 8), 'ftyp')
    const decoder = process.env.EAR_DESKTOP_FFMPEG_PATH?.trim() || 'ffmpeg'
    const decoded = execFileSync(decoder, ['-v', 'error', '-i', audioPath, '-f', 's16le', 'pipe:1'], { windowsHide: true })
    assert.ok(decoded.length >= samples.byteLength, 'AAC must decode to at least one second of 16 kHz mono PCM')
    await assert.rejects(store.upload(saved.id, 'synthetic'), /上传令牌/)
    assert.equal(store.list().items[0].state, 'saved')
    await store.upload(saved.id, 'synthetic')
    assert.equal(store.list().items[0].recordId, 'synthetic-receipt')
    assert.deepEqual(requests[0], requests[1])
    assert.deepEqual(requests[0].audio, bytes)
    await store.upload(saved.id, 'synthetic')
    assert.equal(requests.length, 2)
  } finally {
    // scratch is the unique directory created by mkdtemp above.
    await rm(scratch, { recursive: true, force: true, maxRetries: 5 })
  }
})
