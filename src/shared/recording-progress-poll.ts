import type { UploadProgress } from './ear.js'

export const activePollDelay = 15_000
export const recoveryPollDelays: readonly number[] = [60_000, 120_000, 240_000, 300_000]

export function progressPollMode(progress: UploadProgress): 'active' | 'recovery' | 'settled' {
  const manual = progress.manualNote?.status
  if (manual === 'pending' || manual === 'queued' || manual === 'running'
      || manual === 'retry_wait' || manual === 'submission_unknown') return 'active'

  const { stage, processing, automaticNote } = progress
  const phase = processing?.phase
  if (phase === 'queued' || phase === 'transcribing') return 'active'
  if (stage === 'waiting_attribution' || manual === 'waiting_attribution'
      || phase === 'blocked' || phase === 'failed') return 'recovery'
  if (phase === 'analyzing') return 'active'
  // The API can report complete as soon as the automatic note is verified.
  // An independent analysis result can still arrive or change afterward.
  if (stage === 'blocked' || stage === 'failed') return 'recovery'
  if (stage === 'succeeded' || stage === 'below_minimum') return 'settled'
  if (automaticNote) return 'recovery'
  return phase === 'complete' ? 'settled' : 'active'
}
