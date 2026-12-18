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
  select: () => ipcRenderer.invoke('ear:select'),
  save: (form) => ipcRenderer.invoke('ear:save', form),
  upload: (id) => ipcRenderer.invoke('ear:upload', id),
  audit: () => ipcRenderer.invoke('ear:audit'),
}
contextBridge.exposeInMainWorld('ear', bridge)
