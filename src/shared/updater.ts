export type UpdateChannel = 'stable' | 'dev'

export type UpdatePhase = 'unsupported' | 'development' | 'idle' | 'checking'
  | 'available' | 'not-available' | 'downloading' | 'downloaded'
  | 'installing' | 'error'

export interface UpdateStatus {
  revision: number
  currentVersion: string
  channel: UpdateChannel
  defaultChannel: UpdateChannel
  phase: UpdatePhase
  availableVersion: string | null
  downloadedVersion: string | null
  progressPercent: number | null
  transferredBytes: number | null
  totalBytes: number | null
  checkedAtMs: number | null
  message: string | null
  corrupted?: boolean
}

export const updaterChannels = {
  status: 'updater:status',
  setChannel: 'updater:set-channel',
  check: 'updater:check',
  download: 'updater:download',
  install: 'updater:install',
  changed: 'updater:changed',
} as const

export interface UpdaterBridge {
  status(): Promise<UpdateStatus>
  setChannel(channel: UpdateChannel): Promise<UpdateStatus>
  check(): Promise<UpdateStatus>
  download(expectedVersion: string, expectedChannel: UpdateChannel): Promise<UpdateStatus>
  install(expectedVersion: string, expectedChannel: UpdateChannel): Promise<{ ok: true } | { ok: false; message: string }>
  onChanged(listener: (status: UpdateStatus) => void): () => void
}
