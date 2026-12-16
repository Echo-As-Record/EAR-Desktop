import { BrowserWindow, dialog } from 'electron'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { writeFile } from 'node:fs/promises'
import type { CloudSync } from './cloud-sync.js'
import type { Dialogue, DialogueMessage, DialogueSource, DialogueUpload } from '../shared/dialogues.js'
import { checkedRollout, dialogueTarget, evidence, readDialogue, recentClaude, recentCodex, submitDialogue, type DialogueTarget } from './dialogues.js'
import type { EarSession } from './ear-api.js'

type Destination = DialogueTarget | { origin: string; subject: string; link: CloudSync }
type LocalSource = Exclude<DialogueSource, 'json'>
const claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex')

export class DialogueCapture {
  private current?: Dialogue
  private lifetime = new AbortController()
  private busy = false
  private files = new Map<string, { file: string; source: LocalSource }>()

  constructor(private owner: BrowserWindow, private session: EarSession,
    private transfer?: () => CloudSync | undefined) {}

  link() {
    if (!this.transfer) return null
    const link = this.transfer()
    return { paired: link?.status().paired ?? false, available: !!link && !this.session.isAdmin,
      origin: this.session.origin, endpoint: link?.uploadEndpoint, relayPending: link?.relayPending }
  }

  private submit(messages: DialogueMessage[], target: Destination, signal: AbortSignal): Promise<DialogueUpload> {
    return 'link' in target ? target.link.archive(messages, signal) : submitDialogue(messages, target, signal)
  }

  private destination(): Destination | null {
    const { account: subject, origin } = this.session
    if (!subject || this.session.isAdmin) return null
    if (this.transfer) {
      const link = this.transfer()
      return origin && link?.status().paired ? { origin, subject, link } : null
    }
    if (process.env.EAR_DESKTOP_DIALOGUE_URL || process.env.EAR_DESKTOP_DIALOGUE_TOKEN || process.env.EAR_DESKTOP_DIALOGUE_SUBJECT) {
      return dialogueTarget(subject)
    }
    const authorization = this.session.viewAuthorization()
    return origin && authorization ? { origin, subject, authorization } : null
  }

  discard(ticket?: string) {
    if (ticket !== undefined && ticket !== this.current?.ticket) return
    this.lifetime.abort()
    this.lifetime = new AbortController()
    this.current = undefined
    this.files.clear()
  }

  async recent(source: LocalSource = 'codex') {
    if (this.busy || (source !== 'codex' && source !== 'claude')) return []
    const signal = this.lifetime.signal
    const files = await (source === 'codex' ? recentCodex(codexHome) : recentClaude(claudeHome)).catch(() => [])
    if (signal.aborted) return []
    this.files.clear()
    return files.map(({ file, title, updated }) => {
      const id = randomUUID()
      this.files.set(id, { file, source })
      return { id, title, updated }
    })
  }

  openRecent(id: string) {
    const entry = this.files.get(id)
    return entry ? this.choose(entry.source, id) : null
  }

  async sendAll() {
    const target = this.destination()
    const files = [...this.files.values()]
    if (!target || this.busy || !files.length) throw new Error('unavailable')
    const signal = this.lifetime.signal
    this.busy = true
    let accepted = 0
    let skipped = 0
    let duplicates = 0
    const receipts: string[] = []
    const summary = () => 'link' in target ? { accepted, skipped, duplicates, receipts } : { accepted, skipped }
    try {
      const label = files[0].source === 'claude' ? 'Claude Code' : 'Codex'
      const choice = await dialog.showMessageBox(this.owner, {
        type: 'question', message: '将 ' + files.length + ' 个 ' + label + ' 会话发送到 EAR？',
        detail: '账号 ' + target.subject + ' · ' + target.origin +
          ('link' in target ? '\n通过 EarLink 发送压缩 JSONL，按附件归档。' : '') +
          '\n包含本次列表中的全部会话，发送时读取提问与回复原文、时间、证据类型和来源编号。正文可能含隐私信息。可取消后逐条选择。',
        buttons: ['取消', '发送全部'], defaultId: 0, cancelId: 0,
      })
      if (choice.response !== 1 || signal.aborted) return null
      for (const [index, { source, file }] of files.entries()) {
        if (signal.aborted || this.session.account !== target.subject) break
        this.owner.webContents.send('dialogue:progress', { current: index + 1, total: files.length, accepted, skipped })
        let messages
        try {
          const path = await checkedRollout(source === 'codex' ? codexHome : claudeHome, file, source)
          messages = await readDialogue(path, source)
        } catch { skipped++; continue }
        const result = await this.submit(messages, target, signal)
        duplicates += result.duplicates ?? 0
        if (result.receipts) receipts.push(...result.receipts)
        accepted += result.accepted
        if (result.error) return { ...summary(), error: result.error }
      }
      return { ...summary(), error: signal.aborted ? '已停止。' : undefined }
    } finally { this.busy = false }
  }

  private async selectFile(source: DialogueSource, id?: string) {
    if (id !== undefined) {
      const path = this.files.get(id)
      return path && source !== 'json' && path.source === source
        ? checkedRollout(source === 'codex' ? codexHome : claudeHome, path.file, source) : null
    }
    const selected = await dialog.showOpenDialog(this.owner, {
      title: '选择一个对话文件', properties: ['openFile'],
      defaultPath: source === 'codex' ? join(codexHome, 'sessions')
        : source === 'claude' ? join(claudeHome, 'projects') : undefined,
      filters: [{ name: '对话', extensions: [source === 'json' ? 'json' : 'jsonl'] }],
    })
    return selected.canceled ? null : selected.filePaths[0]
  }

  async choose(source: DialogueSource, id?: string): Promise<Dialogue | null> {
    if (this.busy || !['codex', 'claude', 'json'].includes(source)) return null
    this.busy = true
    const signal = this.lifetime.signal
    try {
      const file = await this.selectFile(source, id)
      if (!file || signal.aborted) return null
      const messages = await readDialogue(file, source)
      if (signal.aborted) return null
      const destination = this.transfer ? this.session.origin : this.destination()?.origin ?? null
      this.current = { ticket: randomUUID(), messages, destination }
      return this.current
    } catch { throw new Error('无法读取对话文件') }
    finally { this.busy = false }
  }

  private selection(ticket: string, ids: unknown) {
    const data = this.current
    if (this.busy || !data || data.ticket !== ticket || !Array.isArray(ids)
      || !ids.length || ids.length > data.messages.length) throw new Error('invalid selection')
    const selected = new Set(ids)
    const messages = data.messages.filter(item => selected.has(item.id))
    if (messages.length !== ids.length) throw new Error('invalid messages')
    return messages
  }

  async save(ticket: string, ids: unknown) {
    const messages = this.selection(ticket, ids)
    this.busy = true
    try {
      const choice = await dialog.showSaveDialog(this.owner, {
        title: '保存 EAR 证据', defaultPath: 'ear-dialogue.ndjson', filters: [{ name: 'EAR 证据', extensions: ['ndjson'] }],
      })
      if (choice.canceled || !choice.filePath || this.current?.ticket !== ticket) return false
      await writeFile(choice.filePath, messages.map(item => JSON.stringify(evidence(item))).join('\n') + '\n',
        { mode: 0o600, flag: 'wx' })
      return true
    } catch { throw new Error('无法保存，请选择新文件名') }
    finally { this.busy = false }
  }

  async send(ticket: string, ids: unknown) {
    const messages = this.selection(ticket, ids)
    const target = this.destination()
    if (!target || target.origin !== this.current?.destination) throw new Error('unavailable')
    const signal = this.lifetime.signal
    this.busy = true
    try {
      const choice = await dialog.showMessageBox(this.owner, {
        type: 'question', message: '将选中的 ' + messages.length + ' 条消息发送到 EAR？',
        detail: '账号 ' + target.subject + '\n接收端 ' + target.origin +
          ('link' in target ? '\n通过 EarLink 发送压缩 JSONL，按附件归档。' : '') + '\n将发送正文、角色对应的证据类型、时间及来源编号。',
        buttons: ['取消', '发送'], defaultId: 0, cancelId: 0,
      })
      if (choice.response !== 1 || signal.aborted || target.subject !== this.session.account) return null
      return await this.submit(messages, target, signal)
    } finally { this.busy = false }
  }
}
