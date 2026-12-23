# Windows 环境下轮询全部失败及多 Bot 场景 20s 预算截断修复（v0.7.3）实施计划

**Plan ID：** `013-orca-needs-you-inbox-bug-30`
**Task ID：** `ORCA-NEEDS-YOU-INBOX-BUG-30`
**创建时间：** 2026-12-24
**最后更新：** 2026-12-24
**当前状态：** 已完成
**负责人：** Developer
**目标版本：** `0.7.3`
**关联规格：** `docs/specs/orca-needs-you-inbox-bug-30-spec.md`（`Refs #19`）
**目标：** 根治 Windows 11 环境下 `createNodeCliRunner` 裸调 `'orca'` 误命中 Electron 桌面主程序 `orca.exe` 且继承 `ELECTRON_RUN_AS_NODE=1` 导致轮询 100% `MODULE_NOT_FOUND` 的阻断性故障，解决 72+ Bot 规模下 `POLL_CONCURRENCY=4` 与 `20_000ms` 总预算引发的半途截断问题，并将插件补丁版本升至 `0.7.3`。

---

## 1. 需求与影响分析

### 1.1 业务目标与 In Scope
1. **Windows `orca` CLI 精准定位、防桌面主程序碰撞与子进程环境净化（`AC-01`）**：
   - 在 `src/cli.ts` 新增纯函数 `resolveOrcaCliBinary` 与 `buildCliChildEnv`：
     - 支持 `ORCA_CLI_COMMAND`、`ORCA_CLI_BIN_DIR` 优先解析；
     - 在 `win32` 平台依次探测 `process.execPath` 邻近 `resources\bin\orca.exe`、`process.cwd()` 下 `resources\bin\orca.exe`、`LOCALAPPDATA` / `PROGRAMFILES` / `PROGRAMFILES(X86)` 标准安装目录，以及按 `;` 扫描 `PATH`/`Path` 并识别跳过 Electron 桌面主程序 `orca.exe`（含 `app.asar` / `electron.asar` / 同目录含 `resources\bin\orca.exe` / `execPath` 同路径特征）；当 `execPath` 或 `cwd` 存在桌面版 `orca.exe` 而全机无 CLI 时定向返回缺失的 `resources\bin\orca.exe` 触发 `ENOENT -> unavailable`，杜绝裸 `'orca.exe'` 每拍唤醒桌面 GUI；
     - 子进程 `env` 大小写不敏感剥离 `ELECTRON_RUN_AS_NODE` 并过滤 `undefined` 值键，`execFile` 固定传入 `windowsHide: true` 与 `shell: false`；
     - macOS / Linux 保持既有解析语义零回归。
   - 在 `src/node-shims.d.ts` 补齐 `ExecFileOptions`（`windowsHide`、`env`、`cwd`）与 `node:path`（`win32`、`posix`、`delimiter`）类型声明；顺带为 `src/agents-md-rules.ts` 的 `defaultGitExec` 补齐 `windowsHide: true`。
2. **72+ 多 Bot 轮询并发度提升与总预算扩容/自适应（`AC-02`）**：
   - 在 `src/worker.ts` 将 `POLL_CONCURRENCY` 由 `4` 提升至 `10`，`POLL_TOTAL_BUDGET_MS` 由 `20_000` 提升至 `60_000`；
   - 新增 `POLL_MAX_TOTAL_BUDGET_MS = 120_000` 与 `computeAdaptivePollBudgetMs(botCount, concurrency, baseBudgetMs)`，在未显式锁死 `deps.pollTotalBudgetMs` 且 Bot 规模超大（如 `120+` Bot）时自动顺延预算截止线；
   - `WorkerDeps` 暴露可选 `pollConcurrency?: number`，确保多波次超时中止既有单测与 72+ Bot 全量并发单测均可精确注入验证。
3. **护栏沉淀、补丁版本 `0.7.3` 与硬门禁**：
   - 在保持 `AGENTS.md` `<=120` 行且 `## 4.` `<=15` 条上限的前提下（将已由单测固化的早期条目归档至 `docs/harness/lessons.md`），新增 Windows CLI 同名桌面程序规避与 `ELECTRON_RUN_AS_NODE` 剥离防复发护栏；
   - 更新 `orca-plugin.json` 至 `0.7.3`，同步 `README.md` 与 `docs/README.md`，跑通 5 项 Hard Gates。

### 1.2 Out of Scope
- 不改动面板 UI 布局或非 CLI 子进程逻辑；不新增任何宿主权限；全程 `0` 次 Notion MCP 调用；严禁回写/关闭 GitHub Issue #19（PR 描述仅用 `Refs #19`，禁写自动关单关键字）。

### 1.3 受影响模块与关键风险
- **受影响文件**：`src/node-shims.d.ts`、`src/cli.ts`、`src/worker.ts`、`src/agents-md-rules.ts`、`src/worker.test.ts`、`orca-plugin.json`、`AGENTS.md`、`README.md`、`docs/README.md`、`docs/harness/lessons.md`。
- **关键风险 1（跨平台路径分隔符差异）**：在 macOS / Linux CI 上运行 `win32` 路径解析单测时，若混用宿主 POSIX `path.dirname('C:\\...')` 会返回 `'.'`；必须在 `win32` 分支对 Windows 风格路径显式使用 `path.win32`。
- **关键风险 2（Node 24 `shell: false` 下 `.cmd` `EINVAL` 与桌面 GUI 误拉起）**：Windows 下仅解析原生 `.exe` CLI，且在 `cwd`/`execPath` 含桌面版 `orca.exe` 时绝不回退裸 `'orca.exe'`。

---

## 2. AC → 验证命令矩阵

| AC-ID | 核心验收点 | 验证文件 | 精确验证命令 |
| --- | --- | --- | --- |
| `AC-01` | `win32` 下优先解析 `ORCA_CLI_COMMAND` / `resources\bin\orca.exe`、规避 `execPath`/`cwd`/`PATH` 同名桌面 `orca.exe`、剥离 `ELECTRON_RUN_AS_NODE`、透传 `windowsHide: true`，macOS/Linux 零回归 | `src/worker.test.ts`, `src/cli.ts` | `orca plugin test . --json` |
| `AC-02` | `POLL_CONCURRENCY=10`、`POLL_TOTAL_BUDGET_MS=60_000` 及自适应预算生效；72+ Bot 轮询全量完成无截断，单 Bot 报错/超时隔离不扩散，波次总预算超限中止机制完好 | `src/worker.test.ts`, `src/worker.ts` | `orca plugin test . --json` |
| `Gates` | 静态类型、清单校验、全量测试、离线面板检查、发版条目检查 5 项硬门禁全绿，`AGENTS.md` 满足 `<=120` 行 & `<=15` 条护栏 | 全仓门禁 | `orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit && orca plugin validate . --json && orca plugin test . --json && orca plugin check . --json && orca plugin release-entry . --json` |

---

## 3. TDD 实施子任务（`T01..T05`）

| 任务ID | 任务描述 | 依赖 | 模式 | 文件边界 | 验证命令 |
| --- | --- | --- | --- | --- | --- |
| `T01` | `RED`（AC-01 失败单测）：在 `src/worker.test.ts` 新增 `resolveOrcaCliBinary`、`buildCliChildEnv` 与 `createNodeCliRunner` 跨平台测试（覆盖 `win32` `ORCA_CLI_COMMAND`、`resources\bin\orca.exe`、`LOCALAPPDATA`、`PATH` 同名桌面 `orca.exe` 规避、真实临时目录桌面 `orca.exe` 陷阱脚本防误命中、`ELECTRON_RUN_AS_NODE` 剥离、`windowsHide: true` 透传及 macOS/Linux 零回归），运行验证预期 RED | 无 | 串行 | 允许写：`src/worker.test.ts` | `orca plugin test . --json`（预期 RED） |
| `T02` | `GREEN`（AC-01 最小实现）：更新 `src/node-shims.d.ts`、`src/cli.ts`（以及 `src/agents-md-rules.ts` `windowsHide: true`），跑通 AC-01 单测 | `T01` | 串行 | 允许写：`src/node-shims.d.ts`, `src/cli.ts`, `src/agents-md-rules.ts` | `orca plugin test . --json` |
| `T03` | `RED`（AC-02 失败单测）：在 `src/worker.test.ts` 新增 72 Bot 全量轮询并发度（峰值 10 并发、模拟 320ms/CLI 耗时零截断）、72 Bot 中单 Bot 超时/报错隔离、150 Bot `computeAdaptivePollBudgetMs` 自适应扩容断言，并适配既有 3 波次预算中止单测，运行验证预期 RED | `T02` | 串行 | 允许写：`src/worker.test.ts` | `orca plugin test . --json`（预期 RED） |
| `T04` | `GREEN`（AC-02 最小实现）：更新 `src/worker.ts` 中 `POLL_CONCURRENCY = 10`、`POLL_TOTAL_BUDGET_MS = 60_000`、`computeAdaptivePollBudgetMs` 与 `WorkerDeps.pollConcurrency`，使全量测试转 GREEN | `T03` | 串行 | 允许写：`src/worker.ts` | `orca plugin test . --json`（预期全 GREEN） |
| `T05` | `REFACTOR`、Blast-Radius 实证、护栏与文档索引同步及 5 项硬门禁：核查全仓 CLI 调用链与脱敏，更新 `AGENTS.md`（15/15 条）、`docs/harness/lessons.md`、`docs/README.md`、`README.md`、`orca-plugin.json`（`0.7.3`），单条命令跑通 5 项 Hard Gates 并开具 Draft PR | `T04` | 串行 | 允许写：`AGENTS.md`, `docs/harness/lessons.md`, `docs/README.md`, `README.md`, `orca-plugin.json`, 本计划文档 | 1-Call 5 项 Hard Gates 全部 PASS |

---

## 4. 状态追踪表与执行记录

| 状态 | 任务ID | 当前状态 | 完成证据 |
| --- | --- | --- | --- |
| [x] | `T01` | 已完成 | `src/worker.test.ts` 新增 `BUG-30 AC-01` 跨平台解析、防桌面 `orca.exe` 碰撞、`ELECTRON_RUN_AS_NODE` 剥离、`windowsHide: true` 与真实子进程轮询单测，验证预期红灯（`plugin_tests_failed`） |
| [x] | `T02` | 已完成 | `src/cli.ts` 新增 `resolveOrcaCliBinary` / `buildCliChildEnv` 并启用 `windowsHide: true`，`src/node-shims.d.ts` 补齐类型声明，`src/agents-md-rules.ts` 同步 `windowsHide: true`，69/69 单测全绿 |
| [x] | `T03` | 已完成 | `src/worker.test.ts` 新增 `BUG-30 AC-02` 72 Bot 全量轮询（10 并发、32.4s 模拟耗时零截断）、单 Bot 超时/报错隔离及 150 Bot 自适应预算扩容单测，验证预期红灯（`4 !== 10`） |
| [x] | `T04` | 已完成 | `src/worker.ts` 升级 `POLL_CONCURRENCY = 10`、`POLL_TOTAL_BUDGET_MS = 60_000`、`computeAdaptivePollBudgetMs`（封顶 `120_000ms`）与 `WorkerDeps.pollConcurrency`，70/70 单测全绿 |
| [x] | `T05` | 已完成 | 完成全仓 CLI 调用入口 `blast-radius` 实证与公开仓脱敏扫描，更新 `AGENTS.md`（44/120 行，15/15 条护栏）、`docs/harness/lessons.md`、`docs/README.md`、`README.md`、`orca-plugin.json`（`0.7.3`），5 项 Hard Gates 全部 PASS |

### QA Round 1 返修记录

- **阻断缺陷根因分析**：
  - **B1（AC-01 带引号环境变量路径静默失效）**：`src/cli.ts` 读取 `ORCA_CLI_COMMAND`、`ORCA_CLI_BIN_DIR`、`LOCALAPPDATA`、`PROGRAMFILES`、`PROGRAMFILES(X86)` 时仅做了 `.trim()`，未像 `PATH` 分片一样剥离首尾双/单引号与归一化分隔符，导致 Windows「复制为路径」或 `.env` 带引号/转义路径在 `fileExists` 判定失败并静默回退。
  - **B2（AC-02 非有限数值 `NaN` 穿透与 0-Worker 空跑）**：`computeAdaptivePollBudgetMs`、`createInboxWorker`（`deps.pollConcurrency` / `deps.pollTotalBudgetMs` / `deps.pollCliTimeoutMs`）及 `mapWithConcurrency`（`limit`）缺少 `Number.isFinite` 正数守卫，遇到 `NaN` / 非正数 / `±Infinity` 时可穿透 `NaN` 或令 `Array.from({ length: NaN })` 退化为 `0` 个 Worker 空跑漏扫 Bot。
- **TDD 返修子任务追踪**：
  - [x] `R1-T01 (RED)`：实跑 QA 单行复现探针确认红灯，并在 `src/worker.test.ts` 新增 `BUG-30 QA-R1` 回归单测（覆盖带空格+双引号/单引号/空白/双反斜杠/空引号的 `ORCA_CLI_COMMAND`、`ORCA_CLI_BIN_DIR`、`LOCALAPPDATA`、`PROGRAMFILES`、`PROGRAMFILES(X86)`，`computeAdaptivePollBudgetMs` 三入参 `NaN`/`0`/负数/`±Infinity`，以及 `mapWithConcurrency` 与 Worker 轮询在异常数值下的全量扫描零漏扫），运行 `orca plugin test . --json` 验证预期红灯。
  - [x] `R1-T02 (GREEN)`：在 `src/cli.ts` 提取 `cleanEnvPath` 统一清洗首尾引号/空白与分隔符（保留显式相对 `./` 前缀）并加固 `mapWithConcurrency` `safeLimit` 守卫；在 `src/worker.ts` 为 `computeAdaptivePollBudgetMs` 及 `createInboxWorker` 并发度/预算/超时入参增加 `Number.isFinite` 正数兜底，QA 单行复现命令与全量测试全部转绿。
  - [x] `R1-T03 (REFACTOR & Gates)`：原位微调根级 `AGENTS.md` 第 42 行护栏（保持 `44/120` 行、`15/15` 条护栏上限不变），完成 `blast-radius` 实证与全套 Hard Gates 校验。
