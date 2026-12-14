import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { McpCheck, McpConfig } from '../shared/mcp.js'

export function executablePath(resources: string, appRoot: string, packaged: boolean) {
  const name = process.platform === 'win32' ? 'ear-mcp.exe' : 'ear-mcp'
  return packaged ? join(resources, 'mcp', name)
    : join(appRoot, 'release', 'mcp', process.platform + '-' + process.arch, 'ear-mcp', name)
}

export function configuration(executable: string, origin: string | null): McpConfig | null {
  if (!origin || !existsSync(executable)) return null
  const codex = [
    '[mcp_servers.ear]',
    'command = ' + JSON.stringify(executable),
    'env_vars = ["EAR_API_TOKEN"]',
    '[mcp_servers.ear.env]',
    'EAR_API_URL = ' + JSON.stringify(origin),
  ].join('\n')
  const claude = JSON.stringify({ mcpServers: { ear: {
    type: 'stdio', command: executable, args: [], env: { EAR_API_URL: origin, EAR_API_TOKEN: '${EAR_API_TOKEN}' },
  } } }, null, 2)
  return { executable, origin, codex, claude }
}

function probeEnvironment(origin: string, token: string) {
  const env: NodeJS.ProcessEnv = { EAR_API_URL: origin, EAR_API_TOKEN: token }
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'USERPROFILE', 'HOME']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

// The bridge accepts no command, URL, arguments, tool name or token from the renderer.
export async function probeMcp(executable: string, origin: string, token: string, signal: AbortSignal): Promise<McpCheck> {
  if (signal.aborted || !existsSync(executable)) return 'unavailable'
  return new Promise(resolve => {
    const processHandle = spawn(executable, [], {
      cwd: dirname(executable), env: probeEnvironment(origin, token), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    })
    let ended = false
    let expected = 1
    let buffer = ''
    const timer = setTimeout(() => finish('failed'), 40000)
    const abort = () => finish('not_signed_in')
    function finish(status: McpCheck) {
      if (ended) return
      ended = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      processHandle.stdin.end()
      processHandle.kill()
      resolve(status)
    }
    signal.addEventListener('abort', abort, { once: true })
    processHandle.once('error', () => finish('failed'))
    processHandle.once('close', () => finish('failed'))
    processHandle.stdin.on('error', () => finish('failed'))
    processHandle.stdout.on('error', () => finish('failed'))
    function send(method: string, params: object, id?: number) {
      processHandle.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    }
    const end = new Date()
    const query = {
      start: new Date(end.getTime() - 86400000).toISOString(), end: end.toISOString(), limit: 1,
    }
    const cursors = new Set<string>()
    function receive(line: string) {
      const message = JSON.parse(line)
      if (message.jsonrpc !== '2.0') return finish('failed')
      if (message.id === undefined && typeof message.method === 'string') return
      if (message.id !== expected || !message.result) return finish('failed')
      const result = message.result
      if (expected === 1) {
        if (!result.capabilities?.tools) return finish('failed')
        send('notifications/initialized', {})
        send('tools/list', {}, ++expected)
        return
      }
      if (expected === 2) {
        if (!Array.isArray(result.tools) || !result.tools.some((item: { name: string }) => item.name === 'find_evidence')) return finish('failed')
        send('tools/call', { name: 'find_evidence', arguments: query }, ++expected)
        return
      }
      if (result.isError) {
        const error = result.content?.[0]?.text
        return finish(typeof error === 'string' && /HTTP (401|403)\b|EAR_API_TOKEN/.test(error) ? 'denied' : 'failed')
      }
      const data = result.structuredContent ?? JSON.parse(result.content[0].text)
      if (!Array.isArray(data.items) || data.items.length > 1) return finish('failed')
      if (data.items.length) {
        const id = data.items[0]?.transcript_segment_id
        return finish(typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) ? 'found' : 'failed')
      }
      const cursor = data.next_cursor
      if (cursor === null) return finish('empty')
      if (typeof cursor !== 'string' || !cursor || cursor.length > 8192 || cursors.has(cursor)) return finish('failed')
      if (cursors.size >= 3) return finish('more')
      cursors.add(cursor)
      send('tools/call', { name: 'find_evidence', arguments: { ...query, cursor } }, ++expected)
    }
    processHandle.stdout.setEncoding('utf8')
    processHandle.stdout.on('data', (data: string) => {
      if (ended) return
      buffer += data
      if (buffer.length > 1024 * 1024) return finish('failed')
      const lines = buffer.split('\n')
      buffer = lines.pop()!
      try {
        for (const line of lines) if (line.trim() && !ended) receive(line)
      } catch { finish('failed') }
    })
    send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ear-desktop', version: '1' } }, 1)
  })
}
