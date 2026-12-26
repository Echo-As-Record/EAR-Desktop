// Only the Electron test entry instantiates this synthetic server. Its driver is
// visible to Playwright's main-process evaluate, never on the preload bridge.
import { readFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { URL } from 'node:url'
import assert from 'node:assert/strict'

const { Response } = globalThis
const uuid = (n) => `019b45d8-0010-7000-8000-${String(n).padStart(12, '0')}`
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const fingerprint = (value) => createHash('sha256').update(value).digest('hex')
const grantsPath = '/users/me/module-grants'
const daylistId = 'example.daylist.main'
const statsId = 'example.record_count.main'
// Static JSON only. These are the unmodified source files, not installed applications:
// https://github.com/Echo-As-Record/ear-package-template/blob/4792b378b34b91345f59f4a53883aea1242955e1/app/page.json
// https://github.com/Echo-As-Record/ear-package-template/blob/ad744bed51c6eb115cebd7e776ef208f4a2f5363/stats/page.json (candidate)
// The fingerprint here is a stable synthetic value, not the live Core's contract fingerprint.
const processor = {
  role: 'processor',
  id: 'demo.speech.main',
  name: '测试处理器',
  version: '0.2.0',
  inputs: [{ type: 'audio', unformatted: true, media_types: ['audio/mp4'] }],
  granted_inputs: [],
  input_confirmation_required: true,
  outputs: [{ type: 'speech', evidence: 'inferred' }],
  policy_revision: fingerprint('processor'),
}
function problem(status, code, extra = {}) {
  return Response.json(
    { status, type: `https://example.com/problems/${code}`, title: '合成请求结果', ...extra },
    { status, headers: { 'content-type': 'application/problem+json' } },
  )
}
function application(file, id, variant = 'default') {
  const page = JSON.parse(
    readFileSync(new URL(`./apps/${file}.page.json`, import.meta.url), 'utf8'),
  )
  const calls = Object.entries(page.calls)
  const readOnly = page.requires.includes('readonly_list')
  const slots = Object.fromEntries(calls.map(([slot, c]) => [c.method, slot]))
  const needs = Object.fromEntries(
    calls.map(([slot, c]) => [
      c.method,
      {
        permissions: readOnly || slot === 'generate' ? ['records.read'] : [],
        scope_ids: [],
      },
    ]),
  )
  return {
    page,
    variant,
    documents: new Map(),
    entry: {
      id,
      name: page.title,
      description: {
        rehearsal: '整理排练顺序，为每首曲子添加提示。',
        report: '按天整理工作进展，回顾当天的记录。',
        daylist: '按日期写下几件事，调整顺序，在另一台设备继续编辑。',
        stats: '按日期查看记录总数和类型分布。',
      }[file],
      role: 'app',
      version: file === 'daylist' ? '0.1.0' : '0.2.0',
      app_revision: fingerprint(JSON.stringify(page)),
      policy_revision: fingerprint('online:' + id),
      enabled: false,
      icon: false,
      granted_permissions: [],
      granted_scopes: [],
      egress_scopes: [],
      requested_permissions: readOnly || page.calls.generate ? ['records.read'] : [],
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
    application('rehearsal', 'demo.setlist.main'),
    application('report', 'ear.daily_report.main', 'desktop'),
    application('daylist', daylistId),
    application('stats', statsId),
  ]
  let next = 100
  const receipts = new Map()
  const driver = { events: [], choices: [], fault: '' }
  globalThis.appsProbe = driver
  const event = (name) => driver.events.push(name)

  function online(entry) {
    return !(entry.id === daylistId && driver.fault.startsWith('offline'))
  }
  function grant(entry) {
    const { id, role, enabled, granted_permissions, granted_scopes } = entry
    return {
      id,
      role,
      enabled,
      granted_permissions,
      granted_scopes,
      policy_revision: fingerprint('grant:' + entry.policy_revision),
    }
  }

  function access(entry, body) {
    assert(
      Object.keys(body).every((k) =>
        ['enabled', 'base_policy_revision', 'granted_permissions', 'granted_scope_ids'].includes(k),
      ),
    )
    const { enabled, base_policy_revision, granted_permissions, granted_scope_ids = [] } = body
    if (base_policy_revision !== entry.policy_revision) return problem(409, 'policy-conflict')
    assert.equal(enabled, true, 'removal must use the grant-list revision and DELETE')
    assert.deepEqual(granted_scope_ids, [])
    assert.deepEqual(
      granted_permissions,
      granted_permissions.length ? entry.requested_permissions : [],
    )
    if (!entry.enabled) assert.deepEqual(granted_permissions, [])
    Object.assign(entry, {
      enabled,
      granted_permissions,
      granted_scopes: [],
      policy_revision: fingerprint(`online-${next++}`),
    })
    event(`access:${entry.id}:${granted_permissions.join(',') || 'none'}`)
    return Response.json(entry)
  }

  function invoke({ page, entry, documents }, request) {
    assert.deepEqual(Object.keys(request).sort(), [
      'app_id',
      'app_revision',
      'arguments',
      'method',
      'service',
      'version',
    ])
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
    if (
      entry.exports[0].needs[method].permissions.some((p) => !entry.granted_permissions.includes(p))
    ) {
      event('denied:403')
      return problem(403, 'permission-denied', {
        permission_request: {
          app_id: entry.id,
          app_revision: entry.app_revision,
          policy_revision: entry.policy_revision,
          service,
          method,
          missing_permissions: ['records.read'],
          missing_scope_ids: [],
        },
      })
    }
    if (slot === 'index') {
      const days = [...documents.keys()]
        .filter((d) => d >= params['view.start_date'] && d < params['view.end_date'])
        .sort()
      return Response.json({ [page.filters[0].marks.split('.').at(-1)]: days })
    }
    const date = params['view.date']
    assert.match(date, /^\d{4}-\d\d-\d\d$/)
    if (entry.id === statsId) {
      assert.equal(slot, 'load')
      return Response.json({
        sheet: {
          date,
          items: [
            { id: 'total', text: '记录总数：3' },
            { id: 'type-audio', text: '音频：3' },
          ],
        },
      })
    }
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
    const previous = receipts.get(a.request_id)
    if (previous) {
      assert.deepEqual(request, previous.request)
      return Response.json(previous.value, { status: previous.status })
    }
    const field = page.document.list_field
    if (slot === 'save' && existing && driver.fault === 'revision') {
      driver.fault = ''
      existing.revision = randomUUID()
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
      if (entry.id === daylistId) {
        assert(rows.length <= 100)
        for (const row of rows) {
          assert.deepEqual(Object.keys(row).sort(), ['id', 'text'])
          assert(row.text.trim() && [...row.text].length <= 512)
        }
      }
      assert.match(a.id, idPattern)
      assert.equal(new Set(rows.map((row) => row.id)).size, rows.length)
      for (const row of rows) assert.match(row.id, idPattern)
      const timestamp = '2026-12-21T09:00:00.000000Z'
      value = {
        id: a.id,
        revision: randomUUID(),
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
      entry.policy_revision = fingerprint(`online-${next++}`)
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
    respond(target, init) {
      const url = new URL(target, 'https://synthetic.invalid')
      const path = url.pathname
      const method = init.method
      if (path === '/modules' && method === 'GET') {
        event('catalog')
        const entries = programs.map((p) => p.entry).filter(online)
        if (driver.fault === 'disabled') for (const e of entries) e.enabled = false
        return Response.json({ modules: [entries[0], processor, ...entries.slice(1)] })
      }
      if (path === grantsPath && method === 'GET') {
        event('grants')
        return Response.json({
          grants: programs
            .map((p) => p.entry)
            .filter((e) => e.enabled || e.granted_permissions.length)
            .map(grant),
        })
      }
      const body = init.body ? JSON.parse(init.body) : null
      const call = method === 'POST' && path === '/app-calls'
      const id = call
        ? body.app_id
        : path.startsWith(grantsPath + '/')
          ? path.slice(grantsPath.length + 1)
          : path.split('/')[2]
      const app = programs.find((p) => p.entry.id === id)
      if (!app) return problem(404, 'not-found')
      const { entry, variant, page } = app
      const base = `/modules/${entry.id}`
      if (method === 'DELETE' && path === `${grantsPath}/${id}`) {
        assert.equal(body, null)
        if (!entry.enabled && !entry.granted_permissions.length) return problem(404, 'not-found')
        event(`attempt-revoke:${id}`)
        // Another session changed this user's grant after the confirmation.
        if (driver.fault === 'offline-conflict') {
          driver.fault = 'offline'
          entry.policy_revision = fingerprint(`online-${next++}`)
          event('conflict:grant')
        }
        if (url.searchParams.get('base_policy_revision') !== grant(entry).policy_revision)
          return problem(409, 'policy-conflict')
        Object.assign(entry, {
          enabled: false,
          granted_permissions: [],
          granted_scopes: [],
          policy_revision: fingerprint(`online-${next++}`),
        })
        event(`revoke:${entry.id}`)
        return new Response(null, { status: 204 })
      }
      if (!online(entry)) return problem(503, 'service-unavailable')
      if (path === `${grantsPath}/${id}` && method === 'PUT') return access(entry, body)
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
