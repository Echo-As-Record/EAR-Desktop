export const previewApps = [
  { id: 'todo', view: 'todo', name: '待办', icon: 'checklist', color: 'blue',
    source: '动作建议', description: '查看有截止时间和来源笔记的提醒待办。', assets: ['todo.js'] },
  { id: 'weekly_report', view: 'weekly-report', name: '周报', icon: 'notebook', color: 'violet',
    source: '活动 · 产物', description: '按周回看活动和关联笔记。', assets: ['weekly-report.js'] },
  { id: 'person_memory', view: 'person-memory', name: '人物记忆', icon: 'organization', color: 'teal',
    source: '时序记录 · 活动', description: '回顾人物的活动、表达和发言证据。',
    assets: ['person-memory.js', 'person-memory.css'] },
] as const

export type PreviewApp = typeof previewApps[number]
