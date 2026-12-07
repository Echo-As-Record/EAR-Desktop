import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { MeetingAutomationSettings } from '../shared/meeting.js'

export type DetectedMeeting = {
  provider: 'tencent' | 'feishu'
  pid: number
  windowId: number | null
}

export type MeetingProbeResult = {
  state: 'ready' | 'permission_required' | 'unavailable'
  meeting: DetectedMeeting | null
  continuation?: DetectedMeeting
}

const unavailable: MeetingProbeResult = { state: 'unavailable', meeting: null }
const helperName = 'ear-meeting-probe'

function positiveInteger(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max
}

function meetingFrom(value: unknown): DetectedMeeting | null {
  if (value == null) return null
  const row = value as Partial<DetectedMeeting>
  if ((row.provider !== 'tencent' && row.provider !== 'feishu') || !positiveInteger(row.pid, 0x7fffffff)
    || row.windowId != null && !positiveInteger(row.windowId, 0xffffffff)) throw new Error('Invalid meeting probe result')
  return { provider: row.provider, pid: row.pid, windowId: row.windowId ?? null }
}

export function parseMeetingProbe(text: string): MeetingProbeResult {
  try {
    const data = JSON.parse(text)
    if (data?.state === 'permission_required') return { state: data.state, meeting: null }
    if (data?.state !== 'ready') return unavailable
    const meeting = meetingFrom(data.meeting)
    const continuation = meetingFrom(data.continuation)
    if (continuation && continuation.windowId === null) return unavailable
    return { state: 'ready', meeting, ...(continuation ? { continuation } : {}) }
  } catch {
    return unavailable
  }
}

function runProbe(requestPermission: boolean, providers: MeetingAutomationSettings['providers']): Promise<MeetingProbeResult> {
  if (process.platform !== 'darwin') return Promise.resolve(unavailable)
  const bundled = process.resourcesPath && join(process.resourcesPath, '..', 'Helpers', helperName)
  const executable = bundled && existsSync(bundled) ? bundled : join(import.meta.dirname, helperName)
  const args = [...(requestPermission ? ['--request-permission'] : []), ...(providers.tencent ? ['--tencent'] : []), ...(providers.feishu ? ['--feishu'] : [])]
  return new Promise(resolve => {
    execFile(executable, args,
      { timeout: 2_400, maxBuffer: 1_024, killSignal: 'SIGKILL' }, (error, stdout) => {
        resolve(error ? unavailable : parseMeetingProbe(stdout))
      })
  })
}

export function probeMeeting(providers: MeetingAutomationSettings['providers']): Promise<MeetingProbeResult> {
  return runProbe(false, providers)
}

export function requestMeetingProbePermission(providers: MeetingAutomationSettings['providers']): Promise<MeetingProbeResult> {
  return runProbe(true, providers)
}
