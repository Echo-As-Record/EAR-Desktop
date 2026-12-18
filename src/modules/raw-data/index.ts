import type { Account, DataScope, Item, Metadata, Receipt } from '../../contracts/desktop'
import type { AudioArtifact } from '../../contracts/capture'

export function sameSpace(left: DataScope, right: DataScope) {
  if (left === 'local' || right === 'local') return left === right
  return left.instanceId === right.instanceId && left.userId === right.userId
}

export class LibraryError extends Error {}

export function displayLabel(input: unknown) {
  if (
    typeof input !== 'string' ||
    input.length > 256 ||
    /\p{Cc}/u.test(input) ||
    [...input].length > 128
  )
    throw new LibraryError('展示名最多 128 个字符，不得含控制字符。')
  return input.trim()
}

export interface RawStore {
  list(account: DataScope): Item[]
  submit(owner: DataScope, artifact: AudioArtifact): Promise<void>
  get(account: DataScope, id: string): { metadata: Metadata; path: string }
  verified(account: DataScope, id: string): Promise<{ metadata: Metadata; path: string }>
  confirm(account: Account, receipt: Receipt): void
}

export interface LibraryStore extends RawStore {
  rename(owner: DataScope, id: string, name: string): void
  claim(account: Account, id: string, guard: () => void): Promise<void>
  remove(
    owner: DataScope,
    id: string,
    trash: (path: string) => Promise<void>,
    guard: () => void,
  ): Promise<void>
}

export function requireId(id: unknown): string {
  if (
    typeof id !== 'string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)
  )
    throw new LibraryError('无效的资料编号。')
  return id
}

export function findItem(store: RawStore, owner: DataScope, id: string) {
  const item = store.list(owner).find((row) => row.metadata.id === id)
  if (!item) throw new LibraryError('资料不在当前空间或不可用。')
  return item
}
