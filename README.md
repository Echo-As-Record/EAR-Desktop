# EAR Desktop

EAR 的 macOS 和 Windows 客户端。EarRecorder 录音后可上传云端，也可用 EarLink 同步到配对的桌面端。云端 EAR 负责识别、入库和生成分析结果，桌面端通过 EAR API 展示结果。本地 `ear-mcp` 的配置入口计划随桌面端提供，供 Codex 或 Claude Code 使用。

当前版本使用发行时指定的唯一 EAR 云端，用户以普通用户令牌登录后，可在周历选日，沿时间线浏览当天的分析笔记或录音转写。主窗口左侧可切换「总结」「采集」「设置」。总结显示云端时间线，采集包含桌面麦克风，设置显示云端连接和 MCP 配置状态。查看[各平台的实现与验收状态](docs/verification.md)。

| 文档 | 内容 |
|---|---|
| [系统架构](docs/architecture.md) | 三端职责、进程边界、录音到结果的流程 |
| [云端接口与 MCP](docs/integration.md) | 已有接口、待确认契约和凭据处理 |
| [桌面采集插件协议草案](docs/capture-plugins.md) | 插件接口、安装与启用方式、上游模块映射 |
| [开发与双平台交付](docs/development.md) | 工程结构、构建步骤和实施顺序 |
| [联调与验收](docs/verification.md) | 如何复跑合成 HTTPS 联调，以及真实云端与 Windows 的验收清单 |

## 离线预览 UI

依赖安装后，在仓库根目录运行：

```sh
npm run preview:offline
```

窗口直接打开「总结」，可以切换到「采集」和「设置」，通过总结页的月历跳到任意历史日期，也可以用侧栏底部的账号菜单试模拟登录与退出。总结、转写、录音列表都是示例，录音和上传按钮也是模拟操作。预览无需服务器和登录令牌，关闭窗口后模拟变更会清空。正常连接云端时使用下面的启动命令。

## 从零连接云端 EAR

1. 准备 Node.js 22.12 或更新的受支持版本。在本仓库根目录运行：

   ```sh
   npm ci
   EAR_DESKTOP_API_URL=https://ear.example.org npm run dev
   ```

   `npm run dev` 会编译工程并打开 Electron 窗口。首次启动时需要下载当前平台的 Electron 运行时。

2. 将命令中的示例地址替换为团队提供的 HTTPS API 根地址。这个地址在构建时写入应用，窗口只要求提供普通用户令牌。令牌需要有权读取转写与分析产物。关闭窗口后需要重新输入。正式账号登录和数据隔离待云端提供。
3. 在左侧周历选择已入库的日期，在「录音转写」查看已有逐句转写，在「分析笔记」查看云端已生成的总结。云端需事先入库一段录音并生成关联产物。实时处理状态仍待云端接口。
4. 如果还没有云端实例，可以用[本机合成 HTTPS 服务](docs/verification.md)验证相同的桌面流程。

## macOS 录音与上传

在「采集」中打开桌面麦克风并点「开始录音」。录音时显示计时和波形，切到总结或设置后侧栏仍显示「录音中」，点它可回到采集。停止后生成本地 M4A，录音列表显示「本机已保存」。为构建配置 `EAR_DESKTOP_INGEST_URL` 后，输入接收服务的上传令牌，再对所选录音点「上传」。收到接收服务回执后，列表显示「已上传」。查看已生成的转写或分析仍在时间线中刷新。 [接收服务配置与验收](docs/integration.md#上传与分析触发)

## Windows 录音与安装包

Windows x64 复用「采集」里的桌面麦克风、录音列表和手动上传。Windows 录音依赖 FFmpeg。把 `ffmpeg.exe` 所在目录加入 PATH，或在启动应用前将 `EAR_DESKTOP_FFMPEG_PATH` 设为该程序的绝对路径，然后重新打开应用。若系统禁用桌面应用麦克风访问，请在 Windows 隐私设置中检查麦克风权限。

在 PowerShell 中用 `$env:EAR_DESKTOP_API_URL = 'https://ear.example.org'` 设置读结果的构建地址，用 `$env:EAR_DESKTOP_INGEST_URL = 'https://ingest.example.org'` 设置独立的上传地址。把示例地址替换为测试实例后运行 `npm run dev`。运行 `npm run package:win` 生成 Windows x64 安装包，详见[打包和验收](docs/development.md#windows-x64-打包)。

## 手机录音同步

在「设置 → EarRecorder」点「配对设备」，用 EarRecorder 扫码或粘贴配对码。核对手机设备 ID 后在桌面确认。桌面端运行时，EarRecorder 可以通过 EarLink 发送已封口的录音分段。在「采集 → EarRecorder」查看已收到的分段并用系统播放器打开。解除配对后桌面停止接收该设备的录音，已收录音继续保存在本机。 [开发环境与打包](docs/development.md#earlink-开发和打包)

默认中继可达但设备尚未连接时，桌面可能提示检查审批。若设备尚未获准，可复制提示中的设备 ID，打开审批页交由中继管理员批准。

## 常见连接问题

| 现象 | 检查 |
|---|---|
| 提示尚未配置云端 | 请部署方用正确的 `EAR_DESKTOP_API_URL` 重新构建。 |
| 提示令牌格式错误 | 当前使用 43 位普通用户令牌。 |
| 令牌无效（401） | 确认令牌来自当前 API 实例，并请部署方检查是否已撤销或失效。 |
| 此连接需要普通用户令牌或没有读取权限（403） | 使用普通用户令牌，并请部署方核查转写和分析产物的读取授权。管理员令牌也会被桌面端拒绝。 |
| 提示重定向 | 请部署方检查构建时配置的最终 HTTPS 根地址。客户端拒绝跟随重定向。 |
| 无法连接 EAR | 检查网络或 VPN、服务是否可达，以及系统是否信任证书、证书是否匹配该域名。当前界面把网络和证书异常显示为同一类连接失败。 |
| 已连接但列表为空 | 这是一次成功读取，当前可读列表没有对应结果。让部署方检查所用实例、转写入库和分析产物生成情况。 |

相关仓库：[EarRecorder](https://github.com/Echo-As-Record/EarRecorder) · [云端 EAR](https://github.com/Echo-As-Record/Echo-As-Record)。
