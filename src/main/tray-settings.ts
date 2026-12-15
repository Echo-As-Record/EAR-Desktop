import type { TraySettingsInfo } from '../shared/ear.js'
import { readPrivateJson, writePrivateJson } from './saved-session.js'

export const trayPlatform = process.platform === 'win32' || process.platform === 'linux'

export class TraySettingsStore {
  private enabled = trayPlatform

  constructor(private readonly file: string, private readonly supported = trayPlatform) {
    try {
      const data = readPrivateJson(file) as { version?: unknown; closeToTray?: unknown } | null
      if (data?.version === 1 && typeof data.closeToTray === 'boolean') this.enabled = data.closeToTray
    } catch { /* Use the platform default for unreadable settings. */ }
  }

  closeToTray(): boolean { return this.enabled }

  status(): TraySettingsInfo {
    return { supported: this.supported, closeToTray: this.enabled }
  }

  setCloseToTray(enabled: boolean): TraySettingsInfo {
    if (typeof enabled !== 'boolean') throw new Error('托盘设置无效。')
    if (this.supported) {
      try { writePrivateJson(this.file, { version: 1, closeToTray: enabled }) }
      catch { throw new Error('无法保存托盘设置，请检查磁盘。') }
      this.enabled = enabled
    }
    return this.status()
  }
}
