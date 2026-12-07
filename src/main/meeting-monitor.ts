import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { MeetingAutomationSettings, MeetingAutomationStatus } from '../shared/meeting.js'
import type { DetectedMeeting as MeetingObservation, MeetingProbeResult } from './meeting-probe.js'

type Probe = (providers: MeetingAutomationSettings['providers']) => Promise<MeetingProbeResult>
type Active = { id: string; observation: MeetingObservation; confirmed: boolean; responded: boolean }
const defaults: MeetingAutomationSettings = { enabled: false, mode: 'confirm', providers: { tencent: true, feishu: true }, microphone: true }

function settingsFrom(input: unknown): MeetingAutomationSettings {
  const value = input as Partial<MeetingAutomationSettings> | null
  if (!value || typeof value.enabled !== 'boolean' || typeof value.microphone !== 'boolean'
    || (value.mode !== 'confirm' && value.mode !== 'auto') || typeof value.providers?.tencent !== 'boolean'
    || typeof value.providers.feishu !== 'boolean') throw new Error('会议检测设置无效。')
  return { enabled: value.enabled, mode: value.mode, microphone: value.microphone,
    providers: { tencent: value.providers.tencent, feishu: value.providers.feishu } }
}

const sameMeeting = (a: MeetingObservation | null, b: MeetingObservation) => a?.provider === b.provider && a.pid === b.pid
  && (a.windowId === null || b.windowId === null || a.windowId === b.windowId)

export class MeetingMonitor {
  private settings: MeetingAutomationSettings
  private state: MeetingAutomationStatus['state'] = 'off'
  private timer: NodeJS.Timeout | undefined
  private running = false
  private changeVersion = 0
  private misses = 0
  private previous: MeetingObservation | null = null
  private active: Active | null = null

  constructor(private readonly path: string, private readonly probe: Probe,
    private readonly requestPermission: Probe, private readonly changed: () => void) {
    try { this.settings = settingsFrom(JSON.parse(readFileSync(path, 'utf8'))) }
    catch { this.settings = defaults }
  }

  status(): MeetingAutomationStatus {
    const active = this.active
    return { settings: this.settings, state: this.state, candidate: active && {
      id: active.id, provider: active.observation.provider, exactWindow: active.observation.windowId !== null,
      confirmed: active.confirmed, responded: active.responded,
    } }
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => { void this.poll() }, 3000)
    void this.poll()
  }

  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
    this.changeVersion++
    this.previous = this.active = null
    this.misses = 0
    this.state = 'off'
  }

  save(input: unknown): MeetingAutomationStatus {
    const value = settingsFrom(input)
    mkdirSync(dirname(this.path), { mode: 0o700, recursive: true })
    writeFileSync(`${this.path}.tmp`, JSON.stringify(value), { mode: 0o600 })
    renameSync(`${this.path}.tmp`, this.path)
    this.settings = value
    this.changeVersion++
    if (!value.enabled || this.active && !value.providers[this.active.observation.provider]) {
      this.active = this.previous = null
      this.misses = 0
    }
    if (!value.enabled) this.state = 'off'
    else if (this.state === 'off') this.state = 'checking'
    this.changed()
    void this.poll()
    return this.status()
  }

  async permission(): Promise<MeetingAutomationStatus> {
    if (this.settings.enabled) {
      await this.requestPermission(this.settings.providers)
      await this.poll()
    }
    return this.status()
  }

  async poll(): Promise<void> {
    if (this.running || !this.settings.enabled) return
    this.running = true
    const version = this.changeVersion
    try {
      const result = await this.probe(this.settings.providers).catch((): MeetingProbeResult => ({ state: 'unavailable', meeting: null }))
      if (version !== this.changeVersion) return
      const before = JSON.stringify(this.status())
      this.state = result.state
      const observed = result.state === 'ready' && result.meeting && this.settings.providers[result.meeting.provider]
        ? result.meeting : null
      if (this.active && observed && sameMeeting(this.active.observation, observed)) {
        this.active.observation = observed
        this.active.confirmed = true
        this.misses = 0
      } else if (this.active) {
        const weaker = result.state === 'ready' && result.continuation
        this.active.confirmed = false
        if (weaker && weaker.windowId !== null && weaker.windowId === this.active.observation.windowId
          && sameMeeting(this.active.observation, weaker)) this.misses = 0
        else if (++this.misses >= 3) {
          this.active = null
          this.misses = 0
        }
      }
      if (!this.active && observed && sameMeeting(this.previous, observed)) {
        this.active = { id: randomUUID(), observation: observed, confirmed: true, responded: false }
      }
      this.previous = observed
      if (before !== JSON.stringify(this.status())) this.changed()
    } finally { this.running = false }
  }

  async resolve(id: unknown, choice: unknown): Promise<MeetingObservation | null> {
    const active = this.active
    if (!this.settings.enabled || !active || active.id !== id || active.responded
      || (choice !== 'skip' && choice !== 'confirm' && choice !== 'auto')) return null
    if (choice !== 'skip' && !active.confirmed) return null
    if (choice === 'auto' && (this.settings.mode !== 'auto' || active.observation.windowId === null)) return null
    active.responded = true
    this.changed()
    if (choice === 'skip') return null
    const result = await this.probe(this.settings.providers).catch((): MeetingProbeResult => ({ state: 'unavailable', meeting: null }))
    const weaker = result.continuation
    const continueConfirmedWindow = choice === 'confirm' && weaker && weaker.windowId !== null
      && weaker.windowId === active.observation.windowId ? weaker : null
    const observation = result.state === 'ready' ? result.meeting ?? continueConfirmedWindow : null
    if (active !== this.active || !this.settings.enabled || !observation || !sameMeeting(active.observation, observation)
      || choice === 'auto' && (this.settings.mode !== 'auto' || observation.windowId === null)) return null
    return observation
  }

  retryConfirmation(id: string): void {
    if (this.active?.id !== id || !this.active.responded) return
    this.active.responded = false
    this.changed()
  }
}
