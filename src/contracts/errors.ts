export const errorCodes = [
  'denied',
  'busy',
  'closed',
  'invalid-input',
  'invalid-credentials',
  'session',
  'instance-mismatch',
  'network',
  'timeout',
  'rate-limit',
  'conflict',
  'api',
  'capture',
  'transfer',
  'integrity',
  'storage',
  'storage-full',
  'copy-incomplete',
  'storage-io',
  'secure-storage',
  'paused',
  'internal',
] as const

export type ErrorCode = (typeof errorCodes)[number]
export type Failure = { ok: false; code: ErrorCode; error: string }
