import { contextBridge, ipcRenderer } from 'electron'
import type { EarBridge, NetworkSettings } from '../shared/ear.js'
import type { UpdaterBridge, UpdateStatus } from '../shared/updater.js'
import type { UploadBridge, UploadSettings, UploadInfo } from '../shared/auto-upload.js'
import type { DialogueBridge, SyncProgress } from '../shared/dialogues.js'
import type { EarLinkBridge } from '../shared/earlink.js'
import type { RecordingBridge } from '../shared/recording.js'
import type { DesktopActivityBridge } from '../shared/desktop-activity.js'
import type { MeetingBridge } from '../shared/meeting.js'
import type { ModuleBridge } from '../shared/modules.js'

const ear: EarBridge = {
  mcpConfig: () => ipcRenderer.invoke('mcp:config'),
  copyMcp: client => ipcRenderer.invoke('mcp:copy', client),
  checkMcp: () => ipcRenderer.invoke('mcp:check'),
  originals: (filter, before) => ipcRenderer.invoke('cloud:originals', filter, before),
  original: id => ipcRenderer.invoke('cloud:original', id),
  progress: id => ipcRenderer.invoke('cloud:progress', id),
  lines: (id, part, cursor) => ipcRenderer.invoke('cloud:lines', id, part, cursor),
  audio: id => ipcRenderer.invoke('cloud:audio', id),
  exportOriginal: id => ipcRenderer.invoke('cloud:export', id),
  deleteOriginal: id => ipcRenderer.invoke('cloud:delete', id),
  controls: scope => ipcRenderer.invoke('cloud:controls', scope),
  control: (scope, id) => ipcRenderer.invoke('cloud:control', scope, id),
  saveControl: (scope, id, change) => ipcRenderer.invoke('cloud:save', scope, id, change),
  runtime: initialize => ipcRenderer.invoke('ear:runtime', initialize),
  configured: () => ipcRenderer.invoke('ear:configured'),
  networkSettings: () => ipcRenderer.invoke('ear:network-settings'),
  saveNetworkSettings: settings => ipcRenderer.invoke('ear:save-network-settings', settings),
  traySettings: () => ipcRenderer.invoke('ear:tray-settings'),
  saveTraySettings: enabled => ipcRenderer.invoke('ear:save-tray-settings', enabled),
  onTraySettingsChanged: listener => {
    const receive = (_event: Electron.IpcRendererEvent, settings: Parameters<typeof listener>[0]) => listener(settings)
    ipcRenderer.on('ear:tray-settings-changed', receive)
    return () => ipcRenderer.removeListener('ear:tray-settings-changed', receive)
  },
  accountModel: () => ipcRenderer.invoke('ear:account-model'),
  saveAccountModel: change => ipcRenderer.invoke('ear:save-account-model', change),
  onNetworkChanged: listener => {
    const channel = 'ear:network-changed'
    const notify = (_event: Electron.IpcRendererEvent, settings: NetworkSettings) => listener(settings)
    ipcRenderer.on(channel, notify)
    return () => { ipcRenderer.removeListener(channel, notify) }
  },
  connect: (token, expectedOrigin, remember, expectedRouteKey) =>
    ipcRenderer.invoke('ear:connect', token, expectedOrigin, remember, expectedRouteKey),
  savedSession: () => ipcRenderer.invoke('ear:saved-session'),
  resumeSession: (expectedOrigin, expectedRouteKey) =>
    ipcRenderer.invoke('ear:resume-session', expectedOrigin, expectedRouteKey),
  bootstrapControls: () => ipcRenderer.invoke('cloud:bootstrap-defaults'),
  disconnect: () => ipcRenderer.invoke('ear:disconnect'),
  onSessionExpired: listener => {
    const channel = 'ear:session-expired'
    const notify = () => listener()
    ipcRenderer.on(channel, notify)
    return () => { ipcRenderer.removeListener(channel, notify) }
  },
  application: (app, cursor, range) => ipcRenderer.invoke('ear:application', app, cursor, range),
  records: (kind, cursor, day) => ipcRenderer.invoke('ear:records', kind, cursor, day),
  weekCoverage: days => ipcRenderer.invoke('ear:week-coverage', days),
  uploadProgress: id => ipcRenderer.invoke('ear:upload-progress', id),
  readAutomaticNote: (receipt, expectedArtifactId) => ipcRenderer.invoke('ear:read-automatic-note', receipt, expectedArtifactId),
  noteCitation: (artifact, version, index, receipt) => ipcRenderer.invoke('ear:note-citation', artifact, version, index, receipt),
  requestRecordingNote: id => ipcRenderer.invoke('ear:request-recording-note', id),
  extractDayActivity: day => ipcRenderer.invoke('ear:extract-day-activity', day),
  activityExtractionStatus: (feedbackId, day) => ipcRenderer.invoke('ear:activity-extraction-status', feedbackId, day),
  transcript: id => ipcRenderer.invoke('ear:transcript', id),
}

contextBridge.exposeInMainWorld('ear', ear)

const uploads: UploadBridge = {
  settings: () => ipcRenderer.invoke('uploads:settings'),
  change: (source, enabled) => ipcRenderer.invoke('uploads:change', source, enabled),
  onChange: listener => {
    const receive = (_event: Electron.IpcRendererEvent, settings: UploadSettings, notice?: UploadInfo) => listener(settings, notice)
    ipcRenderer.on('uploads:changed', receive)
    return () => { ipcRenderer.removeListener('uploads:changed', receive) }
  },
}
contextBridge.exposeInMainWorld('earUploads', uploads)

const dialogues: DialogueBridge = {
  link: () => ipcRenderer.invoke('dialogue:link'),
  onProgress(listener) {
    const handle = (_event: Electron.IpcRendererEvent, progress: SyncProgress) => listener(progress)
    ipcRenderer.on('dialogue:progress', handle)
    return () => { ipcRenderer.removeListener('dialogue:progress', handle) }
  },
  recent: source => ipcRenderer.invoke('dialogue:recent', source),
  sendAll: () => ipcRenderer.invoke('dialogue:send-all'),
  openRecent: id => ipcRenderer.invoke('dialogue:open-recent', id),
  choose: source => ipcRenderer.invoke('dialogue:choose', source),
  save: (ticket, ids) => ipcRenderer.invoke('dialogue:save', ticket, ids),
  send: (ticket, ids) => ipcRenderer.invoke('dialogue:send', ticket, ids),
  discard: ticket => ipcRenderer.invoke('dialogue:discard', ticket),
}
contextBridge.exposeInMainWorld('earDialogues', dialogues)
const earUpdater: UpdaterBridge = {
  status: () => ipcRenderer.invoke('updater:status'),
  setChannel: channel => ipcRenderer.invoke('updater:set-channel', channel),
  check: () => ipcRenderer.invoke('updater:check'),
  download: (expectedVersion, expectedChannel) => ipcRenderer.invoke('updater:download', expectedVersion, expectedChannel),
  install: (expectedVersion, expectedChannel) => ipcRenderer.invoke('updater:install', expectedVersion, expectedChannel),
  onChanged: listener => {
    const channel = 'updater:changed'
    const notify = (_event: Electron.IpcRendererEvent, status: UpdateStatus) => listener(status)
    ipcRenderer.on(channel, notify)
    return () => { ipcRenderer.removeListener(channel, notify) }
  },
}
contextBridge.exposeInMainWorld('earUpdater', earUpdater)

const modules: ModuleBridge = {
  views: () => ipcRenderer.invoke('modules:views'),
  adminConnect: (token, expectedOrigin) => ipcRenderer.invoke('modules:admin-connect', token, expectedOrigin),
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
  cloudStatus: () => ipcRenderer.invoke('recording:cloud-status'),
  cloudResend: id => ipcRenderer.invoke('recording:cloud-resend', id),
  deleteLocal: id => ipcRenderer.invoke('recording:delete-local', id),
  cloudPair: () => ipcRenderer.invoke('recording:cloud-pair'),
  cloudCopyId: () => ipcRenderer.invoke('recording:cloud-copy-id'),
  cloudSend: id => ipcRenderer.invoke('recording:cloud-send', id),
  list: () => ipcRenderer.invoke('recording:list'),
  importM4a: () => ipcRenderer.invoke('recording:import-m4a'),
  start: () => ipcRenderer.invoke('recording:start'),
  append: samples => ipcRenderer.invoke('recording:append', samples),
  finish: complete => ipcRenderer.invoke('recording:finish', complete),
  upload: (id, token) => ipcRenderer.invoke('recording:upload', id, token),
}
contextBridge.exposeInMainWorld('earRecording', recording)

const meeting: MeetingBridge = {
  list: () => ipcRenderer.invoke('meeting:list'),
  sources: () => ipcRenderer.invoke('meeting:sources'),
  select: (id, systemAudio) => ipcRenderer.invoke('meeting:select', id, systemAudio),
  start: (systemAudio, microphone) => ipcRenderer.invoke('meeting:start', systemAudio, microphone),
  append: (id, chunk) => ipcRenderer.invoke('meeting:append', id, chunk),
  finish: (id, complete) => ipcRenderer.invoke('meeting:finish', id, complete),
  open: id => ipcRenderer.invoke('meeting:open', id),
  automationStatus: () => ipcRenderer.invoke('meeting:automation-status'),
  saveAutomation: settings => ipcRenderer.invoke('meeting:automation-save', settings),
  requestAutomationPermission: () => ipcRenderer.invoke('meeting:automation-permission'),
  resolveDetection: (id, choice) => ipcRenderer.invoke('meeting:automation-resolve', id, choice),
  openScreenPermissions: () => ipcRenderer.invoke('meeting:automation-screen-settings'),
  onAutomationChanged: listener => {
    const channel = 'meeting:automation-changed'
    const notify = () => listener()
    ipcRenderer.on(channel, notify)
    return () => { ipcRenderer.removeListener(channel, notify) }
  },
  presentPrompt: id => ipcRenderer.invoke('meeting:prompt-present', id),
}
contextBridge.exposeInMainWorld('earMeeting', meeting)

const desktopActivity: DesktopActivityBridge = {
  status: () => ipcRenderer.invoke('desktop-activity:status'),
  start: () => ipcRenderer.invoke('desktop-activity:start'),
  stop: () => ipcRenderer.invoke('desktop-activity:stop'),
  recent: limit => ipcRenderer.invoke('desktop-activity:recent', limit),
  onChanged: listener => {
    const channel = 'desktop-activity:changed'
    const notify = () => listener()
    ipcRenderer.on(channel, notify)
    return () => { ipcRenderer.removeListener(channel, notify) }
  },
}
contextBridge.exposeInMainWorld('desktopActivity', desktopActivity)

const earLink: EarLinkBridge = {
  status: () => ipcRenderer.invoke('earlink:status'),
  retry: () => ipcRenderer.invoke('earlink:retry'),
  checkRelay: () => ipcRenderer.invoke('earlink:check-relay'),
  saveRelay: (url, port, enabled) => ipcRenderer.invoke('earlink:save-relay', url, port, enabled),
  copyDeviceId: endpointId => ipcRenderer.invoke('earlink:copy-device-id', endpointId),
  invite: () => ipcRenderer.invoke('earlink:invite'),
  copyInvite: () => ipcRenderer.invoke('earlink:copy-invite'),
  respond: (requestId, approved) => ipcRenderer.invoke('earlink:respond', requestId, approved),
  remove: endpointId => ipcRenderer.invoke('earlink:remove', endpointId),
  recordings: () => ipcRenderer.invoke('earlink:recordings'),
  setReceivingEnabled: enabled => ipcRenderer.invoke('earlink:set-receiving-enabled', enabled),
  openRecording: (endpointId, id) => ipcRenderer.invoke('earlink:open-recording', endpointId, id),
  revealRecording: (endpointId, id) => ipcRenderer.invoke('earlink:reveal-recording', endpointId, id),
  exportRecording: (endpointId, id) => ipcRenderer.invoke('earlink:export-recording', endpointId, id),
  relayApproval: () => ipcRenderer.invoke('earlink:relay-approval'),
  copyRelayApprovalId: () => ipcRenderer.invoke('earlink:copy-relay-approval-id'),
  openRelayAdmin: () => ipcRenderer.invoke('earlink:open-relay-admin'),
  dismissRelayApproval: () => ipcRenderer.invoke('earlink:dismiss-relay-approval'),
  pairGateway: invite => ipcRenderer.invoke('earlink:pair-gateway', invite),
  unpairGateway: () => ipcRenderer.invoke('earlink:unpair-gateway'),
  onChanged: listener => {
    const channel = 'earlink:changed'
    const notify = () => listener()
    ipcRenderer.on(channel, notify)
    return () => { ipcRenderer.removeListener(channel, notify) }
  },
}
contextBridge.exposeInMainWorld('earLink', earLink)
