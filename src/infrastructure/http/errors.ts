import type { ErrorCode } from '../../contracts/errors'
import type { AppMissing } from '../../contracts/apps'

export class ApiError extends Error {
  status?: number
  retryAfterMs?: number
  // Internal to the host. Neither an untrusted problem document nor a prompt
  // from an unrelated method may be forwarded directly to the renderer.
  problem?: string
  permission?: AppMissing
  // Retrying an idempotent PUT is independent of eligibility for offline login.
  retryableUpload = false
  constructor(
    message: string,
    readonly unauthorized = false,
    readonly code: ErrorCode = unauthorized ? 'session' : 'api',
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export class InstanceMismatch extends ApiError {
  constructor(message: string) {
    super(message, false, 'instance-mismatch')
  }
}
