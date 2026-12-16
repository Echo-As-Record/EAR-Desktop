export const builtInApps = [
  { id: 'todo', view: 'todo', name: '待办', icon: 'checklist', color: 'blue',
    source: '动作建议', description: '查看待处理的动作建议和截止时间。' },
  { id: 'weekly_report', view: 'weekly-report', name: '周报', icon: 'notebook', color: 'violet',
    source: '笔记', description: '按周回顾笔记和来源证据数量。' },
  { id: 'person_memory', view: 'person-memory', name: '人物记忆', icon: 'organization', color: 'teal',
    source: '人物', description: '查看已记录的人物和关联参考数量。' },
] as const

export type BuiltInApp = typeof builtInApps[number]
