import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DialogueMessage, DialogueUpload } from '../shared/dialogues.js'
import type { UploadSettings, UploadSource, UploadInfo } from '../shared/auto-upload.js'
import { checkedRollout, readDialogue, recentClaude, recentCodex } from './dialogues.js'

type Chat = 'codex' | 'claude'
type Journal = {
  since: Partial<Record<UploadSource, number>>
  confirmed: Record<Chat, string[]>
  pending: Partial<Record<Chat, string[]>>
  tracking?: Partial<Record<Chat, { at: string; receipt: string; started: number }>>
  latest: UploadSettings['latest']
}
type Send = (messages: DialogueMessage[], signal: AbortSignal) => Promise<DialogueUpload>
export type Notify = (settings: UploadSettings, info?: UploadInfo) => void

// Each CloudSync profile is bound to one origin + account. No message text or file paths in this journal.
export class AutoUpload {
  private data: Journal = { since: {}, confirmed: { codex: [], claude: [] }, pending: {}, latest: {} }
  private readonly file: string
  private readonly cache = new Map<string, string>()
  private active?: { source: Chat; controller: AbortController }
  private timer?: NodeJS.Timeout
  private closed = false
  private running = false
  private readonly homes = {
    codex: process.env.CODEX_HOME || join(homedir(), '.codex'),
    claude: process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  }

  constructor(profile: string, private send: Send, private ready: () => boolean,
    private notify: Notify, private interval = 30_000, private stage?: (at: string) => Promise<string>) {
    this.file = join(profile, 'auto-upload.json')
    try {
      const data: Journal = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!data.since || !data.latest || !data.pending || !Array.isArray(data.confirmed?.codex)
        || !Array.isArray(data.confirmed?.claude)) throw new Error()
      this.data = data
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('自动上传记录损坏，已暂停。')
    }
    this.schedule()
  }

  settings(): UploadSettings {
    return { enabled: { microphone: this.enabled('microphone'), codex: this.enabled('codex'),
      claude: this.enabled('claude') }, latest: { ...this.data.latest } }
  }

  enabled(source: UploadSource) {
    const since = this.data.since[source]
    return !this.closed && typeof since === 'number' && Number.isSafeInteger(since) && since > 0
  }

  private persist(next: Journal) {
    if (this.closed) throw new Error('已退出账号。')
    const temp = this.file + '.' + randomUUID()
    try {
      writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temp, this.file)
      this.data = next
    } catch {
      try { unlinkSync(temp) } catch {}
      throw new Error('无法保存自动上传状态。')
    }
  }

  change(source: UploadSource, enabled: boolean) {
    if (enabled === this.enabled(source)) return
    const next = { ...this.data, since: { ...this.data.since }, pending: { ...this.data.pending },
      confirmed: { ...this.data.confirmed } }
    if (enabled) next.since[source] = Date.now()
    else delete next.since[source]
    if (source !== 'microphone') {
      delete next.pending[source]
      next.confirmed[source] = []
    }
    this.persist(next)
    if (this.active?.source === source) this.active.controller.abort()
    this.cache.clear()
    this.notify(this.settings())
    this.schedule()
  }

  manual(source: Chat, messages: DialogueMessage[], result: DialogueUpload) {
    if (this.closed) return
    if (this.enabled(source) && result.accepted) {
      const confirmed = new Set(this.data.confirmed[source])
      for (const m of messages.slice(0, result.accepted)) {
        if (Date.parse(m.at) > this.data.since[source]!) confirmed.add(m.id)
      }
      try { this.persist({ ...this.data, confirmed: { ...this.data.confirmed, [source]: [...confirmed] } }) }
      catch { this.report(source, '已收件，但无法保存同步进度。', true); return }
    }
    if (result.error) this.report(source, result.error, true)
    else this.archived(source, messages, result)
  }

  private archived(source: Chat, messages: DialogueMessage[], result: DialogueUpload) {
    const receipt = result.receipts?.at(-1)
    const at = messages.slice(0, result.accepted).filter(m => m.role === 'user')
      .map(m => m.at).sort().at(-1)
    if (at && receipt && this.stage) {
      this.persist({ ...this.data, tracking: { ...this.data.tracking,
        [source]: { at, receipt, started: Date.now() } } })
      this.schedule()
    }
    this.report(source, '已脱敏归档 ' + result.accepted + ' 条消息。' +
      (at ? '等待 EAR 整理对话，通常在静默 10 分钟后开始。' : '助手回复仅作上下文。'), false, receipt)
  }

  private async refreshStage(source: Chat) {
    const task = this.data.tracking?.[source]
    if (!task || !this.stage || this.closed) return
    const stage = await this.stage(task.at).catch(() => 'unknown')
    if (this.closed || this.data.tracking?.[source] !== task) return
    const complete = stage === 'complete'
    const expired = Date.now() - task.started > 3600000
    if (complete || expired) {
      this.persist({ ...this.data, tracking: { ...this.data.tracking, [source]: undefined } })
    }
    const message = complete ? '该时段的 AI 对话笔记已生成，可在「总结」查看。'
      : expired ? '已归档，尚未确认笔记。请检查服务状态或对话是否有有效提问。'
      : stage === 'analyzing' ? '已归档，EAR 分析中，正在等待模型笔记。'
      : stage === 'unknown' ? '已归档，暂时无法查询笔记，稍后重试。' : ''
    if (message && this.data.latest[source]?.message !== message && !this.data.pending[source]?.length)
      this.report(source, message, expired && !complete, task.receipt)
  }

  report(source: UploadSource, message: string, error = false, receipt?: string) {
    if (this.closed) return
    const info = { source, at: Date.now(), message, error, receipt }
    try { this.persist({ ...this.data, latest: { ...this.data.latest, [source]: info } }) }
    catch { this.notify(this.settings(), { ...info, message: '无法保存上传状态，请检查磁盘。', error: true }); return }
    this.notify(this.settings(), info)
  }

  close() {
    this.closed = true
    clearTimeout(this.timer)
    this.active?.controller.abort()
  }

  private schedule() {
    clearTimeout(this.timer)
    if (this.closed || (!this.enabled('codex') && !this.enabled('claude') && !this.data.tracking?.codex && !this.data.tracking?.claude)) return
    this.timer = setTimeout(() => { void this.scan() }, this.interval)
    this.timer.unref()
  }

  async scan() {
    if (this.running || this.closed) return
    this.running = true
    try {
      for (const source of ['codex', 'claude'] as const) {
        await this.refreshStage(source).catch(() => this.report(source, '笔记状态暂不可用，将重试。', true))
        if (!this.enabled(source) || !this.ready()) continue
        const controller = new AbortController()
        this.active = { source, controller }
        try { await this.scanSource(source, controller.signal) }
        catch (e) {
          if (!controller.signal.aborted && (e as NodeJS.ErrnoException).code !== 'ENOENT')
            this.report(source, '本机会话读取或同步失败，稍后重试。', true)
        } finally { this.active = undefined }
      }
    } finally { this.running = false; this.schedule() }
  }

  private async scanSource(source: Chat, signal: AbortSignal) {
    const since = this.data.since[source]!
    const home = this.homes[source]
    const files = await (source === 'codex' ? recentCodex(home) : recentClaude(home))
    let known = new Set(this.data.confirmed[source])
    // Preserve exactly the in-flight batch across a lost receipt, even if the file grew meanwhile.
    const pending = this.data.pending[source]
    for (const { file } of files) {
      signal.throwIfAborted()
      if (!this.ready()) return
      const path = await checkedRollout(home, file, source)
      const meta = await stat(path)
      const stamp = meta.size + '/' + meta.mtimeMs
      if (meta.mtimeMs < since || this.cache.get(path) === stamp) continue
      let messages: DialogueMessage[]
      try { messages = await readDialogue(path, source) }
      catch (e) {
        if (e instanceof Error && e.message === 'no messages') { this.cache.set(path, stamp); continue }
        this.report(source, '有会话无法读取，已跳过。请检查文件格式。', true)
        continue
      }
      signal.throwIfAborted()
      known = new Set(this.data.confirmed[source])
      const fresh = messages.filter(m => Date.parse(m.at) > since && !known.has(m.id))
      if (pending) {
        const lookup = new Map(messages.map(m => [m.id, m]))
        if (!pending.every(id => lookup.has(id))) continue
        messages = pending.map(id => lookup.get(id)!)
      } else messages = fresh
      if (!messages.length) { this.cache.set(path, stamp); continue }
      const ids = messages.map(m => m.id)
      this.persist({ ...this.data, pending: { ...this.data.pending, [source]: ids } })
      this.report(source, '正在自动上传 ' + ids.length + ' 条消息…')
      const result = await this.send(messages, signal)
      signal.throwIfAborted()
      for (const id of ids.slice(0, result.accepted)) known.add(id)
      const rest = ids.slice(result.accepted)
      this.persist({ ...this.data, confirmed: { ...this.data.confirmed, [source]: [...known] },
        pending: { ...this.data.pending, [source]: rest.length ? rest : undefined } })
      if (result.error || rest.length) {
        this.report(source, (result.error ?? '未确认收件。') + ' 将自动重试。', true)
        return
      }
      this.archived(source, messages, result)
      if (pending) return
      this.cache.set(path, stamp)
    }
    if (pending) this.report(source, '上次待传的消息已变化或缺失。请检查来源，或关闭后重新开启自动上传。', true)
  }
}
