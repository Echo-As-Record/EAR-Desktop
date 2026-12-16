import { createHash } from 'node:crypto'
import type { EarSession } from './ear-api.js'
import { readPrivateJson, writePrivateJson } from './saved-session.js'

const accountKey = (scopeKey: string, account: string) =>
  createHash('sha256').update(JSON.stringify([scopeKey, account])).digest('hex')

export class BootstrapMarkerStore {
  constructor(private readonly filePath: string) {}

  private accounts(): [string, number][] {
    try {
      const data = readPrivateJson(this.filePath) as { version?: number; accounts?: Record<string, number> } | null
      if (data?.version === 1 && data.accounts && typeof data.accounts === 'object' && !Array.isArray(data.accounts)) {
        return Object.entries(data.accounts).filter(([key, value]) => /^[0-9a-f]{64}$/.test(key) && Number.isFinite(value))
      }
    } catch { /* a missing marker does not bypass the server revision check */ }
    return []
  }

  has(scopeKey: string, account: string): boolean {
    const key = accountKey(scopeKey, account)
    return this.accounts().some(([id]) => id === key)
  }

  mark(scopeKey: string, account: string): void {
    const key = accountKey(scopeKey, account)
    const entries = this.accounts().filter(([id]) => id !== key).sort((a, b) => b[1] - a[1]).slice(0, 127)
    entries.push([key, Date.now()])
    try { writePrivateJson(this.filePath, { version: 1, accounts: Object.fromEntries(entries) }) }
    catch { /* module discovery still works if a marker cannot be written */ }
  }
}

const order = ['raw_materials', 'recording_upload', 'location_upload', 'sequential_records', 'activity_notes']
const DEFAULT_ACTIVITY_WINDOW_START = '1970-01-01T00:00:00Z'
const DEFAULT_ACTIVITY_WINDOW_END = '2099-12-31T23:59:59Z'

function priority(id: string): number {
  const index = order.indexOf(id)
  return index === -1 ? order.length : index
}

export async function bootstrapAccountControls(
  api: Pick<EarSession, 'account' | 'controls' | 'saveControl'> & Partial<Pick<EarSession, 'control'>>,
  store: BootstrapMarkerStore, scopeKey: string | null,
): Promise<{ bootstrapped: boolean; enabled: string[] }> {
  const account = api.account
  const skipped = { bootstrapped: false, enabled: [] }
  if (!account || !scopeKey || store.has(scopeKey, account)) return skipped

  const res = await api.controls('account')
  if (!res.ok) {
    if (res.error === 'not_found' || res.error === 'forbidden') store.mark(scopeKey, account)
    return skipped
  }
  const switchable = res.value.filter(item => !item.owner)
  if (!switchable.length || !switchable.every(item => !item.enabled && item.revision === 1)) {
    store.mark(scopeKey, account)
    return skipped
  }

  const enabled: string[] = []
  let hadConflict = false
  let hadRetryableOrUnknownFailure = false
  for (const item of switchable.sort((a, b) => priority(a.id) - priority(b.id))) {
    const saved = await api.saveControl('account', item.id, { enabled: true, revision: item.revision })
    if (saved.ok && saved.value.enabled) {
      enabled.push(item.id)
      continue
    }
    if (!saved.ok && saved.error === 'conflict') {
      hadConflict = true
      break
    }
    if (!saved.ok && (saved.error === 'forbidden' || saved.error === 'not_found')) continue
    hadRetryableOrUnknownFailure = true
  }

  if (
    !hadConflict &&
    enabled.includes('activity_notes') &&
    typeof api.control === 'function' &&
    res.value.some(item => item.id === 'activity' && item.owner === 'activity_notes' && item.hasFields)
  ) {
    const detail = await api.control('account', 'activity')
    if (detail.ok) {
      const current = detail.value
      const needsModelCalls = current.fields.allow_model_calls?.type === 'boolean' && current.values.allow_model_calls === false
      const needsStart = current.fields.window_start?.type === 'string' && !current.values.window_start
      const needsEnd = current.fields.window_end?.type === 'string' && !current.values.window_end
      if (current.enabled && (needsModelCalls || needsStart || needsEnd)) {
        const nextValues = {
          ...current.values,
          ...(needsModelCalls ? { allow_model_calls: true } : {}),
          ...(needsStart ? { window_start: DEFAULT_ACTIVITY_WINDOW_START } : {}),
          ...(needsEnd ? { window_end: DEFAULT_ACTIVITY_WINDOW_END } : {}),
        }
        const savedActivity = await api.saveControl('account', 'activity', {
          enabled: current.enabled,
          revision: current.revision,
          values: nextValues,
        })
        if (savedActivity.ok) {
          enabled.push('activity')
        } else if (savedActivity.error === 'conflict') {
          hadConflict = true
        } else if (!['forbidden', 'not_found', 'invalid_input'].includes(savedActivity.error)) {
          hadRetryableOrUnknownFailure = true
        }
      }
    } else if (!['forbidden', 'not_found'].includes(detail.error)) {
      hadRetryableOrUnknownFailure = true
    }
  }

  if (enabled.length || hadConflict || !hadRetryableOrUnknownFailure) store.mark(scopeKey, account)
  return { bootstrapped: enabled.length > 0, enabled }
}
