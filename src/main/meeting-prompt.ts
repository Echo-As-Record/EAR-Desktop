import { BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { meetingChannels, type MeetingCandidate, type MeetingPromptChoice } from '../shared/meeting.js'

const file = join(import.meta.dirname, '../renderer/meeting-prompt.html')
const url = pathToFileURL(file).href
const width = 360
const height = 104
type Prompt = { window: BrowserWindow; owner: BrowserWindow; candidate: MeetingCandidate; pending: boolean }

export class MeetingPrompt {
  private current: Prompt | undefined
  private answered: string | undefined

  constructor(private readonly respond: (owner: BrowserWindow, id: string, choice: MeetingPromptChoice) => Promise<void>) {
    ipcMain.handle(meetingChannels.promptContext, event => ({ provider: this.from(event).candidate.provider }))
    ipcMain.handle(meetingChannels.promptAction, (event, choice: unknown) => {
      const prompt = this.from(event)
      if (choice !== 'confirm' && choice !== 'skip') throw new Error('无效的会议操作。')
      return this.reply(prompt, choice)
    })
  }

  show(owner: BrowserWindow, candidate: MeetingCandidate): void {
    if (this.answered === candidate.id || this.current?.candidate.id === candidate.id) return
    this.close()
    const work = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
    const window = new BrowserWindow({
      title: '会议录制提醒', type: 'panel', width, height,
      x: Math.max(work.x, work.x + work.width - width - 12), y: work.y + 8,
      show: false, frame: false, transparent: true, hasShadow: false, backgroundColor: '#00000000',
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      acceptFirstMouse: true, skipTaskbar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
        partition: 'meeting-prompt', preload: join(import.meta.dirname, 'meeting-prompt-preload.cjs') },
    })
    const prompt = this.current = { window, owner, candidate, pending: false }
    window.setAlwaysOnTop(true, 'floating')
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    window.webContents.on('will-navigate', event => event.preventDefault())
    window.on('close', event => {
      event.preventDefault()
      void this.reply(prompt, 'skip').catch(() => {})
    })
    window.once('closed', () => { if (this.current === prompt) this.current = undefined })
    void window.loadFile(file).then(() => {
      if (this.current === prompt && !window.isDestroyed()) window.showInactive()
    }).catch(() => { if (this.current === prompt) this.close() })
  }

  close(owner?: BrowserWindow, keepPending = false): void {
    const prompt = this.current
    if (!prompt || owner && prompt.owner !== owner || keepPending && prompt.pending) return
    this.current = undefined
    if (!prompt.window.isDestroyed()) prompt.window.destroy()
  }

  private from(event: IpcMainInvokeEvent): Prompt {
    const prompt = this.current
    if (!prompt || prompt.window.isDestroyed() || event.sender !== prompt.window.webContents
      || event.senderFrame !== event.sender.mainFrame || event.senderFrame.url !== url) {
      throw new Error('Unexpected meeting prompt request source')
    }
    return prompt
  }

  private async reply(prompt: Prompt, choice: MeetingPromptChoice): Promise<void> {
    if (this.current !== prompt || prompt.pending || prompt.owner.isDestroyed()) return
    prompt.pending = true
    try {
      await this.respond(prompt.owner, prompt.candidate.id, choice)
      this.answered = prompt.candidate.id
      if (this.current === prompt) this.close()
    } catch (error) {
      if (this.current === prompt) prompt.window.setBounds({ ...prompt.window.getBounds(), height: 116 })
      throw error
    } finally {
      prompt.pending = false
    }
  }
}
