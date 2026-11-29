import { useRef, useState, type KeyboardEvent } from 'react'
import { localDay, monday } from './calendar.js'
import { Icon } from './icon.js'

const daysOfWeek = ['一', '二', '三', '四', '五', '六', '日']
const monthNames = Array.from({ length: 12 }, (_, index) => index + 1 + ' 月')
const dateLabel = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full' })
const dayMoves: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }

function startOfMonth(day: Date) {
  return new Date(day.getFullYear(), day.getMonth(), 1)
}

export function DateJump({ selected, onSelect }: { selected: Date; onSelect: (date: Date) => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [focusDate, setFocusDate] = useState(selected)
  const month = startOfMonth(focusDate)
  const first = monday(month)
  const today = localDay(new Date())
  const earliest = Math.min(1900, month.getFullYear())
  const latest = Math.max(today.getFullYear() + 1, month.getFullYear())
  const years = Array.from({ length: latest - earliest + 1 }, (_, index) => latest - index)

  function focusDay(day: Date) {
    setFocusDate(day)
    requestAnimationFrame(() => dialog.current?.querySelector<HTMLButtonElement>('.calendar-day[tabindex="0"]')?.focus())
  }

  function open() {
    dialog.current?.showModal()
    focusDay(selected)
  }

  function choose(day: Date) {
    onSelect(day)
    dialog.current?.close()
  }

  function moveMonth(year: number, monthIndex: number) {
    setFocusDate(new Date(year, monthIndex, 1))
  }

  function onDayKey(event: KeyboardEvent<HTMLButtonElement>, day: Date) {
    const offset = dayMoves[event.key]
    if (offset === undefined) return
    event.preventDefault()
    focusDay(localDay(day, offset))
  }

  return <>
    <h2>
      <button className="date-jump-trigger" type="button" aria-label="日期，跳转日期"
        aria-haspopup="dialog" onClick={open}>日期 <Icon name="chevron-down" /></button>
    </h2>
    <dialog ref={dialog} className="date-dialog" aria-labelledby="calendar-title">
      <header className="calendar-heading">
        <h2 id="calendar-title">跳转日期</h2>
        <button className="icon-button" type="button" aria-label="关闭日历" onClick={() => dialog.current?.close()}><Icon name="close" /></button>
      </header>
      <div className="calendar-month">
        <button className="icon-button" type="button" aria-label="上一个月"
          onClick={() => moveMonth(month.getFullYear(), month.getMonth() - 1)}><Icon name="chevron-left" /></button>
        <select aria-label="年份" value={month.getFullYear()} onChange={event => moveMonth(Number(event.target.value), month.getMonth())}>
          {years.map(year => <option key={year} value={year}>{year} 年</option>)}
        </select>
        <select aria-label="月份" value={month.getMonth()} onChange={event => moveMonth(month.getFullYear(), Number(event.target.value))}>
          {monthNames.map((name, index) => <option key={name} value={index}>{name}</option>)}
        </select>
        <button className="icon-button" type="button" aria-label="下一个月"
          onClick={() => moveMonth(month.getFullYear(), month.getMonth() + 1)}><Icon name="chevron-right" /></button>
      </div>
      <table className="calendar-grid" aria-label={month.getFullYear() + ' 年 ' + monthNames[month.getMonth()]}>
        <thead><tr>{daysOfWeek.map(day => <th scope="col" key={day}>{day}</th>)}</tr></thead>
        <tbody>{Array.from({ length: 6 }, (_, week) => <tr key={week}>
          {Array.from({ length: 7 }, (_, weekday) => {
            const day = localDay(first, week * 7 + weekday)
            return <td key={day.getTime()}><button type="button" className="calendar-day"
              aria-label={dateLabel.format(day)} aria-current={day.getTime() === today.getTime() ? 'date' : undefined}
              aria-pressed={day.getTime() === selected.getTime()} data-adjacent={day.getMonth() !== month.getMonth()}
              tabIndex={day.getTime() === focusDate.getTime() ? 0 : -1}
              onKeyDown={event => onDayKey(event, day)} onClick={() => choose(day)}>{day.getDate()}</button></td>
          })}
        </tr>)}</tbody>
      </table>
      <footer className="calendar-footer"><button type="button" onClick={() => choose(today)}>回到今天</button></footer>
    </dialog>
  </>
}
