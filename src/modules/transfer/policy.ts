import {
  TEST_INSTANCE,
  type Account,
  type CollectorId,
  type Item,
  type Policy,
  type Receipt,
  type RemoteItem,
} from '../../contracts/desktop'
import { sameSpace } from '../raw-data'
import { QueueError, type UploadQueue } from './queue'
import { runRetention } from './retention'

export interface TransferPolicyPort {
  queue: Pick<UploadQueue, 'revision' | 'jobs' | 'suspend' | 'syncPolicy' | 'tick'>
  account(): Account | null
  online(): boolean
  trusted(owner: Account): boolean
  read(owner: Account): Policy
  save(owner: Account, next: Policy): void
  due(owner: Account, before: number): Item[]
  detail(owner: Account, id: string, signal: AbortSignal): Promise<RemoteItem>
  check(owner: Account, item: RemoteItem, signal: AbortSignal): Promise<Receipt>
  remove(owner: Account, id: string, guard: () => void): Promise<void>
  classify(error: unknown): 'item' | 'stop'
  now?: () => number
}

export type PolicyChange = {
  owner: Account
  next: Policy
  additions: CollectorId[]
  shorter: boolean
}

const sources: CollectorId[] = ['file-import', 'microphone']

function parsePolicy(input: unknown): Policy {
  const p = input as Partial<Policy> | null
  if (
    typeof p?.paused !== 'boolean' ||
    typeof p.auto?.microphone !== 'boolean' ||
    typeof p.auto['file-import'] !== 'boolean' ||
    !(p.retention === null || p.retention === 7 || p.retention === 30 || p.retention === 90)
  ) {
    throw new QueueError('传输设置无效。')
  }
  return {
    paused: p.paused,
    retention: p.retention,
    auto: { microphone: p.auto.microphone, 'file-import': p.auto['file-import'] },
  }
}

function samePolicy(a: Policy, b: Policy) {
  return (
    a.retention === b.retention &&
    a.paused === b.paused &&
    sources.every((id) => a.auto[id] === b.auto[id])
  )
}

/** Per-session coordinator. Only the host may supply an explicitly trusted target. */
export class TransferPolicy {
  private epoch = 0
  private changes = 0
  private confirming = false
  private cleaning: AbortController | null = null
  private nextReview = 0
  private readonly now: () => number

  constructor(private readonly port: TransferPolicyPort) {
    this.now = port.now ?? Date.now
  }

  get revision() {
    return this.changes + this.port.queue.revision
  }

  private trusted(owner: Account) {
    return owner.instanceId !== TEST_INSTANCE && this.port.trusted(owner) === true
  }

  get cleanupAllowed() {
    const owner = this.port.account()
    return !!owner && this.trusted(owner)
  }

  policyFor(owner: Account): Policy {
    const value = this.port.read(owner)
    return this.trusted(owner) ? value : { ...value, retention: null }
  }

  private current(owner: Account, epoch: number) {
    const account = this.port.account()
    return this.epoch === epoch && !!account && sameSpace(owner, account)
  }

  stopCleaning() {
    this.cleaning?.abort()
  }

  suspend() {
    this.epoch++
    this.stopCleaning()
    this.port.queue.suspend()
    this.nextReview = 0
  }

  async configure(input: unknown, confirm: (change: PolicyChange) => Promise<boolean>) {
    const owner = this.port.account()
    if (!owner) throw new QueueError('请先登录。', 'session')
    if (this.confirming) throw new QueueError('正在确认传输设置。', 'busy')
    const next = parsePolicy(input)
    const previous = this.port.read(owner)
    if (next.retention !== null && !this.trusted(owner)) {
      // A pre-upgrade finite retention must not prevent pausing or revoking uploads.
      if (next.retention !== previous.retention) throw new QueueError('当前实例未获准自动清理。')
      next.retention = null
    }
    const epoch = this.epoch
    const additions = sources.filter((id) => next.auto[id] && !previous.auto[id])
    const shorter =
      next.retention !== null &&
      (previous.retention === null || next.retention < previous.retention)
    this.stopCleaning()
    if (shorter || additions.length) {
      this.confirming = true
      try {
        const accepted = await confirm({ owner, next, additions, shorter })
        if (!this.current(owner, epoch)) throw new QueueError('账号会话已变化。', 'session')
        if (!accepted) return false
        if (
          !samePolicy(previous, this.port.read(owner)) ||
          (next.retention !== null && !this.trusted(owner))
        )
          throw new QueueError('目标或设置已变化，请重新确认。')
      } finally {
        this.confirming = false
      }
    }
    this.port.save(owner, next)
    this.changes++
    this.nextReview = 0
    this.port.queue.syncPolicy()
    return true
  }

  async tick(idle: () => boolean) {
    const owner = this.port.account()
    if (!owner) {
      this.suspend()
      return
    }
    if (this.confirming || this.cleaning || !idle() || !this.port.online()) return
    const epoch = this.epoch
    await this.port.queue.tick()
    const now = this.now()
    if (
      now < this.nextReview ||
      this.cleaning ||
      !this.current(owner, epoch) ||
      !this.trusted(owner)
    )
      return
    const policy = this.port.read(owner)
    if (!policy.retention) return
    const controller = new AbortController()
    const { signal } = controller
    // Storage excludes dependencies per (owner,id). Only an actual upload is a
    // global reason to defer; a paused or blocked unrelated job isn't one.
    const eligible = () =>
      !signal.aborted &&
      !this.confirming &&
      idle() &&
      this.current(owner, epoch) &&
      this.port.online() &&
      this.trusted(owner) &&
      samePolicy(policy, this.port.read(owner)) &&
      !this.port.queue.jobs().some((job) => job.state === 'sending')
    if (!eligible()) return
    this.nextReview = now + 3_600_000
    this.cleaning = controller
    try {
      await runRetention(
        {
          account: owner,
          days: policy.retention,
          trusted: this.trusted(owner),
          eligible,
          due: (before) => this.port.due(owner, before),
          detail: (id) => this.port.detail(owner, id, signal),
          check: (item) => this.port.check(owner, item, signal),
          remove: async (id, guard) => {
            await this.port.remove(owner, id, guard)
            this.changes++
          },
          classify: (error) => this.port.classify(error),
        },
        now,
      )
    } finally {
      this.cleaning = null
    }
  }
}
