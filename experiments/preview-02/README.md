# EAR Desktop · Preview 0.2 实验室

用一套 Electron + React 客户端验证「个人日报」和「排练曲单」。两者都是按自然日编辑的有序文档，不能据此推断支持任意应用。**仅限合成数据。** 本目录是独立的私有开发包，不是正式 Desktop 的插件、登录入口或安装包。

## 第一次运行

从 Desktop 仓库根目录开始。需要 Git、Node.js 24 或 26、npm、Python 3.11+（仅标准库）及可用的图形桌面。首次安装依赖及解析 Electron 二进制需要网络。使用其他 Python 解释器时，将 `PREVIEW_PYTHON` 设为该可执行文件的绝对路径。

```sh
cd experiments/preview-02
npm ci --ignore-scripts
npm run setup
npm start
```

`setup` 是唯一获取上游样例的步骤。默认使用 Git 通过 HTTPS 取回[固定的历史预览 `9d80d1f`](https://github.com/Echo-As-Record/Echo-As-Record/tree/9d80d1f2e643fafff4243f650cf97a5691297029/developer-preview)，不会弹出密码提示。Server [#133](https://github.com/Echo-As-Record/Echo-As-Record/pull/133) 已移除预览目录，不能直接使用当前 `dev` 工作树。**从旧版本升级时重新执行 `npm run setup` 即可**，按提交分开缓存，不会覆盖旧输入。也可以用下列命令从已有的 Server Git 仓库离线导出，忽略工作区改动，不切换分支：

```sh
npm run setup -- --from /absolute/path/to/Echo-As-Record
```

要求本地 Git 对象中包含该提交及完整预览子树。不要把令牌放到命令行。已有预览只复核、不覆盖；若摘要不匹配，先检查本地修改，另存并移走本实验的 `.cache/upstream/9d80d1f/developer-preview`，再重新准备。安装和准备完成后，实验只访问 `127.0.0.1`，没有开发服务器或远程业务连接。

## 操作与数据寿命

1. 默认模拟身份 `alpha` 已启用两应用，未授予额外数据权限。选择应用，选日期，点击「编写」或「编排」，添加条目、上下移、保存、切换应用再重读。手工保存不需要读取全部记录。
2. `beta` 默认未启用，不能继承另一账号的草稿。应用权限与启用状态分开。生成仅作模拟，目标为合成占位；任务由测试驱动完成或失败，手动体验时不会自动调用模型。切勿输入真实材料或转发端口：模拟身份不是认证，其他本机进程也可以扮演它。
3. 宿主用临时 SQLite 区分模拟实例、账号、安装、交付、页面、日期，保留编辑基线及未确认写入快照。冲突不自动换基准，重试沿用原请求。**整个实验退出后不保留文档和草稿**；测试中的恢复指同一次实验、同一模拟实例内重启 Electron。正常退出关闭子进程并删除本次专用运行目录。强制终止可能留下 `.cache/runs/lab-*`，不作为可靠存储。没有启用系统密钥加密。

## 复验

在本目录执行 `npm run check`。会先复核输入、构建，再执行以下各层。各层统计有重叠，不相加；测试证据和截图在本目录 `.cache/evidence/` 下，均不入库。

| 命令 | 检查范围 |
| --- | --- |
| `npm run verify` | 已锁定的 68 个文件、相对路径和原始字节摘要；新增、缺失、改动或符号链接均停止 |
| `npm run build` | 本地 UI、沙箱预载及不依赖 DOM 解码的 Markdown 解析器；产物在 `.cache/` |
| `npm run test:unit` | 绑定、拒绝、回执、宿主票据、临时目录和草稿隔离 |
| `npm run test:upstream` | 官方 `ui-check`、`ui-demo`、`check`，另用 [Python 适配器](tests/vectors.py)逐项核对 101 组向量并输出明细 |
| `npm run test:markdown` | [Markdown 用例](tests/markdown.mjs)：20 份语义树及静态渲染、无外链与资源加载 |
| `npm run test:node` | [独立客户端](tests/node.mjs)：9 个信封及两应用 HTTP、权限、修订、幂等和异步生成 |
| `npm run test:ui` | 先构建。[真实窗口](tests/ui.mjs)使用模拟账号、确认替身及丢回执/迟到响应注入，覆盖 320 CSS px、冲突和跨进程恢复 |

历史 [D3/D4](https://github.com/Echo-As-Record/Echo-As-Record/tree/9d80d1f2e643fafff4243f650cf97a5691297029/developer-preview/ui) 是评审稿。按 [#122](https://github.com/Echo-As-Record/Echo-As-Record/pull/122) 更新后，Python 适配器下 53 项满足该层断言、31 项部分、17 项仅静态，不是 101 项端到端通过。新增两应用未知条目字段用例：保留已知内容与未决请求，只读时不能保存、删除、生成或重试。外发范围分两项：策略未选范围返回 422；模拟部署撤下原批准范围后，新调用在网关返回 403，未转交应用。

另做的 JS 深比较和真实编辑器测试不改变这一计数。`long-unicode` 超过正文业务上限，19 份长度合规正文才做真实保存往返。外链只显示文字，不启动系统浏览器。未验证 Windows 实验运行、正式权限、旧稿导出、完整卸载清理或真实模型。此快照不代表线上仍有相同应用或授权策略。

## 维护边界

- [启动器](scripts/run.mjs)只管理自己启动的随机回环服务，传递最小环境，校验 mock 版本与实例。[会话](host/session.mjs)将窗口票据绑定到当前账号、安装和已校验页面；切换使旧请求失效。[模拟控制口](tests/control.mjs)仅供测试，不暴露给渲染器。
- [声明绑定](shared/binding.mjs)和[网络客户端](host/client.mjs)校验能力、字段、导出槽、响应及请求边界。只通过[沙箱预载](host/preload.mjs)提供五种操作；不能给页面添加任意请求、脚本、文件系统或认证能力。[视图](ui/main.jsx)与[文档状态](ui/useDocument.jsx)不按业务名称分支。编辑始终保存源码，[Markdown](markdown/Markdown.jsx)只渲染受限节点。
- 根目录 `npm run check` 检查实验源码格式、静态规则和正式模块边界，但不安装或启动实验。修改本目录需**另外**跑实验 `npm run check`。不将本目录变成根包 workspace，不让正式 `src` 引用实验或引入明文 HTTP 例外。
- 更新基线时先审阅 Server 差异与待议事项，再修改[基线清单](baseline.json)中的提交、树、文件数及摘要。[校验脚本](scripts/upstream.mjs)按相对路径排序，逐项拼接 UTF-8 路径、NUL 和内容 SHA-256 的 32 字节值，再计算总体 SHA-256。同步调整适配器、拒绝向量、文档和锁文件，不通过跳过校验接入新输入。
