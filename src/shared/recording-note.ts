export const noteStates = ['unavailable', 'ready', 'pending', 'queued', 'running', 'retry_wait',
  'waiting_attribution', 'succeeded', 'blocked', 'failed', 'needs_review'] as const

export type NoteState = typeof noteStates[number] | 'submission_unknown'
export interface RecordingNoteProgress { status: NoteState }
