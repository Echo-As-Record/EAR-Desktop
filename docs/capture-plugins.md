# 桌面采集插件协议 v1 草案

通用协议状态为 `proposed`。本文定义桌面侧的插件接口和上游映射。代码提供插件和触发方式的类型，以及本机事件提交的报文校验参考。通用宿主调度待实现。内置来源已有下列实现。

| 采集来源 | 当前实现 |
|---|---|
| 会议录制 | macOS 14.2+ 手动指定窗口或屏幕，系统声音与麦克风可分别开启。通过辅助功能检测腾讯会议、飞书会议／Lark 的入会状态。右上角提示支持一键录制会议窗口、窗口内共享画面及系统播放声。自动开始使用唯一匹配的会议窗口。两种检测录制模式均可附加麦克风，产物为本机 WebM。 |
| 桌面操作 | macOS 手动启停，写入前台应用、空闲、锁屏和休眠区间，详情显示近期记录。 |

AI 对话另有[会话采集入口](integration.md#ai-对话采集)，支持自动发现 Codex 与 Claude Code 会话、导入通用 JSON、保存、选择发送及按来源批量同步。实时订阅、定时补拉和用量采集属于下文的协议草案。

## 和 Echo-As-Record 的分工

沿用上游的「采集渠道 → 源材料 → 输入预处理 → 时序记录 → 活动提取与生成」。桌面上的系统操作、Codex、浏览器、会议和手动输入都是采集渠道。EAR Desktop 宿主负责设备权限、采集策略、本机存储和出站队列。服务器上的可信预处理模块负责来源校验及转换，① Storage 按单写者规则入库，④ 活动提取与生成负责跨渠道活动和笔记。专用分析可先在本机提供用量、站点等视图，涉及云端记录的专用分析沿用上游「应用」模块，只读获准的数据并写入自有结果。需要调用云端模型时沿用 ⑦ 模型网关。

```text
插件或外部连接器 → EAR Desktop 宿主 → 本机源材料和结果视图
                                  └→ 获准的出站队列 → ⑥ API / 可信部署入口
                                                       → 预处理 → ① Storage → ④ 提取与生成
```

采用上游的稳定模块标识和 `metadata.id`、`name`、`description`、`version` 命名。桌面运行协商和权限在独立的 `capture-plugin.json` 描述。已存在的上游模块保持自己的 `manifest.json` 和管理入口。一个桌面渠道可以走多个预处理模块，多个渠道也可共享预处理模块，例如桌面麦克风、会议和手动语音都走录音预处理。桌面插件的启停和授权由设备执行。服务端模块的登记、启停和可信身份仍由上游管理。

上游依据见[渠道与模块分工](https://github.com/Echo-As-Record/Echo-As-Record/blob/eb6d9c408819de4f8bec5dc566996a7fdc820f16/docs/design/channel-extensions.md)、[模块清单示例](https://github.com/Echo-As-Record/Echo-As-Record/blob/eb6d9c408819de4f8bec5dc566996a7fdc820f16/services/api/src/ear_api/installed_modules/librechat/manifest.json)和[服务端动态插件](https://github.com/Echo-As-Record/Echo-As-Record/blob/eb6d9c408819de4f8bec5dc566996a7fdc820f16/docs/design/plugins-mvp.md)。

## 开发者接口

每个插件有一份清单，声明支持的平台、协议范围、产出的数据种类及版本、希望申请的能力和可用的触发方式。宿主发现清单后关联受信任的内置实现、随包辅助程序或已配对的外部连接器。声明和实际授予的能力分别管理。可选 `config` 复用上游标量字段的名称、默认值、校验边界和 `apply` 生效方式。设备授权范围由宿主保存，包括应用、网站、工作区、时区与时段。凭据由宿主安全存储管理。设置界面由宿主生成。 [上游设置字段结构](https://github.com/Echo-As-Record/Echo-As-Record/blob/eb6d9c408819de4f8bec5dc566996a7fdc820f16/services/api/src/ear_api/module_settings.py#L52-L64)

```json
{
  "metadata": {
    "id": "browser",
    "name": "浏览器",
    "description": "记录获准网站的浏览活动",
    "version": "0.1.0"
  },
  "protocol": { "min": 1, "max": 1 },
  "platforms": ["darwin", "win32"],
  "emits": [{ "kind": "browser.visit", "schema_version": 1 }],
  "triggers": [{ "kind": "event", "event_kind": "browser.tab_changed" }],
  "requested_grants": ["browser.origin", "browser.url"]
}
```

内置插件使用同一套类型直接调用宿主。独立进程采用 UTF-8、每行一条的 JSON-RPC 2.0。请求 ID 为字符串，单帧上限 64 KiB。浏览器 Native Messaging 使用浏览器的长度前缀报文，由配对桥转换。插件身份来自宿主启动或配对的连接，安装 ID、账号、接收时间、同步目标等可信元数据由宿主确定。事件时间取自源材料。

| 方法 | 调用方向 | 用途 |
|---|---|---|
| `capture/hello` | 插件 → 宿主 | 首次协商协议版本。宿主核对已安装插件身份、兼容范围，返回选定版本或拒绝。 |
| `plugin/start` | 宿主 → 插件 | 为持续监听或外部推送连接发放 `lease`，发送实际已授予的能力和生效配置，插件确认设置已生效。 |
| `plugin/run` | 宿主 → 插件 | 执行一次手动、事件或定时任务。宿主发送 `run_id`、触发参数、独立短租约和适用的配置与授权。 |
| `plugin/stop` | 宿主 → 插件 | 撤销指定 `lease`。宿主先阻止旧租约提交，再等待对应监听或任务停止。 |
| `capture/publish` | 插件 → 宿主 | 提交一条源材料的一个修订。成功回执 `{ record_id, outcome }` 中 `outcome` 为 `written` 或 `deduplicated`。 |
| `capture/request` | 插件 → 宿主 | 申请指定宿主操作。首个操作为 `meeting.recording`，以会议候选、匹配的能力和当前授权为输入。回执只及于候选受理。提示、录制和上传由宿主决定和执行。 |

`capture/publish` 示例使用与上游 `EvidenceSubmission` 一致的 `source_id`、`revision`、`event_start`、`event_end`。`kind` 和 `schema_version` 是桌面插件载荷的类型及版本。相同起止时间代表一个时点，区间采用 `[start, end)` 和 UTC `Z`。原始来源 ID 跨重试保持稳定。修订只变更内容，时间校正另行处理。

```json
{
  "jsonrpc": "2.0",
  "id": "request-41",
  "method": "capture/publish",
  "params": {
    "lease": "example-lease",
    "sample": {
      "kind": "browser.visit",
      "schema_version": 1,
      "source_id": "visit-41",
      "revision": 1,
      "event_start": "2026-11-30T01:10:00Z",
      "event_end": "2026-11-30T01:16:42Z",
      "payload": { "origin": "https://docs.example.org" }
    }
  }
}
```

宿主按 `(installation_id, kind, source_id, revision)` 去重，写入本机库后才应答。同键同内容回原回执，同键异内容或跨修订改变原时间范围则报冲突。请求 ID 只用于匹配响应。宿主在采集和提交两个阶段重新检查启用状态与范围，拒绝过期租约。跨服务重试沿用同一来源标识和已封口内容。断网、登出或切换账号时，旧账号的出站任务保持原目标并暂停等待。分析产物引用具体记录 ID 和版本。

附件经宿主挑选、截图、录音或导入后得到不透明的 `attachment_ids`，归属于当前草稿和插件。宿主检验类型、大小和引用权限，先封存文件再提交记录。协议中的 JSON 只传引用。V1 的 TypeScript 和报文校验参考见 [`src/shared/capture-plugin.ts`](../src/shared/capture-plugin.ts)，实际宿主还需验证已登记的 `payload` 类型、连接身份、租约、附件权限和策略。

报文出错沿用 JSON-RPC 的解析、无效请求和未知方法错误。业务错误为协议不兼容 `-32001`、租约失效 `-32002`、权限不足 `-32003`、修订冲突 `-32004`、暂时繁忙 `-32005`。暂时繁忙或回执未知时重试原内容。租约失效后等待新租约。新增渠道通过以 `metadata.id` 为前缀的 `kind` 声明及版本启用。宿主按 `(kind, schema_version)` 选校验和展示方式，因此新增浏览器或 IDE 适配器无需改变事件信封。新增方法和字段时应兼容既有 V1 调用方，改变已有语义时协商新版协议。

## 触发方式和运行生命周期

同一插件可以声明多个 `triggers`。启用表示它可以在用户授权范围内运行。独立进程是否常驻取决于它接入数据的方式，每次执行的时长由实际任务决定。

| 触发方式 | 典型用法 | 宿主如何运行 |
|---|---|---|
| `continuous` 持续监测 | 电脑活动跟踪前台窗口变化，会议插件持续观察入会状态 | 需要监听期间发放持续租约，采集器优先订阅系统事件，可用轻量轮询补足丢失通知。 |
| `manual` 手动触发 | 保存手记、截图、选文件、立即同步 | 宿主确认用户操作，仅授权本次选中的来源或附件，按需执行一次任务。 |
| `event` 事件触发 | 连接器收到标签页变化或已获权的会议事件 | 宿主把已校验的事件交给订阅该类型的插件。连接器已经生成记录时也可通过已配对的连接直接提交。 |
| `scheduled` 定时轮询 | 每隔一段时间查询获准会话中的新增记录 | 用户启用计划后，由宿主定时发起一次有时限的任务。插件持已有游标增量读取，并在相关记录获回执后提交新游标。 |

例如会议插件可以持续监听本机窗口，同时接收平台入会事件，也允许用户手动开始。发现候选后经 `capture/request` 申请宿主录制，录制持续到离会或用户停止。Codex 插件可组合实时会话事件、定时补拉和「立即同步」。每种方式均沿用 `capture/publish`、来源标识、去重和上游映射。

`plugin/run` 为每次任务发独立短租约，完成或超时后失效。暂停或停用插件先撤销受影响的租约。单次任务超时不撤销同一插件的常驻监听租约。宿主仅对插件已声明、用户已授权的触发调度。省略 `triggers` 的连接器仍可按原有授权推送，宿主不会为它主动调度任务。

同一轮询计划同时只运行一次。失败退避并沿用已确认的游标，手动同步与定时同步共用同一来源的游标和执行锁。`run_id` 用于追踪一次逻辑执行，重试沿用同一个 ID。实时推送和轮询读到同一条记录时沿用同一个 `source_id` 和 `revision`。游标只在该次任务成功且记录入库回执齐全后更新。宿主停止运行时，实时桌面活动留下空档。重新启动后仅在授权范围内从已有历史做有界补拉，错过的轮询合并为一次增量任务。需要在 Desktop 退出时仍接收的平台事件，由获准的服务端连接器处理。

## 权限、隐私和采集冲突

**Desktop 宿主统一决定允许范围，插件在数据源处执行。** 操作系统、浏览器或应用自身的权限提供原始能力。宿主再取全局策略、用户对插件的授权、当前应用／网站／工作区／时间范围与来源条件的交集。全局排除和暂停优先。插件可以收紧范围，例如滤除隐私标签页和未授权的 Codex 会话。设备授权与 Echo-As-Record 的账号、模块和记录读取授权各在自己的边界生效。

| 控制 | 负责人 | 首版行为 |
|---|---|---|
| 全局隐私和数据去向 | Desktop 主进程 | 管理暂停、排除范围、保存期限、读取和同步。全局暂停停止采集并挂起自动上传，历史仍可查看。 |
| 单个插件权限 | 宿主按用户选择发放 | 应用时长、窗口标题、画面、鼠标统计、麦克风、会议音频、URL 和 Codex 内容按需授予。授权采集或本机处理无需同时授权上传。跨插件读数据单独授权。 |
| 来源判断 | 受信采集器或配对连接器 | 在读正文、控件、音频或画面之前先检查策略，结合来源状态缩小范围。浏览器扩展了解标签页和浏览器授权，Codex 连接器了解账户、工作区和会话。 |
| 设备资源 | Desktop 的录音和截图服务 | 由宿主申请并持有设备或采集会话。插件通过受限请求发起操作，录音状态、提示、停止和资源归属统一管理。 |
| 云端访问 | Echo-As-Record API 和所属模块 | 独立检查账号、接收能力和已授予的读取权限。设备端的本地权限变更只直接约束桌面后续操作。 |

**三次检查对应三个实际动作。** 采集前只读取做范围判断所需的最少信息，例如前台应用 ID。范围通过后才读取内容。提交时宿主校验当前租约、字段、范围和附件归属，实际落库前复核。每次出站前按当前同步策略重新核对记录的来源范围、上传许可及目标账号。OCR 和摘要保留输入的敏感性与来源引用。更新相关授权或排除范围时，宿主先使旧租约失效，关闭或缩小实际采集，丢弃旧范围下未完成的内容和提交，并挂起受影响的待发送任务。已经发出的上传以实际回执和上游处理结果为准。保留期限和删除对已保存的数据另行生效。

外部连接器自行负责遵守操作系统和应用权限。Desktop 通过本机配对控制数据进入、留存与同步的边界。可信的原生采集服务和官方浏览器扩展在源头执行同一策略。浏览器扩展可以声明禁止在隐私模式运行，桌面窗口采集仍需要单独判断自己能否确认来源范围。 [Chrome 隐私模式清单](https://developer.chrome.com/docs/extensions/reference/manifest/incognito) · [Electron 进程能力](https://www.electronjs.org/docs/latest/tutorial/process-model)

| 冲突场景 | 宿主规则 |
|---|---|
| 手动录音、手动语音输入和自动会议同时申请录音 | 首版由宿主维持一个活动麦克风会话。先取得授权的会话继续，后来者显示占用或跳过自动录制。用户可主动结束当前会话再开启下一项。会话之间的数据共享另需明确授权。 |
| 多个插件检测到同一场会议 | 已验证的本机入会信号与会议实例 ID 用于合并请求，只显示一次提示、启动一次录音。关联不明确时保持人工确认，日历或会议窗口仅提供候选线索。 |
| 两个插件同时记录浏览器或 Codex 使用 | 桌面前台区间提供应用时长，浏览器或 Codex 明细按明确来源和对应时间挂接。站点时长是浏览器时长的明细，用量是另一种统计量。背景录音可以与前台活动并存，统计总时长按指标计算。 |
| 全局排除的网站或隐私窗口仍对桌面截图可见 | 排除也约束窗口采集。浏览器内容只在宿主能确认当前实际窗口和网站满足策略时采集，页面切换或断连后作废旧判断。状态未知时放弃 URL、标题、画面和 OCR。只有全局策略明确允许时才保留应用级时长。 |

设置页集中显示「隐私」，提供全局暂停和排除范围。采集页展示每个插件正在用的能力和暂停或阻塞原因。手动选文件只授权当前文件，手动触发截图仍经过宿主的窗口范围校验。前台切换导致截图被跳过时，已获授权且能独立定位音频来源的后台会议可继续。全局暂停同时停止这两种采集。

## 映射到上游模块

| 插件 | 桌面输出 | 上游落点 |
|---|---|---|
| 桌面活动 `desktop_activity` | `desktop_activity.interval`，前台应用、可选窗口标题、活跃估计。获准时保存 OCR 线索。 | 前台停留和交互估计供本地统计，选定线索可经可信适配器映射为 `source_evidence.context`。持续前台时长不作为云端工作时长证据。 |
| Codex `codex` | `codex.usage` 与 `codex.message` 分开授权。记录来源、已接入工作区、线程、轮次和用量含义。 | 结构化用量先留本机。获得授权的项目信息或助手回复可作为 `context`，明确选取且足以作为工作证据的用户内容可作为 `text`。 |
| 浏览器 `browser` | `browser.visit`，前台窗口当前标签页的来源、可选网页地址和停留区间。Chrome/Edge 扩展按获准站点采集，域名为默认粒度，地址路径单独开启并移除查询参数和片段。 | 站点地址和停留为本机明细或经选择的 `context`。用户主动保存的网页摘录由适配器判断是否入 `text`。 |
| 会议 `meeting` | 插件检测入会和离会。宿主录制后得到音频分段与 `meeting.recording` 引用。 | 走上游录音接收、录音预处理、转写和后续提取。入会时间和会议标题可作上下文，未录得远端声音时明确标出音频来源。 |
| 手动输入 `manual_input` | `manual_input.item`，一份草稿可包含文字、截图、语音和拖入文件，点击保存后产生一条本机记录。 | 用户选定文字或确认的 OCR 文本可进入 `text`。用户选择同步的语音可走录音接收。原始图片和通用文件先留本机，独立附件接收契约由上游定义。 |

**会议上传可沿用现有 API。** 由宿主探测⑥ `GET /v1/session` 的 `recording_upload`，仅在部署已启用、账号匹配且用户已授权时自动提交。`POST /v1/recording-uploads` 接收原始 WAV/M4A 和 `X-Recording-Started-At`，用明确的 `Origin` 和普通用户 Bearer。以同样的音频和开始时间重试得到原任务 ID。`GET /v1/recording-uploads/{id}` 的 `succeeded` 表示确认入库，分析产物另查。当前 EAR Desktop 已有的旧接收服务手动上传用于现有录音流程。 [上游原生录音上传](https://github.com/Echo-As-Record/Echo-As-Record/blob/eb6d9c408819de4f8bec5dc566996a7fdc820f16/services/api/README.md#原生录音上传默认关闭)

**其他渠道通过一个上游受信入口。** 由上游新增桌面源材料适配器，并提供受普通用户鉴权的收件，或由部署者在明确的单用户实例导入选定材料。适配器用自己的模块凭据提交①的 `POST /v1/source-evidence`，请求体仅包含 `source_id`、`revision`、`event_start`、`event_end`、`kind` 和 `text`。按可信来源、设备、账号等命名空间构造稳定的 `source_id`。Storage 认定渠道并生成 `id` 与入库时间。当前读取授权按类型管理，共享部署的逐用户、逐渠道隔离需要补充契约。现有通用证据提取也需明确启用和执行。桌面插件的本机结果可以独立使用。 [证据 Schema](https://github.com/Echo-As-Record/Echo-As-Record/blob/eb6d9c408819de4f8bec5dc566996a7fdc820f16/contracts/records/source-evidence-submission.schema.json) · [Storage 写入边界](https://github.com/Echo-As-Record/Echo-As-Record/blob/eb6d9c408819de4f8bec5dc566996a7fdc820f16/services/storage/ai-docs/interface.md#可选渠道证据入库) · [证据提取](https://github.com/Echo-As-Record/Echo-As-Record/blob/eb6d9c408819de4f8bec5dc566996a7fdc820f16/services/extraction/README.md)

一次同步应记录本机记录 ID、上游来源 ID 与返回的记录或任务 ID。⑥现有来源时间线使用已知类型的投影，新渠道可以先在本机展示。需要云端展示 URL、用量等结构化明细时，先在上游 `contracts/` 确认相应类型，再由所属模块写入并补齐⑥的投影。跨渠道活动和 Markdown 笔记继续用上游已有读取接口回显。

### 专用采集的第一版

- **Codex** 用 App Server 读取用户选定且兼容的会话，在活跃连接上监听 `thread/tokenUsage/updated`。已有会话走只读历史接口，独立 CLI 任务也可接 `codex exec --json`。累计值取同一线程的最后一条，逐轮增量按可验证的来源粒度计算，缓存和推理的子项避免重复计入。未收到用量显示未知。现有 Codex 桌面、CLI 和远程会话的覆盖按实际版本验证。 [Codex App Server](https://learn.chatgpt.com/docs/app-server) · [CLI JSON 事件](https://learn.chatgpt.com/docs/non-interactive-mode#make-output-machine-readable)
- **浏览器** 扩展通过 `optional_host_permissions` 获取选定域名权限，并与 EAR Desktop 配对。结合聚焦窗口和当前标签页采集，排除隐私窗口。浏览器应用时长与站点时长按同一时段关联，汇总避免双计。 [扩展权限](https://developer.chrome.com/docs/extensions/develop/concepts/declare-permissions) · [Native Messaging](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)
- **会议** 默认弹窗确认。用户对指定应用开启自动录制后，可靠的本机加入信号触发可取消提示及录制，持续显示状态和停止按钮。录制音频、录制共享画面和自动上传独立开启。实现见下文。

### 会议检测、录音与共享画面

钉钉的界面可配置飞书会议、腾讯会议，并在检测到会议开始后提示开启听记。钉钉公开说明确认听记支持会议录制和转写。已核对的资料没有给出第三方会议检测算法或共享画面的取源方式。独立项目 `dsh-meeting-notes` 展示了用 macOS 进程音频状态触发会议提醒的实现，可以作为本地信号原型的参考。 [钉钉 AI 听记说明](https://terms.alicdn.com/legal-agreement/terms/common_platform_service/20250513152131474/20250513152131474.html) · [独立实现](https://github.com/iceleaf916/dsh-meeting-notes)

**检测用每个应用的适配器。** macOS 用 `NSWorkspace` 发现白名单应用及其进程，`AXObserver` 观察窗口和会中控件。Windows 用 UI Automation 获得同类信号。适配器按版本核对候选控件，例如会中工具栏、离会以及共享视图，再用进程输入／输出流是否活动帮助区分候选。音频活动本身只表示流在运行。设备测试、等候室、外部播放不足以判定入会。确认实际入会后，静音、切到别的应用或短时最小化都保留会议会话。明确离会、进程退出或用户停止时结束。短时状态丢失则等待恢复，超过宽限仍无法确认时停止录制。检测期间只读取判定会中状态所需的信息。 [macOS AX 通知](https://developer.apple.com/documentation/applicationservices/axnotificationconstants_h) · [Core Audio 进程输入状态](https://developer.apple.com/documentation/coreaudio/audiohardwareprocess/isrunninginput) · [Windows UI Automation 事件](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-eventsforclients)

**有平台授权时接官方事件。** 飞书的用户授权事件可以确认当前账号入会，腾讯会议支持用户入会与共享起止 Webhook。共享事件提供会议和时间等元数据。宿主按账号、会议实例和本机窗口关联，以免另一台设备入会时误录。本机加入、离会和共享状态由各适配器统一上报，同场会议的重复信号归并。提供方云录制或逐字稿获准读取时，可以走授权导入。 [飞书用户会议事件](https://github.com/larksuite/cli/blob/main/skills/lark-event/references/lark-event-vc.md) · [腾讯会议用户入会](https://cloud.tencent.com/document/product/1095/51620) · [共享开始](https://cloud.tencent.com/document/product/1095/59453) · [共享结束](https://cloud.tencent.com/document/product/1095/59455) · [飞书会议录制](https://www.feishu.cn/hc/zh-CN/articles/360043230014) · [腾讯逐字稿权限](https://cloud.tencent.com/document/product/1095/107522)

| 内容 | macOS | Windows |
|---|---|---|
| 自己说话 | 用宿主的麦克风采集。原型可复用现有麦克风入口，长会可用原生 `AVAudioEngine` 管理分段。 | 麦克风单独采集。 |
| 对方说话 | macOS 14.2+ 用 Core Audio process tap 采指定会议进程或一组相关进程。开启系统音频授权，并保留会议应用正常播放。 | WASAPI process loopback 采指定进程树，微软示例要求至少 build 20348。Win11 可作为首批测试基线。 |
| 共享画面 | 用 ScreenCaptureKit `SCStream` 选定会议窗口或单独的共享窗口。共享嵌在会议窗口时，以帧的几何信息验证范围，在编码前裁切。 | 用 Windows Graphics Capture 的窗口选择器或 `CreateForWindow(HWND)` 取得目标，按实际帧裁切共享区域。 |

麦克风和会议应用回放采用两条逻辑音轨，共用单调时间轴。戴耳机时仍可从应用回放获取对方发言。同一进程也可能承载通知、多个会话或浏览器标签页。若无法确认回放的会议归属，则保留可确认的已授权音轨并标记缺失。采集麦克风时跟随可验证的会议内静音状态，避免把本机静音期间的声音误标为会上发言。麦克风、进程回放和画面各自检查系统权限，并在宿主显示正在录制的来源。 [现有麦克风入口](../src/renderer/recording.tsx) · [Apple Core Audio Tap](https://developer.apple.com/documentation/CoreAudio/capturing-system-audio-with-core-audio-taps) · [Windows 进程回环](https://learn.microsoft.com/en-us/samples/microsoft/windows-classic-samples/applicationloopbackaudio-sample/)

别人共享时录制本机接收到的共享区域。自己共享时由用户选定与实际共享一致的源。共享开始且确认目标后才启动视频轨，结束或切换目标时封口。窗口最小化、区域失效、覆盖层无法分离或来源含糊时暂停视频，已授权会议音频可继续。避免把会中聊天、人像宫格或桌面通知写进共享画面。 [Apple 单窗口流与帧几何](https://developer.apple.com/videos/play/wwdc2022/10155/) · [Apple 系统选择器](https://developer.apple.com/documentation/screencapturekit/sccontentsharingpicker) · [Windows 单窗口捕获](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nf-windows-graphics-capture-interop-igraphicscaptureiteminterop-createforwindow)

宿主记录同一个本机会话 ID、UTC 起点、各音轨和共享片段的时间偏移。音频分段封口后可生成 WAV/M4A 交给上游现有录音链。共享视频保存为本机附件，也可在本机对画面变化处抽帧 OCR，并沿时间戳对齐转写。当前上游录音上传接收音频，共享视频和结构化 OCR 的同步需要上游另定契约。

原型建议先做 **macOS 腾讯会议的入会提醒和双音轨**，再验证对方共享时的独立窗口或固定裁切区，最后补飞书和 Windows 适配器。用受控双端会议验证进程状态、等候室、静音、耳机、窗口最小化、重复入会信号和共享切换。验收应能验证共享停止后视频封口但音频继续，以及捕获受限时的可见状态。

## 安装和开启

「采集」列出已安装渠道和运行状态，点击某个来源进入该源的设置。内置的手动输入、电脑活动和会议插件随 EAR Desktop 签名发行，用户首次开启时选择应用、时间范围和内容级别，再按需申请系统权限。浏览器和其他外部连接器通过各自的可信发行渠道安装，在 EAR Desktop 的「添加插件」完成本机配对，显示发布者、插件 ID、兼容版本、请求能力和范围后由用户开启。

开发者首批通过本地开发配对接入，使用 SDK 发 JSON-RPC，附清单及合成用例。连接器只获准提交自己已授权的种类。外部连接采用仅当前用户可访问的本机端点和独立可撤销的配对凭证。浏览器桥另匹配允许的扩展 ID。宿主内执行的程序首批仅接受随包签名的受信实现。后续开放可下载的第三方执行组件时，需要可验证的隔离和能力代理。签名证明发布身份，能力控制由宿主执行。 [Electron 进程权限](https://www.electronjs.org/docs/latest/api/utility-process)

安装、开启、系统授权、自动录音和自动上传互相独立。建议新装默认关闭。升级新增权限时只在用户确认后生效。失去权限时显示原因并停止对应能力。暂停或停用后停止采集并挂起待自动发送任务。卸载先解除配对和后台运行，删除本机历史由用户另行选择。已上传的数据按上游账号和删除流程处理。

## 实施顺序和验收

1. 手动输入和 macOS 桌面活动验证同一入口能写入一次性记录、附件引用和连续区间。验收包含回执丢失后重试、同键异内容、过期租约、越权附件和离线回看。另测修改全局排除项时迟到的 OCR 提交，以及撤销同步权限后尚未发出的上传。
2. 接浏览器、Codex 专用来源和会议，验证浏览器跨窗口切换、隐私窗口跨插件排除、Codex 用量粒度、入会误报、重复入会信号、麦克风占用、会议音轨和长录音切段。
3. 对照上游部署，用合成会议音频验收「本机封口 → ⑥ 收件 → 录音入库 → 转写 → 分析产物」，覆盖失联、重启和换号。其他渠道有了上游收件、账号隔离及明确的提取配置后，再以合成证据验收同步、修订与结果回查。

宿主调度补充验收包括仅手动插件按需运行、重复事件去重、单次任务超时后常驻监听继续、休眠恢复后增量补拉，以及授权收紧后拒绝旧任务写入。

当前报文参考可用 `npm run build && node --test scripts/capture-plugin-protocol.test.mjs` 验证。
