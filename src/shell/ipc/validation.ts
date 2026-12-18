import type { ImportForm, Registration } from '../../contracts/desktop'

export function validRegistration(input: unknown): input is Registration {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const { username, password, displayName } = input as Partial<Registration>
  return (
    Object.keys(input).every((key) => ['username', 'password', 'displayName'].includes(key)) &&
    validCredentials(username, password) &&
    (displayName === undefined ||
      (typeof displayName === 'string' &&
        displayName.trim().length > 0 &&
        [...displayName.trim()].length <= 64 &&
        !/\p{Cc}/u.test(displayName)))
  )
}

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
