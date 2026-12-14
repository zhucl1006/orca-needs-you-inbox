# 双区同屏态势与全链路串行派单溯源实施计划

**Plan ID：** `001-dual-zone-chain-tracking`  
**创建时间：** 2026-12-14  
**最后更新：** 2026-12-14 17:45  
**当前状态：** 已完成  
**目标：** 将 `Needs You Inbox` 升级为单页双区同屏态势面板（上半区待你拍板 + 下半区正在执行），提供全路径流式折行串行接力链、内嵌 Worker 执行舱、每棒交接记录原地展开及精准深跳聚焦能力。  
**架构摘要：** 保持 Orca Manifest v2 `trusted-worker` 与 `ui: "components"` 最小权限边界不变；在 `src/protocol.ts` 向后兼容扩展双区模型与 `inbox.focusWorker` RPC，在 `src/domain.ts` 实现纯函数式多源串行接力归并及返修轮次推演，在 `src/worker.ts` 实现两阶段受限并发聚合与降级容错，在 `src/panel.tsx` 落地声明式窄边栏双区 UI 与同步防重入交互。  
**技术栈：** TypeScript、Node.js（`node:child_process.execFile`）、Orca Plugin SDK（`ui: "components"` Catalog 4）、`orca/testing`。

---

## 0. 状态管理

### 0.1 整体进度

- [x] 阶段 A：需求分析完成
- [x] 阶段 B：实施计划完成
- [x] 阶段 C：开发与自测完成
- [x] 阶段 D：集成验证完成
- [x] 阶段 E：文档与交付完成

**完成度：** 5/5（100%）

### 0.2 任务状态总览

| 任务ID | 任务名称 | 执行模式 | 并行组 | 依赖任务 | 状态 | 负责人 | 开始时间 | 完成时间 | 阻塞原因 | 验证证据 |
|---|---|---|---|---|---|---|---|---|---|---|
| T01 | 扩展 `src/protocol.ts` 双区领域类型与 `inbox.focusWorker` RPC 契约 | 串行 | - | 无 | 已完成 | Developer | 2026-12-14 16:59 | 2026-12-14 17:01 | 无 | `orca plugin types .` & `tsc --noEmit` 通过 |
| T02 | 在 `src/domain.ts` 实现多源接力链归并、返修轮次、Worker 舱绑定与状态栏映射 | 串行 | - | T01 | 已完成 | Developer | 2026-12-14 17:01 | 2026-12-14 17:06 | 无 | `src/worker.test.ts` domain 归并/返修/脱敏/隔离测试通过 |
| T03 | 在 `src/worker.ts` 实现 Phase 1/2 多源聚合、局部降级及 `openChat`/`focusWorker` | 串行 | - | T02 | 已完成 | Developer | 2026-12-14 17:06 | 2026-12-14 17:12 | 无 | `src/worker.test.ts` 双区流转、按需拉取与降级测试通过 |
| T04 | 在 `src/panel.tsx` 与 `src/panel.check.ts` 实现双区 UI、五态矩阵与离线检查桩 | 串行 | - | T03 | 已完成 | Developer | 2026-12-14 17:12 | 2026-12-14 17:18 | 无 | `src/panel.test.tsx` 11/11 与 `orca plugin check` 3/3 通过 |
| T05 | 同步更新 `AGENTS.md`、`README.md`、执行全量门禁、影响核查与脱敏自查 | 串行 | - | T04 | 已完成 | Developer | 2026-12-14 17:18 | 2026-12-14 17:22 | 无 | `tsc` 与四项插件门禁全绿，脱敏扫描无敏感泄漏 |

**状态定义：** 待开始 / 进行中 / 阻塞 / 已完成 / 已取消  
**更新规则：** 任务状态每次变化都必须同步更新本表和“执行记录”。

### 0.3 执行记录

| 时间 | 任务ID | 变更 | 操作人 | 备注 |
|---|---|---|---|---|
| 2026-12-14 17:45 | T02-T05 | QA-Reject 修复收口与本机真实 CLI 冒烟校验 | Developer | 修复 `bot chats --all` + `botRequest.for` 闭合会话接力归并、`terminal list` 按需终端句柄绑定、`botHome` 过滤与摘要回退、`pipelineKey` 按 `updatedAt` 降序去重及 `AGENTS.md` 防复发护栏，全量门禁与本机实跑冒烟通过 |
| 2026-12-14 17:18 | T01-T04 | 完成协议、领域层、Worker 与 Panel 实现 | Developer | 全量 28/28 单元测试通过，`tsc --noEmit` 0 错误，`plugin check` 3 场景通过 |
| 2026-12-14 17:22 | T05 | 完成文档同步、影响核查与脱敏自查 | Developer | 更新 `AGENTS.md` 与 `README.md`，四项插件门禁全部通过 |
| 2026-12-14 16:58 | INIT | 初始化实施计划 | Developer | 完成基线分支切换、源码及真实 CLI Schema 查验，写入 5 个串行 TDD 子任务 |

---

## 1. 需求分析

### 1.1 需求摘要

**业务背景：**
- 现有 `Needs You Inbox` 仅展示待确认（`needs_you`）卡片，无法反映跨 Bot 串行协作链路的在途推进状态、发起源头、返修轮次及当前 Bot 名下子 Worker 执行现场。

**核心目标：**
- 单页双区同屏态势总览（顶部单行态势栏 + 上半区 `🟠 待你拍板` + 下半区 `🔵 正在执行`），完整保留既有审批闭环。
- 每张卡片顶部展示从源头到当前节点的全路径流式折行接力链，支持返修单向追加（`R2`/`R3`）、内嵌 Worker 执行舱、每棒记录原地展开与精准深跳聚焦。
- 100% 隐藏闲置 `listening` Bot 及已结案项；局部数据源异常仅局部告警，绝不清空已有卡片。

**范围内（In Scope）：**
- [x] 单页双区同屏态势（无 Tab、无闲置开关）
- [x] 多源数据聚合与串行接力归并（`bot list`、`bot item list/show`、`orchestration inbox`、`worktree ps`、`bot chats`）
- [x] 三档视觉层次、内嵌 Worker 执行舱与返修单向追加 `R2`
- [x] 精准深跳 `chatId`（失效显式降级不误跳 Home）、`inbox.focusWorker`（优先终端、降级 worktree、folder-workspace 提示）、每棒记录展开与外链白名单清洗
- [x] 闲置节点 100% 隐藏、0+0 空态、局部异常降级与 `AGENTS.md` / 四项插件门禁更新

**范围外（Out of Scope）：**
- [ ] 不绘制组织架构拓扑图或树状分叉/回环连线
- [ ] 不提供「显示全部闲置 Bot」开关或闲置头像栏
- [ ] 不将串行中间节点折叠为 `+N 站` 或引入横向滚动条
- [ ] 不修改 Orca 宿主源码、不做跨机未配对汇总或自动代批、不扩大 `orca-plugin.json` 权限
- [ ] 不在「正在执行」卡片提供强杀 Worker 或改写源码操作

### 1.2 用户路径与核心交互

| 步骤 | 角色 | 操作 | 系统响应 | 验证点 |
|---|---|---|---|---|
| 1 | Owner | 打开右侧栏面板 | 单行态势栏展示 `🟠 N 待拍板 · 🔵 M 链路运行`，同屏展示待审批与在途任务 | AC-01, AC-06 |
| 2 | Owner | 查看任务顶部接力链 | `<Row wrap>` 折行展示完整接力链（灰态 ✓ / 蓝态执行中 / 琥珀等待拍板 / `R2`）及紧贴吸附的 Worker 执行舱 | AC-02, AC-03 |
| 3 | Owner | 提交批复或后台状态推进 | 在途变 `needs_you` 自动上浮并去重通知；批复后移出上半区并按实际执行态落入下半区 | AC-04 |
| 4 | Owner | 点击 Bot 胶囊 / Worker 舱 / 展开记录 | 精准打开具体 `chatId`（失效提示不误跳 Home）；聚焦终端或 worktree；展开摘要及安全外链 | AC-05 |
| 5 | Owner | 部分数据源超时或无任何任务 | 单源失败仅顶部局部告警；仅 `0+0` 展示全员待命空态 | AC-06, AC-07 |

### 1.3 验收标准（AC）草案

| AC-ID | 可测试条目 | 验证方式（自动/手动） | 对应测试 | 状态 |
|---|---|---|---|---|
| AC-01 | 顶部单行态势栏 + 双区同屏渲染，无 Tab 与闲置开关，保留审批闭环 | 自动 | `src/panel.test.tsx`, `orca plugin check` | 已验证 |
| AC-02 | 全路径流式折行接力链（禁 `+N 站` 与横向滚动），任务号/`thread_id`/标题前缀归并兜底 | 自动 | `src/worker.test.ts`, `src/panel.test.tsx` | 已验证 |
| AC-03 | 三档视觉、`workerPods` 吸附展示、`dev-bot ➔ qa-bot ➔ dev-bot` 单向追加 `R2` | 自动 | `src/worker.test.ts`, `src/panel.test.tsx` | 已验证 |
| AC-04 | 下半区上浮至上半区并通知去重、批复移除并回落下半区、乐观锁与草稿零丢失 | 自动 | `src/worker.test.ts`, `src/panel.test.tsx` | 已验证 |
| AC-05 | 精准 `openChat` 与失效降级、`focusWorker` 两级聚焦与提示、每棒记录展开与 URL 清洗 | 自动 | `src/worker.test.ts`, `src/panel.test.tsx` | 已验证 |
| AC-06 | 闲置 Bot 与已结案项 100% 隐藏；仅 `0+0` 展示全员待命空态 | 自动 | `src/worker.test.ts`, `src/panel.test.tsx`, `orca plugin check` | 已验证 |
| AC-07 | 单源异常局部降级不清空已有卡片、最小 3 项权限、`AGENTS.md` 更新、四项门禁全过 | 自动 | `src/worker.test.ts`, `orca plugin types/validate/test/check` | 已验证 |

### 1.4 Code Review Graph 影响分析

**仓库与图谱状态：**

| 项目 | 结果 | 证据/命令 |
|---|---|---|
| 仓库根目录 | 当前工作区根路径 | `git rev-parse --show-toplevel` |
| CLI 状态 | 不可用（本机 SDK 编译 `watchdog` 失败） | `uvx code-review-graph repos` |
| 注册状态 | 未注册 | 同上 |
| 图谱新鲜度 | 不可用 | 降级为源码与 `rg` 分析 |
| MCP 状态 | 未暴露 | - |
| 分析路径 | 降级源码分析（`rg` 调用点 + 类型检查 + CLI Schema 实测） | `rg -n` + `orca` CLI `--json` 实测 |

**影响矩阵：**

| 影响类型 | 模块/契约 | 影响说明 | 证据来源 | 风险等级 |
|---|---|---|---|---|
| 公共契约 | `src/protocol.ts` | 新增 `RelayNode`、`WorkerPod`、`ActivePipelineItem`、`FocusWorkerInput/Result`，扩展 `InboxItem` 与 `InboxSnapshot` | 源码检查 | 中 |
| 领域层 | `src/domain.ts` | 新增接力链归并、任务号提取、Worker 舱映射、缓存裁剪与状态栏文案扩展 | `rg` + 源码 | 中 |
| 后台调度 | `src/worker.ts` | 扩展 `pollOnce` 并发聚合 `orchestration inbox`、`worktree ps`、`bot chats`，新增 `inbox.focusWorker` | `rg` + CLI 实测 | 高 |
| UI 面板 | `src/panel.tsx`, `src/panel.check.ts` | 改版为单页双区同屏声明式面板与 3 套离线检查场景 | 源码 + `orca plugin check` | 中 |
| 持久化 | `STORAGE_KEY_CACHED` | 向后兼容扩展快照字段，旧版快照缺失新字段自动兜底为空数组 | `parseStoredSnapshot` | 低 |
| 配置与权限 | `orca-plugin.json` | 零变更，严格保持 3 项最小权限 | 源码检查 | 低 |

**降级说明：** 因本机 `uvx code-review-graph` 依赖 `watchdog` 编译受本机 SDK 限制，记录一次限制并采用 `rg` 全量调用点追踪、TypeScript 声明核验及本机 `orca` CLI `--json` 真实响应结构实测替代。

### 1.5 风险与应对

| 风险ID | 风险描述 | 影响 | 概率 | 是否阻塞开发 | 前置处理任务 | 应对策略 | 责任人 |
|---|---|---|---|---|---|---|---|
| R-01 | `orca orchestration inbox --json` 精简模式省略时间戳与 `thread_id` | 高 | 高 | 否 | T02/T03 | 使用 `--full --json` 并在 `domain.ts` 兼容 `from_handle`/`from`、`created_at`/`timestamp` 等字段 | Developer |
| R-02 | `orca worktree ps` 实际返回 `workspaceKind: "git"` 而非 `"worktree"` | 中 | 高 | 否 | T02 | 归一化 `workspaceKind`，除 `'folder-workspace'`/`'folder'` 外均映射为 `'worktree'` | Developer |
| R-03 | 现有测试中 `createFakeRunner` 对未 mock 的新 CLI 命令抛异常 | 中 | 高 | 否 | T03 | 将新数据源（`orchestration inbox`、`worktree ps`、`bot chats`）失败计入 `partialWarnings` 而非阻断性 `pollError`，并同步更新相关测试断言 | Developer |

---

## 2. 实施计划

### 2.1 执行编排策略

- **是否建议使用 subagent：** 否。本任务核心变更集中在同一插件的 4 个紧密耦合 TypeScript 文件（`protocol.ts` → `domain.ts` → `worker.ts` → `panel.tsx`），串行单主线执行可避免共享文件写入冲突并确保端到端契约严格对齐。
- **写入边界：**
  - 允许修改：`src/protocol.ts`、`src/domain.ts`、`src/worker.ts`、`src/panel.tsx`、`src/panel.check.ts`、`src/worker.test.ts`、`src/panel.test.tsx`、`AGENTS.md`、`README.md`、`docs/README.md`
  - 允许新增：`docs/plans/001-dual-zone-chain-tracking.md`
  - 禁止修改：`orca-plugin.json`（capabilities 不可扩权）、`src/cli.ts`（除确有必要，保持 `execFile` 安全封装不变）

### 2.2 实施任务拆解

### T01 扩展 `src/protocol.ts` 双区领域类型与 `inbox.focusWorker` RPC 契约

**状态：** 已完成  
**负责人：** Developer  
**优先级：** P0  
**预估耗时：** 3 分钟  
**执行模式：** 串行  
**依赖任务：** 无  

**任务目标：**
- 定义 `RelayNode`、`WorkerPod`、`ActivePipelineItem`、`FocusWorkerInput`、`FocusWorkerResult`；
- 向后兼容扩展 `InboxItem`（可选 `taskKey`、`relayChain`、`workerPods`）与 `InboxSnapshot`（`activePipelines`、`partialWarnings`）；
- 在 `declare module 'orca'` 注册 `'inbox.focusWorker'` RPC；导出缓存上限常量。

**涉及文件：**
- 修改：`src/protocol.ts`
- 只读参考：`orca-plugin.json`, `.orca/types/orca/index.d.ts`

#### RED → GREEN → REFACTOR
- RED/GREEN：执行 `orca plugin types .` 与 TypeScript 类型检查确认新增类型及 `PluginRequests` 扩展无误。

---

### T02 在 `src/domain.ts` 实现多源接力链归并、返修轮次、Worker 舱绑定与状态栏映射

**状态：** 已完成  
**负责人：** Developer  
**优先级：** P0  
**预估耗时：** 5 分钟  
**执行模式：** 串行  
**依赖任务：** T01  

**任务目标：**
- 实现 `extractTaskKey`、`extractPipelineKey`、`parseTitleBotPrefix`、`normalizeWorkerPods`、`buildRelayChain`、`aggregateDualZoneState`；
- 扩展 `computeStatusBarState` 与 `truncateSnapshotForCache`（裁剪最多 50 条 `activePipelines` 与 `<= 160` 字符 `handoffSummary`）；
- 确保所有提取链接均经过 `sanitizeExternalUrl` 白名单校验，闲置 `listening` Bot、已结案 Item、`isArchived` 或全 `done` 工作区 100% 过滤。

**涉及文件：**
- 修改：`src/domain.ts`
- 测试：`src/worker.test.ts`

#### RED → GREEN → REFACTOR
- RED：先在 `src/worker.test.ts` 编写纯函数单测覆盖任务号/`thread_id`/标题前缀/无前缀归并、5 棒链路、返修 `R2`/`R3` 单向追加、Worker 舱过滤（排除 `done`/`isArchived`/非 `local`）与链接协议清洗，运行 `orca plugin test . --json` 确认失败；
- GREEN：在 `src/domain.ts` 实现上述纯函数并通过单测；
- REFACTOR：提炼公共文本截断与消息解析辅助函数，保持函数短小单一职责。

---

### T03 在 `src/worker.ts` 实现 Phase 1/2 多源聚合、局部降级及 `openChat`/`focusWorker`

**状态：** 已完成  
**负责人：** Developer  
**优先级：** P0  
**预估耗时：** 5 分钟  
**执行模式：** 串行  
**依赖任务：** T02  

**任务目标：**
- Phase 1 并行调用 `bot list`、`orchestration inbox --limit 100 --full --json`、`worktree ps --since 24h --limit 100 --json`；
- Phase 2 使用 `--status needs-you,in-progress,waiting` 轮询开放事项，仅对存在活跃信号/关联接力的 Bot 并发受限拉取 `bot chats --bot <id> --all --json`，并仅当本地存在活跃 `worktree`/`agent` 时按需并发拉取 `terminal list --limit 100 --json` 绑定终端句柄；
- `orchestration inbox`、`worktree ps`、`terminal list`、`bot chats` 失败仅记入 `partialWarnings`，绝不清空已有卡片或伪造 `pollError`；
- `parseStoredSnapshot` 向后兼容旧缓存；
- 强化 `inbox.openChat` 精准深跳校验（严禁降级 Home），新增 `inbox.focusWorker` 两级聚焦（`terminal switch` → `worktree activate` → `folder-workspace`/不可用报错）。

**涉及文件：**
- 修改：`src/worker.ts`
- 测试：`src/worker.test.ts`

#### RED → GREEN → REFACTOR
- RED：在 `src/worker.test.ts` 补充 AC-04（在途上浮与 Pending-Ack 回落）、AC-05（`openChat` 失效报错与 `focusWorker` 两级降级）、AC-06（隐藏闲置与结案项）、AC-07（局部异常降级保留卡片并记录 `partialWarnings`）测试，运行 `orca plugin test . --json` 确认失败；
- GREEN：更新 `src/worker.ts` 并使全量 worker 测试通过；
- REFACTOR：清理重复缓存与状态同步逻辑，验证 `orca.log` 不泄漏敏感上下文与正文。

---

### T04 在 `src/panel.tsx` 与 `src/panel.check.ts` 实现双区 UI、五态矩阵与离线检查桩

**状态：** 已完成  
**负责人：** Developer  
**优先级：** P0  
**预估耗时：** 5 分钟  
**执行模式：** 串行  
**依赖任务：** T03  

**任务目标：**
- 顶部单行态势栏 `🟠 N 待拍板 · 🔵 M 链路运行` + 刷新按钮（无 Tab、无闲置开关）；
- 同屏渲染上半区 `🟠 待你拍板 (N)`（保留单选/多选/多问题/自定义草稿/同步锁/冲突草稿保留）与下半区 `🔵 正在执行 (M)`；
- 渲染 `<Row wrap>` 流式折行接力链（三档视觉 + `R2` 角标）、吸附式 `WorkerPod` 执行舱与 `<Collapsible>` 每棒记录；
- 支持 Bot 胶囊点击 `openChat`（失败顶栏 warning 提示）、Worker 舱点击 `focusWorker`、安全外链跳转；
- 仅 `0+0` 展示全员待命 `<EmptyState icon="bot" title="全员待命" ...>`；
- 更新 `src/panel.check.ts` 覆盖 `empty`、`dualZone`、`partialDegraded` 三类确定性场景。

**涉及文件：**
- 修改：`src/panel.tsx`, `src/panel.check.ts`
- 测试：`src/panel.test.tsx`

#### RED → GREEN → REFACTOR
- RED：在 `src/panel.test.tsx` 补充并更新 AC-01..AC-07 面板交互与渲染测试，确认失败；
- GREEN：完成 `src/panel.tsx` 与 `src/panel.check.ts` 实现并通过 `orca plugin test . --json` 与 `orca plugin check . --json`；
- REFACTOR：抽取 `RelayChain`、`WorkerPodList`、`HopRecords`、`ActivePipelineCard` 组件保持结构清晰。

---

### T05 同步更新 `AGENTS.md`、`README.md`、执行全量门禁、影响核查与脱敏自查

**状态：** 已完成  
**负责人：** Developer  
**优先级：** P0  
**预估耗时：** 4 分钟  
**执行模式：** 串行  
**依赖任务：** T04  

**任务目标：**
- 按规格更新 `AGENTS.md`（≤120 行，补充 Context Router 与三条防复发护栏）与 `README.md`；
- 跑通全量四项门禁：`orca plugin types .`、`orca plugin validate . --json`、`orca plugin test . --json`、`orca plugin check . --json` 及 `tsc --noEmit`；
- 执行 `blast-radius` 影响半径实跑核查与 `git diff origin/main` 公开仓严格脱敏扫描；
- 更新本计划状态为“已完成”，提交并开具 Draft PR。

**涉及文件：**
- 修改：`AGENTS.md`, `README.md`, `docs/README.md`, `docs/plans/001-dual-zone-chain-tracking.md`

---

## 3. 验证与交付

```sh
orca plugin types .
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```
