import type {
  DataScope,
  ImportForm,
  Selection,
  CollectorSettings,
  CollectorState,
} from '../../contracts/desktop'
import type { CollectorRegistry, Recording } from '../../contracts/capture'
import { sameSpace, type RawStore } from '../raw-data'

export class CaptureError extends Error {}

export function validateSettings(value: unknown): CollectorSettings {
  const settings = value as CollectorSettings
  if (
    typeof settings?.['file-import']?.enabled !== 'boolean' ||
    typeof settings?.microphone?.enabled !== 'boolean' ||
    ![5, 15, 30].includes(settings.microphone.segmentMinutes)
  )
    throw new CaptureError('采集设置无效。')
  return {
    'file-import': { enabled: settings['file-import'].enabled },
    microphone: {
      enabled: settings.microphone.enabled,
      segmentMinutes: settings.microphone.segmentMinutes,
    },
  }
}

type ActiveTask = {
  id: string
  recorder: Recording
  started: number
  lastEnd?: number
  stopping?: Promise<void>
  incomplete?: boolean
  notify?: (result: Promise<void>) => void
  completion?: Promise<void>
}

export class CaptureHost {
  private selected?: { account: DataScope; path: string; file: Selection; taskId: string }
  private active?: ActiveTask
  constructor(
    private readonly store: Pick<RawStore, 'submit'>,
    private readonly registry: CollectorRegistry,
    private readonly newId: () => string,
    private readonly preferences: {
      read: () => CollectorSettings
      save: (settings: CollectorSettings) => void
    },
  ) {}
  get recording() {
    return !!this.active
  }
  get state(): CollectorState {
    return {
      modules: Object.values(this.registry).map((entry) => entry.manifest),
      settings: this.preferences.read(),
      recording: this.recording,
    }
  }
  configure(input: unknown) {
    if (this.recording) throw new CaptureError('请先停止录音。')
    const settings = validateSettings(input)
    this.preferences.save(settings)
    if (!settings['file-import'].enabled) this.clear()
  }
  assertFileEnabled() {
    if (this.recording || !this.preferences.read()['file-import'].enabled)
      throw new CaptureError('文件导入当前不可用。')
  }
  clear() {
    delete this.selected
  }
  async select(account: DataScope, path: string) {
    this.assertFileEnabled()
    this.clear()
    const file = await this.registry['file-import'].inspect(path)
    this.selected = { account, path, file, taskId: this.newId() }
    return file
  }
  async save(account: DataScope, form: ImportForm) {
    this.assertFileEnabled()
    const file = this.selected
    if (!file || !sameSpace(file.account, account)) throw new CaptureError('请重新选择文件。')
    const artifact = this.registry['file-import'].artifact(file.file, file.path, form, file.taskId)
    await this.store.submit(file.account, artifact)
    this.clear()
  }

  begin(owner: DataScope) {
    const settings = this.preferences.read().microphone
    if (this.recording || !settings.enabled) throw new CaptureError('麦克风已停用或正在运行。')
    this.clear()
    const id = this.newId()
    const fixed = owner === 'local' ? owner : { ...owner }
    const recorder = this.registry.microphone.start(
      id,
      settings.segmentMinutes,
      (artifact) => {
        if (artifact.taskId !== id || artifact.collectorId !== 'microphone')
          throw new CaptureError('采集任务不一致。')
        return this.store.submit(fixed, artifact)
      },
      fixed,
    )
    this.active = { id, recorder, started: Date.now() }
    return id
  }
  async write(id: unknown, data: unknown, capturedAt?: unknown) {
    const current = this.active
    if (!current || current.id !== id || current.stopping)
      throw new CaptureError('录音任务已结束。')
    if (!(data instanceof Int16Array) || !data.length || data.length > 16000)
      throw new CaptureError('音频数据块无效。')
    // Only accept ordered sample times from this session. Allow one millisecond
    // of rounding and a small lead for Web Audio's render-ahead buffer.
    if (capturedAt !== undefined) {
      if (
        typeof capturedAt !== 'number' ||
        !Number.isSafeInteger(capturedAt) ||
        capturedAt < current.started - 1000 ||
        capturedAt > Date.now() + 2000 ||
        (current.lastEnd !== undefined &&
          capturedAt < current.lastEnd + Math.floor(data.length / 16) - 1)
      )
        throw new CaptureError('采样时间无效或顺序错误。')
      current.lastEnd = capturedAt
    } else if (current.lastEnd !== undefined) throw new CaptureError('缺少采样时间。')
    await current.recorder.write(data, capturedAt)
  }
  // A native close must wait for the renderer to call stop, not start sealing
  // before the final AudioWorklet message and queued IPC writes have arrived.
  awaitStop(): Promise<void> {
    const task = this.active
    if (!task) return Promise.resolve()
    task.completion ??=
      task.stopping ??
      new Promise<void>((resolve) => {
        task.notify = resolve
      })
    return task.completion.then(() => {
      if (task.incomplete) throw new CaptureError('录音未完整送达。')
    })
  }
  async stop(id: unknown, incomplete?: unknown) {
    if (!this.active || this.active.id !== id) throw new CaptureError('录音任务不匹配。')
    if (incomplete !== undefined && typeof incomplete !== 'boolean')
      throw new CaptureError('录音结束状态无效。')
    this.active.incomplete ||= incomplete === true
    await this.shutdown()
  }
  async shutdown() {
    this.clear()
    const task = this.active
    if (!task) return
    task.stopping ??= Promise.resolve()
      .then(() => task.recorder.stop())
      .finally(() => {
        if (this.active === task) delete this.active
      })
    task.notify?.(task.stopping)
    return task.stopping
  }
}
