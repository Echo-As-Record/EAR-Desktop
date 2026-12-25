// Standalone, disposable preview-02 test driver. Use a fresh, dedicated mock process.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { evidence, prepare, upstream } from '../scripts/paths.mjs'
import { connect } from '../host/client.mjs'
import { makeCall, newId } from '../shared/binding.mjs'
import { control } from './control.mjs'

prepare()
const port = Number(process.argv[2])
const fixture = (name) => JSON.parse(readFileSync(join(upstream, 'ui', `${name}.json`), 'utf8'))
const samples = fixture('examples/calls')
const accessCases = fixture('cases/access')
const cases = Object.fromEntries(
  ['access', 'rejections', 'interactions'].map((name) => [
    name,
    new Set(fixture(`cases/${name}`).map((c) => c.id)),
  ]),
)
const ids = new Set()
const checks = []
const errors = []
let current = ''
let api

function verifyID(id) {
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert(!ids.has(id), 'a new write or new local object reused an ID')
  ids.add(id)
  return id
}

function attempt(name, related = [], category = 'custom') {
  current = name
  for (const ref of related) {
    const [suite, id] = ref.split('/')
    if (suite === 'examples') assert(samples.some((s) => s.id === id))
    else assert(cases[suite]?.has(id), `unknown vector ${ref}`)
  }
  return { name, category, related }
}

async function test(name, related, run, category = related.length ? 'analogous' : 'custom') {
  const record = attempt(name, related, category)
  try {
    const observed = await run()
    checks.push({ ...record, pass: true, observed })
  } catch (error) {
    checks.push({ ...record, pass: false })
    throw error
  }
}

async function expectError(run, status, code) {
  await assert.rejects(
    async () => run(),
    (error) => {
      assert.equal(error.status, status, 'unexpected failure status')
      assert.equal(error.code, code, 'unexpected problem code')
      return true
    },
  )
  return `${status} ${code}`
}

// Obtain all business keys from descriptors. No route, app or property name
// selects client behavior; example names below only associate test evidence.
function shape(page) {
  const layout = page.content
    .flatMap((section) => section.content)
    .find((node) => node.type === 'List')
  const fields = layout.edit.map((field) => field.bind.split('.').at(-1))
  const list = page.document.list_field
  const key = layout.key ?? 'id'
  const date = Object.keys(page.calls.load.arguments).find(
    (name) => page.calls.load.arguments[name] === 'view.date',
  )
  const datePicker = page.filters.find((f) => f.type === 'DatePicker')
  const doc = page.document.source.split('.').at(-1)
  const marks = datePicker.marks.split('.').at(-1)
  const generation = page.document.generation?.split('.').at(-1)
  assert.equal(layout.bind, 'draft.' + list)
  assert.equal(new Set(fields).size, layout.edit.length)
  assert(fields.length && doc && date && marks)
  function row(tag) {
    const item = { [key]: verifyID(newId()) }
    for (const field of layout.edit) {
      const name = field.bind.split('.').at(-1)
      item[name] = field.multiline ? `**${tag}**\n合成 🧪 café` : `${tag} · ${field.label}`
    }
    return item
  }
  return { fields, list, key, date, doc, marks, generation, row }
}

function envelope(mod, page, slot, args) {
  const request = makeCall(mod, page, slot, args)
  assert.equal(request.installation_id, mod.installation_id)
  assert.equal(request.app_revision, mod.app_revision)
  assert.equal(request.app_id, mod.id)
  assert.equal(request.service, page.calls[slot].service)
  assert.equal(request.version, page.calls[slot].version)
  assert.equal(request.method, page.calls[slot].method)
  if (slot === 'load' || slot === 'index') assert(!Object.hasOwn(request.arguments, 'request_id'))
  else verifyID(request.arguments.request_id)
  return request
}

function access(
  mod,
  enabled,
  permissions = mod.granted_permissions,
  scopes = mod.granted_scope_ids ?? [],
) {
  return {
    enabled,
    base_policy_revision: mod.policy_revision,
    granted_permissions: permissions,
    granted_scope_ids: scopes,
  }
}

async function catalog(user) {
  const modules = (await api.list(user)).filter((m) => m.role === 'app')
  assert.equal(modules.length, 2)
  assert.equal(new Set(modules.map((m) => m.installation_id)).size, modules.length)
  return modules
}

async function moduleFor(user, mod) {
  const entry = (await catalog(user)).find((m) => m.installation_id === mod.installation_id)
  assert(entry && entry.id === mod.id)
  return entry
}

async function examples(mod, page, schema) {
  const matching = samples.filter((s) => s.request.installation_id === mod.installation_id)
  const loadExample = matching.find((s) => s.request.method === page.calls.load.method)
  const source = loadExample.response[schema.doc]
  for (const { id, request } of matching) {
    const slot = Object.keys(page.calls).find((k) => page.calls[k].method === request.method)
    await test(
      `${page.title} : fixture ${slot}`,
      [`examples/${id}`],
      () => {
        const ctx = { doc: source, draft: {} }
        for (const [field, binding] of Object.entries(page.calls[slot].arguments)) {
          const [ns, name] = binding.split('.')
          if (ns === 'view') ctx[name] = request.arguments[field]
          if (ns === 'draft') ctx.draft[name] = structuredClone(request.arguments[field])
        }
        const actual = structuredClone(envelope(mod, page, slot, ctx))
        if ('request_id' in request.arguments)
          actual.arguments.request_id = request.arguments.request_id
        assert.deepEqual(actual, request)
        return 'envelope matches fixture after substituting dynamic request_id only'
      },
      'example-envelope',
    )
  }
  assert.equal(matching.length, Object.keys(page.calls).length)
  return loadExample.id.split('.')[0]
}

async function exercise(mod, other) {
  const page = await api.page('alpha', mod)
  const s = shape(page)
  const prefix = await examples(mod, page, s)
  const it = (name, refs, fn) => test(`${page.title} : ${name}`, refs, fn)
  const view = {
    date: '2026-12-21',
    timezone: 'Asia/Shanghai',
    start_date: '2026-12-01',
    end_date: '2027-01-01',
  }
  const call = (slot, doc = null, draft = undefined) =>
    envelope(mod, page, slot, { ...view, doc, draft })
  const run = (request) => api.call('alpha', request)
  const simulate = (action, extra = {}) =>
    control(port, 'alpha', { action, installation_id: mod.installation_id, ...extra })
  const load = () => run(call('load'))
  const get = async () => (await load())[s.doc]
  const marks = async () => (await run(call('index')))[s.marks]
  const save = (doc, list) =>
    call('save', doc, {
      id: doc?.id ?? verifyID(newId()),
      base_revision: doc?.revision ?? null,
      list,
    })
  const rows = [s.row('A'), s.row('B')]
  let created, edited, creation, editRequest
  let beta = await moduleFor('beta', mod)
  await it('enabled vs available; no account inheritance', ['access/disabled'], async () => {
    assert.equal(mod.enabled, true)
    assert.equal(beta.enabled, false)
    assert.equal(beta.availability, 'available')
    assert.deepEqual(beta.granted_permissions, [])
    assert.deepEqual(mod.granted_permissions, [])
    await expectError(() => api.page('beta', beta), 403, 'module-disabled')
    await expectError(() => api.call('beta', call('load')), 403, 'module-disabled')
    const stale = access(beta, true)
    beta = await api.access('beta', beta, stale)
    assert.equal(beta.enabled, true)
    assert.notEqual(beta.policy_revision, stale.base_policy_revision)
    await expectError(() => api.access('beta', beta, stale), 409, 'policy-conflict')
    assert.deepEqual(await api.page('beta', beta), page)
    return '403 for disabled view and call; explicit enable; stale policy 409'
  })
  await it(
    'create and reload without grants',
    ['access/private-only', `interactions/${prefix}-new`],
    async () => {
      assert.equal(await get(), null)
      assert.deepEqual(await marks(), [])
      creation = save(null, rows)
      created = await run(creation)
      assert.equal(created.id, creation.arguments.id)
      assert.equal(created[s.date], view.date)
      assert.deepEqual(created[s.list], rows)
      assert(created.revision)
      assert.deepEqual(await get(), created)
      assert.deepEqual(await marks(), [view.date])
      assert.equal((await api.call('beta', call('load')))[s.doc], null)
      assert.deepEqual((await api.call('beta', call('index')))[s.marks], [])
      return {
        fields: s.fields,
        key: s.key,
        list: s.list,
        doc: s.doc,
        marks: s.marks,
        count: created[s.list].length,
      }
    },
  )
  await it('two accounts may use same date independently', [], async () => {
    const second = await api.call('beta', save(null, [s.row('β')]))
    assert.notEqual(second.id, created.id)
    assert.deepEqual(await get(), created)
    assert.deepEqual((await api.call('beta', call('load')))[s.doc], second)
    assert.deepEqual(await api.call('beta', call('delete', second)), { deleted: true })
    assert.deepEqual(await get(), created)
    beta = await api.access('beta', beta, access(beta, false))
    assert.equal(beta.enabled, false)
    assert.equal((await moduleFor('alpha', mod)).enabled, true)
    return 'independent IDs, edits, deletion and enablement'
  })
  await it(
    'edit raw Unicode text, reorder by stable identity, save and reread',
    [`interactions/${prefix}-edit`],
    async () => {
      const draft = structuredClone(created[s.list]).reverse()
      draft[0][s.fields.at(-1)] = '修订后的文字 · 🧪'
      editRequest = save(created, draft)
      edited = await run(editRequest)
      assert.equal(edited.id, created.id)
      assert.equal(edited.created_at, created.created_at)
      assert.notEqual(edited.revision, created.revision)
      assert.deepEqual(edited[s.list], draft)
      assert.deepEqual(
        edited[s.list].map((r) => r[s.key]),
        rows.map((r) => r[s.key]).reverse(),
      )
      assert.deepEqual(await get(), edited)
      return 'two stable IDs reversed; content and revision verified'
    },
  )
  await it(
    'old revision and stale delete rejected',
    [`interactions/${prefix}-conflict`, 'rejections/old-revision'],
    async () => {
      const draft = structuredClone(created[s.list])
      draft[0][s.fields[0]] = '合成冲突'
      await expectError(() => run(save(created, draft)), 409, 'revision-conflict')
      await expectError(() => run(call('delete', created)), 409, 'revision-conflict')
      assert.deepEqual(await get(), edited)
      return '409 revision-conflict; newer content preserved'
    },
  )
  await it(
    'replay versus reused write ID',
    ['access/retry-after-success', 'access/id-reuse', `interactions/${prefix}-retry`],
    async () => {
      assert.deepEqual(await run(structuredClone(editRequest)), edited)
      assert.deepEqual(await run(creation), created)
      const changed = structuredClone(editRequest)
      const listArg = Object.keys(page.calls.save.arguments).find(
        (k) => page.calls.save.arguments[k] === 'draft.list',
      )
      changed.arguments[listArg].reverse()
      await expectError(() => run(changed), 409, 'request-id-conflict')
      assert.deepEqual(await get(), edited)
      return 'original receipts replayed; changed order conflicts; no rollback'
    },
  )
  await it(
    'duplicate keys and stale installation rejected',
    ['rejections/duplicate-item', 'rejections/cross-app', 'access/reinstall'],
    async () => {
      // Corrupt an already built envelope to exercise server-side validation.
      const bad = save(edited, rows)
      const field = Object.keys(page.calls.save.arguments).find(
        (k) => page.calls.save.arguments[k] === 'draft.list',
      )
      bad.arguments[field][1] = structuredClone(bad.arguments[field][0])
      await expectError(() => run(bad), 422, 'validation-error')
      await expectError(
        () => run({ ...call('load'), app_id: other.id }),
        404,
        'installation-not-found',
      )
      await expectError(
        () => run({ ...call('load'), installation_id: newId() }),
        404,
        'installation-not-found',
      )
      assert.deepEqual(await get(), edited)
      return '422 validation-error; two 404 installation-not-found'
    },
  )
  await it(
    'empty document is not deletion; delete, retry and stale save',
    ['interactions/delete-yes'],
    async () => {
      const blank = await run(save(edited, []))
      assert.deepEqual((await get())[s.list], [])
      assert.deepEqual(await marks(), [view.date])
      const req = call('delete', blank)
      assert.deepEqual(await run(req), { deleted: true })
      assert.deepEqual(await run(req), { deleted: true })
      assert.equal(await get(), null)
      assert.deepEqual(await marks(), [])
      await expectError(() => run(save(blank, [])), 409, 'revision-conflict')
      return 'blank persisted; removal confirmed by rereading document and calendar'
    },
  )
  if (page.calls.generate) {
    let state = mod
    const accept = async (request) => {
      const before = api.count[202] ?? 0
      assert.deepEqual(await run(request), { status: 'running' })
      assert.equal(api.count[202], before + 1)
    }
    const grant = (grants, scopeIDs = [], enabled = true) =>
      api.access('alpha', state, access(state, enabled, grants, scopeIDs))
    const grantsFor = (id) => accessCases.find((c) => c.id === id).grants
    const grantAll = grantsFor('manual')
    const scopes = mod.egress_scopes.map((e) => e.id)
    const running = async () => {
      const generation = (await load())[s.generation]
      assert.equal(generation.status, 'running')
      assert(generation.task_id)
      return generation.task_id
    }
    const finish = (task_id, action = 'finish') => simulate(action, { date: view.date, task_id })
    await it(
      'generation requires explicitly scoped grants',
      [
        'access/model-only',
        'access/no-egress',
        'access/bad-target-policy',
        'interactions/no-access',
      ],
      async () => {
        for (const g of [[], grantsFor('model-only'), grantsFor('no-egress')]) {
          state = await grant(g)
          await expectError(() => run(call('generate')), 403, 'permission-denied')
        }
        await expectError(() => grant(grantAll), 422, 'validation-error')
        await expectError(() => grant(grantAll, scopes, false), 403, 'permission-denied')
        assert.deepEqual(await moduleFor('alpha', state), state)
        state = await grant(grantAll, scopes)
        assert.deepEqual(state.granted_permissions, grantAll)
        assert.deepEqual(state.granted_scope_ids, scopes)
        return 'empty / model only / missing egress: 403; missing scope: 422; disabled expansion: 403'
      },
    )
    await it(
      'late task cannot revive a deleted manual document',
      ['access/aba', 'access/manual'],
      async () => {
        const gen = call('generate')
        await accept(gen)
        const a = await running()
        await accept(gen)
        assert.equal(await running(), a)
        await expectError(() => run(call('generate')), 409, 'generation-running')
        const manual = await run(save(null, [s.row('手动')]))
        await run(call('delete', manual))
        await finish(a)
        assert.equal(await get(), null)
        assert.equal((await load())[s.generation].status, 'idle')
        return 'no resurrection after absent → create → delete → late completion'
      },
    )
    await it(
      'completion A cannot supersede active B',
      ['access/replaced-job', 'interactions/generation-open'],
      async () => {
        await accept(call('generate'))
        const a = await running()
        const manual = await run(save(null, [s.row('新内容')]))
        const gen = call('generate', manual)
        await accept(gen)
        const b = await running()
        assert.notEqual(a, b)
        await finish(a)
        assert.equal(await running(), b)
        assert.deepEqual(await get(), manual)
        await finish(b)
        const final = await get()
        assert.equal(final.id, manual.id)
        assert.notEqual(final.revision, manual.revision)
        assert(final[s.list].length > 0)
        assert(final[s.list].every((r) => r[s.key] !== manual[s.list][0][s.key]))
        await accept(gen)
        assert.equal((await load())[s.generation].status, 'idle')
        assert.deepEqual(await get(), final)
        return 'late A ignored, B committed exactly once; old acceptance replay did not start another job'
      },
    )
    await it('revocation interrupts task and invalidates replay', ['access/revoked'], async () => {
      const doc = await get(),
        gen = call('generate', doc)
      await accept(gen)
      const task = await running()
      state = await grant([])
      await expectError(() => run(gen), 403, 'permission-denied')
      assert.equal((await load())[s.generation].status, 'failed')
      assert.deepEqual(await get(), doc)
      state = await grant(grantAll, scopes)
      await finish(task)
      assert.deepEqual(await get(), doc)
      return '403 after revocation; private content preserved; regrant did not revive task'
    })
    await it(
      'temporary disable retains grants but cancels generation',
      ['access/disabled'],
      async () => {
        const doc = await get()
        await run(call('generate', doc))
        const task = await running()
        state = await grant(grantAll, scopes, false)
        assert.deepEqual(state.granted_permissions, grantAll)
        await expectError(() => run(call('load')), 403, 'module-disabled')
        state = await grant(grantAll, scopes)
        await finish(task)
        assert.deepEqual(await get(), doc)
        assert.equal((await load())[s.generation].status, 'failed')
        return 'disabled ≠ revoked; re-enabled content intact, no automatic task restart'
      },
    )
    await it(
      'failed generation and provider restart retain old content',
      ['interactions/generation-fail'],
      async () => {
        const doc = await get()
        for (const action of ['fail', 'restart']) {
          await accept(call('generate', doc))
          const task = await running()
          if (action === 'fail') await finish(task, action)
          else await simulate(action)
          const res = await load()
          assert.equal(res[s.generation].status, 'failed')
          assert(res[s.generation].reason)
          assert.deepEqual(res[s.doc], doc)
        }
        state = await grant([])
        await run(call('delete', doc))
        return 'failed and interrupted states distinguished from null document'
      },
    )
  }
  await it('unavailable service vs disabled module', ['access/other-provider'], async () => {
    await simulate('offline')
    try {
      const entry = await moduleFor('alpha', mod)
      assert.equal(entry.enabled, true)
      assert.equal(entry.availability, 'unavailable')
      await expectError(load, 503, 'service-unavailable')
    } finally {
      await simulate('online')
    }
    assert.equal(await get(), null)
    return 'mock offline → 503, then online → successful null; no alternate provider simulated'
  })
  await it(
    'roll delivery and reject old UI and old write',
    ['access/stale-ui', 'rejections/old-delivery', 'interactions/upgrade'],
    async () => {
      const existing = await run(save(null, [s.row('升级前')]))
      const stale = save(existing, [])
      await simulate('upgrade')
      await expectError(() => api.page('alpha', mod), 409, 'app-revision-mismatch')
      await expectError(() => run(stale), 409, 'app-revision-mismatch')
      const latest = await moduleFor('alpha', mod)
      assert.notEqual(latest.app_revision, mod.app_revision)
      const updatedPage = await api.page('alpha', latest)
      const read = await run(envelope(latest, updatedPage, 'load', view))
      assert.deepEqual(read[shape(updatedPage).doc], existing)
      await run(envelope(latest, updatedPage, 'delete', { ...view, doc: existing }))
      return '409 old page and old write; rediscovered resource preserves saved document'
    },
  )
  return {
    page: page.title,
    fields: s.fields,
    list: s.list,
    methods: Object.values(page.calls).map((c) => c.method),
  }
}

const pages = []
try {
  assert(
    Number.isInteger(port) && port >= 1 && port <= 65535 && String(port) === process.env.LAB_PORT,
  )
  api = await connect(port)
  assert(api.info.instance_id === process.env.LAB_INSTANCE, 'mock changed')
  const apps = await catalog('alpha')
  for (const mod of apps) {
    try {
      pages.push(
        await exercise(
          mod,
          apps.find((other) => other.id !== mod.id),
        ),
      )
    } catch (e) {
      errors.push({
        check: current,
        app: mod.name,
        status: e.status,
        code: e.code,
        error: e.name,
      })
    }
  }
  if (!errors.length) {
    assert.notEqual(pages[0].list, pages[1].list)
    assert.notDeepEqual(pages[0].fields, pages[1].fields)
    assert.notDeepEqual(pages[0].methods, pages[1].methods)
    assert.equal(checks.filter((c) => c.category === 'example-envelope').length, samples.length)
    assert.equal(checks.length, 35)
  }
} catch (e) {
  errors.push({
    check: current || 'connect/discovery',
    status: e.status,
    code: e.code,
    error: e.name,
  })
}
const result = {
  runtime: process.version,
  platform: process.platform,
  arch: process.arch,
  scope:
    'loopback preview-02 mock only; synthetic in-memory users; no UI, durable storage or real auth',
  coverage:
    'example-envelope: exact examples/calls.json after dynamic request_id substitution. analogous: related semantic checks with live mock IDs, not exact vector replays. custom: additional integration checks. Counts are assertion groups, NOT shared vector coverage.',
  pass: errors.length === 0,
  passed: checks.filter((c) => c.pass).length,
  attempted: checks.length,
  statusCounts: api?.count,
  pages,
  checks,
  errors,
}
// Do not include stack traces, absolute paths, or the contents of failed assertions.
writeFileSync(join(evidence, 'node-result.json'), JSON.stringify(result, null, 2) + '\n')
console.log(`Node loopback: ${result.passed}/${result.attempted} checks passed`)
if (errors.length) {
  console.error(errors)
  process.exitCode = 1
}
