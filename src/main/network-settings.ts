import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { NetworkMode, NetworkSettings, Result } from '../shared/ear.js'
import { connectionOrigin, defaultSshTunnelOrigin, loopbackHttpOrigin, sshTunnelOrigin } from './ear-api.js'

type State = Pick<NetworkSettings, 'mode' | 'sshUrl' | 'domainUrl'> & { corrupted: boolean }

function plainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function networkMode(value: unknown): value is NetworkMode {
  return value === 'earlink' || value === 'earlink_cloud' || value === 'ssh' || value === 'domain'
}

function missingFile(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

export class NetworkSettingsStore {
  private state: State
  private revision = 1
  private tunnelOrigin: string | null = null
  private tunnelGatewayId: string | null = null

  constructor(private readonly file: string, private readonly bakedOrigin: string | null) {
    this.state = this.load()
  }

  private defaultState(corrupted: boolean): State {
    return {
      mode: !corrupted && this.bakedOrigin ? 'domain' : 'earlink',
      sshUrl: defaultSshTunnelOrigin,
      domainUrl: this.bakedOrigin ?? '',
      corrupted,
    }
  }

  private load(): State {
    try {
      const input: unknown = JSON.parse(readFileSync(this.file, 'utf8'))
      if (plainObject(input) && networkMode(input.mode) &&
          typeof input.sshUrl === 'string' && typeof input.domainUrl === 'string') {
        const { mode } = input
        const sshUrl = input.sshUrl === '' && mode !== 'ssh' ? '' : sshTunnelOrigin(input.sshUrl)
        const domainUrl = input.domainUrl === '' && mode !== 'domain' ? '' : connectionOrigin(input.domainUrl)
        if (sshUrl !== null && domainUrl !== null) return { mode, sshUrl, domainUrl, corrupted: false }
      }
    } catch (error) {
      return this.defaultState(!missingFile(error))
    }
    return this.defaultState(true)
  }

  setTunnelOrigin(origin: string | null, gatewayId: string | null = null): NetworkSettings | null {
    const normalizedOrigin = origin === null ? null : loopbackHttpOrigin(origin)
    const normalizedGateway = normalizedOrigin !== null && typeof gatewayId === 'string' && /^[a-f0-9]{64}$/.test(gatewayId)
      ? gatewayId : null
    if (normalizedOrigin === this.tunnelOrigin && normalizedGateway === this.tunnelGatewayId) return null
    this.tunnelOrigin = normalizedOrigin
    this.tunnelGatewayId = normalizedGateway
    this.revision++
    return this.current()
  }

  current(): NetworkSettings {
    const { mode, sshUrl, domainUrl, corrupted } = this.state
    return {
      revision: this.revision,
      mode,
      sshUrl,
      domainUrl,
      activeOrigin: mode === 'ssh' ? sshUrl
        : mode === 'domain' ? domainUrl
          : mode === 'earlink_cloud' ? this.tunnelOrigin
            : null,
      ...(mode === 'earlink_cloud' && this.tunnelGatewayId ? { activeGatewayId: this.tunnelGatewayId } : {}),
      defaultMode: this.bakedOrigin ? 'domain' : 'earlink',
      bakedOrigin: this.bakedOrigin,
      ...(corrupted ? { corrupted: true } : {}),
    }
  }

  save(input: unknown): Result<NetworkSettings> {
    if (!plainObject(input)) return { ok: false, error: 'invalid_input' }
    if (input.reset === true) {
      try {
        unlinkSync(this.file)
      } catch (error) {
        if (!missingFile(error)) return { ok: false, error: 'server' }
      }
      this.revision++
      this.state = this.defaultState(false)
      return { ok: true, value: this.current() }
    }

    const { mode, sshUrl, domainUrl } = input
    if (!networkMode(mode)) return { ok: false, error: 'invalid_input' }

    let nextSsh: string | null = this.state.sshUrl
    if (sshUrl !== undefined) {
      if (typeof sshUrl !== 'string') return { ok: false, error: 'invalid_input' }
      const trimmed = sshUrl.trim()
      nextSsh = mode !== 'ssh' && trimmed === '' ? defaultSshTunnelOrigin : sshTunnelOrigin(trimmed)
    }

    let nextDomain: string | null = this.state.domainUrl
    if (domainUrl !== undefined) {
      if (typeof domainUrl !== 'string') return { ok: false, error: 'invalid_input' }
      const trimmed = domainUrl.trim()
      nextDomain = mode !== 'domain' && trimmed === '' ? '' : connectionOrigin(trimmed)
    }

    if (nextSsh === null || nextDomain === null ||
        (mode === 'ssh' && !sshTunnelOrigin(nextSsh)) ||
        (mode === 'domain' && !connectionOrigin(nextDomain))) {
      return { ok: false, error: 'invalid_input' }
    }

    const next = { mode, sshUrl: nextSsh, domainUrl: nextDomain }
    const temp = `${this.file}.${randomUUID()}.tmp`
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temp, this.file)
    } catch {
      try { unlinkSync(temp) } catch { /* The write or rename failed. */ }
      return { ok: false, error: 'server' }
    }

    this.revision++
    this.state = { ...next, corrupted: false }
    return { ok: true, value: this.current() }
  }
}
