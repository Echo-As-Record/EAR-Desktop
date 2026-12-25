// The date controls are inclusive local calendar dates. Advance the end by a
// calendar day (not 86,400,000 ms) to cover both short and long DST days.
export function calendarDate(day: Date) {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`
}

export function recentDates(today = new Date()) {
  const first = new Date(today)
  first.setDate(first.getDate() - 6)
  return { from: calendarDate(first), to: calendarDate(today) }
}

export function dateRange({ from, to }: { from: string; to: string }) {
  if (!/^\d{4}-\d\d-\d\d$/.test(from) || !/^\d{4}-\d\d-\d\d$/.test(to) || from > to) return null
  const start = new Date(`${from}T00:00:00`),
    end = new Date(`${to}T00:00:00`)
  if (calendarDate(start) !== from || calendarDate(end) !== to) return null
  end.setDate(end.getDate() + 1)
  end.setHours(0, 0, 0, 0)
  if (end.getFullYear() > 9999) return null
  return { start: start.toISOString(), end: end.toISOString() }
}
