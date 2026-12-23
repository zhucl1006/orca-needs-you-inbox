# Token 诊断突刺误判、单轮缓存判空与节点模型卡片聚合修复（v0.6.1）实施计划

**Plan ID：** `006-orca-needs-you-inbox-bug-23`
**创建时间：** 2026-12-23
**最后更新：** 2026-12-23
**当前状态：** 已完成
**负责人：** Developer
**目标：** 修复 `v0.6.0` Token 诊断引擎与抽屉面板在首轮/估算单步突刺误判、复盘 Prompt 突刺文案矛盾、单轮冷启动与估算无缓存会话 `cacheHitRate = 0%` 误判、模块 5 已回收子 Worker 空壳 `Unknown · 总输出 0` 重复卡片及 `options.model` 数组格式解析失败等缺陷，并按仓库自动发版流水线规范递增补丁版本至 `v0.6.1`。

---

## 1. 背景与范围护栏

### 1.1 In Scope
- **首轮与估算单步突刺修正（`AC-01`）**：
  - 移除 `src/token-diagnostics.ts` 中未导出的 `FIRST_STEP_SPIKE_THRESHOLD_TOKENS` 常量及 `i === 0` 首轮硬阈值判定；
  - `computeStepSpikesMeta()` 仅统计相邻真实步骤增量（`i >= 1 && !curr.isEstimated && !prev.isEstimated && delta >= 10_000`），避免单轮冷启动或 `contextUsage` 估算快照（如 `46.9k`）被误判为 `spikeCount = 1` 及 `danger` 徽章；
  - 为账单摘要指纹引入版本前缀（`v2|...`），确保已持久化在 `STORAGE_KEY_TOKEN_CACHE` 中的 `v0.6.0` 陈旧误判摘要在升级后首次轮询自动失效重算。
- **复盘 Prompt 突刺文案对齐（`AC-02`）**：
  - `buildOptimizationPrompt()` 在 `detail.spikes.length === 0 && detail.badge.spikeCount > 0` 时与 `panel/controller.mjs` 对齐输出 `检测到上下文跃升，未定位到大体积工具调用记录`，消除计数与明细自相矛盾。
- **单轮/估算无缓存命中率判空与展示对齐（`AC-03`）**：
  - `aggregateBadgeFromSummaries()` 在有效聚合 `llmCalls < 2` 或 `isEstimated && totalCacheReadTokens === 0` 时令 `cacheHitRate = null`；
  - 核查并加固 `panel/controller.mjs`（微章 `1393-1402`、抽屉 `1540-1549` 与 `1664-1676`）及 `buildOptimizationPrompt()` 所有 `cacheHitRate` 消费位置：显式校验有限数值（杜绝 `null` / `undefined` 参与比较的隐式转换陷阱），对 `null` 正确渲染 `N/A`，且抽屉绝不对 `0%`（或 `<70%`）或 `null` 误输出“缓存连续命中良好，无显著断层”。
- **消除模块 5 重复 `Unknown · 总输出 0` 卡片并聚合有效节点（`AC-04`）**：
  - `diagnosePipeline()` 构建 `nodeModels`、`callsByNode` 与 `sourcesSet` 时跳过 `quality === 'unavailable' || llmCalls <= 0` 的已回收空壳会话（保留去重后的 `degradedNodes` 供排障提示）；
  - 对有效会话按 `(nodeLabel, provider, model)` 保序合并累加 `llmCalls`、`totalInputTokens`、`totalOutputTokens` 与精确 `thinkingTokens`，并在合并后重算 `thinkingRatioPct` 与 `tierHint`；保留有真实输出但缺 `model` 的会话（如 Codex 无模型日志回退 `Unknown`）既有兼容行为。
- **兼容数组型 `options.model`、补齐回归测试与补丁版本检查（`AC-05`）**：
  - 新增并导出 `normalizeSessionModelField()`，在 `readSessionRecordMetas()` 中兼容字符串与字符串数组形式的 `options.model` / `resumeCursor.model`（过滤修剪非空字符串后取末元素，使 `["deepseek-official", "deepseek-flash"]` 规范化为 `"deepseek-flash"` 并准确归类为 `light`）；
  - 补齐覆盖 6 类核心场景的单元与面板测试；
  - 经核验远端已存在 `v0.6.0` Tag 与 GitHub Release（指向 `745702a`），依据 `.github/workflows/release.yml` 幂等发版机制将 `orca-plugin.json` 版本升至 `"0.6.1"` 并同步 `docs/README.md`。

### 1.2 Out of Scope
- ❌ 不新增任何宿主权限或外部网络请求，全程禁止出现货币符号与单价换算；
- ❌ 不改变 `src/worker.test.ts` 中 Codex 有真实输出但缺 `model` 时保留 `Unknown` 的既有契约；
- ❌ 不修改审批乐观锁、三区合流拓扑或无关模块逻辑；
- ❌ 严禁将 Draft PR 转为 Ready 或自行 Merge，严禁引入任何真实会话 ID、私人路径或敏感代号。

### 1.3 关键风险与影响模块
- **影响模块**：`src/token-diagnostics.ts`、`panel/controller.mjs`、`src/worker.test.ts`、`src/panel.test.ts`、`orca-plugin.json`、`docs/README.md`、`AGENTS.md`。
- **升级缓存兼容风险**：若不更新指纹前缀，宿主 `STORAGE_KEY_TOKEN_CACHE` 中已落盘的 `v0.6.0` 已完结会话摘要因文件 `mtimeMs + size` 未变会继续命中旧缓存，导致修复后老卡片仍显示旧突刺或旧 `Unknown` 模型；通过指纹前缀 `v2|` 可零副作用原地刷新。
- **JS `null` 比较隐式转换风险**：在 JS 中 `null < 70` 为 `true`（`Number(null) === 0`），且 `undefined !== null` 为 `true`；所有前端与后端 `cacheHitRate` 分支统一通过 `typeof rate === 'number' && Number.isFinite(rate)` 显式收窄。

---

## 2. TDD 子任务拆解

| 任务ID | 任务描述 | 依赖 | 执行模式 | 写入边界 | 验证命令与预期输出 |
|---|---|---|---|---|---|
| T01 | `RED`：在 `src/worker.test.ts` 与 `src/panel.test.ts` 先行编写覆盖 `AC-01..05` 全部 6 类场景的失败测试并确认断言失败 | 无 | 串行 | 修改 `src/worker.test.ts`, `src/panel.test.ts`；只读 `src/token-diagnostics.ts`, `panel/controller.mjs` | `orca plugin test . --json` 新增测试按预期 `RED` 失败 |
| T02 | `GREEN`（后端引擎）：在 `src/token-diagnostics.ts` 修复首轮/估算突刺、Prompt 突刺文案、单轮/估算 `cacheHitRate = null`、空壳会话过滤与同节点同模型聚合、数组型 `options.model` 解析及 `v2|` 缓存指纹前缀 | T01 | 串行 | 修改 `src/token-diagnostics.ts`；只读测试文件 | `orca plugin test . --json` 中 `src/worker.test.ts` 全量通过 |
| T03 | `GREEN`（前端面板）：在 `panel/controller.mjs` 修复微章与抽屉 `cacheHitRate` 显式数值守卫、`N/A` 与 `0%` / `<70%` 提示文案分支 | T02 | 串行 | 修改 `panel/controller.mjs`；只读测试文件 | `orca plugin test . --json` 全量测试 `GREEN` 通过 |
| T04 | `REFACTOR` & 门禁闭环：递增 `orca-plugin.json` 至 `0.6.1`，同步 `docs/README.md` 与 `AGENTS.md` 防复发护栏，执行 `blast-radius` 实证核查与 5 项 Hard Gates | T03 | 串行 | 修改 `orca-plugin.json`, `docs/README.md`, `AGENTS.md`, 本计划文档 | `tsc` / `validate` / `test` / `check` / `release-entry` 全退出码 0 |

---

## 3. AC → 验证命令矩阵

| AC-ID | 核心验收点 | 验证层级与定位 | 精确验证命令 |
|---|---|---|---|
| AC-01 | `computeStepSpikesMeta()` 跳过 `i === 0` 与 `isEstimated` 步骤；单轮 `46.9k` `dsh` 估算会话 `spikeCount === 0` 且不标红 `danger`；移除 `FIRST_STEP_SPIKE_THRESHOLD_TOKENS` | Unit (`src/worker.test.ts`) | `orca plugin test . --json` |
| AC-02 | `buildOptimizationPrompt()` 在 `spikes.length === 0 && badge.spikeCount > 0` 时输出“检测到上下文跃升，未定位到大体积工具调用记录” | Unit (`src/worker.test.ts`) | `orca plugin test . --json` |
| AC-03 | `llmCalls < 2` 或 `isEstimated && totalCacheReadTokens === 0` 时 `cacheHitRate === null`；微章、抽屉与 Prompt 正确展示 `N/A`，抽屉对 `0%` 与 `null` 绝不输出“缓存连续命中良好” | Unit + DOM (`src/worker.test.ts` + `src/panel.test.ts`) | `orca plugin test . --json` |
| AC-04 | `diagnosePipeline()` 跳过 `unavailable / llmCalls <= 0` 空壳会话（保留 `degradedNodes`），按 `(nodeLabel, provider, model)` 累加合并并重算 `thinkingRatioPct`；兼容 Codex 真实输出 `Unknown` | Unit (`src/worker.test.ts`) | `orca plugin test . --json` |
| AC-05 | 兼容数组型 `options.model`（如 `["deepseek-official","deepseek-flash"]`）；6 类新增单测与全量回归通过；升版 `orca-plugin.json` 至 `0.6.1` 并通过全部 Hard Gates | Unit + Gates (`src/worker.test.ts` + `orca plugin *`) | `orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit && orca plugin validate . --json && orca plugin test . --json && orca plugin check . --json && orca plugin release-entry . --json` |

---

## 4. 状态勾选总览表

| 状态 | 任务ID | 当前状态 | 开始时间 | 完成时间 | 验证证据 |
|---|---|---|---|---|---|
| [x] | T01 | 已完成 | 08:53 | 08:55 | `orca plugin test . --json` 3 项新增 `BUG-23` 测试均按预期 `RED` 断言失败（既有 42 项通过） |
| [x] | T02 | 已完成 | 08:55 | 08:57 | `src/token-diagnostics.ts` 修复首轮/估算突刺、Prompt 突刺文案、单轮/估算 `cacheHitRate = null`、空壳过滤与同节点聚合、数组型 `options.model` 及 `v2|` 缓存指纹 |
| [x] | T03 | 已完成 | 08:57 | 08:58 | `panel/controller.mjs` 新增 `normalizeFiniteCacheHitRate` 显式数值守卫并修复 `N/A` 与 `0%`/`<70%` 文案分支，`orca plugin test . --json` 45/45 全绿 |
| [x] | T04 | 已完成 | 08:58 | 09:00 | 升版 `orca-plugin.json` 至 `0.6.1`，同步 `docs/README.md`、`docs/harness/lessons.md` 与 `AGENTS.md`（44 行/15 条护栏），5 项 Hard Gates 全部退出码 0 |
