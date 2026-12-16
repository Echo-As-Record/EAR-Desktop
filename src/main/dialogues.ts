import { createHash } from 'node:crypto'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import type { DialogueMessage, DialogueSource } from '../shared/dialogues.js'
import { connectionOrigin } from './ear-api.js'

type Row = Record<string, unknown>
function row(value: unknown): Row {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {}
}

function plain(value: unknown, type: string): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value.map(row).filter(block => block.type === type && typeof block.text === 'string')
    .map(block => block.text).join('\n')
}

function digest(values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex')
}

// Only inspect the metadata prefix. Never surface background subagent logs.
async function subagent(file: string) {
  const handle = await open(file, 'r')
  try {
    const prefix = Buffer.alloc(16384)
    const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0)
    return /"source"\s*:\s*\{\s*"subagent"/.test(prefix.toString('utf8', 0, bytesRead).split('\n', 1)[0])
  } finally { await handle.close() }
}
export async function recentCodex(home: string) {
  const root = await realpath(join(home, 'sessions'))
  const titles = new Map<string, { title: string; updated: string }>()
  try {
    const index = await open(join(home, 'session_index.jsonl'), 'r')
    try {
      const bytes = Buffer.alloc(Math.min((await index.stat()).size, 2 * 1024 * 1024))
      const size = (await index.stat()).size
      const { bytesRead } = await index.read(bytes, 0, bytes.length, Math.max(0, size - bytes.length))
      for (const line of bytes.toString('utf8', 0, bytesRead).split('\n')) {
        try {
          const { id, thread_name, updated_at } = row(JSON.parse(line))
          if (typeof id === 'string' && typeof thread_name === 'string' && typeof updated_at === 'string'
              && Number.isFinite(Date.parse(updated_at))) {
            titles.set(id, { title: thread_name.slice(0, 180), updated: new Date(updated_at).toISOString() })
          }
        } catch { /* The index can end mid-write or start mid-line. */ }
      }
    } finally { await index.close() }
  } catch { /* Older installations can still list sessions by date. */ }
  const files = []
  const folders = async (base: string, pattern: RegExp) => (await readdir(base, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && pattern.test(entry.name)).map(entry => join(base, entry.name))
  for (const year of await folders(root, /^\d{4}$/)) {
    for (const month of await folders(year, /^\d{2}$/)) {
      for (const day of await folders(month, /^\d{2}$/)) {
        for (const file of await readdir(day, { withFileTypes: true })) {
          const match = /^rollout-(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d)-([0-9a-f-]{36})(?:_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})?\.jsonl$/i.exec(file.name)
          if (!file.isFile() || !match) continue
          if (await subagent(join(day, file.name)).catch(() => true)) continue
          const metadata = titles.get(match[2])
          const date = match[1].slice(0, 10) + 'T' + match[1].slice(11).replaceAll('-', ':')
          files.push({ file: join(day, file.name), title: metadata?.title || 'Codex · ' + match[2].slice(-8),
            updated: metadata?.updated ?? date })
        }
      }
    }
  }
  return files.sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated))
}

export async function recentClaude(home: string) {
  const root = await realpath(join(home, 'projects'))
  const files = []
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const dir = join(root, project.name)
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9-]{36}\.jsonl$/i.test(entry.name)) continue
      const file = join(dir, entry.name)
      const info = await stat(file).catch(() => null)
      if (!info?.size) continue
      files.push({ file, title: project.name.slice(-60) + ' · ' + entry.name.slice(0, 8), updated: info.mtime.toISOString() })
    }
  }
  return files.sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated))
}

export async function checkedRollout(home: string, file: string, source: 'codex' | 'claude' = 'codex') {
  const root = await realpath(join(home, source === 'codex' ? 'sessions' : 'projects'))
  const path = await realpath(file)
  const local = relative(root, path)
  if (path !== file || isAbsolute(local) || local.startsWith('..')) throw new Error('invalid session')
  return path
}

const limit = 64 * 1024 * 1024
export async function readDialogue(file: string, source: DialogueSource) {
  const handle = await open(file, 'r')
  try {
    const stat = await handle.stat()
    if (source !== 'json' && stat.isFile() && stat.size) {
      const parser = dialogueParser(source)
      const stream = handle.createReadStream({ autoClose: false, end: stat.size - 1, encoding: 'utf8' })
      let tail = ''
      for await (const chunk of stream) {
        const lines = (tail + chunk).split('\n')
        tail = lines.pop()!
        if (tail.length > limit) throw new Error('oversized record')
        for (const line of lines) parser.consume(line)
      }
      // An active session can end halfway through a write.
      if (tail.trim()) {
        try { parser.consume(tail) } catch (e) { if (!(e instanceof SyntaxError)) throw e }
      }
      return parser.finish()
    }
    if (!stat.isFile() || !stat.size || stat.size > limit) throw new Error('invalid file')
    const bytes = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new Error('incomplete file')
      offset += bytesRead
    }
    return parseDialogue(new TextDecoder('utf-8', { fatal: true }).decode(bytes), source)
  } finally { await handle.close() }
}

export function parseDialogue(input: string, source: DialogueSource): DialogueMessage[] {
  const parser = dialogueParser(source)
  for (const line of source === 'json' ? [input] : input.split('\n')) parser.consume(line)
  return parser.finish()
}

function dialogueParser(source: DialogueSource) {
  const messages: DialogueMessage[] = []
  const seen = new Set<string>()
  let session = ''
  function add(role: unknown, text: string, timestamp: unknown, key?: unknown) {
    if (role !== 'user' && role !== 'assistant' || !text.trim()) return
    if (typeof timestamp !== 'string' || !/^\d{4}-\d\d-\d\dT.+(Z|[+-]\d\d:\d\d)$/.test(timestamp)
        || !Number.isFinite(Date.parse(timestamp)) || text.includes('\0') || /[\uD800-\uDFFF]/u.test(text)
        || text.length > 128000 || [...text].length > 64000) throw new Error('invalid message')
    const at = new Date(timestamp).toISOString()
    const id = source + ':' + digest([session, typeof key === 'string' ? key : null, at, role, text])
    if (seen.has(id)) return
    if (messages.length >= 5000) throw new Error('too many messages')
    messages.push({ id, role, text, at })
    seen.add(id)
  }

  let last: { role: string; text: string; at: number; modern: boolean } | undefined
  function consume(input: string) {
    if (!input.trim()) return
    if (source === 'json') {
      const data: unknown = JSON.parse(input)
      const entries = Array.isArray(data) ? data : row(data).messages
      if (!Array.isArray(entries)) throw new Error('missing messages')
      if (typeof row(data).id === 'string') session = String(row(data).id)
      for (const entry of entries.map(row)) {
        add(entry.role, plain(entry.content, 'text'), entry.timestamp, entry.id)
      }
      return
    }
    const record = row(JSON.parse(input))
    if (source === 'codex') {
      const data = row(record.payload)
      if (record.type === 'session_meta') {
        if ('subagent' in row(data.source)) throw new Error('background session')
        if (typeof data.id === 'string') session = data.id
      }
      // response_item can include injected instructions, tools and copies of messages.
      if (record.type !== 'event_msg') return
      const modern = data.type === 'item_completed'
      const item = modern ? row(data.item) : data
      const user = item.type === (modern ? 'UserMessage' : 'user_message')
      if (!user && (item.type !== (modern ? 'AgentMessage' : 'agent_message') || item.phase === 'commentary')) return
      const role = user ? 'user' : 'assistant'
      const text = modern ? plain(item.content, user ? 'text' : 'Text')
        : typeof item.message === 'string' ? item.message : ''
      if (!text.trim() || (user && /^\s*<(?:environment_context|turn_aborted|subagent_notification|permissions instructions|app-context)>/.test(text))) return
      const at = Date.parse(String(record.timestamp))
      if (last && last.modern !== modern && last.role === role && last.text === text && Math.abs(last.at - at) < 2000) return
      add(role, text, record.timestamp, item.id)
      last = { role, text, at, modern }
    } else {
      const message = row(record.message)
      if (record.isSidechain || record.isMeta || record.isCompactSummary || record.type !== message.role) return
      if (typeof record.sessionId === 'string') session = record.sessionId
      const text = plain(message.content, 'text')
      if (/^\s*<(?:local-command-|command-name>|system-reminder>|task-notification>)/.test(text)) return
      add(message.role, text, record.timestamp, record.uuid)
    }
  }
  return { consume, finish() {
    if (!messages.length) throw new Error('no messages')
    return messages
  } }
}

// Only redact the outbound projection. Keep original local identifiers stable for retries.
export function redactDialogue(text: string) {
  const mask = '【已遮盖】'
  let next = false
  return text.replace(/<send_user_message_question_reply>[\s\S]*?(?:<\/send_user_message_question_reply>|$)/gi, mask)
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gi, mask)
    .split(/\r?\n/).map(line => {
      if (!line.trim()) return line
      const credential = /(?:api[ _-]?key|access[_ -]?key|secret|client[_ -]?secret|token|password|passwd|pwd|authorization|cookie|bearer|密钥|秘钥|令牌|口令|密码|验证码|私钥)/i.test(line)
      const hidden = next || credential || /[a-zA-Z0-9_+\/=-]{24,}|(?:sk-|gh[pousr]_|xox[baprs]-)\S+|:\/\/[^/\s]+:[^/\s]+@|@[^\s@.]+\.[^\s@]+|(?:\+?86[- ]?)?1[3-9]\d{9}|[a-z]:[\\/]Users[\\/]|\/(?:home|Users)\//i.test(line)
      next = credential && /[:：=]\s*$/.test(line)
      return hidden ? mask : line
    }).join('\n')
}

export function evidence(message: DialogueMessage) {
  return {
    source_id: message.id, revision: 1, kind: message.role === 'user' ? 'text' : 'context',
    text: redactDialogue(message.text), event_start: message.at, event_end: message.at,
  }
}

export function dialogueTarget(subject: string | undefined, env = process.env) {
  const origin = connectionOrigin(env.EAR_DESKTOP_DIALOGUE_URL ?? '')
  const token = env.EAR_DESKTOP_DIALOGUE_TOKEN
  if (!subject || subject !== env.EAR_DESKTOP_DIALOGUE_SUBJECT || !origin || !token?.trim()) return null
  return { origin, token, subject }
}

type AccountTarget = { origin: string; subject: string; authorization: () => string | null }
export type DialogueTarget = NonNullable<ReturnType<typeof dialogueTarget>> | AccountTarget

export async function submitDialogue(messages: DialogueMessage[], target: DialogueTarget,
  signal: AbortSignal, request = fetch) {
  let accepted = 0
  for (const message of messages) {
    try {
      signal.throwIfAborted()
      const gateway = 'authorization' in target
      const authorization = gateway ? target.authorization() : 'Bearer ' + target.token
      if (!authorization) return { accepted, error: '账号已退出，请重新登录。' }
      const route = gateway ? '/v1/desktop-dialogues' : '/v1/source-evidence'
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Authorization: authorization }
      if (gateway) headers.Origin = target.origin
      else headers['X-Ear-Source-Channel'] = 'desktop_dialogue'
      const response = await request(new URL(route, target.origin), {
        method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        headers,
        body: JSON.stringify(evidence(message)),
      })
      if (response.status === 404) return { accepted, error: '服务端未启用 AI 对话上传。' }
      if (response.status === 401 || response.status === 403) return { accepted, error: '渠道未获授权，请检查账号和渠道权限。' }
      if (response.status === 409) return { accepted, error: '证据版本冲突，请核对来源。' }
      const receipt = row(await response.json())
      if (typeof receipt.id !== 'string' || !/^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(receipt.id)
          || !(response.status === 201 && receipt.outcome === 'written'
            || response.status === 200 && receipt.outcome === 'deduplicated')) throw new Error('invalid receipt')
      accepted++
    } catch { return { accepted, error: '未取得有效回执，可重试未确认的消息。' } }
  }
  return { accepted }
}
