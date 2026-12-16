import { UploadNotice } from './auto-upload.js'
import { McpSettings } from './mcp-settings.js'
import { Dialogues } from './dialogues.js'
import { Originals } from './originals.js'
import { CloudControls } from './cloud-controls.js'
import { SpeakerLabel } from './speaker-label.js'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { AnalysisNote } from './analysis-note.js'
import { NoteEvidence } from './note-evidence.js'
import type { CoverageTrack, DayRange, EarBridge, EarPage, EarRecord, Failure, Identity, RuntimeState, RecordKind, Result, WeekCoverage } from '../shared/ear.js'
import type { CloudModule, ModuleBridge } from '../shared/modules.js'
import { dayRange, localDay, monday } from './calendar.js'
import {
  CaptureOverview, CaptureStatus, MicrophoneButton, PhoneReceiveControls, ReceivingSwitch,
  captureOrder, captureSources, describeMicrophone, describeReceiver, type CaptureSource,
} from './capture-overview.js'
import { DateJump } from './date-jump.js'
import { EarLinkConnections, useEarLinkStatus } from './connections.js'
import { ActivityButton, DesktopActivityView, describeActivity, useDesktopActivity } from './desktop-activity-view.js'
import { EarLinkRelayApproval } from './earlink.js'
import { Icon } from './icon.js'
import { Applications, categoryIcons, categoryLabels, HostedModule, moduleIcon, moduleRequest } from './applications.js'
import { AppOrganizationDialog, AppSidebar, useAppOrganization, type AppId, type AppLink, type OrganizationEditor } from './app-organization.js'
import { ModuleSettingsPanel, useModuleAdmin } from './module-settings.js'
import { offlinePreview } from './offline-preview.js'
import { AccountApplication } from './account-application.js'
import { builtInApps } from '../shared/preview-apps.js'
import { MeetingSourcePicker, useMeetingCapture } from './meeting-capture.js'
import { useMeetingAutomation } from './meeting-automation.js'
import { describeMeeting, MeetingButton, MeetingView } from './meeting-view.js'
import { PhoneRecordings, phoneName, recordingKey, usePhoneRecordings } from './phone-recordings.js'
import { RecordingPanel, type MicrophoneControl, type MicrophoneStatus } from './recording.js'
import './styles.css'
import './modules.css'

declare global {
  interface Window { ear: EarBridge; earModules: ModuleBridge }
}

const timeline = window.ear

const message: Record<Failure, string> = {
  invalid_token: '请输入 43 位账号令牌。',
  unconfigured: '此版本尚未配置 EAR 云端，请联系部署方。',
  unauthorized: '令牌无效或已失效，请检查后重新连接。',
  forbidden: '此连接需要账号令牌，并且账号必须有权读取相应数据。',
  not_found: 'EAR 未返回这条记录或接口。',
  connection: '无法连接 EAR。请检查网络，或联系部署方确认服务和 HTTPS 证书。',
  redirect: '服务器返回了重定向，请联系部署方检查 EAR API 配置。',
  server: 'EAR 服务暂时无法完成请求，请稍后重试。',
  progress_unavailable: 'EAR 服务暂时无法返回录音进度，请稍后重试。',
  invalid_response: 'EAR 返回了无法识别的数据，请确认服务器版本和 API 地址。',
  disconnected: '连接已关闭，请重新连接。',
  conflict: '服务端记录已更新，请刷新后重试。',
  invalid_input: '请求中的值无效。',
}

async function read<T>(operation: Promise<Result<T>>): Promise<Result<T>> {
  try {
    return await operation
  } catch {
    return { ok: false, error: 'connection' }
  }
}

const weekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'short' })
const shortDate = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' })
const fullDate = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'full' })
const headingDate = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })
const headingWeekday = new Intl.DateTimeFormat('zh-CN', { weekday: 'long' })
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })

function TimelineTime({ item }: { item: EarRecord }) {
  const first = item.start ?? item.end
  if (!first) return <span className="timeline-time">未记录</span>
  const last = item.end === first ? null : item.end
  return <span className="timeline-time">
    <time dateTime={first}>{clock.format(new Date(first))}</time>
    {last && <>–<time dateTime={last}>{clock.format(new Date(last))}</time></>}
  </span>
}

function CoverageBar({ track, index }: { track: CoverageTrack; index: number }) {
  const bits = track.days[index]
  return <span className="coverage-bar" aria-hidden="true" data-state={track.state}>
    {Array.from(bits.matchAll(/1+/g), run => <span
      key={run.index}
      style={{ left: (run.index / bits.length * 100) + '%', width: (run[0].length / bits.length * 100) + '%' }}
    />)}
  </span>
}

function DayFeed({ kind, range, date, refreshRevision }: {
  kind: RecordKind
  range: DayRange
  date: Date
  refreshRevision: number
}) {
  const [page, setPage] = useState<EarPage>({ items: [], nextCursor: null })
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<{ reason: Failure; cursor: string | null } | null>(null)
  const scrollArea = useRef<HTMLDivElement>(null)
  const sentinel = useRef<HTMLDivElement>(null)
  const request = useRef({ id: 0, pending: false })
  const loadedCursors = useRef(new Set<string>())

  const load = useCallback(async (cursor: string | null, background = false) => {
    if (request.current.pending && background) return
    const id = ++request.current.id
    request.current.pending = true
    if (!background) {
      setLoading(true)
      setError(null)
    }
    const result = await read(timeline.records(kind, cursor, range))
    if (request.current.id !== id) return
    request.current.pending = false
    if (background && (!result.ok || document.hidden || scrollArea.current?.scrollTop)) return

    if (!result.ok) {
      setError({ reason: result.error, cursor })
    } else {
      const next = result.value
      if (cursor === null) {
        loadedCursors.current.clear()
        setPage(next)
      } else if (next.nextCursor !== null && (next.nextCursor === cursor || loadedCursors.current.has(next.nextCursor))) {
        setError({ reason: 'invalid_response', cursor })
      } else {
        loadedCursors.current.add(cursor)
        setPage(previous => {
          const items = new Map(previous.items.map(item => [item.id, item]))
          for (const item of next.items) items.set(item.id, item)
          return { items: [...items.values()], nextCursor: next.nextCursor }
        })
      }
    }
    setLoading(false)
  }, [kind, range])

  useEffect(() => {
    void load(null)
    return () => {
      request.current.id += 1
      request.current.pending = false
    }
  }, [load, refreshRevision])

  useEffect(() => {
    if (offlinePreview || kind !== 'artifact' || loading || error) return
    // Keep a paginated snapshot stable while the reader is browsing older entries.
    function refresh() {
      if (!document.hidden && !scrollArea.current?.scrollTop && !loadedCursors.current.size) {
        void load(null, true)
      }
    }
    const timer = window.setInterval(refresh, 30_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [kind, load, loading, error])

  useEffect(() => {
    const root = scrollArea.current
    const target = sentinel.current
    const cursor = page.nextCursor
    if (loading || error || cursor === null || !root || !target) return
    let active = true
    const observer = new IntersectionObserver(entries => {
      if (active && entries.some(entry => entry.isIntersecting)) void load(cursor)
    }, { root })
    observer.observe(target)
    return () => {
      active = false
      observer.disconnect()
    }
  }, [error, load, loading, page.nextCursor])

  const retry = error && <div className="reader-state reader-retry">
    <p className="error" role="alert">{message[error.reason]}</p>
    <button type="button" onClick={() => void load(error.cursor)}>重试</button>
  </div>

  return <section className="reader" aria-labelledby="reading-date" aria-busy={loading}>
    <header className="reader-heading">
      <h2 id="reading-date"><span>{headingDate.format(date)}</span>{' '}
        <span className="reader-weekday">{headingWeekday.format(date)}</span></h2>
    </header>
    <div className="reader-scroll" ref={scrollArea} tabIndex={0} role="region" aria-label="当天记录">
      {error?.cursor === null && retry}
      {loading && !page.items.length && <p className="reader-state muted" role="status">正在加载…</p>}
      {!loading && !error && !page.items.length && <p className="reader-state muted">
        {kind === 'artifact' ? '当天没有可查看的分析笔记。' : '当天没有可查看的录音转写。'}
      </p>}
      <ol className="timeline">
        {page.items.map(item => <li className="timeline-entry" key={item.id}>
          <div className="timeline-axis" aria-hidden="true">
            <span className="timeline-node"><Icon name={kind === 'artifact' ? 'notebook' : 'mic'} /></span>
          </div>
          <article className="timeline-body">
            <TimelineTime item={item} />
            {kind === 'artifact' ? <><AnalysisNote text={item.text} />
              {!offlinePreview && item.citationVersion !== undefined && <NoteEvidence key={item.citationVersion}
                artifact={item.id} version={item.citationVersion} receipt={null} count={item.evidenceIds.length} />}</>
              : <><SpeakerLabel item={item} /><p className="record-text">{item.text}</p></>}
          </article>
        </li>)}
      </ol>
      {error && error.cursor !== null && retry}
      {loading && page.items.length > 0 && <p className="reader-state muted" role="status">正在读取记录…</p>}
      {page.nextCursor !== null && <div ref={sentinel} className="feed-end" aria-hidden="true" />}
    </div>
  </section>
}

function Timeline() {
  const [selected, setSelected] = useState(() => localDay(new Date()))
  const [kind, setKind] = useState<RecordKind>('artifact')
  const [refreshRevision, setRefreshRevision] = useState(0)
  const [coverage, setCoverage] = useState<{ week: number; result: Result<WeekCoverage> } | null>(null)

  const week = monday(selected).getTime()
  const days = useMemo(() => Array.from({ length: 7 }, (_, index) => localDay(new Date(week), index)), [week])
  const ranges = useMemo(() => days.map(dayRange), [days])
  const selectedIndex = days.findIndex(day => day.getTime() === selected.getTime())
  const currentCoverage = coverage?.week === week ? coverage.result : null
  const sourceCoverage = currentCoverage?.ok ? currentCoverage.value.timeline : null

  useEffect(() => {
    let current = true
    void read(timeline.weekCoverage(ranges)).then(result => {
      if (current) setCoverage({ week, result })
    })
    return () => { current = false }
  }, [week, ranges, refreshRevision])

  function shiftWeek(offset: number) {
    const target = localDay(new Date(week), offset * 7)
    const today = localDay(new Date())
    setSelected(monday(today).getTime() === target.getTime() ? today : target)
  }

  return <div className="workspace">
    <aside className="week-sidebar" aria-label="按周选日期">
      <div className="week-header">
        <DateJump selected={selected} onSelect={setSelected} />
        <button className="today-button" type="button" onClick={() => setSelected(localDay(new Date()))}>今天</button>
      </div>
      <nav className="week-navigation" aria-label="切换周">
        <button type="button" onClick={() => shiftWeek(-1)}><Icon name="chevron-left" />上一周</button>
        <button type="button" onClick={() => shiftWeek(1)}>下一周<Icon name="chevron-right" /></button>
      </nav>
      <ol className="week-days">
        {days.map((day, index) => <li key={day.getTime()}>
          <button className="date-button" type="button" aria-current={index === selectedIndex ? 'date' : undefined}
            onClick={() => setSelected(day)} aria-label={fullDate.format(day)}
            aria-describedby={sourceCoverage ? 'coverage-' + index : undefined}>
            <span className="date-label">
              <span>{shortDate.format(day)}</span><span>{weekday.format(day)}</span>
            </span>
            {sourceCoverage && <>
              <CoverageBar track={sourceCoverage} index={index} />
              <span className="sr-only" id={'coverage-' + index}>
                {sourceCoverage.days[index].includes('1') ? '有采集记录。' : '暂无可显示的采集记录。'}
                {sourceCoverage.state === 'partial' && '部分采集覆盖不可查看。'}
                {sourceCoverage.state === 'unavailable' && '采集覆盖暂不可查看。'}
              </span>
            </>}
          </button>
        </li>)}
      </ol>
      <button className="records-update" type="button" onClick={() => setRefreshRevision(revision => revision + 1)}>
        <Icon name="refresh" />更新记录
      </button>
      {currentCoverage && !currentCoverage.ok && <p className="coverage-status" role="status">采集覆盖暂不可用</p>}
    </aside>
    <div className="reader-pane">
      <div className="view-picker" role="group" aria-label="查看内容">
        <button type="button" aria-pressed={kind === 'artifact'} onClick={() => setKind('artifact')}>分析笔记</button>
        <button type="button" aria-pressed={kind === 'transcript_segment'} onClick={() => setKind('transcript_segment')}>录音转写</button>
      </div>
      <DayFeed key={selected.getTime() + kind} date={selected} kind={kind} range={ranges[selectedIndex]}
        refreshRevision={refreshRevision} />
    </div>
  </div>
}

type Page = 'originals' | 'summary' | 'capture' | 'applications' | 'settings' | AppId
type CaptureView = CaptureSource | 'overview'

function AccountMenu({ identity, connecting, onConnect, onDisconnect }: {
  identity: Identity | null
  connecting: boolean
  onConnect: () => void
  onDisconnect: () => void
}) {
  const popover = useRef<HTMLDivElement>(null)
  function run(action: () => void) {
    popover.current?.hidePopover()
    action()
  }
  return <div className="account">
    <button type="button" className="sidebar-item account-trigger" popoverTarget="account-popover">
      <Icon name="account" />账号
    </button>
    <div ref={popover} id="account-popover" className="account-popover" popover="auto"
      role="group" aria-label="账号操作">
      <p className="account-name">{identity?.subject ?? '未登录'}</p>
      {identity ? <button type="button" disabled={connecting} onClick={() => run(onDisconnect)}>
        <Icon name="sign-out" />退出登录
      </button> : <>
        <button type="button" disabled={connecting} onClick={() => run(onConnect)}>
          <Icon name="sign-in" />登录
        </button>
        <button type="button" disabled><Icon name="person-add" />注册 <span className="muted">暂未开放</span></button>
      </>}
    </div>
  </div>
}

function Settings({ configured, identity }: {
  configured: boolean | null
  identity: Identity | null
}) {
  return <div className="settings-page">
    <section className="settings-group" aria-labelledby="cloud-settings">
      <h3 id="cloud-settings">云端与存储</h3>
      <dl className="settings-list">
        <div><dt>EAR 云端</dt><dd>
          {identity ? '已连接'
            : configured === null ? '正在检查…' : configured ? '未连接' : '尚未配置'}
        </dd></div>
        <div><dt>本机录音</dt><dd>录音保存在本机</dd></div>
      </dl>
    </section>
  </div>
}

function App() {
  const [origin, setOrigin] = useState<string | null | undefined>()
  const [localAccount, setLocalAccount] = useState(false)
  const [address, setAddress] = useState('')
  const [addressError, setAddressError] = useState('')
  const configured = origin === undefined ? null : origin !== null
  useEffect(() => {
    if (offlinePreview) return
    void Promise.all([window.ear.address(), window.ear.localAccount()]).then(([address, local]) => {
      setOrigin(address)
      setLocalAccount(local)
      if (local) void signIn(null)
    }, () => setAddressError('无法读取 EAR 服务配置，请重新打开窗口。'))
  }, [])
  const [token, setToken] = useState('')
  const [identity, setIdentity] = useState<Identity | null>(null)
  const [error, setError] = useState<Failure | null>(null)
  const [connecting, setConnecting] = useState(false)
  const [receipt, setReceipt] = useState<string | null>(null)
  function openOriginal(id: string | null) {
    setReceipt(id)
    setPage('originals')
  }
  const [page, setPage] = useState<Page>(() => {
    if (!offlinePreview) return 'summary'
    const view = new URLSearchParams(window.location.search).get('app')
    const preview = builtInApps.find(item => item.view === view)
    return preview ? `module:${preview.id}` : 'applications'
  })
  const [microphone, setMicrophone] = useState<MicrophoneStatus>({
    phase: 'idle', available: null, uploadAvailable: false, problem: null,
  })
  const [uploadToken, setUploadToken] = useState('')
  const [runtime, setRuntime] = useState<RuntimeState | 'checking' | 'error'>('checking')
  const [runtimeRequest, setRuntimeRequest] = useState(0)
  const initializing = useRef(false)
  useEffect(() => {
    if (!identity || offlinePreview) { initializing.current = false; return }
    let live = true
    let timer: number | undefined
    async function check() {
      const start = initializing.current
      initializing.current = false
      const result = await read(window.ear.runtime(start))
      if (!live) return
      setRuntime(result.ok ? result.value : 'error')
      if (result.ok && result.value === 'pending') timer = window.setTimeout(check, 3000)
    }
    void check()
    return () => { live = false; window.clearTimeout(timer) }
  }, [identity, runtimeRequest])
  function checkRuntime(start: boolean) {
    initializing.current = start
    setRuntime('checking')
    setRuntimeRequest(n => n + 1)
  }
  const microphoneControl = useRef<MicrophoneControl>(null)
  const [captureSource, setCaptureSource] = useState<CaptureView>('overview')
  const [captureExpanded, setCaptureExpanded] = useState(true)
  const [settingsSection, setSettingsSection] = useState<'general' | 'connections' | 'mcp'>('general')
  const [selectedRecording, setSelectedRecording] = useState<string | null>(null)
  const [phoneFilter, setPhoneFilter] = useState('')
  const [receiverBusy, setReceiverBusy] = useState(false)
  const [receiverError, setReceiverError] = useState('')
  const receiverApplying = useRef(false)
  const sourceList = useRef<HTMLDivElement>(null)
  const viewingPhone = page === 'capture' && captureSource === 'earlink'
  const viewingMcp = page === 'settings' && settingsSection === 'mcp'
  const viewingConnections = page === 'settings' && settingsSection === 'connections'
  const [linkStatus, setLinkStatus] = useEarLinkStatus(captureExpanded || page === 'capture' || viewingConnections)
  const { items, error: phoneLoadError, arrival, dismissArrival } = usePhoneRecordings()
  const meeting = useMeetingCapture()
  const meetingAutomation = useMeetingAutomation(meeting)
  const activity = useDesktopActivity(page === 'capture' && captureSource === 'activity')
  const sources = captureOrder.filter(source => {
    if (source === 'dialogues') return !offlinePreview
    if (source === 'meeting') return meeting.available
    if (source === 'activity') return activity.status.available
    return true
  })
  const visibleCapture = captureSource !== 'overview' && sources.includes(captureSource) ? captureSource : 'overview'
  const statuses = {
    dialogues: { label: '本机会话', tone: 'muted' as const },
    earlink: describeReceiver(linkStatus), microphone: describeMicrophone(microphone),
    meeting: describeMeeting(meeting), activity: describeActivity(activity.status),
  }

  useEffect(() => {
    if (page !== 'capture' || !captureExpanded) return
    sourceList.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: 'nearest' })
  }, [page, visibleCapture, captureExpanded])
  const [editor, setEditor] = useState<OrganizationEditor | null>(null)
  const organization = useAppOrganization()
  const [completed, setCompleted] = useState<string[]>([])
  const [catalog, setCatalog] = useState<Result<CloudModule[]> | null>(null)
  const [catalogRevision, refreshCatalog] = useState(0)
  const admin = useModuleAdmin(!offlinePreview, identity)
  const resetAdmin = admin.reset

  useEffect(() => {
    if (offlinePreview || configured === null) return
    if (!configured) {
      setCatalog({ ok: false, error: 'unconfigured' })
      return
    }
    let current = true
    setCatalog(null)
    if (identity && runtime !== 'ready' && runtime !== 'unsupported') {
      if (runtime !== 'checking' && runtime !== 'pending') setCatalog({ ok: false, error: 'disconnected' })
      return
    }
    void moduleRequest(window.earModules.views()).then(result => {
      if (current) setCatalog(result)
    })
    return () => { current = false }
  }, [configured, identity, catalogRevision, runtime])

  useEffect(() => {
    if (offlinePreview) return
    return window.ear.onSessionExpired(() => {
      setToken('')
      setIdentity(null)
      setReceipt(null)
      setUploadToken('')
      setError('unauthorized')
      setPage('summary')
      setConnecting(false)
      resetAdmin()
    })
  }, [resetAdmin])

  async function configure(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setAddressError('')
    try {
      const url = new URL(address.trim())
      if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
        throw new Error('invalid address')
      }
      setConnecting(true)
      const selected = await window.ear.configure(url.origin)
      if (selected) {
        setToken('')
        setOrigin(selected)
      }
    } catch {
      setAddressError('请输入完整的 HTTPS 服务地址，不含路径、账号或查询参数。')
    } finally { setConnecting(false) }
  }

  async function signIn(credential: string | null) {
    setError(null)
    setConnecting(true)
    const result = await read(window.ear.connect(credential))
    if (result.ok) {
      setToken('')
      setRuntime('checking')
      setIdentity(result.value)
    } else {
      setError(result.error)
    }
    setConnecting(false)
  }

  async function disconnect() {
    setConnecting(true)
    setUploadToken('')
    setIdentity(null)
    setReceipt(null)
    setPage('summary')
    admin.reset()
    try {
      await window.ear.disconnect()
    } catch {
      setError('connection')
    } finally {
      setConnecting(false)
    }
  }

  function openLogin() {
    setPage('summary')
    requestAnimationFrame(() => document.getElementById(configured ? 'token' : 'ear-address')?.focus())
  }

  function openCapture(source: CaptureView) {
    setCaptureSource(source)
    setPage('capture')
    const heading = source === 'overview' ? 'capture-overview-heading' : captureSources[source].heading
    requestAnimationFrame(() => document.getElementById(heading)?.focus())
  }
  const openOverview = () => openCapture('overview')

  function openSettings() {
    setSettingsSection('general')
    setPage('settings')
  }

  function openConnections() {
    setSettingsSection('connections')
    setPage('settings')
    requestAnimationFrame(() => document.getElementById('earlink-settings')?.focus())
  }

  const modules = catalog?.ok ? catalog.value : []
  const navigable = modules.filter(item => item.frontend && item.enabled !== false)
  const otherModules = navigable.filter(item => item.category !== 'application')
  const cloudApps = navigable.filter(item => item.category === 'application')
  const builtIns = offlinePreview ? builtInApps : builtInApps.filter(app => !modules.some(item => item.id === app.id))
  const appLinks: AppLink[] = [
    ...cloudApps.map((item): AppLink => ({
      id: `module:${item.id}`, name: item.frontend?.label ?? item.name, icon: moduleIcon(item),
    })),
    ...builtIns.map((item): AppLink => ({ id: `module:${item.id}`, name: item.name, icon: item.icon })),
  ]
  const selectedModule = page.startsWith('module:') ? navigable.find(item => item.id === page.slice(7)) : undefined
  const selectedApp = builtIns.find(item => page === `module:${item.id}`)
  const workbench = page === 'applications' || (page.startsWith('module:') && !selectedModule && !selectedApp)

  async function setReceiving(enabled: boolean) {
    if (receiverApplying.current) return
    receiverApplying.current = true
    setReceiverBusy(true)
    setReceiverError('')
    try {
      setLinkStatus(await window.earLink.setReceivingEnabled(enabled))
    } catch {
      setReceiverError('无法更改手机录音接收状态，请重试。')
    } finally {
      receiverApplying.current = false
      setReceiverBusy(false)
    }
  }
  const receiver = { receivingEnabled: linkStatus.receivingEnabled, busy: receiverBusy, onChange: (enabled: boolean) => void setReceiving(enabled) }

  return <main className="application">
    {!offlinePreview && <EarLinkRelayApproval />}
    <MeetingSourcePicker meeting={meeting} />
    <aside className="app-sidebar">
      <nav className="app-navigation" aria-label="主导航">
        <span className="sidebar-brand">EAR</span>
        {!offlinePreview && <><button type="button" className="sidebar-item" aria-current={page === 'summary' ? 'page' : undefined}
          onClick={() => setPage('summary')}><Icon name="notebook" />总结</button>
        <div className="sidebar-group">
          <button type="button" className="sidebar-item" onClick={openOverview}
            aria-current={page === 'capture' && visibleCapture === 'overview' ? 'page' : undefined}>
            <Icon name="layers" />采集
          </button>
          <button type="button" className="sidebar-disclosure" aria-expanded={captureExpanded} aria-controls="capture-sources"
            aria-label={captureExpanded ? '折叠采集来源' : '展开采集来源'} onClick={() => setCaptureExpanded(value => !value)}>
            <Icon name={captureExpanded ? 'chevron-down' : 'chevron-right'} />
          </button>
        </div>
        <div id="capture-sources" className="capture-source-list" ref={sourceList} hidden={!captureExpanded}>
          {sources.map(key =>
            <button type="button" className="sidebar-item source-item capture-source-item" key={key}
              aria-current={page === 'capture' && visibleCapture === key ? 'page' : undefined}
              onClick={() => openCapture(key)}>
              <Icon name={captureSources[key].icon} />
              <span className="sidebar-source-copy">
                <span className="sidebar-source-label">{captureSources[key].name}</span>
                <CaptureStatus status={statuses[key]} />
              </span>
            </button>,
          )}
        </div>
        </>}
        {identity && !offlinePreview && <button type="button" className="sidebar-item"
          aria-current={page === 'originals' ? 'page' : undefined} onClick={() => openOriginal(null)}>
          <Icon name="cloud" />云端原件
        </button>}
        <button type="button" className="sidebar-item" aria-current={workbench ? 'page' : undefined}
          onClick={() => setPage('applications')}><Icon name="extensions" />应用工作台</button>
        <div className="sidebar-modules">
          <AppSidebar apps={appLinks} organization={organization} active={page} onOpen={setPage} onEdit={setEditor} />
          {otherModules.length > 0 && <><p>模块</p>
            {otherModules.map(item => <button key={item.id} type="button" className="sidebar-item"
              aria-current={page === `module:${item.id}` ? 'page' : undefined}
              title={`${categoryLabels[item.category]} · ${item.frontend?.label}`}
              onClick={() => setPage(`module:${item.id}`)}>
              <Icon name={categoryIcons[item.category]} /><span className="sidebar-module-name">{item.frontend?.label}</span>
            </button>)}
          </>}
        </div>
      </nav>
      {!offlinePreview && <div className="sidebar-footer">
        <button type="button" className="sidebar-item" aria-current={page === 'settings' && settingsSection === 'general' ? 'page' : undefined}
          onClick={openSettings}><Icon name="settings-gear" />设置</button>
        {page === 'settings' && <button type="button" className="sidebar-item source-item settings-source"
          aria-current={viewingConnections ? 'page' : undefined} onClick={openConnections}><Icon name="link" />连接</button>}
        {page === 'settings' && <button type="button" className="sidebar-item source-item settings-source"
          aria-current={viewingMcp ? 'page' : undefined} onClick={() => setSettingsSection('mcp')}><Icon name="plug" />MCP</button>}
        {microphone.phase === 'recording' && !captureExpanded && <button type="button" className="sidebar-item" onClick={() => openCapture('microphone')}>
          <Icon name="record-small" />录音中
        </button>}
        {meeting.phase === 'recording' && !captureExpanded && <button type="button" className="sidebar-item" onClick={() => openCapture('meeting')}>
          <Icon name="record-small" />会议录制中
        </button>}
        <AccountMenu identity={identity} connecting={connecting} onConnect={openLogin} onDisconnect={() => void disconnect()} />
      </div>}
    </aside>
    <div className="app-main">
      {identity && !offlinePreview && <UploadNotice key={identity.subject} />}
      {identity && error && <p className="settings-error error" role="alert">{message[error]}</p>}
      {!offlinePreview && <div className="app-page summary-page" hidden={page !== 'summary'}>
        {identity && !offlinePreview && runtime !== 'ready' && runtime !== 'unsupported' ? <section className="connection">
          <h2>个人空间</h2>
          <p role="status">{{ unavailable: '个人空间暂不可访问，请稍后重新检查或联系管理员。', standby: '个人环境正在准备，尚未开通，请稍后重新检查。', checking: '正在检查个人空间…', pending: '正在初始化，完成后自动进入总结。', blocked: '初始化受阻，请联系实例管理员。', uninitialized: '首次使用前，请初始化你的个人数据环境。', error: '暂时无法获取个人空间状态。' }[runtime]}</p>
          {runtime === 'uninitialized' && <button className="primary" onClick={() => checkRuntime(true)}>初始化个人空间</button>}
          {runtime !== 'checking' && <button onClick={() => checkRuntime(false)}>重新检查</button>}
        </section> : identity ? <Timeline key={identity?.subject} /> : <section className="connection">
          <h2>登录 EAR</h2>
          {configured === null && !addressError && <p className="muted" role="status">正在检查服务配置…</p>}
          {configured === false && <form onSubmit={event => void configure(event)}>
            <label htmlFor="ear-address">EAR 服务地址</label>
            <input id="ear-address" type="url" autoComplete="off" spellCheck={false} required maxLength={2048}
              value={address} placeholder="https://" onChange={event => setAddress(event.target.value)} disabled={connecting} />
            <p className="muted">请使用可信的 HTTPS 地址，仅在当前窗口有效。</p>
            <button className="primary" type="submit" disabled={connecting || !address.trim()}>下一步</button>
          </form>}
          {addressError && <p className="error" role="alert">{addressError}</p>}
          {configured && localAccount && <>
            <p className="muted">{origin}</p>
            {error && <p className="error" role="alert">{message[error]}</p>}
            <button className="primary" disabled={connecting} onClick={() => void signIn(null)}>
              {connecting ? '正在连接本机 EAR…' : '登录本机 EAR'}
            </button>
          </>}
          {configured && !localAccount && <form onSubmit={event => { event.preventDefault(); void signIn(token) }}>
            <p className="muted">{origin}</p>
            <label htmlFor="token">账号令牌</label>
            <input id="token" type="password" required autoComplete="off" spellCheck={false}
              value={token} onChange={event => setToken(event.target.value)} disabled={connecting} />
            <p className="muted">关闭窗口后需要重新输入令牌。</p>
            {error && <p className="error" role="alert">{message[error]}</p>}
            <button className="primary" type="submit" disabled={connecting}>{connecting ? '正在登录…' : '使用令牌登录'}</button>
          </form>}
        </section>}
      </div>}
      {identity && !offlinePreview && page === 'originals' && <div className="app-page">
        <Originals key={identity.subject + '/' + receipt} receipt={receipt} />
      </div>}
      {!offlinePreview && <div className="app-page capture-page" hidden={page !== 'capture'}>
        <RecordingPanel onOriginal={openOriginal} visible={page === 'capture' && visibleCapture === 'microphone'}
          observe={page === 'capture' || page === 'settings' && settingsSection === 'general'}
          control={microphoneControl} onStatus={setMicrophone} onOverview={openOverview}
          subject={identity?.subject ?? null} uploadToken={uploadToken} onUploadToken={setUploadToken} />
        {visibleCapture === 'overview' && <CaptureOverview sources={sources} statuses={statuses} onOpen={openCapture}
          errors={[receiverError, microphone.problem?.message, meeting.problem?.message, activity.error]}
          controls={{
            dialogues: <button type="button" onClick={() => openCapture('dialogues')}>选择对话</button>,
            earlink: <ReceivingSwitch {...receiver} />,
            microphone: <MicrophoneButton status={microphone} onToggle={() => microphoneControl.current?.toggle()} />,
            meeting: <MeetingButton meeting={meeting} />,
            activity: <ActivityButton activity={activity} />,
          }} />}
        {viewingPhone && <PhoneRecordings status={linkStatus} items={items} loadError={phoneLoadError}
          selectedKey={selectedRecording} onSelect={setSelectedRecording} filter={phoneFilter}
          onFilter={setPhoneFilter} onManage={openConnections} onOverview={openOverview}
          receiveControl={<>
            <PhoneReceiveControls status={statuses.earlink} receiver={receiver} />
            {receiverError && <p className="error recording-message" role="alert">{receiverError}</p>}
          </>} />}
        {page === 'capture' && visibleCapture === 'dialogues' && <Dialogues key={identity?.subject} onOverview={openOverview} />}
        {page === 'capture' && visibleCapture === 'meeting' && <MeetingView meeting={meeting} automation={meetingAutomation} onOverview={openOverview} />}
        {page === 'capture' && visibleCapture === 'activity' && <DesktopActivityView activity={activity} onOverview={openOverview} />}
      </div>}
      {workbench && <div className="app-page">
        <Applications apps={cloudApps} builtIns={builtIns} catalog={catalog} offline={offlinePreview}
          onModule={id => setPage(`module:${id}`)}
          pinned={organization.pinned} onOrganize={id => {
            const app = appLinks.find(item => item.id === id)
            if (app) setEditor({ kind: 'app', app })
          }}
          onRefresh={() => {
            refreshCatalog(current => current + 1)
            if (admin.identity && !admin.shared) void admin.refresh()
          }} onSettings={openSettings} />
      </div>}
      {selectedApp && <AccountApplication
        key={JSON.stringify([selectedApp.id, identity?.subject])} app={selectedApp}
        configured={!!configured} signedIn={!!identity} onLogin={offlinePreview ? undefined : openLogin} onBack={() => setPage('applications')} />}
      {selectedModule && <div className="app-page hosted-page">
        <HostedModule key={selectedModule.id} item={selectedModule} covered={editor !== null} onBack={() => setPage('applications')} />
      </div>}
      {!offlinePreview && <div className="app-page" hidden={page !== 'settings'}>
        {viewingConnections && <EarLinkConnections status={linkStatus} onStatus={setLinkStatus} />}
        {viewingMcp && <div className="settings-page">
          <h2 className="page-title">MCP</h2>
          <McpSettings key={identity?.subject ?? 'signed-out'} configured={configured} signedIn={!!identity} />
        </div>}
        <div hidden={viewingConnections || viewingMcp}>
          <div className="settings-page module-settings-page">
            <h2 className="page-title">设置</h2>
            {identity && !offlinePreview && page === 'settings' && settingsSection === 'general' &&
              <CloudControls key={identity.subject} admin={identity.role === 'admin'} changed={() => refreshCatalog(n => n + 1)} />}
            <ModuleSettingsPanel key={identity?.subject ?? 'signed-out'} admin={admin} modules={modules} configured={configured}
              uploadAvailable={microphone.uploadAvailable} uploadToken={uploadToken} onUploadToken={setUploadToken}
              onCapture={() => openCapture('microphone')} />
          </div>
          <Settings configured={configured} identity={identity} />
        </div>
      </div>}
    </div>
    {arrival && <aside className="receipt-toast">
      <Icon name="check" />
      <p role="status">已接收 {phoneName(arrival, linkStatus)} 的录音</p>
      <button type="button" onClick={() => {
        setSelectedRecording(recordingKey(arrival))
        setPhoneFilter('')
        openCapture('earlink')
        dismissArrival()
      }}>查看</button>
      <button type="button" aria-label="关闭接收提示" onClick={dismissArrival}><Icon name="close" /></button>
    </aside>}
    {editor && <AppOrganizationDialog editor={editor} organization={organization} onClose={() => setEditor(null)} />}
  </main>
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing renderer root')
createRoot(root).render(<App />)
