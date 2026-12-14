import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

const root = resolve(import.meta.dirname, '..')
const project = resolve(process.env.EAR_MCP_PROJECT || join(root, '..', 'Echo-As-Record'))
if (!existsSync(join(project, 'modules/core/api/src/ear_api/mcp.py')) || !existsSync(join(project, 'uv.lock'))) {
  throw Error('Set EAR_MCP_PROJECT to a trusted EAR source checkout with uv.lock.')
}
const out = join(root, 'release', 'mcp', process.platform + '-' + process.arch)
mkdirSync(out, { recursive: true })
execFileSync('uv', ['run', '--project', project, '--isolated', '--frozen', '--package', 'ear-api',
  '--with', 'pyinstaller==6.16.0', 'python', '-m', 'PyInstaller',
  '--noconfirm', '--onedir', '--name', 'ear-mcp', '--copy-metadata', 'mcp',
  '--collect-data', 'certifi', '--hidden-import', 'anyio._backends._asyncio',
  '--distpath', out, '--workpath', join(out, 'build'), '--specpath', out,
  join(root, 'tools', 'mcp-entry.py')], { cwd: root, stdio: 'inherit' })
