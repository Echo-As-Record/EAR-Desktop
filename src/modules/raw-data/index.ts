import type { Account, Item, Metadata, Receipt, ImportForm } from '../../contracts/desktop'

export interface RawStore {
  list(account: Account): Item[]
  save(account: Account, path: string, durationMs: number, form: ImportForm): Promise<void>
  get(account: Account, id: string): { metadata: Metadata; path: string }
  verified(account: Account, id: string): Promise<{ metadata: Metadata; path: string }>
  confirm(account: Account, receipt: Receipt): void
}
