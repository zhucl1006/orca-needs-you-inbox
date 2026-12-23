# [ORCA-NEEDS-YOU-INBOX-BUG-30] Windows 环境下轮询全部失败及多 Bot 场景 20s 预算截断 Executable Spec

> **TaskID**：`ORCA-NEEDS-YOU-INBOX-BUG-30`  
> **目标仓库**：`zhucl1006/orca-needs-you-inbox`（GitHub 公开仓，严格脱敏）  
> **来源单据**：`https://github.com/zhucl1006/orca-needs-you-inbox/issues/19`（只读引用 `Refs #19`）  
> **目标版本**：`0.7.3`（Patch 修复，保持 3 项最小权限不变）

---

## 1. 背景、根因与范围护栏

### 1.1 根因定位
1. **Windows 下误命中 Electron 桌面主程序 `orca.exe` + `ELECTRON_RUN_AS_NODE` 污染（`AC-01`）**：
   - `src/cli.ts` 中 `createNodeCliRunner()` 默认传入裸命令 `'orca'`。
   - 在 Windows 平台上，插件 Worker 子进程的 `process.execPath` 所在目录与默认 `cwd` 往往指向 Orca 安装根目录（如 `C:\Users\<user>\AppData\Local\Programs\orca`），且环境继承了 `ELECTRON_RUN_AS_NODE=1`。
   - Windows `CreateProcessW` 对不含路径分隔符的命令优先搜索父进程可执行文件目录与当前工作目录（早于 `PATH`），因而直接命中 Electron 桌面主程序 `orca.exe` 而非 `resources\bin\orca.exe`；叠加 `ELECTRON_RUN_AS_NODE=1` 后，桌面主程序将首参 `bot` 当作 Node 模块脚本加载，抛出 `Error: Cannot find module '.../orca/bot'`（`action_failed`）。
2. **多 Bot 场景（72+ Bot）轮询并发过低与 20s 总预算截断（`AC-02`）**：
   - `src/worker.ts` 固定 `POLL_CONCURRENCY = 4`、`POLL_TOTAL_BUDGET_MS = 20_000`。
   - 当本机拥有 72 个 Bot（Windows 下单次 `orca bot item list --json` 约 `320ms`~`500ms`）时，`4` 并发需分 `18` 波串行推进，尚未完成全量扫描即触达 `20_000ms` 预算上限并触发 `AbortController` 截断（如 `轮询总耗时超过 20000ms 预算（已完成 35/72 个 Bot）`）。

### 1.2 In Scope
- `src/cli.ts` 与 `src/node-shims.d.ts`：跨平台 `orca` CLI 可执行文件解析（`ORCA_CLI_COMMAND`、`ORCA_CLI_BIN_DIR`、Windows `resources\bin\orca.exe` 多级目录推断、`PATH` 同名桌面程序规避）、子进程环境大小写不敏感剥离 `ELECTRON_RUN_AS_NODE`、`windowsHide: true` 透传。
- `src/worker.ts`：提升默认轮询并发度 `POLL_CONCURRENCY = 10`、基础总预算 `POLL_TOTAL_BUDGET_MS = 60_000`，并支持超大规模 Bot 列表下的自适应预算上限扩展（`computeAdaptivePollBudgetMs`，封顶 `120_000ms`）及测试依赖注入 `pollConcurrency`。
- `src/agents-md-rules.ts`：`defaultGitExec` 补齐 `windowsHide: true` 防止 Windows 控制台弹窗闪烁。
- 自动化回归单测、防复发护栏与 `0.7.3` 版本元数据更新。

### 1.3 Out of Scope
- ❌ 不改动任何面板 UI 视觉与非 CLI 启动相关业务逻辑。
- ❌ 不新增宿主权限或外部网络调用。
- ❌ 严禁评论/关闭 GitHub Issue #19，PR 描述仅使用 `Refs #19`。

---

## 2. 工程可执行契约

### 2.1 CLI 路径解析与子进程安全环境（`src/cli.ts`）
1. **`resolveOrcaCliBinary(options?)` 优先级契约**：
   - **显式注入优先**：若调用方显式传入非空 `command`（如单测 `process.execPath`），原样返回 `command.trim()`。
   - **`ORCA_CLI_COMMAND` 优先**：读取 `env.ORCA_CLI_COMMAND`；若目标文件存在，在 `win32` 下额外校验其是否为 Electron 桌面主程序（若同目录或下级存在 `resources\bin\orca.exe` 则自动重定向至 `resources\bin\orca.exe`，若命中桌面主程序特征则跳过），校验通过即返回该绝对路径。
   - **`ORCA_CLI_BIN_DIR` 次优先**：若设置 `ORCA_CLI_BIN_DIR`，检查其下 `orca.exe`（`win32`）或 `orca`（POSIX）文件存在且非桌面主程序后返回。
   - **Windows（`platform === 'win32'`）安装目录与 `PATH` 防误命中解析**：
     - 依次探测 `execPath` 关联目录（`<dirname(execPath)>\resources\bin\orca.exe`、`<dirname(execPath)>\bin\orca.exe` 及上一级父目录对应路径）、`cwd`（`<cwd>\resources\bin\orca.exe`、`<cwd>\bin\orca.exe`）、标准安装环境变量（`LOCALAPPDATA\Programs\orca`、`LOCALAPPDATA\orca`、`PROGRAMFILES\Orca`、`PROGRAMFILES(X86)\Orca` 下的 `resources\bin\orca.exe`）；
     - 若仍未命中，按 `;` 扫描 `PATH`/`Path`：若目录为桌面安装根目录且下辖 `resources\bin\orca.exe` 则优先取 `resources\bin\orca.exe`；否则检查 `<dir>\orca.exe` 并过滤掉具备 Electron 桌面主程序特征（与 `orca.exe` 形态的 `execPath` 同路径，或同级存在 `resources\app.asar` / `resources\electron.asar` / `v8_context_snapshot.bin` / `chrome_100_percent.pak`）的可执行文件；
     - 若全部未命中且 `dirname(execPath)` 或 `cwd` 下存在桌面版 `orca.exe`，返回预期的 `<desktopDir>\resources\bin\orca.exe` 路径以触发确定性 `ENOENT -> unavailable`，严禁回退裸 `'orca.exe'` 导致 `CreateProcessW` 每拍拉起桌面 GUI；否则回退 `'orca.exe'`。
   - **macOS / Linux（非 `win32`）**：未命中 `ORCA_CLI_COMMAND` / `ORCA_CLI_BIN_DIR` 时保持既有默认返回 `'orca'`，确保零回归。
2. **子进程环境与 `execFile` 参数契约**：
   - `buildCliChildEnv(baseEnv)`：浅拷贝环境变量（跳过值为 `undefined` 的键避免字符串化污染），大小写不敏感剔除 `ELECTRON_RUN_AS_NODE`。
   - `execFile` 统一携带 `shell: false`、`windowsHide: true`、`env: buildCliChildEnv(...)`。

### 2.2 多 Bot 轮询并发与时间预算契约（`src/worker.ts`）
1. **默认参数调整**：
   - `POLL_CONCURRENCY = 10`（由 `4` 提升至 `10`，72 Bot 仅需 8 波并发）。
   - `POLL_TOTAL_BUDGET_MS = 60_000`（基础单轮总预算由 `20_000ms` 提升至 `60_000ms`）。
   - `POLL_CLI_TIMEOUT_MS = 10_000`（单次 CLI 超时保持 `10s`，确保单 Bot 卡死快速隔离）。
2. **超大规模 Bot 自适应预算兜底**：
   - `POLL_MAX_TOTAL_BUDGET_MS = 120_000`；
   - `computeAdaptivePollBudgetMs(botCount, concurrency, baseBudgetMs)`：按 `Math.min(120_000, Math.max(baseBudgetMs, 15_000 + Math.ceil(botCount / concurrency) * 4_500))` 计算；当未通过 `WorkerDeps.pollTotalBudgetMs` 显式钉死固定测试预算且 `bots.length` 需要更高预算（如 `120+` Bot）时，在 Phase 1 获取 `bots` 后平滑顺延本轮 `deadline` 与 `budgetTimer`。
3. **异常隔离不变量**：
   - 单个 Bot 超时或报错仅记入 `botErrors`（形成局部降级提示并保留未同步 Bot 的既有快照事项），绝不中断其余健康 Bot 的并发扫描。

---

## 3. AC → 验收矩阵

| AC-ID | 验收标准 | 自动化验证点 |
| --- | --- | --- |
| `AC-01` | Windows 下优先解析 `ORCA_CLI_COMMAND` 或 `resources\bin\orca.exe`，规避 `cwd`/`execPath`/`PATH` 同名 Electron 桌面版 `orca.exe`，剥离 `ELECTRON_RUN_AS_NODE` 并启用 `windowsHide: true`，macOS/Linux 零回归 | `resolveOrcaCliBinary`、`buildCliChildEnv`、`createNodeCliRunner` 跨平台单测与真实子进程沙盒回归测试 |
| `AC-02` | 72+ Bot 场景下并发度与总预算充足，全量 Bot 在预算内完整轮询无截断，同时保持单 Bot 超时/失败隔离与预算硬上限中止机制 | `POLL_CONCURRENCY=10`、`POLL_TOTAL_BUDGET_MS=60_000`、72 Bot 全量轮询 + 单 Bot 故障隔离 + 150 Bot 自适应预算扩展单测 |
