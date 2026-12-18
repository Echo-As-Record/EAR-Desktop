import { contextBridge, ipcRenderer } from 'electron'
import type { DesktopBridge } from '../../contracts/desktop'

const bridge: DesktopBridge = {
  state: () => ipcRenderer.invoke('ear:state'),
  connect: () => ipcRenderer.invoke('ear:connect'),
  login: (username, password) => ipcRenderer.invoke('ear:login', username, password),
  logout: (localOnly) => ipcRenderer.invoke('ear:logout', localOnly),
  select: () => ipcRenderer.invoke('ear:select'),
  save: (form) => ipcRenderer.invoke('ear:save', form),
  upload: (id) => ipcRenderer.invoke('ear:upload', id),
  audit: () => ipcRenderer.invoke('ear:audit'),
}
contextBridge.exposeInMainWorld('ear', bridge)
