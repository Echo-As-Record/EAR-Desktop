import type { ErrorCode } from '../../contracts/errors'

export class ApiError extends Error {
  status?: number
  retryAfterMs?: number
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
