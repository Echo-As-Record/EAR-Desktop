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
  trusted: boolean
  eligible: () => boolean
  due: (before: number) => Item[]
  detail: (id: string) => Promise<RemoteItem>
  check: (item: RemoteItem) => Promise<Receipt>
  remove: (id: string, guard: () => void) => Promise<void>
  classify: (error: unknown) => 'item' | 'stop'
}

// Only verified, currently retrievable server copies may be moved to system trash.
// A historical receipt, successful metadata lookup or successful stream alone is insufficient.
export async function runRetention(port: CleanupPort, now = Date.now()) {
  if (port.trusted !== true || port.account.instanceId === TEST_INSTANCE || !port.eligible())
    return 0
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
    try {
      const remote = await port.detail(m.id)
      if (remote.user_id !== port.account.userId || !port.eligible()) break
      if (!matches(remote)) continue
      const proof = await port.check(remote)
      if (!port.eligible()) break
      if (!matches(proof)) continue
      const guard = () => {
        if (
          !port.eligible() ||
          !port
            .due(before)
            .some(
              (item) =>
                item.metadata.id === m.id &&
                item.metadata.file_size_bytes === m.file_size_bytes &&
                item.metadata.sha256 === m.sha256 &&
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
    } catch (error) {
      // An individual missing remote must not starve every other candidate.
      // Transport-wide failures (or an unknown failure) stop the pass instead.
      if (!port.eligible()) break
      if (port.classify(error) !== 'item') throw error
    }
  }
  return removed
}
