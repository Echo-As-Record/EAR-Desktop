# EAR Desktop 的 EarLink 辅助程序

桌面主进程通过 UTF-8 换行分隔的 JSON 管理辅助程序。每条请求提供 `id`、`method` 和对象 `params`。应答带同一个 `id` 和 `result` 或 `error.message`。事件只有 `method` 和 `params`。运行诊断写入标准错误。

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `status` | 无 | 本机 `endpoint_id` 和 `peers`，每台设备有 `endpoint_id`、`name`、`connected` 和连接 `path`。 |
| `invite` | 无 | `text`、Base64 编码的 `qr_png` 和 `expires_in_ms`。 |
| `pairing.respond` | `request_id`、布尔 `approved` | `{ "accepted": true }` 表示已接收决定。等待配对完成后刷新状态。 |
| `peer.remove` | `endpoint_id` | `{ "removed": true }` 或 `{ "removed": false }`。 |
| `recording.list` | 可选 `limit`，范围 1–100，默认 100 | `recordings`，每条含 `id`、`endpoint_id`、`name`、`started_at_ms`、`ended_at_ms`、`size` 和相对状态目录的 `path`。 |
| `shutdown` | 无 | `{ "stopped": true }`，随后退出。 |

`ready` 带 `status` 的同一份状态。连接 `path` 为 `direct`、`relay` 或 `null`。`pairing.requested` 带 `request_id`、`endpoint_id`、`name` 和 `expires_in_ms`。`recording.imported` 带 `endpoint_id` 和 `id`，只在首次提交时发出。客户端重启后可直接读 `recording.list` 恢复列表。新导入记录包含 `received_at_ms` 和 `peer_name`，旧记录可缺省。`relay.check` 等待当前设备可用的 Iroh 中继，返回本次检查的 `state`。

`recording.set_receiving` 接收布尔值 `enabled` 并返回状态快照，设置会随本机配置保存。状态有 `receiving_enabled`、`receiving_files` 和 `importing_recordings`，`recording.state` 提示客户端刷新它们。暂停会中断在途文件并保留已有断点，配对继续有效。暂停期间的 `recording.import` 返回 `receiving_paused`，恢复后手机按现有重试流程补传。

使用默认部署 `https://relay.mythlink.cn:30000` 时，`ready` 之后会收到带 `endpoint_id` 和 `state` 的 `relay.admission`。状态为 `checking`、`online`、`approval_pending` 或 `unavailable`。只有中继健康检查通过并且设备尚未接入时才提示可能需要审批。收到 `online` 后可关闭提示。局域网和自定义中继不产生此事件。

## 手机录音传输

手机和桌面使用 [EarLink v1 协议](https://github.com/Echo-As-Record/EarLink/blob/0a460047e787c29d3340c040bb34bf81dae9758a/PROTOCOL.md) 配对。由手机发起数据会话。手机用既有文件流先发送封口 M4A，再发送选配的 `.jsonl.gz` Context。目录归属来自 Iroh 认证的手机设备 ID。录音上限 256 MiB，压缩 Context 上限 32 MiB。文件流确认只表示接收目录已有通过 SHA-256 校验的文件。

两个文件流确认后，手机在已有控制流上请求 `recording.import`。参数如下，时间是 UTC Unix 毫秒，三个 ID 都是 32 位小写十六进制。没有 Context 时省略 `context` 或传 `null`。

```json
{
  "id": "ba5f0699198b400ab5ebb898d37ef723",
  "started_at_ms": 1800000000000,
  "ended_at_ms": 1800000008000,
  "audio": "d2506f3cff88feca77ef2f720fedd7df",
  "context": "c4485bfc1a9791af493f89a6eb951485"
}
```

`id` 是手机持久队列中的录音 ID。`audio` 和 `context` 是 EarLink 文件流的传输 ID。桌面核对文件名、容器签名、长度和 SHA-256，保留压缩 Context 原样。录音、Context 和元数据在同一个目录提交后，才返回应用回执 `{ "id": "…", "imported": true }`。手机据此将目标桌面端的队列任务标为完成。「手机录音 → 显示原件」会打开收件目录，里面有未转码的 M4A、可选的压缩 Context 和 `recording.json`。新收件的清单记录版本、认证设备 ID、`recording.import` 参数和附件 SHA-256，较早收件仍可查看。「导出原件」将三者按原样复制到所选目录下的新文件夹。未来的 EAR 导入可以读取该目录并单独返回导入回执。

重试时保留原文件名、内容和录音 ID。同一设备用新命令请求 ID 重试相同的应用参数时，会收到同一成功回执。应用拒绝返回 `{ "imported": false, "error": "…" }`，错误码为 `missing_files`、`invalid_recording`、`conflict`、`busy`、`device_removed` 或 `storage_error`。桌面在启动时清理中断的应用提交。EarLink 接收目录保留原文件及部分文件，支持回执丢失和中途断线后的重试。云端录音上传沿用 EAR 的独立路径。

## 本地验证

安装此目录的依赖需要 EarLink 仓库读取权限。正式运行由应用提供独立的状态目录，设备密钥保存在系统凭据存储。

```sh
python3 -m venv tools/earlink/.venv
. tools/earlink/.venv/bin/activate
python -m pip install -r tools/earlink/requirements.txt
python -B -m unittest discover -s tools/earlink -v
```

在 POSIX 上可以用一次性的目录运行合成数据测试。`--allow-file-key` 将测试密钥保存在目录内，`--bind 127.0.0.1:0` 将监听限制在环回地址并选择空闲 UDP 端口。`--debug` 将详细诊断写入标准错误。

```sh
state_dir="$(mktemp -d)"
python -B tools/earlink/earlink_desktop.py --state-dir "$state_dir" --bind 127.0.0.1:0 --allow-file-key
```

## 云端发送

主进程以 `--cloud` 启动一次性子进程，通过标准输入传入 identity、pair 或 send 请求，标准输出只返回一次 JSON。账号令牌留在主进程。使用系统钥匙串保存独立的设备密钥，禁止将邀请和密钥写入日志。协议及重试规则见[云端接口](../../docs/integration.md)。
