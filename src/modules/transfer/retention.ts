import {
  TEST_INSTANCE,
  type Account,
  type Item,
  type RemoteItem,
  type Receipt,
} from '../../contracts/desktop'

interface CleanupPort {
  account: Account
  days: 7 | 30 | 90
  eligible: () => boolean
  due: (before: number) => Item[]
  detail: (id: string) => Promise<RemoteItem>
  check: (item: RemoteItem) => Promise<Receipt>
  remove: (id: string, guard: () => void) => Promise<void>
}

// Only verified, currently retrievable server copies may be moved to system trash.
// A historical receipt, successful metadata lookup or successful stream alone is insufficient.
export async function runRetention(port: CleanupPort, now = Date.now()) {
  if (port.account.instanceId === TEST_INSTANCE || !port.eligible()) return 0
  const before = now - port.days * 86400000
  let removed = 0
  for (const { metadata: m, receipt: r, pendingUpload } of port.due(before)) {
    if (!port.eligible()) break
    const matches = (v: Receipt) =>
      v.id === m.id &&
      v.file_size_bytes === m.file_size_bytes &&
      v.sha256 === m.sha256 &&
      v.uploaded_at === r?.uploaded_at
    if (!r || pendingUpload || !matches(r)) continue
    const remote = await port.detail(m.id)
    if (remote.user_id !== port.account.userId || !matches(remote) || !port.eligible()) continue
    if (!matches(await port.check(remote)) || !port.eligible()) continue
    const guard = () => {
      if (
        !port.eligible() ||
        !port
          .due(before)
          .some(
            (item) =>
              item.metadata.id === m.id &&
              !item.pendingUpload &&
              item.receipt &&
              matches(item.receipt),
          )
      )
        throw new Error('清理条件已变化')
    }
    guard()
    await port.remove(m.id, guard)
    removed++
  }
  return removed
}
