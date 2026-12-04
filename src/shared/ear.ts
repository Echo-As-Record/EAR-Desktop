import type { RecordingNoteProgress } from './recording-note.js'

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
  speaker?: { state: 'unavailable' } | { state: 'unverified' } | { state: 'resolved'; name: string | null }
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

export type Failure = 'invalid_token' | 'unconfigured' | 'unauthorized' | 'forbidden' | 'not_found'
  | 'connection' | 'redirect' | 'server' | 'progress_unavailable' | 'invalid_response' | 'disconnected' | 'conflict' | 'invalid_input'

export type Result<T> = { ok: true; value: T } | { ok: false; error: Failure }

export const channels = {
  configured: 'ear:configured',
  uploadProgress: 'ear:upload-progress',
  readAutomaticNote: 'ear:read-automatic-note',
  requestRecordingNote: 'ear:request-recording-note',
  connect: 'ear:connect',
  sessionExpired: 'ear:session-expired',
  disconnect: 'ear:disconnect',
  records: 'ear:records',
  weekCoverage: 'ear:week-coverage',
  transcript: 'ear:transcript',
} as const

export interface EarBridge {
  configured(): Promise<boolean>
  uploadProgress(id: string): Promise<Result<UploadProgress>>
  readAutomaticNote(receipt: string, expectedArtifactId: string): Promise<Result<string>>
  requestRecordingNote(id: string): Promise<Result<RecordingNoteProgress>>
  connect(token: string): Promise<Result<Identity>>
  disconnect(): Promise<void>
  onSessionExpired(listener: () => void): () => void
  records(kind: RecordKind, cursor: string | null, day: DayRange): Promise<Result<EarPage>>
  weekCoverage(days: DayRange[]): Promise<Result<WeekCoverage>>
  transcript(id: string): Promise<Result<EarRecord>>
}
