import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

if (process.platform === 'darwin') {
  const root = resolve(import.meta.dirname, '..')
  const source = join(root, 'tools', 'meeting-detection')
  const output = join(root, 'dist', 'main')
  const scratch = mkdtempSync(join(tmpdir(), 'ear-meeting-swift-'))
  const test = process.argv[2] === '--test'
  const arch = process.arch === 'x64' ? 'x86_64' : process.arch
  const helper = join(scratch, 'ear-meeting-probe')
  try {
    execFileSync('/usr/bin/xcrun', ['--sdk', 'macosx', 'swiftc', '-O', '-target', arch + '-apple-macos14.2',
      '-module-cache-path', join(scratch, 'modules'), '-o', helper, join(source, 'MeetingMarkers.swift'),
      join(source, test ? 'MeetingMarkersTests.swift' : 'main.swift')], { stdio: 'inherit' })
    if (test) {
      execFileSync(helper, [], { stdio: 'inherit' })
    } else {
      mkdirSync(output, { recursive: true })
      copyFileSync(helper, join(output, 'ear-meeting-probe'))
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}
