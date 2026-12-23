# v0.6.3 单节点动态呼叫基线、热轮次缓存与 TTL 二分类、Antigravity 精确对账过滤及模块 1 节点归因（REQ-25）实施计划

**Plan ID：** `008-orca-needs-you-inbox-req-25`
**创建时间：** 2026-12-23
**最后更新：** 2026-12-23
**当前状态：** 已完成
**负责人：** Developer
**目标：** 完成 `v0.6.3` 四项核心诊断精准度与可观测性升级——（1）将呼叫次数健康判定解耦为按节点角色自适应的单会话峰值基线（常规 `<=25` / 实测类 `<=40`）；（2）将 Prompt Cache 主指标升级为剔除各会话首呼后的「热轮次命中率」并按 `5 分钟 (300,000 ms)` 阈值将断层自动二分类为「TTL 自然过期」与「热执行前缀击穿」；（3）优先关联 Antigravity `transcript.jsonl` 精确对账并严格过滤 `.db` `gen_metadata` 中 `>100KB` 无精确 Usage 的环境/状态快照大 Blob，根治 `~244k` 估算假阳性；（4）在模块 1（`>200k 调用次数`）及诊断 Prompt 中补齐按节点归因明细并对超限节点显著标红高亮。

---

## 1. 背景与范围护栏

### 1.1 In Scope（核心需求与架构边界）
1. **优化 A / `AC-01` — 单节点峰值呼叫动态基线**：
   - 判定主口径由整链简单累加改为**各独立会话按自身节点类型基线逐一评估后取全链最严重等级**：
     - 常规研发/协调节点单会话：`<= 25 次` 健康（`healthy`），`26 ~ 40 次` 关注（`warning`，触发 `high_calls`），`> 40 次` 告警（`danger`，触发 `high_calls` 且升级 `danger`）。
     - UI/真机体验实测类节点（`nodeLabel` 含 `体验官` 或 `实测`）：放宽单会话健康基线至 `<= 40 次`（`41 ~ 60 次` 关注，`> 60 次` 告警）。
     - 混合链路逐节点按自身适用基线独立判定并取全链最严重等级，杜绝多节点低步数接力链（如 4 节点各 8 呼共 32 呼）误报 `high_calls`、实测节点 35 呼误告警、或常规节点 30 呼被实测节点掩盖。
   - 模块 2 展示升级为 `整链共 N 次 · 单节点峰值 M 次（<节点名>）`（0 呼空链优雅回退为 `整链共 0 次 · 单节点峰值 0 次（暂无活跃节点）`），并在模块副文、5 要素说明浮层与结构化诊断 Prompt 中同步阐明“跨站拆棒重在控制单会话步数而非限制整链总步数”及常规 `<=25` / 实测类 `<=40` 基线。
2. **优化 B / `AC-02` — Prompt Cache「热轮次命中率」主口径 + `5 分钟 TTL` 断层自动二分类**：
   - 剔除各独立会话各自第 1 次冷启动调用后，汇总剩余热轮次计算主指标 `cacheHitRate = warmCacheReadTokens / warmInputTokens`；同时计算并保留含首呼的全量总缓存命中率 `overallCacheHitRate` 于副标与诊断 Prompt 中对照。
   - 当全链所有会话均 `<= 1` 呼（`warmLlmCalls === 0`）时，精确账单主指标显示 `首轮冷启动（无热轮次）` 且绝不误报 `low_cache`。
   - 同一会话相邻精确步骤发生缓存骤降（前步总输入 `>= 4096` 且当步冷输入 `>= 4096`，当步 `cache_read` 归零或相对骤降 `> 70%` / 命中率大幅跌落）时，按毫秒级时间差 `Δt` 自动二分类：
     - `Δt > 300_000 ms`（`> 5 min`）：归入 **`TTL 自然过期 X 次`**，不触发异常缓存击穿告警；
     - `Δt <= 300_000 ms`（`<= 5 min` 或缺失时间戳回退）：归入 **`热执行前缀击穿 Y 次`**，触发 `low_cache` 关注告警。
   - UI 模块 3 与诊断 Prompt 同步输出热轮次命中率、含首呼全量命中率及二分类统计。
3. **优化 C / `AC-03` — Antigravity `transcript.jsonl` 精确对账与 `.db` `gen_metadata` 大快照 Blob 过滤**：
   - 解析 Antigravity 会话（兼容字符串与 `{ path }` 对象型 `accountHome`）时，优先读取同一 `agy-sessions/<hash>/brain/<convId>/.system_generated/logs/transcript.jsonl` 中的 `PLANNER_RESPONSE` 等精确响应（单步上下文水位 = `input_tokens + cache_read_tokens` + 可选 `cache_write_tokens`，提取精确 `output_tokens`、时间戳与模型名），账单指纹合并 `transcript.jsonl` 与 `.db`（含 `.db-wal`）。
   - 当 `transcript.jsonl` 已提供精确步骤时以其为准（仅可按序无损补齐 `.db` 同一步的精确 `thinkingTokens` 或尚未落盘 `transcript.jsonl` 的更新精确步，严禁重复叠加或用粗略估算覆盖）。
   - 读取 `.db`（`steps` 与 `gen_metadata` 表）时，严格过滤/跳过无精确 Usage 结构且体积 `> 100KB`（`102,400 bytes`）的环境/状态快照大 Blob，绝不按原始字节长度折算伪造单步估算调用，亦不因大快照 Blob 误触发损坏回退拉取宿主字节粗算的 `~244k` 假阳性。
4. **优化 D / `AC-04` — 模块 1（`>200k 调用次数`）按节点归因明细与标红高亮**：
   - 在 `PipelineTokenDiagnosisDetail` 新增 `nodeOver200kBreakdown`，按超限状态、`>200k` 次数降序、峰值水位降序输出链路各节点（Bot 与子 Worker）归因明细。
   - 模块 1 渲染各节点芯片（`nodeLabel` 严格经 `escapeHtml` 转义）：超限节点使用 `.node-over200k-chip.is-over200k` 显著红色高亮与 `🔴` 标记（如 `Developer · Worker (2 次 🔴 · 峰值 218.4k)`），未超限节点亦清晰列出峰值水位（如 `Developer (0 次 · 峰值 51.0k)`）。
   - 结构化诊断 Prompt 第 1 项同步附带各节点的 `>200k` 次数与峰值上下文水位分布明细。
5. **版本与工程护栏同步**：
   - 升版 `orca-plugin.json` 至 `0.6.3`，升级账单指纹前缀至 `v4|`，同步 `docs/README.md` 与防复发护栏。

### 1.2 Out of Scope
- ❌ 不修改 Orca 宿主自身或 Antigravity `.db` / `transcript.jsonl` 存储写入逻辑；
- ❌ 不引入任何厂商价格表或货币金额换算（`$`/`¥`/`USD`/`RMB`），不新增任何宿主权限；
- ❌ 不破坏 `BUG-23`、`BUG-24` 等既有回归测试契约，严禁直接推送 `main`、转 Ready 或自行 Merge PR。

### 1.3 关键风险与影响模块
- **影响模块**：`src/protocol.ts`、`src/token-diagnostics.ts`、`panel/controller.mjs`、`panel/styles.css`、`src/worker.test.ts`、`src/panel.test.ts`、`orca-plugin.json`、`docs/README.md`、`docs/harness/lessons.md`、`AGENTS.md`。
- **缓存升级与旧快照水合安全**：新增协议字段采用向后兼容可选属性（引擎端 100% 填充，前端提供安全默认值），账单缓存指纹由 `v3` 升至 `v4` 强制淘汰旧缓存结构，且 `buildTokenBadgeSignature` 纳入新增微章指标确保轮询刷新时抽屉详情即时同步失效。
- **XSS 安全红线**：模块 1 与模块 2 新增渲染的 `nodeLabel` / `peakNodeLabel` 必须 100% 经过 `escapeHtml` 转义。

---

## 2. TDD 子任务拆解

| 任务ID | 任务描述 | 依赖 | 执行模式 | 写入边界 | 验证命令与预期输出 |
|---|---|---|---|---|---|
| T01 | `RED`：在 `src/worker.test.ts` 与 `src/panel.test.ts` 先行编写覆盖 `AC-01` ~ `AC-04` 的失败单测（多节点 4×8=32 呼不误报、常规 vs 体验官/实测混合链动态基线、多会话首呼剔除热轮次命中率、全单呼无热轮次、`Δt > 5m` TTL 自然过期不告警 vs `Δt <= 5m` 热执行前缀击穿告警、`transcript.jsonl` `PLANNER_RESPONSE` 对账与 `.db` `gen_metadata` `>200KB` 大快照 Blob 过滤防 `244k` 假阳性、模块 1 按节点归因标红高亮 + XSS 转义 + Prompt 同步） | 无 | 串行 | 修改 `src/protocol.ts`（仅类型签名占位防编译阻断）, `src/worker.test.ts`, `src/panel.test.ts` | `orca plugin test . --json` 新增 `REQ-25` 用例按预期在业务断言处 `RED` 失败 |
| T02 | `GREEN`（诊断引擎 `AC-01..04`）：在 `src/token-diagnostics.ts` 实现 `v4` 指纹、单会话角色动态呼叫基线、热轮次命中率与 `300,000 ms` TTL/热击穿二分类、`transcript.jsonl` 优先对账与 `.db` `gen_metadata` `>100KB` 无 Usage 大快照过滤、模块 1 `nodeOver200kBreakdown` 聚合及 `buildOptimizationPrompt` 全口径同步 | T01 | 串行 | 修改 `src/protocol.ts`, `src/token-diagnostics.ts` | `orca plugin test . --json` 中 `src/worker.test.ts` 全量 `GREEN` 通过 |
| T03 | `GREEN`（沙盒面板 UI `AC-01, AC-02, AC-04`）：在 `panel/controller.mjs` 与 `panel/styles.css` 实现模块 1 按节点归因芯片与 `.is-over200k` 标红高亮、模块 2 `整链共 N 次 · 单节点峰值 M 次（<节点名>）` 与动态基线说明、模块 3 热轮次主指标/全量对照/断层二分类文案及 `buildTokenBadgeSignature` 同步 | T02 | 串行 | 修改 `panel/controller.mjs`, `panel/styles.css` | `orca plugin test . --json` 全量测试 100% `GREEN` 通过 |
| T04 | `REFACTOR` & 发版门禁闭环：更新 `orca-plugin.json` 版本至 `0.6.3`，同步 `docs/README.md`、`docs/harness/lessons.md` 与 `AGENTS.md`，执行 `blast-radius` 代码实证核查、公开仓脱敏检查与 `AGENTS.md` 全部 5 项 Hard Gates | T03 | 串行 | 修改 `orca-plugin.json`, `docs/README.md`, `docs/harness/lessons.md`, `AGENTS.md`, 本计划文档 | 5 项 Hard Gates 全退出码 0，`git diff origin/main` 零隐私泄露 |

---

## 3. AC → 验证命令矩阵

| AC-ID | 核心验收点 | 验证层级与测试定位 | 精确验证命令 |
|---|---|---|---|
| AC-01 | 4 节点各 8 呼（共 32 呼）不误报 `high_calls`；常规节点 `>25`/`>40` 与实测类节点（体验官/实测）`>40`/`>60` 各自按适用基线触发关注/告警且混合链不互相掩盖；模块 2 展示 `整链共 N 次 · 单节点峰值 M 次（<节点名>）`（含 0 呼优雅回退）及基线释义，诊断 Prompt 同步对齐 | Unit + Worker RPC + Panel DOM (`src/worker.test.ts` + `src/panel.test.ts`) | `orca plugin test . --json` |
| AC-02 | 多会话剔除各自第 1 次冷启动后计算热轮次命中率并保留全量命中率对照；全单呼无热轮次显示 `首轮冷启动（无热轮次）` 不误报；同一会话缓存骤降按 `Δt > 300,000 ms` 归入 `TTL 自然过期`（不告警）、`Δt <= 300,000 ms` 归入 `热执行前缀击穿`（告警），UI 与诊断 Prompt 同步输出 | Unit + Worker RPC + Panel DOM (`src/worker.test.ts` + `src/panel.test.ts`) | `orca plugin test . --json` |
| AC-03 | Antigravity 会话优先读取 `transcript.jsonl` `PLANNER_RESPONSE`（`input_tokens + cache_read_tokens`）精确对账且不与 `.db` 重复叠加；读取 `.db` `gen_metadata` 时严格过滤 `>100KB`（如 `>200KB`）无精确 Usage 大快照 Blob，彻底消除 `~244k` 估算假阳性与假突刺 | Unit + Integration (`src/worker.test.ts`) | `orca plugin test . --json` |
| AC-04 | 模块 1 渲染各节点 `>200k` 次数与峰值上下文水位分布，超 `200k` 节点显著标红高亮（`.is-over200k` + `🔴`）、未超限节点清晰列出峰值且 `nodeLabel` 防 XSS 安全转义；结构化诊断 Prompt 同步携带各节点 `>200k` 次数与峰值明细 | Unit + Worker RPC + Panel DOM (`src/worker.test.ts` + `src/panel.test.ts`) | `orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit && orca plugin validate . --json && orca plugin test . --json && orca plugin check . --json && orca plugin release-entry . --json` |

---

## 4. 状态勾选总览表

| 状态 | 任务ID | 当前状态 | 开始时间 | 完成时间 | 验证证据 |
|---|---|---|---|---|---|
| [x] | T01 | 已完成 | 11:02 | 11:08 | `orca plugin test . --json` 既有 48/48 全绿，新增 4 项 `REQ-25` 测试均按预期在业务断言处 `RED` 失败 |
| [x] | T02 | 已完成 | 11:08 | 11:16 | `src/token-diagnostics.ts` 实现 `v4` 指纹、单会话动态呼叫基线、热轮次命中率与 5m TTL 二分类、Antigravity `transcript.jsonl` 对账与 `>100KB` `gen_metadata` 快照过滤及模块 1 节点归因 |
| [x] | T03 | 已完成 | 11:16 | 11:22 | `panel/controller.mjs` 与 `panel/styles.css` 完成模块 1 按节点归因标红 + XSS 转义、模块 2 峰值节点格式与 0 呼回退、模块 3 热轮次主指标与断层二分类，52/52 单测全绿 |
| [x] | T04 | 已完成 | 11:22 | 11:27 | 升版 `orca-plugin.json` 至 `0.6.3`，同步 `README.md`/`docs/README.md`/`AGENTS.md`/`docs/harness/lessons.md`，完成 `blast-radius` 边界实证、脱敏检查与全部 5 项 Hard Gates（退出码全 0） |

---

## 5. Round 1 QA-Reject 返修子任务拆解与 TDD 追踪（B-01 + Harness 防复发 + S-01..03 / N-01）

### 5.1 返修范围
1. **`[B-01]` `diagnosePipeline` 补填 `nodeCallsBreakdown` 单会话峰值与 `tone`，面板严禁由节点累加值或全局峰值反推告警**：
   - `src/token-diagnostics.ts` 聚合同名 `nodeLabel`（如 R1+R2 返修或 `item_links` 关联子 Worker）时，跟踪该 `nodeLabel` 下各独立会话呼叫数，产出 `peakSessionCalls`、`baselineLimit`、`isExperiential`、`tone`（按 `peakSessionCalls` 与自身角色基线判定），并同步修正 `buildOptimizationPrompt` 的节点呼叫回退与明细表述。
   - `panel/controller.mjs` 直接消费生产者给出的 `peakSessionCalls` / `baselineLimit` / `isExperiential` / `tone`，严禁用 `Math.min(nc.llmCalls, b.peakNodeCalls)` 或 `nc.llmCalls` 反推单节点告警；同名多会话合并（`nc.llmCalls > nc.peakSessionCalls`）时清晰展示 `Developer (30 次 · 单会话峰值 15 次)`；极旧快照缺单会话峰值时保持中性/健康回退不误染 `tone-warning`/`tone-danger`。
   - 新增「Worker → Panel 真实 `diagnosePipeline(...)` 产物原样喂给 `createPanelController(...)`」端到端联调单测，并对齐 `src/panel.test.ts` 既有 Mock 契约。
2. **`[Harness]` 根级 `AGENTS.md` 防复发立法**：下沉 1 条早期已固化旧条目至 `docs/harness/lessons.md`（保持 `<=15 条`），新增 `B-01` 同名节点单会话峰值聚合与真实产物联调防复发护栏。
3. **`[S-01..03 & N-01]` 质量加固**：
   - `S-01`：`parseAntigravityGenMetadataBlob` Layout B 将 `isOversizedSnapshot` 下移至 `!f4 || f4.buf.byteLength > 1024` 之后，保留 `>100KB` 但携带紧凑 `field 1.4` 精确 Usage 的合法记录。
   - `S-02`：`panel/controller.mjs` 移除 `m.key === 'llmCalls'` 绕过 `escapeHtml(m.sub)` 的特判并将裸 `<=` 升级为安全字符 `≤`，确保所有 `m.sub` 100% 统一经过 `escapeHtml` 转义。
   - `S-03`：读取伴生 `transcript.jsonl` 前通过 `statSync` 校验体积上限（`<= 64MB`），超限安全跳过并回退 `.db`。
   - `N-01`：`adoptedNativeId` / 会话文件 ID 拼接本地路径前校验 `path.basename(id) === id`（拒绝 `/`、`\`、`..`）；各排序 breakdown 列表在主排序键同分时统一追加 `a.nodeLabel.localeCompare(b.nodeLabel)` 确定性次级排序。

### 5.2 TDD 子任务与状态追踪

| 状态 | 任务ID | 任务描述 | 依赖 | 写入边界 | 开始/完成 | 验证证据 |
|---|---|---|---|---|---|---|
| [x] | T05 | `RED`：在 `src/worker.test.ts` 与 `src/panel.test.ts` 编写 `B-01`（含真实 `diagnosePipeline` → `createPanelController` 联调）、`S-01`、`S-02`、`S-03`、`N-01` 失败单测并对齐 `panel.test.ts` 契约 | T04 | 修改 `src/worker.test.ts`, `src/panel.test.ts`, 本计划文档 | 11:37 / 11:39 | `orca plugin test . --json` 既有 52/52 全绿，新增 2 项 Round 1 测试按预期在 `B-01` 与 `S-01` 断言处 `RED` 失败 |
| [x] | T06 | `GREEN`：在 `src/token-diagnostics.ts` 与 `panel/controller.mjs` 实现 `B-01`、`S-01..03`、`N-01`，同步既有 `nodeCallsBreakdown` 精确断言使全量测试转绿 | T05 | 修改 `src/token-diagnostics.ts`, `panel/controller.mjs`, `src/worker.test.ts` | 11:39 / 11:43 | `orca plugin test . --json` 54/54 全绿通过，QA `B-01` 单行复现脚本断言通过 |
| [x] | T07 | `REFACTOR` & 门禁推送：更新 `AGENTS.md` 与 `docs/harness/lessons.md`，执行 `blast-radius` 代码实证、5 项 Hard Gates 与脱敏检查，推送更新 Draft PR #13 | T06 | 修改 `AGENTS.md`, `docs/harness/lessons.md`, `src/node-shims.d.ts`, 本计划文档 | 11:43 / 11:46 | `blast-radius` 四项跨跳实证通过，5 项 Hard Gates（`types+tsc` / `validate` / `test 54/54` / `check` / `release-entry`）全退出码 0，`git diff` 零敏感泄露且未暂存 `scratch/` |
