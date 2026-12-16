import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { AutoUpload, type Notify } from './auto-upload.js'
import { archiveDialogue } from './dialogue-archive.js'
import type { DialogueMessage } from '../shared/dialogues.js'
import { receipt } from './cloud-contract.js'
import type { EarSession } from './ear-api.js'
import type { Recordings } from './recordings.js'
import type { CloudState, TransferState } from '../shared/recording.js'

type Command = { executable: string; args: string[] }
type Reply = Record<string, unknown>
type Helper = (request: Reply, signal: AbortSignal) => Promise<Reply>
type Binding = { endpoint: string; deviceId: string; peer: Reply }
type Task = {
  state: TransferState
  deviceId: string
  args: { material: Record<string, unknown>; attachment: { name: string; size: number; sha256: string } }
  receipt?: { id: string; state: string; duplicate: boolean }
  retryAt?: number
  attempts: number
}
type Queue = { pendingUploadEndpoint?: string; binding?: Binding; tasks: Record<string, Task> }

function validQueue(queue: Queue) {
  if (!queue?.tasks || typeof queue.tasks !== 'object' || Array.isArray(queue.tasks)) return false
  const binding = queue.binding
  const hex = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
  if (queue.pendingUploadEndpoint !== undefined && !hex(queue.pendingUploadEndpoint)) return false
  if (!binding) return binding === undefined && !Object.keys(queue.tasks).length
  if (!hex(binding.endpoint) || !hex(binding.peer?.id) || !/^desktop_[0-9a-f]{32}$/.test(binding.deviceId)) return false
  return Object.entries(queue.tasks).every(([id, task]) => {
    const attachment = task?.args?.attachment
    const material = task?.args?.material
    if (!receipt(id) || !attachment || !material || material.capture_id !== id || material.material_id !== id + '.audio'
      || material.kind !== 'recording_audio' || material.version !== 1 || material.media_type !== 'audio/mp4'
      || typeof material.captured_at !== 'string' || !Number.isFinite(Date.parse(material.captured_at))
      || typeof attachment.name !== 'string' || !hex(attachment.sha256)
      || !Number.isSafeInteger(attachment.size) || attachment.size < 1 || attachment.size > 256 * 1024 * 1024
      || !Number.isSafeInteger(task.attempts) || task.attempts < 0) return false
    if (task.state === 'accepted' || task.state === 'dispatched' || task.state === 'rejected') {
      return receipt(task.receipt?.id) && task.receipt?.state === task.state && typeof task.receipt.duplicate === 'boolean'
    }
    return task.deviceId === binding.deviceId && task.receipt === undefined &&
      (task.state === 'queued' || task.state === 'blocked' || (task.state === 'retry' && Number.isSafeInteger(task.retryAt)))
  })
}

export function cloudHelper(command: Command): Helper {
  return (request, signal) => new Promise((resolve, reject) => {
    const child = execFile(command.executable, [...command.args, '--cloud'], {
      timeout: request.op === 'send' ? 1200000 : 60000, signal, maxBuffer: 65536,
      windowsHide: true, encoding: 'utf8',
    }, (error, stdout) => {
      if (!error) {
        try { resolve(JSON.parse(stdout)); return } catch { /* never include helper output in errors */ }
      }
      reject(new Error('EarLink 连接失败。'))
    })
    child.stdin?.on('error', () => reject(new Error('EarLink 未启动。')))
    child.stdin?.end(JSON.stringify(request) + '\n')
  })
}

export class CloudSync {
  private readonly stop = new AbortController()
  readonly auto: AutoUpload
  private readonly profile: string
  private readonly file: string
  private queue: Queue
  private pairing = false
  private preparing = new Set<string>()
  private sending?: string
  private timer?: NodeJS.Timeout
  private revoked = false
  private archiving = false
  private endpoint?: string

  get uploadEndpoint() { return this.endpoint ?? this.queue.pendingUploadEndpoint ?? this.queue.binding?.endpoint }
  get relayPending() { return !!this.queue.pendingUploadEndpoint }

  constructor(root: string, private api: EarSession, private recordings: Recordings, private helper: Helper,
    notify: Notify = () => {}, allowChats = false) {
    if (!api.origin || !api.account) throw new Error('请先登录。')
    const key = createHash('sha256').update(JSON.stringify([api.origin, api.account])).digest('hex')
    // Standard Windows launch and the earlier remote launcher share one account journal.
    // Do not import settings into isolated profiles, or replace an existing pairing.
    const legacy = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'EAR-Desktop-Remote', 'profile', 'cloud-sync', key)
    const normal = process.env.APPDATA && join(process.env.APPDATA, 'ear-desktop', 'cloud-sync')
    const profile = join(root, key)
    this.profile = legacy && normal && join(root).toLowerCase() === normal.toLowerCase() &&
      existsSync(join(legacy, 'queue.json')) && !existsSync(join(profile, 'queue.json')) &&
      !existsSync(join(profile, 'auto-upload.json')) ? legacy : profile
    mkdirSync(this.profile, { recursive: true, mode: 0o700 })
    this.file = join(this.profile, 'queue.json')
    try {
      this.queue = JSON.parse(readFileSync(this.file, 'utf8'))
      if (!validQueue(this.queue)) throw new Error()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取云端传输队列。')
      this.queue = { tasks: {} }
    }
    this.auto = new AutoUpload(this.profile, (messages, signal) => this.archive(messages, signal, true),
      () => allowChats && !this.api.isAdmin && !!this.queue.binding && !this.revoked &&
        !this.pairing && !this.sending && !this.archiving, notify, 30_000, at => this.api.dialogueStage(at))
    this.schedule()
  }

  close() {
    this.auto.close()
    this.stop.abort()
    clearTimeout(this.timer)
  }

  private save(queue: Queue) {
    this.stop.signal.throwIfAborted()
    const temporary = this.file + '.' + randomUUID()
    try {
      writeFileSync(temporary, JSON.stringify(queue), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temporary, this.file)
      this.queue = queue
    } catch {
      try { unlinkSync(temporary) } catch { /* file not created */ }
      throw new Error('无法保存传输队列，请检查磁盘。')
    }
  }

  has(id: string) {
    return this.preparing.has(id) || Object.hasOwn(this.queue.tasks, id)
  }

  status(): CloudState {
    return {
      paired: !!this.queue.binding && !this.revoked, pairing: this.pairing,
      revoked: this.revoked, sending: this.sending,
      tasks: Object.entries(this.queue.tasks).map(([id, task]) => ({
        id, state: task.state, receipt: task.receipt?.id,
      })),
    }
  }

  async pair() {
    if (this.pairing || this.sending || this.archiving || this.preparing.size) throw new Error('正在配对或传输，请稍后再试。')
    this.pairing = true
    clearTimeout(this.timer)
    try {
      const { endpoint } = await this.helper({ op: 'identity', profile: this.profile }, this.stop.signal)
      if (typeof endpoint !== 'string' || !/^[0-9a-f]{64}$/.test(endpoint)) throw new Error('无法读取系统钥匙串中的设备身份。')
      this.stop.signal.throwIfAborted()
      this.endpoint = endpoint
      const pending = Object.values(this.queue.tasks).some(task => !task.receipt)
      if (this.queue.binding && pending && this.queue.binding.endpoint !== endpoint) {
        this.revoked = true
        throw new Error('本机身份已变化，待传任务已暂停。请恢复原设备密钥后重新配对。')
      }
      const result = await this.api.pairDesktop(endpoint)
      if (!result.ok) throw new Error('请确认个人空间已就绪，且服务器允许新设备配对。')
      const { invite, deviceId } = result.value
      if (this.queue.binding && pending && this.queue.binding.deviceId !== deviceId) {
        this.revoked = true
        throw new Error('设备身份已变化，原有待传任务已暂停。')
      }
      this.stop.signal.throwIfAborted()
      const peer = await this.helper({ op: 'pair', profile: this.profile, endpoint, invite }, this.stop.signal)
      if (peer.error === 'relay_pending') {
        this.save({ ...this.queue, pendingUploadEndpoint: endpoint })
        throw new Error('中继可达，但上传设备未上线。请核对上传设备 ID 的中继审批状态。')
      }
      if (typeof peer.id !== 'string' || !/^[0-9a-f]{64}$/.test(peer.id)) throw new Error('云端配对失败，请核对中继和网络后重试。')
      const { id, relay, relay_quic_port, addrs } = peer
      this.save({ ...this.queue, pendingUploadEndpoint: undefined, binding: { endpoint, deviceId, peer: { id, relay, relay_quic_port, addrs } } })
      this.revoked = false
    } finally {
      this.pairing = false
      this.schedule()
    }
  }

  async archive(messages: DialogueMessage[], lifetime: AbortSignal, automatic = false) {
    const binding = this.queue.binding
    if (!binding || this.revoked) return { accepted: 0, error: '请先配对这台电脑。' }
    if (this.pairing || this.archiving || this.sending) return { accepted: 0, error: '设备正在传输，请稍后重试。' }
    this.archiving = true
    clearTimeout(this.timer)
    const signal = AbortSignal.any([lifetime, this.stop.signal])
    try {
      const source = messages[0]?.id.split(':', 1)[0]
      const manual = !automatic && (source === 'codex' || source === 'claude')
      if (manual) this.auto.report(source, '正在发送 ' + messages.length + ' 条消息…')
      const result = await archiveDialogue(this.profile, messages, signal, async (path, args) => {
        const verified = await this.api.checkDevice(binding.endpoint, binding.deviceId)
        signal.throwIfAborted()
        if (!verified.ok) throw new Error('verification unavailable')
        if (!verified.value) {
          this.revoked = true
          return { error: 'forbidden' }
        }
        const reply = await this.helper({
          op: 'send', profile: this.profile, endpoint: binding.endpoint, peer: binding.peer, path, args,
        }, signal)
        if (reply.error === 'identity_changed') this.revoked = true
        return reply
      })
      if (manual) this.auto.manual(source, messages, result)
      return result
    } finally {
      this.archiving = false
      this.schedule()
    }
  }

  async enqueue(id: string) {
    const binding = this.queue.binding
    if (!binding || this.revoked || this.pairing) throw new Error('请先配对这台电脑。')
    const { row, path } = this.recordings.cloudSource(id)
    if (this.preparing.has(id) || this.sending === id) return
    const previous = this.queue.tasks[id]
    if (previous && previous.state !== 'blocked') return
    this.preparing.add(id)
    try {
      const file = await lstat(path)
      if (!file.isFile() || file.size < 1 || file.size > 256 * 1024 * 1024) throw new Error('请选择不超过 256 MiB 的有效录音。')
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(path, { signal: this.stop.signal })) hash.update(chunk)
      const sha256 = hash.digest('hex')
      if (previous && (previous.args.attachment.sha256 !== sha256 || previous.deviceId !== binding.deviceId)) {
        throw new Error('录音或设备已变化，无法重传原任务。')
      }
      const material = {
        kind: 'recording_audio', version: 1, capture_id: id, material_id: id + '.audio',
        media_type: 'audio/mp4', captured_at: row.startedAt,
        ...(row.durationMs > 0 ? { ended_at: new Date(Date.parse(row.startedAt) + row.durationMs).toISOString() } : {}),
      }
      const args = previous?.args ?? { material, attachment: { name: basename(path), size: file.size, sha256 } }
      const task: Task = { state: 'queued', deviceId: binding.deviceId, args, attempts: 0 }
      this.save({ ...this.queue, tasks: { ...this.queue.tasks, [id]: task } })
      this.auto.report('microphone', '录音已加入上传队列。')
      this.schedule()
    } finally { this.preparing.delete(id) }
  }

  private schedule(delay = 0) {
    clearTimeout(this.timer)
    if (this.stop.signal.aborted || !this.queue.binding || this.revoked || this.pairing || this.archiving || this.sending) return
    const pending = Object.entries(this.queue.tasks).filter(([, t]) => t.state === 'queued' || t.state === 'retry')
    if (!pending.length) return
    const [id, task] = pending.sort((a, b) => (a[1].retryAt ?? 0) - (b[1].retryAt ?? 0))[0]
    this.timer = setTimeout(() => {
      void this.send(id, task).then(() => this.schedule(), () => this.schedule(30000))
    }, Math.max(delay, Math.min(300000, (task.retryAt ?? 0) - Date.now())))
  }

  private async send(id: string, task: Task) {
    const binding = this.queue.binding!
    this.sending = id
    this.auto.report('microphone', '正在通过 EarLink 上传录音…')
    try {
      const verified = await this.api.checkDevice(binding.endpoint, binding.deviceId)
      if (this.stop.signal.aborted) return
      if (!verified.ok) {
        if (verified.error === 'forbidden' || verified.error === 'not_found') {
          this.update(id, { ...task, state: 'blocked' })
          return
        }
        throw new Error()
      }
      if (!verified.value || task.deviceId !== binding.deviceId) { this.revoked = true; this.auto.report('microphone', '设备授权已失效，请重新配对。', true); return }
      let path: string
      try {
        path = this.recordings.cloudSource(id).path
      } catch {
        this.update(id, { ...task, state: 'blocked' })
        return
      }
      const reply = await this.helper({
        op: 'send', profile: this.profile, endpoint: binding.endpoint, peer: binding.peer, path, args: task.args,
      }, this.stop.signal)
      if (reply.error === 'identity_changed') { this.revoked = true; this.auto.report('microphone', '设备授权已失效，请重新配对。', true); return }
      // A material rejection and a revoked peer share the same wire error.
      if (reply.error === 'forbidden') {
        const current = await this.api.checkDevice(binding.endpoint, binding.deviceId)
        if (this.stop.signal.aborted) return
        if (!current.ok) throw new Error()
        if (!current.value) { this.revoked = true; this.auto.report('microphone', '设备授权已失效，请重新配对。', true); return }
      }
      if (['invalid_request', 'forbidden', 'changed_attachment', 'conflict'].includes(String(reply.error))) {
        this.update(id, { ...task, state: 'blocked' })
        return
      }
      const { id: receiptId, state, duplicate } = reply
      if (!receipt(receiptId)
          || (state !== 'accepted' && state !== 'dispatched' && state !== 'rejected') || typeof duplicate !== 'boolean') throw new Error()
      this.update(id, { ...task, state, receipt: { id: receiptId, state, duplicate } })
    } catch {
      if (this.stop.signal.aborted) return
      const attempts = task.attempts + 1
      const retryAt = Date.now() + Math.min(300000, 5000 * 2 ** Math.min(attempts - 1, 6))
      this.update(id, { ...task, state: 'retry', attempts, retryAt })
    } finally { this.sending = undefined }
  }

  private update(id: string, task: Task) {
    this.save({ ...this.queue, tasks: { ...this.queue.tasks, [id]: task } })
    const messages = {
      queued: '等待发送录音。', retry: '上传中断，录音已保留，将自动重试。', blocked: '上传受阻，请核对录音与设备授权。',
      accepted: '录音已收件。可在最近录音查看处理进度。', dispatched: '录音已分派。可在最近录音查看处理进度。',
      rejected: '服务端拒收录音，请核对录音格式和权限。',
    }
    this.auto.report('microphone', messages[task.state], ['blocked', 'retry', 'rejected'].includes(task.state), task.receipt?.id)
  }
}
