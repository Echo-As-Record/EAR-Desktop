import type { CoverageTrack, DayRange, EarPage, EarRecord, Failure, Identity, RecordKind, Result, WeekCoverage } from '../shared/ear.js'
import type { CloudModule, ModuleRevision, ModuleSettings } from '../shared/modules.js'
import { cloudModules, frontendPath, moduleId, ModuleResponseError, moduleRevisions, moduleSettings, revisionNumber, settingValues } from './module-api.js'

import { joinSpeakers } from './speaker-evidence.js'

import { processingStages, workerPhases, workerSubstages, type UploadProgress } from '../shared/ear.js'
import { noteStates, type RecordingNoteProgress } from '../shared/recording-note.js'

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

  return { id: row.id, start: time(row.event_start), end: time(row.event_end), text, evidenceIds: ids }
}

type Fetch = typeof fetch
type Credentials = { origin: string; token: string }
type Active = Credentials & { subject: string; role: 'user' | 'admin' }

export class EarSession {
  private readonly noteAdmissions = new Map<string, 'checking' | 'pending' | 'submission_unknown'>()
  private active: Active | null = null
  private lifetime = new AbortController()
  private moduleViews = new Map<string, string>()

  constructor(
    readonly origin: string | null,
    private readonly request: Fetch = fetch,
    private readonly onExpired: () => void = () => {},
  ) {}

  disconnect(): void {
    this.active = null
    this.lifetime.abort()
    this.lifetime = new AbortController()
  }

  async connect(token: unknown, role: 'user' | 'admin' = 'user'): Promise<Result<Identity>> {
    this.disconnect()
    if (!this.origin) return { ok: false, error: 'unconfigured' }
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token.trim())) {
      return { ok: false, error: 'invalid_token' }
    }

    const credentials = { origin: this.origin, token: token.trim() }
    return this.perform(async signal => {
      const identity = object(await this.get(credentials, '/v1/me', signal))
      if (typeof identity.subject !== 'string' || !identity.subject || identity.role !== role) {
        throw new EarError(identity.role === 'admin' || identity.role === 'user' ? 'forbidden' : 'invalid_response')
      }
      if (role === 'admin') await this.get(credentials, '/v1/settings/modules', signal)
      if (signal.aborted) throw new EarError('disconnected')
      this.active = { ...credentials, subject: identity.subject, role }
      return { subject: identity.subject, role }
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
      const items = page.items.map(item => record(item, kind))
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

  async readAutomaticNote(receipt: unknown, expectedArtifactId: unknown): Promise<Result<string>> {
    if (typeof receipt !== 'string' || !feedbackIdPattern.test(receipt) ||
        typeof expectedArtifactId !== 'string' || !feedbackIdPattern.test(expectedArtifactId)) {
      return { ok: false, error: 'invalid_input' }
    }
    return this.authorized(async (active, signal) => {
      if (active.role !== 'user') throw new EarError('forbidden')
      const { progress } = await this.recordingProgress(active, receipt, signal)
      const artifactId = progress.automaticNote?.artifactId
      if (!artifactId) throw new EarError('not_found')
      if (artifactId !== expectedArtifactId) throw new EarError('conflict')
      // The renderer's ID is only a stale-view check. Use the freshly verified receipt's ID for the GET.
      signal.throwIfAborted()
      const row = object(await this.get(active, '/v1/records/artifact/' + artifactId, signal, undefined, 'GET', 200))
      const payload = object(row.payload)
      const provenance = object(payload.provenance)
      const recording = object(provenance.recording)
      if (row.id !== artifactId || row.data_type !== 'artifact' || row.status !== 'active' ||
          row.writer !== 'extraction' || row.depth !== 0 || row.request_event_id !== null ||
          typeof row.root_feedback_id !== 'string' || !feedbackIdPattern.test(row.root_feedback_id) ||
          payload.source !== 'automatic_upload_recording_note' || payload.manual !== false ||
          provenance.scope !== 'recording' || provenance.upload_id !== receipt ||
          recording.data_type !== 'audio_ref' || typeof recording.id !== 'string' || !feedbackIdPattern.test(recording.id) ||
          typeof recording.version !== 'number' || !Number.isSafeInteger(recording.version) || recording.version < 1 ||
          typeof payload.body_md !== 'string' || !payload.body_md.trim()) {
        throw new EarError('invalid_response')
      }
      return payload.body_md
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

  async views(): Promise<Result<CloudModule[]>> {
    if (!this.origin) return { ok: false, error: 'unconfigured' }
    const credentials = { origin: this.origin, token: '' }
    const [web, center] = await Promise.all([
      this.perform(async signal => cloudModules(await this.get(credentials, '/v1/web-views', signal), false)),
      this.perform(async signal => this.loopbackDirectory(credentials, signal)),
    ])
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
    expectedStatus?: number): Promise<unknown> {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (credentials.token) headers.Authorization = `Bearer ${credentials.token}`
    if (body) headers['Content-Type'] = 'application/json'
    const response = await this.request(new URL(path, credentials.origin), {
      headers, method, body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      if (response.status >= 300 && response.status < 400) throw new EarError('redirect')
      if (response.status === 401) throw new EarError('unauthorized')
      if (response.status === 403) throw new EarError('forbidden')
      if (response.status === 404) throw new EarError('not_found')
      if (response.status === 409) throw new EarError('conflict')
      if (response.status === 422) throw new EarError('invalid_input')
      throw new EarError('server', response.status)
    }
    if (expectedStatus !== undefined && response.status !== expectedStatus) {
      await response.body?.cancel().catch(() => {})
      throw new EarError('invalid_response')
    }
    try {
      if (expectedStatus !== undefined) {
        const reader = response.body?.getReader()
        if (!reader) throw new EarError('invalid_response')
        const buffer = new Uint8Array(64 * 1024)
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
        return JSON.parse(raw)
      }
      return await response.json()
    } catch (error) {
      if (error instanceof SyntaxError) throw new EarError('invalid_response')
      throw error
    }
  }
}
