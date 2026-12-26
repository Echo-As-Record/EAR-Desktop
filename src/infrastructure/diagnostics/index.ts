import type { DatabaseSync } from 'node:sqlite'
import type { DesktopBridge } from '../../contracts/desktop'
import { errorCodes, type ErrorCode } from '../../contracts/errors'

const operations = [
  'startup',
  'connect',
  'discover',
  'configure',
  'register',
  'refresh',
  'login',
  'logout',
  'select',
  'save',
  'upload',
  'transfers',
  'setPolicy',
  'control',
  'remoteList',
  'remoteDetail',
  'download',
  'cancelDownload',
  'appsList',
  'appGrants',
  'appRemove',
  'appOpen',
  'appChange',
  'appCall',
  'appDraft',
  'appClose',
  'retention',
  'audit',
  'rename',
  'remove',
  'claim',
  'configureCollectors',
  'micBegin',
  'micWrite',
  'micStop',
  'state',
] as const satisfies readonly ('startup' | 'retention' | keyof DesktopBridge)[]
const week = 7 * 24 * 60 * 60 * 1000

// Only local, enumerated events. Do not accept arbitrary messages or request payloads.
export class Diagnostics {
  constructor(private readonly db: DatabaseSync) {
    this.trim()
  }

  private trim() {
    this.db
      .prepare(
        `DELETE FROM diagnostics WHERE at_ms < ? OR sequence IN
      (SELECT sequence FROM diagnostics ORDER BY sequence DESC LIMIT -1 OFFSET 250)`,
      )
      .run(Date.now() - week)
  }

  record(operation: string, code: ErrorCode) {
    if (!operations.some((key) => key === operation) || !errorCodes.includes(code)) return
    try {
      this.db
        .prepare('INSERT INTO diagnostics(at_ms,operation,code) VALUES(?,?,?)')
        .run(Date.now(), operation, code)
      this.trim()
    } catch {
      // Storage failures must not replace the original error or expose it via console.
    }
  }
}
