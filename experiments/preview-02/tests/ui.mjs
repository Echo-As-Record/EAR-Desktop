import { _electron as electron, expect } from '@playwright/test'
import { connect } from '../host/client.mjs'
import { describe, makeCall, newId, read } from '../shared/binding.mjs'
import { control } from './control.mjs'
import { writeFileSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { evidence, prepare, root, runs, upstream } from '../scripts/paths.mjs'
import assert from 'node:assert/strict'
prepare()
const port = Number(process.argv[2])
const dir = process.argv[3]
assert(Number.isInteger(port) && port > 0 && port <= 65535 && String(port) === process.env.LAB_PORT)
assert(
  dir && dir === process.env.LAB_HOME && dir === resolve(dir),
  'expected a disposable test profile',
)
assert(
  basename(dir) === 'profile' &&
    basename(dirname(dir)).startsWith('lab-') &&
    dirname(dirname(dir)) === runs,
  'expected a dedicated lab profile',
)
const api = await connect(port)
assert(api.info.instance_id === process.env.LAB_INSTANCE, 'mock changed')
const mods = await api.list('alpha')
const results = [],
  errors = [],
  external = []
let app,
  page,
  step = 'startup'
function pass(label) {
  results.push(label)
  console.log('PASS', label)
}
async function launch() {
  app = await electron.launch({
    args: ['--user-data-dir=' + dir, join(root, 'host/main.mjs')],
    env: { ...process.env, LAB_PORT: String(port), LAB_HOME: dir },
    timeout: 12000,
  })
  page = await app.firstWindow({ timeout: 10000 })
  page.setDefaultTimeout(5500)
  page.on('pageerror', (err) => errors.push(err.name))
  page.on('request', (req) => {
    if (!req.url().startsWith('file:')) external.push(req.method())
  })
  await expect(page.locator('.entry')).toHaveCount(2)
  // Test-only fault injector. No fault or control endpoint is available to the page.
  await app.evaluate(() => {
    const send = globalThis.fetch
    globalThis.labEvents = []
    globalThis.fetch = async (input, init) => {
      const response = await send(input, init)
      if (String(input).endsWith('/app-calls')) {
        const req = JSON.parse(init.body)
        const log = {
          method: req.method,
          request: req.arguments.request_id,
          status: response.status,
        }
        globalThis.labEvents.push(log)
        const extension = globalThis.extension
        if (extension && extension.method === log.method) {
          globalThis.extension = null
          await response.body.cancel()
          return Response.json(extension.value)
        }
        if (globalThis.loseOnce && log.request && response.ok) {
          globalThis.loseOnce = false
          await response.body.cancel()
          throw Error('synthetic lost ack')
        }
        if (globalThis.holdMethod === log.method) {
          globalThis.holdMethod = null
          await new Promise((resolve) => {
            globalThis.releaseRead = resolve
          })
          log.released = true
        }
      }
      return response
    }
  })
  await page.evaluate(() => {
    window.confirm = () => {
      window.confirmations = (window.confirmations || 0) + 1
      return window.accept === true
    }
  })
}
const button = (name) => page.getByRole('button', { name, exact: true })
const action = (intent) => page.locator(`[data-intent="${intent}"]`)
const rows = () => page.locator('article[data-row]')
const keys = () => rows().evaluateAll((nodes) => nodes.map((el) => el.dataset.row))
const shot = (name) => {
  assert.match(name, /^[a-z0-9_-]+$/)
  return page.screenshot({
    path: join(evidence, `${name}.png`),
    scale: 'css',
    animations: 'disabled',
    fullPage: true,
  })
}
const done = async () => {
  await expect(action('edit')).toBeEnabled()
  await expect(page.locator('[role=status]')).toHaveText('已保存')
}
const launchApp = async (m) => {
  await button(m.name).click()
  await expect(page.locator('header h1')).toHaveText(m.name)
  await expect(page.locator('[data-intent]').first()).toBeVisible()
}
const events = () => app.evaluate(() => globalThis.labEvents)
const copied = async () => await expect(page.locator('[data-local]')).toContainText('草稿已保存')
const confirm = async (approve) =>
  page.evaluate((v) => {
    window.accept = v
  }, approve)
const setDate = async (date) => {
  await page.locator('input[type=date]').fill(date)
  await expect(action('edit')).toBeEnabled()
}
const noWidth = async () =>
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
const mock = (m, action, extra = {}) =>
  control(port, 'alpha', { installation_id: m.installation_id, action, ...extra })
const readRemote = async (m, p, date) => api.call('alpha', makeCall(m, p, 'load', { date }))
// Use an explicit fixture date instead of today's local date. Tests cross
// process boundaries, and may span midnight or run in different time zones.
const day = '2026-12-21'
const unknownFields = JSON.parse(
  readFileSync(join(upstream, 'ui/cases/interactions.json'), 'utf8'),
).filter((v) => v.id.endsWith('-unknown-field'))
assert.equal(unknownFields.length, 2)
try {
  await launch()
  for (const m of mods) {
    const p = await api.page('alpha', m),
      l = describe(m, p),
      getDoc = async () => read({ data: { load: await readRemote(m, p, day) } }, p.document.source)
    const docKey = p.document.source.split('.').at(-1)
    const vector = unknownFields.find((v) => v.initial.loaded_value[docKey])
    assert.equal(vector.initial.date, day)
    const readOnlyRefresh = async () => {
      await app.evaluate(
        (_, data) => {
          globalThis.extension = data
        },
        { method: p.calls.load.method, value: vector.initial.loaded_value },
      )
      await button('刷新').click()
      await expect(page.getByText(/条目含未知字段/)).toBeVisible()
    }
    const wording = p.requires.includes('markdown')
      ? [
          ['整理设计评审', '讨论了 **声明式组件** 和草稿恢复。'],
          ['验证桌面工作台', '同一个渲染器，切换到不同的应用。'],
        ]
      : [
          ['月光', '开场 · 先合奏，再分声部练习。'],
          ['春之声', '复习第二段，留意结尾的速度变化。'],
        ]
    step = m.name + ' create'
    await launchApp(m)
    await setDate(day)
    await expect(page.locator('.blank')).toBeVisible()
    await action('edit').click()
    for (const [i, values] of wording.entries()) {
      await button('添加条目').click()
      await expect(action('save')).toBeDisabled()
      for (const [j, f] of l.layout.edit.entries())
        await rows().nth(i).getByLabel(f.label, { exact: true }).fill(values[j])
    }
    await copied()
    const original = await keys()
    await action('save').click()
    await done()
    assert.deepEqual(await keys(), original)
    await expect(rows()).toHaveCount(2)
    const first = await getDoc()
    assert.deepEqual(
      first[l.field].map((x) => x[l.key]),
      original,
    )
    pass(step + ' → save → independent load')
    step = m.name + ' reorder'
    await action('edit').click()
    await rows().last().getByText('移除').click()
    await expect(rows()).toHaveCount(1)
    await button('撤销移除').click()
    assert.deepEqual(await keys(), original)
    await expect(action('save')).toBeDisabled()
    await rows().last().getByText('上移').press('Enter')
    assert.deepEqual(await keys(), [...original].reverse())
    await expect(action('save')).toBeEnabled()
    await rows()
      .first()
      .getByLabel(l.layout.edit[0].label, { exact: true })
      .fill(wording[1][0] + ' · 修订')
    await copied()
    await app.evaluate(() => {
      globalThis.loseOnce = true
    })
    await action('save').click()
    await expect(button('重试原请求')).toBeVisible()
    await expect(action('save')).toBeDisabled()
    const committed = await getDoc()
    const pendingWrites = (await events()).filter((e) => e.request).length
    await readOnlyRefresh()
    await expect(button('重试原请求')).toHaveCount(0)
    await expect(rows().first().locator('input')).toHaveValue(wording[1][0] + ' · 修订')
    assert.equal((await events()).filter((e) => e.request).length, pendingWrites)
    await button('刷新').click()
    await button('重试原请求').click()
    await done()
    const requests = (await events()).filter((e) => e.request).slice(-2)
    assert(requests.length === 2 && requests[0].request === requests[1].request)
    assert.deepEqual(await getDoc(), committed)
    await launchApp(m)
    assert.deepEqual(await keys(), [...original].reverse())
    assert.equal(committed[l.field][0][l.names[0]], wording[1][0] + ' · 修订')
    assert.notEqual(committed.revision, first.revision)
    if (p.requires.includes('markdown'))
      await expect(page.locator('.ear-markdown strong')).toHaveText('声明式组件')
    pass(step + ' keyboard, undo, edit, dropped ack → same request ID, no duplicate, reopen')
    await shot(p.requires.includes('markdown') ? 'report' : 'rehearsal')
    step = vector.id
    const writes = (await events()).filter((e) => e.request).length
    await readOnlyRefresh()
    const known = vector.initial.loaded_value[docKey][l.field]
    assert.deepEqual(
      await keys(),
      known.map((row) => row[l.key]),
    )
    for (const [i, row] of known.entries()) {
      for (const name of l.names)
        await expect(rows().nth(i)).toContainText(row[name].replaceAll('**', ''))
    }
    await expect(page.locator('[data-intent]')).toHaveCount(0)
    assert.equal((await events()).filter((e) => e.request).length - writes, vector.expect.writes)
    await shot('readonly-' + l.field)
    await button('刷新').click()
    await expect(action('edit')).toBeEnabled()
    pass(step + ' read-only fallback, no writes')
    step = m.name + ' delete declined'
    await confirm(false)
    const count = (await events()).filter((e) => e.request).length
    const confirmations = await page.evaluate(() => window.confirmations ?? 0)
    await action('delete').click()
    assert.equal(await page.evaluate(() => window.confirmations), confirmations + 1)
    assert.equal((await events()).filter((e) => e.request).length, count)
    assert.deepEqual(await getDoc(), committed)
    pass(step)
    step = m.name + ' conflict'
    await action('edit').click()
    await rows().first().locator('textarea').fill('本机合成草稿 · 保留')
    await copied()
    const concurrent = structuredClone(committed[l.field])
    concurrent[0][l.names[0]] = '另一端已保存的内容'
    const latest = await api.call(
      'alpha',
      makeCall(m, p, 'save', {
        date: day,
        draft: { id: committed.id, base_revision: committed.revision, list: concurrent },
      }),
    )
    await action('save').click()
    await expect(page.getByText('查看服务器内容', { exact: true })).toBeVisible()
    await expect(action('save')).toBeDisabled()
    assert.equal((await events()).filter((e) => e.request).at(-1)?.status, 409)
    await expect(rows().first().locator('textarea')).toHaveValue('本机合成草稿 · 保留')
    assert.deepEqual(await getDoc(), latest)
    await shot(p.requires.includes('markdown') ? 'conflict' : 'edit')
    pass(step + ' 409 → keep local draft & remote data')
    step = m.name + ' draft recovery'
    await page.getByLabel('模拟账号').selectOption('beta')
    await expect(button(m.name)).toBeDisabled()
    await expect(rows()).toHaveCount(0)
    await app.close()
    app = null
    await launch()
    await launchApp(m)
    await page.locator('input[type=date]').fill(day)
    await expect(rows().first().locator('textarea')).toHaveValue('本机合成草稿 · 保留')
    await expect(action('save')).toBeDisabled()
    await expect(page.getByText('查看服务器内容', { exact: true })).toBeVisible()
    await confirm(true)
    await action('discard').click()
    await expect(action('edit')).toBeVisible()
    pass(step + ' switch account + Electron process restart + conflict')
    step = m.name + ' stale load'
    await app.evaluate((_, method) => {
      globalThis.holdMethod = method
    }, p.calls.load.method)
    await button('刷新').click()
    await expect.poll(() => app.evaluate(() => !!globalThis.releaseRead)).toBe(true)
    const other = '2026-12-07'
    await setDate(other)
    await expect(page.locator('.blank')).toBeVisible()
    await app.evaluate(() => {
      globalThis.releaseRead()
      globalThis.releaseRead = null
    })
    await expect.poll(async () => (await events()).some((e) => e.released)).toBe(true)
    await expect(page.locator('input[type=date]')).toHaveValue(other)
    await expect(rows()).toHaveCount(0)
    await setDate(day)
    await expect(rows()).toHaveCount(2)
    pass(step + ' after date change ignored')
    step = m.name + ' availability'
    await mock(m, 'offline')
    await button('刷新目录').click()
    await expect(button(m.name)).toBeDisabled()
    await expect(button(m.name)).toContainText('暂不可用')
    await mock(m, 'online')
    await button('刷新目录').click()
    await expect(button(m.name)).toBeEnabled()
    pass(step + ' unavailable ≠ disabled')
  }
  step = 'generation permissions'
  const m = mods.find((m) => m.ui.default.requires.includes('async_generation'))
  const p = await api.page('alpha', m)
  await launchApp(m)
  await action('generate').click()
  await expect(page.getByText(/读取当前账号的全部记录/)).toBeVisible()
  const permission = (name) => page.getByRole('checkbox', { name })
  for (const name of [/读取当前账号的全部记录/, /调用模型/, /向指定目标外发数据/])
    await permission(name).check()
  await expect(button('确认设置')).toBeDisabled()
  await permission(m.egress_scopes[0].target).check()
  await expect(permission(/后台发起任务/)).not.toBeChecked()
  await shot('permissions')
  await button('确认设置').click()
  await expect(action('generate')).toBeEnabled()
  await confirm(true)
  await action('generate').click()
  await expect(page.getByText(/正在生成/)).toBeVisible()
  assert.equal((await events()).filter((e) => e.request).at(-1)?.status, 202)
  await expect(action('generate')).toBeDisabled()
  await expect(rows()).toHaveCount(2)
  const active = read({ data: { load: await readRemote(m, p, day) } }, p.document.generation)
  await mock(m, 'fail', { date: day, task_id: active.task_id })
  await button('刷新').click()
  await expect(page.getByText(/生成失败/)).toBeVisible()
  await expect(rows()).toHaveCount(2)
  pass('scoped mock approval, 202, generation failure retains document')
  step = 'narrow'
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setContentSize(320, 740),
  )
  await expect.poll(() => page.evaluate(() => innerWidth)).toBeLessThanOrEqual(320)
  await noWidth()
  await shot('compact')
  pass('320 px window no horizontal overflow')
  step = 'narrow editor'
  await action('edit').click()
  await rows().last().getByText('上移').press('Enter')
  await noWidth()
  await action('discard').click()
  await expect(action('edit')).toBeVisible()
  pass('320 px keyboard reorder + discard')
  step = 'delete'
  await action('delete').click()
  await expect(page.locator('.blank')).toBeVisible()
  assert.equal(read({ data: { load: await readRemote(m, p, day) } }, p.document.source), null)
  pass('confirmed delete + requery')
  step = 'Markdown real editor'
  const md = JSON.parse(readFileSync(join(upstream, 'ui/cases/markdown.json'), 'utf8'))
  const layout = describe(m, p)
  const long = layout.layout.edit.find((f) => f.multiline)
  const short = layout.layout.edit.find((f) => !f.multiline)
  const eligible = md.filter((v) => [...v.source].length <= long.max_chars)
  assert.equal(eligible.length, 19)
  const content = eligible.map((v) => ({
    [layout.key]: newId(),
    [short.bind.slice(5)]: v.id,
    [long.bind.slice(5)]: v.source,
  }))
  const doc = await api.call(
    'alpha',
    makeCall(m, p, 'save', {
      date: day,
      draft: { id: newId(), list: content, base_revision: null },
    }),
  )
  await button('刷新').click()
  await expect(rows()).toHaveCount(19)
  await expect(
    page.locator('.ear-markdown img, .ear-markdown a, .ear-markdown iframe, .ear-markdown script'),
  ).toHaveCount(0)
  await action('edit').click()
  await expect(rows()).toHaveCount(19)
  const previews = page.locator('.md-preview summary')
  await expect(previews).toHaveCount(eligible.length)
  for (const toggle of await previews.all()) {
    await toggle.click()
    await toggle.click()
  }
  await expect(action('save')).toBeDisabled()
  await rows().last().getByText('上移').press('Enter')
  await action('save').click()
  await done()
  const reread = read({ data: { load: await readRemote(m, p, day) } }, p.document.source)
  assert.equal(doc.id, reread.id)
  assert.notEqual(doc.revision, reread.revision)
  const expected = [...content]
  expected.splice(expected.length - 2, 0, expected.pop())
  assert.deepEqual(reread[layout.field], expected)
  pass(
    '19/19 in-limit Markdown cases: Electron read, edit, preview, return, reorder, save, exact source reread',
  )
  step = 'upgrade'
  await action('edit').click()
  await rows().first().locator('input').fill('只属于旧交付的草稿')
  await copied()
  const beforeUpgrade = (await events()).filter((e) => e.request).length
  await mock(m, 'upgrade')
  await button('刷新').click()
  await expect(page.getByText(/交付已变更/)).toBeVisible()
  await expect(rows()).toHaveCount(0)
  await launchApp(m)
  await expect(action('edit')).toBeEnabled()
  await expect(rows()).toHaveCount(19)
  await expect(page.getByText('只属于旧交付的草稿')).toHaveCount(0)
  assert.equal((await events()).filter((e) => e.request).length, beforeUpgrade)
  pass('upgrade: frozen old resource, no automatic draft migration or resubmit')
  assert.deepEqual(errors, [])
  assert.deepEqual(external, [])
  pass('no page exceptions or non-file renderer requests observed')
  assert.equal(results.length, 23)
} catch (e) {
  const line = e.stack?.match(/ui\.mjs:(\d+):\d+/)?.[1]
  console.error('FAIL', step, e.name, line ? `ui.mjs:${line}` : '', errors)
  process.exitCode = 1
} finally {
  if (app) await app.close()
  writeFileSync(
    join(evidence, 'ui-result.json'),
    JSON.stringify(
      {
        pass: !process.exitCode,
        results,
        errors,
        external,
        failedStep: process.exitCode ? step : null,
      },
      null,
      2,
    ) + '\n',
  )
}
