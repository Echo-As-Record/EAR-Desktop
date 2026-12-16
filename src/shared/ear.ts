import type { McpBridge } from './mcp.js'
import type { CloudBridge } from './cloud.js'
import type { RecordingNoteProgress } from './recording-note.js'

export type NetworkMode = 'earlink' | 'earlink_cloud' | 'ssh' | 'domain'

export interface NetworkSettings {
  revision: number
  mode: NetworkMode
  sshUrl: string
  domainUrl: string
  activeOrigin: string | null
  activeGatewayId?: string | null
  defaultMode: NetworkMode
  bakedOrigin: string | null
  corrupted?: boolean
}

export function networkRouteKey(settings: Pick<NetworkSettings, 'mode' | 'activeOrigin' | 'activeGatewayId'>): string {
  return `${settings.mode}|${settings.activeOrigin ?? ''}|${settings.mode === 'earlink_cloud' ? (settings.activeGatewayId ?? '') : ''}`
}

export function cloudScopeKey(settings: Pick<NetworkSettings, 'mode' | 'activeOrigin' | 'activeGatewayId'>): string | null {
  if (!settings.activeOrigin) return null
  if (settings.mode === 'earlink_cloud') {
    return typeof settings.activeGatewayId === 'string' && /^[0-9a-f]{64}$/i.test(settings.activeGatewayId)
      ? 'earlink-gateway://' + settings.activeGatewayId.toLowerCase()
      : null
  }
  return settings.activeOrigin
}

export interface SavedSessionInfo {
  encryptionAvailable: boolean
  hasSavedSession: boolean
  rememberPreference: boolean
}

export interface TraySettingsInfo {
  supported: boolean
  closeToTray: boolean
}

export interface AccountModelStatus {
  revision: number
  configured: boolean
  baseUrl: string | null
  model: string | null
  hasApiKey: boolean
  approvedBaseUrls: string[]
  allowPublicHttps: boolean
}

export type AccountModelUpdate =
  | { revision: number; baseUrl: string; model: string; apiKey?: string }
  | { revision: number; clear: true }

export interface NetworkUpdate {
  mode: NetworkMode
  sshUrl?: string
  domainUrl?: string
  reset?: boolean
}

export type RecordKind = 'transcript_segment' | 'artifact'

export interface DayRange {
  start: string
  end: string
}

export interface CoverageTrack {
  state: 'ready' | 'partial' | 'unavailable'
  days: string[]
}

export interface WeekCoverage {
  timeline: CoverageTrack
  activity: CoverageTrack
}

export type RuntimeState = 'unavailable' | 'standby' | 'uninitialized' | 'pending' | 'ready' | 'blocked' | 'unsupported'

export interface Identity {
  subject: string
  role: string
}

export interface EarRecord {
  id: string
  start: string | null
  end: string | null
  text: string
  evidenceIds: string[]
  citationVersion?: number
  speaker?: { state: 'unavailable' } | { state: 'unverified' } | { state: 'resolved'; name: string | null }
}

export interface AutomaticNoteDetail {
  text: string
  citationVersion: number
  citationCount: number
}

export interface EarPage {
  items: EarRecord[]
  nextCursor: string | null
}

export const processingStages = ['received', 'transcripts_available', 'succeeded', 'blocked', 'failed', 'waiting_attribution', 'below_minimum'] as const
export const workerPhases = ['queued', 'transcribing', 'analyzing', 'blocked', 'failed', 'complete'] as const
export const workerSubstages = ['attribution', 'asr_complete'] as const
type WorkerPhase = typeof workerPhases[number]
export type WorkerSubstage = typeof workerSubstages[number]
type WorkerProcessing =
  | { phase: 'analyzing'; substage?: WorkerSubstage }
  | { phase: 'transcribing'; done?: number; total?: number }
  | { phase: Exclude<WorkerPhase, 'analyzing' | 'transcribing'> }
export interface UploadProgress {
  processing?: WorkerProcessing
  stage: typeof processingStages[number]; transcripts: number; analysisNotes: number | null
  automaticNote: { artifactId: string } | null
  manualNote: RecordingNoteProgress | null
}

export type ActivityExtractionStatus =
  | 'pending'
  | 'queued'
  | 'running'
  | 'retry_wait'
  | 'waiting_attribution'
  | 'blocked'
  | 'failed'
  | 'succeeded'
  | 'submission_unknown'

export interface ActivityExtractionProgress {
  status: ActivityExtractionStatus
  feedbackId: string | null
  interval: DayRange
}

export type Failure = 'invalid_token' | 'unconfigured' | 'unauthorized' | 'forbidden' | 'not_found'
  | 'connection' | 'redirect' | 'server' | 'progress_unavailable' | 'invalid_response' | 'disconnected' | 'conflict' | 'invalid_input' | 'activity_disabled'

export type Result<T> = { ok: true; value: T } | { ok: false; error: Failure }

export const channels = {
  runtime: 'ear:runtime',
  configured: 'ear:configured',
  networkSettings: 'ear:network-settings',
  saveNetworkSettings: 'ear:save-network-settings',
  networkChanged: 'ear:network-changed',
  traySettings: 'ear:tray-settings',
  saveTraySettings: 'ear:save-tray-settings',
  traySettingsChanged: 'ear:tray-settings-changed',
  accountModel: 'ear:account-model',
  saveAccountModel: 'ear:save-account-model',
  uploadProgress: 'ear:upload-progress',
  readAutomaticNote: 'ear:read-automatic-note',
  noteCitation: 'ear:note-citation',
  requestRecordingNote: 'ear:request-recording-note',
  extractDayActivity: 'ear:extract-day-activity',
  activityExtractionStatus: 'ear:activity-extraction-status',
  connect: 'ear:connect',
  savedSession: 'ear:saved-session',
  resumeSession: 'ear:resume-session',
  bootstrapControls: 'cloud:bootstrap-defaults',
  sessionExpired: 'ear:session-expired',
  disconnect: 'ear:disconnect',
  records: 'ear:records',
  application: 'ear:application',
  weekCoverage: 'ear:week-coverage',
  transcript: 'ear:transcript',
} as const

export interface ApplicationRow { id: string; title: string; detail: string; at: string | null }
export interface ApplicationPage { items: ApplicationRow[]; nextCursor: string | null }

export interface EarBridge extends CloudBridge, McpBridge {
  runtime(initialize: boolean): Promise<Result<RuntimeState>>
  configured(): Promise<boolean>
  networkSettings(): Promise<NetworkSettings>
  saveNetworkSettings(settings: NetworkUpdate): Promise<Result<NetworkSettings>>
  onNetworkChanged(listener: (settings: NetworkSettings) => void): () => void
  traySettings(): Promise<TraySettingsInfo>
  saveTraySettings(closeToTray: boolean): Promise<TraySettingsInfo>
  onTraySettingsChanged(listener: (settings: TraySettingsInfo) => void): () => void
  accountModel(): Promise<Result<AccountModelStatus>>
  saveAccountModel(change: AccountModelUpdate): Promise<Result<AccountModelStatus>>
  uploadProgress(id: string): Promise<Result<UploadProgress>>
  readAutomaticNote(receipt: string, expectedArtifactId: string): Promise<Result<AutomaticNoteDetail>>
  noteCitation(artifactId: string, version: number, index: number, receipt: string | null): Promise<Result<EarRecord>>
  requestRecordingNote(id: string): Promise<Result<RecordingNoteProgress>>
  extractDayActivity(day: DayRange): Promise<Result<ActivityExtractionProgress>>
  activityExtractionStatus(feedbackId: string, day: DayRange): Promise<Result<ActivityExtractionProgress>>
  connect(token: string, expectedOrigin: string, remember?: boolean, expectedRouteKey?: string): Promise<Result<Identity>>
  savedSession(): Promise<SavedSessionInfo>
  resumeSession(expectedOrigin: string, expectedRouteKey?: string): Promise<Result<Identity>>
  bootstrapControls(): Promise<{ bootstrapped: boolean; enabled: string[] }>
  disconnect(): Promise<void>
  onSessionExpired(listener: () => void): () => void
  application(app: string, cursor: string | null, range?: DayRange): Promise<Result<ApplicationPage>>
  records(kind: RecordKind, cursor: string | null, day: DayRange): Promise<Result<EarPage>>
  weekCoverage(days: DayRange[]): Promise<Result<WeekCoverage>>
  transcript(id: string): Promise<Result<EarRecord>>
}
