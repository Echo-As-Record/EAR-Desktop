// Test driver only. The renderer and the host's public client have no control endpoint.
import { connect } from '../host/client.mjs'
import { invariant, shape, text, uuid7 } from '../shared/validation.mjs'

export async function control(port, user, body) {
  invariant(user === 'alpha' || user === 'beta')
  const job = ['finish', 'fail'].includes(body.action)
  shape(body, ['installation_id', 'action', ...(job ? ['date', 'task_id'] : [])])
  invariant(uuid7(body.installation_id))
  if (job) invariant(/^\d{4}-\d\d-\d\d$/.test(body.date) && text(body.task_id))
  else invariant(['restart', 'offline', 'online', 'upgrade'].includes(body.action))
  await connect(port)
  const res = await globalThis.fetch(`http://127.0.0.1:${port}/api/preview-02/_preview/control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Preview-Account': user },
    body: JSON.stringify(body),
    credentials: 'omit',
    redirect: 'error',
    signal: AbortSignal.timeout(4500),
  })
  const result = await res.json()
  if (!res.ok) {
    const code = result.type?.split('/').at(-1) ?? 'unknown'
    throw Object.assign(new Error(code), { status: res.status, code })
  }
  return result
}
