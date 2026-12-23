import { DatabaseSync } from 'node:sqlite'
import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import assert from 'node:assert/strict'

// A private throwaway profile, not the real Desktop DB or credential vault.
export function drafts(profile, instance) {
  const db = new DatabaseSync(join(profile, 'synthetic.sqlite'))
  db.exec('CREATE TABLE IF NOT EXISTS drafts(scope TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT')
  return {
    close: () => db.close(),
    apply({ user, mod, page }, date, action, value) {
      assert.match(date, /^\d{4}-\d\d-\d\d$/)
      const scope = JSON.stringify([
        instance,
        user,
        mod.installation_id,
        mod.app_revision,
        page.id,
        date,
      ])
      if (action === 'get')
        return JSON.parse(
          db.prepare('SELECT value FROM drafts WHERE scope=?').get(scope)?.value ?? 'null',
        )
      if (action === 'discard') db.prepare('DELETE FROM drafts WHERE scope=?').run(scope)
      else {
        assert.equal(action, 'store')
        assert(value && typeof value === 'object' && !Array.isArray(value))
        const content = JSON.stringify(value)
        assert(Buffer.byteLength(content) <= 1024 * 1024)
        db.prepare('INSERT OR REPLACE INTO drafts VALUES (?,?)').run(scope, content)
      }
      return true
    },
  }
}
