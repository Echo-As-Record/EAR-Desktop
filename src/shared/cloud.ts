import type { Result } from './ear.js'

export type Original = {
  id: string; source: string; kind: string; version: number; mediaType: string
  captured: string; ended: string | null; size: number; state: 'accepted' | 'dispatched'
}
export type OriginalFilter = { kind: string; source: string; since: string; until: string }
export type OriginalPage = { items: Original[]; next: string | null }
export type Work = { state: string; attempts: number; error: string | null }
export type Progress = {
  state: Original['state']
  job: null | Work & { id: string; processors: (Work & { phase: 'speech' | 'ambient' })[] }
}
export type Part = 'transcript' | 'ambient'
export type Lines = {
  items: { id: string; start: string; end: string; text: string; speaker?: string }[]
  next: string | null
}
export type Scope = 'account' | 'global'
export type Values = Record<string, string | boolean | number>
export type Field = {
  type: 'string' | 'number' | 'integer' | 'boolean'; label: string; description: string
  apply: 'restart' | 'live'; choices?: string[]; min?: number; max?: number; min_length?: number; max_length?: number
}
export type Control = {
  id: string; name: string; category: string; description: string; revision: number
  enabled: boolean; effective: boolean | null; ready: boolean | null; readiness: string | null
  owner?: string; dependencies: string[]; hasFields: boolean; repair: boolean
}
export type Detail = Control & { fields: Record<string, Field>; values: Values; applyStatus: string }
export type Change = { revision: number; enabled: boolean; values?: Values }

export interface CloudBridge {
  originals(filter: OriginalFilter, before: string | null): Promise<Result<OriginalPage>>
  original(id: string): Promise<Result<Original>>
  progress(id: string): Promise<Result<Progress>>
  lines(id: string, part: Part, cursor: string | null): Promise<Result<Lines>>
  audio(id: string): Promise<Result<Uint8Array>>
  exportOriginal(id: string): Promise<Result<boolean>>
  deleteOriginal(id: string): Promise<Result<boolean>>
  controls(scope: Scope): Promise<Result<Control[]>>
  control(scope: Scope, id: string): Promise<Result<Detail>>
  saveControl(scope: Scope, id: string, change: Change): Promise<Result<Detail>>
}
