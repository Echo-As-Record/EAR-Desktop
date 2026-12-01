export interface LocalMeeting {
  id: string
  startedAt: string
  durationMs: number
  state: 'saved' | 'interrupted'
  systemAudio: boolean
  microphone: boolean
}

export const maxMeetingChunkBytes = 24 * 1024 * 1024

export interface MeetingSource { id: string; name: string }

export type MeetingProvider = 'tencent' | 'feishu'
export type MeetingPromptChoice = 'confirm' | 'skip'
export const meetingProviderNames: Record<MeetingProvider, string> = { tencent: '腾讯会议', feishu: '飞书会议' }

export interface MeetingAutomationSettings {
  enabled: boolean
  mode: 'confirm' | 'auto'
  providers: Record<MeetingProvider, boolean>
  microphone: boolean
}

export interface MeetingCandidate {
  id: string
  provider: MeetingProvider
  exactWindow: boolean
  confirmed: boolean
  responded: boolean
}

export interface MeetingAutomationStatus {
  settings: MeetingAutomationSettings
  state: 'off' | 'checking' | 'ready' | 'permission_required' | 'unavailable'
  candidate: MeetingCandidate | null
  screenAuthorized?: boolean
}

export interface DetectedMeetingSource {
  id: string | null
  microphone: boolean
}

export const meetingChannels = {
  list: 'meeting:list', sources: 'meeting:sources', select: 'meeting:select', start: 'meeting:start', append: 'meeting:append',
  finish: 'meeting:finish', open: 'meeting:open',
  automationStatus: 'meeting:automation-status', automationSave: 'meeting:automation-save', automationPermission: 'meeting:automation-permission',
  automationResolve: 'meeting:automation-resolve', automationChanged: 'meeting:automation-changed', automationScreenSettings: 'meeting:automation-screen-settings',
  promptPresent: 'meeting:prompt-present',
  promptContext: 'meeting:prompt-context', promptAction: 'meeting:prompt-action',
} as const

export const confirmedMeetingCaptureEvent = 'ear-confirmed-meeting-capture'

export interface ConfirmedMeetingCapture {
  candidateId: string
  sourceId: string
  microphone: boolean
  finish(problem?: string): void
}

export interface MeetingBridge {
  list(): Promise<{ available: boolean; items: LocalMeeting[] }>
  sources(): Promise<MeetingSource[]>
  select(id: string, systemAudio: boolean): Promise<void>
  start(systemAudio: boolean, microphone: boolean): Promise<LocalMeeting>
  append(id: string, chunk: ArrayBuffer): Promise<void>
  finish(id: string, complete: boolean): Promise<LocalMeeting | null>
  open(id: string): Promise<void>
  automationStatus(): Promise<MeetingAutomationStatus>
  saveAutomation(settings: MeetingAutomationSettings): Promise<MeetingAutomationStatus>
  requestAutomationPermission(): Promise<MeetingAutomationStatus>
  resolveDetection(id: string, choice: MeetingPromptChoice | 'auto'): Promise<DetectedMeetingSource | null>
  openScreenPermissions(): Promise<void>
  onAutomationChanged(listener: () => void): () => void
  presentPrompt(id: string | null): Promise<void>
}
