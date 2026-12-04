# 桌面录音笔记：从总结和采集回读同一原音的转写依据

在「总结 → 分析笔记」或「采集 → 自动录音笔记」点击「查看转写依据」，可以逐条查看引用的原转写和时间。若读到另一段录音、产物已更新，或账号没有读取权限，桌面不会显示该引用；退出登录会立即清除笔记和转写视图。无来源或无引用时不显示核实标记。

引用集成基于 445d266。见[产物与验收审计](desktop-note-citation-audit.md)。下面保留此集成分支中既有采集变更的审阅范围。

固定的 120 秒可能在大附件传完前就结束上传。现在录制和导入的 M4A 共用同一个上传入口，按实际附件大小估算传输时间（256 KiB/s），再加 60 秒，限制在 2 至 20 分钟。例：32 MiB 从 2 分钟改为 3 分 08 秒。计时覆盖 POST 和读取回执。收到接收服务明确的启用时间拒绝时，采集页解释原因并保留本机录音；手动重试沿用分段身份和原始时间。

集成分支 `codex/desktop-recording-integration`，基线 `b59e834`。

同一回执以前只显示「正在分析」。服务报告转写完成或说话人归属时，桌面现在会分别显示「转写已完成，正在分析」和「正在进行说话人归属」。

回执 GET 遇到 503 以前会停止跟踪，需要用户手动刷新。现在可见的回执面板会自动退避重试，成功后恢复正常刷新；连续六次重试仍失败时，提示手动刷新。

| 提交 | 审阅范围 |
| --- | --- |
| `05e3b42` | Einstein 的 `upload-timeout.patch`。上传源码补丁直接应用；接口文档因基线已加入导入和普通读取契约，手动保留双方内容。 |
| `34c5aff` | Einstein 的 `windows-encoder-verification.patch`。编码和验证解码使用同一个 FFmpeg 解析路径，记录版本；修正文档中的 Windows 路径示例。 |
| `050d3e7` | 在真实导入的合成 32 MiB 附件上验证计时、拒绝、保留和重试。临时 Electron 实例中点击导入、上传、回执和自动笔记。 |
| `fa72b26` | 主进程仅为 `analyzing` 放行 `attribution` 和 `asr_complete`。Win/mac 共用中文界面；缺失、未知或与 phase 矛盾的值沿用原显示。 |
| 回执读取重试（分支头） | 仅回执进度 GET 对连接问题和选定的暂时性 HTTP 错误重试。401、404、无效响应和终态不会自动重试；不会自动重复提交笔记。 |

## 审计要点

- 导入仍沿用 256 MiB 本地上限和容器检查，不触发自动上传。上传使用本机副本的实际 Blob 大小来计算等候时间，不使用封装时长或渲染器输入。上传保留封装时间或已标明的导入时间，不修改时间来绕过服务启用规则。
- 仍向预配置的 HTTPS 接收源发送固定路由，拒绝重定向。只有 HTTP 400 的有界应答（最多 4 KiB、1 秒）精确匹配已知启用时间错误才显示该诊断；其余错误使用分类后的文案，不显示原始响应或凭据。失败不写成功状态，不启动自动重试；超时后服务可能已经收件。成功回执解析沿用既有 JSON 读取，同受时间预算约束，未新增独立的应答字节上限。代理和服务端仍可早于客户端超时。
- 自动笔记读回仍使用同一普通用户会话核对回执和产物归属。测试覆盖跨回执拒读。可选子阶段仍在同一进度响应中校验，渲染器只收到已知枚举值，不把原始服务文本或分析计数当作进度展示。此 PR 不改服务端接口，也不打包 FFmpeg。既有编码验证使用本机的 N-92722-gf22fcd4483，该版本不是发行推荐。未验证真实服务、真实麦克风、系统文件对话框交互或安装包。
- 离线依赖审计返回零条漏洞记录，锁文件未变；离线结果不代表查过当前公告。构建的接收源和读取源均为 null。测试只在临时 profile 启动独立 Electron，并用 loopback HTTPS、合成音频/笔记和测试令牌。文件对话框测试只替换返回值，仍走真实按钮、IPC、导入、上传和读回路径。

## 复跑（Windows PowerShell）

准备 Node.js 22.12+、OpenSSL、本机 Electron、Playwright 和支持原生 AAC/M4A 的 FFmpeg。路径按本机替换。

~~~powershell
git log --oneline b59e834..HEAD
git diff b59e834..HEAD --check
npm ci --offline --ignore-scripts --no-audit --no-fund
Remove-Item Env:EAR_DESKTOP_API_URL,Env:EAR_DESKTOP_INGEST_URL -ErrorAction SilentlyContinue
npm run typecheck
npm run build
$env:EAR_NOTE_TEST_GUI = '1'
$env:EAR_NOTE_TEST_ELECTRON = 'C:/path/to/electron.exe'
$env:EAR_NOTE_TEST_PLAYWRIGHT = 'C:/path/to/node_modules/playwright'
$env:EAR_DESKTOP_FFMPEG_PATH = 'C:/path/to/ffmpeg.exe'
node --test scripts/m4a-import.test.mjs scripts/speaker-evidence.test.mjs scripts/recording-note.test.mjs scripts/recordings-upload.test.mjs scripts/windows-recording.test.mjs
npm audit --offline --json
~~~

回执子阶段验收：Windows x64、Electron 45.5.0、Playwright 1.63.0，用真实窗口验证两种中文文案、回退、失败状态和无分析进度条。合成回归 21/21 通过，含 GUI 与 Windows AAC 测试；类型检查、构建和差异检查通过。macOS 共用组件，本次未在 Mac 实机复跑。未推送或部署。

回执读取重试验收：在同一独立 Windows Electron 窗口，用 loopback HTTPS 实际返回 503；仅推进渲染器时钟验证退避。覆盖自动恢复、隐藏时停止发送、耗尽后暂停、401/404/无效响应、终态停轮询，以及重试期间没有笔记 POST。本轮 22 项测试全部通过，无跳过；未更新运行中的桌面应用。

## 说话人证据不可用和分页

普通用户能读取转写时，证据 GET 仍可能因 Storage 无法开启快照而返回 413。转写列表及详情继续可读，受影响的片段显示「暂无法获取说话人归属证据」。旧服务若回传缺少片段版本或解析状态的候选，桌面仍不展示姓名；要恢复正例，上游须返回同源且完整的证据。

普通 HTTPS 样本中，一组首屏严格匹配 6/10；保持时间窗和 `limit=10`、原样续传游标后，第二页补齐 4 条。候选只为仍有缺项的组有界续页，具体预算见[云端接口](integration.md)。

合成复跑：构建后运行 `node --test scripts/speaker-evidence.test.mjs`。覆盖 413、跨页正例和版本或来源不匹配、游标回环、重复证据、断页、完整空页、页数及总量和周期预算、旧字段缺失和 401。该组测试不启动 Electron 或访问私有服务。
