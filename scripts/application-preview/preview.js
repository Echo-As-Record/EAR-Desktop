'use strict'

const reader = document.getElementById('results-module-content')
const sidebar = document.getElementById('preview-sidebar')
const identifier = number => '01950000-0000-7000-8000-' + String(number).padStart(12, '0')
const personA = identifier(1)
const personB = identifier(2)

function stamp(daysAgo, hour, minute, second = 0) {
  const date = new Date()
  date.setDate(date.getDate() - daysAgo)
  date.setHours(hour, minute, second, 0)
  return date.toISOString()
}

function segment(number, person, date, minute, second, text) {
  return {
    id: identifier(number), person_id: person, start: stamp(date, 9, minute, second),
    end: stamp(date, 9, minute, second + 4), excerpt: text, text,
  }
}

const transcript = [
  segment(11, personA, 3, 0, 0, '我觉得可以先把访谈提纲整理出来。'),
  segment(12, personB, 3, 0, 9, '我来补充设备使用场景的几个问题。'),
  segment(13, personA, 1, 0, 0, '我觉得这次可以把记录和活动笔记放在同一页。'),
  segment(14, personB, 1, 0, 10, '好，我先确认桌面端有没有对应入口。'),
  segment(15, null, 1, 5, 0, '这段发言暂时还没有人物归属。'),
]
const activities = [
  { id: identifier(21), title: '访谈筹备讨论', version: 1, start: stamp(3, 9, 0), end: stamp(3, 9, 30) },
  { id: identifier(22), title: '桌面端设计评审', version: 1, start: stamp(1, 9, 0), end: stamp(1, 9, 30) },
]
const pairs = [[identifier(11), identifier(12)], [identifier(13), identifier(14)]]
const daysIntoWeek = (new Date().getDay() + 6) % 7
const reportActivities = [
  ...activities,
  { id: identifier(23), title: '桌面端联调', version: 1, start: stamp(0, 9, 0), end: stamp(0, 9, 30) },
  { id: identifier(24), title: '上一周的界面走查', version: 1,
    start: stamp(daysIntoWeek + 2, 9, 0), end: stamp(daysIntoWeek + 2, 9, 30) },
]
const noteTexts = new Map([
  [identifier(21), '### 访谈准备\n- 整理访谈提纲。\n- 确认设备使用场景。'],
  [identifier(22), '### 设计评审\n- 讨论活动与笔记的入口。\n- 约定检查桌面界面。'],
  [identifier(23), '### 本周进展\n- 验证周报和待办的界面。\n- 确认待办可以回查来源。'],
  [identifier(24), '### 上周进展\n- 记录了需要调整的导航。'],
])

function record(type, id, activity, payload) {
  return { id, data_type: type, version: 1, status: 'active',
    event_start: activity.start, event_end: activity.end, payload }
}

const notes = reportActivities.map((activity, index) => record('artifact', identifier(31 + index), activity,
  { activity_id: activity.id, body_md: noteTexts.get(activity.id) }))
const reminders = [
  [21, '发出访谈提纲', '给参与访谈的同事发送待确认的问题清单。', -1, 'pending'],
  [22, '确认下一次设计评审时间', '汇总参会人的可用时间。', -2, 'approved'],
  [23, '验证桌面待办的来源跳转', '从提醒建议打开活动和关联笔记。', 0, 'pending'],
].map(([event, title, notesText, daysAgo, state], index) => {
  const activity = reportActivities.find(item => item.id === identifier(event))
  return record('action_suggestion', identifier(41 + index), activity, {
    artifact_id: notes.find(note => note.payload.activity_id === activity.id).id,
    artifact_version: 1, state,
    action: { kind: 'reminder', title, notes: notesText, due_at: stamp(daysAgo, 17, 0) },
  })
})

function overview(range) {
  const bounds = { start: range.get('start'), end: range.get('end') }
  const rows = transcript.filter(row => row.start < bounds.end && row.end > bounds.start)
  const people = [[personA, '甲'], [personB, '乙']].flatMap(([id, name]) => {
    const spoken = rows.filter(row => row.person_id === id)
    if (!spoken.length) return []
    const days = new Set(spoken.map(row => row.start.slice(0, 10))).size
    const evidence = spoken.filter(row => row.text.includes('我觉得')).map(row => ({ id: row.id, count: 1 }))
    return [{
      id, name, segments: spoken.length, days,
      expressions: evidence.length >= 2 ? [{ text: '我觉得', evidence }] : [],
    }]
  })
  const events = activities.filter(event => event.start < bounds.end && event.end > bounds.start)
    .map(event => {
      const within = rows.filter(row => row.start < event.end && row.end > event.start)
      return { ...event, person_ids: [...new Set(within.map(row => row.person_id).filter(Boolean))],
        segment_ids: within.map(row => row.id) }
    }).filter(event => event.segment_ids.length > 0).reverse()
  return {
    people, activities: events, segments: rows,
    adjacent_turns: pairs.filter(pair => pair.every(id => rows.some(row => row.id === id))),
    unknown_segments: rows.filter(row => !row.person_id).length, truncated: false,
  }
}

function el(tag, className, text) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (typeof text === 'string') element.textContent = text
  return element
}

function button(label, action, className) {
  const element = el('button', className, label)
  element.type = 'button'
  element.addEventListener('click', action)
  return element
}

let controller, render

function activityLink(label, href) {
  const link = el('a', null, label)
  link.href = '#activity'
  link.addEventListener('click', event => {
    event.preventDefault()
    const params = new URL(href, 'https://ear-preview.invalid').searchParams
    const activity = reportActivities.find(item => item.id === params.get('activity'))
    if (!activity) return
    controller.abort()
    const panel = el('div', 'web-reader-feed work-items')
    panel.append(button('返回应用', render), el('h2', null, activity.title), el('h3', null, '关联笔记'),
      window.EarWorkspace.md.renderMarkdown(document, noteTexts.get(activity.id)).node)
    const evidence = transcript.filter(item => item.start < activity.end && item.end > activity.start)
    if (evidence.length) {
      panel.append(el('h3', null, '发言证据'))
      for (const row of evidence) panel.append(el('p', 'work-items-text', row.text))
    }
    reader.replaceChildren(panel)
  })
  return link
}

function requestedData(url) {
  const { pathname, searchParams } = url
  if (pathname === '/v1/apps/person-memory') return overview(searchParams)
  if (pathname === '/v1/me') return { subject: 'offline-preview' }
  const lists = {
    '/v1/timeline': reportActivities.map(item => record('activity', item.id, item, { title_md: item.title })),
    '/v1/records/artifact': notes,
    '/v1/records/action_suggestion': reminders,
  }
  if (Object.hasOwn(lists, pathname)) {
    const start = searchParams.get('start'), end = searchParams.get('end')
    return { items: lists[pathname].filter(row => row.event_start < end && row.event_end > start), next_cursor: null }
  }
  const note = notes.find(item => pathname === '/v1/records/artifact/' + item.id)
  if (note) return note
  const row = transcript.find(item => pathname === '/v1/records/transcript_segment/' + item.id)
  if (row) return { id: row.id, payload: { text: row.text } }
  throw { status: 404 }
}

window.EarWebModules = {
  register(id, adapter) {
    if (!['person-memory', 'weekly-report', 'todo'].includes(id)) return
    render = () => {
      controller?.abort()
      controller = new AbortController()
      adapter.mount({
        win: window, reader, sidebar, viewport: reader, el, button, link: activityLink, signal: controller.signal,
        request: async path => {
          if (!adapter.allows('GET', path)) throw { status: 404 }
          return requestedData(new URL(path, 'https://ear-preview.invalid'))
        },
      })
    }
    render()
  },
}
