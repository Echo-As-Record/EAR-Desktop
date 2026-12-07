export const desktopActivityChannels = {
  status: 'desktop-activity:status',
  start: 'desktop-activity:start',
  stop: 'desktop-activity:stop',
  recent: 'desktop-activity:recent',
  changed: 'desktop-activity:changed',
} as const

export interface DesktopActivityInterval {
  id: string
  kind: 'application' | 'idle' | 'locked' | 'suspended'
  appName: string | null
  appId: string | null
  startedAtMs: number
  endedAtMs: number | null
}

export interface DesktopActivityStatus {
  available: boolean
  enabled: boolean
  state: 'unavailable' | 'stopped' | 'active' | 'idle' | 'locked' | 'suspended' | 'error'
  current: DesktopActivityInterval | null
  error: string | null
}

export interface DesktopActivityBridge {
  status(): Promise<DesktopActivityStatus>
  start(): Promise<DesktopActivityStatus>
  stop(): Promise<DesktopActivityStatus>
  recent(limit?: number): Promise<DesktopActivityInterval[]>
  onChanged(listener: () => void): () => void
}
