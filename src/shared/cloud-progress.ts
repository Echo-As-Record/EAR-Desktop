import type { Progress, Work } from './cloud.js'

export type StageTone = 'idle' | 'active' | 'success' | 'warning' | 'error'

export type StageView = {
  key: string
  label: string
  state: string
  stateLabel: string
  tone: StageTone
  weight: number
  pending: boolean
  attempts: number
  error: string | null
}

export type ProgressSummary = {
  visible: boolean
  percent: number
  completed: number
  total: number
  active: boolean
  shouldPoll: boolean
  tone: StageTone
  headline: string
  detail: string
  stages: StageView[]
}

type StateSpec = { label: string; tone: StageTone; weight: number; pending: boolean }

const STATE_SPECS: Record<string, StateSpec> = {
  queued: { label: '排队中', tone: 'idle', weight: 0.08, pending: true },
  processing: { label: '处理中', tone: 'active', weight: 0.5, pending: true },
  committing: { label: '正在保存', tone: 'active', weight: 0.85, pending: true },
  succeeded: { label: '已完成', tone: 'success', weight: 1, pending: false },
  failed: { label: '失败', tone: 'error', weight: 0, pending: false },
  blocked: { label: '待核验', tone: 'warning', weight: 0, pending: false },
}

const UNKNOWN_SPEC: StateSpec = { label: '未知状态', tone: 'idle', weight: 0, pending: false }

function specOf(state: string): StateSpec {
  return Object.hasOwn(STATE_SPECS, state) ? STATE_SPECS[state] : UNKNOWN_SPEC
}

export function workStateLabel(state: string): string {
  return specOf(state).label
}

export function isPendingWork(task: Pick<Work, 'state'>): boolean {
  return specOf(task.state).pending
}

export function formatElapsedSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0:00'
  const total = Math.floor(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const remain = String(total % 60).padStart(2, '0')
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${remain}`
    : `${minutes}:${remain}`
}

export function summarizeOriginalProgress(progress: Progress): ProgressSummary {
  const { state, job } = progress
  if (!job) {
    if (state === 'accepted') {
      return {
        visible: true,
        percent: 12,
        completed: 0,
        total: 1,
        active: true,
        shouldPoll: true,
        tone: 'active',
        headline: '等待交接至预处理队列',
        detail: '0 / 1 阶段 · 12%',
        stages: [],
      }
    }
    return {
      visible: false,
      percent: 0,
      completed: 0,
      total: 0,
      active: false,
      shouldPoll: false,
      tone: 'idle',
      headline: state === 'dispatched'
        ? '已分发 · 暂无关联任务（上传时未开启「录音预处理」，仅作为原件归档）'
        : '暂无关联任务',
      detail: '',
      stages: [],
    }
  }

  const anchorHalted = job.state === 'failed' || job.state === 'blocked'
  const raw: { key: string; label: string; task: Work; isChild: boolean }[] = [
    { key: 'anchor', label: '录音引用', task: job, isChild: false },
    ...job.processors.map((task, index) => ({
      key: `${task.phase}-${index}`,
      label: task.phase === 'speech' ? '语音转写' : '环境音',
      task,
      isChild: true,
    })),
  ]

  const hasRunning = raw.some(({ task }) => task.state === 'processing' || task.state === 'committing')
  let highlightedQueue = false
  const stages: StageView[] = raw.map(({ key, label, task, isChild }) => {
    const spec = specOf(task.state)
    const unreachableQueued = isChild && anchorHalted && task.state === 'queued'
    const pending = unreachableQueued ? false : spec.pending
    const weight = unreachableQueued ? 0 : spec.weight
    let tone = spec.tone
    if (!unreachableQueued && !hasRunning && !highlightedQueue && task.state === 'queued') {
      tone = 'active'
      highlightedQueue = true
    }
    return {
      key,
      label,
      state: task.state,
      stateLabel: spec.label,
      tone,
      weight,
      pending,
      attempts: task.attempts,
      error: task.error,
    }
  })

  const total = stages.length
  const completed = stages.filter(stage => stage.state === 'succeeded').length
  const active = stages.some(stage => stage.pending)
  const shouldPoll = state === 'accepted' || active
  const weighted = stages.reduce((sum, stage) => sum + stage.weight, 0) / total
  const rawPercent = Math.round(weighted * 100)
  const percent = completed === total
    ? 100
    : active
      ? Math.min(99, Math.max(8, rawPercent))
      : Math.min(99, Math.max(0, rawPercent))

  const hasFailed = stages.some(stage => stage.state === 'failed')
  const hasBlocked = stages.some(stage => stage.state === 'blocked')
  const tone: StageTone = hasFailed
    ? 'error'
    : hasBlocked
      ? 'warning'
      : completed === total
        ? 'success'
        : active
          ? 'active'
          : 'idle'

  const committingStage = stages.find(stage => stage.pending && stage.state === 'committing')
  const processingStage = stages.find(stage => stage.pending && stage.state === 'processing')
  const queuedStage = stages.find(stage => stage.pending && stage.state === 'queued')
  const partialSuffix = active && hasFailed ? '（部分阶段失败）' : active && hasBlocked ? '（部分阶段待核验）' : ''

  let headline = '处理状态已更新'
  if (committingStage) headline = `正在保存：${committingStage.label}${partialSuffix}`
  else if (processingStage) headline = `正在处理：${processingStage.label}${partialSuffix}`
  else if (queuedStage) headline = `排队等待：${queuedStage.label}${partialSuffix}`
  else if (hasFailed) headline = '处理未全部完成（存在失败阶段）'
  else if (hasBlocked) headline = '部分阶段待核验'
  else if (completed === total) headline = '全部处理已完成'

  return {
    visible: true,
    percent,
    completed,
    total,
    active,
    shouldPoll,
    tone,
    headline,
    detail: `已完成 ${completed} / ${total} 阶段 · ${percent}%`,
    stages,
  }
}
