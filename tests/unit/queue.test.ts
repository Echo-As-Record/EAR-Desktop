import { expect, it, vi } from 'vitest'
import type { Account, CollectorId, Policy, UploadJob } from '../../src/contracts/desktop'
import { UploadQueue, type QueuePort } from '../../src/modules/transfer/queue'

const a = { instanceId: 'instance-1', userId: 1 }
const b = { instanceId: 'instance-1', userId: 2 }
const c = { instanceId: 'instance-2', userId: 1 }
const makeJob = (id: string, auto: CollectorId | null = null): UploadJob => ({
  id,
  state: 'queued',
  attempts: 0,
  retryAt: null,
  auto,
  error: null,
  sent: 0,
  total: 100,
})

function deferred() {
  let release!: () => void
  const done = new Promise<void>((resolve) => {
    release = resolve
  })
  return { done, release }
}

function setup() {
  let now = 1000
  const state: { owner: Account | null } = { owner: a }
  const policy: Policy = {
    paused: false,
    auto: { microphone: true, 'file-import': false },
    retention: null,
  }
  const records = new Map<string, Map<string, UploadJob>>()
  function rows(owner: Account) {
    const key = `${owner.instanceId}/${owner.userId}`
    if (!records.has(key)) records.set(key, new Map())
    return records.get(key)!
  }
  const store: QueuePort['store'] = {
    jobs: (owner) => Array.from(rows(owner).values(), (row) => ({ ...row })),
    enqueue(owner, id, auto) {
      if (rows(owner).get(id)?.state !== 'sending') rows(owner).set(id, makeJob(id, auto))
    },
    updateJob(owner, job) {
      if (rows(owner).has(job.id)) rows(owner).set(job.id, { ...job })
    },
    cancelJob(owner, id) {
      rows(owner).delete(id)
    },
  }
  const send = vi.fn<QueuePort['send']>(async (owner, id) => {
    store.cancelJob(owner, id)
  })
  const port: QueuePort = {
    store,
    account: () => state.owner,
    policy: () => policy,
    send,
    classify: (error) => ({
      message: '安全提示',
      ...(typeof error === 'number' ? { status: error } : (error as object)),
    }),
    now: () => now,
  }
  const queue = new UploadQueue(port)
  return {
    queue,
    send,
    policy,
    state,
    store,
    port,
    rows,
    advance: (ms: number) => {
      now += ms
    },
  }
}

it('只消费持久任务，单并发、按累计字节报告进度，手动与自动共享发送', async () => {
  const { queue, store, send, rows } = setup()
  store.enqueue(a, 'one', 'microphone')
  store.enqueue(a, 'two', null)
  const hold = deferred()
  send.mockImplementationOnce(async (owner, id, _signal, progress) => {
    progress(55)
    progress(51)
    progress(Number.NaN)
    await hold.done
    rows(owner).delete(id)
  })
  const attempt = queue.tick()
  const manual = queue.manual('one')
  await queue.tick()
  expect(queue.jobs()[0]).toMatchObject({ id: 'one', state: 'sending', sent: 55, attempts: 1 })
  expect(send).toHaveBeenCalledTimes(1)
  const rev = queue.revision
  hold.release()
  await Promise.all([attempt, manual])
  expect(queue.revision).toBeGreaterThan(rev)
  await queue.tick()
  await queue.tick()
  expect(send.mock.calls.map((call) => call[1])).toEqual(['one', 'two'])
  expect(queue.jobs()).toEqual([])
})

it('手动操作等待正在进行的其他上传后只执行一次', async () => {
  const { queue, store, send } = setup()
  const hold = deferred()
  send.mockImplementationOnce(async (owner, id) => {
    await hold.done
    store.cancelJob(owner, id)
  })
  const first = queue.manual('one'),
    second = queue.manual('two'),
    duplicate = queue.manual('two')
  expect(send).toHaveBeenCalledOnce()
  hold.release()
  await Promise.all([first, second, duplicate])
  expect(send.mock.calls.map((call) => call[1])).toEqual(['one', 'two'])
})

it.each([408, 429, 502, 503, 504, { network: true }])(
  '临时故障 %j，重启后仍按有界指数退避',
  async (reason) => {
    const { queue, send, advance, port } = setup()
    send.mockRejectedValue(reason)
    await expect(queue.manual('one')).rejects.toEqual(reason)
    const restarted = new UploadQueue(port)
    for (const delay of [1000, 2000, 4000, 8000]) {
      expect(restarted.jobs()[0]?.state).toBe('waiting')
      advance(delay - 1)
      const count = send.mock.calls.length
      await restarted.tick()
      expect(send).toHaveBeenCalledTimes(count)
      advance(1)
      await restarted.tick()
    }
    advance(100000)
    await restarted.tick()
    expect(send).toHaveBeenCalledTimes(5)
    expect(restarted.jobs()[0]).toMatchObject({
      state: 'blocked',
      attempts: 5,
      error: '安全提示',
      retryAt: null,
    })
  },
)

it('服务器要求的等待时间跨暂停、重启和手动操作保留', async () => {
  const { queue, send, port, advance } = setup()
  send.mockRejectedValueOnce({ status: 429, retryAfterMs: 30000 })
  await expect(queue.manual('one')).rejects.toMatchObject({ status: 429 })
  expect(queue.jobs()[0]?.retryAt).toBe(31000)
  queue.control('one', 'pause')
  queue.control('one', 'resume')
  const restarted = new UploadQueue(port)
  advance(29999)
  await restarted.tick()
  await expect(restarted.manual('one')).rejects.toMatchObject({ code: 'paused' })
  expect(send).toHaveBeenCalledOnce()
  advance(1)
  await restarted.tick()
  expect(send).toHaveBeenCalledTimes(2)
  expect(queue.jobs()).toEqual([])
})

it('500 只允许一次自动重试', async () => {
  const { queue, send, advance } = setup()
  send.mockRejectedValue(500)
  await expect(queue.manual('one')).rejects.toBe(500)
  advance(1000)
  await queue.tick()
  advance(60000)
  await queue.tick()
  expect(send).toHaveBeenCalledTimes(2)
  expect(queue.jobs()[0]?.state).toBe('blocked')
})

it.each([400, 403, 404, 409, 413, 422])('明确拒绝 %i 时不自动重试', async (status) => {
  const { queue, store, send, advance } = setup()
  store.enqueue(a, 'one', null)
  send.mockRejectedValueOnce(status)
  await queue.tick()
  advance(30000)
  await queue.tick()
  expect(send).toHaveBeenCalledOnce()
  expect(queue.jobs()[0]?.state).toBe('blocked')
})

it('401 暂停，不自动循环；只有恢复后显式继续才发送', async () => {
  const { queue, send, state, store } = setup()
  store.enqueue(a, 'one', null)
  send.mockImplementationOnce(async () => {
    state.owner = null
    throw 401
  })
  await queue.tick()
  expect(queue.jobs()).toEqual([])
  state.owner = a
  await queue.tick()
  expect(queue.jobs()[0]?.state).toBe('paused')
  queue.control('one', 'resume')
  await queue.tick()
  expect(send).toHaveBeenCalledTimes(2)
})

it.each([b, c])('同 ID 不串账号、实例或进度；迟到失败不得写回', async (other) => {
  const { queue, send, state, store, rows } = setup()
  const hold = deferred()
  store.enqueue(other, 'one', null)
  send.mockImplementationOnce(async (_owner, _id, _signal, progress) => {
    progress(90)
    await hold.done
    throw 409
  })
  const result = queue.manual('one')
  state.owner = other
  queue.syncPolicy()
  expect(send.mock.calls[0]?.[2].aborted).toBe(true)
  expect(queue.jobs()).toEqual([makeJob('one')])
  hold.release()
  await expect(result).rejects.toMatchObject({ code: 'paused' })
  expect(rows(a).get('one')?.state).toBe('queued')
  expect(rows(other).get('one')).toEqual(makeJob('one'))
})

it.each(['pause', 'cancel'] as const)('在途 %s 后保留控制结果，迟到响应不重建', async (command) => {
  const { queue, send } = setup()
  const hold = deferred()
  send.mockImplementationOnce(() => hold.done)
  const result = queue.manual('one')
  queue.control('one', command)
  expect(send.mock.calls[0]?.[2].aborted).toBe(true)
  hold.release()
  await expect(result).rejects.toMatchObject({ code: 'paused' })
  await queue.tick()
  expect(send).toHaveBeenCalledOnce()
  expect(queue.jobs().map((j) => j.state)).toEqual(command === 'cancel' ? [] : ['paused'])
})

it('全局暂停中止在途但不取消，持久化 sending 在重启后重试', async () => {
  const { queue, send, policy, store, rows, port } = setup()
  const hold = deferred()
  store.enqueue(a, 'one', null)
  send.mockImplementationOnce(() => hold.done)
  const result = queue.tick()
  policy.paused = true
  queue.syncPolicy()
  expect(send.mock.calls[0]?.[2].aborted).toBe(true)
  hold.release()
  await result
  await queue.tick()
  expect(queue.jobs()[0]?.state).toBe('queued')
  await expect(queue.manual('two')).rejects.toMatchObject({ code: 'paused' })
  expect(rows(a).has('two')).toBe(false)
  policy.paused = false
  await queue.tick()
  rows(a).set('two', { ...makeJob('two'), state: 'sending', attempts: 1 })
  await new UploadQueue(port).tick()
  expect(send.mock.calls.map((call) => call[1])).toEqual(['one', 'one', 'two'])
})

it('停用来源仅暂停对应自动任务，重新启用也不补传，手动恢复去除自动标志', async () => {
  const { queue, send, policy, store } = setup()
  const hold = deferred()
  store.enqueue(a, 'one', 'microphone')
  store.enqueue(a, 'two', 'microphone')
  store.enqueue(a, 'three', null)
  send.mockImplementationOnce(() => hold.done)
  const result = queue.tick()
  policy.auto.microphone = false
  queue.syncPolicy()
  expect(send.mock.calls[0]?.[2].aborted).toBe(true)
  hold.release()
  await result
  await queue.tick()
  policy.auto.microphone = true
  await queue.tick()
  expect(send.mock.calls.map((call) => call[1])).toEqual(['one', 'three'])
  expect(queue.jobs().map((j) => j.state)).toEqual(['paused', 'paused'])
  queue.control('one', 'resume')
  expect(queue.jobs()[0]?.auto).toBeNull()
  await queue.tick()
  await queue.manual('two')
  expect(queue.jobs()).toEqual([])
})
