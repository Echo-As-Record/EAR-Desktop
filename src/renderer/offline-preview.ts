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

export function createPreviewTimeline(): Pick<EarBridge, 'records' | 'weekCoverage'> {
  const today = localDay(new Date())
  const yesterday = localDay(today, -1)
  const previousWeek = localDay(monday(today), -7)
  const transcripts = [
    entry('sync', today, 9, 22, 2, [
      '这次先确认桌面、手机和云端各自负责什么。周三请两位同事用手机各录一小段，内容随便聊，不用专门照着测试脚本念。录完之后先看看手机上有没有保存成功，再回到电脑挑当天的日期，核对转写的起止时间和现场顺序是不是对得上。',
      '我比较想看看网络不稳定时会发生什么。比如录到一半从办公室走到电梯里，等出了电梯再连上网，之前那段有没有继续保留。要是桌面端看到的内容少了一段，先把实际发生的时间记下来。这样复查时能知道漏在录制、上传还是读取的环节。',
    ].join('\n\n')),
    entry('design', today, 14, 10, 4, [
      '下午先把交接材料过了一遍。现在这套布局在大显示器上很宽松，但回到十三寸电脑，日期、时间范围和正文需要同时能看清。我们可以用同一批记录测两种窗口宽度，特别留意连续几段长文字换行以后，小图标和时间还会不会对齐。',
      '另外，实际使用时我经常连续看几条很长的转写，中间有停顿，也不一定会切回总结。应该能一直往下读，到了列表末尾再加载，视线不用离开已经看到的地方。回到当天的总结以后，我希望重新读到的是会议里做出的决定和接下来的安排。',
    ].join('\n\n')),
    entry('notes', today, 17, 6, 3, [
      '傍晚把白天的测试记录整理了一遍。上午的会议有两个决定需要记下来，一个是先做两台设备的对照，另一个是把等待云端处理的时间单独记下来。下午留下的问题主要是长文本阅读，尤其是连续换行以后，怎么快速从正文扫回到左边的时间。',
      '明天可以先找一段比较长的对话做样例，再找一段三四分钟的散步录音。两种文本的说话节奏差很多，放到同一天就能看出日期导航和竖向时间轴是否真的好用。',
    ].join('\n\n')),
    entry('walk', yesterday, 16, 20, 2,
      '傍晚散步时经过图书馆，想起有一份上周的讨论记录需要回看。我只记得大概是周四下午，所以试了先在月历里找到那一周，再顺着时间段找。以后样本多了，可以对照一下，已知具体日期和只记得大概月份这两种情况各需要几步。'),
  ]
  const notes = [
    entry('morning', today, 9, 15, 29, [
      '# 项目交付讨论',
      '团队把本周试用范围定为两台手机和一台 Mac。周三先录制两段简短对话，再由同一位测试者回到桌面按日期查找，确认当天的录音分段、转写顺序和活动总结能对应起来。',
      '## 已确认事项',
      '- 两台手机使用相同的测试步骤，保留录音时间，便于对比手机端和桌面端看到的结果。',
      '- 单独测试短时断网，记录恢复连接前后本机是否仍有录音，以及上传完成的时间。',
      '- 云端结果出现后，由未参加录制的同事读一次总结，检查是否能从中找到决定和待办。',
      '## 待跟进',
      '第一次试用结束后统一记录问题。界面显示、上传结果和云端分析分别登记，方便后续定位处理环节。',
    ].join('\n\n'), ['sync']),
    entry('afternoon', today, 14, 10, 22, [
      '# 设计交接',
      '交接讨论聚焦于两种阅读场景。快速回顾时，用户先确认当天发生过哪些活动，再查看决定或后续安排。逐段阅读时，用户沿时间轴连续浏览原话，需要在较窄的窗口也能顺畅读完多行转写。',
      '## 下轮验证',
      '- 用相同转写检查标准窗口和窄窗口的换行、时间对齐和滚动位置。',
      '- 验证进入历史日期后，月历选中的一天、周列表和正文标题显示一致。',
      '- 补齐长文本、当天无结果和列表续载失败的示例，统一看一轮。',
    ].join('\n\n'), ['design']),
    entry('evening', today, 17, 6, 8, [
      '# 傍晚随记',
      '整理后留下两项待办。第一项是准备一段长对话和一段散步随记，用不同长度和节奏检验阅读体验。第二项是列出几种用户能记得的线索，例如具体日期、只有月份、或只记得大概时段，看看当前的日历跳转能覆盖哪些情况。',
    ].join('\n\n'), ['notes']),
    entry('yesterday', yesterday, 16, 19, 19,
      '# 散步随记\n\n傍晚沿图书馆外的小路散步，顺便回想了一下上周的讨论。记得讨论发生在周四下午，但一时想不起具体时间。之后可以用这类模糊记忆作为样例，看看是否能通过周历和时间线逐步缩小范围。', ['walk']),
    entry('previous', previousWeek, 10, 30, 30,
      '# 上一周回顾\n\n梳理了从打开录音到回顾当天结果的路径。下周重点检查长文本阅读和采集状态，并用同一批示例比较宽窄窗口的显示效果。'),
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
  }
}

export function previewRecordings(): LocalRecording[] {
  const today = localDay(new Date())
  return [
    { id: 'sample-1', startedAt: at(today, 17, 6).toISOString(), durationMs: 198_000, state: 'saved' },
    { id: 'sample-2', startedAt: at(today, 14, 10).toISOString(), durationMs: 1_338_000, state: 'uploaded' },
  ]
}
