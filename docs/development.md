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

1. **连接与鉴权**：已实现预设 HTTPS 地址、令牌登录、`/v1/me` 检查及会话清理。正式账号登录与会话接口待云端提供。
2. **结果浏览**：已实现转写和分析产物的分页、按本地时区显示时间及关联转写展开。确定任务状态接口后再显示分段处理进度。
3. **MCP 配置**：复用上游 `stdio` 入口，给 Codex 和 Claude Code 提供配置示例与连接验收。以同一云端账号的授权为基准。
4. **发布准备**：选定打包工具，在 macOS 和 Windows 的构建环境中分别产出安装包，验证应用签名、首次启动和升级。MCP 若随 App 发行，按平台打包可执行文件，检查它在干净机器上无需预装 Python 即可启动。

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

安装包与解包目录位于 `release/windows/`。本地打包配置使用 Electron Builder 的 NSIS x64 目标和当前用户安装模式。Windows 麦克风录音依赖支持原生 AAC 编码与 M4A 封装的本机 FFmpeg。可通过 EAR_DESKTOP_FFMPEG_PATH 传入 ffmpeg.exe 的绝对路径；未设置时使用 PATH 上第一个匹配项。安装包只包含 EAR Desktop 与 Electron，Electron 自带的 ffmpeg.dll 不能代替 ffmpeg.exe。对外发行需提供签名，并在干净 Windows 上验证安装、首次启动、升级和卸载。
安装包与解包目录位于 `release/windows/`。本地打包配置使用 Electron Builder 的 NSIS x64 目标和当前用户安装模式。Windows 桌面麦克风录音依赖本机 FFmpeg。安装包可包含下文的 EarLink 辅助程序。对外发行需提供签名，并在干净 Windows 上验证安装、首次启动、升级和卸载。

## EarLink 开发和打包

EarLink 独立于云端 API。桌面主进程通过标准输入输出与 `tools/earlink` 中的辅助程序通信，设备密钥使用操作系统的凭据存储。配对状态与接收录音保存在当前桌面用户数据目录的 `earlink/` 下。退出桌面应用后停止接收。桌面端用系统播放器播放本机接收的 M4A。

macOS Apple Silicon 使用对应架构的 Python 3.11 或更新版本，在仓库根目录执行以下命令。安装私有 EarLink 依赖时，Git 需要该仓库的读取权限。

```sh
python3 -m venv tools/earlink/.venv
tools/earlink/.venv/bin/python -m pip install -r tools/earlink/requirements.txt
npm run dev
```

Windows x64 用 `py -3 -m venv tools/earlink/.venv` 创建环境，用 `tools\earlink\.venv\Scripts\python.exe` 执行同样的 `-m pip install`。

默认中继为 `https://relay.mythlink.cn:30000`，UDP 地址探测端口为 `30001`。构建时可通过 `EAR_DESKTOP_EARLINK_RELAY_URL` 换用其他 HTTPS 中继。自建中继沿用 SDK 的探测端口 `7842`，可用 `EAR_DESKTOP_EARLINK_RELAY_QUIC_PORT` 指定实际端口。将 `EAR_DESKTOP_EARLINK_RELAY_URL` 显式设为空值或空白可仅使用局域网，此时无需设置探测端口。使用中继的两端设备都需通过该部署的准入。

桌面端在「设置 → 连接 → 中继」用开关选择是否使用中继。关闭后只使用局域网，已保存的地址和端口会在开启时恢复。客户端设置优先于构建默认值。手机从配对码读取中继地址和探测端口。如果之前只在局域网配过对，在手机上移除旧配对后扫描桌面生成的新码。

打包时在对应系统上向上述虚拟环境安装 `PyInstaller==6.17.0`，然后执行 `npm run build:earlink`。macOS 预览打包和 Windows NSIS 打包会纳入对应架构已构建的辅助程序。使用者运行含该程序的桌面安装包时只需系统凭据存储。缺少辅助程序时，应用仍能使用云端浏览和原有麦克风功能，设置中会显示 EarLink 不可用。开发联调可在未打包应用启动时通过 `EAR_DESKTOP_EARLINK_HELPER` 指定测试用可执行文件的绝对路径。
