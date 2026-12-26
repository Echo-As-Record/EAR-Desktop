# EAR Desktop 开发与验收

先读 [README](README.md)、[架构](ARCHITECTURE.md)、[决策](DECISIONS.md)和[服务端维护的三端规范](https://github.com/Echo-As-Record/Echo-As-Record/blob/67e7841f3cfd9ed5a6c96b4894a6e8e5b0860f5d/EAR-Engineering-Standard.md)。日常从最新 `dev` 创建短期分支；本次重写在 [Draft PR #17](https://github.com/Echo-As-Record/EAR-Desktop/pull/17) 协作，代码未完成前不合并。`main` 仅供发布。

## 本地开发

使用 Node.js 24 LTS（CI 基线）或 26，执行 `npm ci`。依赖变更一并提交锁文件。Electron 运行时在首次启动或窗口测试时下载，需能访问官方发布页；无需另装浏览器。若默认缓存不可写，可在当前终端将 `npm_config_cache` 和 `electron_config_cache` 分别指向仓库下的 `.cache/npm` 和 `.cache/electron`。

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 构建并启动本地窗口，不启用开发服务器；修改后退出并重跑 |
| `npm run build` / `npm start` | 编译主进程和 UI 至 `dist` / 启动已有产物，不生成安装包 |
| `npm run typecheck` | 分别检查主进程、UI、测试和配置的 TypeScript 类型 |
| `npm run lint` | ESLint 和模块依赖检查；新增边界时同步调整规则及正反例 |
| `npm run format:check` / `npm run format` | 检查或格式化代码和配置，不改写 Markdown |
| `npm test` | Vitest 单元测试，不启动 Electron |
| `npm run test:e2e` | 在构建后用 Playwright 打开真实 Electron 窗口并退出，测试用户目录在 `test-results` 下 |
| `npm run check` | 依次检查格式、依赖、类型、单测、构建和窗口，需图形桌面 |

## 独立实验

修改 [Preview 0.2](experiments/preview-02/README.md) 时，按其指南在独立目录准备依赖和固定的 Server 输入，再执行该目录的 `npm run check`。根目录检查不运行模拟服务，正式构建不依赖 Python 或实验包。不要提交模拟资料库、运行配置、上游副本或验收截图。

## 交付

[主程序应用回归](tests/e2e/apps.spec.ts)使用合成目录与四份声明，覆盖慢网登录、添加、只读列表、草稿、冲突、按需授权和离线模块撤权。[随手清单](tests/fixtures/apps/daylist.page.json)与[候选统计](tests/fixtures/apps/stats.page.json)保持上游原始字节，不参与格式化。配合[宿主测试](tests/unit/app-host.test.ts)、[绑定测试](tests/unit/app-binding.test.ts)、[网络测试](tests/unit/apps-http.test.ts)、[草稿测试](tests/unit/app-drafts.test.ts)与[文本渲染测试](tests/unit/app-markdown.test.ts)。不得在产品代码内嵌测试应用、模拟凭据或回环服务。真实联调另行取得授权后，用专用合成账号核对目录与契约，选择空白日期，验证手写、读回、另一端旧修订、拒绝额外授权及退出后隔离。区分原生确认替身与真实系统安全存储。

协议升级不更换本机 `desktop-dev0-1` 资料根目录，不改变 SQLite v5。首次在线复核通过后绑定可提升为 `dev0-2`。旧客户端不识别新版绑定；回退前备份新资料和两个版本的加密草稿，再用升级前整套备份恢复，勿直接改写绑定或覆盖新稿。

阶段 6.5 不变更 SQLite 版本。内测不指定正式地址、不继承其他环境的凭据，不对任何 `normal` 实例开放自动清理。[环境回归](tests/unit/environment.test.ts)只使用合成的正式目标。[存储恢复](tests/unit/storage-recovery.test.ts)覆盖只读、拒读、并发审计和旧操作日志；[策略联测](tests/unit/transfer-policy.test.ts)使用 SQLite、合成回执和回收替身。不要用真实资料制造故障。发布前另验应用身份、隔离目录、签名和迁移回滚。

升级本地联调库前，退出 Desktop 并备份整个 `userData/desktop-dev0-1` 目录（含 SQLite 文件、附属文件、录音暂存和分空间原件）。首次启动在事务内将重写版 v0–v4 索引升级至 v5，保留既有原件、回执、配置和密文；旧待传任务暂停，旧回执不回填本机确认时间。不要让旧程序打开已升级的库。若需回退，保留新目录另行备份，再配合旧程序恢复升级前的完整备份，不能只替换单个数据库文件。测试使用临时合成库，不要拿实际资料演练。

阶段 6 的[传输中心测试](tests/e2e/transfer.spec.ts)使用独立目录和模拟服务器。真实往返须另外授权：使用测试账号与合成音频，记下原始数据 ID 和 SHA-256，核对首次 201、相同 ID 重试 200 与原回执、同 ID 异内容 409；重新登录后检查列表、详情和独立下载的逐字节一致性。共享测试库不得开启自动清理，重启服务端需预先与负责人协调。只报告状态和合成数据校验结果，不公开凭据。

新版人读术语参照[三端术语提案 #117](https://github.com/Echo-As-Record/Echo-As-Record/blob/4af554a234c4f085a4f02265b049a150c4b95c70/docs/proposals/glossary-record-activity.md)。原始数据指文件和采集信息，原件仅指文件本身。提案已合入 `dev`，不等于新接口已冻结。修改设置时须同时检查[统一入口和快捷入口](tests/e2e/settings.spec.ts)，不能创建第二套授权状态。

阶段 4 用[本机资料窗口测试](tests/e2e/library.spec.ts)模拟系统确认、文件选择、回收站和首次发送失败；[存储故障测试](tests/unit/library.test.ts)构造提交前后状态，核对唯一可见空间及待传意图。验收真实回收站须另用可丢弃的合成资料。传输替身只验证统一的请求边界，不证明真实 EarLink 可用。

执行 `npm run check`、`git diff --check` 和 `git diff --cached --check`。核对文档链接；按 [PR 模板](.github/pull_request_template.md) 说明平台、检查结果与缺口。变更行为时同步说明和测试，长期取舍先由人确认并保留决策历史。至少一名非作者开发者审核。

[GitHub Actions](.github/workflows/desktop.yml) 在 macOS 与 Windows 分别执行干净安装和工程检查。窗口测试使用独立入口替换文件选择与网络，覆盖真实渲染、IPC、SQLite、M4A 解析、登录失败、登录、上传、重传和退出。CI 不使用公网账号。真实联调按 [README](README.md) 单独进行。只用合成数据，禁止提交真实录音、账号凭据、证书或测试用户目录。

阶段 3 的 [Electron 会话测试](tests/e2e/identity.spec.ts)复用同一临时配置重启多个进程，覆盖换服、恢复、远端撤销、离线和本机退出。开发机默认替换密钥提供方，避免请求个人钥匙串权限。托管 CI 使用 Electron 的系统后端和合成凭据。人工验证时只用独立测试配置和测试账号，不将凭据、数据库或截图中的私人信息附在 PR 中。

## 录音验证与异常暂存

[麦克风窗口测试](tests/e2e/microphone.spec.ts)用合成振荡器替换设备输入，并替换确认框和网络。不要在 CI 打开真实麦克风。人工复验需在已授权、无真实对话的环境接入合成虚拟输入，分别检查系统拒绝、确认取消、计时、电平、停止收尾、分段、设备断开及账号隔离。测试库禁止传入真实录音。

暂存位于 `userData/desktop-dev0-1/capture-staging/<空间>/<任务>/`，每段单独保存 WAV 和恢复说明。交付成功才清理受管暂存。异常退出时请保留完整目录，先比对任务和段号是否已建档。未封口文件的长度头可能无效，需在备份上按说明从 44 字节头后的完整双字节帧恢复；本版不自动修复、重放或上传遗留暂存。

## 更新类型快照

[HTTP 类型](src/contracts/api.generated.d.ts) 来自 [Core 0.9.0 联调契约](https://vps-hw.hangjuan.cn:20002/openapi.json)。2026-12-26 公开快照含 27 条路径、35 个操作（公共 2、`dev0-1` 临时兼容 12、`dev0-2` 21），原始 JSON 的 SHA-256 为 `d290bb79382cfde669c1ca1e0e7f4f48c8a3e59cd4db0d4b8a7021e3a577d09b`。生成类型不表示已部署某个应用。先检查 `/info` 和契约差异，再按需更新；构建与 CI 不在线拉取。生成工具依赖 TypeScript 5，通过独立 npm 执行缓存运行，不覆盖项目 TypeScript 6。

```sh
npm exec --yes --package=typescript@5.9.3 --package=openapi-typescript@7.13.0 -- openapi-typescript https://vps-hw.hangjuan.cn:20002/openapi.json -o src/contracts/api.generated.d.ts
npm exec -- prettier --write src/contracts/api.generated.d.ts
```
