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

在 Windows x64 上执行 `npm ci`、`npm run typecheck`。用 PowerShell 设置构建所需的 `EAR_DESKTOP_API_URL` 和可选的 `EAR_DESKTOP_INGEST_URL`，再运行：

```powershell
npm run package:win
```

安装包与解包目录位于 `release/windows/`。默认生成当前用户安装的 NSIS x64 包。需要随包提供 EarLink 和 MCP 时，应先在本机分别构建两个辅助程序。麦克风录音仍依赖支持 AAC 和 M4A 的 FFmpeg。可通过 `EAR_DESKTOP_FFMPEG_PATH` 指定 `ffmpeg.exe` 绝对路径。未指定时开发版先检查 `tools/ffmpeg/ffmpeg.exe`，再查 PATH。该可执行文件不入库，不随安装包分发。Electron 自带的 `ffmpeg.dll` 不能替代它。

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

打包时在对应系统上向上述虚拟环境安装 `PyInstaller==6.17.0`，然后执行 `npm run build:earlink`。macOS 预览打包和 Windows NSIS 打包会纳入对应架构已构建的辅助程序。使用者运行含该程序的桌面安装包时只需系统凭据存储。缺少辅助程序时，应用仍能使用云端浏览和原有麦克风功能，设置中会显示 EarLink 不可用。开发联调可在未打包应用启动时通过 `EAR_DESKTOP_EARLINK_HELPER` 指定测试用可执行文件的绝对路径。
