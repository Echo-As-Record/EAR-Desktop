import { spawn, type ChildProcessByStdio } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative } from 'node:path'
import type { Readable, Writable } from 'node:stream'
import type { EarLinkCloudGatewayStatus, EarLinkInvite, EarLinkPairing, EarLinkPeer, EarLinkRecording, EarLinkRelayStatus, EarLinkStatus } from '../shared/earlink.js'
import { connectionOrigin, loopbackHttpOrigin } from './ear-api.js'

const endpointPattern = /^[a-f0-9]{64}$/
const recordingPattern = /^[a-f0-9]{32}$/
const maxFrameLength = 1024 * 1024
const startupTimeoutMs = 60_000
const replyTimeoutMs = 15_000
const gatewayPairTimeoutMs = 40_000
const productionRelay = 'https://relay.mythlink.cn:30000'
const defaultQuicPort = 7842
export const earLinkRelayAdmin = `${productionRelay}/admin/`

type Helper = ChildProcessByStdio<Writable, Readable, null>
type Command = { executable: string; args: string[] }
type Pending = { resolve(value: unknown): void; reject(error: Error): void }
type HelperStatus = Pick<EarLinkStatus, 'endpointId' | 'peers' | 'cloudGateway' | 'receivingEnabled' | 'receivingFiles' | 'importingRecordings'>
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

export function relaySettingsArgs(url: unknown, port: unknown): string[] {
  if (url === '' || url === null) return []
  const origin = typeof url === 'string' && url.length <= 1024 ? connectionOrigin(url) : null
  if (!origin || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Enter an HTTPS relay origin and a UDP port between 1 and 65535.')
  }
  return ['--relay', origin, '--relay-quic-port', String(port)]
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function readCloudGateway(value: unknown): EarLinkCloudGatewayStatus | undefined {
  if (value === undefined) return undefined
  const { revision, state, endpoint_id: endpointId, name: label, relay, local_origin: localOrigin, connected, error } = object(value)
  const validRevision = revision === undefined ? undefined : count(revision)
  if ((revision !== undefined && validRevision === undefined) || (state !== 'unpaired' && state !== 'ready' && state !== 'error')) {
    throw new Error('EarLink returned invalid cloud gateway status.')
  }
  const validEndpoint = endpointId === null ? null : matches(endpointId, endpointPattern) ? endpointId : undefined
  const validName = label === null ? null : name(label) ? label : undefined
  const validRelay = relay === null ? null : typeof relay === 'string' && connectionOrigin(relay) === relay ? relay : undefined
  const validOrigin = localOrigin === null ? null : typeof localOrigin === 'string' ? loopbackHttpOrigin(localOrigin) : null
  const validError = error === null || error === undefined ? null
    : typeof error === 'string' && error.length <= 512 && !/[\p{Cc}\p{Cf}]/u.test(error) ? error : 'Gateway error'
  if (validEndpoint === undefined || validName === undefined || validRelay === undefined
    || (localOrigin !== null && validOrigin === null)
    || typeof connected !== 'boolean'
    || (state === 'ready' && (!validEndpoint || !validOrigin))
    || (state === 'unpaired' && (validEndpoint !== null || validOrigin !== null))) {
    throw new Error('EarLink returned invalid cloud gateway status.')
  }
  return {
    ...(validRevision !== undefined ? { revision: validRevision } : {}),
    state,
    endpointId: validEndpoint,
    name: validName,
    relay: validRelay,
    localOrigin: validOrigin,
    connected,
    error: validError,
  }
}

function readStatus(value: unknown): HelperStatus {
  const { endpoint_id: endpointId, peers, cloud_gateway, receiving_enabled, receiving_files, importing_recordings } = object(value)
  if (!matches(endpointId, endpointPattern) || !Array.isArray(peers)) throw new Error('EarLink returned invalid devices.')
  const cloudGateway = readCloudGateway(cloud_gateway)
  return {
    endpointId,
    ...(cloudGateway !== undefined ? { cloudGateway } : {}),
    receivingEnabled: typeof receiving_enabled === 'boolean' ? receiving_enabled : undefined,
    receivingFiles: count(receiving_files),
    importingRecordings: count(importing_recordings),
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
  private relayState: EarLinkRelayStatus['state'] = 'unchecked'
  private relayCheckedAtMs?: number
  private savingRelay = false
  private invitation: { text: string; expiresAt: number } | null = null
  private cachedRecordings: EarLinkRecording[] = []
  private readonly pairings = new Map<string, PendingPairing>()
  private readonly pending = new Map<string, Pending>()
  private nextId = 1

  constructor(
    private readonly root: string,
    private readonly command: () => Command | null,
    private relayArgs: string[],
    private readonly onChanged: () => void,
    private preferredRelayArgs = relayArgs,
  ) {}

  start(): void {
    if (this.child || this.savingRelay) return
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
    this.relayState = 'unchecked'
    this.relayCheckedAtMs = undefined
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
      service.relayState = 'unchecked'
      service.relayCheckedAtMs = undefined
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
      if (this.child !== child || child.stdin.writableEnded) return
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
            this.state = 'ready'
            this.setLastStatus(status, true)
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
    if (child && !child.stdin.writableEnded) {
      this.state = 'starting'
      child.stdin.end(JSON.stringify({ id: 'shutdown', method: 'shutdown', params: {} }) + '\n')
    }
  }

  private receive(frame: Record<string, unknown>): void {
    if (typeof frame.id === 'string') {
      const request = this.pending.get(frame.id)
      if (frame.error) {
        const message = frame.error !== null && typeof frame.error === 'object' && !Array.isArray(frame.error)
          && typeof (frame.error as Record<string, unknown>).message === 'string'
          ? String((frame.error as Record<string, unknown>).message)
          : 'EarLink could not complete the request.'
        request?.reject(new Error(message))
      } else {
        request?.resolve(frame.result)
      }
      return
    }
    if (frame.method === 'gateway.changed') {
      try {
        const cloudGateway = readCloudGateway(frame.params)
        if (this.lastStatus && cloudGateway) {
          this.setLastStatus({ ...this.lastStatus, cloudGateway }, true)
        }
      } catch {
        // Ignore malformed gateway notifications without tearing down phone reception.
      }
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
    if (frame.method === 'recording.imported' || frame.method === 'recording.state') this.onChanged()
  }

  private receiveRelayAdmission(params: unknown): void {
    if (!this.usesManagedRelay() || this.state !== 'ready'
      || params === null || typeof params !== 'object' || Array.isArray(params)) return
    const { endpoint_id: endpointId, state } = object(params)
    if (!matches(endpointId, endpointPattern) || endpointId !== this.lastStatus?.endpointId
      || (state !== 'checking' && state !== 'online' && state !== 'approval_pending' && state !== 'unavailable')) return

    this.updateRelayState(state, endpointId)
  }

  private updateRelayState(state: 'checking' | 'online' | 'approval_pending' | 'unavailable', endpointId: string): void {
    const previous = this.relayApproval()
    this.relayState = state
    this.relayCheckedAtMs = state === 'checking' ? undefined : Date.now()
    this.pendingRelayApprovalFor = state === 'approval_pending' ? endpointId : null
    if (state === 'online' && this.dismissedRelayApprovalFor === endpointId) this.dismissedRelayApprovalFor = null
    if (this.relayApproval() !== previous) this.onChanged()
  }

  usesManagedRelay(): boolean {
    return this.relayArgs[1] === productionRelay
  }

  knownDeviceId(endpointId: unknown): string {
    this.clearExpiredPairings()
    if (!matches(endpointId, endpointPattern)
      || !(endpointId === this.lastStatus?.endpointId
        || endpointId === this.lastStatus?.cloudGateway?.endpointId
        || this.lastStatus?.peers.some(peer => peer.endpointId === endpointId)
        || Array.from(this.pairings.values()).some(pairing => pairing.endpointId === endpointId))) {
      throw new Error('Unknown EarLink device.')
    }
    return endpointId
  }

  private setLastStatus(status: HelperStatus | null, forceNotify = false): void {
    let merged = status
    const prevGw = this.lastStatus?.cloudGateway
    const nextGw = status?.cloudGateway
    if (merged && prevGw?.revision !== undefined && nextGw?.revision !== undefined && nextGw.revision < prevGw.revision) {
      merged = { ...merged, cloudGateway: prevGw }
    }
    const effectiveGw = merged?.cloudGateway
    const routeChanged = (prevGw?.state === 'ready' ? prevGw.localOrigin : null) !== (effectiveGw?.state === 'ready' ? effectiveGw.localOrigin : null)
      || (prevGw?.state === 'ready' ? prevGw.endpointId : null) !== (effectiveGw?.state === 'ready' ? effectiveGw.endpointId : null)
    this.lastStatus = merged
    if (forceNotify || routeChanged) this.onChanged()
  }

  cloudGatewayRoute(): { origin: string | null; endpointId: string | null } {
    if (this.state !== 'ready') return { origin: null, endpointId: null }
    const gw = this.lastStatus?.cloudGateway
    return gw?.state === 'ready'
      ? { origin: gw.localOrigin, endpointId: gw.endpointId }
      : { origin: null, endpointId: null }
  }

  cloudGatewayOrigin(): string | null {
    return this.cloudGatewayRoute().origin
  }

  async checkRelay(): Promise<EarLinkStatus> {
    const endpointId = this.lastStatus?.endpointId
    const child = this.child
    if (!this.relayArgs.length || !endpointId || this.state !== 'ready') return this.status()
    this.relayState = 'checking'
    this.relayCheckedAtMs = undefined
    this.onChanged()
    try {
      const { state } = object(await this.request('relay.check'))
      if (child === this.child) {
        if (state !== 'online' && state !== 'unavailable' && !(state === 'approval_pending' && this.usesManagedRelay())) {
          throw new Error('EarLink returned an invalid relay status.')
        }
        this.updateRelayState(state, endpointId)
      }
    } catch {
      if (child === this.child && this.relayState === 'checking') this.relayState = 'unchecked'
      throw new Error('EarLink could not check the relay.')
    } finally {
      this.onChanged()
    }
    return this.status()
  }

  async saveRelay(url: unknown, port: unknown, enabled: unknown): Promise<EarLinkStatus> {
    const preferred = relaySettingsArgs(url, port)
    if (typeof enabled !== 'boolean' || (enabled && !preferred.length)) {
      throw new Error('Choose whether to use the configured relay.')
    }
    const args = enabled ? preferred : []
    if (this.savingRelay) throw new Error('EarLink is already applying a relay change.')
    const restart = JSON.stringify(args) !== JSON.stringify(this.relayArgs)
    if (!restart && JSON.stringify(preferred) === JSON.stringify(this.preferredRelayArgs)) return this.status()
    this.savingRelay = true
    const settings = join(this.root, 'relay-settings.json')
    const staging = join(this.root, `.relay-settings-${randomUUID()}`)
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 })
      try {
        await writeFile(staging, JSON.stringify({ enabled, url: preferred[1] ?? null, quicPort: preferred.length ? port : null }), {
          mode: 0o600, flag: 'wx', flush: true,
        })
        await rename(staging, settings)
      } finally {
        await rm(staging, { force: true })
      }
      this.preferredRelayArgs = preferred
      if (!restart) {
        this.onChanged()
        return this.status()
      }
      this.relayArgs = args
      this.relayCheckedAtMs = undefined
      this.relayState = 'unchecked'
      this.pendingRelayApprovalFor = null
      this.dismissedRelayApprovalFor = null
      const child = this.child
      if (child) {
        this.state = 'starting'
        this.invitation = null
        this.onChanged()
        await new Promise<void>(resolve => {
          const timeout = setTimeout(() => child.kill('SIGKILL'), 8_000)
          child.once('close', () => { clearTimeout(timeout); resolve() })
          this.stop()
        })
      }
    } finally {
      this.savingRelay = false
    }
    this.start()
    return this.status()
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

  private request(method: string, params: object = {}, timeoutMs = replyTimeoutMs): Promise<unknown> {
    const child = this.child
    if (!child || this.state !== 'ready') return Promise.reject(new Error('EarLink is not ready.'))
    const id = String(this.nextId++)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(new Error('EarLink did not respond.')), timeoutMs)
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
        if (child === this.child) this.setLastStatus(status)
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
      ...(this.lastStatus?.cloudGateway !== undefined ? { cloudGateway: this.lastStatus.cloudGateway } : {}),
      receivingEnabled: this.lastStatus?.receivingEnabled,
      receivingFiles: this.lastStatus?.receivingFiles,
      importingRecordings: this.lastStatus?.importingRecordings,
      pairings: Array.from(this.pairings.values(), ({ requestId, endpointId, name }) => ({ requestId, endpointId, name })),
      relay: {
        url: this.relayArgs[1] ?? null,
        quicPort: this.relayArgs.length ? Number(this.relayArgs[3] ?? defaultQuicPort) : null,
        state: this.relayArgs.length ? this.relayState : 'disabled',
        checkedAtMs: this.relayCheckedAtMs,
        preferredUrl: this.preferredRelayArgs[1],
        preferredQuicPort: this.preferredRelayArgs.length ? Number(this.preferredRelayArgs[3] ?? defaultQuicPort) : undefined,
      },
    }
  }

  async setReceivingEnabled(enabled: unknown): Promise<EarLinkStatus> {
    if (typeof enabled !== 'boolean') throw new Error('An EarLink recording reception decision is required.')
    const child = this.child
    const result = readStatus(await this.request('recording.set_receiving', { enabled }))
    if (result.receivingEnabled !== enabled || this.child !== child) throw new Error('EarLink did not change recording reception.')
    this.setLastStatus(result, true)
    return this.status()
  }

  async pairGateway(invite: unknown): Promise<EarLinkStatus> {
    if (typeof invite !== 'string') throw new Error('请输入有效的 EarLink 网关配对码（earlink-pair:...）。')
    const trimmed = invite.trim()
    if (!matches(trimmed, /^earlink-pair:[A-Za-z0-9_-]{16,8192}$/)) {
      throw new Error('请输入有效的 EarLink 网关配对码（earlink-pair:...）。')
    }
    const child = this.child
    const status = readStatus(await this.request('gateway.pair', { invite: trimmed }, gatewayPairTimeoutMs))
    if (this.child === child) this.setLastStatus(status, true)
    return this.status()
  }

  async unpairGateway(): Promise<EarLinkStatus> {
    const child = this.child
    const status = readStatus(await this.request('gateway.unpair'))
    if (this.child === child) this.setLastStatus(status, true)
    return this.status()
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
      const {
        id, endpoint_id: endpointId, name: label, peer_name: peerName, started_at_ms: startedAtMs,
        ended_at_ms: endedAtMs, received_at_ms: receivedAtMs, size, path,
      } = object(value)
      if (!matches(id, recordingPattern) || !matches(endpointId, endpointPattern) || !name(label)
        || path !== `imports/${endpointId}/${id}/recording.m4a`
        || !timestamp(startedAtMs) || !timestamp(endedAtMs) || endedAtMs < startedAtMs
        || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0) return []
      return [{
        id, endpointId, startedAtMs, endedAtMs,
        ...(name(peerName) && { peerName }),
        ...(timestamp(receivedAtMs) && { receivedAtMs }),
      }]
    })
    return this.cachedRecordings
  }

  async exportRecording(endpointId: unknown, id: unknown, destination: string): Promise<string> {
    const audio = await this.recordingPath(endpointId, id)
    const source = dirname(audio)
    const manifest = join(source, 'recording.json')
    if (await realpath(manifest) !== manifest || !(await stat(manifest)).isFile()) {
      throw new Error('The EarLink recording manifest is unavailable.')
    }
    const request = object(object(JSON.parse(await readFile(manifest, 'utf8'))).request)
    if (request.id !== id || (request.context !== null && !matches(request.context, recordingPattern))) {
      throw new Error('The EarLink recording manifest is invalid.')
    }
    const context = join(source, 'context.jsonl.gz')
    if (request.context !== null && (await realpath(context) !== context || !(await stat(context)).isFile())) {
      throw new Error('The EarLink recording context is unavailable.')
    }
    const folder = await mkdtemp(join(destination, `EAR-${String(id)}-`))
    try {
      await copyFile(audio, join(folder, 'recording.m4a'))
      if (request.context !== null) await copyFile(context, join(folder, 'context.jsonl.gz'))
      await copyFile(manifest, join(folder, 'recording.json'))
      return folder
    } catch (error) {
      await rm(folder, { recursive: true, force: true })
      throw error
    }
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
