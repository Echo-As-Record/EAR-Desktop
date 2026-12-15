export const earLinkChannels = {
  status: 'earlink:status',
  retry: 'earlink:retry',
  checkRelay: 'earlink:check-relay',
  saveRelay: 'earlink:save-relay',
  copyDeviceId: 'earlink:copy-device-id',
  invite: 'earlink:invite',
  copyInvite: 'earlink:copy-invite',
  respond: 'earlink:respond',
  remove: 'earlink:remove',
  recordings: 'earlink:recordings',
  setReceivingEnabled: 'earlink:set-receiving-enabled',
  openRecording: 'earlink:open-recording',
  revealRecording: 'earlink:reveal-recording',
  exportRecording: 'earlink:export-recording',
  relayApproval: 'earlink:relay-approval',
  copyRelayApprovalId: 'earlink:copy-relay-approval-id',
  openRelayAdmin: 'earlink:open-relay-admin',
  dismissRelayApproval: 'earlink:dismiss-relay-approval',
  pairGateway: 'earlink:pair-gateway',
  unpairGateway: 'earlink:unpair-gateway',
  changed: 'earlink:changed',
} as const

export interface EarLinkPeer {
  endpointId: string
  name: string
  connected: boolean
  path: 'direct' | 'relay' | null
}

export interface EarLinkPairing {
  requestId: string
  endpointId: string
  name: string
}

export interface EarLinkCloudGatewayStatus {
  revision?: number
  state: 'unpaired' | 'ready' | 'error'
  endpointId: string | null
  name: string | null
  relay: string | null
  localOrigin: string | null
  connected: boolean
  error: string | null
}

export interface EarLinkStatus {
  state: 'starting' | 'ready' | 'missing' | 'failed'
  endpointId: string | null
  peers: EarLinkPeer[]
  pairings: EarLinkPairing[]
  relay?: EarLinkRelayStatus
  cloudGateway?: EarLinkCloudGatewayStatus
  receivingEnabled?: boolean
  receivingFiles?: number
  importingRecordings?: number
}

export interface EarLinkRelayStatus {
  url: string | null
  quicPort: number | null
  state: 'disabled' | 'unchecked' | 'checking' | 'online' | 'approval_pending' | 'unavailable'
  checkedAtMs?: number
  preferredUrl?: string
  preferredQuicPort?: number
}

export interface EarLinkRecording {
  id: string
  endpointId: string
  startedAtMs: number
  endedAtMs: number
  peerName?: string
  receivedAtMs?: number
}

export interface EarLinkInvite {
  qrPng: string
  text: string
  expiresInMs: number
}

export interface EarLinkBridge {
  status(): Promise<EarLinkStatus>
  retry(): Promise<EarLinkStatus>
  checkRelay(): Promise<EarLinkStatus>
  saveRelay(url: string, quicPort: number, enabled: boolean): Promise<EarLinkStatus>
  copyDeviceId(endpointId: string): Promise<void>
  invite(): Promise<EarLinkInvite>
  copyInvite(): Promise<void>
  respond(requestId: string, approved: boolean): Promise<void>
  remove(endpointId: string): Promise<void>
  recordings(): Promise<EarLinkRecording[]>
  setReceivingEnabled(enabled: boolean): Promise<EarLinkStatus>
  openRecording(endpointId: string, id: string): Promise<void>
  revealRecording(endpointId: string, id: string): Promise<void>
  exportRecording(endpointId: string, id: string): Promise<boolean>
  relayApproval(): Promise<string | null>
  copyRelayApprovalId(): Promise<void>
  openRelayAdmin(): Promise<void>
  dismissRelayApproval(): Promise<void>
  pairGateway(invite: string): Promise<EarLinkStatus>
  unpairGateway(): Promise<EarLinkStatus>
  onChanged(listener: () => void): () => void
}
