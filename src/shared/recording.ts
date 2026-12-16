export const sampleRate = 16_000
export const maxSamples = sampleRate * 30 * 60
export const recordingChannels = {
  cloudStatus: 'recording:cloud-status',
  cloudPair: 'recording:cloud-pair',
  cloudCopyId: 'recording:cloud-copy-id',
  cloudSend: 'recording:cloud-send',
  cloudResend: 'recording:cloud-resend',
  deleteLocal: 'recording:delete-local',
  list: 'recording:list',
  importM4a: 'recording:import-m4a',
  start: 'recording:start',
  append: 'recording:append',
  finish: 'recording:finish',
  upload: 'recording:upload',
} as const

export interface LocalRecording {
  id: string
  filename?: string
  importedAt?: string
  timeSource?: 'embedded' | 'import-time-fallback'
  startedAt: string
  durationMs: number
  state: 'incomplete' | 'saved' | 'upload-unconfirmed' | 'uploaded'
  recordId?: string
}

export interface RecordingList {
  available: boolean
  encoderMissing?: boolean
  uploadConfigured: boolean
  deviceId: string
  items: LocalRecording[]
}

export type TransferState = 'queued' | 'retry' | 'blocked' | 'accepted' | 'dispatched' | 'rejected'
export interface CloudState {
  unreadable?: boolean
  paired: boolean
  pairing: boolean
  revoked: boolean
  endpointId?: string
  needsRelayApproval?: boolean
  sending?: string
  tasks: { id: string; state: TransferState; receipt?: string }[]
}

export interface RecordingBridge {
  cloudStatus(): Promise<CloudState | null>
  cloudPair(): Promise<void>
  cloudCopyId(): Promise<boolean>
  cloudSend(id: string): Promise<void>
  cloudResend(id: string): Promise<void>
  deleteLocal(id: string): Promise<boolean>
  list(): Promise<RecordingList>
  importM4a(): Promise<boolean>
  start(): Promise<void>
  append(samples: ArrayBuffer): Promise<void>
  finish(complete?: boolean): Promise<void>
  upload(id: string, token: string): Promise<void>
}
