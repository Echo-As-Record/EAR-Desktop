import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type {
  AppDraft,
  AppField,
  AppRequest,
  AppResult,
  AppRow,
  AppSnapshot,
  AppView,
  PageAction,
} from '../../contracts/apps'
import type { Reply } from '../../contracts/desktop'

export type EditorProps = {
  view: AppView
  offline: boolean
  invoke: <T>(operation: () => Promise<Reply<T>>) => Promise<T>
  canLeave: { current: () => boolean }
  close: () => void
  manage: () => void
}

type Loaded = Extract<AppResult, { slot: 'load' }>
type Feedback = { code: string; text: string; error?: boolean }

// Creation and writes use different UUIDv7s; moving a row never changes its key.
export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  let now = Date.now()
  for (let i = 5; i >= 0; i--) {
    bytes[i] = now % 256
    now = Math.floor(now / 256)
  }
  bytes[6] = 0x70 | (bytes[6]! & 15)
  bytes[8] = 0x80 | (bytes[8]! & 63)
  const hex = Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('')
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-')
}

export function newRow(page: AppView['page']): AppRow {
  return {
    [page.key]: newId(),
    ...Object.fromEntries(page.fields.map((field) => [field.name, ''])),
  }
}

export function invalidField(field: AppField, value: string) {
  if (field.required && !value.trim()) return '请填写此项'
  if ([...value].length > field.maxChars) return '超出字数限制'
  if (
    /\p{Cs}/u.test(value) ||
    value.includes('\0') ||
    (!field.multiline && /[\p{Cc}\u2028\u2029]/u.test(value))
  )
    return '含不支持的字符'
  return ''
}

function fault(e: unknown) {
  return {
    code:
      e && typeof e === 'object' && 'code' in e && typeof e.code === 'string' ? e.code : 'internal',
    text:
      e && typeof e === 'object' && 'error' in e && typeof e.error === 'string'
        ? e.error
        : '应用服务暂时不可用，请稍后再试。',
    error: true,
  }
}

// The host has already validated field shape, row identities and the receipt.
// Compare ordered values rather than object property order, including on restore.
function equalRows(a: AppRow[], b: AppRow[], page: AppView['page']) {
  const names = [page.key, ...page.fields.map((f) => f.name)]
  return (
    a.length === b.length && a.every((row, i) => names.every((name) => row[name] === b[i]?.[name]))
  )
}

function writeRequest(
  intent: 'save' | 'delete' | 'generate',
  date: string,
  doc: Loaded['doc'],
  draft: AppDraft | null,
): AppRequest {
  const requestId = newId()
  if (intent === 'save' && draft)
    return {
      slot: intent,
      date,
      requestId,
      id: draft.id,
      baseRevision: draft.baseRevision,
      list: draft.list,
    }
  const request = {
    slot: intent,
    date,
    requestId,
    id: doc?.id ?? null,
    baseRevision: doc?.revision ?? null,
  }
  return intent === 'generate'
    ? { ...request, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }
    : request
}

// One hook instance per application ticket and local calendar date. Nothing is
// restored until the host has accepted a fresh read for that exact scope.
export function useAppDocument(
  { view, invoke, close, canLeave, offline }: EditorProps,
  date: string,
) {
  const { ticket, page } = view
  const [remote, setRemote] = useState<Loaded | null>(null)
  const [marks, setMarks] = useState<string[] | null>(null)
  const [marksUnavailable, setMarksUnavailable] = useState(false)
  const [snapshot, setSnapshot] = useState<AppSnapshot | null>(null)
  const [local, setLocal] = useState('')
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [readError, setReadError] = useState('')
  const [canRequest, setCanRequest] = useState(false)
  const manualRead = useRef(false)
  const [failures, setFailures] = useState(0)
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(true)
  const live = useRef(false)
  const readEpoch = useRef(0)
  const writing = useRef(false)
  const reading = useRef(false)
  const unsaved = useRef(false)
  const draftEpoch = useRef(0)
  const queue = useRef(Promise.resolve(true))
  const draft = snapshot?.draft ?? null
  const pending = snapshot?.pending ?? null
  const doc = remote?.doc ?? null
  const running = remote?.generation.status === 'running'
  const readOnly = page.readonly || !!remote?.readOnly
  const conflict =
    !!draft &&
    (draft.baseRevision === null
      ? doc !== null
      : doc?.id !== draft.id || doc.revision !== draft.baseRevision)
  const dirty =
    !!draft && (draft.baseRevision === null || !equalRows(draft.list, draft.original, page))
  const valid =
    !!draft && draft.list.every((row) => page.fields.every((f) => !invalidField(f, row[f.name]!)))

  function invalidate() {
    live.current = false
    readEpoch.current++
    draftEpoch.current++
  }

  function locked(code: string) {
    if (!['app-changed', 'denied', 'session', 'instance-mismatch', 'closed'].includes(code))
      return false
    invalidate()
    close()
    return true
  }

  async function load(restore = false, userInitiated = false) {
    if (!live.current || reading.current) return false
    const epoch = ++readEpoch.current
    const current = () => live.current && epoch === readEpoch.current
    reading.current = true
    setLoading(true)
    try {
      const value = await invoke(() =>
        window.ear.appCall(ticket, {
          slot: 'load',
          date,
          ...(userInitiated && page.readonly && { userInitiated: true }),
        }),
      )
      if (!current()) return false
      if (value.slot !== 'load') throw Error()
      if (restore && !page.readonly) {
        const cached = await invoke(() => window.ear.appDraft(ticket, date))
        if (!current()) return false
        setSnapshot(cached)
        if (cached?.draft) setLocal('已恢复本机草稿')
      }
      setRemote(value)
      manualRead.current = false
      setCanRequest(false)
      setFailures(0)
      setReadError('')
      setMarksUnavailable(false)
      // A date mark failure is not a missing document. Do not clear content.
      try {
        const index = await invoke(() => window.ear.appCall(ticket, { slot: 'index', date }))
        if (!current()) return false
        setMarks(index.slot === 'index' ? index.dates : null)
      } catch (e) {
        if (!current()) return false
        const { code } = fault(e)
        if (locked(code)) return false
        setMarks(null)
        setMarksUnavailable(true)
      }
      return true
    } catch (e) {
      const error = fault(e)
      if (current() && !locked(error.code)) {
        if (page.readonly && (error.code === 'app-permission' || error.code === 'app-granted')) {
          // Do not retain previously authorized content, or silently try again
          // when a native permission dialog returns focus to this window.
          manualRead.current = true
          setRemote(null)
          setMarks(null)
          setMarksUnavailable(false)
          const granted = error.code === 'app-granted'
          setCanRequest(!granted)
          setReadError(granted ? '' : '查看此内容需要额外权限。')
          setFeedback(granted ? { code: error.code, text: '授权已更新，点击刷新后查看。' } : null)
          return false
        }
        setCanRequest(false)
        setReadError(error.text)
        setFailures((n) => n + 1)
      }
      return false
    } finally {
      if (current()) {
        reading.current = false
        setLoading(false)
      }
    }
  }

  function leave() {
    if (writing.current) return false
    return !unsaved.current || window.confirm('本机草稿尚未保存，离开后可能丢失更改。仍要离开吗？')
  }

  // Browsing a month must not change the active date, draft or action flags.
  // Never prefetch a protected index before the current page has loaded.
  async function monthMarks(first: string) {
    if (!live.current || offline || !remote || readError || writing.current || manualRead.current)
      return null
    const epoch = readEpoch.current
    try {
      const value = await invoke(() => window.ear.appCall(ticket, { slot: 'index', date: first }))
      return live.current && epoch === readEpoch.current && value.slot === 'index'
        ? value.dates
        : null
    } catch (e) {
      if (live.current) locked(fault(e).code)
      return null
    }
  }
  useLayoutEffect(() => {
    live.current = true
    canLeave.current = leave
    const epoch = readEpoch.current
    // Coalesce Strict Mode's mount/cleanup/remount before the first IPC request.
    void Promise.resolve().then(() => {
      if (epoch === readEpoch.current) void load(true)
    })
    return () => {
      invalidate()
      reading.current = false
      canLeave.current = () => true
    }
  }, [])

  useEffect(() => {
    if (offline || saving || failures >= 5) return
    const refresh = () => {
      if (!document.hidden && !writing.current && !manualRead.current) void load(!remote)
    }
    const interval = running ? window.setInterval(refresh, 3000) : undefined
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [remote, running, saving, failures, offline])

  function persist(next: AppSnapshot | null) {
    if (page.readonly) return Promise.resolve(false)
    const epoch = ++draftEpoch.current
    unsaved.current = true
    setLocal('正在保存本机草稿…')
    // Serialize writes and coalesce typing that supersedes a queued snapshot.
    // Pending requests and successful clears must not be overtaken by keystrokes.
    queue.current = queue.current.then(async () => {
      if (epoch !== draftEpoch.current || !live.current) return false
      try {
        await invoke(() => window.ear.appDraft(ticket, date, next))
        if (epoch !== draftEpoch.current || !live.current) return false
        unsaved.current = false
        setLocal(next?.draft ? '本机草稿已保存' : '')
        return true
      } catch (e) {
        if (epoch === draftEpoch.current && live.current && !locked(fault(e).code))
          setLocal('尚未在本机保存，请勿离开。')
        return false
      }
    })
    return queue.current
  }

  function change(next: AppDraft) {
    if (!live.current || readOnly || pending || writing.current) return
    const updated = { draft: next, pending: null }
    setSnapshot(updated)
    setFeedback(null)
    void persist(updated)
  }

  // Only explicit user reconciliation can release an uncertain result. This
  // never retries or silently rebases the draft onto a new server revision.
  async function finishLocal(keepDraft: boolean) {
    if (!live.current || writing.current || readOnly || (!keepDraft && pending)) return
    writing.current = true
    setSaving(true)
    const next = keepDraft && draft ? { draft, pending: null } : null
    try {
      if (await persist(next)) {
        setSnapshot(next)
        setFeedback(null)
      }
    } finally {
      writing.current = false
      setSaving(false)
    }
  }

  async function write(intent: 'save' | 'delete' | 'generate') {
    if (
      offline ||
      !remote ||
      readOnly ||
      pending ||
      reading.current ||
      writing.current ||
      !live.current
    )
      return
    const request = writeRequest(intent, date, doc, draft)
    const submitted = { draft, pending: { request, time: Date.now() } }
    writing.current = true
    setSaving(true)
    setFeedback(null)
    try {
      if (!(await persist(submitted))) {
        setFeedback({ code: 'local', text: '无法保存本机请求，尚未发送。', error: true })
        return
      }
      setSnapshot(submitted)
      const result = await invoke(() => window.ear.appCall(ticket, request))
      if (!live.current) return
      if (
        result.slot !== intent ||
        (result.slot === 'save' &&
          (!draft ||
            result.doc.id !== draft.id ||
            result.doc.revision === draft.baseRevision ||
            !equalRows(result.doc.list, draft.list, page)))
      )
        throw Error()
      if (!(await persist(null))) {
        setFeedback({
          code: 'local',
          text: '服务器已确认，未能清理本机草稿，请重新核对。',
          error: true,
        })
        return
      }
      setSnapshot(null)
      setRemote(null)
      if (await load())
        setFeedback({
          code: intent,
          text: intent === 'save' ? '已保存' : intent === 'delete' ? '已删除' : '已受理生成任务',
        })
    } catch (e) {
      const error = fault(e)
      if (!live.current || locked(error.code)) return
      const rejected = [
        'app-permission',
        'app-granted',
        'paused',
        'app-running',
        'invalid-input',
        'busy',
        'conflict',
        'invalid-credentials',
      ].includes(error.code)
      if (rejected) {
        const retained = draft ? { draft, pending: null } : null
        if (!(await persist(retained))) return
        setSnapshot(retained)
      }
      if (!rejected || error.code === 'conflict' || error.code === 'app-running') await load()
      if (!live.current) return
      if (error.code === 'app-granted')
        setFeedback({ code: error.code, text: '已更新授权，请再次发起操作。' })
      else if (error.code === 'app-permission')
        setFeedback({ code: error.code, text: '未授予所需权限，操作未执行。', error: true })
      else if (error.code === 'paused') setFeedback({ code: error.code, text: '已取消操作' })
      else if (error.code !== 'conflict' || !draft) setFeedback(error)
    } finally {
      writing.current = false
      setSaving(false)
    }
  }

  const flags: Record<string, boolean> = {
    editing: !!draft,
    dirty,
    saving: saving || !!pending,
    exists: !!doc,
    conflict,
    running,
    valid,
  }
  const actions = page.actions.filter((a) => {
    if (!remote || readOnly || pending) return false
    if (
      draft
        ? a.intent !== 'save' && a.intent !== 'discard'
        : a.intent === 'save' || a.intent === 'discard' || (a.intent === 'delete' && !doc)
    )
      return false
    return a.when.every((c) => {
      if ('flag' in c) return Object.hasOwn(flags, c.flag) && flags[c.flag] === c.is
      if (c.path.startsWith('data.index.')) return c.op === 'empty' && marks?.length === 0
      return Object.hasOwn(remote.conditions, c.path) && remote.conditions[c.path] === true
    })
  })
  function enabled(a: PageAction) {
    if (saving || pending || readOnly || !remote) return false
    if (a.intent === 'discard') return true
    if (offline) return false
    if (loading || readError) return false
    if (a.intent === 'save') return valid && dirty && !conflict
    return a.intent !== 'generate' || !running
  }
  function act(a: PageAction, append = false) {
    if (!actions.includes(a) || !enabled(a) || writing.current || !live.current) return
    if (a.intent === 'edit') {
      const list = doc?.list ?? []
      if (append && (!page.operations.includes('add') || list.length >= 100)) return
      change({
        id: doc?.id ?? newId(),
        baseRevision: doc?.revision ?? null,
        list: append ? [...structuredClone(list), newRow(page)] : structuredClone(list),
        original: structuredClone(list),
      })
    } else if (a.intent === 'discard') void finishLocal(false)
    else void write(a.intent)
  }

  return {
    remote,
    marks,
    monthMarks,
    marksUnavailable,
    doc,
    draft,
    pending,
    running,
    dirty,
    conflict,
    readOnly,
    loading,
    saving,
    feedback,
    readError,
    canRequest: canRequest && !offline,
    requestPermission: () => {
      if (canRequest && !offline && page.readonly) void load(false, true)
    },
    local,
    actions,
    enabled,
    act,
    leave,
    paused: failures >= 5 && running,
    refresh: () => {
      setFeedback(null)
      void load(!remote)
    },
    acknowledge: () => void finishLocal(true),
    replace: (list: AppRow[]) => {
      if (draft) change({ ...draft, list })
    },
  }
}

export type DocumentModel = ReturnType<typeof useAppDocument>
