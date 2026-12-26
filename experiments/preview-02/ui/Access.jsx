import { useState } from 'react'
import { errorText } from './bridge.mjs'

const permissions = {
  'records.read': '读取当前账号的全部记录（包括未来类型）',
  'model.invoke': '调用模型',
  'data.egress': '向指定目标外发数据',
  'background.run': '后台发起任务',
  'raw_data.read_content': '读取已知原始文件',
  'raw_data.read_metadata': '查看原始数据列表与信息',
}

function toggle(values, key) {
  return values.includes(key) ? values.filter((value) => value !== key) : [...values, key]
}

export function Access({ mod, done, cancel }) {
  const [enabled, setEnabled] = useState(mod.enabled)
  const [grants, setGrants] = useState(mod.granted_permissions)
  const [scopes, setScopes] = useState(mod.granted_scope_ids ?? [])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const egress = grants.includes('data.egress')

  function enable(next) {
    // Disabling retains existing grants but must not introduce new ones.
    if (!next) {
      setGrants(grants.filter((k) => mod.granted_permissions.includes(k)))
      setScopes(scopes.filter((k) => mod.granted_scope_ids?.includes(k)))
    }
    setEnabled(next)
  }

  async function save() {
    setBusy(true)
    try {
      await done({
        enabled,
        base_policy_revision: mod.policy_revision,
        granted_permissions: grants,
        ...(mod.egress_scopes && { granted_scope_ids: egress ? scopes : [] }),
      })
    } catch (e) {
      setError(errorText(e))
      setBusy(false)
    }
  }

  return (
    <section className="sheet">
      <small>模拟账号设置 · {mod.name}</small>
      <h2>启用与授权</h2>
      <fieldset disabled={busy}>
        <label>
          <input type="checkbox" checked={enabled} onChange={() => enable(!enabled)} />
          启用应用
        </label>
        <p>停用会锁定使用入口，不会撤回已经授予的权限。</p>
        {mod.requested_permissions.map((k) => (
          <label key={k}>
            <input
              type="checkbox"
              disabled={(!enabled || !Object.hasOwn(permissions, k)) && !grants.includes(k)}
              checked={grants.includes(k)}
              onChange={() => {
                setGrants(toggle(grants, k))
                if (k === 'data.egress') setScopes([])
              }}
            />
            {Object.hasOwn(permissions, k) ? permissions[k] : '未识别的权限（不可新增）'}
          </label>
        ))}
        {egress &&
          mod.egress_scopes?.map((s) => (
            <label className="scope" key={s.id}>
              <input
                type="checkbox"
                checked={scopes.includes(s.id)}
                disabled={!enabled && !scopes.includes(s.id)}
                onChange={() => setScopes(toggle(scopes, s.id))}
              />
              {s.target} · {s.purpose} · {s.categories.join(' / ')}
            </label>
          ))}
        {egress && !scopes.length && <small>外发必须同时勾选目标、用途及对应数据类别。</small>}
        <p>这些设置只影响本次本机模拟，不会调用真实模型或外发任何内容。</p>
        {error && <p role="alert">{error}</p>}
        <div className="actions">
          <button onClick={cancel}>返回</button>
          <button className="primary" disabled={egress && !scopes.length} onClick={save}>
            确认设置
          </button>
        </div>
      </fieldset>
    </section>
  )
}
