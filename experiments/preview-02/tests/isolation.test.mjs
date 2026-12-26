import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSession } from '../host/session.mjs'
import { drafts } from '../host/drafts.mjs'
import { prepare } from '../scripts/paths.mjs'
import { createRun } from '../scripts/launcher.mjs'

prepare()
const date = '2026-12-21'
const moduleInfo = {
  role: 'app',
  enabled: true,
  installation_id: 'one',
  availability: 'available',
  app_revision: 'v1',
}
const page = { id: 'example' }
const context = { user: 'alpha', mod: moduleInfo, page }
test('同日草稿只恢复给同一实例、账号、安装、交付及页面', () => {
  const run = createRun()
  const store = drafts(run.profile, 'first')
  const value = { list: [], pending: { requestId: 'synthetic' } }
  try {
    store.apply(context, date, 'store', value)
    for (const other of [
      { user: 'beta' },
      { mod: { ...moduleInfo, installation_id: 'two' } },
      { mod: { ...moduleInfo, app_revision: 'v2' } },
      { page: { id: 'different' } },
    ])
      assert.equal(store.apply({ ...context, ...other }, date, 'get'), null)
    assert.equal(store.apply(context, '2026-12-22', 'get'), null)
    const next = drafts(run.profile, 'second')
    try {
      assert.equal(next.apply(context, date, 'get'), null)
    } finally {
      next.close()
    }
    assert.deepEqual(store.apply(context, date, 'get'), value)
    store.apply(context, date, 'discard')
    assert.equal(store.apply(context, date, 'get'), null)
  } finally {
    store.close()
    run.cleanup()
  }
})

test('换号即作废宿主票据，迟到的视图与旧用户资料不能复用', async () => {
  const late = Promise.withResolvers()
  let hold = false
  const api = {
    list: async () => [moduleInfo],
    one: async () => moduleInfo,
    page: () => (hold ? late.promise : page),
  }
  const { handlers } = createSession(api, { apply: (info) => info.user })
  assert.deepEqual(Object.keys(handlers).sort(), ['access', 'call', 'draft', 'list', 'open'])
  await handlers.list('alpha')
  const view = await handlers.open('one')
  assert.equal(handlers.draft(view.ticket, date, 'get'), 'alpha')
  hold = true
  const old = handlers.open('one')
  await Promise.resolve()
  await handlers.list('beta')
  late.resolve(page)
  await assert.rejects(old)
  assert.throws(() => handlers.draft(view.ticket, date, 'get'))
  hold = false
  assert.equal((await handlers.open('one')).user, 'beta')
  await assert.rejects(handlers.list('real-user'))
})
