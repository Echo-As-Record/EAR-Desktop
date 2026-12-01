import { contextBridge, ipcRenderer } from 'electron'
import type { EarBridge } from '../shared/ear.js'
import type { EarLinkBridge } from '../shared/earlink.js'
import type { RecordingBridge } from '../shared/recording.js'

const ear: EarBridge = {
  configured: () => ipcRenderer.invoke('ear:configured'),
  connect: token => ipcRenderer.invoke('ear:connect', token),
  disconnect: () => ipcRenderer.invoke('ear:disconnect'),
  onSessionExpired: listener => {
    const channel = 'ear:session-expired'
    const notify = () => listener()
    ipcRenderer.on(channel, notify)
    return () => { ipcRenderer.removeListener(channel, notify) }
  },
  records: (kind, cursor, day) => ipcRenderer.invoke('ear:records', kind, cursor, day),
  weekCoverage: days => ipcRenderer.invoke('ear:week-coverage', days),
  transcript: id => ipcRenderer.invoke('ear:transcript', id),
}

contextBridge.exposeInMainWorld('ear', ear)

const recording: RecordingBridge = {
  list: () => ipcRenderer.invoke('recording:list'),
  start: () => ipcRenderer.invoke('recording:start'),
  append: samples => ipcRenderer.invoke('recording:append', samples),
  finish: () => ipcRenderer.invoke('recording:finish'),
  upload: (id, token) => ipcRenderer.invoke('recording:upload', id, token),
}
contextBridge.exposeInMainWorld('earRecording', recording)

const earLink: EarLinkBridge = {
  status: () => ipcRenderer.invoke('earlink:status'),
  retry: () => ipcRenderer.invoke('earlink:retry'),
  invite: () => ipcRenderer.invoke('earlink:invite'),
  copyInvite: () => ipcRenderer.invoke('earlink:copy-invite'),
  respond: (requestId, approved) => ipcRenderer.invoke('earlink:respond', requestId, approved),
  remove: endpointId => ipcRenderer.invoke('earlink:remove', endpointId),
  recordings: () => ipcRenderer.invoke('earlink:recordings'),
  openRecording: (endpointId, id) => ipcRenderer.invoke('earlink:open-recording', endpointId, id),
  relayApproval: () => ipcRenderer.invoke('earlink:relay-approval'),
  copyRelayApprovalId: () => ipcRenderer.invoke('earlink:copy-relay-approval-id'),
  openRelayAdmin: () => ipcRenderer.invoke('earlink:open-relay-admin'),
  dismissRelayApproval: () => ipcRenderer.invoke('earlink:dismiss-relay-approval'),
  onChanged: listener => {
    const channel = 'earlink:changed'
    const notify = () => listener()
    ipcRenderer.on(channel, notify)
    return () => { ipcRenderer.removeListener(channel, notify) }
  },
}
contextBridge.exposeInMainWorld('earLink', earLink)
