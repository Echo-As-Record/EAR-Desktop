export const uploadLabels = { microphone: '桌面麦克风', codex: 'Codex', claude: 'Claude Code' } as const
export type UploadSource = keyof typeof uploadLabels
export interface UploadInfo {
  source: UploadSource
  at: number
  message: string
  error?: boolean
  receipt?: string
}
export interface UploadSettings {
  enabled: Record<UploadSource, boolean>
  latest: Partial<Record<UploadSource, UploadInfo>>
}
export interface UploadBridge {
  settings(): Promise<UploadSettings | null>
  change(source: UploadSource, enabled: boolean): Promise<UploadSettings | null>
  onChange(listener: (settings: UploadSettings, notice?: UploadInfo) => void): () => void
}
