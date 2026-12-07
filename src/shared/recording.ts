export const sampleRate = 16_000
export const maxSamples = sampleRate * 30 * 60
export const recordingChannels = {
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

export interface RecordingBridge {
  list(): Promise<RecordingList>
  importM4a(): Promise<boolean>
  start(): Promise<void>
  append(samples: ArrayBuffer): Promise<void>
  finish(): Promise<void>
  upload(id: string, token: string): Promise<void>
}
