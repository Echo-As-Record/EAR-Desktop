import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { checkReply, makeCall } from '../shared/binding.mjs'

// Bind each window session to a single mock. The renderer passes a ticket,
// never a method, module object, destination or arbitrary filesystem path.
export function createSession(api, drafts) {
  let selected,
    account,
    epoch = 0
  const invalidate = () => {
    selected = null
    return ++epoch
  }
  function valid(key) {
    assert(selected && selected.ticket === key && selected.user === account, 'inactive')
    return selected
  }
  const handlers = {
    async list(user) {
      const current = invalidate()
      assert(user === 'alpha' || user === 'beta')
      account = user
      const mods = await api.list(user)
      assert.equal(current, epoch)
      return mods.filter((m) => m.role === 'app')
    },
    async open(installation) {
      const current = invalidate(),
        user = account
      const mod = await api.one(user, { installation_id: installation })
      assert.equal(epoch, current)
      assert(
        mod.installation_id === installation &&
          mod.enabled &&
          mod.role === 'app' &&
          mod.availability !== 'unavailable',
      )
      const page = await api.page(user, mod)
      assert.equal(epoch, current)
      selected = { ticket: randomUUID(), user, mod, page }
      return structuredClone(selected)
    },
    async access(id, body) {
      const current = invalidate(),
        user = account
      const result = await api.access(user, { installation_id: id }, body)
      assert.equal(current, epoch)
      return result
    },
    async call(key, slot, params, requestId) {
      const { mod, page, user } = valid(key)
      const req = makeCall(mod, page, slot, params)
      if (Object.hasOwn(req.arguments, 'request_id')) {
        assert.match(
          requestId,
          /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        )
        req.arguments.request_id = requestId
      }
      try {
        const result = await api.call(user, req)
        valid(key)
        checkReply(mod, page, slot, params, result)
        return result
      } catch (error) {
        valid(key)
        if ([401, 403, 404].includes(error.status) || error.code === 'app-revision-mismatch')
          invalidate()
        throw error
      }
    },
    draft(key, date, action, value) {
      return drafts.apply(valid(key), date, action, value)
    },
  }
  return { handlers, invalidate }
}
