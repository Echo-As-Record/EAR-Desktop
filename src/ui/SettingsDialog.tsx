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
  { id: 'capture', label: '录音与导入', icon: 'mic' },
  { id: 'retention', label: '文件保留时间', icon: 'storage' },
  { id: 'receiver', label: '自动上传', icon: 'upload' },
  { id: 'device', label: '空间与权限', icon: 'local' },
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
            {user ? (snapshot.remembered ? '已记住登录' : '仅本次登录') : '仅使用本机文件'}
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
          <p>切换会退出当前账号并暂停上传。文件和授权不会转到新服务器。</p>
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
          saved('设置已保存')
        },
      )
    } else if (user && status && auto && days !== undefined) {
      const next = { ...status.policy, auto, retention: days }
      const result = await view.control(() => window.ear.setPolicy(next))
      if (!result) return
      const accepted =
        result.policy.retention === days &&
        collectors.modules.every(({ id }) => result.policy.auto[id] === auto[id])
      saved(accepted ? '设置已保存' : '设置未更改')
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
            <b>放弃还没保存的更改？</b>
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
                <p>适用于这台电脑上的所有账号</p>
                {collectors.modules.map(({ id }) => (
                  <label key={id} className="setting-row">
                    <span>
                      <Icon name={id === 'microphone' ? 'mic' : 'import'} />
                      {id === 'microphone' ? '允许麦克风录音' : '允许导入音频'}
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
                  录音分段时长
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
                        {n} 分钟一段
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
            {policyGroup &&
              (!user ? (
                <>
                  <p>
                    本机文件不会自动上传或清理。登录后可设置
                    {group === 'receiver' ? '自动上传' : '账号文件的保留时间'}。
                  </p>
                  <button className="quiet" disabled={busy} onClick={login}>
                    前往登录
                  </button>
                </>
              ) : (
                <>
                  {view.problem && <div role="alert">{view.problem}</div>}
                  {!status && !view.problem && <p>正在加载设置…</p>}
                  {status && group === 'retention' && (
                    <>
                      <label className="setting-row">
                        {user.username} 的本地文件
                        <select
                          aria-label="本地保留时间"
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
                      {!status.cleanupAllowed && <small>内测版不会自动删除本机文件。</small>}
                      {status.cleanupAllowed && (
                        <small>
                          从确认上传成功时起算。到期后仅当服务器文件完整且本机文件未被占用，才移到回收站。不影响「仅本机」或服务器文件。
                        </small>
                      )}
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
                      {status.policy.paused && <p>上传已暂停，新文件会排队等候。</p>}
                      {collectors.modules.map(({ id }) => (
                        <label key={id} className="setting-row">
                          <span>
                            <Icon name={id === 'microphone' ? 'mic' : 'import'} />
                            {id === 'microphone' ? '自动上传新录音' : '自动上传新导入的音频'}
                          </span>
                          <input
                            type="checkbox"
                            disabled={busy}
                            checked={auto[id]}
                            onChange={(e) => setAutoEdit({ ...auto, [id]: e.target.checked })}
                          />
                        </label>
                      ))}
                      <small>只上传开启后新增的账号文件。</small>
                      {collectors.modules.some(({ id }) => status.policy.auto[id] && !auto[id]) && (
                        <aside>关闭后，未完成的自动上传需要手动恢复。重新开启也不会补传。</aside>
                      )}
                    </>
                  )}
                </>
              ))}
            {group === 'device' && (
              <>
                <p>文件占用空间</p>
                <Usage title="仅本机" items={snapshot.localItems} />
                {user && <Usage title="账号文件" items={snapshot.items} />}
                <div className="setting-row">
                  <div>
                    <details>
                      <summary>如何开启麦克风权限？</summary>
                      <small>
                        {navigator.platform.startsWith('Mac')
                          ? '系统设置 → 隐私与安全性 → 麦克风'
                          : '设置 → 隐私和安全性 → 麦克风'}
                      </small>
                    </details>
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
                  保存设置
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </dialog>
  )
}
