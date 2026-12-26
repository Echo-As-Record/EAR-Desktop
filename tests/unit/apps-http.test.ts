import { describe, expect, it, vi } from 'vitest'
import type { AppCall, AppMissing, AppModule, AppPolicy } from '../../src/contracts/apps'
import { TEST_INSTANCE, TEST_ORIGIN } from '../../src/contracts/desktop'
import { ApiError, EarApi } from '../../src/infrastructure/http'

const auth = 'synthetic-test-token'
const root = `${TEST_ORIGIN}/api/dev0-2`
const id = (n: number) => `01941f29-7c00-7a31-8d92-${String(n).padStart(12, '0')}`
const modulePath = `${root}/modules/example.editor.main`
const grantsPath = `${root}/users/me/module-grants`
const policyRevision = 'b'.repeat(64)
const revokeRevision = 'c'.repeat(64)
const scope = {
  id: 'scope.1',
  target: 'synth.invalid',
  purpose: '合成演示',
  categories: ['records', 'audio'],
}
const processor = { role: 'processor', id: 'example.ignored.main' }
const mod: AppModule = {
  id: 'example.editor.main',
  app_revision: 'a'.repeat(64),
  name: '合成清单',
  description: null,
  role: 'app',
  version: '0.1.0',
  enabled: true,
  policy_revision: policyRevision,
  ui: {
    default: { schema_version: 1, requires: ['dated_list', 'editable_list', 'protected_draft'] },
  },
  exports: [
    {
      service: 'demo.editor',
      version: '1.0',
      methods: ['calendar', 'read', 'submit', 'produce'],
      slots: { calendar: 'index', read: 'load', submit: 'save', produce: 'generate' },
      needs: { produce: { permissions: ['records.read'], scope_ids: [] } },
    },
  ],
  requested_permissions: ['records.read', 'data.egress'],
  granted_permissions: [],
  egress_scopes: [scope],
  granted_scopes: [],
}
const wire = { ...mod, icon: false }
const policy: AppPolicy = {
  enabled: true,
  base_policy_revision: mod.policy_revision,
  granted_permissions: ['records.read'],
  granted_scope_ids: [],
}
const call: AppCall = {
  app_id: mod.id,
  app_revision: mod.app_revision,
  service: 'demo.editor',
  method: 'produce',
  version: '1.0',
  arguments: { date: '2026-12-24', request_id: id(3) },
}
const missing: AppMissing = {
  app_id: mod.id,
  app_revision: mod.app_revision,
  service: call.service,
  method: call.method,
  policy_revision: mod.policy_revision,
  missing_permissions: ['records.read'],
  missing_scope_ids: [],
}
const mock = (body: unknown, status = 200) =>
  new EarApi(async () => Response.json(body, { status }))
const problem = (status: number, suffix: string, extra: Record<string, unknown> = {}) =>
  Response.json(
    {
      status,
      type: `https://example.com/problems/${suffix}`,
      title: 'private',
      detail: 'private',
      ...extra,
    },
    { status, headers: { 'content-type': 'application/problem+json' } },
  )

describe('应用目录与静态资源', () => {
  it('v1 绑定仅用于账号与原始资料；不向已退役的路径发送任何应用请求', async () => {
    const request = vi.fn<typeof fetch>()
    const api = new EarApi(request, {
      origin: TEST_ORIGIN,
      instanceId: TEST_INSTANCE,
      protocol: 'dev0-1',
    })
    for (const action of [
      () => api.apps(auth),
      () => api.appInfo(auth, mod.id),
      () => api.appGrants(auth),
      () => api.appRevoke(auth, mod.id, revokeRevision),
      () => api.appAccess(auth, mod, policy),
      () => api.appPage(auth, mod, 'default'),
      () => api.appCall(auth, call, 'generate'),
    ])
      await expect(action()).rejects.toMatchObject({ code: 'app-unavailable' })
    expect(request).not.toHaveBeenCalled()
  })
  it('每次均重读在线目录，忽略非应用，保留未启用状态，不透传未声明字段', async () => {
    const next = {
      ...mod,
      id: 'example.other.main',
      enabled: false,
      description: '仅供本地测试',
    }
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({
          modules: [processor, { ...wire, secret: 'private' }, { ...next, icon: false }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({ modules: [{ ...wire, access_token: 'private', description: undefined }] }),
      )
      .mockResolvedValueOnce(Response.json({ type: 'Page' }))
    const api = new EarApi(request)
    expect(await api.apps(auth)).toStrictEqual([mod, next])
    expect(await api.appInfo(auth, mod.id)).toStrictEqual(mod)
    expect(await api.appPage(auth, mod, 'default')).toStrictEqual({ type: 'Page' })
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      `${root}/modules`,
      `${root}/modules`,
      `${modulePath}/resources/${mod.app_revision}/default`,
    ])
    for (const [, init] of request.mock.calls) {
      expect(init).toMatchObject({
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
      })
      expect(init?.body).toBeUndefined()
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${auth}`)
      expect(new Headers(init?.headers).has('X-Preview-Account')).toBe(false)
    }
  })
  it('只接受已启用的声明变体，不能绕开桌面声明、改投其他模块或指定绝对 URL', async () => {
    const req = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ok: true }))
    const api = new EarApi(req),
      both = { ...mod, ui: { ...mod.ui, desktop: mod.ui.default! } }
    await expect(api.apps('')).rejects.toBeInstanceOf(ApiError)
    await expect(api.appInfo(auth, '../users/me')).rejects.toBeInstanceOf(ApiError)
    await expect(api.appPage(auth, both, 'default')).rejects.toBeInstanceOf(ApiError)
    await expect(api.appPage(auth, mod, 'desktop')).rejects.toBeInstanceOf(ApiError)
    await expect(api.appPage(auth, mod, '../../foo' as 'desktop')).rejects.toBeInstanceOf(ApiError)
    await expect(api.appPage(auth, { ...mod, enabled: false }, 'default')).rejects.toBeInstanceOf(
      ApiError,
    )
    await expect(
      api.appPage(auth, { ...mod, app_revision: 'https://other.invalid' }, 'default'),
    ).rejects.toBeInstanceOf(ApiError)
    expect(req).not.toHaveBeenCalled()
    await api.appPage(auth, both, 'desktop')
    expect(req.mock.calls[0]?.[0]).toBe(`${modulePath}/resources/${mod.app_revision}/desktop`)
    await expect(
      mock({ modules: [wire] }).appInfo(auth, 'different.module.main'),
    ).rejects.toMatchObject({ status: 404, code: 'app-changed' })
  })
  it('404 不等于空目录，也不自动降级到其他服务', async () => {
    await expect(mock({ modules: [] }).apps(auth)).resolves.toEqual([])
    const req = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }))
    await expect(new EarApi(req).apps(auth)).rejects.toMatchObject({
      status: 404,
      message: expect.stringContaining('不支持应用目录'),
    })
    expect(req).toHaveBeenCalledOnce()
  })
  it.each([
    { modules: [wire, wire] },
    { modules: [wire, { ...processor, id: wire.id }] },
    { modules: [{ ...wire, installation_id: id(5) }] },
    { modules: [{ ...wire, app_revision: id(1) }] },
    { modules: [{ ...wire, app_revision: 'F'.repeat(64) }] },
    { modules: [{ ...wire, policy_revision: 'mock-delivery' }] },
    { modules: [{ ...wire, granted_permissions: ['records.read', 'records.read'] }] },
    { modules: [{ ...wire, requested_permissions: ['all.new'] }] },
    { modules: [{ ...wire, granted_permissions: ['model.invoke'] }] },
    { modules: [{ ...wire, granted_permissions: ['data.egress'], granted_scope_ids: ['old'] }] },
    { modules: [{ ...wire, granted_scopes: [scope] }] },
    { modules: [{ ...wire, granted_permissions: ['data.egress'], granted_scopes: [] }] },
    {
      modules: [
        {
          ...wire,
          granted_permissions: ['data.egress'],
          granted_scopes: [{ ...scope, target: 'other.invalid' }],
        },
      ],
    },
    {
      modules: [
        {
          ...wire,
          granted_permissions: ['data.egress'],
          granted_scopes: [{ ...scope, purpose: '已变化' }],
        },
      ],
    },
    {
      modules: [
        {
          ...wire,
          granted_permissions: ['data.egress'],
          granted_scopes: [{ ...scope, categories: ['records'] }],
        },
      ],
    },
    { modules: [{ ...wire, exports: [{ ...mod.exports[0], slots: { read: 'load' } }] }] },
    {
      modules: [
        {
          ...wire,
          exports: [
            {
              ...mod.exports[0],
              needs: { produce: { permissions: ['data.egress'], scope_ids: ['unknown'] } },
            },
          ],
        },
      ],
    },
  ])('拒绝含混的目录、路由或授权 #%#', async (body) => {
    await expect(mock(body).apps(auth)).rejects.toMatchObject({ code: 'integrity' })
  })
  it('方法的可选权限缺省按空集合处理，方法名不绑定业务', async () => {
    const info = {
      ...wire,
      requested_permissions: [],
      egress_scopes: [],
      exports: [{ ...mod.exports[0], needs: undefined }],
    }
    expect(await mock({ modules: [info] }).appInfo(auth, mod.id)).toMatchObject({
      requested_permissions: [],
      egress_scopes: [],
      exports: [{ needs: {} }],
    })
  })
})

describe('应用授权写入', () => {
  it('离线应用按本人授权修订 DELETE，不在请求体传修订，不影响处理器授权', async () => {
    const grant = {
      id: mod.id,
      role: 'app',
      enabled: false,
      granted_permissions: ['data.egress'],
      granted_scopes: [scope],
      policy_revision: revokeRevision,
    }
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ grants: [processor, { ...grant, private: 'redact' }] }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
    const api = new EarApi(request)
    const result = await api.appGrants(auth)
    expect(result).toStrictEqual([grant])
    await expect(
      api.appRevoke(auth, result[0]!.id, result[0]!.policy_revision),
    ).resolves.toBeUndefined()
    expect(request.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      [grantsPath, 'GET', undefined],
      [`${grantsPath}/${mod.id}?base_policy_revision=${revokeRevision}`, 'DELETE', undefined],
    ])
    for (const [, init] of request.mock.calls) {
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${auth}`)
      expect(new Headers(init?.headers).has('content-type')).toBe(false)
      expect(init?.redirect).toBe('error')
    }
    await expect(mock({ grants: [grant, grant] }).appGrants(auth)).rejects.toThrow()
    await expect(
      mock({ grants: [{ ...grant, granted_scopes: [] }] }).appGrants(auth),
    ).rejects.toThrow()
  })
  it('拒绝用旧修订、错误模块身份或缺失登录请求撤销；不自动补交冲突', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(problem(409, 'policy-conflict'))
    const api = new EarApi(request)
    await expect(api.appRevoke(auth, id(1), revokeRevision)).rejects.toThrow()
    await expect(api.appRevoke(auth, mod.id, '../bad')).rejects.toThrow()
    await expect(api.appRevoke(auth, mod.id, 'C'.repeat(64))).rejects.toThrow()
    await expect(api.appRevoke('', mod.id, revokeRevision)).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
    await expect(api.appRevoke(auth, mod.id, revokeRevision)).rejects.toMatchObject({
      status: 409,
      problem: 'policy-conflict',
      code: 'app-changed',
    })
    expect(request).toHaveBeenCalledOnce()
    await expect(mock({}).appRevoke(auth, mod.id, revokeRevision)).rejects.toThrow()
  })
  it('同 ID 但外发目标、用途或数据类别改变时不承认回执', async () => {
    const change: AppPolicy = {
      ...policy,
      granted_permissions: ['data.egress'],
      granted_scope_ids: [scope.id],
    }
    for (const delta of [
      { target: 'different.invalid' },
      { purpose: '另一用途' },
      { categories: ['records', 'audio', 'image'] },
    ]) {
      const altered = { ...scope, ...delta }
      const response = {
        ...wire,
        granted_permissions: ['data.egress'],
        granted_scopes: [altered],
        egress_scopes: [altered],
      }
      await expect(mock(response).appAccess(auth, mod, change)).rejects.toMatchObject({
        code: 'integrity',
      })
      await expect(
        new EarApi(vi.fn<typeof fetch>()).appAccess(
          auth,
          { ...mod, granted_scopes: [scope], egress_scopes: [altered] },
          change,
        ),
      ).rejects.toMatchObject({ code: 'integrity' })
    }
  })
  it('提交完整策略并核对返回的模块、指纹、开关和实际授予集合，不依赖权限顺序', async () => {
    const change: AppPolicy = {
      ...policy,
      granted_permissions: ['data.egress', 'records.read'],
      granted_scope_ids: ['scope.1'],
    }
    const next = {
      ...mod,
      policy_revision: 'd'.repeat(64),
      granted_permissions: ['records.read', 'data.egress'],
      granted_scopes: [{ ...scope, categories: ['audio', 'records'] }],
    }
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ...next, icon: false }))
    expect(await new EarApi(request).appAccess(auth, mod, change)).toStrictEqual(next)
    const [url, init] = request.mock.calls[0]!
    expect(url).toBe(grantsPath + '/' + mod.id)
    expect(init?.method).toBe('PUT')
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json')
    expect(JSON.parse(String(init?.body))).toStrictEqual(change)
    for (const delta of [
      { app_revision: 'e'.repeat(64) },
      { id: 'example.other.main' },
      { enabled: false },
      { granted_permissions: ['data.egress'] },
    ]) {
      await expect(
        mock({ ...next, icon: false, ...delta }).appAccess(auth, mod, change),
      ).rejects.toThrow()
    }
  })
  it.each([
    { base_policy_revision: revokeRevision },
    { enabled: false },
    { granted_permissions: ['model.invoke'] },
    { granted_permissions: ['data.egress'] },
    { granted_scope_ids: ['scope.1'] },
    { granted_permissions: ['data.egress'], granted_scope_ids: ['retired'] },
    { granted_permissions: ['records.read', 'records.read'] },
  ])('不发送无效或过期策略 #%#', async (delta) => {
    const request = vi.fn<typeof fetch>()
    await expect(
      new EarApi(request).appAccess(auth, mod, { ...policy, ...delta } as AppPolicy),
    ).rejects.toThrow()
    expect(request).not.toHaveBeenCalled()
  })
  it('PUT access 不接受上传的 201，断流不标记成可重试上传', async () => {
    await expect(
      mock({ ...wire, granted_permissions: policy.granted_permissions }, 201).appAccess(
        auth,
        mod,
        policy,
      ),
    ).rejects.toThrow()
    const api = new EarApi(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.error(Error('private'))
            },
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
    )
    await expect(api.appAccess(auth, mod, policy)).rejects.toMatchObject({
      retryableUpload: false,
      message: expect.not.stringContaining('private'),
    })
  })
})

describe('应用调用与问题响应', () => {
  it('显式生成槽 202 只表示已接受，保留 200 业务回执；不从方法名推测槽位', async () => {
    const result = { status: 'running', task_id: id(5) }
    const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json(result, { status: 202 }))
    expect(await new EarApi(request).appCall(auth, call, 'generate')).toEqual(result)
    const [url, init] = request.mock.calls[0]!
    expect(url).toBe(root + '/app-calls')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toStrictEqual(call)
    await expect(mock({ status: 'previous' }).appCall(auth, call, 'generate')).resolves.toEqual({
      status: 'previous',
    })
    await expect(mock(result, 202).appCall(auth, call, 'save')).rejects.toThrow()
    for (const response of [
      { status: 'running' },
      { status: 'done', task_id: id(4) },
      { status: 'running', task_id: 'wrong' },
    ])
      await expect(mock(response, 202).appCall(auth, call, 'generate')).rejects.toThrow()
  })
  it('保留原确认 URI 与合法 permission_request 的类型投影，不暴露服务器文案', async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        problem(403, 'permission-denied', { permission_request: { ...missing, token: 'private' } }),
      )
    const failure = (await new EarApi(request)
      .appCall(auth, call, 'generate')
      .catch((e: ApiError) => e)) as ApiError
    expect(failure).toMatchObject({ status: 403, problem: 'permission-denied', code: 'denied' })
    expect(failure.permission).toStrictEqual(missing)
    expect(failure.message).not.toContain('private')
    expect(request).toHaveBeenCalledOnce()
  })
  it('错误来源、缺字段、未知权限、错误状态和非调用入口都不能触发权限询问', async () => {
    const body = { permission_request: missing }
    const errors = [
      problem(403, 'permission-denied', {
        ...body,
        type: 'https://other.invalid/problems/permission-denied',
      }),
      problem(403, 'permission-denied', { ...body, status: 401 }),
      problem(403, 'module-disabled', body),
      problem(409, 'policy-conflict', body),
      problem(403, 'permission-denied', {
        permission_request: { ...missing, missing_permissions: ['all'] },
      }),
      problem(403, 'permission-denied', {
        permission_request: { ...missing, policy_revision: undefined },
      }),
      problem(403, 'permission-denied', {
        permission_request: { ...missing, installation_id: id(9) },
      }),
      problem(403, 'permission-denied', {
        permission_request: { ...missing, app_revision: id(9) },
      }),
      problem(403, 'permission-denied', {
        permission_request: { ...missing, missing_permissions: [] },
      }),
      Response.json(
        { ...body, status: 403, type: 'https://example.com/problems/permission-denied' },
        { status: 403 },
      ),
    ]
    for (const response of errors) {
      const failure = await new EarApi(async () => response)
        .appCall(auth, call, 'generate')
        .catch((e: ApiError) => e)
      expect(failure).toBeInstanceOf(ApiError)
      expect(failure).not.toHaveProperty('permission', missing)
      expect((failure as ApiError).permission).toBeUndefined()
    }
    const denial = new EarApi(async () => problem(403, 'permission-denied', body))
    const failure = await denial.appAccess(auth, mod, policy).catch((e: ApiError) => e)
    expect((failure as ApiError).permission).toBeUndefined()
  })
  it.each([
    'policy-conflict',
    'revision-conflict',
    'app-revision-mismatch',
    'request-conflict',
    'generation-running',
  ])('可区分 409 %s，不能自动换 ID 重发', async (code) => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(problem(409, code))
    await expect(new EarApi(request).appCall(auth, call, 'generate')).rejects.toMatchObject({
      status: 409,
      problem: code,
      retryableUpload: false,
    })
    expect(request).toHaveBeenCalledOnce()
  })
  it('真实 401 仍交由 Identity 判定，拒绝伪装的同后缀问题', async () => {
    const api = new EarApi(async () => problem(401, 'unauthorized'))
    await expect(api.apps(auth)).rejects.toMatchObject({
      status: 401,
      code: 'session',
      unauthorized: true,
    })
    const other = new EarApi(async () =>
      problem(401, 'unauthorized', { type: 'https://else.invalid/problems/unauthorized' }),
    )
    await expect(other.apps(auth)).rejects.toMatchObject({ status: 401, unauthorized: false })
  })
  it('拒绝未声明信封字段、嵌套保留键、超长请求、错误请求标识或非有限值，不向服务器发送', async () => {
    const req = vi.fn<typeof fetch>(),
      api = new EarApi(req)
    for (const delta of [
      { user_id: 1 },
      { installation_id: id(1) },
      { service: 'host' },
      { version: '01.0' },
      { method: 'a/b' },
      { app_revision: 'delivery-r1' },
      { arguments: { request_id: 'bad' } },
      { arguments: { request_id: id(5), items: [{ token: 'private' }] } },
      { arguments: { request_id: id(5), items: [{ request_id: id(4) }] } },
      { arguments: { request_id: id(5), data: Infinity } },
      { arguments: { request_id: id(5), data: '汉'.repeat(90000) } },
    ])
      await expect(api.appCall(auth, { ...call, ...delta }, 'save')).rejects.toThrow()
    await expect(api.appCall(auth, call, 'load')).rejects.toThrow()
    await expect(api.appCall(auth, { ...call, arguments: {} }, 'save')).rejects.toThrow()
    expect(req).not.toHaveBeenCalled()
  })
  it.each([
    '{"x":1,"\\u0078":2}',
    '{"x":[{"n":1,"n":2}]}',
    '{"x":1e999}',
    '{"x":"\\ud800"}',
    '{"__proto__":{}}',
    '{"nested":' + '['.repeat(40) + '1' + ']'.repeat(40) + '}',
  ])('拒绝 JSON 重键、不安全值或深层结构 #%#', async (raw) => {
    const api = new EarApi(
      async () => new Response(raw, { headers: { 'Content-Type': 'application/json' } }),
    )
    await expect(api.appPage(auth, mod, 'default')).rejects.toThrow()
    await expect(api.appCall(auth, call, 'save')).rejects.toThrow()
  })
  it('严格限制页面和响应 MIME、字节数及重定向', async () => {
    const page = { body: 'a'.repeat(128 * 1024) }
    await expect(mock(page).appPage(auth, mod, 'default')).rejects.toThrow()
    await expect(mock(page).appCall(auth, call, 'save')).resolves.toEqual(page)
    await expect(
      mock({ data: 'a'.repeat(1024 * 1024) }).appCall(auth, call, 'save'),
    ).rejects.toThrow()
    for (const response of [
      Response.redirect('https://other.invalid'),
      new Response('<html/>', { headers: { 'content-type': 'text/html' } }),
    ])
      await expect(new EarApi(async () => response).appPage(auth, mod, 'default')).rejects.toThrow()
  })
})
