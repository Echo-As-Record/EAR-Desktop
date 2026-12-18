import {
  TEST_INSTANCE,
  type Account,
  type Info,
  type Login,
  type User,
} from '../../contracts/desktop'

export class SessionError extends Error {}

export interface IdentityApi {
  info(): Promise<Info>
  login(username: string, password: string, device: string): Promise<Login>
  me(token: string): Promise<User>
  logout(token: string): Promise<void>
}

export class Identity {
  private active: Login | null = null
  private server: Info | null = null

  constructor(
    private readonly api: IdentityApi,
    private readonly deviceId: string,
    private readonly instanceId: string = TEST_INSTANCE,
  ) {}

  get info() {
    return this.server
  }
  get user() {
    if (this.active && !(Date.parse(this.active.expires_at) > Date.now())) this.lock()
    return this.active?.user ?? null
  }
  lock() {
    this.active = null
  }
  account(): Account {
    const user = this.user
    if (!user) throw new SessionError('会话已失效，请重新登录。')
    return { instanceId: this.instanceId, userId: user.id }
  }

  async connect() {
    this.server = null
    const info = await this.api.info()
    if (
      info.mode !== 'normal' ||
      info.instance_id !== this.instanceId ||
      !info.api_versions.includes('dev0-1')
    ) {
      this.lock()
      throw new SessionError('实例、模式或协议不匹配，已停止连接。')
    }
    this.server = info
    return info
  }

  async login(username: string, password: string) {
    if (this.user) throw new SessionError('请先退出当前账号。')
    await this.connect()
    const result = await this.api.login(username, password, this.deviceId)
    const user = await this.api.me(result.access_token)
    if (
      user.id !== result.user.id ||
      user.username !== result.user.username ||
      !(Date.parse(result.expires_at) > Date.now())
    ) {
      throw new SessionError('无法核实登录身份，请重新登录。')
    }
    this.active = { ...result, user }
  }

  async authorized<T>(account: Account, operation: (token: string) => Promise<T>) {
    const session = this.active
    if (!session || this.user?.id !== account.userId || account.instanceId !== this.instanceId) {
      throw new SessionError('上传目标不匹配。')
    }
    await this.connect()
    const user = await this.api.me(session.access_token)
    if (user.id !== account.userId || this.active !== session || !this.user) {
      if (this.active === session) this.lock()
      throw new SessionError('账号已变化，上传已暂停。')
    }
    const result = await operation(session.access_token)
    if (this.active !== session || !this.user) throw new SessionError('会话已变化，未确认上传。')
    return result
  }

  async logout(localOnly: boolean) {
    if (this.active && !localOnly && this.user) await this.api.logout(this.active.access_token)
    this.lock()
  }
}
