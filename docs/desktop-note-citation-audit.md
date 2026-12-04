# 桌面笔记引用：集成产物与验收审计

集成基线：codex/desktop-recording-integration @ 445d266。只审计本地源码、自建 dist 和合成服务；未读取私人安装、个人 profile 或线上数据，未发布或上传。

| 路径 | 源码和接口保证 | Windows Electron 窗口验收 |
| --- | --- | --- |
| 总结 → 分析笔记 | 普通用户列表显示有权读的笔记正文；只给有录音来源声明的当前产物开放引用入口。按需重读产物和原音，再以该产物的当前引用索引读取原转写。自动产物额外校验来源和上游收件 ID。 | 点开、前后切换、收起；故意延迟第一条响应，第二条仍正确；拒收外录音、错误转写版本、403 和过期产物版本。过期版本不发转写 GET。 |
| 采集 → 自动录音笔记 | 新鲜回执必须指向请求产物，产物的上传 ID 及原音的上游收件 ID 必须等于回执。点击引用时再验证同一条链。 | 临时 profile 中预置合成收件元数据。错误收件绑定不显示正文；空引用可读正文但没有引用入口或「已核实」；有效绑定能显示两条原转写。切换账号时延迟旧账号的响应，第二账号的 403 不显示旧正文或转写。 |
| 说话人归属 | 复用现有普通用户说话人证据链，缺失或不可用不会给引用加人名。引用只证明所展示的原转写属于该录音；不证明摘要的每个陈述。 | 引用窗口用例检查原转写，不独立证明有人名的 UI 正例；既有合成说话人接口测试覆盖版本、同源、分页和不可用。 |

原转写以普通记录 GET 读取；不查历史 artifact 版本，不提升权限，不播放原音，不开放未在当前产物引用列表中的片段。旧通用笔记仍可显示正文，但缺少录音来源时不提供引用入口。已展示的引用不订阅后台 ACL 或版本变化；下一次打开或切换时重新检查。上线前应确认实际普通用户 ACL 可读取对应的 audio_ref 和 transcript_segment，不能用管理员或提权读回补齐。macOS、安装包和线上行为未验证。

验证环境：Windows x64、Node 24.12.0、Electron 45.5.0、Playwright 1.59.1。双入口窗口用例复制最终 dist，在独立应用根及显式临时 profile 启动，用自签名 loopback HTTPS；配置只写到临时副本。专用窗口用例断言全部请求是 GET，未跑另一个会向合成服务提交文件的历史 GUI 用例。类型检查、构建和 git diff --check 通过；窗口用例及相关回归共 30 项通过。另一次用合成 HTTPS 启动脚本运行 Windows 读取及设置测试 4/4，通过后重建空端点 bundle。

最终本地产物（SHA-256，dist 不纳入 Git）：

| 路径 | SHA-256 |
| --- | --- |
| dist/renderer/assets/index-CtMxZLB5.js | a3831f00d0bb53fffd8d0ff17f8224a2dbdcddcacff8d81590b606bd0e9b936a |
| dist/main/main.js | 2435903534c7ae85f12d6eb89b92fcb7ed29521b802cd59d1160a5c5fdf4c963 |
| dist/main/ear-api.js | 5f530a6cfa25feec5af134d54b327fa953b978d6dee0c421f0d6b78a228b1a0c |
| dist/main/preload.cjs | d7c0070bca489d00a18e47569a01fb2b6d7e6548ebdbd1b1c54339348eac27e5 |

dist/main/ear-cloud.json 的 origin 和 ingestOrigin 均为 null。复跑只读窗口用例：在空端点构建后设置 EAR_NOTE_TEST_GUI=1、EAR_NOTE_TEST_ELECTRON 和 EAR_NOTE_TEST_PLAYWRIGHT，再运行：

~~~powershell
node --test --test-name-pattern='Electron: both|citation checks' scripts/recording-note.test.mjs
~~~
