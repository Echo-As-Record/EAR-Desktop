import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseMeetingProbe } from '../dist/main/meeting-probe.js'

const unavailable = { state: 'unavailable', meeting: null }

test('meeting probe decodes permission, a uniquely mapped window, and an unmapped window', () => {
  assert.deepEqual(parseMeetingProbe('{"state":"permission_required"}'), { state: 'permission_required', meeting: null })
  assert.deepEqual(parseMeetingProbe('{"state":"ready"}'), { state: 'ready', meeting: null })
  assert.deepEqual(parseMeetingProbe('{"state":"ready","meeting":{"provider":"feishu","pid":123,"windowId":932}}'), {
    state: 'ready', meeting: { provider: 'feishu', pid: 123, windowId: 932 },
  })
  assert.deepEqual(parseMeetingProbe('{"state":"ready","meeting":{"provider":"tencent","pid":441}}'), {
    state: 'ready', meeting: { provider: 'tencent', pid: 441, windowId: null },
  })
  assert.deepEqual(parseMeetingProbe('{"state":"ready","continuation":{"provider":"tencent","pid":441,"windowId":8}}'), {
    state: 'ready', meeting: null, continuation: { provider: 'tencent', pid: 441, windowId: 8 },
  })
})

test('meeting probe discards invalid or unrelated helper output', () => {
  assert.deepEqual(parseMeetingProbe('{"state":"unknown"}'), unavailable)
  assert.deepEqual(parseMeetingProbe('malformed'), unavailable)
  assert.deepEqual(parseMeetingProbe('{"state":"ready","meeting":{"provider":"other","pid":123,"windowId":932}}'), unavailable)
  assert.deepEqual(parseMeetingProbe('{"state":"ready","meeting":{"provider":"feishu","pid":0,"windowId":932}}'), unavailable)
  assert.deepEqual(parseMeetingProbe('{"state":"ready","meeting":{"provider":"feishu","pid":123,"windowId":-1}}'), unavailable)
  assert.deepEqual(parseMeetingProbe('{"state":"ready","continuation":{"provider":"tencent","pid":441}}'), unavailable)
})

test('native meeting signals and window matching against synthetic fixtures', { skip: process.platform !== 'darwin' }, () => {
  execFileSync(process.execPath, [fileURLToPath(new URL('./build-meeting-probe.mjs', import.meta.url)), '--test'], { stdio: 'inherit' })
})
