# 015 — 修复 Worker 聚焦按钮反馈并补全链路与分 Bot Token 明细（`ORCA-NEEDS-YOU-INBOX-REQ-34`）

## 1. 需求与影响分析

### 1.1 业务目标
1. **消除 Worker Pod 聚焦“盲点与静默失败”**：对缺少可用终端句柄（`terminalHandle`）且无法激活 Worktree（如 `folder-workspace` 或无 `worktreeId`）的 Pod 直接置灰禁用「聚焦」按钮并通过 Tooltip 解释原因；对可聚焦 Pod 点击后即时进入按钮级 loading 状态，并在当前视口固定悬浮 Toast（辅以 Pod 行内局部状态）即时反馈成功方式或具体失败原因，无论列表滚动到何处均清晰可见。
2. **补齐整链与分 Bot / 分节点 Token 可观测闭环**：在整条链路 Token 诊断抽屉补齐整链「总计（输入+输出）」与整链缓存命中（`cacheRead`）Token 绝对值；新增按 Bot 聚合的 Token 消耗表（输入 / 输出 / 缓存命中与命中率 / 合计 Token），支持同一 Bot 多模型或多轮返修汇总并保留模型明细，同时修复模型卡片漏渲染的 `totalInputTokens`；在点击单个 Bot 节点（Node Inspector）时同步展示该节点在本链路中的 Token 消耗摘要与指标 Tooltip 释义。

### 1.2 范围护栏（In Scope / Out of Scope）
- **In Scope**：
  - `src/protocol.ts`：扩展轻量向后兼容可选字段（`PipelineTokenBadgeSummary.totalCacheReadTokens`、`PipelineTokenBadgeSummary.nodeSummaries`、`TokenNodeModelSummary.cacheReadTokens` / `cacheHitRate`、`PipelineTokenDiagnosisDetail.botSummaries` / `relayNodeSummaries`）。
  - `src/token-diagnostics.ts`：在已有会话账单聚合流程中同步输出整链 `totalCacheReadTokens`、按接力链节点 `nodeId` 归因的 `TokenRelayNodeSummary`（含旗下挂载 `workerPods`）、按 Bot 归并的 `TokenBotSummary`（支持多轮返修与多模型汇总及明细），并在 `buildOptimizationPrompt` 与 `buildTokenBadgeSignature` 保持一致。
  - `panel/controller.mjs`、`panel/app.mjs`、`panel/styles.css`：
    - 精确判定 Pod 可聚焦条件（`Boolean(terminalHandle) || (Boolean(worktreeId) && workspaceKind === 'worktree')`），不可聚焦置灰 `disabled` + 原因 `title`；
    - `focusWorker` 单飞按钮级 loading 态（`聚焦中…`）+ 视口固定悬浮 Toast（`position: fixed` + 100% 不透明实色背景 fallback + 手动关闭与 `unref` 自动消隐）+ Pod 局部反馈；
    - 诊断抽屉头部总览补齐「总计（输入+输出）」与「缓存命中（cacheRead）」绝对值，新增「分 Bot 节点 Token 消耗明细」聚合表（含多模型/多轮返修展开明细），并在指标 5 模型明细补齐 `totalInputTokens`；
    - `renderNodeInspectorHtml` 同步渲染当前选中 Bot 节点在本链路中的 Token 消耗摘要卡片及关键指标 `title` 释义。
  - `src/panel.test.ts`、`src/worker.test.ts`、`docs/README.md`：按 TDD 补齐 `AC-01..05` 单元与集成测试，更新计划索引。
- **Out of Scope（严禁越界）**：
  - **严禁新增任何厂商价格表或费用/货币金额换算（`$` / `¥` / `USD` / `RMB`）**。
  - 不涉及任何外部云端文档或业务单据系统读写，不新增宿主权限声明。
  - 不在常规轮询期扫描 `journal_items` 或把单步突刺重明细塞入 `InboxSnapshot`。

### 1.3 受影响模块与关键风险评估
| 模块 | 变更点 | 潜在回归风险与缓解措施 |
| --- | --- | --- |
| `src/protocol.ts` / `src/token-diagnostics.ts` | 新增 `totalCacheReadTokens`、`nodeSummaries`、`botSummaries`、`relayNodeSummaries` 等可选字段 | **风险**：历史持久化缓存或既有测试手写 `tokenBadge` / `detail` fixture 缺省新字段。<br>**缓解**：所有新增协议字段均设为可选，前端对缺省字段支持从 `totalInputTokens + totalOutputTokens` 及 `detail.nodeModels` 自动推导回退；`sanitizeJsonValue` 全出口保底。 |
| `panel/controller.mjs` (`selectNode` & Inspector) | 点击链路单个 Bot 节点同步展示单节点 Token 摘要 | **风险**：若在 `selectNode` 中强行触发异步 `inbox.getTokenDiagnosis` 会打乱既有测试懒加载抽屉的 Promise 时序。<br>**缓解**：由 `computeBadges` 零额外 I/O 产出轻量 `badge.nodeSummaries` 实现 0ms 同步直出，同时当 `tokenDetailByPipelineKey` 已加载时无缝融合深度模型信息。 |
| `panel/controller.mjs` / `panel/styles.css` (Toast & Loading) | 聚焦按钮 loading 与视口悬浮 Toast | **风险**：Node 测试环境残留未清理的 `setTimeout` 阻塞退出；浮层背景透明或被遮挡；显式 `display` 容器漏写 `[hidden]`。<br>**缓解**：Toast 自动消隐定时器调用 `.unref?.()` 并在 `dispose()` 清理；悬浮 Toast 配深/浅色 100% 不透明 `#hex` / `--ny-modal-elevated-bg` 背景与 `[hidden] { display: none }`。 |

---

## 2. `AC-01..06` → 验证命令矩阵

| AC 编号 | 验收标准摘要 | 精确验证命令 |
| --- | --- | --- |
| **AC-01** | 无可用聚焦目标（无 `terminalHandle` 且非可激活 `worktree`，如 `folder-workspace`）的 Pod 置灰禁用「聚焦」按钮，并通过 `title` 清晰说明原因 | `orca plugin test . --json`（`src/panel.test.ts` REQ-34 AC-01 用例） |
| **AC-02** | 点击可用 Pod「聚焦」按钮即时进入 loading 状态，并在视口内悬浮 Toast（及 Pod 局部状态）明确反馈成功或具体失败原因 | `orca plugin test . --json`（`src/panel.test.ts` REQ-34 AC-02 用例） |
| **AC-03** | 诊断抽屉补齐整链「总计（输入+输出）」与整链缓存命中（`cacheRead`）Token 绝对值，零货币/费用换算 | `orca plugin test . --json`（`src/worker.test.ts` & `src/panel.test.ts` REQ-34 AC-03 用例） |
| **AC-04** | 诊断抽屉新增按 Bot 节点聚合的 Token 消耗表（输入/输出/缓存命中及命中率/合计），支持同一 Bot 多模型或多轮返修汇总并保留模型明细，修复漏渲染的 `totalInputTokens` | `orca plugin test . --json`（`src/worker.test.ts` & `src/panel.test.ts` REQ-34 AC-04 用例） |
| **AC-05** | 点击链路中单个 Bot 节点（Node Inspector）同步展示该节点在本链路中的 Token 消耗摘要，关键指标具备清晰 Tooltip / 释义说明 | `orca plugin test . --json`（`src/panel.test.ts` REQ-34 AC-05 用例） |
| **AC-06** | 基于最新 `origin/main` 跑通全部 5 项 Hard Gates 并开具 Draft PR | 仓库根级 1-Call 聚合 Hard Gates + `gh pr create --draft --base main` |

---

## 3. TDD 实施子任务（`T01..T05`）

- [x] **T01（RED — 协议契约与失败测试先行）**：
  - 允许修改：`src/protocol.ts`、`src/panel.test.ts`、`src/worker.test.ts`
  - 内容：补充协议可选类型定义；在 `src/worker.test.ts` 与 `src/panel.test.ts` 先行编写覆盖 `AC-01..05` 的测试套件并运行确认处于预期的 RED 失败态。
- [x] **T02（GREEN — 诊断引擎补齐整链 `cacheRead` 与分 Bot / 分节点 Token 聚合）**：
  - 允许修改：`src/token-diagnostics.ts`
  - 内容：扩展 `resolveSessionsForTarget` 保留节点 `nodeId` / `botId` / `botDisplayName` / `round` 归属元数据；在 `aggregateBadgeFromSummaries` 输出 `totalCacheReadTokens` 与 `nodeSummaries`；在 `diagnosePipeline` 输出 `TokenNodeModelSummary` 的 `cacheReadTokens`/`cacheHitRate`、`botSummaries`（支持同 Bot 多轮返修与多模型/子 Worker 汇总与模型明细）及 `relayNodeSummaries`。
- [x] **T03（GREEN — 面板聚焦按钮禁用/Loading/视口悬浮 Toast 与抽屉/Inspector Token 明细渲染）**：
  - 允许修改：`panel/controller.mjs`、`panel/app.mjs`、`panel/styles.css`
  - 内容：实现 Pod 可聚焦性精确判定与禁用原因 Tooltip、`focusWorker` 按钮级 loading + 视口固定悬浮 Toast + 行内反馈；在诊断抽屉渲染整链「总计（输入+输出）」与 `cacheRead` 绝对值、按 Bot 聚合 Token 消耗表及多模型/多轮明细、补齐指标 5 `totalInputTokens`；在 `renderNodeInspectorHtml` 同步渲染单节点 Token 摘要与指标释义 Tooltip。
- [x] **T04（REFACTOR & 影响面/脱敏核查 + 全量硬门禁）**：
  - 允许修改：`docs/README.md`、`docs/plans/015-orca-needs-you-inbox-req-34.md`
  - 内容：执行 `blast-radius` 回归点验证与公开仓库脱敏扫描，更新 `docs/README.md` 索引，单条聚合命令跑通 `AGENTS.md` 全部 5 项 Hard Gates。
- [x] **T05（交付 — 推送分支与开具 Draft PR）**：
  - 内容：提交代码与计划文档，推送分支至 `origin` 并使用 `gh pr create --draft --base main` 创建 Draft PR（不转 Ready、不 Merge）。

---

## 4. 状态追踪表与执行记录

| 勾选 | 任务 ID | 子任务说明 | 状态 | 验证证据 |
| --- | --- | --- | --- | --- |
| [x] | `T01` | 协议契约扩展与 `AC-01..05` RED 单元测试编写 | 已完成 | `orca plugin test . --json` 验证新增 REQ-34 用例进入预期 RED 失败态 |
| [x] | `T02` | `src/token-diagnostics.ts` 整链 `cacheRead` 与分 Bot / 分节点聚合实现 | 已完成 | `src/worker.test.ts` REQ-34 用例（含跨轮共用 Home Chat 防双计验证）通过 |
| [x] | `T03` | `panel/*` 聚焦禁用/Loading/悬浮 Toast、诊断抽屉分 Bot 表与 Inspector 摘要实现 | 已完成 | `src/panel.test.ts` REQ-34 `AC-01..05` 全套断言通过 |
| [x] | `T04` | `blast-radius` 影响面与脱敏核查、文档索引同步及 5 项 Hard Gates 全绿 | 已完成 | `types+tsc` / `validate` / `test (75/75)` / `check` / `release-entry` 全部 PASS，脱敏扫描零泄漏 |
| [x] | `T05` | 推送远端分支并创建 Draft PR | 已完成 | 分支推送至 `origin` 并以 `gh pr create --draft --base main` 创建 Draft PR |

### QA Round 1 返修记录（`AC-05` 同 Bot 多轮异会话含 0-token 节点防串台）

- **缺陷根因**：当同一 Bot 存在多轮异会话节点（如 R1 `d:1` 已完成产生 `53.0k` Token，R2 `d:2` 新开会话刚启动尚为 `0` Token、未出现在 `badge.nodeSummaries` / `detail.relayNodeSummaries` 分节点权威列表中），展开 Token 诊断抽屉加载 `detail.botSummaries` 后，`panel/controller.mjs` 的 `resolveInspectorNodeTokenSummary` 在分节点权威列表未命中 `d:2` 时未及时返回 `null`，向下穿透到 `detail.botSummaries` 按 `botId` 兜底，误把 R1 的历史账单张冠李戴挂到 `⚡ 本棒 Token · R2`。
- **修复文件**：
  - `panel/controller.mjs`：重构 `resolveInspectorNodeTokenSummary` —— 当 `detail.relayNodeSummaries` 或 `badge.nodeSummaries` 分节点权威数组存在（含显式空数组 `[]`）时，仅在精确命中 `node.nodeId` 或命中同 `chatId` 共享会话兄弟节点（统一标记 `isSharedSessionAggregate: true`）时返回摘要，否则立即返回 `null`，严禁穿透到 `detail.botSummaries`；仅在旧快照缺省分节点权威数组回退 `detail.botSummaries` 时，补充 `byBot.nodeIds` 单节点/同 `chatId` 共享会话归属校验，拒绝跨会话账单串台。
  - `src/panel.test.ts`：新增 `REQ-34 QA-Round-1 Regression (AC-05)` 用例（先验证 RED 失败再验证 GREEN 通过），覆盖同 Bot 多轮异会话 0-token R2 节点在展开诊断抽屉前/后均零串台、切换回 R1 正常展示 `53.0k`、跨轮共用同一 `chatId` 会话展示「跨轮共用会话累计」、旧快照缺省权威列表 `byBot.nodeIds` 归属拦截及显式空权威列表 `[]` 防穿透。
  - `AGENTS.md`：在 `## 4. Anti-Patterns & Guardrails` 补充单棒级 `nodeId` 视图禁止无条件穿透回退跨轮 `botId` 聚合数据的防复发护栏（保持 `<=15` 条与 `<=120` 行硬门禁）。
- **验证结论**：QA Round 1 最小复现单行脚本返回退出码 `0`（零泄漏），`AGENTS.md` 全部 5 项 Hard Gates（`types+tsc`、`validate`、`test`、`check`、`release-entry`）、公开仓库脱敏检查与零费用/金额词汇回归检查全部 PASS。
