import type { ErrorCode, Failure } from '../../contracts/errors'
import { CredentialError } from '../../infrastructure/credentials'
import { ApiError, InstanceMismatch } from '../../infrastructure/http'
import { CopyError, StorageError } from '../../infrastructure/storage'
import { CaptureError } from '../../modules/capture'
import { SessionError } from '../../modules/identity'
import { TransferError, QueueError } from '../../modules/transfer'
import { LibraryError } from '../../modules/raw-data'
import { AppError } from '../../modules/apps'
import { AppDraftError } from '../../infrastructure/app-drafts'

export function failure(code: ErrorCode, error: string): Failure {
  return { ok: false, code, error }
}

export function publicFailure(error: unknown): Failure {
  if (error instanceof AppError) return failure(error.code, error.message)
  if (error instanceof AppDraftError)
    return failure('secure-storage', '无法安全读写本机草稿，请检查系统安全存储。')
  if (error instanceof LibraryError) return failure('invalid-input', error.message)
  if (error instanceof InstanceMismatch) return failure('instance-mismatch', error.message)
  if (error instanceof ApiError || error instanceof CopyError)
    return failure(error.code, error.message)
  if (error instanceof CredentialError) return failure('secure-storage', error.message)
  if (error instanceof SessionError) return failure('session', error.message)
  if (error instanceof CaptureError) return failure('capture', error.message)
  if (error instanceof TransferError || error instanceof QueueError)
    return failure(error.code, error.message)
  if (error instanceof StorageError) return failure('storage', error.message)
  if (error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR') {
    if ('errcode' in error && error.errcode === 13)
      return failure('storage-full', '本地存储空间不足，操作未完成。')
    return failure('storage-io', '无法访问本地数据库。')
  }
  return failure('internal', '操作未完成，请检查本地文件和存储空间。')
}
