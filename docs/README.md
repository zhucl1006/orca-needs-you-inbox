# Needs You Inbox 文档索引

本目录维护 `zhucl1006.needs-you-inbox` 插件的工程规范与设计索引。

## 核心入口
- [仓库说明与安装使用指南](../README.md)：功能特性、权限说明、命令配置与本地调试流程。
- [Agent 协作与工程门禁规范](../AGENTS.md)：代码路由（Context Router）、硬门禁（Hard Gates）、领域约束与防复发护栏。
- 实施计划目录：
  - [001 — 双区同屏态势与全链路串行派单溯源](./plans/001-dual-zone-chain-tracking.md)
  - [002 — v0.3.0 三区同屏、真实 Bot 头像按需渲染与底层数据准确性升级](./plans/002-orca-needs-you-inbox-req-13.md)
  - [003 — v0.4.0 分区独立折叠、顶栏秒级调频、状态胶囊直达导航与社区视觉资产焕新](./plans/003-orca-needs-you-inbox-req-14.md)

## 模块职责速查
| 模块路径 | 职责边界 |
| --- | --- |
| `orca-plugin.json` | 插件元数据（`v0.4.0`）、`panel/index.html` 面板与状态栏贡献点、配置项（`5s~60s`）及 3 项最小权限声明 |
| `src/protocol.ts` | Worker ↔ Panel 类型化请求/事件协议（含 `inbox.getBotAvatars`、`inbox.focusWorker`、`inbox.setPollInterval`）、三区快照结构与存储键常量 |
| `src/domain.ts` | 无副作用纯函数：标题/分支单号提取、跨团队防串台、接力链与 `botHome` 实时会话归并、孤儿单收拢、提问前缀去重、Pending-Ack 对账 |
| `src/cli.ts` | `orca` CLI 子进程执行器（`shell: false`）、JSON 信封解析与并发控制 |
| `src/worker.ts` | 三区轮询状态机、双向轮询间隔热更新、按需 `mtimeMs` 内存缓存头像缩略图 RPC、乐观锁校验、幂等投递与回查恢复 |
| `panel/*` | 沙盒 HTML 三区态势面板、粘性吸顶胶囊直达导航与调频、独立持久化折叠、头像单次拉取、Node Inspector 点击联动、XSS 安全 Markdown 渲染与草稿管理 |
| `src/worker.test.ts`, `src/panel.test.ts` | 覆盖领域层、后台 Worker 与沙盒 HTML 面板的自动化单元与端到端测试套件 |
| `.github/workflows/release.yml` | PR / `main` 门禁校验与 `orca-plugin.json` 版本驱动的幂等 Tag / Release 自动化发版 |
