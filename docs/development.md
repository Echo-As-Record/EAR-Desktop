# 开发与双平台交付

## 工程骨架

| 路径 | 作用 |
|---|---|
| `src/main/` | Electron 启动、窗口、preload 和云端 API 客户端 |
| `src/renderer/` | React 连接页、结果浏览和样式 |
| `src/shared/` | 主进程、preload 和界面的 IPC 类型 |
| `scripts/write-cloud-config.mjs` | 校验构建时的唯一云端地址并生成打包配置 |
| `docs/` | 架构、接口和交付文档 |
| `dist/` | 构建产物，由脚本生成 |

`npm ci` 按锁文件安装依赖，`npm run typecheck` 检查主进程和渲染进程，`npm run build` 编译两个进程，`npm start` 打开已编译的窗口。`npm run dev` 合并构建与启动。当前使用本地 HTML 加载界面，便于开发时验证与打包后相同的加载方式。

macOS 构建使用 Xcode 或 Command Line Tools 提供的 Swift 编译器生成会议检测辅助程序。安装预览包时辅助程序随应用交付。构建后可运行 `node --test scripts/meeting-probe.test.mjs`，用合成控件标签和窗口数据验证检测条件。

本机合成联调的复跑步骤和各平台验证状态见 [联调与验收](verification.md)。

## 实施顺序

| 阶段 | 桌面端实现 | 仍需联调 |
|---|---|---|
| [一、账号与发现](verification.md#第一阶段-账号与发现) | 令牌登录、个人空间初始化、按账号发现应用、内嵌页面复用会话 | 受管部署的账号隔离与授权 |
| [二、云端传输](verification.md#第二阶段-云端传输) | 设备配对、手动选择 M4A、持久队列与断线补传 | 真实中继、密钥存储与 Windows 发送 |
| [三、原件和记录](verification.md#第三阶段-原件和记录) | 原件查询、试听、导出、删除及分阶段处理进度 | 云端处理链路、真实音频及系统对话框 |
| [四、模块策略](verification.md#第四阶段-模块策略) | 个人开关、全局策略、依赖和参数 | 实际调度及运行时参数应用 |
| 五、MCP | 客户端模板、上游程序打包、证据查询测试 | 外部客户端、Windows 打包与正式证书 |

发布前还需在干净的 macOS 和 Windows 系统上验证签名、安装、升级和卸载。已运行的测试及其边界见[联调与验收](verification.md)。

## 构建本机 MCP

在构建机安装 uv。默认从相邻的 `../Echo-As-Record` 读取上游实现，可用 `EAR_MCP_PROJECT` 指向其他受信任的 EAR 源码目录。使用其冻结的依赖锁和独立的构建环境。切换上游版本后重新构建。

```sh
npm run build:mcp
npm run build
npm run test:mcp
```

构建输出在 `release/mcp/<平台>-<架构>/ear-mcp/`。必须保留整个目录及内部依赖。开发版从这里启动，安装版从 Electron 资源目录的 `mcp` 子目录启动。打包 macOS 预览或 Windows 安装包前，在相应平台执行上面的步骤。安装包移动位置后，请重新复制配置中的可执行文件路径。

## Apple Silicon 本机预览包

在 Apple Silicon Mac 上安装依赖后，运行：

```sh
npm run package:mac-preview -- /path/to/output
```

解压生成的 `EAR-Desktop-Preview-arm64.zip`，把 `EAR Desktop Preview.app` 拖到「应用程序」并打开。用由 43 个小写字母 `s` 组成的合成令牌登录。预览版随应用启动本机 HTTPS 服务，使用独立的应用名称、标识和数据目录。证书在运行时生成，仅在预览进程内受信任；测试服务只监听 `127.0.0.1:18877`。退出应用会停止服务。

该包用于本机预览，使用临时签名。对外发行需单独完成 Developer ID 签名、公证和安装升级验收。真实云端连接仍按 [接口与配置](integration.md) 构建。

## 首版验收

| 范围 | 完成标准 |
|---|---|
| macOS Apple Silicon、Windows x64 | 在各自系统从干净检出安装依赖、类型检查、构建并启动。发布前在干净系统验证安装包和 MCP 路径。 |
| 云端连接 | 有效令牌可识别当前账号，错误令牌和断网有独立提示，退出登录后清除上一账号的内容。 |
| 手机至桌面 | 合成录音上传后，云端识别、入库并生成配置的分析产物。两端可查到一致的转写及结果，并回看关联证据。若上线处理状态，再覆盖失败与重试。 |
| AI 客户端 | Codex 和 Claude Code 按需启动本机 MCP，并查询与桌面一致的已入库证据。 |
| 日志与权限 | 日志不含令牌或转写正文。私有试点验证两位用户分别只能看到自己的数据。 |

本仓库负责桌面代码与交付。手机上传协议、云端 API 和模型部署属于对应的上游仓库。接口变更优先由提供方更新契约，桌面端同步结果解析和验收样例。

## Windows x64 打包

在 Windows x64 上执行 `npm ci`、`npm run typecheck`。按需在 PowerShell 中设置 `EAR_DESKTOP_API_URL` 和兼容旧服务用的 `EAR_DESKTOP_INGEST_URL`，再运行：

```powershell
npm run package:win
npm run verify:win-package
```

`release/windows/` 下生成当前用户安装的 NSIS x64 安装包 `EAR-Desktop-Setup-<version>-x64.exe`、对应的 `.exe.sha256`、差分索引 `.exe.blockmap`、更新元数据（`latest.yml` 或 `dev.yml`）、构建清单 `build-manifest.json` 和解包目录 `win-unpacked/`。验收命令检查校验和、清单、更新元数据、包内配置及组件；在没有安装过 EAR Desktop 的干净 Windows 环境中，可设置 `$env:EAR_ALLOW_INSTALL_TEST = '1'` 后运行 `npm run verify:win-package -- --test-install` 验证静默安装和卸载。

打包参数放在 `npm run package:win --` 之后：

- `--build-version <version>` 覆盖构建产物与包内 `package.json` 的发布版本号（如 `0.1.1-dev.12.1`，不修改工作区 `package.json`），对应验收参数为 `--expect-version <version>`；带 `-dev.` 预发布后缀时自动产出 `dev.yml`，否则产出 `latest.yml`。
- `--official` 要求稳定版版本号、EarLink、MCP、HTTPS API 地址及桌面、后端、EarLink 三个仓库的 40 位小写十六进制提交记录，不强制包含 FFmpeg。
- `--require-earlink`、`--require-mcp` 要求对应 PyInstaller 目录及可执行文件已在本机构建；`--require-ffmpeg` 要求随包提供 FFmpeg。
- `--require-api-url` 要求配置 HTTPS API 地址，并核对构建后及包内 `app.asar` 的 API 和可选上传地址与构建环境一致。
- `--ffmpeg <path>` 指定 `ffmpeg.exe` 的 Windows 绝对路径，也可设置 `EAR_DESKTOP_BUNDLE_FFMPEG_PATH`（空白视为未设置）；两者都未指定时检测 `release/ffmpeg/win32-x64/ffmpeg.exe`。同目录至少须放置一个 `LICENSE`、`COPYING` 或 `NOTICE` 文件（可带后缀），请选用可独立运行且支持 AAC/M4A 的版本。
- `--skip-build` 使用已有的 `dist/`，不能与 `--official` 或 `--require-api-url` 同用。

Windows 麦克风录音按 `EAR_DESKTOP_FFMPEG_PATH` → 安装包内置 `resources/ffmpeg/ffmpeg.exe` → `PATH` 查找编码器。显式设置的非空路径无效时不回退；空白视为未设置。Electron 自带的 `ffmpeg.dll` 不能替代 `ffmpeg.exe`。

Windows 打包安装版内置 `electron-updater` 双通道更新（「设置 → 软件版本与更新」）：稳定版通道读取 GitHub Releases 最新正式版的 `latest.yml`，开发预览版通道读取 `dev-latest` 滚动预发布的 `dev.yml`；检查、下载与重启安装均由用户显式触发，录制或上传进行中禁止重启安装。

`.github/workflows/desktop-package.yml` 分为五个作业：`windows-smoke` 在 PR 上用固定公开后端提交和测试地址打包，验证 MCP 及静默安装、卸载；`windows-continuous` 在每次推送更新 `main`／`dev` 分支或手动触发 `workflow_dispatch` 时自动构建安装包工件 `ear-desktop-windows-x64`（推送 `dev` 时自动生成 `<major>.<minor>.<patch+1>-dev.<run_number>.<run_attempt>` 递增预发布版本）；`publish-dev-release` 在 `dev` 分支推送构建通过后校验工件哈希与版本单调性，将 `.exe`、`.blockmap`、`dev.yml` 滚动更新至 `dev-latest` Pre-release 并保留最近三个完整版本供差分更新；`windows-official` 在受保护的 `windows-release` 环境中处理与 `package.json` 版本一致的 `v<version>` 标签，要求配置 `EAR_DESKTOP_API_URL`、40 位提交变量 `EAR_BACKEND_COMMIT` 和只读 Secret `EARLINK_READ_TOKEN`，按 `--official` 打包验收；`publish-draft-release` 校验清单、校验和、`latest.yml` 与标签指向的提交后创建 Draft Release，不自动发布。持续构建和官方构建均可同时设置 `EAR_DESKTOP_FFMPEG_WIN64_URL` 与 `EAR_DESKTOP_FFMPEG_WIN64_SHA256`，在校验归档摘要及许可证文件后内置 FFmpeg。

## EarLink 开发和打包

需要[对话附件归档](integration.md#用-earlink-归档-jsonl)时，构建前设置 `EAR_DESKTOP_API_URL` 和 `EAR_DESKTOP_DIALOGUE_TRANSPORT=earlink`。发送端使用设备邀请指定的中继。下述接收端中继设置只影响手机向桌面同步。

手机到桌面的接收可独立运行。桌面到云端的发送依赖已登录的 EAR API 申请配对并核验设备。桌面主进程通过标准输入输出与 `tools/earlink` 中的辅助程序通信，设备密钥使用操作系统的凭据存储。手机配对状态与接收录音保存在当前桌面用户数据目录的 `earlink/` 下。云端发送的配对和队列按实例与账号保存在 `cloud-sync/`，两条链路使用不同的设备身份。退出桌面应用后停止接收和发送。桌面端用系统播放器播放本机接收的 M4A。

macOS Apple Silicon 使用对应架构的 Python 3.11 或更新版本，在仓库根目录执行以下命令。安装私有 EarLink 依赖时，Git 需要该仓库的读取权限。

```sh
python3 -m venv tools/earlink/.venv
tools/earlink/.venv/bin/python -m pip install -r tools/earlink/requirements.txt
npm run dev
```

Windows x64 用 `py -3 -m venv tools/earlink/.venv` 创建环境，用 `tools\earlink\.venv\Scripts\python.exe` 执行同样的 `-m pip install`。

手机接收的默认中继为 `https://relay.mythlink.cn:30000`，UDP 地址探测端口为 `30001`。构建时可通过 `EAR_DESKTOP_EARLINK_RELAY_URL` 换用其他 HTTPS 中继。自建中继沿用 SDK 的探测端口 `7842`，可用 `EAR_DESKTOP_EARLINK_RELAY_QUIC_PORT` 指定实际端口。将 `EAR_DESKTOP_EARLINK_RELAY_URL` 显式设为空值或空白可仅使用局域网，此时无需设置探测端口。使用中继的两端设备都需通过该部署的准入。

桌面端在「设置 → 连接 → 中继」用开关选择是否使用中继。关闭后只使用局域网，已保存的地址和端口会在开启时恢复。客户端设置优先于构建默认值。手机从配对码读取中继地址和探测端口。如果之前只在局域网配过对，在手机上移除旧配对后扫描桌面生成的新码。

打包时在对应系统上向上述虚拟环境安装 `PyInstaller==6.17.0`，然后执行 `npm run build:earlink`。macOS 预览打包和 Windows NSIS 打包会纳入对应架构已构建的辅助程序。使用者运行含该程序的桌面安装包时只需系统凭据存储。未打包 `earlink-desktop` 时，云端浏览和本机麦克风录音不受影响（Windows 录音仍需 FFmpeg），但 EarLink 手机录音接收和 EarLink 云端发送均不可用。开发联调可在未打包应用启动时通过 `EAR_DESKTOP_EARLINK_HELPER` 指定测试用可执行文件的绝对路径。
