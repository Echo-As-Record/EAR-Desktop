import type { DatabaseSync } from 'node:sqlite'
import type { Account, CollectorSettings, Policy } from '../../contracts/desktop'
import { transaction } from '../storage/database'
import { validateSettings } from '../../modules/capture'
import { scope, StorageError, uuidPattern } from '../storage/identity'

export type Retention = null | 7 | 30 | 90
export type InstanceBinding = { origin: string; instanceId: string; protocol: 'dev0-1' | 'dev0-2' }

export function httpsOrigin(input: string) {
  // Do not silently strip credentials, query strings, or paths when normalizing.
  if (
    typeof input === 'string' &&
    input.length <= 2048 &&
    !/\p{Cc}/u.test(input) &&
    /^https:\/\/[^\s@/?#\\%]+\/?$/i.test(input) &&
    URL.canParse(input)
  ) {
    return new URL(input).origin
  }
  throw new StorageError('服务地址必须是无凭据、无路径的 HTTPS 来源。')
}

function accountKey(account: Account) {
  if (!account || typeof account.instanceId !== 'string') throw new StorageError('账号信息无效。')
  return `account:${scope(account)}`
}

function collectorKey(account: Account, collectorId: string) {
  if (
    typeof collectorId !== 'string' ||
    !/^[a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*$/.test(collectorId) ||
    collectorId.length > 128
  )
    throw new StorageError('采集器标识无效。')
  return `${accountKey(account)}:collector:${collectorId}`
}

function flag(enabled: boolean) {
  if (typeof enabled !== 'boolean') throw new StorageError('开关值无效。')
  return enabled ? 'on' : 'off'
}

// Only expose typed settings. No generic public key/value store or credentials.
export class Settings {
  constructor(private readonly db: DatabaseSync) {}

  private read(domain: string, name: string) {
    const row = this.db
      .prepare(
        `SELECT CASE WHEN instr(value, char(0)) = 0 THEN value END AS value
      FROM settings WHERE scope = ? AND name = ?`,
      )
      .get(domain, name)
    if (!row) return undefined
    if (typeof row.value !== 'string') throw new StorageError('设置已损坏，操作已暂停。')
    return row.value
  }

  private write(domain: string, name: string, value: string) {
    this.db
      .prepare(
        `INSERT INTO settings(scope,name,value) VALUES (?,?,?)
      ON CONFLICT(scope,name) DO UPDATE SET value=excluded.value`,
      )
      .run(domain, name, value)
  }

  get paused() {
    const value = this.read('global', 'paused')
    return value !== undefined && value !== 'off'
  }

  // A profile stores only one encrypted login. Unrecognized flags must fail closed.
  get requiresOnline() {
    const value = this.read('global', 'session-online-required')
    return value !== undefined && value !== 'off'
  }
  set requiresOnline(value: boolean) {
    this.write('global', 'session-online-required', flag(value))
  }

  collectors(): CollectorSettings {
    const raw = this.read('global', 'collectors')
    if (raw === undefined)
      return { 'file-import': { enabled: true }, microphone: { enabled: true, segmentMinutes: 30 } }
    try {
      return validateSettings(JSON.parse(raw))
    } catch {
      return {
        'file-import': { enabled: false },
        microphone: { enabled: false, segmentMinutes: 30 },
      }
    }
  }
  setCollectors(input: CollectorSettings) {
    this.write('global', 'collectors', JSON.stringify(validateSettings(input)))
  }

  set paused(enabled: boolean) {
    this.write('global', 'paused', flag(enabled))
  }

  instance(input: string): InstanceBinding | null {
    const origin = httpsOrigin(input)
    const binding = this.read(`instance:${origin}`, 'binding')
    if (binding === undefined) return null
    const [instanceId, protocol] = binding.split(':')
    if (
      !instanceId ||
      !uuidPattern.test(instanceId) ||
      (protocol !== 'dev0-1' && protocol !== 'dev0-2') ||
      binding !== `${instanceId}:${protocol}`
    )
      throw new StorageError('本地服务绑定无效，请重新核对实例。')
    return { origin, instanceId, protocol }
  }

  // Bootstrapping a known target must never overwrite an existing identity.
  ensureInstance(input: string, instanceId: string, protocol: InstanceBinding['protocol']) {
    const origin = httpsOrigin(input)
    if (
      typeof instanceId !== 'string' ||
      !uuidPattern.test(instanceId) ||
      (protocol !== 'dev0-1' && protocol !== 'dev0-2')
    )
      throw new StorageError('实例标识或协议版本无效。')
    // A second host claiming a known UUID must not inherit local data or credentials.
    const alias = this.db
      .prepare(`SELECT 1 FROM settings WHERE name='binding' AND scope<>? AND value IN (?,?)`)
      .get(`instance:${origin}`, `${instanceId}:dev0-1`, `${instanceId}:dev0-2`)
    if (alias) throw new StorageError('该实例已绑定其他服务地址，无法自动迁移。')
    this.db
      .prepare(
        `INSERT INTO settings(scope,name,value) VALUES (?,'binding',?)
      ON CONFLICT(scope,name) DO NOTHING`,
      )
      .run(`instance:${origin}`, `${instanceId}:${protocol}`)
    const current = this.instance(origin)
    if (current?.instanceId !== instanceId)
      throw new StorageError('已有服务绑定不匹配，未修改设置。')
    return current
  }

  // A matching /info can raise a binding's floor, never silently lower it.
  upgradeInstance(input: string, instanceId: string) {
    const current = this.instance(input)
    if (!current || current.instanceId !== instanceId)
      throw new StorageError('目标身份不符，未更新协议。')
    if (current.protocol === 'dev0-1')
      this.write(`instance:${current.origin}`, 'binding', `${instanceId}:dev0-2`)
  }

  selectedInstance(fallback: InstanceBinding) {
    const origin = this.read('global', 'active-origin')
    if (origin === undefined) return fallback
    const binding = this.instance(origin)
    if (!binding) throw new StorageError('找不到已确认的服务器身份。')
    return binding
  }

  selectInstance(
    origin: string,
    instanceId: string,
    protocol: InstanceBinding['protocol'] = 'dev0-1',
  ) {
    const binding = this.ensureInstance(origin, instanceId, protocol)
    if (binding.protocol !== protocol) throw new StorageError('协议版本不匹配，请重新核对。')
    this.write('global', 'active-origin', binding.origin)
    return binding
  }

  retention(account: Account): Retention {
    const value = this.read(accountKey(account), 'retention')
    if (value === '7') return 7
    if (value === '30') return 30
    if (value === '90') return 90
    return null
  }

  setRetention(account: Account, days: Retention) {
    if (days !== null && days !== 7 && days !== 30 && days !== 90)
      throw new StorageError('本地保留期限无效。')
    this.write(accountKey(account), 'retention', days === null ? 'forever' : String(days))
  }

  autoUpload(account: Account, collectorId: string) {
    return this.read(collectorKey(account, collectorId), 'auto_upload') === 'on'
  }

  setAutoUpload(account: Account, collectorId: string, enabled: boolean) {
    this.write(collectorKey(account, collectorId), 'auto_upload', flag(enabled))
  }

  transferPolicy(account: Account): Policy {
    return {
      paused: this.paused,
      retention: this.retention(account),
      auto: {
        'file-import': this.autoUpload(account, 'file-import'),
        microphone: this.autoUpload(account, 'microphone'),
      },
    }
  }

  setTransferPolicy(account: Account, policy: Policy) {
    transaction(this.db, () => {
      this.paused = policy.paused
      this.setRetention(account, policy.retention)
      this.setAutoUpload(account, 'file-import', policy.auto['file-import'])
      this.setAutoUpload(account, 'microphone', policy.auto.microphone)
    })
  }
}
