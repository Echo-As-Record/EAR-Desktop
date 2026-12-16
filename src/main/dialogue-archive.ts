import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import type { DialogueMessage } from '../shared/dialogues.js'
import { evidence } from './dialogues.js'
import { receipt } from './cloud-contract.js'

const compress = promisify(gzip)
const maxLine = 256 << 10
const maxBody = 16 << 20

type Part = { data: Buffer; start: string; end: string; count: number }
export function* dialogueParts(messages: DialogueMessage[]): Generator<Part> {
  let lines: Buffer[] = [], size = 0, start = '', end = ''
  for (const message of messages) {
    const source = message.id.split(':', 1)[0]
    const line = Buffer.from(JSON.stringify({
      type: 'ai_dialogue', version: 1, source, role: message.role, ...evidence(message),
    }) + '\n')
    if (line.length > maxLine) throw new Error('line_too_long')
    if (size + line.length > maxBody) {
      yield { data: Buffer.concat(lines), start, end, count: lines.length }
      lines = []
      size = 0
    }
    if (!size || message.at < start) start = message.at
    if (!size || message.at > end) end = message.at
    lines.push(line)
    size += line.length
  }
  if (size) yield { data: Buffer.concat(lines), start, end, count: lines.length }
}

type Attachment = { name: string; size: number; sha256: string }
type Send = (path: string, args: { material: Record<string, unknown>; attachment: Attachment }) => Promise<Record<string, unknown>>

// Context is an independent archive. No audio, location or account fields are fabricated.
export async function archiveDialogue(profile: string, messages: DialogueMessage[], signal: AbortSignal, send: Send) {
  let accepted = 0, duplicates = 0
  const receipts: string[] = []
  const result = (error?: string) => ({ accepted, duplicates, receipts, error })
  try {
    for (const part of dialogueParts(messages)) {
      signal.throwIfAborted()
      const bytes = await compress(part.data, { level: 6 })
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const id = 'ai-' + sha256
      const name = id + '.jsonl.gz'
      const args = {
        material: {
          kind: 'recording_context', version: 1, material_id: id, media_type: 'application/gzip',
          captured_at: part.start, ...(part.start < part.end ? { ended_at: part.end } : {}),
        },
        attachment: { name, size: bytes.length, sha256 },
      }
      signal.throwIfAborted()
      const directory = await mkdtemp(join(profile, 'dialogue-'))
      const path = join(directory, name)
      try {
        await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal })
        signal.throwIfAborted()
        const reply = await send(path, args)
        signal.throwIfAborted()
        if (reply.error === 'forbidden' || reply.error === 'identity_changed') return result('设备授权已变更，请检查配对。')
        if (reply.error === 'conflict') return result('材料编号冲突，已停止发送。')
        if (reply.state === 'rejected' || reply.error === 'invalid_request') return result('服务端拒收了 JSONL 附件。')
        if (!receipt(reply.id) || reply.state !== 'dispatched' || typeof reply.duplicate !== 'boolean') {
          return result('未取得有效的 EarLink 归档回执，请检查连接后重试。')
        }
        receipts.push(reply.id)
        accepted += part.count
        if (reply.duplicate) duplicates += part.count
      } finally { await rm(directory, { recursive: true, force: true }) }
    }
    return result()
  } catch (error) {
    if (signal.aborted) return result('已停止。')
    if (error instanceof Error && error.message === 'line_too_long') return result('单条消息编码后超过 256 KiB，请取消勾选该条。')
    return result('EarLink 传输中断，请检查设备授权和网络后重试。')
  }
}
