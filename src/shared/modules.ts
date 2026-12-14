import type { Identity, Result } from './ear.js'

export type ModuleCategory = 'core' | 'infrastructure' | 'collection' | 'preprocessing' | 'extraction' | 'client_support' | 'application'

export interface CloudModule {
  id: string
  category: ModuleCategory
  name: string
  description: string
  enabled: boolean | null
  frontend: { label: string; path: string | null; viewId: string | null } | null
}

export type SettingValue = string | number | boolean | null
export type SettingKind = 'boolean' | 'integer' | 'number' | 'string' | 'credential_ref'
export interface SettingField {
  type: SettingKind
  label: string
  description: string
  apply: 'live' | 'restart'
  min: number | null
  max: number | null
  min_length: number | null
  max_length: number | null
}

export interface ModuleRevision {
  module_id: string
  revision: number
  effective_revision: number | null
  restart_required: boolean
}

export interface ModuleSettings extends ModuleRevision {
  fields: Record<string, SettingField>
  stored: Record<string, SettingValue>
  effective: Record<string, SettingValue> | null
}

export interface ViewBounds { x: number; y: number; width: number; height: number }

export const moduleChannels = {
  views: 'modules:views',
  adminConnect: 'modules:admin-connect',
  adminDisconnect: 'modules:admin-disconnect',
  adminExpired: 'modules:admin-expired',
  settings: 'modules:settings',
  detail: 'modules:detail',
  save: 'modules:save',
  showView: 'modules:show-view',
  resizeView: 'modules:resize-view',
  closeView: 'modules:close-view',
} as const

export interface ModuleBridge {
  views(): Promise<Result<CloudModule[]>>
  adminConnect(token: string, expectedOrigin: string): Promise<Result<Identity>>
  adminDisconnect(): Promise<void>
  onAdminExpired(listener: () => void): () => void
  settings(): Promise<Result<ModuleRevision[]>>
  detail(id: string): Promise<Result<ModuleSettings>>
  save(id: string, revision: number, values: Record<string, SettingValue>): Promise<Result<ModuleSettings>>
  showView(id: string, bounds: ViewBounds): Promise<boolean>
  resizeView(bounds: ViewBounds): Promise<void>
  closeView(): Promise<void>
}
