import { useCallback, useEffect, useRef, useState } from 'react'
import type { Reply, Transfers } from '../contracts/desktop'
import type { Session } from './useSession'

// Owned by Workspace. A local recording can outlive login; discard account data.
// Polling and task controls must stay independent of a pending upload / download.
export function useTransfers(session: Session) {
  const [status, setStatus] = useState<Transfers | null>(null)
  const [problem, setProblem] = useState('')
  const [pollFailure, setPollFailure] = useState('')
  const [editing, setEditing] = useState(false)
  const current = useRef(session)
  current.current = session
  const active = useRef(false)
  const revision = useRef<number | null>(null)
  const request = useRef(0)
  const locked = useRef(false)

  const receive = useCallback(async (reply: Reply<Transfers>, seq: number) => {
    if (!active.current || request.current !== seq) return
    if (!reply.ok) {
      if (reply.code === 'busy') return
      setPollFailure(reply.error)
      if (reply.code === 'session' || reply.code === 'instance-mismatch') {
        setStatus(null)
        current.current.lock(reply.error)
      }
      return
    }
    setPollFailure('')
    const value = reply.value
    setStatus(value)
    if (revision.current === value.revision || current.current.busy) return
    const next = await window.ear.state()
    if (!active.current || request.current !== seq || current.current.busy) return
    if (next.ok) {
      const previous = current.current.snapshot
      if (next.value.user?.id !== previous.user?.id || next.value.origin !== previous.origin) {
        current.current.lock('账号已变化，请重新登录。')
        return
      }
      current.current.sync(next.value)
      revision.current = value.revision
    } else if (next.code === 'session' || next.code === 'instance-mismatch') {
      current.current.lock(next.error)
    }
  }, [])

  const loggedIn = Boolean(session.snapshot.user)
  useEffect(() => {
    if (!loggedIn) {
      setStatus(null)
      setProblem('')
      revision.current = null
      return
    }
    active.current = true
    let timer: number
    let stopped = false
    const poll = async () => {
      if (stopped || !active.current) return
      if (
        !locked.current &&
        current.current.pending !== 'mic' &&
        current.current.pending !== 'local-mic'
      ) {
        const seq = ++request.current
        try {
          const reply = await window.ear.transfers()
          await receive(reply, seq)
        } catch {
          if (active.current && request.current === seq) setPollFailure('无法读取传输进度。')
        }
      }
      if (!stopped && active.current) timer = window.setTimeout(poll, 900)
    }
    void poll()
    return () => {
      stopped = true
      active.current = false
      request.current++
      window.clearTimeout(timer)
    }
  }, [loggedIn, receive])

  async function control(action: () => Promise<Reply<Transfers>>, message = '') {
    if (locked.current || !active.current) return
    locked.current = true
    setEditing(true)
    setProblem('')
    const seq = ++request.current
    try {
      const result = await action()
      await receive(result, seq)
      if (!active.current) return
      if (!result.ok) setProblem(result.error)
      else {
        if (message) current.current.feedback('', message)
        return result.value
      }
    } catch {
      if (active.current) setProblem('传输操作未确认，请核对状态。')
    } finally {
      locked.current = false
      if (active.current) setEditing(false)
    }
  }
  return { status, editing, problem: problem || pollFailure, control }
}

export type TransferView = ReturnType<typeof useTransfers>
