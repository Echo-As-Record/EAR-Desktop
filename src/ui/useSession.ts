import { useEffect, useRef, useState } from 'react'
import { TEST_ORIGIN, type DesktopBridge, type Reply, type Snapshot } from '../contracts/desktop'

declare global {
  interface Window {
    ear: DesktopBridge
  }
}
const initial: Snapshot = {
  origin: TEST_ORIGIN,
  pendingRecheck: false,
  environment: 'staging',
  user: null,
  items: [],
  localItems: [],
  info: null,
  offline: false,
  remembered: false,
  expiresAt: null,
  warning: null,
  collectors: {
    modules: [],
    settings: {
      'file-import': { enabled: false },
      microphone: { enabled: false, segmentMinutes: 30 },
    },
    recording: false,
  },
}
export type Session = ReturnType<typeof useSession>

export function useSession() {
  const [snapshot, setSnapshot] = useState(initial)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [pending, setPending] = useState('')
  const [localExit, setLocalExit] = useState(false)
  const pendingRef = useRef(false)
  const initialized = useRef(false)
  const expired = useRef(false)
  function lock(message: string) {
    expired.current = true
    setSnapshot({
      ...initial,
      origin: snapshot.origin,
      environment: snapshot.environment,
      localItems: snapshot.localItems,
      collectors: snapshot.collectors,
    })
    feedback(message)
    setLocalExit(false)
  }
  function feedback(message: string, success = '') {
    setError(message)
    setNotice(success)
  }
  function sync(next: Snapshot) {
    if (next.user && !(Date.parse(next.expiresAt ?? '') > Date.now())) {
      setSnapshot({
        ...initial,
        origin: next.origin,
        environment: next.environment,
        info: next.info,
        localItems: next.localItems,
        collectors: next.collectors,
      })
      feedback('会话已过期，请重新登录。')
      setLocalExit(false)
      return
    }
    setSnapshot(next)
    if (!next.user) setLocalExit(false)
  }
  async function run<T>(key: string, action: () => Promise<Reply<T>>, apply: (value: T) => void) {
    if (pendingRef.current) return
    pendingRef.current = true
    expired.current = false
    setPending(key)
    if (key !== 'background') feedback('')
    try {
      const response = await action()
      if (expired.current && key !== 'local-mic') {
        if (key === 'mic')
          feedback(
            response.ok
              ? '会话已过期，录音已保存至原账号，请重新登录。'
              : `会话已过期。${response.error}`,
          )
        return
      }
      if (response.ok) apply(response.value)
      else {
        if (key === 'logout') setLocalExit(true)
        const current = await window.ear.state()
        if (expired.current && key !== 'local-mic') return
        sync(current.ok ? current.value : initial)
        if (key !== 'background' || !current.ok || !current.value.user)
          feedback(
            response.code === 'copy-incomplete'
              ? `${response.error} 请在资料库中选择「检查文件」。`
              : response.error,
          )
      }
    } catch {
      if (!expired.current) {
        sync(initial)
        feedback('无法读取桌面服务状态，请重新连接。')
      }
    } finally {
      pendingRef.current = false
      setPending('')
    }
  }
  function connect(first = false) {
    void run(
      first ? 'init' : 'connect',
      async () => {
        const current = await window.ear.state()
        if (!current.ok || current.value.user) return current
        sync(current.value)
        if (current.value.pendingRecheck) return current
        if (current.value.info && first) return current
        const result = await window.ear.connect()
        if (!result.ok) return result
        return {
          ok: true as const,
          value: { ...current.value, info: result.value, offline: false },
        }
      },
      sync,
    )
  }
  useEffect(() => {
    if (initialized.current) return
    initialized.current = true
    connect(true)
  }, [])

  useEffect(() => {
    if (!snapshot.user) return
    const expires = Date.parse(snapshot.expiresAt ?? '')
    let timer: number
    function check() {
      window.clearTimeout(timer)
      const remaining = expires - Date.now()
      if (remaining > 0) {
        timer = window.setTimeout(check, Math.min(remaining, 60000))
        return
      }
      expired.current = true
      sync({
        ...initial,
        origin: snapshot.origin,
        environment: snapshot.environment,
        info: snapshot.info,
        localItems: snapshot.localItems,
        collectors: snapshot.collectors,
      })
      feedback(
        pending === 'local-mic' ? '登录已过期，本机录音仍在继续。' : '会话已过期，请重新登录。',
      )
    }
    check()
    window.addEventListener('focus', check)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener('focus', check)
    }
  }, [
    snapshot.user,
    snapshot.expiresAt,
    snapshot.origin,
    snapshot.info,
    snapshot.localItems,
    pending,
  ])

  function refresh(background = false) {
    void run(
      background ? 'background' : 'refresh',
      () => window.ear.refresh(),
      (next) => {
        sync(next)
        if (!next.user) feedback('登录状态已失效，请重新登录。')
        else if (!next.offline) setLocalExit(false)
      },
    )
  }
  useEffect(() => {
    if (!snapshot.user) return
    const retry = () => refresh(true)
    window.addEventListener('online', retry)
    const timer = window.setInterval(retry, snapshot.offline ? 60000 : 300000)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('online', retry)
    }
  }, [snapshot.user, snapshot.offline])
  return {
    snapshot,
    pending,
    busy: !!pending,
    error,
    notice,
    feedback,
    sync,
    run,
    connect,
    refresh,
    localExit,
    lock,
  }
}
