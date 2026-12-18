import type { ImportForm } from '../../contracts/desktop'

export function validCredentials(username: unknown, password: unknown) {
  return (
    typeof username === 'string' &&
    /^[a-z0-9][a-z0-9_-]{2,31}$/i.test(username) &&
    typeof password === 'string' &&
    password.length <= 256 &&
    !password.includes('\0') &&
    [...password].length >= 8 &&
    [...password].length <= 128
  )
}

export function validForm(input: unknown): input is ImportForm {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const { startedAt, timezone, note, voiceRecorder } = input as Partial<ImportForm>
  return (
    Object.keys(input).length === 4 &&
    typeof startedAt === 'string' &&
    startedAt.length <= 35 &&
    Number.isFinite(Date.parse(startedAt)) &&
    (timezone === null || (typeof timezone === 'string' && timezone.length <= 255)) &&
    typeof voiceRecorder === 'boolean' &&
    typeof note === 'string' &&
    note.length <= 8192 &&
    [...note].length <= 4096 &&
    !note.includes('\0')
  )
}
