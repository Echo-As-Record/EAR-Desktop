import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  checkDoc,
  checkReply,
  condition,
  describe,
  invariant,
  newId,
  read,
} from '../shared/binding.mjs'
import { errorText, locked, request } from './bridge.mjs'

const retryWindow = 24 * 60 * 60 * 1000
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

export function validText(field, text) {
  return (
    typeof text === 'string' &&
    text.isWellFormed() &&
    (!field.required || !!text.trim()) &&
    [...text].length <= field.max_chars &&
    (field.multiline || !/[\r\n\v\f\u0085\u2028\u2029]/u.test(text))
  )
}

function sameRows(a, b, { key, names }) {
  // Item order is significant, JSON object property order is not.
  return (
    a.length === b.length && a.every((row, i) => [key, ...names].every((k) => row[k] === b[i][k]))
  )
}

function checkLocal(cached, date, layout) {
  const { pending } = cached
  if (pending) {
    invariant(pending.params.date === date && ['save', 'delete', 'generate'].includes(pending.slot))
    if (pending.slot !== 'save') {
      invariant(!cached.list)
      return
    }
    const submitted = pending.params.draft
    invariant(
      cached.id === submitted.id &&
        cached.base_revision === submitted.base_revision &&
        sameRows(cached.list, submitted.list, layout),
    )
  }
  // Incomplete fields are legal in a draft; invalid shapes are not.
  for (const list of [cached.list, cached.original]) {
    invariant(
      Array.isArray(list) &&
        list.every((row) => [layout.key, ...layout.names].every((k) => typeof row[k] === 'string')),
    )
  }
}

function confirmation(action, date, mod) {
  const scopes = mod.egress_scopes?.filter((s) => mod.granted_scope_ids?.includes(s.id)) ?? []
  const messages = {
    delete: '将删除整份文档，无法撤销。',
    discard: '将放弃尚未保存的更改。',
    generate: [
      '模拟使用全部记录和模型，成功后替换已有内容。',
      ...scopes.map((s) => `${s.target} · ${s.purpose} · ${s.categories.join(' / ')}`),
    ].join('\n'),
  }
  return window.confirm(
    `${mod.name} · ${action.label} · ${date}\n${messages[action.intent] ?? '确定执行此操作？'}`,
  )
}

// Editor is keyed by ticket + date. The host scopes local state by account,
// instance, installation, delivery, page and date; neither scope is a display name.
export function useDocument({ selection, date, canLeave, access, refreshCatalog }) {
  const { ticket, mod, page } = selection
  const layout = useMemo(() => describe(mod, page), [mod, page])
  const view = { date, timezone }
  const [server, setServer] = useState(null)
  const [index, setIndex] = useState(null)
  const [local, setLocal] = useState(null)
  const [localStatus, setLocalStatus] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const [failures, setFailures] = useState(0)
  const alive = useRef(false)
  const writeLock = useRef(false)
  const localVersion = useRef(0)
  const readVersion = useRef(0)
  const reading = useRef(false)
  const unsaved = useRef(false)
  const { doc = null, generation = null, readOnly = false } = server ?? {}
  const draft = local?.list ? local : null
  const pending = local?.pending
  const running = generation?.status === 'running'
  const conflict =
    !!draft &&
    (draft.base_revision === null
      ? doc !== null
      : doc?.id !== draft.id || doc?.revision !== draft.base_revision)
  const dirty =
    !!draft && (draft.base_revision === null || !sameRows(draft.list, draft.original, layout))
  const valid =
    !!draft &&
    draft.list.every((row) =>
      layout.layout.edit.every((f) => validText(f, read({ item: row }, f.bind))),
    )

  function invalidate() {
    alive.current = false
    readVersion.current++
    localVersion.current++
  }
  function invalidateAccess(e) {
    invalidate()
    refreshCatalog(errorText(e))
  }

  // Index failures affect date marks only. Each response is gated by the same
  // epoch as its corresponding body read; a later save invalidates both.
  async function load(restore = false) {
    if (!alive.current || reading.current) return false
    reading.current = true
    const seq = ++readVersion.current
    request('call', ticket, 'index', view)
      .then((result) => {
        if (seq !== readVersion.current) return
        const marks = read({ data: { index: result } }, page.filters[0].marks)
        invariant(
          Array.isArray(marks) &&
            marks.every((d) => typeof d === 'string' && d.startsWith(date.slice(0, 7) + '-')),
        )
        setIndex(result)
      })
      .catch((e) => {
        if (seq !== readVersion.current) return
        if (locked(e)) invalidateAccess(e)
        else setIndex(null)
      })
    try {
      const result = await request('call', ticket, 'load', view)
      if (seq !== readVersion.current) return false
      const data = { data: { load: result } }
      const current = read(data, page.document.source)
      const editable = checkDoc(page, layout, current, date, true)
      const status = page.document.generation ? read(data, page.document.generation) : null
      if (page.document.generation)
        invariant(['idle', 'running', 'failed'].includes(status?.status))
      if (restore) {
        const cached = await request('draft', ticket, date, 'get')
        if (seq !== readVersion.current) return false
        if (cached) {
          checkLocal(cached, date, layout)
          setLocal(cached)
          setLocalStatus(cached.list ? '已恢复本机草稿' : '')
        }
      }
      setServer({ doc: current, raw: result, generation: status, readOnly: !editable })
      setFailures(0)
      setNotice('')
      setError('')
      return true
    } catch (e) {
      if (seq !== readVersion.current) return false
      if (locked(e)) invalidateAccess(e)
      else {
        setFailures((n) => n + 1)
        setError(errorText(e))
      }
      return false
    } finally {
      if (seq === readVersion.current) reading.current = false
    }
  }

  useLayoutEffect(() => {
    alive.current = true
    canLeave.current = () =>
      !unsaved.current || window.confirm('尚未确认本机草稿已保存。仍要离开？')
    void load(true)
    return () => {
      invalidate()
      reading.current = false
      canLeave.current = () => true
    }
  }, [])
  useEffect(() => {
    if (!running || saving || failures >= 5) return
    function refresh() {
      if (!document.hidden && !writeLock.current) void load()
    }
    const timer = setInterval(refresh, 3000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [running, saving, server, failures])

  async function persist(snapshot) {
    const n = ++localVersion.current
    unsaved.current = true
    setLocalStatus('正在保存本机草稿…')
    try {
      await request('draft', ticket, date, snapshot ? 'store' : 'discard', snapshot)
      if (n !== localVersion.current) return false
      unsaved.current = false
      setLocalStatus(snapshot?.list ? '本机草稿已保存' : '')
      return true
    } catch {
      if (n === localVersion.current) setLocalStatus('本机保存失败，请勿离开')
      return false
    }
  }
  function change(snapshot) {
    if (writeLock.current || pending || readOnly) return
    setLocal(snapshot)
    setNotice('')
    void persist(snapshot)
  }

  async function write(slot, previous) {
    if (writeLock.current || !server || readOnly || !alive.current) return
    const intent = previous ?? {
      slot,
      requestId: newId(),
      time: Date.now(),
      params: {
        ...view,
        doc: slot === 'save' ? null : doc,
        draft: draft && { id: draft.id, list: draft.list, base_revision: draft.base_revision },
      },
    }
    if (
      !Number.isFinite(intent.time) ||
      Date.now() < intent.time ||
      Date.now() - intent.time >= retryWindow
    ) {
      await load()
      setError('重试窗口已过，已保留原请求，请人工核实。')
      return
    }
    writeLock.current = true
    setSaving(true)
    setError('')
    setNotice('')
    readVersion.current++
    reading.current = false
    const saved = { ...draft, pending: intent }
    try {
      // Keep exactly the submitted snapshot on disk before issuing any write.
      if (!(await persist(saved))) {
        setError('无法保存本机请求，未发送。')
        return
      }
      setLocal(saved)
      const result = await request('call', ticket, slot, intent.params, intent.requestId)
      if (!alive.current) return
      checkReply(mod, page, slot, intent.params, result)
      if (!(await persist(null))) {
        setError('服务已确认，但本机草稿未清除。请重新核对。')
        return
      }
      setLocal(null)
      setServer(null)
      if (await load())
        setNotice(slot === 'save' ? '已保存' : slot === 'delete' ? '已删除' : '已受理生成任务')
    } catch (e) {
      if (!alive.current) return
      if (locked(e)) {
        invalidateAccess(e)
        return
      }
      const rejected = ['revision-conflict', 'validation-error', 'generation-running'].includes(
        e.code,
      )
      if (rejected) {
        const retained = draft ? { ...draft, pending: null } : null
        if (await persist(retained)) setLocal(retained)
      }
      if (!alive.current) return
      if (rejected) {
        const loaded = await load()
        if (loaded && draft && e.code === 'revision-conflict') return
      }
      setError(rejected ? errorText(e) : '写入结果未确认，保留原请求。')
    } finally {
      writeLock.current = false
      setSaving(false)
    }
  }

  function enabled(action) {
    if (saving || pending) return false
    if (action.intent === 'save') return valid && dirty && !conflict && !readOnly
    if (action.intent === 'generate') return !running && !readOnly
    return !readOnly || action.intent === 'discard'
  }
  async function act(action) {
    if (!enabled(action) || writeLock.current) return
    const op = action.intent
    if (
      op === 'generate' &&
      (!['records.read', 'model.invoke', 'data.egress'].every((k) =>
        mod.granted_permissions.includes(k),
      ) ||
        !mod.granted_scope_ids?.length)
    ) {
      access()
      return
    }
    if (
      (action.destructive || ['delete', 'generate'].includes(op) || (op === 'discard' && dirty)) &&
      !confirmation(action, date, mod)
    )
      return
    if (op === 'edit') {
      const list = structuredClone(doc?.[layout.field] ?? [])
      change({
        id: doc?.id ?? newId(),
        base_revision: doc?.revision ?? null,
        list,
        original: structuredClone(list),
      })
    } else if (op === 'discard') {
      writeLock.current = true
      setSaving(true)
      try {
        if (await persist(null)) {
          setLocal(null)
          setError('')
        }
      } finally {
        writeLock.current = false
        setSaving(false)
      }
    } else await write(op)
  }
  const flags = {
    exists: !!doc,
    editing: !!draft,
    dirty,
    valid,
    running,
    saving: saving || !!pending,
    conflict,
  }
  const actions = page.actions.filter((a) => {
    if (!server || (readOnly && a.intent !== 'discard')) return false
    const visible = draft
      ? ['save', 'discard']
      : doc
        ? ['edit', 'delete', 'generate']
        : ['edit', 'generate']
    return (
      visible.includes(a.intent) && condition(a, flags, { view, data: { load: server.raw, index } })
    )
  })
  return {
    layout,
    server,
    doc,
    draft,
    pending,
    dirty,
    conflict,
    running,
    generation,
    saving,
    readOnly,
    localStatus,
    error,
    notice,
    paused: failures >= 5 && running,
    marks: index ? read({ data: { index } }, page.filters[0].marks) : [],
    actions,
    enabled,
    act,
    refresh: () => load(!server),
    retry: () => write(pending.slot, pending),
    replace: (list) => change({ ...draft, list }),
  }
}
