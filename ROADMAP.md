# EAR Desktop 重构路线图

**阶段 7：初版桌面界面已实现，发行与整体验收仍在进行。** 已分别验证客户端重启和 Staging 应用重启后的合成原件取回；手机端已提交合成样本跨设备取回结果。

| 阶段 | 进度 | 进入下一阶段前需要证明 |
| --- | --- | --- |
| 0 产品与架构 | 首期方向已确定 | [D001–D010](DECISIONS.md) 可追溯；记录创建和应用边界见 [EAR #114](https://github.com/Echo-As-Record/Echo-As-Record/issues/114) 与 [#116](https://github.com/Echo-As-Record/Echo-As-Record/issues/116) |
| 1 工程 | 已完成 | [macOS / Windows 构建及 Electron 窗口检查](https://github.com/Echo-As-Record/EAR-Desktop/actions/runs/50237613789) |
| 2 基础设施 | 已实现 | 见下方分项及 [Desktop #17](https://github.com/Echo-As-Record/EAR-Desktop/pull/17) 的平台验证结果 |
| 3 连接与身份 | 已实现 [D008 单账号方案](DECISIONS.md#d008) | 见下方验收范围，不实现多账号保存与快速切换 |
| 4 原始数据 | 本机与账号资料已实现 | 见下方覆盖范围；真实系统回收站和断电演练另验 |
| 5 采集器 | 已有麦克风与文件导入 | 共享原件提交、隔离、转移和手动上传；硬件与系统权限须另验 |
| 6 传输 | 已实现，真实 M4A 往返通过 | 见下方验证范围 |
| 6.5 可靠性 | 客户端实现和合成回归已完成 | `dev0-1` 仅供开发，正式 `/api/v1` 未发布；生产服务与保留保障仍见[服务端 #115](https://github.com/Echo-As-Record/Echo-As-Record/issues/115#issuecomment-7861159894) |
| 7 界面与验收 | 初版工作台已实现 | 按[首版交付条件](README.md#首版交付条件打通原始数据链路)完成双平台验证，区分模拟和真实实例证据 |

## 阶段 7 界面与验收

- [x] [操作入口与状态提示](README.md#工作台导航)：空资料库直接新建或导入；按当前文件显示上传状态及进度入口。设置按用途命名，应用按声明生成新增按钮。保留录音、外发、上传及删除前的确认。

- [x] 桌面界面第一版：可折叠侧栏、账号菜单和[本机快速查找](src/ui/QuickFind.tsx)；[按日分栏与键盘选中](tests/e2e/library.spec.ts)、[录音电平与分段提示](tests/e2e/microphone.spec.ts)、[应用目录、月历与就地编辑](tests/e2e/apps.spec.ts)。以合成资料验收浅色、深色和最小窗口；列表摘要不含音频回放或编辑功能。新版 UI 的实机反馈和跨设备体验另验。
- [x] 依据会后方向重组[工作台](src/ui/Workspace.tsx)：资料按位置切换、采集独立、同步状态下沉、应用动态加入侧栏。删除独立服务器记录页和专属接口，不删除用户资料。
- [x] [主程序声明式应用](README.md#使用声明式应用)：`dev0-2` 模块发现、空权限添加、本人授权独立撤销、加密草稿和冲突恢复。候选 `readonly_list` 只在[合成窗口](tests/e2e/apps.spec.ts)验证，未接入真实统计业务。
- [x] 2026-12-26 macOS 26.7.3 arm64，Electron 45.8.2，独立用户目录，在 [20002 / Core 0.9.0](https://github.com/Echo-As-Record/Echo-As-Record/issues/116#issuecomment-8064990988) 通过真实登录发现随手清单，零权限添加，空白日期新增两项、重排、保护本机草稿、保存一次、离开页面再打开，正文、顺序、条目 ID 一致，退出联调会话。未清理原件或文档。
- [ ] 另约 Phone 真机：同一合成账号、不同设备身份，互读、双向旧修订冲突、撤权锁定与重新添加。另验系统密钥跨重启恢复。单机读回和双 HTTP 会话不能代替跨设备验证。
- [x] [布局回归](tests/e2e/layout.spec.ts)覆盖访客模式、登录、最小 800×640 窗口、采集设置、传输和服务器上的原始数据，以及浅色与深色显示。
- [x] [设置对齐](https://github.com/Echo-As-Record/EAR-Desktop/pull/17#issuecomment-7978242909)：统一账号、本机读取、本地保存、接收方和这台电脑；[窗口回归](tests/e2e/settings.spec.ts)区分全局暂停与关闭自动上传，覆盖撤销编辑、快捷入口和换服确认。
- [x] 2026-12-21 [Staging 应用重启验收](https://github.com/Echo-As-Record/Echo-As-Record/issues/115#issuecomment-7905052155)：Desktop `c994a72` 与 Server `67e7841`，同账号前后独立下载的 5,777 字节合成文件、14 字段和回执一致，无补传。不涉及数据库重启或灾备恢复。
- [x] [EarRecorder #30 合成样本补验](https://github.com/Echo-As-Record/EarRecorder/issues/30#issuecomment-7984969322)：手机端同学操作 iPhone 15 Build 184 与 macOS Desktop `dfd7b1a`。全部 45 页内目标唯一、14 字段与回执一致、下载逐字节相同，Desktop 只读。[技术验收通过](https://github.com/Echo-As-Record/EarRecorder/issues/30#issuecomment-8016820040)，复用已有账号，不含专用账号隔离验收。
- [ ] 正式发行配置、安装和升级、Windows 真实联调、真实设备及异常网络验收。界面就绪不等于可正式发布。

历史实验：[D010](DECISIONS.md#d010) 的 [Preview 0.2 模块](experiments/preview-02/README.md)已完成早期两应用[验证与反馈](https://github.com/Echo-As-Record/Echo-As-Record/issues/116#issuecomment-7979340620)。现在主程序按[联调类型快照](CONTRIBUTING.md#更新类型快照)和实际目录加载应用，旧日报不再是线上联调目标。

## 阶段 6.5 审计整改

- [x] [只读源、单件恢复隔离、操作互斥及旧日志结算](tests/unit/storage-recovery.test.ts)。
- [x] [下载发布前重验](tests/unit/remote.test.ts)、[回执中断](tests/unit/http.test.ts)、[维护期间登录锁定及重启](tests/e2e/identity.spec.ts)。
- [x] [原生关窗排空](tests/e2e/microphone.spec.ts)、[本机录音跨登录过期](tests/e2e/local-recording.spec.ts)、[连续帧和延迟封段](tests/unit/recorder.test.ts)。
- [x] [环境分类与原件解码](tests/unit/environment.test.ts)、[按件复核及授权策略](tests/unit/transfer-policy.test.ts)、[分层约束](tests/unit/boundaries.test.ts)。当前无生产绑定，未确认用途的服务不触发清理。
- [ ] 真实服务和设备验收另做；不以合成时钟、模拟回收或测试环境替代生产数据保障。正式构建的应用身份、安装和升级仍在阶段 7。

## 阶段 6 检查表

- [x] 6.1–6.3 [SQLite v5 持久任务](tests/unit/queue-store.test.ts)、[暂停取消、重试及账号隔离](tests/unit/queue.test.ts)。进度为本次已读取字节，恢复重发整份文件。
- [x] 6.4 独立授权并在首次保存时创建任务，不补发历史或本机未归属资料。
- [x] 6.5–6.6 [远端分页、详情、流式下载、取消及防覆盖](tests/unit/remote.test.ts)。
- [x] 6.7 [保留策略](tests/unit/retention.test.ts)：默认永久，7/30/90 天仅用于受信目标，阶段 6.5 收紧环境判定。只用合成替身验证，不在真实数据上执行清理测试。
- [x] 6.8 macOS HTTPS `normal`：合成 M4A 5,777 字节，首次 201 后注入回执丢失，重新核验后重试 200 与原回执一致；同 ID 改采集说明 409。重启客户端、登录、列表唯一、详情 14 字段一致，独立下载逐字节比对通过。
阶段 7 的真机和跨端验收独立跟踪；队列与清理策略的模拟验证不替代真实跨平台验收。

## 阶段 5 检查表

- [x] 5.1–5.3 内置采集器静态注册、启停、独立面板和分段配置。麦克风须用户确认后申请纯音频权限。
- [x] 5.4 SQLite v4 记录任务与分段关联，任务创建时固定空间。原件独立编号和校验，不扩展公共字段。
- [x] 5.5–5.6 外部 M4A 与麦克风 PCM16 WAV 共用原件提交入口，文件导入无需麦克风权限。录音中禁止切换目标，窗口隐藏或输入中断停止，不自动上传。
- [x] 5.7 [宿主](tests/unit/capture.test.ts)、[封段](tests/unit/recorder.test.ts)、[共享存储](tests/unit/artifacts.test.ts)、[模拟窗口](tests/e2e/microphone.spec.ts)覆盖合成数据路径。未进行物理设备、真实权限弹窗、长时间实录和公网 WAV 验收。

手机端对齐：[EarRecorder #27 样例复核](https://github.com/Echo-As-Record/EarRecorder/pull/27#issuecomment-7837383195)。手机采用 AAC/M4A，Desktop 首期流式保存 WAV；均为 `audio`，不要求跨端重编码。

## 阶段 4 检查表

- [x] 4.1–4.2 M4A 首次导入统一入口、未登录本机资料、SQLite v3 空间隔离。
- [x] 4.3 原生确认后转入账号并手动上传，失败保留目标空间内的待传意图，不自动重发。
- [x] 4.4–4.5 两个空间独立搜索筛选、查看 14 字段详情和修改展示名。
- [x] 4.6 主动移入回收站、取消与失败保护。无远程删除和自动清理。
- [x] 4.7 [合成故障场景](tests/unit/library.test.ts)与[模拟窗口回归](tests/e2e/library.spec.ts)，不等于真实回收站、断电或公网联调。

并行架构事项：[方案 C](DECISIONS.md#d009) 已获[服务端认可](https://github.com/Echo-As-Record/Echo-As-Record/issues/114#issuecomment-7843484573)，仍只有 HTTPS 可用。接入 EarLink 前另行核对通道契约和 SDK。

## 阶段 3 检查表

- [x] 3.1 HTTPS 目标发现、显式确认、实例身份绑定及 `dev0-1` 精确协商。
- [x] 3.2 客户端注册、确认密码、密码登录与用户复核。注册不自动登录。
- [x] 3.3–3.4 用户选择记住登录后保存一份加密会话，重开核验恢复。不可用时仅内存登录。
- [x] 3.5–3.6 离线限时访问、联网复核、失效锁定、远端退出和确认仅本地退出；账号与实例切换不改投资料。
- [x] 3.7 合成测试覆盖注册、跨重启恢复、离线、撤销、过期、切换账号与上传回归。真实实例重复联调与人工平台验收另记 [Desktop #17](https://github.com/Echo-As-Record/EAR-Desktop/pull/17)。

待讨论但不进入首版：多账号凭据保存、快速切换、跨账号后台任务和独立生物识别解锁。

## 阶段 2 检查表

- [x] 2.1–2.2 账号空间、原件、物理副本及回执分表；SQLite v0 → v1 事务迁移与回滚。传输任务在阶段 6 引入。
- [x] 2.3 导入空间预检、写满处理、中断恢复、上传前校验；主动检查隔离异常副本并统计未登记文件，原件恢复后可复核。
- [x] 2.4 安装身份独立管理；正常升级不变，已有库身份缺失或损坏拒绝启动。
- [x] 2.5 分离全局、实例、账号和采集器设置；阶段 3 接入实例选择。
- [x] 2.6 系统安全存储适配器；不可用时禁止明文降级。阶段 3 接入单账号快照。
- [x] 2.7–2.8 本地白名单诊断与结构化错误码，界面不依靠错误文本判断流程。
- [x] 2.9 集成回归：v0/v1 → v2、隔离、故障恢复、模块边界及双平台模拟登录、检查与上传测试。

验证入口：[迁移](tests/unit/migration.test.ts)、[副本](tests/unit/copies.test.ts)、[配置](tests/unit/settings.test.ts)、[凭据](tests/unit/credentials.test.ts)、[诊断](tests/unit/diagnostics.test.ts)、[模拟登录上传](tests/e2e/window.spec.ts)。合成故障不等同于真实断电或填满磁盘。各轮平台结果记录在 [Desktop #17](https://github.com/Echo-As-Record/EAR-Desktop/pull/17)。

每轮同步更新实际完成项、验证证据和遗留限制。数据库升级针对重写分支自身的历史版本，不接管重写前的应用数据；旧版迁移单独见 [EAR #113](https://github.com/Echo-As-Record/Echo-As-Record/issues/113)。
