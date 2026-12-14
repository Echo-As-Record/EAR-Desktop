'use strict'

// Use the same in-memory fixtures as the upstream web adapters.
const view = location.pathname.split('/').pop()
const date = value => new Date(value).toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const list = el('section')
const selector = el('nav')
reader.append(el('small', '', '桌面离线示例 · 合成数据'), selector, list)

function choose(options, show) {
  for (const [key, label] of options) {
    const control = button(label, () => {
      for (const item of selector.children) item.setAttribute('aria-pressed', String(control === item))
      list.replaceChildren()
      show(key)
    })
    selector.append(control)
  }
  selector.firstElementChild.click()
}

function note(activity) {
  const details = el('details')
  details.append(el('summary', '', activity.title),
    el('p', '', noteTexts.get(activity.id).replace(/^### .*\n/, '').replace(/^- /gm, '• ')))
  return details
}

if (view === 'todo.html') {
  const filter = el('select')
  filter.setAttribute('aria-label', '待办状态')
  for (const name of ['全部', '未完成', '已完成']) filter.append(new Option(name))
  selector.append(filter)
  function applyFilter() {
    for (const card of list.children) {
      card.hidden = filter.selectedIndex !== 0 && card.querySelector('input').checked !== (filter.selectedIndex === 2)
    }
  }
  filter.addEventListener('change', applyFilter)
  for (const { id, payload } of reminders) {
    const task = el('article')
    const label = el('label')
    const check = el('input')
    check.type = 'checkbox'
    const storageKey = 'offline-todo-' + id
    check.checked = localStorage.getItem(storageKey) === 'done'
    check.addEventListener('change', () => {
      if (check.checked) localStorage.setItem(storageKey, 'done')
      else localStorage.removeItem(storageKey)
      applyFilter()
    })
    label.append(check, el('strong', '', payload.action.title))
    const source = notes.find(row => row.id === payload.artifact_id)
    task.append(label, el('small', '', '截止 ' + date(payload.action.due_at)), el('p', '', payload.action.notes),
      note(reportActivities.find(row => row.id === source.payload.activity_id)))
    list.append(task)
  }
} else if (view === 'weekly-report.html') {
  choose([[0, '本周'], [1, '上周']], week => {
    const start = new Date()
    start.setHours(0, 0, 0, 0)
    start.setDate(start.getDate() - daysIntoWeek - week * 7)
    const end = new Date(start)
    end.setDate(end.getDate() + 7)
    for (const activity of reportActivities.filter(item => new Date(item.start) >= start && new Date(item.start) < end)
      .sort((a, b) => a.start.localeCompare(b.start))) {
      const card = el('article')
      const summary = note(activity)
      summary.open = true
      card.append(el('small', '', date(activity.start)), summary)
      list.append(card)
    }
  })
} else if (view === 'person-memory.html') {
  choose([[personA, '人物甲'], [personB, '人物乙']], person => {
    for (const row of transcript.filter(item => item.person_id === person)) {
      const card = el('article')
      const activity = activities.find(item => item.start <= row.start && item.end >= row.end)
      card.append(el('small', '', date(row.start)), el('p', '', row.text))
      if (activity) card.append(note(activity))
      list.append(card)
    }
  })
}
