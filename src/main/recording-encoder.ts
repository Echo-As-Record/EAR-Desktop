import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import { sampleRate } from '../shared/recording.js'

const run = promisify(execFile)

export function supportsMicrophone(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'win32'
}

export function windowsEncoder(): string | undefined {
  const configured = process.env.EAR_DESKTOP_FFMPEG_PATH?.trim()
  const appEncoder = join(import.meta.dirname, '../../tools/ffmpeg/ffmpeg.exe')
  const candidates = configured ? [configured] : [appEncoder, ...(process.env.PATH ?? '').split(delimiter)
    .map(directory => directory.trim().replace(/^"|"$/g, ''))
    .filter(isAbsolute)
    .map(directory => join(directory, 'ffmpeg.exe'))]

  return candidates.find(file => isAbsolute(file) && statSync(file, { throwIfNoEntry: false })?.isFile())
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
