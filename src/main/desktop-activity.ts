import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { PowerMonitor } from 'electron'
import type {
  DesktopActivityBridge, DesktopActivityInterval, DesktopActivityStatus,
} from '../shared/desktop-activity.js'

const launchServices = '/usr/bin/lsappinfo'
const runFile = promisify(execFile)
const intervalFile = 'intervals.jsonl'
const idleSeconds = 60
const pollMs = 2_000
const maxHistoryScanBytes = 1024 * 1024
const powerEvents = ['lock-screen', 'unlock-screen', 'suspend', 'resume'] as const
type PowerEvent = typeof powerEvents[number]
type PowerSource = Pick<PowerMonitor, 'getSystemIdleState'> & NodeJS.EventEmitter
type Application = { appName: string | null; appId: string | null }
type Observation = Application & { kind: DesktopActivityInterval['kind'] }
type ForegroundProbe = (signal: AbortSignal) => Promise<Application>

function validAppName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 255 && value.trim().length > 0 && !/[\p{Cc}\p{Cf}]/u.test(value)
}

function validAppId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z\d.-]{1,255}$/i.test(value)
}

function macForegroundProbe(): ForegroundProbe {
  let last: { asn: string; app: Application } | undefined
  return async signal => {
    const options = { signal, encoding: 'utf8', timeout: 1_000, maxBuffer: 4_096 } as const
    const { stdout } = await runFile(launchServices, ['-currentSession', 'front'], options)
    const asn = stdout.trim()
    if (!/^ASN:0x[\da-f]+-0x[\da-f]+:$/i.test(asn)) throw new Error('Foreground application unavailable')
    if (last?.asn === asn) return last.app

    // Request only the application identity from LaunchServices.
    const { stdout: details } = await runFile(launchServices, ['-currentSession', 'info', '-only', 'bundleID,name', asn], options)
    const name = /^"LSDisplayName"="(.*)"$/m.exec(details)?.[1]
    const id = /^"CFBundleIdentifier"="(.*)"$/m.exec(details)?.[1]
    const app = { appName: validAppName(name) ? name.trim() : null, appId: validAppId(id) ? id : null }
    if (!app.appName && !app.appId) throw new Error('Foreground application unavailable')
    last = { asn, app }
    return app
  }
}

function parseInterval(line: Buffer): DesktopActivityInterval | null {
  if (line.length === 0 || line.length > 4_096) return null
  try {
    const row = JSON.parse(line.toString('utf8')) as DesktopActivityInterval
    const { id, kind, appName, appId, startedAtMs, endedAtMs } = row
    if (typeof id !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(id)
      || !Number.isSafeInteger(startedAtMs) || startedAtMs <= 0 || endedAtMs === null
      || !Number.isSafeInteger(endedAtMs) || endedAtMs <= startedAtMs || endedAtMs > 8.64e15) return null
    if (kind === 'application') {
      if ((!validAppName(appName) && appName !== null) || (!validAppId(appId) && appId !== null)
        || (appName === null && appId === null)) return null
    } else if (!['idle', 'locked', 'suspended'].includes(kind) || appName !== null || appId !== null) {
      return null
    }
    return { id, kind, appName, appId, startedAtMs, endedAtMs }
  } catch {
    return null
  }
}

export class DesktopActivity implements DesktopActivityBridge {
  readonly available: boolean
  private readonly path: string
  private readonly probe: ForegroundProbe | null
  private readonly listeners = new Set<() => void>()
  private enabled = false
  private locked = false
  private suspended = false
  private current: DesktopActivityInterval | null = null
  private error: string | null = null
  private timer: NodeJS.Timeout | null = null
  private query: AbortController | null = null

  constructor(
    private readonly root: string,
    private readonly power: PowerSource,
    probe: ForegroundProbe | null = process.platform === 'darwin' && existsSync(launchServices) ? macForegroundProbe() : null,
  ) {
    this.probe = probe
    this.available = probe !== null
    this.path = join(root, intervalFile)
  }

  private snapshot(): DesktopActivityStatus {
    const state = !this.available ? 'unavailable' : this.error !== null ? 'error'
      : this.current?.kind === 'application' ? 'active' : this.current?.kind ?? 'stopped'
    return { available: this.available, enabled: this.enabled, state, current: this.current, error: this.error }
  }

  async status(): Promise<DesktopActivityStatus> {
    return this.snapshot()
  }

  async start(): Promise<DesktopActivityStatus> {
    if (!this.available || this.enabled) return this.snapshot()
    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
    } catch {
      this.storageFailed()
      return this.snapshot()
    }
    this.error = null
    this.locked = false
    this.suspended = false
    this.enabled = true
    for (const event of powerEvents) this.power.on(event, this.powerListeners[event])
    await this.refresh()
    return this.snapshot()
  }

  async stop(): Promise<DesktopActivityStatus> {
    if (!this.enabled) return this.snapshot()
    this.stopSampling()
    try {
      this.finish(Date.now())
      this.error = null
      this.changed()
    } catch {
      this.storageFailed()
    }
    return this.snapshot()
  }

  async dispose(): Promise<void> {
    await this.stop()
    this.listeners.clear()
  }

  onChanged(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private changed(): void {
    for (const listener of this.listeners) listener()
  }

  private readonly powerListeners: Record<PowerEvent, () => void> = {
    'lock-screen': () => { this.locked = true; void this.refresh() },
    'unlock-screen': () => { this.locked = false; void this.refresh() },
    suspend: () => { this.suspended = true; void this.refresh() },
    resume: () => { this.suspended = false; void this.refresh() },
  }

  private clearSample(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.query?.abort()
    this.query = null
  }

  private stopSampling(): void {
    this.enabled = false
    this.clearSample()
    for (const event of powerEvents) this.power.off(event, this.powerListeners[event])
  }

  private storageFailed(): void {
    this.stopSampling()
    this.current = null
    this.error = '无法写入本机桌面活动记录。'
    this.changed()
  }

  private async refresh(): Promise<void> {
    if (!this.enabled || !this.probe) return
    this.clearSample()
    const query = new AbortController()
    this.query = query
    const at = Date.now()
    let observation: Observation | null = null
    try {
      observation = await this.observe(this.probe, query.signal)
    } catch {
      // Close the previous interval when its state can no longer be observed.
    }
    if (this.query !== query) return
    this.query = null
    try {
      this.update(observation, at)
    } catch {
      this.storageFailed()
    }
    if (this.enabled && !this.query) this.timer = setTimeout(() => { void this.refresh() }, pollMs)
  }

  private observe(probe: ForegroundProbe, signal: AbortSignal): Observation | Promise<Observation> {
    const empty = { appName: null, appId: null }
    if (this.suspended) return { ...empty, kind: 'suspended' }
    if (this.locked) return { ...empty, kind: 'locked' }
    const system = this.power.getSystemIdleState(idleSeconds)
    if (system === 'locked' || system === 'idle') return { ...empty, kind: system }
    if (system !== 'active') throw new Error('System activity unavailable')
    return probe(signal).then(app => ({ ...app, kind: 'application' }))
  }

  private finish(at: number): void {
    const previous = this.current
    if (!previous) return
    if (at > previous.startedAtMs) {
      const row = { ...previous, endedAtMs: at }
      appendFileSync(this.path, `${JSON.stringify(row)}\n`, { mode: 0o600, flush: true })
    }
    this.current = null
  }

  private update(observation: Observation | null, at: number): void {
    const previous = this.current
    if (observation && previous?.kind === observation.kind
      && previous.appId === observation.appId && previous.appName === observation.appName) return
    const nextError = observation === null ? '暂时无法读取 macOS 的桌面活动状态。' : null
    if (observation === null && previous === null && this.error === nextError) return
    this.finish(at)
    this.error = nextError
    if (observation) this.current = { ...observation, id: randomUUID(), startedAtMs: at, endedAtMs: null }
    this.changed()
  }

  async recent(limit = 100): Promise<DesktopActivityInterval[]> {
    const count = Number.isSafeInteger(limit) ? Math.max(1, Math.min(500, limit)) : 100
    const file = await open(this.path, 'r').catch(error => {
      if (error?.code === 'ENOENT') return null
      throw error
    })
    if (!file) return []

    // Read backwards so the history view does not load years of intervals into memory.
    const rows: DesktopActivityInterval[] = []
    try {
      let offset = (await file.stat()).size
      const start = Math.max(0, offset - maxHistoryScanBytes)
      const buffer = Buffer.alloc(32 * 1024)
      let prefix = Buffer.alloc(0)
      while (offset > start) {
        const length = Math.min(offset - start, buffer.length)
        offset -= length
        const { bytesRead } = await file.read(buffer, 0, length, offset)
        const data = Buffer.concat([buffer.subarray(0, bytesRead), prefix])
        let end = data.length
        while (end > 0) {
          const newline = data.lastIndexOf(10, end - 1)
          if (newline < 0) break
          const row = parseInterval(data.subarray(newline + 1, end))
          if (row) rows.push(row)
          if (rows.length >= count) return rows
          end = newline
        }
        prefix = data.subarray(0, end)
      }
      if (start === 0) {
        const row = parseInterval(prefix)
        if (row) rows.push(row)
      }
      return rows
    } finally {
      await file.close()
    }
  }
}
