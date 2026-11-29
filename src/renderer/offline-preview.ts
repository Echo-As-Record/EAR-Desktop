import type { CoverageTrack, DayRange, EarBridge, EarRecord } from '../shared/ear.js'
import type { LocalRecording } from '../shared/recording.js'
import { localDay, monday } from './calendar.js'

export const offlinePreview = new URLSearchParams(window.location.search).get('mode') === 'offline-preview'

function at(day: Date, hour: number, minute: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute)
}

function entry(id: string, day: Date, hour: number, minute: number, duration: number, text: string, evidenceIds: string[] = []) {
  const start = at(day, hour, minute)
  return { id, start: start.toISOString(), end: new Date(start.getTime() + duration * 60_000).toISOString(),
    text, evidenceIds } satisfies EarRecord
}

function coverage(days: DayRange[], records: ReturnType<typeof entry>[]): CoverageTrack {
  const slotMs = 5 * 60_000
  const intervals = records.map(record => [Date.parse(record.start), Date.parse(record.end)])
  return {
    state: 'ready',
    days: days.map(day => {
      const start = Date.parse(day.start)
      const end = Date.parse(day.end)
      return Array.from({ length: Math.ceil((end - start) / slotMs) }, (_, index) => {
        const slot = start + index * slotMs
        return intervals.some(([from, to]) => from < slot + slotMs && to > slot) ? '1' : '0'
      }).join('')
    }),
  }
}

export function createPreviewTimeline(): Pick<EarBridge, 'records' | 'transcript' | 'weekCoverage'> {
  const today = localDay(new Date())
  const yesterday = localDay(today, -1)
  const previousWeek = localDay(monday(today), -7)
  const transcripts = [
    entry('sync', today, 9, 22, 2, '这次先确认桌面、手机和云端各自负责什么。录音结束后，可以回到时间线查看当天的总结。'),
    entry('design', today, 14, 10, 4, '采集页里把桌面麦克风和其他来源放在一起。切换到总结后，顶部仍然可以看到录音状态。'),
    entry('notes', today, 17, 6, 3, '晚一点再检查周历、空状态和长文本的布局。'),
    entry('walk', yesterday, 16, 20, 2, '傍晚散步时想到了一个方法：把原始证据放在总结条目下面，方便随时回查。'),
  ]
  const notes = [
    entry('morning', today, 9, 15, 29, '# 项目交付讨论\n\n确定本轮先完成桌面采集和日常回顾。\n\n- 在「采集」里确认录音状态。\n- 从总结展开对应的原始转写。', ['sync']),
    entry('afternoon', today, 14, 10, 22, '# 设计交接\n\n采集来源按本机、其他设备和云端导入分组。录音控制放在桌面麦克风详情里。', ['design']),
    entry('evening', today, 17, 6, 8, '# 傍晚随记\n\n**下次检查**：周历切换、空状态和长文本的阅读体验。', ['notes']),
    entry('yesterday', yesterday, 16, 19, 19, '# 散步随记\n\n给每日总结补一个可以展开的证据入口。', ['walk']),
    entry('previous', previousWeek, 10, 30, 30, '# 上一周回顾\n\n梳理了录音和转写的查看流程。'),
  ]

  return {
    async records(kind, cursor, day) {
      const matching = (kind === 'artifact' ? notes : transcripts)
        .filter(record => Date.parse(record.start) >= Date.parse(day.start) && Date.parse(record.start) < Date.parse(day.end))
      const offset = Number(cursor ?? 0)
      const next = offset + 2
      return { ok: true, value: { items: matching.slice(offset, next), nextCursor: next < matching.length ? String(next) : null } }
    },
    async weekCoverage(days) {
      return { ok: true, value: { timeline: coverage(days, transcripts), activity: coverage(days, notes) } }
    },
    async transcript(id) {
      const match = transcripts.find(record => record.id === id)
      return match ? { ok: true, value: match } : { ok: false, error: 'not_found' }
    },
  }
}

export function previewRecordings(): LocalRecording[] {
  const today = localDay(new Date())
  return [
    { id: 'sample-1', startedAt: at(today, 17, 6).toISOString(), durationMs: 198_000, state: 'saved' },
    { id: 'sample-2', startedAt: at(today, 14, 10).toISOString(), durationMs: 1_338_000, state: 'uploaded' },
  ]
}
