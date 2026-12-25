// Only the Electron test entry instantiates this synthetic server. Its driver is
// visible to Playwright's main-process evaluate, never on the preload bridge.
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import assert from 'node:assert/strict'

const { Response } = globalThis
const uuid = (n) => `019b45d8-0010-7000-8000-${String(n).padStart(12, '0')}`
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
function problem(status, code, extra = {}) {
  return Response.json(
    { status, type: `https://example.com/problems/${code}`, title: '合成请求结果', ...extra },
    { status, headers: { 'content-type': 'application/problem+json' } },
  )
}
function definition(id, name, n, role = 'app') {
  return {
    id,
    name,
    role,
    version: '0.2.0',
    installation_id: uuid(n),
    app_revision: uuid(n + 10),
    policy_revision: `policy-${n}`,
    availability: 'available',
    icon: false,
    enabled: false,
    granted_permissions: [],
    granted_scope_ids: [],
    requested_permissions: [],
    egress_scopes: [],
  }
}
function application(file, id, n, variant) {
  const page = JSON.parse(
    readFileSync(new URL(`./apps/${file}.page.json`, import.meta.url), 'utf8'),
  )
  const calls = Object.entries(page.calls)
  const slots = Object.fromEntries(calls.map(([slot, c]) => [c.method, slot]))
  const needs = Object.fromEntries(
    calls.map(([slot, c]) => [
      c.method,
      {
        permissions: slot === 'generate' ? ['records.read'] : [],
        scope_ids: [],
      },
    ]),
  )
  return {
    page,
    variant,
    documents: new Map(),
    entry: {
      ...definition(id, page.title, n),
      requested_permissions: page.calls.generate ? ['records.read'] : [],
      ui: { [variant]: { schema_version: page.schema_version, requires: page.requires } },
      exports: [
        {
          service: page.calls.load.service,
          version: '1.0',
          methods: Object.keys(slots),
          slots,
          needs,
        },
      ],
    },
  }
}

export function createAppsFixture() {
  const programs = [
    application('rehearsal', 'demo.setlist.main', 1, 'default'),
    { entry: definition('demo.speech.main', '测试处理器', 2, 'processor') },
    application('report', 'ear.daily_report.main', 3, 'desktop'),
  ]
  let next = 100
  const receipts = new Map()
  const driver = { events: [], choices: [], fault: '' }
  globalThis.appsProbe = driver
  const event = (name) => driver.events.push(name)

  function access(entry, body) {
    const { enabled, base_policy_revision, granted_permissions, granted_scope_ids = [] } = body
    if (base_policy_revision !== entry.policy_revision) return problem(409, 'policy-conflict')
    assert.equal(typeof enabled, 'boolean')
    assert.deepEqual(granted_scope_ids, [])
    assert.deepEqual(
      granted_permissions,
      granted_permissions.length ? entry.requested_permissions : [],
    )
    if (!entry.enabled || !enabled) assert.deepEqual(granted_permissions, [])
    Object.assign(entry, {
      enabled,
      granted_permissions,
      granted_scope_ids,
      policy_revision: `policy-${next++}`,
    })
    event(`access:${entry.id}:${enabled ? granted_permissions.join(',') || 'none' : 'removed'}`)
    return Response.json(entry)
  }

  function invoke({ page, entry, documents }, request) {
    const { method, service, version, arguments: a } = request
    const slot = entry.exports[0].slots[method]
    const route = page.calls[slot]
    if (!route || route.service !== service || route.version !== version)
      return problem(404, 'method-not-exported')
    const write = ['save', 'generate', 'delete'].includes(slot)
    if (write) assert.match(a.request_id, idPattern)
    assert.deepEqual(
      Object.keys(a).sort(),
      [...Object.keys(route.arguments), ...(write ? ['request_id'] : [])].sort(),
    )
    const params = Object.fromEntries(
      Object.entries(route.arguments).map(([key, path]) => [path, a[key]]),
    )
    event(`${slot}:${entry.id}`)
    if (slot === 'index') {
      const days = [...documents.keys()]
        .filter((d) => d >= params['view.start_date'] && d < params['view.end_date'])
        .sort()
      return Response.json({ [page.filters[0].marks.split('.').at(-1)]: days })
    }
    const date = params['view.date']
    assert.match(date, /^\d{4}-\d\d-\d\d$/)
    const existing = documents.get(date)
    if (slot === 'load' && existing && driver.fault === 'extended') {
      const value = globalThis.structuredClone(existing)
      value[page.document.list_field][0].extra_field = '合成扩展字段'
      return Response.json({
        [page.document.source.split('.').at(-1)]: value,
        ...(page.document.generation && { generation: { status: 'idle' } }),
      })
    }
    if (slot === 'load')
      return Response.json({
        [page.document.source.split('.').at(-1)]: existing ?? null,
        ...(page.document.generation && { generation: { status: 'idle' } }),
      })
    if (slot === 'generate' && !entry.granted_permissions.includes('records.read')) {
      event('denied:403')
      return problem(403, 'permission-denied', {
        permission_request: {
          app_id: entry.id,
          installation_id: entry.installation_id,
          app_revision: entry.app_revision,
          policy_revision: entry.policy_revision,
          service,
          method,
          missing_permissions: ['records.read'],
          missing_scope_ids: [],
        },
      })
    }
    const previous = receipts.get(a.request_id)
    if (previous) {
      assert.deepEqual(request, previous.request)
      return Response.json(previous.value, { status: previous.status })
    }
    const field = page.document.list_field
    if (slot === 'save' && existing && driver.fault === 'revision') {
      driver.fault = ''
      existing.revision = uuid(next++)
      existing[field][0][page.content[0].content[0].edit[0].bind.split('.')[1]] = '另一端的合成修订'
    }
    if (a.base_revision !== (existing?.revision ?? null) || (existing && a.id !== existing.id)) {
      event('conflict:revision')
      return problem(409, 'revision-conflict')
    }
    let value,
      status = 200
    if (slot === 'save') {
      const rows = params['draft.list']
      assert.match(a.id, idPattern)
      assert.equal(new Set(rows.map((row) => row.id)).size, rows.length)
      for (const row of rows) assert.match(row.id, idPattern)
      const timestamp = '2026-12-21T09:00:00.000000Z'
      value = {
        id: a.id,
        revision: uuid(next++),
        [Object.keys(page.calls.load.arguments)[0]]: date,
        [field]: rows,
        created_at: existing?.created_at ?? timestamp,
        updated_at: timestamp,
      }
      documents.set(date, value)
    } else if (slot === 'delete') {
      assert(existing)
      documents.delete(date)
      value = { deleted: true }
    } else {
      assert.equal(slot, 'generate')
      event('accepted:202')
      value = { status: 'running', task_id: uuid(next++) }
      status = 202
    }
    receipts.set(a.request_id, { value: globalThis.structuredClone(value), status, request })
    if (slot === 'save' && driver.fault === 'policy') {
      // The app has already committed before the gateway reports a policy change.
      driver.fault = ''
      entry.policy_revision = `policy-${next++}`
      event('conflict:policy')
      return problem(409, 'policy-conflict')
    }
    return Response.json(value, { status })
  }
  return {
    confirm(options) {
      const choice = driver.choices.shift() ?? 0
      const records = /全部记录/.test(`${options.message} ${options.detail}`)
      event(`confirm:${records ? 'records' : 'action'}:${choice}`)
      return choice
    },
    respond(path, init) {
      const method = init.method
      if (path === '/modules' && method === 'GET') {
        event('catalog')
        return Response.json({ modules: programs.map((p) => p.entry) })
      }
      const body = init.body ? JSON.parse(init.body) : null
      const call = method === 'POST' && path === '/app-calls'
      const app = programs.find(
        (p) =>
          p.page && p.entry.installation_id === (call ? body.installation_id : path.split('/')[2]),
      )
      if (!app) return problem(404, 'installation-not-found')
      const { entry, variant, page } = app
      const base = `/modules/${entry.installation_id}`
      if (path === base && method === 'GET') {
        event(`entry:${entry.id}`)
        if (driver.fault === 'disabled') entry.enabled = false
        return Response.json(entry)
      }
      if (path === `${base}/access` && method === 'PUT') return access(entry, body)
      if (!entry.enabled) return problem(403, 'module-disabled')
      if (path === `${base}/resources/${entry.app_revision}/${variant}` && method === 'GET') {
        event(`page:${variant}`)
        return Response.json(page)
      }
      if (!call || body.app_id !== entry.id || body.app_revision !== entry.app_revision)
        return problem(409, 'app-revision-mismatch')
      return invoke(app, body)
    },
  }
}
