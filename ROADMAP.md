# EAR Desktop 重构路线图

**阶段 6 传输功能已实现。** 已用 macOS Desktop 验证合成 M4A 真实往返；阶段 7 仍需补齐整体验收，不把客户端重启当作服务端重启。

| 阶段 | 进度 | 进入下一阶段前需要证明 |
| --- | --- | --- |
| 0 产品与架构 | 首期方向已确定 | [D001–D009](DECISIONS.md) 可追溯；跨端扩展与衍生数据隔离另在 [EAR #114](https://github.com/Echo-As-Record/Echo-As-Record/issues/114) 跟踪 |
| 1 工程 | 已完成 | [macOS / Windows 构建及 Electron 窗口检查](https://github.com/Echo-As-Record/EAR-Desktop/actions/runs/50237613789) |
| 2 基础设施 | 已实现 | 见下方分项及 [Desktop #17](https://github.com/Echo-As-Record/EAR-Desktop/pull/17) 的平台验证结果 |
| 3 连接与身份 | 已实现 [D008 单账号方案](DECISIONS.md#d008) | 见下方验收范围，不实现多账号保存与快速切换 |
| 4 原始数据 | 本机与账号资料已实现 | 见下方覆盖范围；真实系统回收站和断电演练另验 |
| 5 采集器 | 已有麦克风与文件导入 | 共享原件提交、隔离、转移和手动上传；硬件与系统权限须另验 |
| 6 传输 | 已实现，真实 M4A 往返通过 | 见下方验证范围 |
| 7 界面与验收 | 仅联调界面 | 按[首版交付条件](README.md#首版交付条件打通原始数据链路)完成双平台验证，区分模拟和真实实例证据 |

## 阶段 6 检查表

- [x] 6.1–6.3 [SQLite v5 持久任务](tests/unit/queue-store.test.ts)、[暂停取消、重试及账号隔离](tests/unit/queue.test.ts)。进度为本次已读取字节，恢复重发整份文件。
- [x] 6.4 独立授权并在首次保存时创建任务，不补发历史或本机未归属资料。
- [x] 6.5–6.6 [远端分页、详情、流式下载、取消及防覆盖](tests/unit/remote.test.ts)。
- [x] 6.7 [保留策略](tests/unit/retention.test.ts)：默认永久，非联调实例可设 7/30/90 天。只用合成替身验证，不在真实数据上执行清理测试。
- [x] 6.8 macOS HTTPS `normal`：合成 M4A 5,777 字节，首次 201 后注入回执丢失，重新核验后重试 200 与原回执一致；同 ID 改采集说明 409。重启客户端、登录、列表唯一、详情 14 字段一致，独立下载逐字节比对通过。
- [ ] 阶段 7 补验：服务端协同重启后再次读取、Windows 真实联调、真实硬件与异常网络、安装包。队列自动流转与清理策略的模拟验证不等于真实跨平台验收。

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

并行架构事项：[方案 C](DECISIONS.md#d009) 已建立统一传输入口，当前仅 HTTPS 可用。真实 EarLink 需等[服务端确认](https://github.com/Echo-As-Record/Echo-As-Record/issues/114#issuecomment-7836534485)与 SDK 验证。多来源适配和自动调度分别属于阶段 5、6。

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
