import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import type { CaptureFields, Item, Library, RemoteItem } from '../contracts/desktop'
import { Icon } from './Icon'
import { bytes } from './TransferCenter'
import './library.css'

type Scope = Library | 'remote'
type Entry = Item | RemoteItem
type Selection = { id: string }
const headings = { account: '本机保存', local: '本机文件', remote: '已上传的文件' }
const clock = new Intl.DateTimeFormat('zh-CN', {
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})
const date = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long' })
const size = new Intl.NumberFormat('zh-CN', { minimumIntegerDigits: 2, useGrouping: false })

function duration(m: CaptureFields) {
  if (!m.ended_at) return null
  const ms = Date.parse(m.ended_at) - Date.parse(m.started_at)
  if (ms < 1000) return '不足 1 秒'
  const seconds = Math.floor(ms / 1000)
  const hours = Math.floor(seconds / 3600)
  return `${hours ? hours + ':' : ''}${size.format(Math.floor(seconds / 60) % 60)}:${size.format(seconds % 60)}`
}

function source(m: CaptureFields) {
  if (m.source_type === 'microphone') return '麦克风'
  if (m.source_type === 'voice_recorder') return '录音笔'
  return m.source_type ?? '未知来源'
}

function symbol(m: CaptureFields) {
  if (m.source_type === 'microphone') return 'mic'
  return m.type === 'audio' ? 'audio' : 'remote'
}

const metadata = (item: Entry) => ('metadata' in item ? item.metadata : item)
const title = (item: Entry) =>
  ('metadata' in item && item.displayName) || metadata(item).file_name || metadata(item).id

export function FileSummary({ item, status }: { item: Entry; status: string }) {
  const m = metadata(item)
  const start = new Date(m.started_at)
  const format =
    m.media_type === 'audio/wav'
      ? 'WAV'
      : m.media_type === 'audio/mp4'
        ? 'M4A'
        : (m.media_type ?? m.type)
  return (
    <>
      <div className="lb-hero">
        <span className="lb-emblem">
          <Icon name={symbol(m)} size={25} />
        </span>
        <div>
          <h2 dir="auto">{title(item)}</h2>
          <small>
            {[format, duration(m), bytes(m.file_size_bytes)].filter(Boolean).join('　·　')}
          </small>
        </div>
      </div>
      <div className="lb-facts">
        <span>开始时间</span>
        <time dateTime={m.started_at}>
          {date.format(start)} {clock.format(start)}
        </time>
        <span>来源</span>
        <div>{source(m)}</div>
        <span>状态</span>
        <div>{status}</div>
      </div>
      {'metadata' in item && m.capture_note && (
        <p className="lb-note" dir="auto">
          {m.capture_note}
        </p>
      )}
    </>
  )
}

function Blank({
  remote,
  action,
  unavailable,
}: {
  remote: boolean
  action: ReactNode
  unavailable?: string | undefined
}) {
  return (
    <div className="lb-blank">
      <svg
        width="106"
        height="90"
        viewBox="0 0 106 90"
        fill="none"
        aria-hidden="true"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <rect
          x="17"
          y="20"
          width="50"
          height="60"
          rx="8"
          transform="rotate(-14 17 20)"
          fill="var(--rail)"
          stroke="var(--line)"
        />
        <rect
          x="35"
          y="13"
          width="50"
          height="62"
          rx="8"
          transform="rotate(8 35 13)"
          fill="var(--tint)"
          stroke="currentColor"
          strokeOpacity=".36"
        />
        <path
          d="M39 16h21l13 13v41a7 7 0 0 1-7 7H39a7 7 0 0 1-7-7V23a7 7 0 0 1 7-7z"
          fill="var(--surface)"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path d="M60 16v9a4 4 0 0 0 4 4h9M44 65h17" stroke="currentColor" strokeWidth="1.5" />
        <g transform="translate(40 33)">
          <Icon name={remote ? 'remote' : 'mic'} size={25} />
        </g>
      </svg>
      <h2>{unavailable ?? (remote ? '服务器上还没有文件' : '还没有录音')}</h2>
      {action}
    </div>
  )
}

const initialFilters = { query: '', source: 'all', state: 'all' }
type BrowserProps<T extends Entry> = {
  scope: Scope
  items: T[]
  focusItem?: Selection | null | undefined
  tools: ReactNode
  emptyActions?: ReactNode
  uploadStatus?: ReadonlyMap<string, string>
  unavailable?: string | undefined
  more?: ReactNode
  children: (selected: T) => ReactNode
}

export function LibraryBrowser<T extends Entry>({
  scope,
  items,
  focusItem,
  tools,
  emptyActions,
  uploadStatus,
  unavailable,
  more,
  children,
}: BrowserProps<T>) {
  const remote = scope === 'remote'
  const [filters, setFilters] = useState(initialFilters)
  const [selected, setSelected] = useState<string | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const opening = useRef(false)
  const { query, source: origin, state } = filters
  // Local snapshots put the newest import first; keep it selected even when
  // its capture date is historical. Server cursors are ordered by upload time.
  const visible = useMemo(() => {
    const search = query.trim().toLocaleLowerCase()
    const rows = []
    for (const item of items) {
      const m = metadata(item)
      const name = title(item)
      if (origin !== 'all' && origin !== (m.source_type ?? 'unknown')) continue
      if (
        state !== 'all' &&
        'metadata' in item &&
        state !== (item.receipt ? 'uploaded' : 'pending')
      )
        continue
      if (
        search &&
        ![name, m.file_name, m.capture_note, m.id].some((v) =>
          v?.toLocaleLowerCase().includes(search),
        )
      )
        continue
      const stamp = 'uploaded_at' in item ? item.uploaded_at : m.started_at
      const time = Date.parse(stamp)
      rows.push({ item, m, name, stamp, time, day: date.format(time) })
    }
    return remote ? rows : rows.sort((a, b) => b.time - a.time)
  }, [items, query, origin, state, remote])
  const preferred = selected ?? (items[0] && metadata(items[0]).id)
  const current = visible.find((row) => row.m.id === preferred) ?? visible[0]
  const currentId = current?.m.id
  useLayoutEffect(() => {
    if (!focusItem) return
    setSelected(focusItem.id)
    setFilters({ ...initialFilters })
    opening.current = true
  }, [focusItem])
  useLayoutEffect(() => {
    if (
      opening.current &&
      (currentId !== focusItem?.id || query || origin !== 'all' || state !== 'all')
    )
      return
    const row = list.current?.querySelector<HTMLButtonElement>('[aria-selected="true"]')
    row?.scrollIntoView({ block: 'nearest' })
    if (opening.current) row?.focus({ preventScroll: true })
    opening.current = false
  }, [currentId, focusItem, filters, query, origin, state])
  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const options = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="option"]')
    const i = Array.from(options).indexOf(event.target as HTMLButtonElement)
    if (i < 0) return
    let index: number
    switch (event.key) {
      case 'ArrowUp':
        index = i - 1
        break
      case 'ArrowDown':
        index = i + 1
        break
      case 'Home':
        index = 0
        break
      case 'End':
        index = options.length - 1
        break
      default:
        return
    }
    event.preventDefault()
    options[index]?.focus({ preventScroll: true })
    options[index]?.click()
  }
  if (!items.length && !more)
    return <Blank action={emptyActions ?? tools} remote={remote} unavailable={unavailable} />
  const today = new Date()
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  const recent = new Map([
    [date.format(today), '今天'],
    [date.format(yesterday), '昨天'],
  ])
  return (
    <div className="lb-browser">
      <div className="lb-collection">
        <div className="lb-heading">
          <h2>
            {headings[scope]}{' '}
            <span>
              {remote && more ? '已加载 ' : ''}
              {visible.length === items.length ? items.length : `${visible.length}/${items.length}`}
            </span>
          </h2>
          {tools}
        </div>
        <div className="lb-filters">
          <div className="lb-search">
            <Icon name="search" size={16} />
            <input
              type="search"
              aria-label="搜索资料"
              placeholder={remote ? '搜索已加载的文件' : '搜索文件名或备注'}
              value={query}
              onChange={(e) => setFilters({ ...filters, query: e.target.value })}
            />
          </div>
          {!remote && (
            <select
              aria-label="筛选来源"
              value={origin}
              onChange={(e) => setFilters({ ...filters, source: e.target.value })}
            >
              <option value="all">全部来源</option>
              <option value="voice_recorder">录音笔</option>
              <option value="microphone">麦克风</option>
              <option value="unknown">未知来源</option>
            </select>
          )}
          {scope === 'account' && (
            <select
              aria-label="筛选状态"
              value={state}
              onChange={(e) => setFilters({ ...filters, state: e.target.value })}
            >
              <option value="all">全部状态</option>
              <option value="pending">未上传</option>
              <option value="uploaded">已上传</option>
            </select>
          )}
        </div>
        <div className="lb-scroll">
          <div
            ref={list}
            role="listbox"
            aria-label={remote ? '已加载的资料，按上传时间排列' : '资料列表，按采集时间排列'}
            onKeyDown={navigate}
          >
            {visible.map(({ item, m, name, stamp, time, day }, index) => {
              const active = m.id === currentId
              return (
                <div role="presentation" key={m.id}>
                  {visible[index - 1]?.day !== day && (
                    <div className="lb-day" aria-hidden="true">
                      {recent.get(day) ?? day}
                      {remote ? '上传' : ''}
                    </div>
                  )}
                  <button
                    type="button"
                    role="option"
                    className="lb-entry"
                    aria-selected={active}
                    tabIndex={active ? 0 : -1}
                    onClick={() => setSelected(m.id)}
                  >
                    <Icon name={symbol(m)} size={18} />
                    <b title={name} dir="auto">
                      {name}
                    </b>
                    <span>{duration(m)}</span>
                    <time dateTime={stamp} title={day}>
                      {clock.format(time)} · {source(m)}
                    </time>
                    {scope === 'account' && 'metadata' in item && (
                      <span className={item.pendingUpload ? 'lb-waiting' : ''}>
                        {uploadStatus?.get(m.id) ??
                          (item.receipt ? '已上传' : item.pendingUpload ? '待确认' : '未上传')}
                      </span>
                    )}
                  </button>
                </div>
              )
            })}
          </div>
          {more}
        </div>
      </div>
      {current ? (
        <article className="lb-summary" aria-label="选中资料" key={currentId}>
          {children(current.item)}
        </article>
      ) : (
        <div className="lb-no-match">
          <Icon name="search" size={25} />
          <h2>没有匹配的资料</h2>
          <button className="link" onClick={() => setFilters(initialFilters)}>
            清除筛选
          </button>
        </div>
      )}
    </div>
  )
}
