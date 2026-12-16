import type { McpCheck } from '../shared/mcp.js'
import { probeMcp } from './mcp.js'
import { open, unlink } from 'node:fs/promises'
import type { Change, Original, OriginalFilter, OriginalPage, Part, Scope } from '../shared/cloud.js'
import * as contract from './cloud-contract.js'
import type { ApplicationPage, AutomaticNoteDetail, CoverageTrack, DayRange, EarPage, EarRecord, Failure, Identity, RuntimeState, RecordKind, Result, WeekCoverage } from '../shared/ear.js'
import type { CloudModule, ModuleRevision, ModuleSettings } from '../shared/modules.js'
import { cloudModules, frontendPath, moduleId, ModuleResponseError, moduleRevisions, moduleSettings, revisionNumber, settingValues } from './module-api.js'

import { joinSpeakers } from './speaker-evidence.js'

import { processingStages, workerPhases, workerSubstages, type UploadProgress } from '../shared/ear.js'
import { noteStates, type RecordingNoteProgress } from '../shared/recording-note.js'

const unavailable = Symbol('unavailable')

class EarError extends Error {
  constructor(readonly code: Failure, readonly status?: number) { super(code) }
}

const transientProgressStatuses = new Set([408, 500, 502, 503, 504])

export function connectionOrigin(value: string): string | null {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/'
      || url.search || url.hash) return null
    return url.origin
  } catch {
    return null
  }
}

const feedbackIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new EarError('invalid_response')
  }
  return value as Record<string, unknown>
}

function time(value: unknown): string | null {
  if (value === null) return null
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return value
  throw new EarError('invalid_response')
}

// The wire uses Python datetime precision. Date.parse alone truncates microseconds,
// which could admit a citation lying just outside the original recording.
function instant(value: string | null): number {
  const match = value && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.(\d{1,6}))?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)
  if (!match || value === null) throw new EarError('invalid_response')
  const millis = Date.parse(value)
  const micros = millis * 1000 + Number((match[1] ?? '').padEnd(6, '0').slice(3))
  if (!Number.isSafeInteger(micros)) throw new EarError('invalid_response')
  return micros
}

function utcSecond(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return false
  const time = new Date(value)
  return Number.isFinite(time.getTime()) && time.toISOString() === value.replace('Z', '.000Z')
}

function dayRange(value: unknown): value is DayRange {
  if (value === null || typeof value !== 'object') return false
  const { start, end } = value as Record<string, unknown>
  if (!utcSecond(start) || !utcSecond(end)) return false
  const duration = Date.parse(end) - Date.parse(start)
  return duration > 0 && duration <= 26 * 60 * 60 * 1000
}

function coverageTrack(value: unknown, days: DayRange[]): CoverageTrack {
  const track = object(value)
  const { state, days: bits } = track
  if ((state !== 'ready' && state !== 'partial' && state !== 'unavailable')
    || !Array.isArray(bits) || bits.length !== days.length) throw new EarError('invalid_response')
  const masks = days.map((day, index) => {
    const slots = state === 'unavailable' ? 0 : Math.ceil((Date.parse(day.end) - Date.parse(day.start)) / 300_000)
    const mask = bits[index]
    if (typeof mask !== 'string' || mask.length !== slots || /[^01]/.test(mask)) {
      throw new EarError('invalid_response')
    }
    return mask
  })
  return { state, days: masks }
}

function record(data: unknown, kind: RecordKind): EarRecord {
  const row = object(data)
  const payload = object(row.payload)
  const text = kind === 'artifact' ? payload.body_md : payload.text
  if (row.data_type !== kind || typeof row.id !== 'string' || !idPattern.test(row.id)
    || typeof text !== 'string') throw new EarError('invalid_response')

  const ids = kind === 'artifact' ? payload.evidence_ids : []
  if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && idPattern.test(id))) {
    throw new EarError('invalid_response')
  }

  const provenance = optionalObject(payload.provenance)
  const citationVersion = kind === 'artifact' && row.status === 'active' && row.writer === 'extraction' &&
    provenance?.scope === 'recording' && optionalObject(provenance.recording)?.data_type === 'audio_ref' && validVersion(row.version)
    ? row.version : undefined
  return { id: row.id, start: time(row.event_start), end: time(row.event_end), text, evidenceIds: ids,
    ...(citationVersion === undefined ? {} : { citationVersion }) }
}

function validVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 2147483647
}

function optionalObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function uuid(value: unknown): value is string {
  return typeof value === 'string' && feedbackIdPattern.test(value)
}

type Fetch = typeof fetch
type Credentials = { origin: string; token: string }
type Active = Credentials & { subject: string; role: 'user' | 'admin' }

export class EarSession {
  private readonly noteAdmissions = new Map<string, 'checking' | 'pending' | 'submission_unknown'>()
  private active: Active | null = null
  private probing?: Active

  async checkMcp(executable: string): Promise<McpCheck> {
    const active = this.active
    if (!active) return 'not_signed_in'
    if (this.probing === active) return 'busy'
    this.probing = active
    try {
      const result = await probeMcp(executable, active.origin, active.token, this.lifetime.signal)
      return active === this.active ? result : 'not_signed_in'
    } finally {
      if (this.probing === active) this.probing = undefined
    }
  }
  private lifetime = new AbortController()
  private moduleViews = new Map<string, string>()

  constructor(
    readonly origin: string | null,
    private readonly request: Fetch = fetch,
    private readonly onExpired: () => void = () => {},
  ) {}

  disconnect(): void {
    this.moduleViews.clear()
    this.active = null
    this.lifetime.abort()
    this.lifetime = new AbortController()
  }

  async connect(token: unknown, role: 'user' | 'admin' | 'account' = 'user'): Promise<Result<Identity>> {
    this.disconnect()
    if (!this.origin) return { ok: false, error: 'unconfigured' }
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token.trim())) {
      return { ok: false, error: 'invalid_token' }
    }

    const credentials = { origin: this.origin, token: token.trim() }
    return this.perform(async signal => {
      const identity = object(await this.get(credentials, '/v1/me', signal))
      if (typeof identity.subject !== 'string' || !identity.subject || (identity.role !== 'user' && identity.role !== 'admin') || (role !== 'account' && identity.role !== role)) {
        throw new EarError(identity.role === 'admin' || identity.role === 'user' ? 'forbidden' : 'invalid_response')
      }
      if (role === 'admin') await this.get(credentials, '/v1/settings/modules', signal)
      if (signal.aborted) throw new EarError('disconnected')
      this.active = { ...credentials, subject: identity.subject, role: identity.role }
      return { subject: identity.subject, role: identity.role }
    })
  }

  get account() { return this.active?.subject }
  get isAdmin() { return this.active?.role === 'admin' }

  runtime(initialize: boolean): Promise<Result<RuntimeState>> {
    return this.authorized(async (active, signal) => {
      let capabilities
      try {
        capabilities = object(await this.get({ origin: active.origin, token: '' }, '/v1/session', signal))
      } catch (error) {
        if (error instanceof EarError && error.code === 'not_found') return 'unsupported'
        throw error
      }
      const managed = capabilities.multiuser === true && capabilities.managed_accounts === true
      const accessible = async () => {
        const data = await this.get(active, '/v1/session', signal, undefined, 'GET', 200, 65536,
          'personal_lane_unavailable')
        if (data === unavailable) return false
        object(data)
        return true
      }
      if (managed && await accessible()) return 'ready'
      if (capabilities.managed_account_runtime !== true) return managed ? 'unavailable' : 'unsupported'
      const path = '/v1/settings/account-runtime'
      let { state } = object(await this.get(active, path, signal, undefined, 'GET', 200))
      if (initialize && state === 'uninitialized') {
        const result = await this.get(active, path, signal, {}, 'POST', 'runtime', 65536, 'standby_slot_unavailable')
        if (result === unavailable) return 'standby'
        state = object(result).state
      }
      if (state === 'ready' && managed && !await accessible()) return 'unavailable'
      if (state === 'uninitialized' || state === 'pending' || state === 'ready' || state === 'blocked') return state
      throw new EarError('invalid_response')
    })
  }

  pairDesktop(endpoint: string): Promise<Result<{ invite: string; deviceId: string }>> {
    return this.authorized(async (active, signal) => {
      const result = object(await this.get(active, '/v1/devices/invitations', signal,
        { device_type: 'desktop' }, 'POST', 201))
      if (typeof result.link !== 'string') throw new EarError('invalid_response')
      const link = new URL(result.link)
      const token = link.searchParams.get('token')
      if (link.protocol !== 'ear-device-pair:' || link.host || link.pathname || link.hash ||
          link.searchParams.size !== 2 || link.searchParams.get('origin') !== active.origin ||
          !token || !/^[A-Za-z0-9_-]{24,128}$/.test(token)) throw new EarError('invalid_response')
      const reply = object(await this.get({ origin: active.origin, token: '' }, '/v1/devices/redeem',
        signal, { token, endpoint_id: endpoint, name: 'EAR Desktop' }, 'POST', 200))
      if (typeof reply.invite !== 'string' || !reply.invite.startsWith('earlink-pair:') ||
          typeof reply.device_id !== 'string' || !/^desktop_[0-9a-f]{32}$/.test(reply.device_id)) throw new EarError('invalid_response')
      return { invite: reply.invite, deviceId: reply.device_id }
    })
  }

  checkDevice(endpoint: string, id: string): Promise<Result<boolean>> {
    return this.authorized(async (active, signal) => {
      const { devices } = object(await this.get(active, '/v1/devices', signal))
      if (!Array.isArray(devices)) throw new EarError('invalid_response')
      return devices.some(item => item.device_type === 'desktop' && item.endpoint_id === endpoint && item.device_id === id)
    })
  }

  originals(filter: OriginalFilter, before: string | null): Promise<Result<OriginalPage>> {
    return this.authorized(async (active, signal) => {
      const query = new URLSearchParams({ limit: '25' })
      contract.check(before === null || contract.receipt(before))
      if (before) query.set('before', before)
      for (const key of ['kind', 'source', 'since', 'until'] as const) {
        const value = contract.row(filter)[key]
        contract.check(typeof value === 'string' && value.length <= 256)
        if (value) query.set(key, value)
      }
      const page = object(await this.get(active, '/v1/materials?' + query, signal, undefined, 'GET', 200))
      const next = page.next_before
      contract.check(Array.isArray(page.items) && page.items.length <= 25)
      const items = page.items.map(value => contract.original(value))
      contract.check(new Set(items.map(item => item.id)).size === items.length)
      contract.check(items.every(item => item.id !== before &&
        (!filter.kind || item.kind === filter.kind) && (!filter.source || item.source === filter.source) &&
        (!filter.since || Date.parse(item.captured) >= Date.parse(filter.since)) &&
        (!filter.until || Date.parse(item.captured) < Date.parse(filter.until))))
      contract.check(next === null || (items.length === 25 && contract.receipt(next) && next !== before && next === items.at(-1)?.id))
      return { items, next }
    })
  }

  private async readOriginal(active: Active, signal: AbortSignal, id: string) {
    contract.check(contract.receipt(id))
    return contract.original(await this.get(active, '/v1/materials/' + id, signal, undefined, 'GET', 200), id)
  }

  original(id: string) {
    return this.authorized((active, signal) => this.readOriginal(active, signal, id))
  }

  progress(id: string) {
    return this.authorized(async (active, signal) => {
      contract.check(contract.receipt(id))
      return contract.progress(await this.get(active, '/v1/materials/' + id + '/processing', signal, undefined, 'GET', 200), id)
    })
  }

  lines(id: string, part: Part, cursor: string | null) {
    return this.authorized(async (active, signal) => {
      contract.check(contract.receipt(id) && (part === 'transcript' || part === 'ambient'))
      contract.check(cursor === null || (typeof cursor === 'string' && cursor.length > 0 && cursor.length <= 8192))
      const query = new URLSearchParams({ part })
      if (cursor) query.set('cursor', cursor)
      return contract.lines(await this.get(active, '/v1/materials/' + id + '/records?' + query, signal, undefined, 'GET', 200, 4 << 20), part, cursor)
    })
  }

  deleteOriginal(id: string, confirm: (item: Original) => Promise<boolean>) {
    return this.authorized(async (active, signal) => {
      const item = await this.readOriginal(active, signal, id)
      if (!await confirm(item)) return false
      signal.throwIfAborted()
      await this.get(active, '/v1/materials/' + id, signal, undefined, 'DELETE', 204)
      return true
    })
  }

  private async content(active: Active, signal: AbortSignal, item: Original, write: (bytes: Uint8Array) => Promise<void>) {
    const response = await this.request(new URL('/v1/materials/' + item.id + '/content', active.origin), {
      method: 'GET', headers: { Authorization: 'Bearer ' + active.token }, redirect: 'manual', cache: 'no-store',
      signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
    })
    if (response.status !== 200 || !response.body || response.headers.get('content-length') !== String(item.size)) {
      await response.body?.cancel().catch(() => {})
      if (response.status === 401) throw new EarError('unauthorized')
      if (response.status === 403) throw new EarError('forbidden')
      if (response.status === 404) throw new EarError('not_found')
      throw new EarError('invalid_response')
    }
    let size = 0
    const reader = response.body.getReader()
    try {
      for (;;) {
        const chunk = await reader.read()
        if (chunk.done) break
        size += chunk.value.length
        contract.check(size <= item.size)
        signal.throwIfAborted()
        await write(chunk.value)
      }
      contract.check(size === item.size)
      signal.throwIfAborted()
    } finally { await reader.cancel().catch(() => {}) }
  }

  audio(id: string) {
    return this.authorized(async (active, signal) => {
      const item = await this.readOriginal(active, signal, id)
      contract.check(item.kind === 'recording_audio' && ['audio/mp4', 'audio/wav'].includes(item.mediaType) && item.size <= 32 << 20)
      const data = new Uint8Array(item.size)
      let offset = 0
      await this.content(active, signal, item, async bytes => { data.set(bytes, offset); offset += bytes.length })
      return data
    })
  }

  exportOriginal(id: string, choose: (item: Original) => Promise<string | undefined>) {
    return this.authorized(async (active, signal) => {
      const item = await this.readOriginal(active, signal, id)
      const path = await choose(item)
      if (!path) return false
      signal.throwIfAborted()
      const file = await open(path, 'wx', 0o600)
      try {
        await this.content(active, signal, item, chunk => file.writeFile(chunk))
        await file.sync()
        await file.close()
        return true
      } catch (error) {
        await file.close().catch(() => {})
        await unlink(path).catch(() => {})
        throw error
      }
    })
  }

  private policyPath(active: Active, scope: Scope) {
    if (scope === 'account') return '/v1/settings/module-controls'
    if (scope === 'global' && active.role === 'admin') return '/v1/settings/system/module-controls'
    throw new EarError('forbidden')
  }

  controls(scope: Scope) {
    return this.authorized(async (active, signal) => {
      const data = object(await this.get(active, this.policyPath(active, scope), signal, undefined, 'GET', 200, 512 << 10))
      contract.check(data.scope === scope && Array.isArray(data.modules) && data.modules.length <= 32)
      const items = data.modules.map(item => contract.control(item, scope))
      contract.check(new Set(items.map(item => item.id)).size === items.length)
      return items
    })
  }

  control(scope: Scope, id: string) {
    return this.authorized(async (active, signal) => {
      contract.check(moduleId(id))
      const path = this.policyPath(active, scope) + '/' + id
      return contract.detail(await this.get(active, path, signal, undefined, 'GET', 200, 512 << 10), scope, id)
    })
  }

  saveControl(scope: Scope, id: string, change: Change) {
    return this.authorized(async (active, signal) => {
      contract.check(moduleId(id))
      const path = this.policyPath(active, scope) + '/' + id
      // Recheck the scope on the shared endpoint before any mutation.
      const current = contract.detail(await this.get(active, path, signal, undefined, 'GET', 200, 512 << 10), scope, id)
      const { revision, enabled, values } = contract.row(change)
      if (revision !== current.revision) throw new EarError('conflict')
      if (typeof enabled !== 'boolean' || (enabled !== current.enabled && (current.owner || values !== undefined)) ||
          (values === undefined && enabled === current.enabled)) throw new EarError('invalid_input')
      let validated
      if (values !== undefined) {
        if (!current.hasFields) throw new EarError('invalid_input')
        try { validated = contract.validateValues(current.fields, values) }
        catch { throw new EarError('invalid_input') }
      }
      const body = { enabled, expected_revision: revision, ...(validated ? { values: validated } : {}) }
      const saved = contract.detail(await this.get(active, path, signal, body, 'PUT', 200, 512 << 10), scope, id)
      contract.check(saved.enabled === enabled)
      return saved
    })
  }


  private async dialogueRules(active: Active, signal: AbortSignal) {
    const drafts = new Set<string>()
    const hidden = new Set<string>()
    const analyses = new Set<string>()
    const cursors = new Set<string>()
    const query = new URLSearchParams({ limit: '20' })
    for (;;) {
      const page = object(await this.get(active, '/v1/records/rule?' + query, signal))
      if (!Array.isArray(page.items)) throw new EarError('invalid_response')
      for (const raw of page.items) {
        const rule = object(raw)
        const scope = optionalObject(rule.payload)?.scope
        if (typeof rule.id === 'string' && (scope === '桌面 AI 对话摘记' || scope === '桌面 AI 对话分析')) {
          hidden.add(rule.id)
          if (scope === '桌面 AI 对话摘记') drafts.add(rule.id)
        } else if (typeof rule.id === 'string' && scope === '桌面 AI 对话分析（分段版）') {
          analyses.add(rule.id)
        }
      }
      const next = page.next_cursor
      if (next === null) break
      if (typeof next !== 'string' || !next || cursors.has(next) || cursors.size >= 100) {
        throw new EarError('invalid_response')
      }
      cursors.add(next)
      query.set('cursor', next)
    }
    return { hidden, analyses, drafts }
  }

  // The archive receipt is not an analysis receipt. Require a published artifact covering
  // the user turn in the account's dialogue rule, never infer success from elapsed time.
  async dialogueStage(at: string) {
    const t = Date.parse(at)
    if (!Number.isFinite(t)) return 'unknown'
    const result = await this.authorized(async (active, signal) => {
      const second = Math.floor(t / 1000) * 1000
      const iso = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z')
      const query = new URLSearchParams({ limit: '20', start: iso(second), end: iso(second + 1000) })
      const { drafts, analyses } = await this.dialogueRules(active, signal)
      let found = false
      for (let i = 0; i < 10; i++) {
        const page = object(await this.get(active, '/v1/records/artifact?' + query, signal))
        if (!Array.isArray(page.items)) throw new EarError('invalid_response')
        for (const raw of page.items) {
          const row = object(raw)
          const p = object(row.payload)
          if (row.status !== 'active' || row.writer !== 'extraction' || typeof p.rule_id !== 'string' ||
            !Array.isArray(p.source_evidence_ids) || !p.source_evidence_ids.length ||
            typeof p.body_md !== 'string' || !p.body_md.trim() ||
            !(Date.parse(String(row.event_start)) <= t && Date.parse(String(row.event_end)) > t)) continue
          if (analyses.has(p.rule_id)) return 'complete'
          if (drafts.has(p.rule_id)) found = true
        }
        if (!page.next_cursor) break
        query.set('cursor', String(page.next_cursor))
      }
      return found ? 'analyzing' : 'waiting'
    })
    return result.ok ? result.value : 'unknown'
  }

  // Resolve rule IDs per account. Never classify recordings by the wording of a note.
  private async visibleNotes(active: Active, signal: AbortSignal, items: unknown[]) {
    const hasSources = (payload: Record<string, unknown>) =>
      typeof payload.rule_id === 'string' && Array.isArray(payload.source_evidence_ids) && payload.source_evidence_ids.length > 0
    if (!items.some(x => hasSources(object(object(x).payload)))) return items
    const { hidden, analyses } = await this.dialogueRules(active, signal)
    return items.flatMap(raw => {
      const row = object(raw)
      const payload = object(row.payload)
      const rule = payload.rule_id
      if (!hasSources(payload) || typeof rule !== 'string') return [raw]
      if (hidden.has(rule)) return []
      if (!analyses.has(rule) || typeof payload.body_md !== 'string') return [raw]
      const text = payload.body_md.split('\n\n').map(part =>
        part.length > 120 ? part.split(/(?<=[。！？])\s*/u).filter(Boolean).join('\n\n') : part
      ).join('\n\n')
      return [{ ...row, payload: { ...payload, body_md: text } }]
    })
  }

  async application(app: unknown, cursor: unknown, range?: DayRange): Promise<Result<ApplicationPage>> {
    const kind = app === 'todo' ? 'action_suggestion' : app === 'weekly_report' ? 'artifact'
      : app === 'person_memory' ? 'person' : null
    const invalid = { ok: false, error: 'invalid_input' } as const
    if (!kind || (cursor !== null && (typeof cursor !== 'string' || !cursor || cursor.length > 8192))) return invalid
    const query = new URLSearchParams({ limit: '20' })
    if (cursor) query.set('cursor', cursor)
    if (kind === 'artifact') {
      if (!range || !utcSecond(range.start) || !utcSecond(range.end)) return invalid
      const span = Date.parse(range.end) - Date.parse(range.start)
      if (!(span > 0 && span <= 170 * 3600000)) return invalid
      query.set('start', range.start)
      query.set('end', range.end)
    }
    return this.authorized(async (active, signal) => {
      const page = object(await this.get(active, '/v1/records/' + kind + '?' + query,
        signal, undefined, 'GET', 200, 2 * 1024 * 1024))
      const nextCursor = page.next_cursor
      if (!Array.isArray(page.items) || page.items.length > 20 || (nextCursor !== null &&
          (typeof nextCursor !== 'string' || !nextCursor || nextCursor.length > 8192 || cursor === nextCursor))) {
        throw new EarError('invalid_response')
      }
      const visible = kind === 'artifact' ? await this.visibleNotes(active, signal, page.items) : page.items
      const items = visible.flatMap(value => {
        const item = object(value)
        const id = item.id
        if (item.data_type !== kind || typeof id !== 'string' || !idPattern.test(id)) throw new EarError('invalid_response')
        if (item.status !== 'active') return []
        const payload = object(item.payload)
        if (kind === 'action_suggestion' && payload.state !== 'pending') return []
        const action = kind === 'action_suggestion' ? object(payload.action) : null
        const title = action ? action.title : kind === 'person' ? payload.name : payload.body_md
        if (typeof title !== 'string' || !title.trim()) return []
        const detail = action ? (typeof action.notes === 'string' ? action.notes : '')
          : kind === 'person' ? '关联参考 ' + (Array.isArray(payload.references) ? payload.references.length : 0) + ' 条'
          : '来源证据 ' + (Array.isArray(payload.evidence_ids) ? payload.evidence_ids.length : 0) + ' 条'
        const at = time((action ? action.due_at ?? action.start : item.event_start) ?? null)
        return [{ id, title, detail, at }]
      })
      return { items, nextCursor }
    })
  }

  async records(kind: unknown, cursor: unknown, day: unknown): Promise<Result<EarPage>> {
    if ((kind !== 'transcript_segment' && kind !== 'artifact') || !dayRange(day)
      || (cursor !== null && (typeof cursor !== 'string' || cursor.length > 8192))) {
      return { ok: false, error: 'invalid_response' }
    }
    return this.authorized(async (active, signal) => {
      const query = new URLSearchParams({ limit: '20', start: day.start, end: day.end })
      if (cursor !== null) query.set('cursor', cursor)
      const page = object(await this.get(active, `/v1/records/${kind}?${query}`, signal))
      if (!Array.isArray(page.items)
        || (page.next_cursor !== null && (typeof page.next_cursor !== 'string'
          || !page.next_cursor || page.next_cursor === cursor))) throw new EarError('invalid_response')
      if (page.items.length > 20) throw new EarError('invalid_response')
      const visible = kind === 'artifact' ? await this.visibleNotes(active, signal, page.items) : page.items
      const items = visible.map(item => record(item, kind))
      if (kind === 'transcript_segment') await this.speakers(active, signal, items, page.items)
      return { items, nextCursor: page.next_cursor }
    })
  }

  async weekCoverage(value: unknown): Promise<Result<WeekCoverage>> {
    const days = Array.isArray(value) ? Array.from(value) : []
    if (days.length !== 7 || !days.every(dayRange)
      || days.some((day, index) => index > 0 && day.start !== days[index - 1].end)) {
      return { ok: false, error: 'invalid_response' }
    }
    return this.authorized(async (active, signal) => {
      const query = new URLSearchParams({ days: days.map(day => `${day.start}/${day.end}`).join(',') })
      const coverage = object(await this.get(active, `/v1/week-coverage?${query}`, signal))
      if (coverage.slot_seconds !== 300) throw new EarError('invalid_response')
      return {
        timeline: coverageTrack(coverage.timeline, days),
        activity: coverageTrack(coverage.activity, days),
      }
    })
  }

  async uploadProgress(id: unknown): Promise<Result<UploadProgress>> {
    if (typeof id !== 'string' || !feedbackIdPattern.test(id)) return { ok: false, error: 'invalid_input' }
    return this.authorized(async (active, signal) => {
      const { progress } = await this.recordingProgress(active, id, signal).catch(error => {
        if (error instanceof EarError && error.status !== undefined && transientProgressStatuses.has(error.status)) {
          throw new EarError('progress_unavailable')
        }
        throw error
      })
      const local = this.noteAdmissions.get(JSON.stringify([active.subject, id]))
      if (active.role !== 'user' && progress.manualNote?.status === 'ready') progress.manualNote = null
      if (progress.manualNote?.status === 'ready' && (local === 'pending' || local === 'submission_unknown')) {
        progress.manualNote = { status: local }
      }
      return progress
    })
  }

  async readAutomaticNote(receipt: unknown, expectedArtifactId: unknown): Promise<Result<AutomaticNoteDetail>> {
    if (typeof receipt !== 'string' || !feedbackIdPattern.test(receipt) ||
        typeof expectedArtifactId !== 'string' || !feedbackIdPattern.test(expectedArtifactId)) {
      return { ok: false, error: 'invalid_input' }
    }
    return this.authorized(async (active, signal) => {
      const note = await this.recordingArtifact(active, signal, expectedArtifactId, receipt)
      return { text: note.item.text, citationVersion: note.version, citationCount: note.item.evidenceIds.length }
    })
  }

  private async recordingArtifact(active: Active, signal: AbortSignal, artifactId: string, receipt: string | null,
    expectedVersion?: number) {
    if (active.role !== 'user') throw new EarError('forbidden')
    if (receipt !== null) {
      const { progress } = await this.recordingProgress(active, receipt, signal)
      if (!progress.automaticNote) throw new EarError('not_found')
      if (progress.automaticNote.artifactId !== artifactId) throw new EarError('conflict')
    }
    signal.throwIfAborted()
    const row = object(await this.get(active, '/v1/records/artifact/' + artifactId, signal, undefined, 'GET', 200))
    const item = record(row, 'artifact')
    const payload = object(row.payload)
    const provenance = object(payload.provenance)
    const recording = object(provenance.recording)
    const upload = provenance.upload_id
    const automatic = receipt !== null || payload.source === 'automatic_upload_recording_note'
    if (item.id !== artifactId || item.citationVersion === undefined || !item.text.trim() ||
        recording.data_type !== 'audio_ref' || !uuid(recording.id) || !validVersion(recording.version) ||
        item.evidenceIds.length > 4096 || !item.evidenceIds.every(uuid) ||
        new Set(item.evidenceIds).size !== item.evidenceIds.length ||
        (receipt !== null && upload !== receipt) ||
        (automatic && (!uuid(upload) || row.depth !== 0 || row.request_event_id !== null ||
          !uuid(row.root_feedback_id) || payload.source !== 'automatic_upload_recording_note' || payload.manual !== false))) {
      throw new EarError('invalid_response')
    }
    if (expectedVersion !== undefined && item.citationVersion !== expectedVersion) throw new EarError('conflict')
    signal.throwIfAborted()
    const audio = object(await this.get(active, '/v1/records/audio_ref/' + recording.id, signal, undefined, 'GET', 200))
    const upstream = optionalObject(object(audio.payload).upstream)
    const start = instant(time(audio.event_start)), end = instant(time(audio.event_end))
    if (audio.id !== recording.id || audio.data_type !== 'audio_ref' || audio.version !== 1 ||
        audio.version !== recording.version || start >= end ||
        (upload !== undefined && (!uuid(upload) || upstream?.record_id !== upload))) throw new EarError('invalid_response')
    return { item, version: item.citationVersion, audio: recording.id, start, end }
  }

  async noteCitation(artifactId: unknown, version: unknown, index: unknown, receipt: unknown): Promise<Result<EarRecord>> {
    if (!uuid(artifactId) || !validVersion(version) || typeof index !== 'number' || !Number.isInteger(index) ||
        index < 0 || index >= 4096 || (receipt !== null && !uuid(receipt))) return { ok: false, error: 'invalid_input' }
    return this.authorized(async (active, signal) => {
      const note = await this.recordingArtifact(active, signal, artifactId, receipt, version)
      const id = note.item.evidenceIds[index]
      if (!id) throw new EarError('not_found')
      signal.throwIfAborted()
      const raw = object(await this.get(active, '/v1/records/transcript_segment/' + id + '?version=1', signal, undefined, 'GET', 200))
      const item = record(raw, 'transcript_segment')
      const start = instant(item.start), end = instant(item.end)
      if (item.id !== id || raw.version !== 1 || object(raw.payload).audio_ref_id !== note.audio || !item.text.trim() ||
          start < note.start || end > note.end || start >= end) throw new EarError('invalid_response')
      await this.speakers(active, signal, [item], [raw])
      return item
    })
  }

  async requestRecordingNote(id: unknown): Promise<Result<RecordingNoteProgress>> {
    if (typeof id !== 'string' || !feedbackIdPattern.test(id)) return { ok: false, error: 'invalid_input' }
    return this.authorized(async (active, signal) => {
      if (active.role !== 'user') throw new EarError('forbidden')
      const key = JSON.stringify([active.subject, id])
      if (this.noteAdmissions.has(key) || this.noteAdmissions.size >= 1024) throw new EarError('conflict')
      this.noteAdmissions.set(key, 'checking')
      try {
        const { submission } = await this.recordingProgress(active, id, signal)
        if (!submission) throw new EarError('conflict')
        signal.throwIfAborted()
        // Once POST starts, an ambiguous response must not permit a new request ID.
        this.noteAdmissions.set(key, 'submission_unknown')
        try {
          const ack = object(await this.get(active, '/v1/feedback', signal, submission, 'POST', 202))
          if (ack.status !== 'accepted' || typeof ack.feedback_id !== 'string' || !feedbackIdPattern.test(ack.feedback_id)) {
            throw new EarError('invalid_response')
          }
          this.noteAdmissions.set(key, 'pending')
          return { status: 'pending' }
        } catch (error) {
          if (error instanceof EarError && ['unauthorized', 'forbidden', 'conflict', 'invalid_input', 'not_found'].includes(error.code)) {
            this.noteAdmissions.delete(key)
            throw error
          }
          return { status: 'submission_unknown' }
        }
      } finally {
        if (this.noteAdmissions.get(key) === 'checking') this.noteAdmissions.delete(key)
      }
    })
  }

  private async recordingProgress(active: Credentials, id: string, signal: AbortSignal) {
    const data = object(await this.get(active, '/v1/dev/recording-progress/' + id, signal, undefined, 'GET', 200))
    const stage = processingStages.find(x => x === data.stage)
    const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
    if (data.record_id !== id || !stage || !count(data.transcripts) || !(data.notes === null || count(data.notes))) throw new EarError('invalid_response')
    const progress: UploadProgress = {
      stage, transcripts: data.transcripts, analysisNotes: data.notes, manualNote: null, automaticNote: null,
    }
    if (data.processing && typeof data.processing === 'object') {
      const { phase: raw, done, total, substage: rawSubstage } = object(data.processing)
      const phase = workerPhases.find(value => value === raw)
      if (phase === 'analyzing') {
        const substage = workerSubstages.find(value => value === rawSubstage)
        progress.processing = substage ? { phase, substage } : { phase }
      } else if (phase === 'transcribing' && count(done) && count(total) && total > 0 && done <= total) {
        progress.processing = { phase, done, total }
      } else if (phase) {
        progress.processing = { phase }
      }
    }
    if (data.automatic_note != null) {
      const auto = object(data.automatic_note)
      if (auto.status !== 'succeeded' || typeof auto.artifact_id !== 'string' || !feedbackIdPattern.test(auto.artifact_id)) {
        throw new EarError('invalid_response')
      }
      if (progress.analysisNotes === 0) throw new EarError('invalid_response')
      if (progress.analysisNotes !== null) progress.analysisNotes -= 1
      progress.automaticNote = { artifactId: auto.artifact_id }
    }
    if (data.manual_note == null) return { progress, submission: null }
    const note = object(data.manual_note)
    const status = noteStates.find(x => x === note.status)
    const artifact = note.artifact_id
    if (!status || (status === 'succeeded'
      ? typeof artifact !== 'string' || !feedbackIdPattern.test(artifact)
      : artifact != null)) {
      throw new EarError('invalid_response')
    }
    progress.manualNote = { status }
    if (status === 'ready' && progress.automaticNote) throw new EarError('invalid_response')
    if (status !== 'ready') return { progress, submission: null }
    const { request_id, target_id, rule_id, expected_version } = note
    const { start, end } = object(note.interval)
    const date = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(v) && Number.isFinite(Date.parse(v))
    if (typeof request_id !== 'string' || !feedbackIdPattern.test(request_id) ||
        typeof target_id !== 'string' || !feedbackIdPattern.test(target_id) || typeof rule_id !== 'string' || !feedbackIdPattern.test(rule_id) ||
        !count(expected_version) || expected_version < 1 || expected_version > 2147483647 || !date(start) || !date(end) ||
        Date.parse(end) <= Date.parse(start) || Date.parse(end) - Date.parse(start) > 20 * 60_000 || data.transcripts === 0) {
      throw new EarError('invalid_response')
    }
    return { progress, submission: { request_id, module: 'extraction',
      command: { kind: 'recording_note', target_id, rule_id, expected_version, interval: { start, end } } } }
  }

  private async speakers(active: Credentials, signal: AbortSignal, items: EarRecord[], raw: unknown[]) {
    const evidenceSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
    await joinSpeakers(items, raw, async path => {
      try { return await this.get(active, path, evidenceSignal, undefined, 'GET', 200) }
      catch (error) {
        if (signal.aborted || (error instanceof EarError && error.code === 'unauthorized')) throw error
        return null // The join marks this group unavailable without failing the transcript.
      }
    }, evidenceSignal)
  }

  async transcript(id: unknown): Promise<Result<EarRecord>> {
    if (typeof id !== 'string' || !idPattern.test(id)) return { ok: false, error: 'not_found' }
    return this.authorized(async (active, signal) => {
      const raw = await this.get(active, '/v1/records/transcript_segment/' + id, signal)
      const item = record(raw, 'transcript_segment')
      if (item.id !== id) throw new EarError('invalid_response')
      await this.speakers(active, signal, [item], [raw])
      return item
    })
  }

  private discovery = 0

  async views(): Promise<Result<CloudModule[]>> {
    const revision = ++this.discovery
    if (!this.origin) return { ok: false, error: 'unconfigured' }
    if (this.active) return this.authorized(async (active, signal) => {
      const modules = cloudModules(await this.get(active, '/v1/web-views', signal), false)
      signal.throwIfAborted()
      if (revision !== this.discovery) throw new EarError('disconnected')
      return this.rememberViews(modules)
    })
    const credentials = { origin: this.origin, token: '' }
    const lifetime = this.lifetime
    const [web, center] = await Promise.all([
      this.perform(async signal => cloudModules(await this.get(credentials, '/v1/web-views', signal), false)),
      this.perform(async signal => this.loopbackDirectory(credentials, signal)),
    ])
    if (lifetime.signal.aborted || revision !== this.discovery) return { ok: false, error: 'disconnected' }
    if (!web.ok && (!center.ok || !center.value.length)) return web
    const byId = new Map((web.ok ? web.value : []).map(item => [item.id, item]))
    if (center.ok) for (const item of center.value) {
      byId.set(item.id, { ...item, frontend: item.frontend ?? byId.get(item.id)?.frontend ?? null })
    }
    return { ok: true, value: this.rememberViews([...byId.values()]) }
  }

  async settings(): Promise<Result<ModuleRevision[]>> {
    return this.authorized(async (active, signal) =>
      moduleRevisions(await this.get(active, '/v1/settings/modules', signal)))
  }

  async moduleSetting(id: unknown): Promise<Result<ModuleSettings>> {
    if (!moduleId(id)) return { ok: false, error: 'invalid_input' }
    return this.authorized(async (active, signal) =>
      moduleSettings(await this.get(active, `/v1/settings/modules/${id}`, signal), id))
  }

  async saveSetting(id: unknown, revision: unknown, values: unknown): Promise<Result<ModuleSettings>> {
    if (!moduleId(id) || !revisionNumber(revision)) return { ok: false, error: 'invalid_input' }
    try { values = settingValues(values) } catch { return { ok: false, error: 'invalid_input' } }
    return this.authorized(async (active, signal) => moduleSettings(
      await this.get(active, `/v1/settings/modules/${id}`, signal, { expected_revision: revision, values }), id,
    ))
  }

  viewAuthorization() {
    const active = this.active
    if (!active) return undefined
    return () => this.active === active ? 'Bearer ' + active.token : null
  }

  moduleView(id: string): string | undefined { return this.moduleViews.get(id) }

  private async loopbackDirectory(credentials: Credentials, signal: AbortSignal): Promise<CloudModule[]> {
    if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(credentials.origin).hostname)) return []
    const capabilities = object(await this.get(credentials, '/v1/session', signal))
    if (capabilities.test_no_auth !== true || capabilities.module_center !== true) return []
    return cloudModules(await this.get(credentials, '/v1/module-center', signal), true)
  }

  private rememberViews(modules: CloudModule[]): CloudModule[] {
    this.moduleViews = new Map(modules.flatMap(module => {
      const path = module.enabled !== false && module.frontend ? frontendPath(module.frontend) : null
      return path ? [[module.id, path] as const] : []
    }))
    return modules
  }

  private async authorized<T>(
    operation: (active: Active, signal: AbortSignal) => Promise<T>,
  ): Promise<Result<T>> {
    const active = this.active
    if (!active) return { ok: false, error: 'disconnected' }
    const result = await this.perform(signal => operation(active, signal))
    if (!result.ok && result.error === 'unauthorized' && this.active === active) {
      this.disconnect()
      this.onExpired()
    }
    return result
  }

  private async perform<T>(operation: (signal: AbortSignal) => Promise<T>): Promise<Result<T>> {
    const signal = this.lifetime.signal
    try {
      const value = await operation(signal)
      return signal.aborted ? { ok: false, error: 'disconnected' } : { ok: true, value }
    } catch (error) {
      if (signal.aborted) return { ok: false, error: 'disconnected' }
      return { ok: false, error: error instanceof EarError ? error.code
        : error instanceof ModuleResponseError ? 'invalid_response' : 'connection' }
    }
  }

  private async get(credentials: Credentials, path: string, signal: AbortSignal, body?: object, method = body ? 'PUT' : 'GET',
    expectedStatus?: number | 'runtime', maxBytes = 64 * 1024, known503?: string): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (credentials.token) headers.Authorization = `Bearer ${credentials.token}`
    if (body || method === 'DELETE') headers.Origin = credentials.origin
    if (body) headers['Content-Type'] = 'application/json'
    const response = await this.request(new URL(path, credentials.origin), {
      headers, method, body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    })
    const inspect503 = known503 !== undefined && response.status === 503
    if (!response.ok && !inspect503) {
      await response.body?.cancel().catch(() => {})
      if (response.status >= 300 && response.status < 400) throw new EarError('redirect')
      if (response.status === 401) throw new EarError('unauthorized')
      if (response.status === 403) throw new EarError('forbidden')
      if (response.status === 404) throw new EarError('not_found')
      if (response.status === 409) throw new EarError('conflict')
      if (response.status === 422) throw new EarError('invalid_input')
      throw new EarError('server', response.status)
    }
    if (!inspect503 && typeof expectedStatus === 'number' && response.status !== expectedStatus) {
      await response.body?.cancel().catch(() => {})
      throw new EarError('invalid_response')
    }
    if (expectedStatus === 204) return null
    try {
      if (expectedStatus !== undefined) {
        const reader = response.body?.getReader()
        if (!reader) throw new EarError('invalid_response')
        const buffer = new Uint8Array(maxBytes)
        let size = 0
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          if (size + chunk.value.byteLength > buffer.length) {
            await reader.cancel().catch(() => {})
            throw new EarError('invalid_response')
          }
          buffer.set(chunk.value, size)
          size += chunk.value.byteLength
        }
        let raw: string
        try { raw = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)) }
        catch { throw new EarError('invalid_response') }
        const data = JSON.parse(raw)
        if (inspect503) {
          if (data?.code === known503) return unavailable
          throw new EarError('server', 503)
        }
        if (expectedStatus === 'runtime') contract.check(response.status === (data?.state === 'pending' ? 202 : 200))
        return data
      }
      return await response.json()
    } catch (error) {
      if (error instanceof SyntaxError) throw new EarError('invalid_response')
      throw error
    }
  }
}
