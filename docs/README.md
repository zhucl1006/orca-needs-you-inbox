# Needs You Inbox 文档索引

本目录维护 `zhucl1006.needs-you-inbox` 插件的工程规范与设计索引。

## 核心入口
- [仓库说明与安装使用指南](../README.md)：功能特性、权限说明、命令配置与本地调试流程。
- [Agent 协作与工程门禁规范](../AGENTS.md)：代码路由（Context Router）、硬门禁（Hard Gates）、领域约束与防复发护栏。
- [实施计划目录](./plans/001-dual-zone-chain-tracking.md)：双区同屏态势与全链路串行派单溯源实施计划。

## 模块职责速查
| 模块路径 | 职责边界 |
| --- | --- |
| `orca-plugin.json` | 插件元数据、面板与状态栏贡献点、配置项及最小权限声明 |
| `src/protocol.ts` | Worker ↔ Panel 类型化请求/事件协议、错误码与存储键常量 |
| `src/domain.ts` | 无副作用纯函数：问题合并、链接清洗、通知去重、Pending-Ack 对账 |
| `src/cli.ts` | `orca` CLI 子进程执行器（`shell: false`）、JSON 信封解析与并发控制 |
| `src/worker.ts` | 轮询状态机、乐观锁校验、幂等投递与不确定状态主动回查恢复 |
| `src/panel.tsx` | 声明式审批面板、同步防重入锁、草稿状态管理与反馈提示 |
| `src/panel.check.ts` | 离线面板渲染验证快照场景 |
| `.github/workflows/release.yml` | PR / `main` 门禁校验与 `orca-plugin.json` 版本驱动的幂等 Tag / Release 自动化发版 |
