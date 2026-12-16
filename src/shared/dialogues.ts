export type DialogueSource = 'codex' | 'claude' | 'json'

export interface DialogueMessage {
  id: string
  at: string
  role: 'user' | 'assistant'
  text: string
}

export interface Dialogue {
  ticket: string
  messages: DialogueMessage[]
  destination: string | null
}

export interface RecentSession { id: string; title: string; updated: string }

export interface SyncProgress { current: number; total: number; accepted: number; skipped: number }

export interface DialogueUpload {
  accepted: number
  duplicates?: number
  receipts?: string[]
  error?: string
}

export interface DialogueBridge {
  link(): Promise<{ paired: boolean; available: boolean; origin: string | null; endpoint?: string; relayPending?: boolean } | null>
  onProgress(listener: (event: SyncProgress) => void): () => void
  recent(source: 'codex' | 'claude'): Promise<RecentSession[]>
  sendAll(): Promise<(DialogueUpload & { skipped: number }) | null>
  openRecent(id: string): Promise<Dialogue | null>
  choose(source: DialogueSource): Promise<Dialogue | null>
  save(ticket: string, ids: string[]): Promise<boolean>
  send(ticket: string, ids: string[]): Promise<DialogueUpload | null>
  discard(ticket?: string): Promise<void>
}
