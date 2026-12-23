# Home Chat Token 胶囊微章与全景归因抽屉口径统一修复（v0.6.2）实施计划

**Plan ID：** `007-orca-needs-you-inbox-bug-24`
**创建时间：** 2026-12-23
**最后更新：** 2026-12-23
**当前状态：** 已完成
**负责人：** Developer
**目标：** 彻底消除同一任务卡片右上角 Token 胶囊微章与展开「Token 健康度全景归因」抽屉面板之间的统计口径分裂（如胶囊显示 `4 呼 · 87% 缓存 ▲` 而详情显示 `0 次 · 该 Home 时间窗内无匹配的模型调用步骤`，或 SQLite WAL 未 checkpoint 导致的反向冻结），覆盖 Home Chat 全生命周期（建单前同轮推理、`In progress` 持续执行、关单同轮收尾与同会话跨任务严格互斥隔离）及独立支线会话，并递增补丁版本至 `v0.6.2`。

---

## 1. 背景与范围护栏

### 1.1 实证根因与 In Scope
经源码逐链路核查与本机 SQLite 只读 Schema 实证，定位到导致口径不一致的 4 项耦合根因并全部纳入本次修复范围：
1. **Home Chat 时间窗切片与真实执行生命周期错位（`AC-01`, `AC-02`）**：
   - `src/token-diagnostics.ts` 原 `HOME_WINDOW_PRE_PAD_MS = 2000` 仅向前预留 2 秒，而 Bot 在 Home Chat 收到用户指令后往往先经历 1~N 轮推理/工具调用（耗时数十秒）才执行 `orca bot item add` 写入 `items.created_at`，导致建单前同轮步骤被切丢（甚至在 `botHome` 活跃态跃迁至 `#itemId` 时从 `N 呼` 断崖跌至 `0 次`）；
   - 节点活跃态判定仅看 `node.visualState` 而未结合数据库 `items.status` / `closed_at` 与 `node.itemStatus`，且已关单单据右界死卡 `closed_at`，切丢了 `orca bot item close` 工具返回后的同轮收尾回复步骤；
   - **修复**：在 `resolveSessionsForTarget()` 中建立单一权威的 Home Chat 时间窗计算器——结合 `agent-session-domain.db` `journal_items`（`kind = 'turn'`）同轮起止时间轴、上游 `handedOffAt` 与 `bot-items.sqlite` 同 `chat_id` 相邻兄弟单据的排序互斥夹逼（`prevEndMs < currStartMs`），完整覆盖建单前同轮推理、`In progress` 开放窗口（不锁死静止 `updatedAt`）与已完成单据同轮收尾，同时对同 Home Chat 内相邻任务与无关闲聊 Turn 保持 100% 零重叠隔离。
2. **Worker 侧胶囊与详情 `TokenPipelineTarget` 构造分裂及 SQLite WAL 指纹冻结（`AC-01`）**：
   - `src/worker.ts` 中 `findTargetByPipelineKey()` 回退分支漏传 `homeChatIds` 与 `worktreeSelectors`，且 `RelayNode` 未携带 `isHomeChat` 标记，冷启动或预算回退时胶囊与详情可能走入不同 `isHomeChat` 判定；`diagnosedDetailByKey` 亦未随轮询胶囊刷新而失效；
   - `src/token-diagnostics.ts` 中 `buildBillFingerprint()` 仅统计 SQLite `.db` 主文件 `mtimeMs + size`，忽略了 Antigravity 活跃会话写入的 `.db-wal` 侧车文件，导致 checkpoint 前胶囊命中静止旧指纹缓存而详情直读最新 WAL 产生分裂；
   - **修复**：为 `RelayNode` 补齐可选 `isHomeChat` 字段，收敛 Worker 侧单一 `buildPipelineTarget()` 构造入口，升级账单指纹至 `v3|` 并合并 `.db-wal` 的 `mtimeMs + size`，且在 `getTokenDiagnosis()` 与轮询刷新间双向同步 `tokenBadge` 与 `diagnosedDetailByKey` 失效。
3. **前端抽屉详情缓存未随胶囊指纹变化失效重拉（`AC-01`）**：
   - `panel/controller.mjs` 中 `tokenDetailByPipelineKey[pipelineKey]` 一旦缓存首次展开结果（如刚建单时的 `0 次`），后续轮询 `applySnapshot(next)` 更新右上角胶囊为 `4 呼 · 87% 缓存 ▲` 时既未淘汰过期详情缓存，也未对已展开抽屉触发重拉；
   - **修复**：引入 `buildTokenBadgeSignature()`，在 `applySnapshot(next)` 时对比新旧胶囊签名——签名变化立即淘汰旧 `tokenDetailByPipelineKey[pKey]`，若抽屉正处于打开状态则静默重拉最新 `inbox.getTokenDiagnosis`（全程 100% 保留审批勾选与输入草稿），并在详情返回时同步对齐当前卡片微章。
4. **补丁版本发版准备与 Harness 护栏固化（`AC-03`）**：
   - 递增 `orca-plugin.json` 版本至 `0.6.2`，同步更新 `docs/README.md`；
   - 向 `AGENTS.md` `## 4. Anti-Patterns & Guardrails` 编译新增防复发护栏（并将 1 条已由单测固化的旧护栏下沉 `docs/harness/lessons.md`，保持 `AGENTS.md` `<=15` 条精简预算）。

### 1.2 Out of Scope
- ❌ 不修改 Orca 核心底座的会话日志存储格式或 SQLite 表结构；
- ❌ 不改变 `v0.6.0` / `v0.6.1` 已确定的 5 项健康度诊断阈值、货币禁令或 UI 视觉布局；
- ❌ 严禁在本机正式插件目录手工覆盖未合并代码，严禁将 Draft PR 转为 Ready 或自行 Merge。

### 1.3 关键风险与影响模块
- **影响模块**：`src/protocol.ts`、`src/domain.ts`、`src/token-diagnostics.ts`、`src/worker.ts`、`panel/controller.mjs`、`src/worker.test.ts`、`src/panel.test.ts`、`orca-plugin.json`、`docs/README.md`、`docs/harness/lessons.md`、`AGENTS.md`。
- **防串味与缓存键稳定性风险**：活跃开放窗口的 `stableKey` 仅由恒定起点 `windowStartMs` 与单据锚点构成，严禁拼入动态 `nowMs`；无 `journal_items` Turn 证据时不盲目放大固定前垫，确保既有旧闲聊防串台单测与跨单互斥同时成立。
- **前端重拉防环路风险**：仅当快照胶囊签名与已缓存 `detail.badge` 签名不一致且不在 `tokenLoadingByPipelineKey` 加载中时才触发单次重拉，详情返回仅更新本地状态并渲染 DOM，绝不形成请求环路。

---

## 2. TDD 子任务拆解

| 任务ID | 任务描述 | 依赖 | 执行模式 | 写入边界 | 验证命令与预期输出 |
|---|---|---|---|---|---|
| T01 | `RED`：在 `src/worker.test.ts` 与 `src/panel.test.ts` 编写复现测试（Home Chat `In progress` 建单前 4 呼归属与 `updatedAt` 静止持续执行、已完成态关单收尾归属与同 Home Chat 相邻跨任务隔离、独立支线 Chat、SQLite `.db-wal` 增量指纹、Worker 冷启动 `findTargetByPipelineKey` 口径一致、以及前端 `applySnapshot` 胶囊刷新自动淘汰/重拉抽屉缓存且不丢草稿） | 无 | 串行 | 修改 `src/worker.test.ts`, `src/panel.test.ts`；只读生产代码 | `orca plugin test . --json` 新增 `BUG-24` 测试按预期 `RED` 失败 |
| T02 | `GREEN`（领域与后端引擎/Worker）：在 `src/protocol.ts` / `src/domain.ts` 透传 `RelayNode.isHomeChat`；在 `src/token-diagnostics.ts` 实现 Turn 感知 + 兄弟单据互斥的权威 Home 时间窗与 `.db-wal` `v3|` 指纹；在 `src/worker.ts` 收敛 `TokenPipelineTarget` 构造与 `diagnosedDetailByKey` 同步失效 | T01 | 串行 | 修改 `src/protocol.ts`, `src/domain.ts`, `src/token-diagnostics.ts`, `src/worker.ts` | `orca plugin test . --json` 中 `src/worker.test.ts` 全量通过 |
| T03 | `GREEN`（前端面板缓存同步）：在 `panel/controller.mjs` 实现基于 `buildTokenBadgeSignature` 的详情缓存自动失效、已打开抽屉静默热刷新与胶囊同步对齐 | T02 | 串行 | 修改 `panel/controller.mjs` | `orca plugin test . --json` 全量测试 `GREEN` 100% 通过 |
| T04 | `REFACTOR` & 发版门禁闭环：升版 `orca-plugin.json` 至 `0.6.2`，同步 `docs/README.md`、`docs/harness/lessons.md` 与 `AGENTS.md` 护栏，完成 `blast-radius` 实证核查、公开仓脱敏扫描及 5 项 Hard Gates | T03 | 串行 | 修改 `orca-plugin.json`, `docs/README.md`, `docs/harness/lessons.md`, `AGENTS.md`, 本计划文档 | 5 项 Hard Gates 全退出码 0，`git diff origin/main` 零敏感词 |

---

## 3. AC → 验证命令矩阵

| AC-ID | 核心验收点 | 验证层级与定位 | 精确验证命令 |
|---|---|---|---|
| AC-01 | 同一卡片右上角胶囊（呼叫次数、缓存命中率、告警等级）与展开「Token 健康度全景归因」抽屉（总输入/输出、5 项指标、节点分布与 Prompt）口径与数值严格一致；SQLite `.db-wal` 增长与前端轮询胶囊变化后缓存同步失效重拉且保留审批草稿 | Unit + Worker RPC + Panel DOM (`src/worker.test.ts` + `src/panel.test.ts`) | `orca plugin test . --json` |
| AC-02 | Home Chat 全生命周期覆盖：`In progress`（含建单前同轮推理归属与 `updatedAt` 不推进时持续新增步骤）、已完成态（含关单工具返回后同轮收尾步骤）、同 Home Chat 相邻多任务与旧闲聊严格隔离、以及独立支线 Chat 全量统计 | Unit + Integration (`src/worker.test.ts`) | `orca plugin test . --json` |
| AC-03 | `orca-plugin.json` 补丁版本递增至 `0.6.2` 并同步文档与 `AGENTS.md` 护栏，5 项 Hard Gates 全部零错误通过，满足 GitHub Actions `Verify and Release` 自动发版门禁 | Manifest + Static Types + Check + Release Entry | `orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit && orca plugin validate . --json && orca plugin test . --json && orca plugin check . --json && orca plugin release-entry . --json` |

---

## 4. 状态勾选总览表

| 状态 | 任务ID | 当前状态 | 开始时间 | 完成时间 | 验证证据 |
|---|---|---|---|---|---|
| [x] | T01 | 已完成 | 10:05 | 10:12 | `orca plugin test . --json` 3 项新增 `BUG-24` 测试均按预期在业务断言处 `RED` 失败（既有 45 项全绿） |
| [x] | T02 | 已完成 | 10:12 | 10:18 | `RelayNode.isHomeChat` 透传、Turn 感知 + 兄弟单据互斥 Home 时间窗、SQLite `.db-wal` `v3|` 指纹与 Worker 统一 `buildPipelineTarget` + `diagnosedDetailByKey` 失效全部打通 |
| [x] | T03 | 已完成 | 10:18 | 10:21 | `panel/controller.mjs` 基于 `buildTokenBadgeSignature` 实现详情缓存自动淘汰、已打开抽屉静默重拉与草稿 100% 保留，`orca plugin test . --json` 48/48 全绿 |
| [x] | T04 | 已完成 | 10:21 | 10:25 | 升版 `orca-plugin.json` 至 `0.6.2`，同步 `docs/README.md`、`docs/harness/lessons.md` 与 `AGENTS.md`（44 行 / 15 条护栏），完成 `blast-radius` 实证与 5 项 Hard Gates |
