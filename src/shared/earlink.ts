export const earLinkChannels = {
  status: 'earlink:status',
  retry: 'earlink:retry',
  invite: 'earlink:invite',
  copyInvite: 'earlink:copy-invite',
  respond: 'earlink:respond',
  remove: 'earlink:remove',
  recordings: 'earlink:recordings',
  openRecording: 'earlink:open-recording',
  relayApproval: 'earlink:relay-approval',
  copyRelayApprovalId: 'earlink:copy-relay-approval-id',
  openRelayAdmin: 'earlink:open-relay-admin',
  dismissRelayApproval: 'earlink:dismiss-relay-approval',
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

export interface EarLinkStatus {
  state: 'starting' | 'ready' | 'missing' | 'failed'
  endpointId: string | null
  peers: EarLinkPeer[]
  pairings: EarLinkPairing[]
}

export interface EarLinkRecording {
  id: string
  endpointId: string
  startedAtMs: number
  endedAtMs: number
}

export interface EarLinkInvite {
  qrPng: string
  text: string
  expiresInMs: number
}

export interface EarLinkBridge {
  status(): Promise<EarLinkStatus>
  retry(): Promise<EarLinkStatus>
  invite(): Promise<EarLinkInvite>
  copyInvite(): Promise<void>
  respond(requestId: string, approved: boolean): Promise<void>
  remove(endpointId: string): Promise<void>
  recordings(): Promise<EarLinkRecording[]>
  openRecording(endpointId: string, id: string): Promise<void>
  relayApproval(): Promise<string | null>
  copyRelayApprovalId(): Promise<void>
  openRelayAdmin(): Promise<void>
  dismissRelayApproval(): Promise<void>
  onChanged(listener: () => void): () => void
}
