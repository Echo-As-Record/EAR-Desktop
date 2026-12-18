import type { CollectorId, CollectorManifest, DataScope, ImportForm, Selection } from './desktop'

// Only passed inside the main process. The renderer never chooses an artifact path.
export type AudioArtifact = {
  path: string
  durationMs: number
  form: ImportForm
  collectorId: CollectorId
  taskId: string
  segment: number
}

export type Publish = (artifact: AudioArtifact) => Promise<void>
export interface Recording {
  write(samples: Int16Array, capturedAt?: number): Promise<void>
  stop(): Promise<void>
}
export interface FileCollector {
  manifest: CollectorManifest & { id: 'file-import'; mode: 'once'; permission: 'file-picker' }
  inspect(path: string): Promise<Selection>
  artifact(file: Selection, path: string, form: ImportForm, taskId: string): AudioArtifact
}
export interface MicrophoneCollector {
  manifest: CollectorManifest & { id: 'microphone'; mode: 'continuous'; permission: 'microphone' }
  start(taskId: string, minutes: 5 | 15 | 30, publish: Publish, owner: DataScope): Recording
}
export type CollectorRegistry = { 'file-import': FileCollector; microphone: MicrophoneCollector }
