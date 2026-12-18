import type { Account, CollectorId, Policy, UploadJob } from '../../contracts/desktop'

export interface QueuePort {
  store: {
    jobs(account: Account): UploadJob[]
    enqueue(account: Account, id: string, auto: CollectorId | null): void
    updateJob(account: Account, job: UploadJob): void
    cancelJob(account: Account, id: string): void
  }
  account(): Account | null
  policy(): Policy
  // Resolve only after a verified receipt and task removal commit together.
  send(
    account: Account,
    id: string,
    signal: AbortSignal,
    onBytes: (sent: number) => void,
  ): Promise<void>
  // Never persist raw exceptions, paths, or server-provided error text.
  classify(error: unknown): {
    status?: number
    retryAfterMs?: number
    network?: boolean
    message: string
  }
  now?: () => number
}

export class QueueError extends Error {
  constructor(
    message: string,
    readonly code: 'paused' | 'transfer' | 'session' | 'busy' = 'transfer',
  ) {
    super(message)
  }
}

type Attempt = {
  owner: Account
  job: UploadJob
  controller: AbortController
  sent: number
  done: Promise<void>
}

function same(a: Account, b: Account | null) {
  return a.instanceId === b?.instanceId && a.userId === b.userId
}

function failed(job: UploadJob, error: ReturnType<QueuePort['classify']>, now: number): UploadJob {
  const { status, network, message, retryAfterMs } = error
  const delay =
    retryAfterMs && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(Number.MAX_SAFE_INTEGER, now + Math.ceil(retryAfterMs))
      : 0
  const retryable = status === undefined ? network : [408, 429, 500, 502, 503, 504].includes(status)
  const retry = retryable && job.attempts < (status === 500 ? 2 : 5)
  return {
    ...job,
    state: status === 401 ? 'paused' : retry ? 'waiting' : 'blocked',
    error: message,
    retryAt: retry ? Math.max(delay, now + 1000 * 2 ** (job.attempts - 1)) : null,
    ...(delay && { retryNotBefore: delay }),
  }
}

/** One worker per profile. The host owns the timer and calls suspend before switching sessions. */
export class UploadQueue {
  private active?: Attempt
  private generation = 0
  private version = 0
  private readonly now: () => number

  constructor(private readonly port: QueuePort) {
    this.now = port.now ?? Date.now
  }

  get revision() {
    return this.version
  }

  jobs(): UploadJob[] {
    const owner = this.port.account()
    if (!owner) return []
    const active = this.active
    return this.port.store.jobs(owner).map((job) => {
      if (job.state !== 'sending') return job
      if (
        active &&
        !active.controller.signal.aborted &&
        same(active.owner, owner) &&
        active.job.id === job.id
      ) {
        return { ...job, sent: active.sent }
      }
      // A previous process may have stopped after PUT but before recording its receipt.
      return { ...job, state: 'queued', sent: 0 }
    })
  }

  private update(owner: Account, job: UploadJob) {
    this.port.store.updateJob(owner, job)
    this.version++
  }

  private stop(owner: Account, id: string) {
    const active = this.active
    if (active && same(owner, active.owner) && active.job.id === id) active.controller.abort()
  }

  suspend() {
    this.generation++
    const active = this.active
    if (!active || active.controller.signal.aborted) return
    active.controller.abort()
    this.update(active.owner, { ...active.job, state: 'queued', sent: 0 })
  }

  syncPolicy() {
    const owner = this.port.account()
    if (!owner || (this.active && !same(this.active.owner, owner))) this.suspend()
    if (!owner) return
    const policy = this.port.policy()
    if (policy.paused) this.suspend()
    for (const job of this.port.store.jobs(owner)) {
      if (!job.auto || policy.auto[job.auto] || job.state === 'paused' || job.state === 'blocked')
        continue
      this.stop(owner, job.id)
      this.update(owner, {
        ...job,
        state: 'paused',
        retryAt: null,
        sent: 0,
        error: '自动上传已关闭，需手动继续。',
      })
    }
  }

  control(id: string, command: 'pause' | 'resume' | 'cancel') {
    const owner = this.port.account()
    if (!owner) throw new QueueError('请先登录。', 'session')
    const job = this.port.store.jobs(owner).find((row) => row.id === id)
    if (!job) throw new QueueError('上传任务不存在。')
    if (command === 'cancel') {
      this.stop(owner, id)
      this.port.store.cancelJob(owner, id)
      this.version++
    } else if (command === 'pause') {
      this.stop(owner, id)
      this.update(owner, { ...job, state: 'paused', retryAt: null, sent: 0 })
    } else if (command === 'resume' && (job.state === 'paused' || job.state === 'blocked')) {
      const until = job.retryNotBefore ?? 0
      const wait = until > this.now()
      this.update(owner, {
        ...job,
        auto: null,
        attempts: 0,
        state: wait ? 'waiting' : 'queued',
        retryAt: wait ? until : null,
        sent: 0,
        error: null,
      })
    }
  }

  async tick() {
    this.syncPolicy()
    const owner = this.port.account()
    if (!owner || this.active || this.port.policy().paused) return
    const now = this.now()
    const next = this.jobs().find(
      (job) =>
        (job.state === 'queued' || job.state === 'waiting') &&
        (job.retryAt ?? 0) <= now &&
        (job.retryNotBefore ?? 0) <= now,
    )
    // Failed attempts leave an actionable persisted job. Only manual callers need the original error.
    if (next) await this.start(owner, next).catch(() => undefined)
  }

  async manual(id: string): Promise<void> {
    const owner = this.port.account()
    if (!owner) throw new QueueError('请先登录。', 'session')
    if (this.port.policy().paused) throw new QueueError('上传已全局暂停。', 'paused')
    const generation = this.generation
    const job = this.jobs().find((row) => row.id === id)
    if ((job?.retryNotBefore ?? 0) > this.now())
      throw new QueueError('服务器要求稍后重试。', 'paused')
    const active = this.active
    if (
      active &&
      same(active.owner, owner) &&
      active.job.id === id &&
      !active.controller.signal.aborted
    )
      return active.done
    // Mark as explicitly authorized before waiting for the sole worker. Do not change collector settings.
    this.port.store.enqueue(owner, id, null)
    this.version++
    while (this.active) {
      const current = this.active
      if (same(current.owner, owner) && current.job.id === id && !current.controller.signal.aborted)
        return current.done
      await current.done.catch(() => undefined)
    }
    if (generation !== this.generation || !same(owner, this.port.account()))
      throw new QueueError('账号或队列状态已变化。', 'session')
    if (this.port.policy().paused) throw new QueueError('上传已全局暂停。', 'paused')
    const next = this.jobs().find((row) => row.id === id)
    if (!next || next.state !== 'queued') throw new QueueError('任务已暂停或取消。', 'paused')
    return this.start(owner, next)
  }

  private start(owner: Account, next: UploadJob) {
    const job: UploadJob = {
      ...next,
      state: 'sending',
      attempts: next.attempts + 1,
      retryAt: null,
      sent: 0,
      error: null,
    }
    delete job.retryNotBefore
    this.update(owner, job)
    const active: Attempt = {
      owner,
      job,
      controller: new AbortController(),
      sent: 0,
      done: Promise.resolve(),
    }
    this.active = active
    active.done = this.attempt(active).finally(() => {
      delete this.active
      this.version++
    })
    return active.done
  }

  private async attempt(active: Attempt) {
    const {
      job,
      owner,
      controller: { signal },
    } = active
    try {
      await this.port.send(owner, job.id, signal, (sent) => {
        if (!signal.aborted && Number.isSafeInteger(sent))
          active.sent = Math.max(active.sent, Math.min(job.total, sent))
      })
      if (signal.aborted || !same(owner, this.port.account()))
        throw new QueueError('已停止本次上传。', 'paused')
    } catch (error) {
      if (signal.aborted) throw new QueueError('已停止本次上传，远端结果可能未确认。', 'paused')
      this.update(owner, failed(job, this.port.classify(error), this.now()))
      if (!same(owner, this.port.account()))
        throw new QueueError('账号会话已变化，请重新登录。', 'session')
      throw error
    }
  }
}
