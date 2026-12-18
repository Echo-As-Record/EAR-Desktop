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

## 交付

执行 `npm run check`、`git diff --check` 和 `git diff --cached --check`。核对文档链接；按 [PR 模板](.github/pull_request_template.md) 说明平台、检查结果与缺口。变更行为时同步说明和测试，长期取舍先由人确认并保留决策历史。至少一名非作者开发者审核。

[GitHub Actions](.github/workflows/desktop.yml) 在 macOS 与 Windows 分别执行干净安装和工程检查。窗口测试只证明桌面骨架运行，不等于双平台发布、采集或真实业务联调。只用合成数据，禁止提交真实录音、账号凭据、证书或测试用户目录。
