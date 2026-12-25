import type { Account } from '../../contracts/desktop'
import type { ErrorCode } from '../../contracts/errors'
import type {
  AppCall,
  AppMissing,
  AppModule,
  AppPermission,
  AppPolicy,
  AppRequest,
  AppResult,
  AppSlot,
  AppSnapshot,
  AppSummary,
  AppView,
} from '../../contracts/apps'
import type { Identity } from '../identity'
import { bindPage, checkReply, makeCall, variant, type Binding } from './binding'

export class AppError extends Error {
  constructor(
    message: string,
    readonly code: ErrorCode = 'app-changed',
  ) {
    super(message)
  }
}
type Api = {
  apps(token: string): Promise<AppModule[]>
  appInfo(token: string, id: string): Promise<AppModule>
  appPage(token: string, app: AppModule, variant: 'desktop' | 'default'): Promise<unknown>
  appAccess(token: string, app: AppModule, policy: AppPolicy): Promise<AppModule>
  appCall(token: string, call: AppCall, slot: AppSlot): Promise<unknown>
}
type Scope = Account & { installationId: string; revision: string; pageId: string; date: string }
export type AppPorts = {
  api: Api
  ticket: () => string
  classify: (error: unknown) => { status?: number; problem?: string; permission?: AppMissing }
  confirm: (title: string, message: string, button: string) => Promise<boolean>
  available: () => boolean
  draft: (scope: Scope, value: unknown) => AppSnapshot | null
}
type Active = {
  ticket: string
  owner: Account
  app: AppModule
  binding: Binding
  loaded?: { date: string; readOnly: boolean; running: boolean; raw: unknown }
}
const permissions: Record<AppPermission, string> = {
  'records.read': '读取本账号的全部记录（包括未来新增类型）',
  'raw_data.read_metadata': '查看原始数据列表和采集信息',
  'raw_data.read_content': '读取已知原始数据的文件内容',
  'model.invoke': '调用模型服务',
  'data.egress': '向以下目标外发数据',
  'background.run': '在你离开后主动发起后台任务',
}
function summary(m: AppModule): AppSummary {
  const {
    id,
    installation_id,
    app_revision,
    policy_revision,
    name,
    version,
    enabled,
    availability,
    granted_permissions,
    granted_scope_ids,
    egress_scopes,
  } = m
  return {
    id,
    installation_id,
    app_revision,
    policy_revision,
    name,
    version,
    enabled,
    availability,
    granted_permissions,
    granted_scope_ids,
    egress_scopes,
  }
}
const equal = (left: string[], right: string[]) =>
  left.length === right.length &&
  left.every((v) => right.includes(v)) &&
  new Set(left).size === left.length

// Trust the current directory, not labels supplied by the page or by an error.
function grantFor(app: AppModule, call: AppCall, missing: AppMissing) {
  const route = app.exports.find(
    (e) =>
      e.service === call.service && e.version === call.version && e.methods.includes(call.method),
  )
  const needs = route?.needs[call.method]
  if (
    !needs ||
    app.id !== missing.app_id ||
    app.installation_id !== missing.installation_id ||
    app.app_revision !== missing.app_revision ||
    app.policy_revision !== missing.policy_revision ||
    call.service !== missing.service ||
    call.method !== missing.method
  )
    throw new AppError('应用权限已变化，请刷新后重试。')
  const required = needs.permissions.filter((p) => !app.granted_permissions.includes(p))
  const scopeIds = needs.scope_ids.filter((id) => !app.granted_scope_ids.includes(id))
  if (
    !equal(required, missing.missing_permissions) ||
    !equal(scopeIds, missing.missing_scope_ids) ||
    (!required.length && !scopeIds.length) ||
    required.some((p) => !Object.hasOwn(permissions, p) || !app.requested_permissions.includes(p))
  )
    throw new AppError('权限请求与当前应用声明不一致，未修改授权。')
  const scopes = scopeIds.map((id) => {
    const scope = app.egress_scopes.find((s) => s.id === id)
    if (!scope) throw new AppError('外发范围已失效，未修改授权。')
    return `${scope.target} · ${scope.purpose} · ${scope.categories.join('、')}`
  })
  const policy: AppPolicy = {
    enabled: true,
    base_policy_revision: app.policy_revision,
    granted_permissions: [...app.granted_permissions, ...required],
    granted_scope_ids: [...app.granted_scope_ids, ...scopeIds],
  }
  if (policy.granted_permissions.includes('data.egress') !== !!policy.granted_scope_ids.length)
    throw new AppError('外发授权范围不完整。')
  return { policy, detail: [...required.map((p) => permissions[p]), ...scopes].join('\n') }
}

function sameDelivery(a: AppModule, b: AppModule) {
  return (
    a.id === b.id && a.installation_id === b.installation_id && a.app_revision === b.app_revision
  )
}
function available(m: AppModule) {
  if (!m.enabled) throw new AppError('应用已被移除或停用，请重新查看应用列表。')
  if (m.availability === 'unavailable')
    throw new AppError('应用暂不可用，请稍后重试。', 'app-unavailable')
}

export class AppHost {
  private active: Active | null = null
  private epoch = 0
  private serial: Promise<void> = Promise.resolve()
  constructor(
    private readonly identity: Identity,
    private readonly ports: AppPorts,
  ) {}

  reset() {
    this.epoch++
    this.active = null
  }
  close(ticket: unknown) {
    if (this.active?.ticket === ticket) this.reset()
  }
  private view(ticket: unknown) {
    const owner = this.identity.account(),
      view = this.active
    if (
      !view ||
      view.ticket !== ticket ||
      owner.instanceId !== view.owner.instanceId ||
      owner.userId !== view.owner.userId
    )
      throw new AppError('应用或登录状态已变化，请重新打开。')
    return view
  }
  private online() {
    const owner = this.identity.account()
    if (this.identity.status.offline) throw new AppError('当前离线，请联网后重新验证。', 'network')
    return owner
  }
  private async current(token: string, view: Active) {
    const app = await this.ports.api.appInfo(token, view.app.installation_id)
    this.view(view.ticket)
    if (!sameDelivery(view.app, app)) throw new AppError('应用已更新，请重新打开。')
    available(app)
    return app
  }
  async list() {
    const owner = this.online()
    return this.identity.authorized(owner, async (token) =>
      (await this.ports.api.apps(token)).map(summary),
    )
  }
  async open(id: unknown): Promise<AppView> {
    const owner = this.online()
    if (typeof id !== 'string') throw new AppError('无效的应用标识。', 'invalid-input')
    this.reset()
    const epoch = this.epoch
    const next = await this.identity.authorized(owner, async (token, guard) => {
      const app = await this.ports.api.appInfo(token, id)
      guard()
      available(app)
      if (!this.ports.available())
        throw new AppError('系统安全存储不可用，无法保护应用草稿。', 'secure-storage')
      let resource: 'desktop' | 'default'
      try {
        resource = variant(app)
      } catch {
        throw new AppError('这台电脑不支持该应用的页面版本或必要能力。', 'app-incompatible')
      }
      const page = await this.ports.api.appPage(token, app, resource)
      try {
        return { owner, app, binding: bindPage(app, page), ticket: this.ports.ticket() }
      } catch {
        throw new AppError('无法安全打开这个应用，请检查页面声明和服务版本。', 'app-incompatible')
      }
    })
    if (this.epoch !== epoch) throw new AppError('页面已关闭。')
    this.active = next
    return { ticket: next.ticket, app: summary(next.app), page: next.binding.page }
  }
  async change(id: unknown, delivery: unknown, policy: unknown, action: unknown) {
    const owner = this.online()
    if (typeof id !== 'string' || (action !== 'add' && action !== 'remove' && action !== 'revoke'))
      throw new AppError('未知应用操作。', 'invalid-input')
    this.reset()
    return this.identity.authorized(owner, async (token, guard) => {
      const app = await this.ports.api.appInfo(token, id)
      guard()
      if (
        app.app_revision !== delivery ||
        app.policy_revision !== policy ||
        app.enabled === (action === 'add')
      )
        throw new AppError('应用或权限已变化，请刷新后确认。')
      if (action !== 'add') {
        const remove = action === 'remove'
        if (
          !(await this.ports.confirm(
            `${remove ? '移除应用' : '撤回授权'} · ${app.name}`,
            remove
              ? '将从当前账号移除应用并撤回全部授权。已有文档不会删除。'
              : '将收回这款应用的全部权限，保留应用及已有文档。',
            remove ? '移除' : '撤回授权',
          ))
        )
          throw new AppError('已取消。', 'paused')
        guard()
      }
      return summary(
        await this.ports.api.appAccess(token, app, {
          enabled: action !== 'remove',
          base_policy_revision: policy,
          granted_permissions: [],
          granted_scope_ids: [],
        }),
      )
    })
  }
  draft(ticket: unknown, date: unknown, value: unknown) {
    const view = this.view(ticket)
    if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date))
      throw new AppError('日期无效。', 'invalid-input')
    const { owner, app, binding } = view
    if (view.loaded?.date !== date) throw new AppError('请先核实当前文档。')
    if (value !== undefined && view.loaded.readOnly)
      throw new AppError('当前只读，草稿保持不变。', 'invalid-input')
    const validate = (candidate: unknown) => {
      if (candidate === undefined || candidate === null) return
      try {
        const { draft, pending } = candidate as AppSnapshot
        if (pending) {
          if (
            pending.request.date !== date ||
            !['save', 'delete', 'generate'].includes(pending.request.slot)
          )
            throw Error()
          makeCall(binding, pending.request)
        }
        if (draft) {
          const { key, fields } = binding.page
          for (const rows of [draft.list, draft.original]) {
            const ids = new Set<string>()
            for (const row of rows) {
              const id = row[key]
              if (
                !id ||
                !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) ||
                ids.has(id) ||
                Object.keys(row).length !== fields.length + 1 ||
                fields.some((f) => typeof row[f.name] !== 'string')
              )
                throw Error()
              ids.add(id)
            }
          }
        }
      } catch {
        throw new AppError('草稿与当前页面不匹配，已停止操作。', 'invalid-input')
      }
    }
    validate(value)
    const stored = this.ports.draft(
      {
        ...owner,
        installationId: app.installation_id,
        revision: app.app_revision,
        pageId: binding.page.id,
        date,
      },
      value,
    )
    validate(stored)
    return stored
  }

  private async ask(
    token: string,
    guard: () => void,
    view: Active,
    call: AppCall,
    missing: AppMissing,
  ): Promise<never> {
    const fresh = await this.current(token, view)
    guard()
    const { policy, detail } = grantFor(fresh, call, missing)
    if (
      !(await this.ports.confirm(
        `允许「${fresh.name}」使用以下权限？`,
        `${detail}\n\n仅授权本次操作所需的能力。授权会保留，随时可撤回。确认后不会自动重试。`,
        '允许',
      ))
    )
      throw new AppError('未授权，其他功能仍可使用。', 'app-permission')
    guard()
    this.view(view.ticket)
    const updated = await this.ports.api.appAccess(token, fresh, policy)
    guard()
    this.view(view.ticket)
    view.app = updated
    throw new AppError('已授权。请再次点击以继续。', 'app-granted')
  }

  async call(ticket: unknown, input: unknown): Promise<AppResult> {
    this.view(ticket)
    const next = this.serial.then(() => this.dispatch(ticket, input))
    this.serial = next.then(
      () => {},
      () => {},
    )
    return next
  }

  private async dispatch(ticket: unknown, input: unknown): Promise<AppResult> {
    const view = this.view(ticket)
    this.online()
    const request = input as AppRequest
    let call: AppCall
    try {
      call = makeCall(view.binding, request)
    } catch {
      throw new AppError('请检查应用输入、日期和内容长度。', 'invalid-input')
    }
    const { slot, date } = request
    const write = slot !== 'load' && slot !== 'index'
    const loaded = view.loaded
    if (write && (!loaded || loaded.date !== date || loaded.readOnly))
      throw new AppError('请先刷新并确认文档可编辑。', 'invalid-input')
    if (slot === 'generate' && loaded?.running)
      throw new AppError('已有生成任务，正在读取进度。', 'app-running')
    try {
      return await this.identity.authorized(view.owner, async (token, guard) => {
        const app = await this.current(token, view)
        guard()
        view.app = app
        if (
          slot === 'generate' ||
          slot === 'delete' ||
          (slot === 'save' &&
            view.binding.page.actions.some((a) => a.intent === 'save' && a.destructive))
        ) {
          const deleting = slot === 'delete'
          const title = deleting
            ? '删除当天的整份文档？'
            : slot === 'save'
              ? '替换当天的文档？'
              : '生成当天的内容？'
          if (
            !(await this.ports.confirm(
              title,
              `${app.name} · ${date}\n${deleting ? '删除后无法恢复。' : '成功后将覆盖当天已有内容，包括手动修改。'}`,
              deleting ? '删除' : slot === 'save' ? '保存' : '继续生成',
            ))
          )
            throw new AppError('已取消。', 'paused')
          guard()
          this.view(ticket)
        }
        let response: unknown
        try {
          response = await this.ports.api.appCall(token, call, slot)
        } catch (error) {
          guard()
          this.view(ticket)
          const { status, problem, permission } = this.ports.classify(error)
          if (write && status === 403 && problem === 'permission-denied' && permission)
            return this.ask(token, guard, view, call, permission)
          if (status === 409 && problem === 'policy-conflict')
            throw new AppError('权限已变化，写入结果尚未确认，请核对当前内容。', 'app-policy')
          if (status === 409 && problem === 'revision-conflict')
            throw new AppError('服务器内容已更新，保留本机草稿。', 'conflict')
          if (status === 409 && problem === 'generation-running')
            throw new AppError('已有生成任务。', 'app-running')
          if (status === 403 && problem === 'permission-denied' && write)
            throw new AppError('此操作未获授权。', 'app-permission')
          throw error
        }
        guard()
        this.view(ticket)
        let result: AppResult
        try {
          result = checkReply(view.binding, request, response)
        } catch {
          throw new AppError('应用返回了无法核实的内容。', write ? 'app-unknown' : 'integrity')
        }
        if (result.slot === 'load')
          view.loaded = {
            date,
            readOnly: result.readOnly,
            running: result.generation.status === 'running',
            raw: response,
          }
        return result
      })
    } catch (error) {
      const { status, problem } = this.ports.classify(error)
      if (
        status === 401 ||
        status === 403 ||
        status === 404 ||
        problem === 'app-revision-mismatch' ||
        (error instanceof AppError && error.code === 'app-changed')
      ) {
        this.close(ticket)
        if (status !== 401) throw new AppError('应用状态已变化，请重新打开。')
      }
      if (error instanceof AppError || !this.identity.user || this.identity.status.offline)
        throw error
      if (write && status !== 422 && status !== 413 && status !== 415)
        throw new AppError('写入结果未确认，请核对服务器内容。', 'app-unknown')
      throw error
    }
  }
}
