import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { win32 } from 'node:path'
import { promisify } from 'node:util'
import { sampleRate } from '../shared/recording.js'

const run = promisify(execFile)

export function supportsMicrophone(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'win32'
}

export function isWindowsQualifiedPath(value: string): boolean {
  if (/^[\\/]{2}[.?][\\/]/.test(value)) return false
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/?*<>|.\s][^\\/?*<>|]*\\[^\\/?*<>|\s]+(?:\\|$)/.test(value)
}

function isFile(file: string): boolean {
  try {
    return statSync(file, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

export function resolveWindowsEncoder(options?: { env?: NodeJS.ProcessEnv; resourcesPath?: string | null }): string | undefined {
  const env = options?.env ?? process.env
  const configured = env.EAR_DESKTOP_FFMPEG_PATH?.trim()
  if (configured) return isWindowsQualifiedPath(configured) && isFile(configured) ? configured : undefined

  const resources = options?.resourcesPath
  if (resources && isWindowsQualifiedPath(resources)) {
    const bundled = win32.join(resources, 'ffmpeg', 'ffmpeg.exe')
    if (isFile(bundled)) return bundled
  }

  return (env.PATH ?? '').split(win32.delimiter)
    .map(directory => directory.trim().replace(/^"|"$/g, ''))
    .filter(isWindowsQualifiedPath)
    .map(directory => win32.join(directory, 'ffmpeg.exe'))
    .find(isFile)
}

export function windowsEncoder(): string | undefined {
  return resolveWindowsEncoder({ env: process.env, resourcesPath: process.versions.electron ? process.resourcesPath : null })
}

export function recordingEncoder() {
  if (process.platform === 'darwin') {
    return (input: string, output: string) => run('/usr/bin/afconvert',
      ['-f', 'm4af', '-d', 'aac', '-c', '1', '-b', '32000', input, output], { timeout: 90_000 })
  }
  if (process.platform !== 'win32') return undefined
  const encoder = windowsEncoder()
  if (!encoder) return undefined
  return (input: string, output: string) => run(encoder, [
    '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
    '-i', input, '-vn', '-c:a', 'aac', '-ac', '1', '-ar', String(sampleRate),
    '-b:a', '32000', '-movflags', '+faststart', output,
  ], { timeout: 90_000, windowsHide: true })
}
