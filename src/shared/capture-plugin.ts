export const captureProtocolVersion = 1
export const maxCaptureFrameBytes = 64 * 1024

type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject
type JsonObject = { [key: string]: JsonValue }
type Platform = 'darwin' | 'win32'

export interface CaptureProtocolRange {
  min: number
  max: number
}

export type CaptureSetting = { label: string; description: string; apply?: 'live' | 'restart' } & (
  | { type: 'boolean'; default: boolean }
  | { type: 'integer' | 'number'; default: number; min?: number; max?: number }
  | { type: 'string'; default: string; min_length?: number; max_length?: number }
)

type ManualTrigger = { kind: 'manual'; action_id: string }
type EventTrigger = { kind: 'event'; event_kind: string }
type ScheduledTrigger = { kind: 'scheduled'; schedule_id: string }

export type CaptureTrigger = { kind: 'continuous' } | ManualTrigger | EventTrigger | ScheduledTrigger

export type CaptureRunTrigger =
  | (ManualTrigger & { input?: JsonObject })
  | (EventTrigger & { event_id: string; input?: JsonObject })
  | (ScheduledTrigger & { scheduled_at: string })

export interface CapturePluginManifest {
  metadata: { id: string; name: string; description: string; version?: string }
  protocol: CaptureProtocolRange
  platforms: Platform[]
  emits: { kind: string; schema_version: number }[]
  requested_grants: string[]
  triggers?: CaptureTrigger[]
  config?: Record<string, CaptureSetting>
}

export interface CaptureSample {
  kind: string
  schema_version: number
  source_id: string
  revision: number
  event_start: string
  event_end: string
  payload: JsonObject
  attachment_ids?: string[]
}

export interface CapturePluginMethods {
  'capture/hello': {
    params: { protocol: CaptureProtocolRange }
    result: { protocol: number }
  }
  'capture/publish': {
    params: { lease: string; sample: CaptureSample }
    result: { record_id: string; outcome: 'written' | 'deduplicated' }
  }
  'capture/request': {
    params: {
      lease: string
      action: 'meeting.recording'
      source_id: string
      observed_at: string
      signal: 'local_join' | 'meeting_ui' | 'calendar'
    }
    result: { request_id: string; outcome: 'accepted' | 'deduplicated' }
  }
}

interface CaptureLease {
  lease: string
  settings_revision: number
  grants: string[]
  config: JsonObject
}

export interface CaptureHostMethods {
  'plugin/start': {
    params: CaptureLease
    result: { effective_settings_revision: number }
  }
  'plugin/run': {
    params: CaptureLease & { run_id: string; trigger: CaptureRunTrigger; cursor?: string }
    result: { next_cursor?: string }
  }
  'plugin/stop': {
    params: { lease: string }
    result: null
  }
}

export type CaptureReply<Result> = { jsonrpc: '2.0' } & (
  | { id: string; result: Result }
  | { id: string | null; error: { code: number; message: string; data?: JsonObject } }
)

type Request<Method extends string, Params> = {
  jsonrpc: '2.0'
  id: string
  method: Method
  params: Params
}

export type CapturePublishRequest = Request<'capture/publish', CapturePluginMethods['capture/publish']['params']>

const utcPattern = /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,6}))?Z$/
const kindPattern = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/
const identifierPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/

function utcOrderKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  const match = utcPattern.exec(value)
  if (!match || match[1].startsWith('0000-')) return
  const wholeSeconds = `${match[1]}.000Z`
  const date = new Date(wholeSeconds)
  if (!Number.isFinite(date.valueOf()) || date.toISOString() !== wholeSeconds) return
  return `${match[1]}.${(match[2] ?? '').padEnd(6, '0')}Z`
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && identifierPattern.test(value)
}

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function readSample(value: unknown): CaptureSample | null {
  if (!isJsonObject(value)) return null
  const { kind, schema_version, source_id, revision, event_start, event_end, payload, attachment_ids } = value
  if (typeof kind !== 'string' || kind.length > 128 || !kindPattern.test(kind)) return null
  if (!isVersion(schema_version) || !isVersion(revision)) return null
  if (typeof source_id !== 'string' || !source_id.trim() || source_id.includes('\0') || [...source_id].length > 512) {
    return null
  }
  if (typeof event_start !== 'string' || typeof event_end !== 'string') return null
  const start = utcOrderKey(event_start)
  const end = utcOrderKey(event_end)
  if (!start || !end || end < start || !isJsonObject(payload)) return null
  if (attachment_ids !== undefined && (!Array.isArray(attachment_ids) || !attachment_ids.every(isIdentifier))) return null

  return {
    kind, schema_version, source_id, revision, event_start, event_end, payload,
    ...(attachment_ids === undefined ? {} : { attachment_ids }),
  }
}

/** Checks the wire envelope. The host still checks leases, permissions and each kind's payload schema. */
export function parseCapturePublish(frame: string): CapturePublishRequest | null {
  if (Buffer.byteLength(frame, 'utf8') > maxCaptureFrameBytes || /[\r\n]/.test(frame)) return null
  let request: unknown
  try {
    request = JSON.parse(frame, (_key: string, value: unknown) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid JSON number')
      return value
    })
  } catch {
    return null
  }
  if (!isJsonObject(request) || request.jsonrpc !== '2.0' || request.method !== 'capture/publish') return null
  if (!isIdentifier(request.id) || !isJsonObject(request.params) || !isIdentifier(request.params.lease)) return null
  const sample = readSample(request.params.sample)
  if (!sample) return null
  return { jsonrpc: '2.0', id: request.id, method: 'capture/publish', params: { lease: request.params.lease, sample } }
}
