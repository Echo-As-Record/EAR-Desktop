import { useId, useRef, useState } from 'react'
import type { DocumentModel } from './useAppDocument'
import { Icon } from '../Icon'

const min = '1000-01-01'
// The index request needs the first of the next month in four-digit ISO form.
const max = '9999-11-30'
const weekdays = ['一', '二', '三', '四', '五', '六', '日']

export function today() {
  const now = new Date()
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((n) => String(n).padStart(2, '0'))
    .join('-')
}

// Only “today” comes from the local clock. All other operations work on civil
// dates; using UTC getters here avoids DST and local-midnight discontinuities.
const civil = (date: string) => new Date(`${date}T00:00:00Z`)
const weekday = (date: string) => (civil(date).getUTCDay() + 6) % 7
function offset(date: string, days: number) {
  const d = civil(date)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

function heading(date: string, now: string) {
  const prefix =
    date === now
      ? '今天，'
      : date === offset(now, -1)
        ? '昨天，'
        : date === offset(now, 1)
          ? '明天，'
          : ''
  const year = date.slice(0, 4) === now.slice(0, 4) ? '' : `${date.slice(0, 4)}年`
  return `${prefix}${year}${Number(date.slice(5, 7))}月${Number(date.slice(8))}日`
}

type Props = {
  date: string
  label: string
  model: DocumentModel
  select: (date: string) => void
}

export function AppCalendar({ date, label, model, select }: Props) {
  const id = useId()
  const picker = useRef<HTMLDivElement>(null)
  const now = today()
  const month = date.slice(0, 7)
  const [browse, setBrowse] = useState(month)
  const [input, setInput] = useState(date)
  const [extra, setExtra] = useState<string[] | null | undefined>()
  const epoch = useRef(0)
  const { marks, saving, loading } = model
  const first = `${browse}-01`
  const monthStart = weekday(first)
  const days = new Date(
    Date.UTC(Number(browse.slice(0, 4)), Number(browse.slice(5)), 0),
  ).getUTCDate()
  const index = month === browse ? marks : model.remote && !model.readError ? extra : null

  async function turn(step: number) {
    const next = offset(first, step < 0 ? -1 : days).slice(0, 7)
    setBrowse(next)
    setExtra(undefined)
    const generation = ++epoch.current
    if (next === month) return
    const dates = await model.monthMarks(`${next}-01`)
    if (generation === epoch.current) setExtra(dates)
  }
  function choose(value: string) {
    if (saving || value < min || value > max) return
    picker.current?.hidePopover()
    select(value)
  }

  function cell(value: string, week: boolean) {
    const visibleIndex = week ? marks : index
    const inMonth = value.slice(0, 7) === (week ? month : browse)
    const marked = inMonth ? visibleIndex?.includes(value) : undefined
    const title = `${value}${marked ? ' 已有内容' : marked === undefined ? ' 标记未知' : ''}`
    return (
      <button
        key={value}
        type="button"
        aria-label={title}
        title={title}
        data-date={value}
        data-today={value === now || undefined}
        aria-current={date === value ? 'date' : undefined}
        disabled={saving || value < min || value > max}
        onClick={() => choose(value)}
      >
        {week && <span>{value === now ? '今天' : `周${weekdays[weekday(value)]}`}</span>}
        <b>
          {!inMonth && `${Number(value.slice(5, 7))}/`}
          {Number(value.slice(8))}
        </b>
        {marked && <i aria-hidden="true" />}
      </button>
    )
  }
  return (
    <div className="ae-calendar">
      <div className="ae-date-line">
        <button
          className="ae-date-title"
          popoverTarget={id}
          aria-label="打开月历"
          title={`${label} · ${date}`}
          disabled={saving}
        >
          {heading(date, now)}
          <Icon name="down" size={16} />
        </button>
        <span>星期{weekdays[weekday(date)]}</span>
        <div className="ae-date-nav">
          <button
            aria-label="前一天"
            title="前一天"
            disabled={saving || date === min}
            onClick={() => choose(offset(date, -1))}
          >
            <Icon name="left" size={16} />
          </button>
          <button disabled={saving || date === now} onClick={() => choose(now)}>
            今天
          </button>
          <button
            aria-label="后一天"
            title="后一天"
            disabled={saving || date === max}
            onClick={() => choose(offset(date, 1))}
          >
            <Icon name="right" size={16} />
          </button>
        </div>
      </div>
      <div className="ae-week" role="group" aria-label="本周日期">
        {weekdays.map((_, i) => cell(offset(date, i - weekday(date)), true))}
      </div>
      <div
        className="ae-month"
        id={id}
        ref={picker}
        popover="auto"
        role="dialog"
        aria-label="月历"
        onToggle={(e) => {
          if (e.newState === 'closed') {
            epoch.current++
            setInput(date)
            setBrowse(month)
            setExtra(undefined)
          }
        }}
      >
        <div className="ae-month-title">
          <strong aria-live="polite">
            {browse.slice(0, 4)}年{Number(browse.slice(5))}月
          </strong>
          <button
            type="button"
            aria-label="上个月"
            disabled={saving || browse === min.slice(0, 7)}
            onClick={() => void turn(-1)}
          >
            <Icon name="left" size={16} />
          </button>
          <button
            type="button"
            aria-label="下个月"
            disabled={saving || browse === max.slice(0, 7)}
            onClick={() => void turn(1)}
          >
            <Icon name="right" size={16} />
          </button>
        </div>
        <div className="ae-month-days">
          {weekdays.map((w) => (
            <span key={w}>{w}</span>
          ))}
          {Array.from({ length: monthStart }, (_, i) => (
            <span key={i} />
          ))}
          {Array.from({ length: days }, (_, i) => cell(offset(first, i), false))}
        </div>
        <small aria-live="polite">
          {index ? (
            <>
              <i />
              已有内容
            </>
          ) : (browse === month ? loading : index === undefined) ? (
            '正在读取日期标记…'
          ) : (
            '本月标记暂不可用'
          )}
        </small>
        <form
          onSubmit={(event) => {
            event.preventDefault()
            choose(input)
          }}
        >
          <label htmlFor={`${id}-jump`}>{label}</label>
          <input
            type="date"
            id={`${id}-jump`}
            aria-label={label}
            value={input}
            min={min}
            max={max}
            required
            disabled={saving}
            onChange={(event) => setInput(event.target.value)}
          />
          <button className="quiet" disabled={saving || !input}>
            前往
          </button>
        </form>
      </div>
    </div>
  )
}
