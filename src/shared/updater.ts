export type UpdateChannel = 'stable' | 'dev'

export type UpdatePhase = 'unsupported' | 'development' | 'idle' | 'checking'
  | 'available' | 'not-available' | 'downloading' | 'downloaded'
  | 'installing' | 'error'

export type UpdateCheckSource = 'startup' | 'manual'

export interface UpdateStatus {
  revision: number
  currentVersion: string
  channel: UpdateChannel
  defaultChannel: UpdateChannel
  phase: UpdatePhase
  checkSource?: UpdateCheckSource
  availableVersion: string | null
  downloadedVersion: string | null
  progressPercent: number | null
  transferredBytes: number | null
  totalBytes: number | null
  checkedAtMs: number | null
  message: string | null
  corrupted?: boolean
}

export const updaterChannels = {
  status: 'updater:status',
  setChannel: 'updater:set-channel',
  check: 'updater:check',
  download: 'updater:download',
  install: 'updater:install',
  changed: 'updater:changed',
} as const

export interface UpdaterBridge {
  status(): Promise<UpdateStatus>
  setChannel(channel: UpdateChannel): Promise<UpdateStatus>
  check(): Promise<UpdateStatus>
  download(expectedVersion: string, expectedChannel: UpdateChannel): Promise<UpdateStatus>
  install(expectedVersion: string, expectedChannel: UpdateChannel): Promise<{ ok: true } | { ok: false; message: string }>
  onChanged(listener: (status: UpdateStatus) => void): () => void
}

export interface UpdatePromptMemory {
  dismissedAvailableKeys: readonly string[]
  dismissedDownloadingKeys: readonly string[]
  dismissedDownloadedKeys: readonly string[]
  activeFlowKey: string | null
}

export function initialUpdatePromptMemory(): UpdatePromptMemory {
  return {
    dismissedAvailableKeys: [],
    dismissedDownloadingKeys: [],
    dismissedDownloadedKeys: [],
    activeFlowKey: null,
  }
}

function addKey(list: readonly string[], key: string | null): readonly string[] {
  if (!key || list.includes(key)) return list
  return [...list, key]
}

function removeKey(list: readonly string[], key: string): readonly string[] {
  return list.includes(key) ? list.filter(item => item !== key) : list
}

export function updateVersionKey(channel: UpdateChannel, version: string | null): string | null {
  return version ? `${channel}:${version}` : null
}

export function reconcileUpdatePromptMemory(
  status: UpdateStatus | null,
  memory: UpdatePromptMemory,
): UpdatePromptMemory {
  if (!status || memory.activeFlowKey === null) return memory
  if (status.phase === 'idle' || status.phase === 'not-available'
    || status.phase === 'development' || status.phase === 'unsupported') {
    return { ...memory, activeFlowKey: null }
  }
  if (memory.activeFlowKey === 'retry' && status.phase === 'available') {
    const key = updateVersionKey(status.channel, status.availableVersion)
    return {
      ...memory,
      activeFlowKey: key,
      dismissedAvailableKeys: key ? removeKey(memory.dismissedAvailableKeys, key) : memory.dismissedAvailableKeys,
    }
  }
  const targetKey = updateVersionKey(status.channel, status.downloadedVersion ?? status.availableVersion)
  if (memory.activeFlowKey !== 'retry' && targetKey !== null && targetKey !== memory.activeFlowKey) {
    return { ...memory, activeFlowKey: null }
  }
  return memory
}

export function shouldShowUpdatePrompt(
  status: UpdateStatus | null,
  rawMemory: UpdatePromptMemory,
  options: { suppressDownloadedAutoOpen?: boolean } = {},
): boolean {
  if (!status) return false
  const memory = reconcileUpdatePromptMemory(status, rawMemory)
  const availableKey = updateVersionKey(status.channel, status.availableVersion)
  const downloadedKey = updateVersionKey(status.channel, status.downloadedVersion)

  switch (status.phase) {
    case 'available':
      if (availableKey === null || memory.dismissedAvailableKeys.includes(availableKey)) return false
      if (status.checkSource === 'manual' && memory.activeFlowKey !== availableKey) return false
      return true
    case 'downloading':
      return availableKey !== null
        && memory.activeFlowKey === availableKey
        && !memory.dismissedDownloadingKeys.includes(availableKey)
    case 'downloaded':
      if (downloadedKey === null || memory.dismissedDownloadedKeys.includes(downloadedKey)) return false
      if (options.suppressDownloadedAutoOpen && memory.activeFlowKey !== downloadedKey) return false
      return true
    case 'installing':
      return memory.activeFlowKey !== null
        && (memory.activeFlowKey === downloadedKey || memory.activeFlowKey === availableKey)
    case 'checking':
      return memory.activeFlowKey === 'retry'
    case 'error':
      return memory.activeFlowKey !== null
        && !memory.dismissedDownloadingKeys.includes(memory.activeFlowKey)
    default:
      return false
  }
}

export function acceptUpdatePrompt(
  status: UpdateStatus | null,
  memory: UpdatePromptMemory,
): UpdatePromptMemory {
  if (!status) return memory
  const key = updateVersionKey(status.channel, status.downloadedVersion ?? status.availableVersion)
  if (!key) return memory
  return {
    ...memory,
    activeFlowKey: key,
    dismissedDownloadingKeys: removeKey(memory.dismissedDownloadingKeys, key),
    dismissedDownloadedKeys: removeKey(memory.dismissedDownloadedKeys, key),
  }
}

export function beginRetryUpdatePrompt(memory: UpdatePromptMemory): UpdatePromptMemory {
  return {
    ...memory,
    activeFlowKey: 'retry',
  }
}

export function dismissUpdatePrompt(
  status: UpdateStatus | null,
  memory: UpdatePromptMemory,
): UpdatePromptMemory {
  if (!status) return { ...memory, activeFlowKey: null }
  const availableKey = updateVersionKey(status.channel, status.availableVersion)
  const downloadedKey = updateVersionKey(status.channel, status.downloadedVersion)
  switch (status.phase) {
    case 'available':
      return {
        ...memory,
        dismissedAvailableKeys: addKey(memory.dismissedAvailableKeys, availableKey),
        activeFlowKey: null,
      }
    case 'downloading':
      return {
        ...memory,
        dismissedDownloadingKeys: addKey(memory.dismissedDownloadingKeys, availableKey),
      }
    case 'downloaded':
      return {
        ...memory,
        dismissedDownloadedKeys: addKey(memory.dismissedDownloadedKeys, downloadedKey),
        activeFlowKey: null,
      }
    default:
      return { ...memory, activeFlowKey: null }
  }
}
