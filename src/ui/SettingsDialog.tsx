import { useEffect, useRef, useState } from 'react'
import type { CollectorSettings, Item, Policy } from '../contracts/desktop'
import { Icon } from './Icon'
import { Message } from './Connection'
import { bytes, PauseUploads } from './TransferCenter'
import type { Session } from './useSession'
import type { TransferView } from './useTransfers'
import './settings.css'

const groups = [
  { id: 'account', label: '账号', icon: 'person' },
  { id: 'capture', label: '本机读取', icon: 'mic' },
  { id: 'retention', label: '本地保存', icon: 'storage' },
  { id: 'receiver', label: '接收方', icon: 'transfers' },
  { id: 'device', label: '这台电脑', icon: 'local' },
] as const
export type SettingsGroup = (typeof groups)[number]['id']
type Props = {
  initial: SettingsGroup
  session: Session
  view: TransferView
  close: () => void
  login: () => void
  openServer: () => void
}

function Usage({ title, items }: { title: string; items: Item[] }) {
  const total = items.reduce((sum, item) => sum + item.metadata.file_size_bytes, 0)
  return (
    <div className="setting-row">
      <span>{title}</span>
      <b>
        {items.length} 份 · {bytes(total)}
      </b>
    </div>
  )
}

function Account({
  session,
  close,
  login,
  openServer,
}: Pick<Props, 'session' | 'close' | 'login' | 'openServer'>) {
  const { snapshot, busy, refresh, sync, run } = session
  const { user, origin, offline, info } = snapshot
  const [switching, setSwitching] = useState(false)
  function logout(switchServer: boolean) {
    close()
    void run(
      'logout',
      () => window.ear.logout(false),
      (next) => {
        sync(next)
        if (!next.user && switchServer) openServer()
      },
    )
  }
  return (
    <>
      <div className="setting-row">
        <div>
          <b>{user?.username ?? '未登录'}</b>
          <small>
            {user
              ? snapshot.remembered
                ? '已记住登录'
                : '仅本次登录'
              : '无需登录即可使用本机资料'}
          </small>
        </div>
        {user ? (
          <button className="quiet" disabled={busy} onClick={() => refresh()}>
            重新验证
          </button>
        ) : (
          <button disabled={busy} onClick={login}>
            前往登录
          </button>
        )}
      </div>
      {user && snapshot.expiresAt && (
        <div className="setting-row">
          <span>登录有效期至</span>
          <span>{new Date(snapshot.expiresAt).toLocaleString('zh-CN')}</span>
        </div>
      )}
      <div className="setting-row">
        <div>
          <b>当前服务器 · {offline ? '离线' : info ? '已连接' : '未连接'}</b>
          <code>{origin}</code>
        </div>
        <button
          className="quiet"
          disabled={busy}
          onClick={() => (user ? setSwitching(true) : openServer())}
        >
          更换服务器
        </button>
      </div>
      {switching ? (
        <div className="switch-warning">
          <p>更换前需要退出当前账号。原账号的任务将暂停，本地副本和授权不会转给新服务器。</p>
          <div className="actions">
            <button className="quiet" disabled={busy} onClick={() => setSwitching(false)}>
              取消
            </button>
            <button disabled={busy} onClick={() => logout(true)}>
              退出并更换服务器
            </button>
          </div>
        </div>
      ) : (
        user && (
          <div className="actions">
            <button disabled={busy} className="quiet" onClick={() => logout(false)}>
              退出登录
            </button>
          </div>
        )
      )}
    </>
  )
}

export function SettingsDialog({ initial, session, view, close, login, openServer }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [group, setGroup] = useState(initial)
  const [discard, setDiscard] = useState<SettingsGroup | 'close' | null>(null)
  const { snapshot, sync, feedback, run } = session
  const { user, collectors } = snapshot
  const { status } = view
  const busy = session.busy || view.editing
  // Only the current group's unsaved edits are local. Committed values always
  // come from the workspace's capture snapshot and transfer subscription.
  const [captureEdit, setCaptureEdit] = useState<CollectorSettings | null>(null)
  const [autoEdit, setAutoEdit] = useState<Policy['auto'] | null>(null)
  const [daysEdit, setDaysEdit] = useState<Policy['retention'] | undefined>()
  const capture = captureEdit ?? collectors.settings
  const auto = autoEdit ?? status?.policy.auto
  const days = daysEdit === undefined ? status?.policy.retention : daysEdit
  const captureChanged =
    collectors.modules.some(({ id }) => capture[id].enabled !== collectors.settings[id].enabled) ||
    capture.microphone.segmentMinutes !== collectors.settings.microphone.segmentMinutes
  const changed =
    captureChanged ||
    !!(
      status &&
      auto &&
      (days !== status.policy.retention ||
        collectors.modules.some(({ id }) => auto[id] !== status.policy.auto[id]))
    )
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])
  function navigate(next: SettingsGroup | 'close', force = false) {
    if (busy || next === group) return
    if (changed && !force) {
      setDiscard(next)
      return
    }
    setDiscard(null)
    setCaptureEdit(null)
    setAutoEdit(null)
    setDaysEdit(undefined)
    feedback('')
    if (next === 'close') close()
    else setGroup(next)
  }
  function saved(text: string) {
    setCaptureEdit(null)
    setAutoEdit(null)
    setDaysEdit(undefined)
    feedback('', text)
    if (initial !== 'account') close()
  }
  async function save() {
    if (busy || !changed) return
    if (group === 'capture') {
      await run(
        'configureCollectors',
        () => window.ear.configureCollectors(capture, 'local'),
        (next) => {
          sync(next)
          saved('已保存采集设置')
        },
      )
    } else if (user && status && auto && days !== undefined) {
      const next = { ...status.policy, auto, retention: days }
      const result = await view.control(() => window.ear.setPolicy(next))
      if (!result) return
      const accepted =
        result.policy.retention === days &&
        collectors.modules.every(({ id }) => result.policy.auto[id] === auto[id])
      saved(accepted ? '传输设置已保存' : '传输设置未变更')
    }
  }
  const policyGroup = group === 'receiver' || group === 'retention'
  return (
    <dialog
      ref={dialog}
      className="settings-dialog"
      aria-labelledby="settings-title"
      onCancel={(e) => {
        e.preventDefault()
        if (discard) setDiscard(null)
        else navigate('close')
      }}
    >
      <div className="settings-nav">
        <h2 id="settings-title">设置</h2>
        <nav aria-label="设置分组">
          {groups.map(({ id, label, icon }) => (
            <button
              key={id}
              disabled={busy || !!discard}
              aria-current={group === id ? 'page' : undefined}
              onClick={() => navigate(id)}
            >
              <Icon name={icon} />
              {label}
            </button>
          ))}
        </nav>
      </div>
      <div className="settings-body">
        <div className="row">
          <h2>{groups.find((g) => g.id === group)?.label}</h2>
          <button
            className="quiet"
            disabled={busy || !!discard}
            aria-label="关闭设置"
            onClick={() => navigate('close')}
          >
            <Icon name="close" />
          </button>
        </div>
        {discard ? (
          <div role="alert">
            <b>有尚未保存的更改</b>
            <p>离开此页将放弃这些更改。</p>
            <div className="actions">
              <button className="quiet" onClick={() => navigate(discard, true)}>
                放弃更改
              </button>
              <button onClick={() => setDiscard(null)}>继续编辑</button>
            </div>
          </div>
        ) : (
          <>
            <Message session={session} />
            {group === 'account' && (
              <Account session={session} login={login} openServer={openServer} close={close} />
            )}
            {group === 'capture' && (
              <>
                <p>这台电脑共用的采集设置。启用来源不会启动采集，也不会授权上传。</p>
                {collectors.modules.map(({ id, name }) => (
                  <label key={id} className="setting-row">
                    <span>
                      <Icon name={id === 'microphone' ? 'mic' : 'import'} />
                      启用{name}
                    </span>
                    <input
                      type="checkbox"
                      checked={capture[id].enabled}
                      disabled={busy}
                      onChange={(e) =>
                        setCaptureEdit({
                          ...capture,
                          [id]: { ...capture[id], enabled: e.target.checked },
                        })
                      }
                    />
                  </label>
                ))}
                <label className="setting-row">
                  自动封段
                  <select
                    disabled={busy}
                    value={capture.microphone.segmentMinutes}
                    onChange={(e) => {
                      const n = Number(e.target.value)
                      if (n === 5 || n === 15 || n === 30)
                        setCaptureEdit({
                          ...capture,
                          microphone: { ...capture.microphone, segmentMinutes: n },
                        })
                    }}
                  >
                    {[5, 15, 30].map((n) => (
                      <option key={n} value={n}>
                        每 {n} 分钟
                      </option>
                    ))}
                  </select>
                </label>
                <small>使用系统默认麦克风，开始录音前会再次确认。</small>
              </>
            )}
            {policyGroup &&
              (!user ? (
                <>
                  <p>
                    未归属资料永久保留在本机，不会随登录自动上传。登录后可设置当前账号的保存期限和自动上传来源。
                  </p>
                  <button className="quiet" disabled={busy} onClick={login}>
                    前往登录
                  </button>
                </>
              ) : (
                <>
                  {view.problem && <div role="alert">{view.problem}</div>}
                  {!status && !view.problem && <p>正在读取传输设置…</p>}
                  {status && group === 'retention' && (
                    <>
                      <p>
                        仅针对 {user.username}{' '}
                        在这台电脑上的账号副本，不影响未归属资料或服务器上的原始数据。
                      </p>
                      <label className="setting-row">
                        本地保留期限
                        <select
                          disabled={busy || !status.cleanupAllowed}
                          value={days ?? 'forever'}
                          onChange={(e) => {
                            const n = Number(e.target.value)
                            setDaysEdit(n === 7 || n === 30 || n === 90 ? n : null)
                          }}
                        >
                          <option value="forever">永久保留</option>
                          {[7, 30, 90].map((n) => (
                            <option key={n} value={n}>
                              {n} 天
                            </option>
                          ))}
                        </select>
                      </label>
                      {!status.cleanupAllowed && (
                        <aside>联调或用途未确认的服务器不允许自动清理。</aside>
                      )}
                      <small>
                        从本机首次确认服务器已保存时起算。到期后，只有在线核对远端完整内容、确认副本未被占用，才会移到系统回收站。
                      </small>
                    </>
                  )}
                  {status && group === 'receiver' && auto && (
                    <>
                      <div className="setting-row">
                        <div>
                          <b>{user.username}</b>
                          <code>{snapshot.origin}</code>
                        </div>
                        <PauseUploads view={view} disabled={busy || changed} />
                      </div>
                      <p>
                        {status.policy.paused ? '已全部暂停' : '全局暂停适用于所有账号'}
                        。暂停期间，已授权的新数据仍会入队，恢复后继续上传。
                      </p>
                      {collectors.modules.map(({ id, name }) => (
                        <label key={id} className="setting-row">
                          <span>{name}自动上传</span>
                          <input
                            type="checkbox"
                            disabled={busy}
                            checked={auto[id]}
                            onChange={(e) => setAutoEdit({ ...auto, [id]: e.target.checked })}
                          />
                        </label>
                      ))}
                      <small>
                        仅为当前账号授权。关闭后，该来源未完成的自动任务暂停，需手动恢复。重新开启不会补传关闭期间的数据。
                      </small>
                    </>
                  )}
                </>
              ))}
            {group === 'device' && (
              <>
                <p>仅统计当前可见的本地副本，不含数据库、暂存或其他账号的文件。</p>
                <Usage title="本机未归属" items={snapshot.localItems} />
                {user && <Usage title="当前账号" items={snapshot.items} />}
                <div className="setting-row">
                  <div>
                    <b>麦克风权限</b>
                    <small>
                      macOS：系统设置 → 隐私与安全性 → 麦克风
                      <br />
                      Windows：设置 → 隐私和安全性 → 麦克风
                    </small>
                  </div>
                </div>
              </>
            )}
            {(group === 'capture' ||
              (user &&
                status &&
                (group === 'receiver' || (group === 'retention' && status.cleanupAllowed)))) && (
              <div className="actions">
                <button className="quiet" disabled={busy} onClick={() => navigate('close', true)}>
                  取消
                </button>
                <button disabled={busy || !changed} onClick={() => void save()}>
                  {group === 'capture' ? '保存设置' : '保存传输设置'}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </dialog>
  )
}
