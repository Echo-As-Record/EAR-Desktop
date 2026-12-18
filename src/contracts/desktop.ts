import type { components } from './api.generated'
import type { Failure } from './errors'
type Schema = components['schemas']
export const TEST_ORIGIN = 'https://vps-hw.hangjuan.cn:20002'
export const TEST_INSTANCE = '01a2876b-0107-700f-a334-300d288c7b2c'
export type User = Schema['User']
export type Info = Schema['InfoResponse'] & { mode: 'normal' }
export type Login = Schema['LoginResponse']
export type Account = { instanceId: string; userId: number }
export type DataScope = Account | 'local'
export type Library = 'local' | 'account'
export type Metadata = Omit<Schema['RawData'], 'user_id' | 'uploaded_at'> & {
  type: 'audio'
  source_type: 'voice_recorder' | 'microphone' | null
  source_id: string | null
  ended_at: string
  file_name: string
  media_type: 'audio/mp4' | 'audio/wav'
  format: null
}
export type Receipt = Schema['Receipt']
export type RemoteItem = Schema['RawData']
export type RemotePage = { items: RemoteItem[]; next_cursor: string | null }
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
  micWrite(taskId: string, samples: Int16Array): Promise<Reply<void>>
  micStop(taskId: string): Promise<Reply<Snapshot>>
  transfers(): Promise<Reply<Transfers>>
  setPolicy(policy: Policy): Promise<Reply<Transfers>>
  control(id: string, command: 'pause' | 'resume' | 'cancel'): Promise<Reply<Transfers>>
  remoteList(cursor?: string): Promise<Reply<RemotePage>>
  remoteDetail(id: string): Promise<Reply<RemoteItem>>
  download(id: string): Promise<Reply<Receipt | null>>
  cancelDownload(): Promise<Reply<void>>
}
