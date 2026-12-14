import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { existsSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import test from 'node:test'
import { configuration, executablePath, probeMcp } from '../dist/main/mcp.js'

const root = resolve(import.meta.dirname, '..')
const command = executablePath('', root, false)
const token = 's'.repeat(43)
test('MCP templates reference the account environment without persisting a credential', () => {
  const origin = 'https://ear.example.invalid'
  const config = configuration(process.execPath, origin)
  assert.equal(configuration(process.execPath, null), null)
  assert.equal(configuration(resolve(root, 'missing-ear-mcp'), origin), null)
  assert.ok(!JSON.stringify(config).includes(token))
  assert.match(config.codex, /env_vars = \["EAR_API_TOKEN"\]/)
  assert.ok(config.codex.includes(JSON.stringify(origin)))
  const entry = JSON.parse(config.claude).mcpServers.ear
  assert.equal(entry.command, process.execPath)
  assert.equal(entry.env.EAR_API_URL, origin)
  assert.equal(entry.env.EAR_API_TOKEN, '${EAR_API_TOKEN}')
})

test('real bundled MCP reads synthetic evidence, follows an empty page and distinguishes access errors',
  { skip: !existsSync(command) && process.env.npm_lifecycle_event !== 'test:mcp' && !process.env.EAR_REQUIRE_MCP, timeout: 60000 }, async t => {
    assert.ok(existsSync(command), 'Build the MCP executable before verification')
    let mode = 'page'
    const received = []
    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname !== '/v1/evidence' || req.method !== 'GET' || req.headers.authorization !== 'Bearer ' + token) {
        res.writeHead(401).end()
        return
      }
      received.push(Object.fromEntries(url.searchParams))
      if (mode === 'deny') return res.writeHead(403).end()
      if (mode === 'error') return res.writeHead(503).end()
      if (mode === 'abort') return
      const first = !url.searchParams.has('cursor')
      const items = first ? [] : [{ transcript_segment_id: randomUUID(), excerpt: 'Synthetic' }]
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        items, next_cursor: mode === 'page' && first ? 'synthetic+cursor' : null,
      }))
    })
    await new Promise((yes, no) => { server.once('error', no); server.listen(0, '127.0.0.1', yes) })
    t.after(() => { server.closeAllConnections(); server.close() })
    const origin = 'http://127.0.0.1:' + server.address().port
    const controller = new AbortController()
    const check = () => probeMcp(command, origin, token, controller.signal)
    assert.equal(await check(), 'found')
    assert.equal(received.length, 2)
    assert.equal(received[0].limit, '1')
    assert.deepEqual(received[1], { ...received[0], cursor: 'synthetic+cursor' })
    mode = 'empty'
    assert.equal(await check(), 'empty')
    mode = 'deny'
    assert.equal(await check(), 'denied')
    mode = 'error'
    assert.equal(await check(), 'failed')
    mode = 'abort'
    server.once('request', () => controller.abort())
    assert.equal(await check(), 'not_signed_in')
  })
