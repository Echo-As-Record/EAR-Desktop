# EAR Desktop 重构

**设计阶段，暂不合并。** 本分支从 `dev` 的 [6b8a9bb](https://github.com/Echo-As-Record/EAR-Desktop/tree/6b8a9bb840ce904f1f31d9021b65289b39b90ef7) 开始，保留历史，从空工程重写。目前没有可运行客户端、构建脚本或联调结果。首个提交只清空旧工程；请从其后的提交审阅新版内容。

## 首期讨论范围

目标是让用户把外部 M4A 首次导入 Desktop，核对采集信息，上传至指定 EAR 账号，并能查回原件。已有 EAR 数据的接收不是首次导入：保留原件和全部 14 个字段，不能因本地改名、转发或重试改变数据身份。缺少恢复信息时明确告知用户，不静默重新建档。

第一项待确认的设计问题：未登录时是否允许用户完成本地导入和管理，何时才将上传任务绑定到目标账号？技术栈、模块边界和本地存储方案尚未确定。

## 协作与验证

- 本轮依据服务端 [PR #111](https://github.com/Echo-As-Record/Echo-As-Record/pull/111) 的 `67e7841`，遵循[三端开发规范](https://github.com/Echo-As-Record/Echo-As-Record/blob/67e7841f3cfd9ed5a6c96b4894a6e8e5b0860f5d/EAR-Engineering-Standard.md)和 [HTTP 契约](https://github.com/Echo-As-Record/Echo-As-Record/blob/67e7841f3cfd9ed5a6c96b4894a6e8e5b0860f5d/API-Standard.md)。当前协议为 `dev0-1`，运行版本以目标实例的 `/info` 和 OpenAPI 为准。
- 只用合成数据。公开联调入口仅供查阅文档，禁止发送凭据或原件。真实业务在独立的 `normal` 实例验证。EarLink 签收、Mock 回执或未知模式均不能作为清理本地原件的依据。
- 首期验证计划：导入、改名和重试后核对字段及摘要；切换实例或账号时确认旧任务暂停；在独立实例验证上传、重复请求、冲突和下载字节一致性。以上尚未执行。
- [新版完整数据交换 #112](https://github.com/Echo-As-Record/Echo-As-Record/issues/112) 和[旧版迁移 #113](https://github.com/Echo-As-Record/Echo-As-Record/issues/113) 分开讨论，不阻塞首期单文件上传。此分支不执行用户数据迁移或清理。
