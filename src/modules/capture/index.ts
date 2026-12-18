import type { Account, ImportForm, Selection } from '../../contracts/desktop'
import type { RawStore } from '../raw-data'

export class CaptureError extends Error {}

export class FileImport {
  private selected?: { account: Account; path: string; durationMs: number }
  constructor(
    private readonly store: RawStore,
    private readonly inspect: (path: string) => Promise<Selection>,
  ) {}
  clear() {
    delete this.selected
  }
  async select(account: Account, path: string) {
    this.clear()
    const file = await this.inspect(path)
    this.selected = { account, path, durationMs: file.durationMs }
    return file
  }
  async save(account: Account, form: ImportForm) {
    const file = this.selected
    if (
      !file ||
      file.account.userId !== account.userId ||
      file.account.instanceId !== account.instanceId
    )
      throw new CaptureError('请重新选择文件。')
    await this.store.save(account, file.path, file.durationMs, form)
    this.clear()
  }
}
