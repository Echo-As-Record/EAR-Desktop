# 桌面端：导入录音、查看收件与处理进度、生成笔记、显示已核实的说话人

桌面录音列表现在可以导入本地 M4A，手动上传后展开查看收件回执。登录后可选择跟踪一条回执，分别查看转写、分析、自动笔记与手动笔记状态；已生成的自动笔记可在回执卡片内点击阅读。只有服务提供有效的手动生成资格时才显示生成按钮。转写列表只在证据与当前片段一致时显示说话人名字。

本地分支：`codex/desktop-recording-receipts`。基线：`4d2d479`。

| 层 | 提交 | 审阅范围 |
| --- | --- | --- |
| 1 | `f61c620` | 保留现有麦克风采集；增加原生 M4A 选择和本地保存、时间来源提示、手动上传的收件回执，以及核验后的说话人标签。可独立审阅。 |
| 2 | `ea4d59a` | 在层 1 上添加单回执跟踪、手动刷新、自动笔记状态和手动笔记申请。旧服务不提供进度时，回执和既有时间线仍可使用。 |
| 3 | 自动笔记回读（本分支最新提交） | 分开显示分析状态和自动录音笔记；通过普通用户记录详情 API 在同一回执下回读正文。 |

## 上游依赖与遗漏

- 第 1 层仍用既有上传协议；说话人依赖已存在的 `/v1/evidence` 契约（本地核心上游参考 `7ed2d87`）。服务没有匹配证据时不显示姓名。没有跟进语音回放、身份编辑或归属修正。
- 第 2 层需要支持 `GET /v1/dev/recording-progress/{receipt}` 和 `POST /v1/feedback` 的服务：后者须支持 `extraction / recording_note` 的所有权、准入和幂等契约。核心上游基线没有前述进度和笔记准入；本层只根据本地契约源码和合成服务验证，未验证真实部署。缺少工作进度计数时只显示服务阶段；没有逐段假进度。手动笔记继续从「总结 → 分析笔记」查看。自动笔记使用当前回执的 automatic_note.artifact_id 和普通读取接口 GET /v1/records/artifact/{id}，只在点击时读正文。已验证读模型的 notes 包含确认的自动笔记，所以展示分析产物数时单独扣除该笔记。没有新增单篇深链接。
- 未包含上传超时补丁、后台常驻轮询、实时上传、采集源扩展、打包发布或服务端变更。M4A 检查是有界的容器检查，不保证所有音频编码可解码；封装时间不可用时明确标注使用导入时间。未测试真实麦克风、真实媒体或真实服务。

## 安全审阅

- 导入只能从主进程原生文件选择器进入，渲染器不能提交文件路径；限制扩展名、普通文件、256 MiB 及容器解析步数。先复制到暂存目录再原子发布，本地导入不会触发上传。IPC 校验已登记窗口、主 frame 和应用 URL。
- 接口仅使用构建时配置的 HTTPS origin 和固定路由，不跟随重定向。无配置构建的两个 origin 均为 null。新进度/笔记接口验证状态、回执绑定及命令字段，JSON 应答限制为 64 KiB。渲染器拿到状态、计数和用于防止读错旧卡片的产物 ID；不拿到笔记命令字段。上传和业务登录各走现有凭据路径。
- speaker 证据按片段、版本、音频、局部说话人和声纹严格比对；证据缺失、重复或冲突时不显示姓名。声纹与内部归属 ID 不作为说话人字段跨 IPC。这个检查依赖服务证据的真实性。
- 手动笔记只由显式点击触发，主进程重新查询资格，使用服务提供的请求 ID。相同账号和回执在当前会话对象中抑制并发、已受理和结果不明的重复提交；重启后靠后端同键幂等。合成 HTTPS 测试验证两个独立客户端进程发相同请求体只占一个幂等槽。旧服务 404、重定向及畸形响应均不触发提交。进度跟踪限一条，隐藏时不调度新请求，终态或出错暂停，保留手动刷新。
- 自动笔记回读先用同一普通用户会话重查回执，再用服务重新确认的 ID 读取普通 artifact。校验记录类型、可用状态、自动生成标记和 provenance.upload_id 与回执完全匹配；跨回执、陈旧 ID、无权限或畸形结果不展示正文。正文沿用时间线 Markdown 组件，不加载链接、图片或原始 HTML。
- 锁文件未改。`npm audit --offline --json` 返回零条记录；离线结果无法确认当前公开漏洞公告。此次安全验证包括本地代码审阅和上述合成负例，没有向注册表查询。

## 本地复查

在隔离 checkout 根目录执行（Node 22.12+，合成 HTTPS 测试需 OpenSSL）：

~~~powershell
git show --stat f61c620
git show --stat ea4d59a
git show --stat HEAD
git diff 4d2d479..HEAD --check
npm ci --offline --ignore-scripts --no-audit --no-fund
Remove-Item Env:EAR_DESKTOP_API_URL,Env:EAR_DESKTOP_INGEST_URL -ErrorAction SilentlyContinue
npm run typecheck
npm run build
node --test scripts/m4a-import.test.mjs scripts/speaker-evidence.test.mjs scripts/recording-note.test.mjs
npm audit --offline --json
~~~

Electron UI 验证可选：在本机准备 Electron 和 Playwright 后，将 `EAR_NOTE_TEST_ELECTRON` 指向 Electron 可执行文件、`EAR_NOTE_TEST_PLAYWRIGHT` 指向 Playwright 包目录，设置 `EAR_NOTE_TEST_GUI=1`，再跑 `node --test scripts/recording-note.test.mjs`。测试启动独立临时应用根、临时 profile 与 loopback HTTPS 服务，使用合成回执和虚构令牌。Windows 录音回归另将 `EAR_DESKTOP_FFMPEG_PATH` 指向支持 AAC 的本地 `ffmpeg.exe`，然后运行 `npm run test:win-recording`；该测试自己生成正弦波。

实际结果：类型检查、生产构建通过；合成测试 11/11（含 Electron UI，覆盖分析完成但没有自动笔记、分析受阻但有自动笔记、跨回执拒读及点击回读）通过；Windows AAC 与上传重试回归 1/1 通过。未推送、未创建远程 PR。
