import { contextBridge, ipcRenderer } from 'electron'
import type { MeetingPromptChoice } from '../shared/meeting.js'

contextBridge.exposeInMainWorld('meetingPrompt', {
  context: () => ipcRenderer.invoke('meeting:prompt-context'),
  respond: (choice: MeetingPromptChoice) => ipcRenderer.invoke('meeting:prompt-action', choice),
})
