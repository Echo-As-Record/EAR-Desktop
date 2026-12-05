import { contextBridge, ipcRenderer } from 'electron'
import type { EarBridge } from '../shared/ear.js'
import type { RecordingBridge } from '../shared/recording.js'
import type { ModuleBridge } from '../shared/modules.js'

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
  uploadProgress: id => ipcRenderer.invoke('ear:upload-progress', id),
  readAutomaticNote: (receipt, expectedArtifactId) => ipcRenderer.invoke('ear:read-automatic-note', receipt, expectedArtifactId),
  noteCitation: (artifact, version, index, receipt) => ipcRenderer.invoke('ear:note-citation', artifact, version, index, receipt),
  requestRecordingNote: id => ipcRenderer.invoke('ear:request-recording-note', id),
  transcript: id => ipcRenderer.invoke('ear:transcript', id),
}

contextBridge.exposeInMainWorld('ear', ear)

const modules: ModuleBridge = {
  views: () => ipcRenderer.invoke('modules:views'),
  adminConnect: token => ipcRenderer.invoke('modules:admin-connect', token),
  adminDisconnect: () => ipcRenderer.invoke('modules:admin-disconnect'),
  onAdminExpired: listener => {
    const channel = 'modules:admin-expired'
    const notify = () => listener()
    ipcRenderer.on(channel, notify)
    return () => { ipcRenderer.removeListener(channel, notify) }
  },
  settings: () => ipcRenderer.invoke('modules:settings'),
  detail: id => ipcRenderer.invoke('modules:detail', id),
  save: (id, revision, values) => ipcRenderer.invoke('modules:save', id, revision, values),
  showView: (id, bounds) => ipcRenderer.invoke('modules:show-view', id, bounds),
  resizeView: bounds => ipcRenderer.invoke('modules:resize-view', bounds),
  closeView: () => ipcRenderer.invoke('modules:close-view'),
}
contextBridge.exposeInMainWorld('earModules', modules)

const recording: RecordingBridge = {
  list: () => ipcRenderer.invoke('recording:list'),
  importM4a: () => ipcRenderer.invoke('recording:import-m4a'),
  start: () => ipcRenderer.invoke('recording:start'),
  append: samples => ipcRenderer.invoke('recording:append', samples),
  finish: () => ipcRenderer.invoke('recording:finish'),
  upload: (id, token) => ipcRenderer.invoke('recording:upload', id, token),
}
contextBridge.exposeInMainWorld('earRecording', recording)
