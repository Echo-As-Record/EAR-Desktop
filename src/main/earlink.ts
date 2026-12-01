import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { EarLinkInvite, EarLinkPairing, EarLinkPeer, EarLinkRecording, EarLinkStatus } from '../shared/earlink.js'

const endpointPattern = /^[a-f0-9]{64}$/
const recordingPattern = /^[a-f0-9]{32}$/
const maxFrameLength = 1024 * 1024
const startupTimeoutMs = 60_000
const replyTimeoutMs = 15_000
const productionRelay = 'https://relay.mythlink.cn:30000'
export const earLinkRelayAdmin = `${productionRelay}/admin/`

type Helper = ChildProcessByStdio<Writable, Readable, null>
type Command = { executable: string; args: string[] }
type Pending = { resolve(value: unknown): void; reject(error: Error): void }
type HelperStatus = { endpointId: string; peers: EarLinkPeer[] }
type PendingPairing = EarLinkPairing & { expiresAt: number }

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('EarLink returned an invalid response.')
  }
  return value as Record<string, unknown>
}

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value)
}

function name(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && value.trim().length > 0 && !/[\p{Cc}\p{Cf}]/u.test(value)
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15
}

function readStatus(value: unknown): HelperStatus {
  const { endpoint_id: endpointId, peers } = object(value)
  if (!matches(endpointId, endpointPattern) || !Array.isArray(peers)) throw new Error('EarLink returned invalid devices.')
  return {
    endpointId,
    peers: peers.flatMap(value => {
      const { endpoint_id: endpointId, name: label, connected, path } = object(value)
      if (!matches(endpointId, endpointPattern) || !name(label) || typeof connected !== 'boolean'
        || (path !== 'direct' && path !== 'relay' && path !== null)) return []
      return [{ endpointId, name: label, connected, path }]
    }),
  }
}

export function earLinkCommand(resourcesPath: string, appPath: string, isPackaged: boolean): Command | null {
  const executableName = process.platform === 'win32' ? 'earlink-desktop.exe' : 'earlink-desktop'
  // The macOS preview retains the original Electron executable name.
  const bundled = join(resourcesPath, 'earlink', executableName)
  if (existsSync(bundled)) return { executable: bundled, args: [] }
  if (isPackaged) return null

  const override = process.env.EAR_DESKTOP_EARLINK_HELPER
  if (override && isAbsolute(override) && existsSync(override)) return { executable: override, args: [] }

  const tools = join(appPath, 'tools', 'earlink')
  const executable = process.platform === 'win32' ? join(tools, '.venv', 'Scripts', 'python.exe')
    : join(tools, '.venv', 'bin', 'python')
  const script = join(tools, 'earlink_desktop.py')
  return existsSync(executable) && existsSync(script) ? { executable, args: ['-B', '-u', script] } : null
}

export class EarLinkService {
  private child: Helper | null = null
  private state: EarLinkStatus['state'] = 'starting'
  private lastStatus: HelperStatus | null = null
  private pendingRelayApprovalFor: string | null = null
  private dismissedRelayApprovalFor: string | null = null
  private invitation: { text: string; expiresAt: number } | null = null
  private cachedRecordings: EarLinkRecording[] = []
  private readonly pairings = new Map<string, PendingPairing>()
  private readonly pending = new Map<string, Pending>()
  private nextId = 1

  constructor(
    private readonly root: string,
    private readonly command: () => Command | null,
    private readonly relayArgs: string[],
    private readonly onChanged: () => void,
  ) {}

  start(): void {
    if (this.child) return
    const command = this.command()
    if (!command) {
      this.state = 'missing'
      this.onChanged()
      return
    }

    const child = spawn(command.executable, [...command.args, '--state-dir', this.root, ...this.relayArgs], {
      stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    })
    this.child = child
    this.state = 'starting'
    this.onChanged()
    let buffer = ''
    const timer = setTimeout(fail, startupTimeoutMs)
    const service = this

    function fail() {
      clearTimeout(timer)
      if (service.child !== child) return
      service.child = null
      service.state = 'failed'
      service.lastStatus = null
      service.pendingRelayApprovalFor = null
      service.invitation = null
      service.pairings.clear()
      for (const request of service.pending.values()) request.reject(new Error('EarLink stopped.'))
      service.pending.clear()
      child.kill()
      service.onChanged()
    }

    child.once('error', fail)
    child.once('exit', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (this.child !== child) return
      buffer += chunk
      let end: number
      while ((end = buffer.indexOf('\n')) !== -1) {
        if (end > maxFrameLength) return fail()
        try {
          const frame = object(JSON.parse(buffer.slice(0, end)))
          if (frame.method === 'ready') {
            const status = readStatus(frame.params)
            if (this.state !== 'starting') return fail()
            clearTimeout(timer)
            this.lastStatus = status
            this.state = 'ready'
            this.onChanged()
          } else {
            this.receive(frame)
          }
        } catch {
          return fail()
        }
        buffer = buffer.slice(end + 1)
      }
      if (buffer.length > maxFrameLength) fail()
    })
  }

  stop(): void {
    const child = this.child
    if (child) child.stdin.end(JSON.stringify({ id: 'shutdown', method: 'shutdown', params: {} }) + '\n')
  }

  private receive(frame: Record<string, unknown>): void {
    if (typeof frame.id === 'string') {
      const request = this.pending.get(frame.id)
      if (frame.error) request?.reject(new Error('EarLink could not complete the request.'))
      else request?.resolve(frame.result)
      return
    }
    if (frame.method === 'pairing.requested') {
      const { request_id: requestId, endpoint_id: endpointId, name: label, expires_in_ms: remaining } = object(frame.params)
      if (!matches(requestId, recordingPattern) || !matches(endpointId, endpointPattern) || !name(label)
        || typeof remaining !== 'number' || !Number.isSafeInteger(remaining) || remaining <= 0) return
      this.clearExpiredPairings()
      if (this.pairings.size >= 32) return
      this.pairings.set(requestId, { requestId, endpointId, name: label, expiresAt: Date.now() + remaining })
      this.onChanged()
    }
    if (frame.method === 'relay.admission') this.receiveRelayAdmission(frame.params)
    if (frame.method === 'recording.imported') this.onChanged()
  }

  private receiveRelayAdmission(params: unknown): void {
    if (this.relayArgs[0] !== '--relay' || this.relayArgs[1] !== productionRelay || this.state !== 'ready'
      || params === null || typeof params !== 'object' || Array.isArray(params)) return
    const { endpoint_id: endpointId, state } = object(params)
    if (!matches(endpointId, endpointPattern) || endpointId !== this.lastStatus?.endpointId
      || (state !== 'checking' && state !== 'online' && state !== 'approval_pending' && state !== 'unavailable')) return

    const previous = this.relayApproval()
    this.pendingRelayApprovalFor = state === 'approval_pending' ? endpointId : null
    if (state === 'online' && this.dismissedRelayApprovalFor === endpointId) this.dismissedRelayApprovalFor = null
    if (this.relayApproval() !== previous) this.onChanged()
  }

  relayApproval(): string | null {
    const endpointId = this.pendingRelayApprovalFor
    return endpointId && endpointId === this.lastStatus?.endpointId && endpointId !== this.dismissedRelayApprovalFor
      ? endpointId : null
  }

  dismissRelayApproval(): void {
    const endpointId = this.relayApproval()
    if (!endpointId) return
    this.dismissedRelayApprovalFor = endpointId
    this.onChanged()
  }

  private clearExpiredPairings(): void {
    for (const [id, pairing] of this.pairings) {
      if (pairing.expiresAt <= Date.now()) this.pairings.delete(id)
    }
  }

  private request(method: string, params: object = {}): Promise<unknown> {
    const child = this.child
    if (!child || this.state !== 'ready') return Promise.reject(new Error('EarLink is not ready.'))
    const id = String(this.nextId++)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error('EarLink did not respond.')), replyTimeoutMs)
      const finish = () => {
        clearTimeout(timer)
        this.pending.delete(id)
      }
      const fail = (error: Error) => { finish(); reject(error) }
      this.pending.set(id, { resolve: result => { finish(); resolve(result) }, reject: fail })
      child.stdin.write(JSON.stringify({ id, method, params }) + '\n', error => { if (error) fail(error) })
    })
  }

  async status(): Promise<EarLinkStatus> {
    if (this.state === 'ready') {
      const child = this.child
      try {
        const status = readStatus(await this.request('status'))
        if (child === this.child) this.lastStatus = status
      } catch (error) {
        if (child === this.child) child?.kill()
        throw error
      }
    }
    this.clearExpiredPairings()
    return {
      state: this.state,
      endpointId: this.lastStatus?.endpointId ?? null,
      peers: this.lastStatus?.peers ?? [],
      pairings: Array.from(this.pairings.values(), ({ requestId, endpointId, name }) => ({ requestId, endpointId, name })),
    }
  }

  async invite(): Promise<EarLinkInvite> {
    const { qr_png: qrPng, text, expires_in_ms: expiresInMs } = object(await this.request('invite'))
    if (!matches(qrPng, /^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/) || qrPng.length > 200_000
      || !matches(text, /^earlink-pair:[A-Za-z0-9_-]+$/) || text.length > 8192
      || typeof expiresInMs !== 'number' || !Number.isSafeInteger(expiresInMs) || expiresInMs <= 0 || expiresInMs > 300_000) {
      throw new Error('EarLink returned an invalid pairing code.')
    }
    this.invitation = { text, expiresAt: Date.now() + expiresInMs }
    return { qrPng, text, expiresInMs }
  }

  inviteCode(): string {
    if (!this.invitation || this.invitation.expiresAt <= Date.now()) throw new Error('The pairing code has expired.')
    return this.invitation.text
  }

  async respond(requestId: unknown, approved: unknown): Promise<void> {
    this.clearExpiredPairings()
    if (typeof requestId !== 'string' || typeof approved !== 'boolean' || !this.pairings.has(requestId)) {
      throw new Error('This pairing request has expired.')
    }
    try {
      const { accepted } = object(await this.request('pairing.respond', { request_id: requestId, approved }))
      if (accepted !== true) throw new Error('EarLink did not accept the pairing response.')
      if (approved) this.invitation = null
    } finally {
      this.pairings.delete(requestId)
      this.onChanged()
    }
  }

  async remove(endpointId: unknown): Promise<void> {
    if (!matches(endpointId, endpointPattern)) throw new Error('Unknown EarLink device.')
    const { removed } = object(await this.request('peer.remove', { endpoint_id: endpointId }))
    if (removed !== true) throw new Error('EarLink did not remove the device.')
    this.onChanged()
  }

  async recordings(): Promise<EarLinkRecording[]> {
    if (this.state !== 'ready') return this.cachedRecordings
    const { recordings } = object(await this.request('recording.list', { limit: 100 }))
    if (!Array.isArray(recordings) || recordings.length > 100) throw new Error('EarLink returned invalid recordings.')
    this.cachedRecordings = recordings.flatMap(value => {
      const { id, endpoint_id: endpointId, name: label, started_at_ms: startedAtMs, ended_at_ms: endedAtMs, size, path } = object(value)
      if (!matches(id, recordingPattern) || !matches(endpointId, endpointPattern) || !name(label)
        || path !== `imports/${endpointId}/${id}/recording.m4a`
        || !timestamp(startedAtMs) || !timestamp(endedAtMs) || endedAtMs < startedAtMs
        || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) return []
      return [{ id, endpointId, startedAtMs, endedAtMs }]
    })
    return this.cachedRecordings
  }

  async recordingPath(endpointId: unknown, id: unknown): Promise<string> {
    if (!matches(endpointId, endpointPattern) || !matches(id, recordingPattern)
      || !this.cachedRecordings.some(record => record.endpointId === endpointId && record.id === id)) {
      throw new Error('Unknown EarLink recording.')
    }
    const root = await realpath(this.root)
    const expected = join('imports', endpointId, id, 'recording.m4a')
    const file = await realpath(join(root, expected))
    if (relative(root, file) !== expected || !(await stat(file)).isFile()) throw new Error('The EarLink recording is unavailable.')
    return file
  }
}
