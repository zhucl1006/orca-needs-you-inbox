# 任务链 Token 诊断与一键优化（v0.6.0）实施计划

**Plan ID：** `005-token-diagnostics-v0-6-0`
**创建时间：** 2026-12-22
**最后更新：** 2026-12-23
**当前状态：** 已完成
**负责人：** Developer
**目标：** 在不引入厂商价格表与货币换算、不新增任何宿主权限（维持 `storage:own`、`settings:own`、`notifications:show` 3 项最小权限）、不拖慢最快 `5s` 常规轮询的前提下，为 `Needs You Inbox` 升级至 `v0.6.0`，落地跨 **Antigravity / Claude Code / Codex** 三源只读 Token 健康度采集引擎、增量指纹缓存、三区卡片风险微章、适配 `360px~450px` 窄边栏的懒加载诊断抽屉与 5 要素通俗说明浮层，以及「复制优化 Prompt + 启动独立分析 Chat」一键闭环。
**架构摘要：** 采用两层读写分离架构（Shape B）：在 `src/token-diagnostics.ts` 通过 Node 内置 `node:sqlite`（`readOnly: true` 随查随关）与流式 JSONL 读取器采集三源账单、执行 `session_id` 去重与复用 `Home Chat` 时间窗切片，按 `"${billFilePath}|${mtimeMs}|${size}"` 指纹缓存摘要至 `STORAGE_KEY_TOKEN_CACHE`（`inbox.tokenSummaryCache.v1`，LRU 300 条），仅将轻量 `PipelineTokenBadgeSummary` 挂载于三区卡片；点击微章展开抽屉时，通过 `inbox.getTokenDiagnosis` 按需懒加载 `journal_items` 突刺工具归因与缓存断层，并通过 `inbox.copyDiagnosticPrompt` 与 `inbox.launchOptimizationChat` 完成零原会话污染的一键优化闭环。
**技术栈：** TypeScript、Node.js（`node:sqlite`）、Orca Sandboxed HTML Frame API（`window.orca`）、`orca/testing`。

---

## 1. 背景与范围护栏

### 1.1 In Scope
- **Phase 1（M1 — 采集、去重切片与增量缓存引擎）**：
  - `src/node-shims.d.ts` 补齐 `node:sqlite` 与 `node:child_process.spawn` 类型声明；
  - `src/protocol.ts` 定义 `STORAGE_KEY_TOKEN_CACHE`、`MAX_TOKEN_CACHE_SESSIONS`、`PipelineTokenBadgeSummary`、`PipelineTokenDiagnosisDetail` 及 3 个按需 RPC（`inbox.getTokenDiagnosis`、`inbox.copyDiagnosticPrompt`、`inbox.launchOptimizationChat`），在三区快照项挂载可选 `tokenBadge`；
  - `src/token-diagnostics.ts` 实现只读关联链路（`bot-items.sqlite` → `orchestration.db` → `agent-session-domain.db`）、Antigravity Protobuf `steps.metadata` 自校验（`thinking + visible === totalOutput`）与 `journal_items` `contextUsage` 估算降级、Claude Code 同 `message.id` 最后块去重、Codex 单调递增去重与含缓存输入折算、`session_id` 全局去重、复用 `Home Chat` 时间窗切片、模型三级回退与 `classifyModelTier`、`mtimeMs + size` 持久化与内存增量缓存（`1500ms` 轮询软预算）、懒加载突刺与断层归因、`sanitizeToolArgsForPrompt` 脱敏截断与 `<=6000` 字符优化 Prompt 组装；
  - `src/worker.ts` 集成两阶段摘要计算、缓存持久化、3 个 RPC 处理（含 `pbcopy`/`clip`/`wl-copy` 系统剪贴板兜底与 `orca agent installed --json` + `orca agent launch --surface chat --focus`）。
- **Phase 2（M2 — 窄边栏风险微章、诊断抽屉、5 要素说明浮层与一键优化）**：
  - `panel/controller.mjs`、`panel/app.mjs`、`panel/styles.css` 实现三区卡片紧凑风险微章、点击展开/收起懒加载诊断抽屉（覆盖 Loading / Healthy / Warning&Danger / Estimated&Unavailable / Action Fallback 五态）、5 项指标及断层/突刺/分节点模型展示、`? 说明` 手风琴式 5 要素通俗中文浮层（零横向溢出）、底部「复制优化 Prompt」与「启动独立分析 Chat」双动作与异常兜底引导；
  - 维持 `html, body { overflow-x: clip }` 吸顶护栏及与 `.relay-chain` / `.node-inspector` / 待拍板草稿 100% 共存；
  - 升版 `orca-plugin.json` 至 `"0.6.0"`，更新 `README.md`、`docs/README.md` 与 `AGENTS.md`（同步 4 条 `[防复发]` 护栏，保持 `AGENTS.md` ≤ 120 行）。

### 1.2 Out of Scope
- ❌ 不维护任何模型 Token 单价表，界面与 Prompt 全程严禁出现 `$` / `¥` / `USD` / `RMB` 或货币金额换算；
- ❌ 严禁通过 `orca agent send` 或 `orca orchestration send` 复用或污染原任务会话；
- ❌ 不硬编码绑定固定分析 Bot；
- ❌ 不自动改写外部配置（`SOUL.md`、`SKILL.md`、`AGENTS.md`）或业务源码；
- ❌ 不向宿主 SQLite 写入，不做跨周期全局趋势 BI 大盘，不新增宿主权限。

### 1.3 关键风险与影响模块
- **真实 SQLite Schema 实证校验结果**：本机实测 `agent_session_records` 仅含 `(session_id, record_json)`（原生 ID 位于 `record_json.providerHandleChain[].handle.{nativeId,sessionId,threadId}`，工作区路径位于 `record_json.location.workspaceId`），`journal_items` 正文列为 `payload_json`（而非 `body_json`）且大输出另存 `output_blob`。因此采集层通过 `PRAGMA table_info` 兼容真实库与测试夹具，避免字段名硬编码失配。
- **公开仓脱敏约束**：所有源码、测试夹具、文档与 Commit 均严禁包含真实 Notion 页面 32-hex ID、真实会话/仓库 UUID、本机用户名绝对路径及私有业务代号。

---

## 2. TDD 子任务拆解

| 任务ID | 任务描述 | 依赖 | 执行模式 | 写入边界 | 验证命令与预期输出 |
|---|---|---|---|---|---|
| T01 | 补齐 `node:sqlite` / `spawn` 类型声明与 `src/protocol.ts` v0.6.0 契约；编写三源只读采集与自校验降级测试（`AC-01`） | 无 | 串行 | 修改 `src/node-shims.d.ts`, `src/protocol.ts`；新增 `src/token-diagnostics.ts`；测试 `src/worker.test.ts` | `orca plugin test . --json` 通过 `AC-01` 单测 |
| T02 | 实现 `session_id` 全局去重、复用 `Home Chat` 时间窗切片、模型三级回退与档位分类（`AC-02`） | T01 | 串行 | 修改 `src/token-diagnostics.ts`；测试 `src/worker.test.ts` | `orca plugin test . --json` 通过 `AC-02` 单测 |
| T03 | 实现 `mtimeMs + size` 持久化/内存缓存、`1500ms` 轮询软预算、懒加载 `journal_items` 突刺与断层归因、`sanitizeToolArgsForPrompt` 与结构化 Prompt 组装（`AC-03`） | T02 | 串行 | 修改 `src/token-diagnostics.ts`, `src/worker.ts`, `src/domain.ts`；测试 `src/worker.test.ts` | `orca plugin test . --json` 通过 `AC-03` 单测（含零重复 I/O 与缓存保留） |
| T04 | 实现 `inbox.getTokenDiagnosis`、`inbox.copyDiagnosticPrompt`、`inbox.launchOptimizationChat` Worker RPC 与双端同步校验（`AC-07` 后端） | T03 | 串行 | 修改 `src/worker.ts`, `src/token-diagnostics.ts`；测试 `src/worker.test.ts` | `orca plugin test . --json` 通过 `AC-07` Worker 测试 |
| T05 | 实现三区卡片风险微章、懒加载诊断抽屉五态矩阵、5 项指标归因及防裁切 5 要素通俗说明浮层与双动作 UI（`AC-04`, `AC-05`, `AC-06`, `AC-07` 前端） | T04 | 串行 | 修改 `panel/controller.mjs`, `panel/app.mjs`, `panel/styles.css`；测试 `src/panel.test.ts` | `orca plugin test . --json` 通过 `AC-04..AC-07` DOM/E2E 测试 |
| T06 | 升版 `v0.6.0`、同步 `README.md` / `docs/README.md` / `AGENTS.md` 4 条防复发护栏、执行 `blast-radius` 核查与全量硬门禁验证并开具 Draft PR | T05 | 串行 | 修改 `orca-plugin.json`, `README.md`, `docs/README.md`, `AGENTS.md`, `docs/harness/lessons.md`, 本计划文档 | `tsc` / `validate` / `test` / `check` / `release-entry` 全退出码 0，Draft PR CI 全绿 |

---

## 3. AC → 验证命令矩阵

| AC-ID | 核心验收点 | 验证层级与定位 | 精确验证命令 |
|---|---|---|---|
| AC-01 | Antigravity Protobuf 解析与 `f9+f10===f3` 自校验降级 `contextUsage`；Claude `message.id` 去重；Codex 含缓存扣减；`readOnly: true` 零写锁与文件缺失零阻塞 | Unit + Integration (`src/worker.test.ts`) | `orca plugin test . --json` |
| AC-02 | `session_id` 全局去重；复用 `Home Chat` 严格时间窗切片与缺时间戳防串台降级；模型三级回退与档位分类 | Unit (`src/worker.test.ts`) | `orca plugin test . --json` |
| AC-03 | 已完结会话 `mtimeMs + size` 持久化缓存零重复 I/O；常规轮询不扫描 `journal_items` `tool-call`；`inbox.getTokenDiagnosis` 懒加载 | Unit + Integration (`src/worker.test.ts`) | `orca plugin test . --json` |
| AC-04 | 三区卡片风险微章（健康/告警/估算/暂无账单）与 `v0.5.0` 接力链/检视器/草稿独立共存 | DOM Integration (`src/panel.test.ts`) | `orca plugin test . --json` |
| AC-05 | 窄边栏诊断抽屉完整呈现 5 项指标、缓存断层、脱敏截断 Top 突刺与分节点模型；零货币符号且保留 `overflow-x: clip` | DOM Integration (`src/panel.test.ts`) | `orca plugin test . --json` |
| AC-06 | 5 项指标 `? 说明` 流式 100% 宽度展开防裁切 5 要素通俗中文说明（手风琴互斥） | DOM Integration (`src/panel.test.ts`) | `orca plugin test . --json` |
| AC-07 | 「复制优化 Prompt」脱敏截断与反馈；「启动独立分析 Chat」调 `orca agent launch --surface chat --focus`（零原会话注入、零固定 Bot）及失败兜底 | Integration (`src/worker.test.ts` + `src/panel.test.ts`) | `orca plugin test . --json` |

---

## 4. 状态勾选总览表

| 状态 | 任务ID | 当前状态 | 开始时间 | 完成时间 | 验证证据 |
|---|---|---|---|---|---|
| [x] | T01 | 已完成 | 23:44 | 23:52 | `src/worker.test.ts` `AC-01` Antigravity Protobuf 自校验降级、Claude `message.id` 去重、Codex 缓存扣减与 `readOnly: true` 零写锁全绿 |
| [x] | T02 | 已完成 | 23:52 | 23:54 | `src/worker.test.ts` `AC-02` `session_id` 去重、Home Chat 时间窗切片、缺时间戳降级与三级模型回退全绿 |
| [x] | T03 | 已完成 | 23:54 | 23:56 | `src/worker.test.ts` `AC-03` `mtimeMs+size` 缓存命中、`journalToolCallQueries === 0` 与 `inbox.getTokenDiagnosis` 懒加载全绿 |
| [x] | T04 | 已完成 | 23:56 | 23:58 | `src/worker.test.ts` `AC-07` 脱敏截断、剪贴板 RPC、`orca agent launch --surface chat --focus` 与已清理工作区省略 `--worktree` 全绿 |
| [x] | T05 | 已完成 | 23:58 | 00:02 | `src/panel.test.ts` `REQ-22 AC-04..AC-07` 三区微章、抽屉五态、5 要素说明、双动作闭环、草稿保留与 `overflow-x: clip` 全绿（38/38） |
| [x] | T06 | 已完成 | 00:02 | 00:05 | `orca-plugin.json` 升至 `0.6.0`，`AGENTS.md` 同步 4 条护栏（43 行），`tsc`/`validate`/`test`/`check`/`release-entry` 全退出码 0 |
| [x] | T07 | 已完成 | 00:19 | 00:30 | QA-Reject Round 1 返修闭环：修复活跃 Home 稳定缓存键零重复 I/O（P1-1）、Antigravity 损坏 Protobuf 整会话降级 `estimated`（P1-2）、`classifyModelTier` 词边界分词（P2-1）、全量凭据/邮箱/跨用户主目录脱敏（P2-2）、`--worktree path:<dir>` 与失败无 `--worktree` 重试兜底（P2-3），补齐回归单测并更新 `AGENTS.md` 护栏 |
