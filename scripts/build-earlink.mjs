import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const tools = join(root, 'tools', 'earlink')
const windows = process.platform === 'win32' && process.arch === 'x64'
const mac = process.platform === 'darwin' && process.arch === 'arm64'
if (!windows && !mac) throw new Error('Build the EarLink helper on macOS arm64 or Windows x64.')

const python = windows ? join(tools, '.venv', 'Scripts', 'python.exe') : join(tools, '.venv', 'bin', 'python')
const output = join(root, 'release', 'earlink', `${process.platform}-${process.arch}`)
mkdirSync(output, { recursive: true })
execFileSync(python, [
  '-m', 'PyInstaller', '--noconfirm', '--onedir', '--name', 'earlink-desktop',
  '--collect-binaries', 'iroh', '--copy-metadata', 'keyring',
  '--hidden-import', windows ? 'keyring.backends.Windows' : 'keyring.backends.macOS',
  '--distpath', output, '--workpath', join(output, 'build'), '--specpath', output,
  join(tools, 'earlink_desktop.py'),
], { cwd: root, stdio: 'inherit' })
