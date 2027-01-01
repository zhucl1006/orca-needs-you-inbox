# Needs You Inbox 文档索引

本目录维护 `zhucl1006.needs-you-inbox` 插件的工程规范与设计索引。

## 核心入口
- [仓库说明与安装使用指南](../README.md)：功能特性、权限说明、命令配置与本地调试流程。
- [Agent 协作与工程门禁规范](../AGENTS.md)：代码路由（Context Router）、硬门禁（Hard Gates）、领域约束与防复发护栏。
- [功能与选择器自验证地图](./feature-map.md)：面板三区入口、远端服务器徽章与交互 DOM 选择器、RPC 映射及自验证命令。
- 历史工程规格归档目录（`docs/specs/`）：
  - [REQ-05 — Needs You Inbox MVP 工程规格](./specs/req-05-needs-you-inbox-mvp-spec.md)
  - [REQ-12 — 双区同屏与全链路派单溯源工程规格](./specs/req-12-dual-zone-pipeline-trace-spec.md)
  - [REQ-22 — 任务链 Token 健康度诊断工程规格](./specs/req-22-pipeline-token-diagnostics-spec.md)
  - [BUG-30 — Windows 环境下轮询全部失败及多 Bot 场景 20s 预算截断工程规格](./specs/orca-needs-you-inbox-bug-30-spec.md)
- 实施计划目录（`docs/plans/`，按 `/project-planning` 与 `/project-workflow` 约定编号维护）：
  - [001 — 双区同屏态势与全链路串行派单溯源](./plans/001-dual-zone-chain-tracking.md)
  - [002 — v0.3.0 三区同屏、真实 Bot 头像按需渲染与底层数据准确性升级](./plans/002-orca-needs-you-inbox-req-13.md)
  - [003 — v0.4.0 分区独立折叠、顶栏秒级调频、状态胶囊直达导航与社区视觉资产焕新](./plans/003-orca-needs-you-inbox-req-14.md)
  - [004 — v0.5.0 跨 Bot 多级单据合流、节点级 Item/Worker 挂载、胶囊四态微章与前线焦点锁定](./plans/004-orca-needs-you-inbox-req-15.md)
  - [005 — v0.6.0 任务链 Token 健康度诊断、5 要素通俗说明浮层与一键优化](./plans/005-token-diagnostics-v0-6-0.md)
  - [006 — v0.6.1 Token 诊断突刺误判、单轮缓存判空与节点模型卡片聚合修复](./plans/006-orca-needs-you-inbox-bug-23.md)
  - [007 — v0.6.2 Home Chat Token 胶囊微章与全景归因抽屉口径统一修复](./plans/007-orca-needs-you-inbox-bug-24.md)
  - [008 — v0.6.3 单节点动态呼叫基线、热轮次缓存与 TTL 二分类、Antigravity 精确对账过滤及模块 1 节点归因](./plans/008-orca-needs-you-inbox-req-25.md)
  - [009 — v0.6.4 切换页签偶发收件箱加载失败（`inbox.getState answered with a non-JSON value`）修复与双端容错加固](./plans/009-orca-26.md)
  - [010 — v0.7.0 Token 诊断新增 `AGENTS.md` 规则沉淀（Copy / 启动 Chat / 安全预览直写）与最佳实践一键注入](./plans/010-orca-27.md)
  - [011 — v0.7.1 修复规则复制失效并升级弹窗式动态归因规则生成](./plans/011-orca-needs-you-inbox-req-28.md)
  - [012 — v0.7.2 移除「导入最佳实践」并修复一键写入 AGENTS.md 弹窗背景透明](./plans/012-orca-needs-you-inbox-req-29.md)
  - [013 — v0.7.3 修复 Windows 误命中桌面版 orca.exe / ELECTRON_RUN_AS_NODE 污染及 72+ 多 Bot 轮询预算截断](./plans/013-orca-needs-you-inbox-bug-30.md)
  - [014 — 更新 README 及插件市场展示描述与元数据（截至 v0.7.3 四大核心能力与社区目录同步机制）](./plans/014-orca-needs-you-inbox-req-31.md)
  - [015 — v0.7.5 修复 Worker 聚焦按钮反馈并补全链路与分 Bot Token 明细](./plans/015-orca-needs-you-inbox-req-34.md)

## 模块职责速查
| 模块路径 | 职责边界 |
| --- | --- |
| `orca-plugin.json` | 插件元数据（`v0.7.14`）、`panel/index.html` 面板与状态栏贡献点、配置项（`5s~60s`）及 3 项最小权限声明 |
| `src/protocol.ts` | Worker ↔ Panel 类型化请求/事件协议（含 Token 诊断懒加载、`AGENTS.md` 动态归因规则沉淀与安全预览直写、剪贴板复制、独立分析 Chat 拉起、`inbox.getBotAvatars`、`inbox.focusWorker`、`inbox.setPollInterval`）、三区快照结构与存储键常量 |
| `src/domain.ts` | 无副作用纯函数：JSON 安全清洗、规范化业务单 URL 提取、跨 Bot 冲突安全连通分量合流、节点级 Item 与 `dispatch` 子 Worker 1:1 去重挂载、前线焦点选举、防假 `R2` 拓扑归并、孤儿单收拢、提问前缀去重与 Pending-Ack 对账 |
| `src/token-diagnostics.ts` | 三源（Antigravity `transcript.jsonl` 精确对账 + `.db` `>100KB` 快照 Blob 过滤 / Claude Code / Codex）纯只读 Token 账单采集、单会话角色动态呼叫基线、热轮次缓存命中率与 `5m` TTL 二分类、按节点 `>200k` 归因、Turn 感知 Home Chat 互斥时间窗切片、含 `.db-wal` 与伴生日志的 `v4` 增量指纹缓存及脱敏优化 Prompt 组装 |
| `src/agents-md-rules.ts` | `AGENTS.md` 动态规则沉淀与安全直写引擎：5 维诊断告警防复发映射、双层文本/语义指纹去重、已登记本地项目白名单与软链防穿越校验、`git status` 脏工作区风险检查、四层骨架初始化 / `## 4.` 锚点插入、`<=120` 行与 `<=15` 条上限门禁及同目录临时文件原子落盘 |
| `src/cli.ts` | 跨平台 `orca` CLI 路径解析（`resolveOrcaCliBinary`，规避 Windows Electron 桌面主程序 `orca.exe`）、`ELECTRON_RUN_AS_NODE` 环境变量净化（`buildCliChildEnv`）、子进程执行器（`shell: false`、`windowsHide: true`）、JSON 信封解析与并发控制 |
| `src/worker.ts` | 三区轮询状态机（`10` 并发 + `60s~120s` 多 Bot 自适应总预算 `computeAdaptivePollBudgetMs`）、双向会话派生拉取、双向轮询间隔热更新、按需 `mtimeMs` 内存缓存头像缩略图 RPC、乐观锁校验、幂等投递与回查恢复 |
| `panel/*` | 沙盒 HTML 三区态势面板、四态微章胶囊（`✓` / `#Item ⏳` / `⚙️ N` / 本尊运行）、上下级委派关系与 `├─ / └─` 子 Worker 树检视、异常优先 Token 全景归因抽屉（顶栏 KPI 点击释义、健康项与按 Bot 去重明细默认折叠、同名异 `botId` 隔离、断层单行紧凑化）、粘性吸顶胶囊直达导航与调频、独立持久化折叠、XSS 安全 Markdown 渲染与草稿管理 |
| `src/worker.test.ts`, `src/panel.test.ts`, `src/agents-md-rules.test.ts`, `src/manifest-docs.test.ts` | 覆盖领域层、后台 Worker、沙盒 HTML 面板、`AGENTS.md` 规则引擎及插件市场清单/文档一致性的自动化测试套件 |
| `.github/workflows/release.yml` | PR / `main` 门禁校验与 `orca-plugin.json` 版本驱动的幂等 Tag / Release 自动化发版 |
