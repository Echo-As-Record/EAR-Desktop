import { contextBridge, ipcRenderer } from 'electron'
contextBridge.exposeInMainWorld('lab', {
  list: (user) => ipcRenderer.invoke('lab:list', user),
  open: (id) => ipcRenderer.invoke('lab:open', id),
  access: (id, policy) => ipcRenderer.invoke('lab:access', id, policy),
  call: (ticket, slot, params, id) => ipcRenderer.invoke('lab:call', ticket, slot, params, id),
  draft: (ticket, date, action, value) =>
    ipcRenderer.invoke('lab:draft', ticket, date, action, value),
})
