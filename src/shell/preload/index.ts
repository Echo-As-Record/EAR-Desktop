import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopBridge } from '../../contracts/desktop'

const bridge: DesktopBridge = {
  state: () => ipcRenderer.invoke('ear:state'),
  connect: () => ipcRenderer.invoke('ear:connect'),
  discover: (origin) => ipcRenderer.invoke('ear:discover', origin),
  configure: (origin, id) => ipcRenderer.invoke('ear:configure', origin, id),
  register: (input) => ipcRenderer.invoke('ear:register', input),
  login: (username, password, remember) =>
    ipcRenderer.invoke('ear:login', username, password, remember),
  refresh: () => ipcRenderer.invoke('ear:refresh'),
  logout: (localOnly) => ipcRenderer.invoke('ear:logout', localOnly),
  select: (library = 'account') => ipcRenderer.invoke('ear:select', library),
  save: (form, library = 'account') => ipcRenderer.invoke('ear:save', form, library),
  upload: (id) => ipcRenderer.invoke('ear:upload', id),
  audit: (library = 'account') => ipcRenderer.invoke('ear:audit', library),
  rename: (library, id, name) => ipcRenderer.invoke('ear:rename', library, id, name),
  remove: (library, id) => ipcRenderer.invoke('ear:remove', library, id),
  claim: (id) => ipcRenderer.invoke('ear:claim', id),
  configureCollectors: (settings, library) =>
    ipcRenderer.invoke('ear:configureCollectors', settings, library),
  micBegin: (library) => ipcRenderer.invoke('ear:micBegin', library),
  micWrite: (id, samples, capturedAt) =>
    ipcRenderer.invoke('ear:micWrite', id, samples, capturedAt),
  onMicShutdown: (callback) => {
    const listener = () => callback()
    ipcRenderer.on('ear:micShutdown', listener)
    return () => {
      ipcRenderer.removeListener('ear:micShutdown', listener)
    }
  },
  micStop: (id, incomplete) => ipcRenderer.invoke('ear:micStop', id, incomplete),
  transfers: () => ipcRenderer.invoke('ear:transfers'),
  setPolicy: (policy) => ipcRenderer.invoke('ear:setPolicy', policy),
  control: (id, command) => ipcRenderer.invoke('ear:control', id, command),
  remoteList: (cursor) => ipcRenderer.invoke('ear:remoteList', cursor),
  remoteDetail: (id) => ipcRenderer.invoke('ear:remoteDetail', id),
  download: (id) => ipcRenderer.invoke('ear:download', id),
  cancelDownload: () => ipcRenderer.invoke('ear:cancelDownload'),
  appsList: () => ipcRenderer.invoke('ear:appsList'),
  appOpen: (id) => ipcRenderer.invoke('ear:appOpen', id),
  appChange: (id, delivery, policy, action) =>
    ipcRenderer.invoke('ear:appChange', id, delivery, policy, action),
  appGrants: () => ipcRenderer.invoke('ear:appGrants'),
  appRemove: (id, revision) => ipcRenderer.invoke('ear:appRemove', id, revision),
  appCall: (ticket, request) => ipcRenderer.invoke('ear:appCall', ticket, request),
  appDraft: (ticket, date, value) => ipcRenderer.invoke('ear:appDraft', ticket, date, value),
  appClose: (ticket) => ipcRenderer.invoke('ear:appClose', ticket),
}
contextBridge.exposeInMainWorld('ear', bridge)
