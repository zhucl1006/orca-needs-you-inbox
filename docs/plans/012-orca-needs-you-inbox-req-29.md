# 移除「导入最佳实践」并修复一键写入 AGENTS.md 弹窗背景透明（v0.7.2）实施计划

**Plan ID：** `012-orca-needs-you-inbox-req-29`
**Task ID：** `ORCA-NEEDS-YOU-INBOX-REQ-29`
**创建时间：** 2026-12-23
**最后更新：** 2026-12-23
**当前状态：** 已完成
**负责人：** Developer
**目标版本：** `0.7.2`
**目标：** 彻底移除主视图与各面板中的「导入最佳实践」入口按钮及静态预设导入流程，完整保留执行链 / Token 全景归因内的动态防复发规则沉淀、复制、启动 Chat 与「一键写入 AGENTS.md」闭环；修复打开「一键写入 AGENTS.md」及规则沉淀弹窗时的背景透底、双层叠影与浅/深色实色 fallback 缺失问题，并将插件版本号升级至 `0.7.2`。

---

## 1. 需求与影响分析

### 1.1 业务目标与 In Scope
1. **移除「导入最佳实践」入口与静态预设导入流程（`AC-01`）**：
   - **主视图与抽屉入口清理**：移除主视图顶栏 `renderTelemetryBar` 的 `📦 导入最佳实践` 按钮（`.bp-trigger-btn`）及 Token 全景归因抽屉右上角 `.drawer-head-actions` 的重复 `📦 导入最佳实践` 按钮；仅保留抽屉底部紧凑动态归因沉淀入口条（`📦 沉淀规则到 AGENTS.md`，绑定当前 `pipelineKey`）；
   - **静态预设死代码清理**：清理 `panel/controller.mjs` 与 `panel/app.mjs` 中的 `DEFAULT_BEST_PRACTICE_RULES`、`bestPracticeRules`、`supplementOpenByScope`、`toggleAgentsMdSupplement`、`toggleBestPracticePanel`、`isBestPracticePanelOpen`、无 `pipelineKey` 全局 `'best-practice'` 静态预设弹窗分支及对应死事件；清理 `src/protocol.ts`、`src/agents-md-rules.ts`、`src/worker.ts` 中无用的 `BEST_PRACTICE_GUARDRAIL_RULES` 与 `GetAgentsMdContextResult.bestPracticeRules` 静态预设导出；
   - **完整保留动态规则沉淀闭环**：执行链 / Token 全景归因内的 5 维动态归因规则合成（`deriveDiagnosticGuardrailRules`）、自动推断关联仓库、UTF-8 回读校验规则复制、启动独立 Chat 合入、以及「🛡️ 一键写入 AGENTS.md」安全 Diff 预览与原子直写能力 100% 保持完好（0 告警健康执行链展示健康 0 病灶提示且禁用空规则操作按钮）。
2. **修复「一键写入 AGENTS.md」弹窗背景透明与深/浅色隔离（`AC-02`）**：
   - **根因 1（`z-index` 级联覆盖与双弹窗同屏叠影）**：`panel/styles.css` 中 `.agents-crystallize-backdrop { z-index: 85 }` 与 `.agents-preview-backdrop { z-index: 95 }` 写在 `.agents-modal-backdrop { z-index: 90 }` 之前且权重相同 `(0,1,0)`，导致二级预览弹窗 `z-index` 被拉平至 `90`；且二级弹窗（`max-width: 560px`）打开时一级弹窗（`max-width: 600px`）仍在下层渲染外露边缘文字；
   - **根因 2（缺少独立不透明表面 Token、字面量实色 fallback 与子容器实色底）**：`.agents-modal-dialog` 缺少 `background-color` 字面量实色声明与 `var(..., #hex)` fallback，边框使用了 `91%` 透明的 `--ny-card-border`，`.agents-modal-header` / `.agents-modal-body` / `.agents-modal-footer` 无独立实色背景，弹窗内 `.agents-rule-item` 复用了 `96.5%` 透明的 `--ny-card-bg`，`.agents-diff-box` 缺少浅色主题实色样式；
   - **修复措施**：
     - 在 `:root` 与 `html.light, html[data-theme="light"], body.light` 定义 100% 不透明专属弹窗变量（`--ny-modal-backdrop-bg`、`--ny-modal-bg`、`--ny-modal-section-bg`、`--ny-modal-elevated-bg`、`--ny-modal-border`、`--ny-modal-shadow`）；
     - 为 `.agents-modal-backdrop` 配置半透明深色隔离遮罩（深色 `rgba(2, 6, 23, 0.72)` / 浅色 `rgba(15, 23, 42, 0.55)`，含 `background-color` 与 `var()` 字面量双重 fallback、`z-index: 1000`、`isolation: isolate`），并在其后显式声明 `.agents-modal-backdrop.agents-crystallize-backdrop { z-index: 1000 }` 与 `.agents-modal-backdrop.agents-preview-backdrop { z-index: 1010 }`；
     - 为 `.agents-modal-dialog` 及其 `header` / `body` / `footer` / 弹窗内 `context-bar` / `rule-item` / `repo-select` / `diff-box` 配置深/浅色双主题 100% 不透明实体背景色（含显式 `#1b2029` / `#ffffff` 实色 fallback）、实色边框、`12px` 圆角、立体阴影、`opacity: 1` 与 `isolation: isolate`；
     - 当点击「🛡️ 一键写入 AGENTS.md」打开二级 `agentsMdPreviewModal` 时，挂起一级 `renderAgentsMdModalHtml()` 的 DOM 渲染（内存中完整保留 `agentsMdModal` 与勾选/草稿状态），彻底杜绝双层遮罩叠加与底层弹窗边缘叠影，关闭二级弹窗后无缝还原一级弹窗。
3. **版本号升至 `v0.7.2`、硬门禁与 Draft PR（`AC-03`）**：
   - 更新 `orca-plugin.json`（`0.7.2`）、`README.md`、`docs/README.md`、`AGENTS.md`；跑通 5 项硬门禁、`blast-radius` 代码实证与公开仓脱敏核查；开具 **Draft PR** 并附注本机插件更新生效命令。

### 1.2 Out of Scope
- 不移除 Token 全景归因 / 执行链内的动态归因规则生成、复制、启动 Chat 及「一键写入 AGENTS.md」弹窗流程与底层安全直写引擎；
- 不涉及无关页面重构，不新增宿主权限（严格保持 3 项最小权限），全程 `0` 次 Notion MCP 调用，严禁自行转 Ready 或 Merge PR。

### 1.3 受影响文件与关键风险
- **受影响文件**：`src/protocol.ts`、`src/agents-md-rules.ts`、`src/worker.ts`、`panel/controller.mjs`、`panel/app.mjs`、`panel/styles.css`、`src/agents-md-rules.test.ts`、`src/worker.test.ts`、`src/panel.test.ts`、`orca-plugin.json`、`README.md`、`docs/README.md`、`AGENTS.md`。
- **关键风险（二级预览弹窗关闭或改走 Chat 后的状态连续性）**：挂起一级弹窗 DOM 时绝不能清空 `agentsMdModal` 内存引用或 `selectedRuleIdsByScope` / `selectedRepoIdByScope` / 审批草稿 `draftsByUid`，确保点击「取消 / ✕ / Esc」或确认写入后状态 100% 连续无损。

---

## 2. AC → 验证命令矩阵

| AC-ID | 核心验收点 | 验证文件 | 精确验证命令 |
|---|---|---|---|
| AC-01 | 主视图顶栏与 Token 抽屉头部均不再出现「导入最佳实践」按钮及静态预设导入流程/死代码；执行链动态归因规则生成、复制、启动 Chat 与「一键写入 AGENTS.md」完整可用 | `src/agents-md-rules.test.ts`, `src/worker.test.ts`, `src/panel.test.ts` | `orca plugin test . --json` |
| AC-02 | 一级规则沉淀弹窗与「一键写入 AGENTS.md」二级预览弹窗具备半透明深色隔离遮罩、100% 不透明实体背景（深色 `#1b2029` / 浅色 `#ffffff` 双重 fallback）、实色边框/圆角/阴影、正确 `z-index` 层级及单层无叠影渲染 | `src/panel.test.ts`, `panel/styles.css` | `orca plugin test . --json` |
| AC-03 | 版本号升至 `0.7.2`（3 项权限不变），`tsc` / `validate` / `test` / `check` / `release-entry` 5 项硬门禁 100% PASS，公开仓脱敏零违规并开具 Draft PR | 全仓门禁 | `orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit && orca plugin validate . --json && orca plugin test . --json && orca plugin check . --json && orca plugin release-entry . --json` |

---

## 3. TDD 实施子任务（`T01..T04`）

| 任务ID | 任务描述 | 依赖 | 模式 | 文件边界 | 验证命令 |
|---|---|---|---|---|---|
| T01 | `RED`（编写/调整失败测试）：更新 `src/agents-md-rules.test.ts`、`src/worker.test.ts`、`src/panel.test.ts`，断言「导入最佳实践」按钮与静态预设字段/入口已彻底移除，同时断言动态归因规则生成/复制/一键写入完好，并新增 `.agents-modal-backdrop` 与 `.agents-modal-dialog` 深/浅色 100% 不透明背景 fallback、`z-index` 层级与单层无叠影断言，运行测试验证预期红灯 | 无 | 串行 | 允许写：`src/agents-md-rules.test.ts`, `src/worker.test.ts`, `src/panel.test.ts` | `orca plugin test . --json`（预期 RED） |
| T02 | `GREEN`（清理静态预设导入并实现动态沉淀聚焦）：清理 `src/protocol.ts`、`src/agents-md-rules.ts`、`src/worker.ts`、`panel/controller.mjs`、`panel/app.mjs` 中的「导入最佳实践」按钮与静态预设导入死代码，保留并收敛执行链动态规则沉淀与二级预览单层挂起逻辑 | T01 | 串行 | 允许写：`src/protocol.ts`, `src/agents-md-rules.ts`, `src/worker.ts`, `panel/controller.mjs`, `panel/app.mjs` | `orca plugin test . --json` |
| T03 | `GREEN`（修复弹窗透底与深/浅色不透明实体表面样式）：升级 `panel/styles.css` 弹窗专属不透明设计变量、半透明深色隔离遮罩、`.agents-modal-dialog` 及子分区/子卡片深浅色 100% 不透明实色 fallback、实色边框/圆角/阴影与正确 `z-index` 层级，跑通全部单测 | T02 | 串行 | 允许写：`panel/styles.css` | `orca plugin test . --json`（预期全 GREEN） |
| T04 | `REFACTOR`、版本号升至 `0.7.2`、`blast-radius` 实证与 5 项硬门禁：更新 `orca-plugin.json`、`README.md`、`docs/README.md`、`AGENTS.md`，执行 `blast-radius` 脚本验证与脱敏扫描，跑通 1-Call 聚合硬门禁并提交开具 Draft PR | T03 | 串行 | 允许写：`orca-plugin.json`, `README.md`, `docs/README.md`, `AGENTS.md`, 本计划文档 | 1-Call 5 项 Hard Gates 全部 PASS |

---

## 4. 状态追踪表与执行记录

| 状态 | 任务ID | 当前状态 | 完成证据 |
|---|---|---|---|
| [x] | T01 | 已完成 | `src/agents-md-rules.test.ts`、`src/worker.test.ts`、`src/panel.test.ts` 新增「导入最佳实践」移除断言与弹窗深/浅色 100% 不透明背景/遮罩/单层挂起断言，验证 6 项预期红灯 |
| [x] | T02 | 已完成 | `src/protocol.ts`、`src/agents-md-rules.ts`、`src/token-diagnostics.ts`、`src/worker.ts`、`panel/controller.mjs`、`panel/app.mjs` 彻底移除静态预设导入入口与死代码，保留执行链动态归因规则沉淀与二级预览挂起一级弹窗 DOM 逻辑 |
| [x] | T03 | 已完成 | `panel/styles.css` 新增 `--ny-modal-*` 深/浅色 100% 不透明实体表面变量、显式 `#1b2029`/`#ffffff` 字面量 `background-color` fallback、半透明深色隔离遮罩、实色边框/圆角/阴影及正确 `z-index` 层级，全量测试套件 100% PASS |
| [x] | T04 | 已完成 | 升级 `orca-plugin.json` 至 `0.7.2`、同步更新 `README.md`/`docs/README.md`/`AGENTS.md`（44/120 行，15/15 条护栏）/`docs/harness/lessons.md`，实跑 `blast-radius` 代码实证、脱敏扫描与全部 5 项 Hard Gates 全绿 |
