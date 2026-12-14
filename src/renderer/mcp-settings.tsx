import { useEffect, useState } from 'react'
import type { McpCheck, McpClient, McpConfig } from '../shared/mcp.js'
import { Icon } from './icon.js'

const outcomes: Record<McpCheck, string> = {
  found: '已通过本机 MCP 查询到转写证据。',
  empty: '查询成功，过去 24 小时没有可见的转写证据。',
  more: '查询成功，前四页暂无匹配。还有后续结果。',
  failed: '查询失败。请检查 MCP 安装、网络和服务端证书。',
  denied: '云端拒绝了查询。请检查账号令牌和证据读取权限。',
  busy: '已有查询正在运行。',
  not_signed_in: '请登录后再测试。',
  unavailable: '本机 MCP 不可用，请检查安装。',
}

export function McpSettings({ configured, signedIn, preview }: {
  configured: boolean | null; signedIn: boolean; preview: boolean
}) {
  const [config, setConfig] = useState<McpConfig | null>()
  const [client, select] = useState<McpClient>('codex')
  const [copied, setCopied] = useState('')
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [revision, refresh] = useState(0)
  useEffect(() => {
    if (!configured || preview) return
    let live = true
    void window.ear.mcpConfig().catch(() => null).then(value => { if (live) setConfig(value) })
    return () => { live = false }
  }, [configured, preview, revision])

  async function check() {
    setBusy(true)
    setStatus('')
    try { setStatus(outcomes[await window.ear.checkMcp()]) }
    catch { setStatus(outcomes.failed) }
    finally { setBusy(false) }
  }

  return <section className="settings-group" aria-labelledby="mcp-settings">
    <h3 id="mcp-settings">MCP · AI 客户端</h3>
    <div className="cloud-row mcp-card">
      {preview ? <p>离线预览不启动 MCP。</p> : configured === false ? <p>构建时尚未配置 EAR 云端地址。</p>
        : config === undefined ? <p>正在检查本机 MCP…</p>
        : !config ? <>
          <p>未找到 ear-mcp。请安装含 MCP 的版本，源码开发可运行 <code>npm run build:mcp</code>。</p>
          <button onClick={() => refresh(value => value + 1)}>重新检测</button>
        </> : <>
          <div className="cloud-actions">
            <strong>本机 stdio 服务</strong>
            <button aria-pressed={client === 'codex'} onClick={() => { select('codex'); setCopied('') }}>Codex</button>
            <button aria-pressed={client === 'claude'} onClick={() => { select('claude'); setCopied('') }}>Claude Code</button>
          </div>
          <p>将以下配置合并到 <code>{client === 'codex' ? '~/.codex/config.toml' : '项目的 .mcp.json'}</code>，保留已有服务。</p>
          <pre>{config[client]}</pre>
          <div className="cloud-actions">
            <button onClick={async () => {
              const ok = await window.ear.copyMcp(client).catch(() => false)
              setCopied(ok ? '已复制配置，不含令牌。' : '复制失败，请重新检测安装。')
            }}><Icon name="copy" />复制配置</button>
            <span role="status">{copied}</span>
          </div>
          <p>在启动 AI 客户端的环境中设置同一账号的 <code>EAR_API_TOKEN</code>，再重启客户端。请勿将令牌写进项目文件。</p>
          <p className="muted">AI 客户端独立运行。退出桌面账号不会断开外部客户端。上游还提供说话人纠正等写入工具，使用前请确认授权。</p>
          <div className="cloud-detail">
            <strong>连接测试</strong>
            <p>{signedIn ? '使用当前桌面账号调用 find_evidence，查询过去 24 小时的一条证据。仅显示查询状态。' : '登录桌面账号后可测试查询。'}</p>
            <button disabled={!signedIn || busy} onClick={() => void check()}>{busy ? '正在查询…' : '测试 MCP 查询'}</button>
            {status && <p role="status">{status}</p>}
          </div>
        </>}
    </div>
  </section>
}
