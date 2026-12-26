import { httpsOrigin, type InstanceBinding } from '../settings'
import { ApiError, InstanceMismatch } from './errors'

// A route is independent of the API resource path. Discovery is deliberately
// anonymous; a discovered route cannot be reused as a credentialed binding.
export type Endpoint = Readonly<{ channel: 'https' | 'earlink'; address: string }>
export type TransportTarget = Endpoint &
  Readonly<{ instanceId: string | null; protocol: InstanceBinding['protocol'] }>
export type BoundTarget = TransportTarget & { readonly instanceId: string }

export interface TransportRequest {
  readonly path: string
  readonly method: 'GET' | 'POST' | 'PUT' | 'DELETE'
  readonly headers: Headers
  readonly body?: string | FormData
  readonly signal: AbortSignal
}

/** One trusted route. Implementations must honor cancellation through body reads,
 * preserve multipart streams and HTTP response semantics, and never follow redirects. */
export interface RequestTransport {
  readonly target: TransportTarget
  request(input: TransportRequest): Promise<Response>
}

function normalize(target: TransportTarget): TransportTarget {
  if (target.protocol !== 'dev0-1' && target.protocol !== 'dev0-2')
    throw new InstanceMismatch('未知协议，未建立传输绑定。')
  let address = target.address
  if (target.channel === 'https') {
    try {
      address = httpsOrigin(address)
    } catch {
      throw new ApiError('服务地址必须是无凭据、无路径的 HTTPS 来源。', false, 'invalid-input')
    }
  } else if (target.channel !== 'earlink' || !address || address.trim() !== address) {
    throw new InstanceMismatch('未知传输通道或目标。')
  }
  return Object.freeze({
    channel: target.channel,
    address,
    instanceId: target.instanceId,
    protocol: target.protocol,
  })
}

export class HttpsTransport implements RequestTransport {
  readonly target: TransportTarget

  constructor(
    target: TransportTarget,
    private readonly send: typeof fetch = fetch,
  ) {
    if (target.channel !== 'https') throw new InstanceMismatch('当前通道不支持此目标。')
    this.target = normalize(target)
  }

  async request(input: TransportRequest) {
    const { path, method, headers, body, signal } = input
    const url = this.target.address + path
    // Reject origin-relative escapes and path normalization, including dot segments.
    if (
      !path.startsWith('/') ||
      path.startsWith('//') ||
      path.includes('#') ||
      new URL(url).href !== url
    ) {
      throw new InstanceMismatch('接口路径无效。')
    }
    if (
      this.target.instanceId === null &&
      (path !== '/info' || method !== 'GET' || headers.has('authorization') || body !== undefined)
    ) {
      throw new InstanceMismatch('未绑定的通道仅可匿名发现服务。')
    }
    if (path !== '/info' && !path.startsWith(`/api/${this.target.protocol}/`))
      throw new InstanceMismatch('接口路径与已绑定的协议不匹配。')
    const response = await this.send(url, {
      method,
      headers,
      signal,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      ...(body !== undefined && { body }),
    })
    if (response.url && response.url !== url) {
      await response.body?.cancel()
      throw new InstanceMismatch('响应来源与请求目标不匹配。')
    }
    return response
  }
}

export function bindTransport(target: TransportTarget, adapter: RequestTransport | typeof fetch) {
  const expected = normalize(target)
  const transport = typeof adapter === 'function' ? new HttpsTransport(expected, adapter) : adapter
  // Check the selected route before every dispatch, not only at construction:
  // a shared adapter must never move credentials to a reconnected peer.
  function assertBinding() {
    const actual = transport.target
    if (
      actual.channel !== expected.channel ||
      actual.address !== expected.address ||
      actual.instanceId !== expected.instanceId ||
      actual.protocol !== expected.protocol
    ) {
      throw new InstanceMismatch('传输通道与已选择的服务器不匹配。')
    }
  }
  return async (input: TransportRequest) => {
    assertBinding()
    input.signal.throwIfAborted()
    const response = await transport.request(input)
    try {
      assertBinding()
      input.signal.throwIfAborted()
      return response
    } catch (error) {
      await response.body?.cancel().catch(() => undefined)
      throw error
    }
  }
}
