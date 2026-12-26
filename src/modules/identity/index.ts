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

export interface SessionPolicy {
  read(): Login | null
  save(session: Login): void
  clear(): void
  classify(error: unknown): 'offline' | 'temporary' | 'revoked' | 'untrusted' | 'other'
  requiresOnline?(): boolean
  requireOnline?(required: boolean): void
}

// A session is never published to callers before the remote owner is verified or
// a previously authenticated, unexpired snapshot is opened during a network outage.
export class Identity {
  private active: Login | null = null
  private server: Info | null = null
  private epoch = 0
  private cached = false
  private disconnected = false
  private notice: string | null = null
  private awaitingCheck = false

  constructor(
    private readonly api: IdentityApi,
    private readonly deviceId: string,
    private readonly instanceId: string = TEST_INSTANCE,
    private readonly policy?: SessionPolicy,
  ) {}

  get info() {
    return this.server
  }
  get pendingRecheck() {
    return this.awaitingCheck
  }
  get user() {
    if (this.active && !this.valid(this.active)) this.invalidate('会话已到期，请重新登录。')
    return this.active?.user ?? null
  }
  get status() {
    const user = this.user
    return {
      user,
      info: this.server,
      expiresAt: this.active?.expires_at ?? null,
      remembered: this.cached,
      offline: this.disconnected,
      warning: this.notice,
    }
  }
  private valid(session: Login) {
    return Date.parse(session.expires_at) > Date.now()
  }
  private check(epoch: number) {
    if (this.epoch !== epoch) throw new SessionError('会话已变化，已停止操作。')
  }

  // Closing a window only releases memory. Logout, expiry and revocation also forget disk state.
  lock() {
    this.epoch++
    this.active = null
    this.cached = false
    this.disconnected = false
    this.notice = null
  }
  private invalidate(reason: string) {
    this.lock()
    this.notice = reason
    this.forget()
  }
  private forget() {
    this.policy?.clear()
    this.policy?.requireOnline?.(false)
    this.awaitingCheck = false
  }
  // A transient HTTP failure is not token revocation and is not an offline
  // login grant. A remembered session must next pass an online identity check.
  private deferVerification(remembered: boolean) {
    this.lock()
    this.server = null
    if (!remembered) {
      this.notice = '暂时无法核验账号，请稍后重新登录。'
      return
    }
    this.awaitingCheck = true
    this.notice = '暂时无法核验账号，资料已锁定。请联网后重新验证。'
    try {
      this.policy?.requireOnline?.(true)
    } catch (error) {
      // Without the durable lock a restart could reopen the snapshot offline.
      this.policy?.clear()
      throw error
    }
  }
  account(): Account {
    const user = this.user
    if (!user) throw new SessionError('会话已失效，请重新登录。')
    return { instanceId: this.instanceId, userId: user.id }
  }

  async connect() {
    const epoch = this.epoch
    // Concurrent catalog and transfer polls can read status while /info is in
    // flight. Keep the last verified display metadata until the check settles;
    // actual operations still wait for fresh instance and user verification.
    if (!this.active) this.server = null
    let info: Info
    try {
      info = await this.api.info()
    } catch (error) {
      if (this.epoch === epoch) this.server = null
      if (this.epoch === epoch && this.active && this.policy?.classify(error) === 'untrusted')
        this.invalidate('实例已变化，已锁定账号。')
      throw error
    }
    this.check(epoch)
    if (
      info.mode !== 'normal' ||
      info.instance_id !== this.instanceId ||
      !info.api_versions.some((version) => version === 'dev0-2' || version === 'dev0-1')
    ) {
      this.server = null
      this.invalidate('实例、模式或协议不匹配。')
      throw new SessionError('实例、模式或协议不匹配，已停止连接。')
    }
    this.server = info
    return info
  }

  private async verify(session: Login, epoch: number) {
    await this.connect()
    this.check(epoch)
    if (!this.valid(session)) throw new SessionError('会话已到期，请重新登录。')
    const user = await this.api.me(session.access_token)
    this.check(epoch)
    if (
      user.id !== session.user.id ||
      user.username !== session.user.username ||
      !this.valid(session)
    ) {
      this.invalidate('无法核实原账号，请重新登录。')
      throw new SessionError('无法核实原账号，请重新登录。')
    }
    session.user = user
  }

  async login(username: string, password: string, remember = false) {
    if (this.user) throw new SessionError('请先退出当前账号。')
    this.forget()
    this.lock()
    const epoch = this.epoch
    await this.connect()
    const result = await this.api.login(username, password, this.deviceId)
    this.check(epoch)
    await this.verify(result, epoch)
    if (remember && this.policy) {
      try {
        this.policy.save(result)
        this.cached = true
      } catch {
        this.policy.clear()
        this.notice = '系统安全存储不可用，本次仅在当前窗口保持登录。'
      }
    }
    this.active = result
  }

  async restore() {
    if (this.active || !this.policy) return
    let saved: Login | null
    try {
      saved = this.policy.read()
      this.awaitingCheck = !!saved && (this.awaitingCheck || !!this.policy.requiresOnline?.())
    } catch {
      this.notice = '无法安全恢复上次的会话，请重新登录。'
      return
    }
    if (!saved) return
    if (!this.valid(saved)) {
      this.invalidate('会话已到期，请重新登录。')
      return
    }
    await this.revalidate(saved, true)
  }

  private async revalidate(session: Login, remembered: boolean) {
    const epoch = this.epoch
    try {
      await this.verify(session, epoch)
      this.check(epoch)
      if (this.awaitingCheck) {
        this.policy?.requireOnline?.(false)
        this.awaitingCheck = false
      }
      this.disconnected = false
      if (this.cached || remembered) this.notice = null
    } catch (error) {
      if (this.epoch !== epoch) throw error
      const kind = this.policy?.classify(error)
      if (
        this.valid(session) &&
        (kind === 'temporary' || (this.awaitingCheck && kind === 'offline'))
      ) {
        this.deferVerification(remembered)
        throw error
      }
      if (kind !== 'offline' || !this.valid(session)) {
        this.invalidate('无法确认当前会话，已锁定本地资料，请重新登录。')
        throw error
      }
      this.disconnected = true
      this.server = null
    }
    this.check(epoch)
    this.active = session
    this.cached = remembered
  }

  async refresh() {
    if (this.user && this.active) await this.revalidate(this.active, this.cached)
    else if (this.awaitingCheck) await this.restore()
  }

  async authorized<T>(
    account: Account,
    operation: (token: string, guard: () => void) => Promise<T>,
  ) {
    const session = this.active
    if (!session || this.user?.id !== account.userId || account.instanceId !== this.instanceId)
      throw new SessionError('传输目标不匹配。')
    const epoch = this.epoch
    const owner = account.userId
    const guard = () => {
      this.check(epoch)
      if (this.active !== session || this.user?.id !== owner)
        throw new SessionError('会话已变化，未确认传输。')
    }
    let verified = false
    try {
      await this.verify(session, epoch)
      guard()
      verified = true
      this.disconnected = false
      const result = await operation(session.access_token, guard)
      guard()
      return result
    } catch (error) {
      if (this.epoch === epoch) {
        const kind = this.policy?.classify(error)
        if (!this.valid(session)) this.invalidate('会话已到期，请重新登录。')
        else if (!verified && kind === 'temporary') this.deferVerification(this.cached)
        else if (kind === 'offline') {
          this.disconnected = true
          this.server = null
        } else if (kind === 'revoked' || kind === 'untrusted')
          this.invalidate('当前会话不可用，请重新登录。')
      }
      throw error
    }
  }

  async logout(localOnly: boolean) {
    const epoch = this.epoch
    if (this.active && !localOnly && this.user) {
      const token = this.active.access_token
      try {
        await this.connect()
        await this.api.logout(token)
      } catch (error) {
        if (this.policy?.classify(error) !== 'revoked') throw error
      }
    }
    this.check(epoch)
    this.lock()
    this.forget()
  }
}
