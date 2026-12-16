import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { AutoUpload } from '../dist/main/auto-upload.js'
import { CloudSync } from '../dist/main/cloud-sync.js'
import { archiveDialogue, dialogueParts } from '../dist/main/dialogue-archive.js'
import { mkdir, mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkedRollout, recentClaude, readDialogue, dialogueTarget, evidence, parseDialogue, recentCodex, submitDialogue } from '../dist/main/dialogues.js'

const timestamp = '2026-01-01T10:00:00+08:00'
const jsonl = entries => entries.map(entry => JSON.stringify({ timestamp, ...entry })).join('\n')
const event = (type, message, phase) => ({ type: 'event_msg', payload: { type, message, phase } })
const session = { type: 'session_meta', payload: { id: 'test', cwd: 'private-directory' } }
const question = event('user_message', '整理计划')
const answer = event('agent_message', '周一开会', 'final_answer')
const messages = parseDialogue(jsonl([session, question, answer]), 'codex')

test('recent Codex lookup reads titles and dates independently of message bodies', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-dialogue-index-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const day = join(root, 'sessions', '2026', '01', '01')
  const id = '01950000-0000-7000-8000-000000000001'
  await mkdir(day, { recursive: true })
  await writeFile(join(day, 'rollout-2026-01-01T10-00-00-' + id + '.jsonl'), 'not yet complete')
  await writeFile(join(day, 'other.jsonl'), 'ignore')
  await writeFile(join(root, 'session_index.jsonl'), JSON.stringify({ id, thread_name: '测试', updated_at: timestamp }) + '\n{')
  const recent = await recentCodex(root)
  assert.equal(recent.length, 1)
  assert.equal(recent[0].title, '测试')
})

test('Codex only imports visible events once and keeps stable evidence IDs across append', () => {
  const raw = jsonl([session, question, question, event('agent_message', 'progress', 'commentary'),
    { type: 'response_item', payload: { role: 'user', content: 'injected' } },
    event('agent_reasoning', 'internal'), event('exec_command_end', 'output'), answer])
  assert.deepEqual(parseDialogue(raw, 'codex'), messages)
  assert.deepEqual(parseDialogue(jsonl([session, question]), 'codex'), messages.slice(0, 1))
  assert.deepEqual(messages.map(evidence).map(e => [e.kind, e.text, e.event_start]), [
    ['text', '整理计划', '2026-01-01T02:00:00.000Z'], ['context', '周一开会', '2026-01-01T02:00:00.000Z'],
  ])
  assert.ok(!JSON.stringify(messages).includes('private-directory'))
})

test('Claude excludes tool blocks, thinking, metadata and subagent traffic', () => {
  const user = { type: 'user', message: { role: 'user', content: 'question' } }
  const rows = [user, { ...user, isSidechain: true }, { ...user, isMeta: true },
    { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'thinking', text: 'private' }, { type: 'text', text: 'answer' }, { type: 'tool_use', text: 'args' },
    ] } }, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', text: 'output' }] } }]
  assert.deepEqual(parseDialogue(jsonl(rows), 'claude').map(m => m.text), ['question', 'answer'])
})

test('generic JSON validates time and evidence limits and ignores unsupported roles', () => {
  const item = { timestamp, role: 'user', content: 'question' }
  const parse = overrides => parseDialogue(JSON.stringify({ messages: [{ ...item, ...overrides }] }), 'json')
  assert.equal(parse({})[0].role, 'user')
  for (const invalid of [{ role: 'system' }, { timestamp: '2026-01-01' }, { content: '\0' }, { content: 'a'.repeat(64001) }]) {
    assert.throws(() => parse(invalid))
  }
  assert.throws(() => parseDialogue(jsonl([question]) + '\n{', 'codex'))
})

const env = { EAR_DESKTOP_DIALOGUE_URL: 'https://storage.invalid', EAR_DESKTOP_DIALOGUE_TOKEN: 'test-only',
  EAR_DESKTOP_DIALOGUE_SUBJECT: 'fixture' }
const target = dialogueTarget('fixture', env)
test('only the designated account can send to the configured HTTPS origin', () => {
  assert.equal(dialogueTarget('another', env), null)
  assert.equal(dialogueTarget(undefined, env), null)
  assert.equal(dialogueTarget('fixture', { ...env, EAR_DESKTOP_DIALOGUE_URL: 'http://storage.invalid' }), null)
  assert.equal(target.origin, env.EAR_DESKTOP_DIALOGUE_URL)
})

test('storage receipts, partial failure, cancellation and idempotent retry', async () => {
  const controller = new AbortController()
  const bodies = []
  const request = async (url, options) => {
    assert.equal(url.href, 'https://storage.invalid/v1/source-evidence')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers['X-Ear-Source-Channel'], 'desktop_dialogue')
    assert.equal(options.headers.Authorization, 'Bearer test-only')
    bodies.push(JSON.parse(options.body))
    if (bodies.length === 2) return Response.json({ outcome: 'written' }, { status: 201 })
    const duplicate = bodies.length === 3
    return Response.json({ id: '01950000-0000-7000-8000-000000000001', outcome: duplicate ? 'deduplicated' : 'written' },
      { status: duplicate ? 200 : 201 })
  }
  const first = await submitDialogue(messages, target, controller.signal, request)
  assert.equal(first.accepted, 1)
  assert.ok(first.error)
  assert.deepEqual(await submitDialogue(messages, target, controller.signal, request), { accepted: 2 })
  assert.deepEqual(bodies, [...messages, ...messages].map(evidence))
  controller.abort()
  assert.equal((await submitDialogue(messages, target, controller.signal, request)).accepted, 0)
  assert.equal(bodies.length, 4)
})

test('modern Codex events exclude background, commentary and mirrors, including live appends', async t => {
  const item = (type, text, phase) => ({ type: 'event_msg', payload: { type: 'item_completed',
    item: { type, phase, content: [{ type: type === 'UserMessage' ? 'text' : 'Text', text }] } } })
  const rows = [session, item('UserMessage', '整理计划'), question, item('AgentMessage', 'private', 'commentary'),
    item('Reasoning', 'private'), item('AgentMessage', '周一开会', 'final_answer'), answer]
  assert.deepEqual(parseDialogue(jsonl(rows), 'codex'), messages)
  assert.throws(() => parseDialogue(jsonl([{ type: 'session_meta', payload: { source: { subagent: {} } } }, answer]), 'codex'))
  const root = await mkdtemp(join(tmpdir(), 'ear-claude-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'projects', 'flat')
  await mkdir(dir, { recursive: true })
  const file = join(dir, '01950000-0000-7000-8000-000000000001.jsonl')
  await writeFile(file, jsonl([{ type: 'user', message: { role: 'user', content: '看房时间' } }]) + '\n{')
  await writeFile(join(dir, 'agent-ignored.jsonl'), '{}')
  const list = await recentClaude(root)
  assert.equal(list.length, 1)
  assert.equal((await readDialogue(await checkedRollout(root, list[0].file, 'claude'), 'claude'))[0].text, '看房时间')
  await writeFile(join(root, 'outside.jsonl'), '{}')
  await assert.rejects(checkedRollout(root, join(root, 'outside.jsonl'), 'claude'))
})

test('current account gateway checks authorization for every message and never forwards a channel selector', async () => {
  let calls = 0
  const gateway = { origin: 'https://ear.invalid', subject: 'user', authorization: () => calls ? null : 'Bearer fixture' }
  const reply = await submitDialogue(messages, gateway, new AbortController().signal, async (url, options) => {
    calls++
    assert.equal(url.href, gateway.origin + '/v1/desktop-dialogues')
    assert.equal(options.headers.Origin, gateway.origin)
    assert.equal(options.headers.Authorization, 'Bearer fixture')
    assert.equal(options.headers['X-Ear-Source-Channel'], undefined)
    return Response.json({ id: '01950000-0000-7000-8000-000000000001', outcome: 'written' }, { status: 201 })
  })
  assert.equal(calls, 1)
  assert.equal(reply.accepted, 1)
  assert.ok(reply.error)
})

test('EarLink Context is stable gzip JSONL and contains only selected evidence', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'ear-link-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const id = randomUUID()
  const calls = []
  const send = async (path, args) => {
    const bytes = await readFile(path)
    calls.push({ bytes, args })
    return { id, state: 'dispatched', duplicate: calls.length > 1 }
  }
  const post = () => archiveDialogue(profile, messages.slice(0, 1), new AbortController().signal, send)
  const first = await post(), second = await post()
  assert.equal(first.accepted, 1)
  assert.equal(second.duplicates, 1)
  assert.deepEqual(first.receipts, [id])
  assert.deepEqual(calls[0], calls[1])
  const { bytes, args: { material, attachment } } = calls[0]
  const hash = createHash('sha256').update(bytes).digest('hex')
  assert.equal(attachment.sha256, hash)
  assert.equal(attachment.size, bytes.length)
  assert.equal(attachment.name, 'ai-' + hash + '.jsonl.gz')
  assert.equal(material.kind, 'recording_context')
  assert.equal(material.media_type, 'application/gzip')
  assert.equal(material.material_id, 'ai-' + hash)
  const raw = gunzipSync(bytes).toString()
  assert.ok(raw.endsWith('\n'))
  assert.deepEqual(JSON.parse(raw), { type: 'ai_dialogue', version: 1, source: 'codex', role: 'user', ...evidence(messages[0]) })
  assert.deepEqual(await readdir(profile), [])
})

test('EarLink enforces expanded limits, counts only acknowledged prefix and clears failed attachments', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'ear-link-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const batch = Array.from({ length: 90 }, (_, i) => ({ ...messages[0], id: 'claude:' + i, text: '好'.repeat(64000) }))
  const parts = [...dialogueParts(batch)]
  assert.equal(parts.length, 2)
  assert.ok(parts.every(p => p.data.length <= 16 << 20))
  assert.throws(() => [...dialogueParts([{ ...messages[0], text: '\u0001'.repeat(64000) }])], /line_too_long/)
  let n = 0
  const result = await archiveDialogue(profile, batch, new AbortController().signal, async () => {
    if (++n === 2) throw Error('offline')
    return { id: randomUUID(), state: 'dispatched', duplicate: false }
  })
  assert.equal(result.accepted, parts[0].count)
  assert.ok(result.error)
  assert.deepEqual(await readdir(profile), [])
})

test('EarLink does not count a stream ACK, invalid receipt, conflict or cancellation', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'ear-link-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const ctrl = new AbortController()
  for (const reply of [{ ok: true }, { id: randomUUID(), state: 'accepted', duplicate: false },
    { id: 'invalid', state: 'dispatched', duplicate: true }, { error: 'conflict' }, { error: 'forbidden' },
    { id: randomUUID(), state: 'rejected', duplicate: false }]) {
    const result = await archiveDialogue(profile, messages, ctrl.signal, async () => reply)
    assert.equal(result.accepted, 0)
    assert.ok(result.error)
  }
  ctrl.abort()
  let sent = false
  const result = await archiveDialogue(profile, messages, ctrl.signal, async () => { sent = true })
  assert.equal(result.accepted, 0)
  assert.equal(sent, false)
  assert.deepEqual(await readdir(profile), [])
})

test('outbound chat uses enrolled desktop peer, revalidates each send and isolates accounts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-link-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const endpoint = 'b'.repeat(64), deviceId = 'desktop_' + 'a'.repeat(32)
  let valid = true, sends = 0
  const api = { origin: 'https://ear.invalid', account: 'alice',
    pairDesktop: async () => ({ ok: true, value: { deviceId, invite: 'only-for-pair' } }),
    checkDevice: async (who, id) => ({ ok: true, value: valid && who === endpoint && id === deviceId }) }
  const helper = async req => {
    if (req.op === 'identity') return { endpoint }
    if (req.op === 'pair') return { id: 'e'.repeat(64), relay: 'https://relay.invalid', relay_quic_port: 4567 }
    assert.equal(req.peer.relay, 'https://relay.invalid')
    assert.equal(req.peer.relay_quic_port, 4567)
    assert.equal(req.endpoint, endpoint)
    assert.ok(!('token' in req) && !('invite' in req))
    sends++
    return { id: randomUUID(), state: 'dispatched', duplicate: false }
  }
  const signal = new AbortController().signal
  const a = new CloudSync(root, api, {}, helper)
  assert.equal((await a.archive(messages, signal)).accepted, 0)
  await a.pair()
  a.close()
  const b = new CloudSync(root, { ...api, account: 'bob' }, {}, helper)
  assert.equal((await b.archive(messages, signal)).accepted, 0)
  b.close()
  const resumed = new CloudSync(root, api, {}, helper)
  assert.equal((await resumed.archive(messages, signal)).accepted, 2)
  valid = false
  assert.equal((await resumed.archive(messages, signal)).accepted, 0)
  assert.ok(resumed.status().revoked)
  assert.equal(sends, 1)
  resumed.close()
})

test('pending relay approval shows the same public endpoint after restart, never saves an invite', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-pending-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const endpoint = 'c'.repeat(64)
  const api = { origin: 'https://ear.invalid', account: 'alice',
    pairDesktop: async () => ({ ok: true, value: { deviceId: 'desktop_' + 'f'.repeat(32), invite: 'private' } }) }
  let admitted = false
  const helper = async req => req.op === 'identity' ? { endpoint }
    : admitted ? { id: 'a'.repeat(64) } : { error: 'relay_pending' }
  const a = new CloudSync(root, api, {}, helper)
  await assert.rejects(a.pair(), /中继/)
  a.close()
  const [folder] = await readdir(root)
  const saved = await readFile(join(root, folder, 'queue.json'), 'utf8')
  assert.ok(!saved.includes('private'))
  const b = new CloudSync(root, api, {}, helper)
  assert.equal(b.relayPending, true)
  assert.equal(b.uploadEndpoint, endpoint)
  assert.equal(b.status().paired, false)
  admitted = true
  await b.pair()
  assert.equal(b.relayPending, false)
  assert.ok(b.status().paired)
  b.close()
})

test('opt-in, offline retry after append, restart, source isolation and disable', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ear-auto-'))
  const folder = join(root, 'sessions', '2026', '01', '05')
  await mkdir(folder, { recursive: true })
  const file = join(folder, 'rollout-2026-01-05T10-00-00-' + randomUUID() + '_' + randomUUID() + '.jsonl')
  const oldHome = process.env.CODEX_HOME
  process.env.CODEX_HOME = root
  t.after(async () => {
    if (oldHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = oldHome
    await rm(root, { recursive: true, force: true })
  })
  const attempts = []
  let ready = true
  const open = () => new AutoUpload(root, async messages => {
    attempts.push(messages.map(m => m.text))
    if (attempts.length === 1) return { accepted: 0, error: 'offline' }
    return { accepted: messages.length, receipts: [randomUUID()] }
  }, () => ready, () => {}, 60000)
  const lines = [{ ...question, timestamp: '2020-01-01T00:00:00Z' }]
  await writeFile(file, jsonl(lines))
  const append = async text => {
    await new Promise(resolve => setTimeout(resolve, 25))
    lines.push({ ...event('user_message', text), timestamp: new Date().toISOString() })
    await writeFile(file, jsonl(lines))
  }
  const a = open()
  assert.deepEqual(a.settings().enabled, { codex: false, claude: false, microphone: false })
  await a.scan()
  a.change('codex', true)
  await append('only-first')
  await a.scan()
  a.close()
  const b = open()
  t.after(() => b.close())
  await append('only-second')
  ready = false
  await b.scan()
  assert.deepEqual(attempts, [['only-first']])
  ready = true
  await b.scan()
  await b.scan()
  await b.scan()
  assert.deepEqual(attempts, [['only-first'], ['only-first'], ['only-second']])
  assert.ok(b.settings().latest.codex.receipt)
  assert.ok(!(await readFile(join(root, 'auto-upload.json'), 'utf8')).includes('only-'))
  b.change('codex', false)
  await append('never-forward')
  await b.scan()
  assert.equal(attempts.length, 3)
})

test('turning off a source cancels a live send and persists the disabled state', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ear-claude-auto-'))
  const folder = join(dir, 'projects', 'project')
  await mkdir(folder, { recursive: true })
  const prev = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = dir
  t.after(async () => {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = prev
    await rm(dir, { recursive: true, force: true })
  })
  let aborted = false
  const sync = new AutoUpload(dir, async (messages, signal) => {
    assert.equal(messages.length, 1)
    sync.change('claude', false)
    aborted = signal.aborted
    return { accepted: 0 }
  }, () => true, () => {})
  sync.change('claude', true)
  await new Promise(resolve => setTimeout(resolve, 20))
  await writeFile(join(folder, randomUUID() + '.jsonl'), JSON.stringify({
    type: 'assistant', timestamp: new Date().toISOString(), message: { role: 'assistant', content: 'hello' },
  }))
  await sync.scan()
  assert.ok(aborted)
  sync.close()
  const next = new AutoUpload(dir, async () => assert.fail(), () => true, () => {})
  assert.equal(next.enabled('claude'), false)
  next.close()
})

test('outbound evidence redacts credentials before both transports', () => {
  const original = '说明\nToken：\nshortValue\n' + 'g'.repeat(43) +
    '\n-----BEGIN PRIVATE KEY-----\nprivate\n-----END PRIVATE KEY-----\n结束'
  const entry = { ...messages[0], text: original }
  const value = evidence(entry)
  assert.equal(entry.text, original)
  assert.equal(value.source_id, entry.id)
  assert.match(value.text, /^说明/)
  assert.match(value.text, /结束$/)
  assert.doesNotMatch(value.text, /shortValue|gggg|private/i)
})

test('archive receipt is separate from activity analysis and publication after restart', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ear-stage-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  let phase = 'waiting'
  const observed = []
  const open = () => new AutoUpload(dir, async () => assert.fail(), () => false,
    (_, info) => observed.push(info.message), 60000, async at => {
      assert.equal(at, messages[0].at)
      return phase
    })
  const a = open()
  a.manual('codex', messages, { accepted: messages.length, receipts: [randomUUID()] })
  a.close()
  const b = open()
  t.after(() => b.close())
  await b.scan()
  assert.equal(observed.length, 1)
  phase = 'analyzing'
  await b.scan()
  phase = 'complete'
  await b.scan()
  await b.scan()
  assert.equal(observed.length, 3)
  assert.match(observed[0], /归档/)
  assert.match(observed[1], /分析中/)
  assert.match(observed[2], /已生成/)
})
