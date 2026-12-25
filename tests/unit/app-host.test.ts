import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type {
  AppMissing,
  AppModule,
  AppNeeds,
  AppRequest,
  AppSlot,
  AppSnapshot,
} from '../../src/contracts/apps'
import { TEST_INSTANCE, type Info } from '../../src/contracts/desktop'
import { AppHost, type AppPorts } from '../../src/modules/apps'
import { Identity, SessionError } from '../../src/modules/identity'

const date = '2026-12-25'
const id = (n: number) => `01941f29-7c00-7a31-8d92-${String(n).padStart(12, '0')}`
const load = { slot: 'load', date } as const
const write = { date, requestId: id(4), id: id(5), baseRevision: 'r1' }
const row = { id: id(6), title: '合成条目', content: '合成正文' }
const save = { ...write, slot: 'save', list: [row] } satisfies AppRequest
const generate = { ...write, slot: 'generate', timezone: 'Asia/Shanghai' } satisfies AppRequest
const snapshot = {
  draft: { id: write.id, baseRevision: 'r1', list: [row], original: [{ ...row, title: '旧标题' }] },
  pending: { time: Date.now(), request: save },
} satisfies AppSnapshot
const loaded = {
  report: { date, id: write.id, revision: 'r1', items: [row] },
  generation: { status: 'idle' },
}

class Problem extends Error {
  constructor(readonly info: ReturnType<AppPorts['classify']>) {
    super('synthetic gateway response')
  }
}

// Exercise the real Identity and descriptor binder. Only the server, secure
// store and OS confirmation dialog are replaced, with independent snapshots.
async function setup(name: 'report' | 'rehearsal' = 'report') {
  const page: {
    title: string
    requires: string[]
    calls: Partial<Record<AppSlot, { method: string; service: string }>>
  } = JSON.parse(
    readFileSync(new URL(`../fixtures/apps/${name}.page.json`, import.meta.url), 'utf8'),
  )
  const routes = Object.entries(page.calls)
  const app: AppModule = {
    id: 'demo.document.main',
    installation_id: id(1),
    app_revision: id(2),
    policy_revision: 'p1',
    name: page.title,
    version: '1.0.0',
    enabled: true,
    role: 'app',
    availability: 'available',
    granted_permissions: [],
    granted_scope_ids: [],
    egress_scopes: [],
    requested_permissions: page.calls.generate ? ['records.read'] : [],
    ui: { default: { schema_version: 1, requires: page.requires } },
    exports: [
      {
        service: page.calls.load!.service,
        version: '1.0',
        methods: routes.map(([, call]) => call.method),
        slots: Object.fromEntries(routes.map(([slot, call]) => [call.method, slot as AppSlot])),
        needs: Object.fromEntries(
          routes.map(([slot, call]): [string, AppNeeds] => [
            call.method,
            {
              permissions: slot === 'generate' ? ['records.read'] : [],
              scope_ids: [],
            },
          ]),
        ),
      },
    ],
  }
  let user = { id: 1, username: 'test_user', display_name: 'Test', is_admin: false }
  const identity = new Identity(
    {
      info: async (): Promise<Info> => ({
        instance_id: TEST_INSTANCE,
        mode: 'normal',
        api_versions: ['dev0-1'],
        server_version: 'test',
      }),
      login: async () => ({
        user,
        access_token: 'synthetic-only',
        expires_at: '2099-01-01T00:00:00Z',
      }),
      me: async () => user,
      logout: async () => {},
    },
    id(3),
  )
  await identity.login(user.username, 'test-only')
  async function switchUser() {
    await identity.logout(true)
    user = { ...user, id: 2, username: 'other_user' }
    await identity.login(user.username, 'test-only')
  }
  let sequence = 0
  const api = {
    apps: async () => [structuredClone(app)],
    appInfo: vi.fn<AppPorts['api']['appInfo']>(async () => structuredClone(app)),
    appPage: vi.fn(async () => structuredClone(page)),
    appAccess: vi.fn<AppPorts['api']['appAccess']>(async (_token, current, policy) => ({
      ...current,
      ...policy,
      policy_revision: 'p2',
    })),
    appCall: vi.fn<AppPorts['api']['appCall']>(),
  }
  const ports = {
    api,
    ticket: () => `view-${++sequence}`,
    classify: (error: unknown) => (error instanceof Problem ? error.info : {}),
    available: vi.fn(() => true),
    confirm: vi.fn<AppPorts['confirm']>(async () => true),
    draft: vi.fn<AppPorts['draft']>(() => null),
  } satisfies AppPorts
  const host = new AppHost(identity, ports)
  const open = async (response: unknown = loaded) => {
    const { ticket } = await host.open(app.installation_id)
    api.appCall.mockResolvedValueOnce(response)
    const result = await host.call(ticket, load)
    api.appCall.mockClear()
    return { ticket, result }
  }
  const missing: AppMissing = {
    app_id: app.id,
    installation_id: app.installation_id,
    app_revision: app.app_revision,
    policy_revision: app.policy_revision,
    service: 'ear.reports',
    method: 'generate',
    missing_permissions: ['records.read'],
    missing_scope_ids: [],
  }
  const deny = (overrides: Partial<AppMissing> = {}) =>
    api.appCall.mockRejectedValueOnce(
      new Problem({
        status: 403,
        problem: 'permission-denied',
        permission: { ...missing, ...overrides },
      }),
    )
  return { host, app, api, ports, open, switchUser, deny, missing }
}

describe('应用宿主：账号与页面边界', () => {
  it('列表与视图不透传调用路由，草稿按实例、用户、交付、页和日期分区', async () => {
    const { host, app, open, ports } = await setup()
    const [summary] = await host.list()
    expect(summary).not.toHaveProperty('exports')
    const { ticket } = await open()
    for (const value of [undefined, null, snapshot])
      expect(() => host.draft(ticket, '2026-12-26', value)).toThrow()
    expect(ports.draft).not.toHaveBeenCalled()
    host.draft(ticket, date, undefined)
    expect(ports.draft).toHaveBeenCalledWith(
      {
        instanceId: TEST_INSTANCE,
        userId: 1,
        installationId: app.installation_id,
        revision: app.app_revision,
        pageId: 'daily',
        date,
      },
      undefined,
    )
    const view = await host.open(app.installation_id)
    expect(view.page).not.toHaveProperty('calls')
    expect(view.ticket).not.toBe(ticket)
    host.close(ticket)
    await expect(host.call(ticket, load)).rejects.toMatchObject({ code: 'app-changed' })
    expect(() => host.draft(view.ticket, date, undefined)).toThrow()
  })

  it('草稿和待确认请求须匹配当前日期、字段名以及稳定行键，存取双向检查', async () => {
    const { open, host, ports } = await setup()
    const { ticket } = await open()
    const mismatched = {
      ...snapshot,
      draft: { ...snapshot.draft, list: [{ id: row.id, work: '标题', notes: '正文' }] },
    }
    for (const bad of [
      mismatched,
      { ...snapshot, draft: { ...snapshot.draft, original: [row, row] } },
      { ...snapshot, draft: { ...snapshot.draft, list: [{ ...row, id: 'invalid' }] } },
      { ...snapshot, pending: { time: Date.now(), request: { ...save, date: '2026-12-26' } } },
      { ...snapshot, pending: { time: Date.now(), request: load } },
    ])
      expect(() => host.draft(ticket, date, bad)).toThrow()
    expect(ports.draft).not.toHaveBeenCalled()
    ports.draft.mockReturnValueOnce(mismatched)
    expect(() => host.draft(ticket, date, undefined)).toThrow()
    host.draft(ticket, date, snapshot)
    expect(ports.draft).toHaveBeenLastCalledWith(expect.objectContaining({ date }), snapshot)
  })

  it('跨账号与错误的页面票据不能触发读取、草稿访问或授权', async () => {
    const { open, host, ports, api, switchUser } = await setup()
    const { ticket } = await open()
    await expect(host.call('wrong-ticket', generate)).rejects.toMatchObject({ code: 'app-changed' })
    await switchUser()
    await expect(host.call(ticket, save)).rejects.toMatchObject({ code: 'app-changed' })
    expect(() => host.draft(ticket, date, undefined)).toThrow()
    expect(ports.draft).not.toHaveBeenCalled()
    expect(ports.confirm).not.toHaveBeenCalled()
    expect(api.appCall).not.toHaveBeenCalled()
  })

  it('会话过期后不能用旧票据读取草稿或提交', async () => {
    const { open, host, ports, api } = await setup()
    const { ticket } = await open()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2099-01-01T00:00:00Z'))
    try {
      await expect(host.call(ticket, save)).rejects.toBeInstanceOf(SessionError)
      expect(() => host.draft(ticket, date, undefined)).toThrow(SessionError)
      expect(api.appCall).not.toHaveBeenCalled()
      expect(ports.draft).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  it('安全存储不可用或应用不可用时，不加载可写页面', async () => {
    const { host, app, ports, api } = await setup()
    ports.available.mockReturnValue(false)
    await expect(host.open(app.installation_id)).rejects.toMatchObject({ code: 'secure-storage' })
    app.availability = 'unavailable'
    await expect(host.open(app.installation_id)).rejects.toMatchObject({ code: 'app-unavailable' })
    expect(api.appPage).not.toHaveBeenCalled()
  })

  it('旧交付对应的页面不能向更新后的应用提交请求', async () => {
    const { host, open, app, api } = await setup()
    const { ticket } = await open()
    app.app_revision = id(90)
    await expect(host.call(ticket, save)).rejects.toMatchObject({ code: 'app-changed' })
    expect(api.appCall).not.toHaveBeenCalled()
    expect(() => host.draft(ticket, date, undefined)).toThrow()
  })
})

describe('应用宿主：添加、移除与授权', () => {
  it.each(['add', 'remove', 'revoke'] as const)(
    '%s 只按当前修订写完整空授权；移除还会停用',
    async (action) => {
      const { host, app, api, ports } = await setup()
      app.enabled = action !== 'add'
      app.granted_permissions = ['records.read']
      const result = await host.change(
        app.installation_id,
        app.app_revision,
        app.policy_revision,
        action,
      )
      expect(ports.confirm).toHaveBeenCalledTimes(action === 'add' ? 0 : 1)
      expect(api.appAccess).toHaveBeenCalledExactlyOnceWith('synthetic-only', app, {
        enabled: action !== 'remove',
        base_policy_revision: 'p1',
        granted_permissions: [],
        granted_scope_ids: [],
      })
      expect(result.granted_permissions).toEqual([])
      expect(result.enabled).toBe(action !== 'remove')
      expect(api.appCall).not.toHaveBeenCalled()
    },
  )
  it('目录修订过期或确认时换号，不覆盖旧策略', async () => {
    const { host, app, api, ports, switchUser } = await setup()
    await expect(
      host.change(app.installation_id, app.app_revision, 'old', 'remove'),
    ).rejects.toMatchObject({ code: 'app-changed' })
    expect(ports.confirm).not.toHaveBeenCalled()
    ports.confirm.mockImplementationOnce(async () => {
      await switchUser()
      return true
    })
    await expect(
      host.change(app.installation_id, app.app_revision, 'p1', 'remove'),
    ).rejects.toBeInstanceOf(SessionError)
    expect(api.appAccess).not.toHaveBeenCalled()
  })

  const mismatches: Partial<AppMissing>[] = [
    { app_id: 'other.example.main' },
    { installation_id: id(42) },
    { app_revision: id(43) },
    { policy_revision: 'p0' },
    { service: 'other.reports' },
    { method: 'get' },
    { missing_permissions: [] },
    { missing_permissions: ['model.invoke'] },
    { missing_permissions: ['records.read', 'records.read'] },
    { missing_scope_ids: ['extra'] },
  ]
  it.each(mismatches)('权限请求与实际目录不一致时不弹授权框、不写策略：%j', async (mismatch) => {
    const { open, host, api, ports, deny } = await setup()
    const { ticket } = await open()
    deny(mismatch)
    await expect(host.call(ticket, generate)).rejects.toMatchObject({ code: 'app-changed' })
    // The one dialog was the user's generate confirmation, not a permission prompt.
    expect(ports.confirm).toHaveBeenCalledTimes(1)
    expect(api.appAccess).not.toHaveBeenCalled()
    expect(api.appCall).toHaveBeenCalledTimes(1)
  })

  it('收到 403 后必须重新取目录，期间策略变化则不沿用旧授权请求', async () => {
    const { open, host, api, app, ports, missing } = await setup()
    const { ticket } = await open()
    api.appCall.mockImplementationOnce(async () => {
      app.policy_revision = 'p2'
      throw new Problem({ status: 403, problem: 'permission-denied', permission: missing })
    })
    await expect(host.call(ticket, generate)).rejects.toMatchObject({ code: 'app-changed' })
    expect(ports.confirm).toHaveBeenCalledTimes(1)
    expect(api.appAccess).not.toHaveBeenCalled()
  })

  it('普通读取被拒或生成未携带权限申请时，不得根据 403 自行授权', async () => {
    const { host, api, ports, open, deny } = await setup()
    const { ticket } = await open()
    api.appCall.mockRejectedValueOnce(new Problem({ status: 403, problem: 'permission-denied' }))
    await expect(host.call(ticket, generate)).rejects.toMatchObject({ code: 'app-permission' })
    expect(ports.confirm).toHaveBeenCalledTimes(1)
    ports.confirm.mockClear()
    deny()
    await expect(host.call(ticket, load)).rejects.toMatchObject({ code: 'app-changed' })
    expect(ports.confirm).not.toHaveBeenCalled()
    expect(api.appAccess).not.toHaveBeenCalled()
  })

  it('外发范围按目录核对并展示目标、用途、数据类别；仅授权确认过的范围', async () => {
    const { open, host, app, api, ports, deny } = await setup()
    app.requested_permissions.push('data.egress')
    const scope = {
      id: 'scope-1',
      target: 'model.example.invalid',
      purpose: '合成摘要',
      categories: ['测试记录'],
    }
    app.egress_scopes = [scope, { ...scope, id: 'scope-2', target: 'other.example.invalid' }]
    app.exports[0]!.needs.generate = {
      permissions: ['records.read', 'data.egress'],
      scope_ids: [scope.id],
    }
    const { ticket } = await open()
    deny({ missing_permissions: ['data.egress', 'records.read'], missing_scope_ids: [scope.id] })
    await expect(host.call(ticket, generate)).rejects.toMatchObject({ code: 'app-granted' })
    const message = ports.confirm.mock.calls[1]?.[1]
    for (const value of [scope.target, scope.purpose, ...scope.categories])
      expect(message).toContain(value)
    expect(message).not.toContain('other.example.invalid')
    expect(api.appAccess.mock.calls[0]?.[2].granted_scope_ids).toEqual([scope.id])
    expect(api.appCall).toHaveBeenCalledTimes(1)
  })

  it('拒绝额外权限不修改策略，不妨碍手写保存', async () => {
    const { open, host, api, ports, deny } = await setup()
    const { ticket } = await open()
    ports.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    deny()
    await expect(host.call(ticket, generate)).rejects.toMatchObject({ code: 'app-permission' })
    expect(api.appAccess).not.toHaveBeenCalled()
    expect(api.appCall).toHaveBeenCalledTimes(1)
    api.appCall.mockResolvedValueOnce({ ...loaded.report, revision: 'r2' })
    await expect(host.call(ticket, save)).resolves.toMatchObject({
      slot: 'save',
      doc: { revision: 'r2' },
    })
  })

  it('同意只补齐所需权限，保留其他授权，不自动重发生成请求', async () => {
    const { open, host, api, app, ports, deny } = await setup()
    app.requested_permissions.push('model.invoke', 'background.run')
    app.granted_permissions.push('model.invoke')
    const { ticket } = await open()
    deny()
    await expect(host.call(ticket, generate)).rejects.toMatchObject({ code: 'app-granted' })
    expect(ports.confirm).toHaveBeenCalledTimes(2)
    expect(ports.confirm.mock.calls[1]?.[1]).toContain('全部记录')
    expect(api.appAccess).toHaveBeenCalledExactlyOnceWith('synthetic-only', app, {
      enabled: true,
      base_policy_revision: 'p1',
      granted_permissions: ['model.invoke', 'records.read'],
      granted_scope_ids: [],
    })
    expect(api.appCall).toHaveBeenCalledTimes(1)
  })

  it('权限确认弹窗期间切换身份，阻止向任一账号写入授权', async () => {
    const { open, host, api, ports, deny, switchUser } = await setup()
    const { ticket } = await open()
    ports.confirm.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      await switchUser()
      return true
    })
    deny()
    await expect(host.call(ticket, generate)).rejects.toThrow()
    expect(ports.confirm).toHaveBeenCalledTimes(2)
    expect(api.appAccess).not.toHaveBeenCalled()
    expect(api.appCall).toHaveBeenCalledTimes(1)
  })
})

describe('应用宿主：只读降级和写入回执', () => {
  it.each(['report', 'rehearsal'] as const)(
    '%s 只读扩展保留已知文字且不能改草稿、写入或触发生成',
    async (name) => {
      const { host, api, ports, open } = await setup(name)
      const rehearsal = {
        plan: {
          id: write.id,
          revision: 'r1',
          day: date,
          tracks: [{ id: row.id, work: '合成条目', notes: '合成正文', extra: 'hidden' }],
        },
      }
      const report = {
        ...loaded,
        report: { ...loaded.report, items: [{ ...row, extra: 'hidden' }] },
      }
      const { ticket, result } = await open(name === 'report' ? report : rehearsal)
      expect(result).toMatchObject({ slot: 'load', readOnly: true })
      expect(JSON.stringify(result)).toContain('合成条目')
      expect(JSON.stringify(result)).not.toContain('hidden')
      const list = name === 'report' ? [row] : [{ id: row.id, work: '合成条目', notes: '合成正文' }]
      for (const input of [
        { ...save, list },
        { ...write, slot: 'delete' },
        ...(name === 'report' ? [generate] : []),
      ]) {
        await expect(host.call(ticket, input)).rejects.toMatchObject({ code: 'invalid-input' })
      }
      expect(() => host.draft(ticket, date, null)).toThrow()
      expect(ports.draft).not.toHaveBeenCalled()
      expect(ports.confirm).not.toHaveBeenCalled()
      expect(api.appCall).not.toHaveBeenCalled()
      if (name === 'report') {
        ports.draft.mockReturnValueOnce(snapshot)
        expect(host.draft(ticket, date, undefined)).toEqual(snapshot)
        expect(() => host.draft(ticket, date, snapshot)).toThrow()
        expect(ports.draft).toHaveBeenCalledTimes(1)
      }
    },
  )

  it.each([
    ['policy-conflict', 'app-policy'],
    ['revision-conflict', 'conflict'],
  ] as const)('409 %s：不重发、不清除原请求、不自动授权', async (problem, code) => {
    const { host, api, ports, open } = await setup()
    const { ticket } = await open()
    const snapshot = structuredClone(save)
    api.appCall.mockRejectedValueOnce(new Problem({ status: 409, problem }))
    await expect(host.call(ticket, save)).rejects.toMatchObject({ code })
    expect(save).toStrictEqual(snapshot)
    expect(api.appCall).toHaveBeenCalledTimes(1)
    expect(api.appCall.mock.calls[0]?.[1].arguments.request_id).toBe(save.requestId)
    expect(ports.draft).not.toHaveBeenCalled()
    expect(ports.confirm).not.toHaveBeenCalled()
    expect(api.appAccess).not.toHaveBeenCalled()
  })
})
