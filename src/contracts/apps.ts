// Only the validated dated-list profile crosses the preload bridge. No service
// addresses, credentials or renderer-supplied routes are part of the public API.
export const appPermissions = [
  'records.read',
  'raw_data.read_metadata',
  'raw_data.read_content',
  'model.invoke',
  'data.egress',
  'background.run',
] as const
export type AppPermission = (typeof appPermissions)[number]
export type AppSlot = 'index' | 'load' | 'save' | 'delete' | 'generate'
export type AppAction = 'edit' | 'discard' | 'save' | 'delete' | 'generate'
export type AppScope = { id: string; target: string; purpose: string; categories: string[] }
export type AppNeeds = { permissions: AppPermission[]; scope_ids: string[] }
export type AppExport = {
  service: string
  version: string
  methods: string[]
  slots: Record<string, AppSlot>
  needs: Record<string, AppNeeds>
}
export type AppGrant = {
  id: string
  role: 'app'
  policy_revision: string
  enabled: boolean
  granted_permissions: AppPermission[]
  granted_scopes: AppScope[]
}
export type AppSummary = AppGrant & {
  app_revision: string
  name: string
  version: string
  description: string | null
  egress_scopes: AppScope[]
}
export type AppModule = AppSummary & {
  requested_permissions: AppPermission[]
  ui: Record<string, { schema_version: number; requires: string[] }>
  exports: AppExport[]
}
export type AppMissing = {
  app_id: string
  app_revision: string
  policy_revision: string
  service: string
  method: string
  missing_permissions: AppPermission[]
  missing_scope_ids: string[]
}
export type AppPolicy = {
  enabled: boolean
  base_policy_revision: string
  granted_permissions: AppPermission[]
  granted_scope_ids: string[]
}
export type AppCall = {
  app_id: string
  app_revision: string
  service: string
  version: string
  method: string
  arguments: Record<string, unknown>
}
export type AppField = {
  name: string
  label: string
  multiline: boolean
  required: boolean
  maxChars: number
  format: 'plain' | 'markdown'
  role: 'title' | 'body'
}
export type AppCondition =
  | { flag: string; is: boolean }
  | { path: string; op: 'empty' }
  | { path: string; op: 'eq'; value: string | number | boolean | null }
export type PageAction = {
  intent: AppAction
  label: string
  priority: 'primary' | 'secondary'
  destructive: boolean
  when: AppCondition[]
}
export type AppPage = {
  readonly: boolean
  id: string
  title: string
  section: string
  dateLabel: string
  key: string
  fields: AppField[]
  operations: ('add' | 'remove' | 'move')[]
  actions: PageAction[]
}
export type AppView = { ticket: string; app: AppSummary; page: AppPage }
export type AppRow = Record<string, string>
export type AppDocument = { id: string; revision: string; list: AppRow[] }
export type AppGeneration = { status: 'idle' | 'running' | 'failed'; reason?: string }
export type AppRequest = {
  userInitiated?: boolean
  slot: AppSlot
  date: string
  timezone?: string
  id?: string | null
  baseRevision?: string | null
  list?: AppRow[]
  requestId?: string
}
export type AppResult =
  | { slot: 'index'; dates: string[] }
  | {
      slot: 'load'
      doc: AppDocument | null
      readonlyRows?: AppRow[] | null
      generation: AppGeneration
      readOnly: boolean
      conditions: Record<string, boolean>
    }
  | { slot: 'save'; doc: AppDocument }
  | { slot: 'delete' | 'generate' }
export type AppDraft = {
  id: string
  baseRevision: string | null
  list: AppRow[]
  original: AppRow[]
}
export type AppSnapshot = {
  draft: AppDraft | null
  pending: { request: AppRequest; time: number } | null
}
export type AppChange = 'add' | 'revoke'
