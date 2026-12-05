# 联调与验收

当前验收以[云端接口](integration.md)为准。分别记录平台、数据来源、验证日期和使用的代码版本。能够构建应用、能打开窗口和能读取真实云端数据是三个不同的验收结果。

| 项目 | 当前状态 |
|---|---|
| TypeScript 检查、主进程和渲染进程构建 | 已通过。 |
| macOS Apple Silicon + 合成 HTTPS | 已通过。覆盖固定服务地址、错误令牌、权限不足、拒绝重定向、周历选日、分页、Markdown 阅读，以及两个合成账号依次登录时的桌面数据清理。 |
| 真实云端 EAR 到 macOS | 待验收。需要构建时预设正式 HTTPS 根地址、普通用户读取权限，以及已入库的转写和对应分析产物。 |
| 云端真实账号隔离 | 待验收。合成账号切换只验证桌面会话清理。云端需单独验证上传、后台处理、记录和原音访问。 |
| Windows x64 | 已验证依赖安装、类型检查、构建、解包应用启动、合成 HTTPS 会话、合成音频编码与上传重试，以及 NSIS 当前用户静默安装、已安装应用的离线预览启动和静默卸载。真实麦克风、真实云端、图形界面登录全流程、签名以及干净系统上的安装和升级仍待验收。 |
| macOS Apple Silicon 预览包 | 可生成带合成 HTTPS 服务的本机测试应用。见[预览包说明](development.md#apple-silicon-本机预览包)。 |
| 桌面端 MCP 安装及正式发行包 | 待实现。上游 EAR 已提供独立的 `stdio` 入口。 |

## 离线 UI 预览

运行 `npm run preview:offline`，确认首页可直接浏览示例总结。在总结切换周和日期，点「日期」标题打开日历，选择其他年份和月份，确认周列表和当天结果一起切换。切换分析笔记与转写，检查时间范围都放在内容上方，左侧节点对齐，并确认长正文能正常换行。拖动窗口改变宽度，确认右侧阅读区的左右内边距保持 32 像素，正文随可用宽度扩展。滚动右侧内容时，顶部日期和周历应保持在原位。缩小窗口高度，确认采集和设置的内容仍可滚动到底部，主导航保持在原位。通过左下角账号菜单模拟登录和退出。在采集中模拟录音，切到设置后从侧栏的录音状态返回，停止录音并模拟上传。重新启动后，录音列表恢复到初始示例。此流程不需要 HTTPS 服务或麦克风权限。

切到「应用工作台」，依次打开待办、周报和社交关系分析。勾选一条待办再返回工作台，确认待处理数量减少。在「设置」展开示例录音预处理器，修改每批处理录音数并保存，确认修订递增并出现重启提示。关闭预览后重新打开，确认示例状态还原。

用侧栏「应用」旁的「＋」新建分类。通过「待办」旁的「⋯」把它移入分类，再将它置顶，确认它移到分类上方。重启同一桌面配置，确认分类和置顶仍在。取消置顶后检查应用回到原分类。重命名分类后再删除，确认应用回到「未分类」。

## 回执子阶段的 Electron 合成验收

按[集成 PR 的复跑步骤](desktop-recording-integration-pr.md#复跑windows-powershell)开启 GUI 测试。真实 Electron 窗口从临时 HTTPS 服务查询合成回执，验证「转写已完成，正在分析」和「正在进行说话人归属」都不显示转写百分比；未知值回到「正在分析」，冲突的失败响应仍显示「处理失败」，没有子阶段或整个 `processing` 的旧响应仍可用。Windows x64 已跑通；macOS 共用同一实现，本次未在 Mac 实机复跑。测试使用独立应用目录和 profile，不接触已运行的 EAR。

## macOS 本机可复跑的合成联调

在仓库根目录执行 `npm ci`。需要 Bash、Node.js 22.12+ 和支持 `req -addext` 的 OpenSSL。将下面的代码保存为仓库外的临时脚本，从仓库根目录用 `bash /path/to/ear-smoke.sh` 运行。脚本只监听回环地址，使用合成转写和测试令牌。它为这次启动生成临时证书，退出时清理本地测试服务和文件。证书仅通过当前进程的 `NODE_EXTRA_CA_CERTS` 生效。

```bash
set -euo pipefail
smoke_dir=$(mktemp -d)
mock_pid=
cleanup() {
  if [[ -n "$mock_pid" ]]; then
    kill "$mock_pid" 2>/dev/null || true
    wait "$mock_pid" 2>/dev/null || true
  fi
  rm -rf -- "$smoke_dir"
}
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 1 \
  -subj '/CN=127.0.0.1' -addext 'subjectAltName=IP:127.0.0.1' \
  -keyout "$smoke_dir/key.pem" -out "$smoke_dir/cert.pem" 2>"$smoke_dir/openssl.log" ||
  { cat "$smoke_dir/openssl.log"; exit 1; }

node --input-type=module - "$smoke_dir" <<'JS' &
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSyntheticApi } from './scripts/synthetic-api.mjs'

const dir = process.argv[2]
const server = createSyntheticApi({
  key: readFileSync(join(dir, 'key.pem')),
  cert: readFileSync(join(dir, 'cert.pem')),
})
server.listen(0, '127.0.0.1', () => {
  writeFileSync(join(dir, 'origin'), 'https://127.0.0.1:' + server.address().port)
})
JS
mock_pid=$!

for try in {1..30}; do
  [[ -s "$smoke_dir/origin" ]] && break
  sleep 0.2
done
[[ -s "$smoke_dir/origin" ]] || { echo 'Synthetic EAR API did not start' >&2; exit 1; }
printf 'EAR API: %s\n' "$(cat "$smoke_dir/origin")"
node -e 'for (const [label, ch] of [["success", "s"], ["second account", "t"], ["401", "x"], ["403", "f"], ["redirect", "r"]]) console.log(label + ": " + ch.repeat(43))'
EAR_DESKTOP_API_URL="$(cat "$smoke_dir/origin")" \
  NODE_EXTRA_CA_CERTS="$smoke_dir/cert.pem" npm run dev
```

1. 确认应用没有地址输入框，分别使用 `401`、`403` 和 `redirect` 的合成令牌，确认各自提示正确。
2. 用 `success` 登录，确认显示 `desktop-fixture`，默认选中今天。左侧周历显示七天，每天只有一条表示采集覆盖的蓝线。
3. 分析笔记按时间排列，检查标题、强调、列表和代码块，并确认笔记只显示正文。
4. 点「上一周」，确认出现「上一周的笔记」。点「今天」返回。切到「录音转写」，滚到列表末尾，确认同一天的第二条转写自动追加在第一条之后。标题中的日期和星期分开，每个转写分段在正文上方显示云端给出的起止时刻，对齐左侧竖线上的节点。
5. 在合成服务连接中断后，确认结果区提示失败。服务恢复后在结果区点「重试」，确认原请求恢复。点击周历下方的「更新记录」，确认当天结果和周覆盖都可重新读取。若云端对已登录的读取请求返回 401，应用应返回登录页并清空记录和令牌。
6. 通过侧栏左下角的账号菜单退出，再回到「总结」用 `second account` 重新登录。周覆盖暂不可用时，仍可切到「录音转写」查看「第二账号合成转写」。上一账号的笔记和转写不会再次出现。关闭窗口并按 `Ctrl+C` 释放测试服务。

## macOS 录音和 HTTPS 接收验收

构建前将 `EAR_DESKTOP_INGEST_URL` 设为测试接收服务的 HTTPS 根地址。只使用合成音源或明确同意的测试录音。在「采集」中开始录音，检查计时和波形。切到总结与设置，确认两页仍在同一个主窗口内，侧栏继续显示「录音中」。点「录音中」回到采集，停止录音后确认列表显示「本机已保存」，并在本地应用数据目录用音频工具确认 M4A 可以读取。让测试端在保存前拒绝错误令牌，返回 401、`WWW-Authenticate: Bearer` 和 `{"detail":"Invalid bearer token"}`；确认录音保留并仍可重试。再用正确测试令牌上传，核对音频字节与本地一致，且有效回执落盘后显示「已上传」。

离线验证：构建后运行 `node --test scripts/recordings-upload.test.mjs scripts/m4a-import.test.mjs`。测试使用临时目录和注入的接收响应，覆盖超时、丢回执、解析有效回执后落盘前子进程退出、原子替换失败、并发点击、旧记录读取及明确未接收后的手动重试。Windows 和 macOS 都可执行；进程退出模拟不等同于整机掉电测试。

## 隐藏 Electron 窗口的合成回归

从干净 checkout 准备项目依赖、OpenSSL（PATH 中可用）和已有的 Playwright 包。Windows PowerShell 示例：

```powershell
npm run build
$env:EAR_NOTE_TEST_PLAYWRIGHT = 'C:/path/to/node_modules/playwright'
$env:EAR_NOTE_TEST_GUI = '1'
try { node --test scripts/recording-note.test.mjs }
finally { Remove-Item Env:EAR_NOTE_TEST_GUI }
```

可设 `EAR_NOTE_TEST_ELECTRON` 指向本地 Electron 可执行文件；否则使用项目依赖中的 Electron。只跑丢回执可在 `--test` 后加 `--test-name-pattern='committed upload'`。测试只在显式设置 `EAR_NOTE_TEST_GUI=1` 时启动 Electron；窗口从创建时即隐藏、不可聚焦。harness 只改变临时构建的窗口配置和回环地址，复用仓库中的测试，无需外部审计目录或改写测试数据。

丢回执用例用真实采集页提交一次 POST、本机 HTTPS 服务保存附件后断开响应，并验证进程重启后仍待确认、无上传按钮、上传 IPC 拒绝且 POST 总数仍为一次。另两项 GUI 用例覆盖录音引用及进度、退避和自动笔记。测试使用独立临时 profile、合成令牌和一次性证书。

只跑进度用例可加 `--test-name-pattern='desktop follows a receipt'`。它用合成时钟验证待归属、失败与受阻后的慢速 GET、不可见时暂停、自动笔记先到仍跟踪独立分析、到上限后停查、手动刷新恢复及稳定终态停查。恢复检查段不发 POST，也不自动读笔记正文。

## 真实云端验收

- 用普通用户令牌连接，确认识别到正确的账号。
- 先查一段已入库的转写，再切换到分析笔记核对对应活动的内容和时间。手机上传和云端分析的验证另记，避免把查询旧数据算作完整链路通过。
- 检查错误令牌、权限不足、断网和空列表。退出后用另一个账号登录，确认上一账号的结果消失。
- 私有试点验证两个账号各自只能看到获授权的数据。记录实例版本和现象，故障记录使用合成内容或脱敏摘要。

## Windows 本机合成联调

在 PowerShell 执行 `npm ci`、`npm run typecheck` 和 `npm run build`。运行 `npm run preview:offline` 检查总结、采集、应用工作台及设置。安装 OpenSSL 并将其加入 PATH 后，运行 `npm run preview:win-https` 打开合成 HTTPS 联调窗口。服务只监听随机回环端口，子进程的主进程请求只额外信任本次证书。窗口使用临时数据目录，关闭后清理。登录使用 43 个小写字母 `s`，其余时间线操作沿用上面的合成联调步骤。

工作台应显示「活动与笔记」。在「设置」输入 43 个小写字母 `a` 解锁合成管理会话，展开 `uploaded_recording`，保存新的批次大小，检查已保存修订和重启提示，再退出管理会话。合成云端页面在独立的浏览器视图中打开，自动化界面验收可使用本次证书的 SPKI 指纹为测试窗口单独建立信任。

`npm run preview:win-https -- --check` 自动验证主进程的 HTTPS 连接、令牌错误、拒绝重定向、周覆盖、转写分页、分析笔记、证据回读和重新登录，也验证公开模块发现、独立管理会话、配置保存与修订冲突。此命令会构建测试配置，之后用常规构建重新写入正式地址。

在当前 PowerShell 会话设置 `$env:EAR_DESKTOP_FFMPEG_PATH = 'C:/path/to/ffmpeg.exe'`，可避免误用 PATH 上的旧版。所选 FFmpeg 必须支持原生 AAC 编码和 M4A 封装；测试会记录实际选用的绝对路径和版本。构建后执行 `npm run test:win-recording`。它用合成 PCM 检查 AAC M4A 编码与解码、上传拒绝后保留文件、相同分段重试及有效回执。上传响应由测试提供。真实麦克风测试按上面的 macOS 录音步骤操作，并检查 Windows 的拒绝权限、无可用设备和缺少 FFmpeg 提示。

## Windows 安装包验收

2026-11-29 在开发机上验证了 0.1.0 的未签名 Windows x64 安装包。以当前用户静默安装到独立目录，确认应用和卸载程序已写入。启动已安装的应用并传入离线预览参数，确认主窗口显示「离线预览 · 示例数据」。静默卸载后确认应用可执行文件和当前用户的卸载注册项已移除。

重新验证时，先按[打包说明](development.md#windows-x64-打包)生成安装包。正式发行前还需在干净系统上验证签名、交互式安装、常规首次启动、升级和卸载。
