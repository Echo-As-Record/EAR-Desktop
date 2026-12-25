import type { Failure } from './errors'
export const TEST_ORIGIN = 'https://vps-hw.hangjuan.cn:20002'
export const TEST_INSTANCE = '01a2876b-0107-700f-a334-300d288c7b2c'
export type User = { id: number; username: string; display_name: string; is_admin: boolean }
export type Info = {
  instance_id: string
  server_version: string
  api_versions: string[]
  mode: 'normal'
}
export type Login = { user: User; access_token: string; expires_at: string }
export type Account = { instanceId: string; userId: number }
export type DataScope = Account | 'local'
export type Library = 'local' | 'account'
// A local capture is an explicit, immutable 14-field projection. New API fields
// must not silently change the on-disk format or an idempotent retransmission.
export type CaptureFields = {
  id: string
  type: string
  source_type: string | null
  source_id: string | null
  capture_device_id: string
  started_at: string
  ended_at: string | null
  timezone: string | null
  file_name: string | null
  media_type: string | null
  format: string | null
  file_size_bytes: number
  sha256: string
  capture_note: string | null
}
export type Metadata = CaptureFields & {
  type: 'audio'
  source_type: 'voice_recorder' | 'microphone' | null
  source_id: string | null
  ended_at: string
  file_name: string
  media_type: 'audio/mp4' | 'audio/wav'
  format: null
}
export type Receipt = { id: string; file_size_bytes: number; sha256: string; uploaded_at: string }
export type RemoteItem = CaptureFields & { user_id: number; uploaded_at: string }
export type RemotePage = { items: RemoteItem[]; next_cursor: string | null }
// Records are mutable server objects, not local items or upload receipts. An
// explicit source query must also find records outside the visible date range.
export type RecordQuery = { start: string; end: string } | { rawDataId: string }
export type RecordSummary = {
  id: string
  revision: string
  raw_data_id: string
  started_at: string
  ended_at: string | null
  type: string
  evidence: 'observed' | 'computed' | 'inferred' | 'user_stated'
  content: string
}
export type ServerRecord = RecordSummary & {
  user_id: number
  timezone: string | null
  created_at: string
  updated_at: string
  producer: string
  producer_version: string
  processing_id: string | null
  format: string | null
  data_json: string | null
}
export type RecordPage = { items: ServerRecord[]; next_cursor: string | null }
export type UploadJob = {
  id: string
  state: 'queued' | 'sending' | 'waiting' | 'paused' | 'blocked'
  attempts: number
  retryAt: number | null
  retryNotBefore?: number
  auto: CollectorId | null
  error: string | null
  sent: number
  total: number
}
export type Policy = {
  paused: boolean
  auto: Record<CollectorId, boolean>
  retention: null | 7 | 30 | 90
}
export type Transfers = {
  jobs: UploadJob[]
  policy: Policy
  cleanupAllowed: boolean
  downloading: { id: string; received: number; total: number } | null
  revision: number
}
export type Item = {
  metadata: Metadata
  receipt: Receipt | null
  displayName?: string
  pendingUpload?: true
  capture?: { taskId: string; collectorId: CollectorId; segment: number }
}
export type CollectorId = 'file-import' | 'microphone'
export type CollectorSettings = {
  'file-import': { enabled: boolean }
  microphone: { enabled: boolean; segmentMinutes: 5 | 15 | 30 }
}
export type CollectorManifest = {
  id: CollectorId
  name: string
  mode: 'once' | 'continuous'
  permission: 'file-picker' | 'microphone'
  output: 'audio'
}
export type CollectorState = {
  modules: CollectorManifest[]
  settings: CollectorSettings
  recording: boolean
}
export type Selection = { fileName: string; size: number; durationMs: number }
export type ImportForm = {
  startedAt: string
  timezone: string | null
  voiceRecorder: boolean
  note: string
}
export type Snapshot = {
  info: Info | null
  user: User | null
  items: Item[]
  localItems: Item[]
  origin: string
  offline: boolean
  remembered: boolean
  expiresAt: string | null
  warning: string | null
  environment: 'staging' | 'unverified' | 'production'
  pendingRecheck: boolean
  collectors: CollectorState
}
export type Registration = { username: string; password: string; displayName?: string }
export type Reply<T> = { ok: true; value: T } | Failure
export type AuditResult = { snapshot: Snapshot; incomplete: number; orphaned: number }
export interface DesktopBridge {
  state(): Promise<Reply<Snapshot>>
  connect(): Promise<Reply<Info>>
  discover(origin: string): Promise<Reply<Info>>
  configure(origin: string, instanceId: string): Promise<Reply<Snapshot>>
  register(input: Registration): Promise<Reply<User>>
  login(username: string, password: string, remember: boolean): Promise<Reply<Snapshot>>
  refresh(): Promise<Reply<Snapshot>>
  logout(localOnly: boolean): Promise<Reply<Snapshot>>
  select(library?: Library): Promise<Reply<Selection | null>>
  save(form: ImportForm, library?: Library): Promise<Reply<Snapshot>>
  upload(id: string): Promise<Reply<Snapshot>>
  audit(library?: Library): Promise<Reply<AuditResult>>
  rename(library: Library, id: string, name: string): Promise<Reply<Snapshot>>
  remove(library: Library, id: string): Promise<Reply<Snapshot>>
  claim(id: string): Promise<Reply<Snapshot>>
  configureCollectors(settings: CollectorSettings, library: Library): Promise<Reply<Snapshot>>
  micBegin(library: Library): Promise<Reply<string>>
  micWrite(taskId: string, samples: Int16Array, capturedAt?: number): Promise<Reply<void>>
  onMicShutdown(callback: () => void): () => void
  micStop(taskId: string, incomplete?: boolean): Promise<Reply<Snapshot>>
  transfers(): Promise<Reply<Transfers>>
  setPolicy(policy: Policy): Promise<Reply<Transfers>>
  control(id: string, command: 'pause' | 'resume' | 'cancel'): Promise<Reply<Transfers>>
  remoteList(cursor?: string): Promise<Reply<RemotePage>>
  remoteDetail(id: string): Promise<Reply<RemoteItem>>
  recordList(query: RecordQuery): Promise<Reply<RecordSummary[]>>
  recordDetail(id: string): Promise<Reply<ServerRecord>>
  cancelRecords(): Promise<Reply<void>>
  download(id: string): Promise<Reply<Receipt | null>>
  cancelDownload(): Promise<Reply<void>>
}
