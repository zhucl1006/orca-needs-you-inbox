# 修复规则复制失效并升级弹窗式动态归因规则生成（v0.7.1）实施计划

**Plan ID：** `011-orca-needs-you-inbox-req-28`
**Task ID：** `ORCA-NEEDS-YOU-INBOX-REQ-28`
**创建时间：** 2026-12-23
**最后更新：** 2026-12-23
**当前状态：** 已完成
**负责人：** Developer
**目标版本：** `0.7.1`
**目标：** 彻底修复 macOS 桌面端后台进程 `C` Locale 下 `pbcopy` 静默丢弃中文导致剪贴板为空的缺陷（双端剪贴板加固 + 回读校验 + 只读文本框兜底），移除顶栏挤占式内联最佳实践折叠块并统一升级为独立居中模态弹窗（Modal），将执行链内「📦 导入最佳实践」精准绑定当前 `pipelineKey` 并基于 5 维 Token 全景归因动态合成专属防复发护栏与实测证据标签（分层呈现默认勾选的本链专属规则与默认未勾选的通用基线补充，健康链展示 0 病灶提示），收敛抽屉底部重复内联表单为紧凑入口条。

---

## 1. 需求与影响分析

### 1.1 业务目标与 In Scope
1. **macOS UTF-8 剪贴板写入 + `pbpaste` 非空回读校验 + 面板多层回退兜底（`AC-01`）**：
   - **Worker 侧（`src/worker.ts`）**：提取可注入测试的 `buildUtf8ClipboardEnv` 与 `createSystemClipboardWriter`；macOS 下优先调用 `/usr/bin/pbcopy`（`ENOENT` 回退 `pbcopy`），显式注入 `LANG`（含 `UTF-8` 时保留，否则设为 `en_US.UTF-8`）与 `LC_CTYPE: 'UTF-8'`；写入退出 `0` 后调用 `/usr/bin/pbpaste`（`ENOENT` 回退 `pbpaste`，同 UTF-8 `env`）做非空回读校验，若待写文本非空而回读为空则立即抛出 `InboxRpcError('action_failed', ...)`，绝不静默假报成功（规则复制 `inbox.copyAgentsMdRules` 与优化提示词复制 `inbox.copyDiagnosticPrompt` 统一受益）；
   - **Panel 侧（`panel/controller.mjs` & `panel/app.mjs`）**：新增隐藏 `<textarea>` 选中 + `document.execCommand('copy')` 同步/回退复制兜底；当宿主 RPC 与浏览器双路剪贴板均失败时，严禁设置 `isCopied = true` 或显示“✓ 已复制”，改为展示错误提示与只读可一键全选手动复制的 `<textarea>` 文本框兜底。
2. **移除顶部挤占式折叠块，统一升级为独立居中模态弹窗 Modal（`AC-02`）**：
   - 移除 `renderHtml()` 中顶栏下方的 `isTopPanel` 内联折叠面板，避免推挤三区卡片列表；
   - 点击顶栏 `📦 导入最佳实践`、执行链 Token 诊断头部 `📦 导入最佳实践` 或诊断抽屉底部紧凑沉淀入口条时，统一弹出居中模态弹窗（Modal）；支持右上角 `✕ 关闭`、点击遮罩层空白处或按 `Esc` 键分层关闭（优先关闭二级 Diff 预览确认框，再关闭一级规则沉淀弹窗），全程 100% 保留页面滚动偏移与所有 `needs_you` 未提交草稿。
3. **执行链精准绑定 + 基于 5 维 Token 全景归因动态合成专属护栏与分层勾选（`AC-03`）**：
   - **上下文绑定**：执行链诊断区入口按钮传入当前 `pipelineKey`，弹窗自动选中推断的本地仓库并在弹窗头部展示当前执行链标识/名称与 5 维归因指标摘要胶囊；
   - **动态归因规则引擎（`src/agents-md-rules.ts` & `panel/controller.mjs`）**：
     - 缓存归因二分类：存在 `>5m` 冷却断层（`ttlCacheDropCount > 0` 或 `ttl_expired` 断点）时动态生成主会话瘦身/跨等待期拆棒防冷重放护栏并标注断层次数与冷重放量；存在热轮次命中率偏低或 `hot_prefix_break` 时动态生成锁定静态前缀/禁止中途动态切工具护栏并标注实测热命中率与击穿点；
     - 单步突刺归因（`spikes`）：点名触发突刺的具体节点名、工具与单步暴涨量级（如 `+48.0k`）及步水位，生成大文件 `rg -n` 切片 / 大 JSON `jq` 投影护栏与峰值证据标签；
     - 单会话高频呼叫归因（`nodeCallsBreakdown`）：点名超出角色基线的具体节点与呼叫对比（如 `dev-bot 38 呼 > 25 呼基线`），生成首轮只读探查与硬门禁 1-Call 聚合落盘护栏；
     - `>200k` 高水位节点归因（`nodeOver200kBreakdown` / `over200kCalls`）：点名实际越界节点峰值上下文与越界次数，生成 `25 步 / 100k` 硬水位拆棒熔断护栏；
   - **专属规则与通用基线分层**：执行链模式下，命中的动态归因规则置顶于 **「🎯 基于本链 Token 全景归因自动生成」** 分组且**默认勾选**；未在本链触发的通用最佳实践置于可展开/折叠的次级 **「📚 其他通用最佳实践补充（可选）」** 分组且**默认不勾选**；当执行链 0 告警完全健康时（`diagnosticRules.length === 0`），显著展示 **“✨ 当前执行链 Token 健康度良好，未检出异常归因病灶”**，仅提供默认未勾选的通用基线供按需选装；顶栏全局入口打开时默认展示并勾选通用最佳实践包；
   - **抽屉底部收敛**：原抽屉最底部重复的内联 `renderAgentsMdCrystallizeBoxHtml` 收敛为紧凑归因沉淀入口条，点击即打开该链专属归因弹窗。
4. **维持四层 `AGENTS.md` 规范与 4 重安全直写门禁完好（`AC-04`）**：
   - 四层结构、`<=120` 行 / `<=15` 条容量上限、超限引导启动 Chat 下沉 `docs/harness/lessons.md`、仓库白名单防软链穿越、`git status` 脏工作区确认、双层指纹语义去重、乐观锁原子落盘与 Electron Structured Clone 严格 JSON 清洗全部保持 100% 通过。
5. **文档追踪、版本递增 `0.7.1` 与 5 项硬门禁全绿（`AC-05`）**：
   - 同步更新 `orca-plugin.json`（`0.7.1`，保持 3 项既有权限不变）、`README.md`、`docs/README.md`、`AGENTS.md` 与 `docs/harness/lessons.md`。

### 1.2 Out of Scope
- 严禁修改四层 `AGENTS.md` 章节定义或自动对目标业务项目执行 `git commit` / `git push`；
- 严禁新增 `orca-plugin.json` 宿主权限（严格维持 `storage:own`、`settings:own`、`notifications:show`）；
- 严禁在公开仓代码、测试或文档中残留私人本地路径、真实 UUID/Token 或货币金额换算（`$`/`¥`/`USD`/`RMB`）；
- 严禁自行将 Draft PR 转为 Ready 或执行 Merge。

### 1.3 受影响模块与关键风险
- **受影响文件**：`src/protocol.ts`（`AgentsMdGuardrailRule` 新增可选 `evidenceTag: string | null`）、`src/agents-md-rules.ts`、`src/token-diagnostics.ts`、`src/worker.ts`、`panel/controller.mjs`、`panel/app.mjs`、`panel/styles.css`、`src/agents-md-rules.test.ts`、`src/worker.test.ts`、`src/panel.test.ts`、`orca-plugin.json`、`README.md`、`docs/README.md`、`AGENTS.md`、`docs/harness/lessons.md`。
- **风险 1（双类缓存规则语义指纹碰撞）**：同一执行链可能同时存在 `>5m` TTL 冷却断层与热轮次前缀击穿。必须在 `extractSemanticConcepts` 中将 `concept:cache_ttl_cooldown` 与 `concept:cache_hot_prefix_lock` 拆分为正交概念，既避免同批次两条缓存规则被误去重吞掉，又保证跨批次重复写入同类动态规则时（即使实测数值不同）能被双层语义指纹精准识别去重。
- **风险 2（Electron Bridge 严格 JSON 与双层 Modal 焦点/Esc 顺序）**：`evidenceTag` 缺省统一置 `null`（禁 `undefined`）；一级规则沉淀弹窗（`z-index: 85`）与二级 Diff 预览确认框（`z-index: 95`）共存时，`Esc` 键须按栈顶优先顺序逐层关闭，绝不一次性穿透或丢失草稿。

---

## 2. AC → 验证命令矩阵

| AC-ID | 核心验收点 | 验证文件 | 精确验证命令 |
|---|---|---|---|
| AC-01 | macOS `/usr/bin/pbcopy` UTF-8 `env`（`LANG` + `LC_CTYPE=UTF-8`）+ `/usr/bin/pbpaste` 非空回读校验（空回读抛错防假成功），面板 `execCommand('copy')` 回退与双端失败只读 `<textarea>` 兜底 | `src/worker.test.ts`, `src/panel.test.ts` | `orca plugin test . --json` |
| AC-02 | 移除顶栏下方 `isTopPanel` 内联折叠块，顶栏与诊断区统一弹出居中 Modal（支持右上角关闭、遮罩层点击关闭、`Esc` 键分层关闭，100% 保留滚动位置与审批草稿） | `src/panel.test.ts` | `orca plugin test . --json` |
| AC-03 | 执行链内按钮绑定 `pipelineKey` 与推断仓库，弹窗头部展示链名与归因摘要；基于缓存二分类（TTL vs 热命中率）、单步突刺、高频呼叫、`>200k` 越界节点动态合成差异化规则与 `evidenceTag`；专属规则默认勾选、通用补充折叠默认不勾选、健康链 0 告警提示、抽屉底部收敛为紧凑入口条 | `src/agents-md-rules.test.ts`, `src/worker.test.ts`, `src/panel.test.ts` | `orca plugin test . --json` |
| AC-04 | 四层 `AGENTS.md` 结构、`<=120` 行 / `<=15` 条门禁、白名单防软链穿越、脏工作区确认、双层指纹语义去重、乐观锁原子落盘与严格 JSON 清洗全部完好 | `src/agents-md-rules.test.ts`, `src/worker.test.ts`, `src/panel.test.ts` | `orca plugin test . --json` |
| AC-05 | 计划文档与索引齐全，版本号升至 `0.7.1`（3 项权限不变），`tsc` / `validate` / `test` / `check` / `release-entry` 5 项硬门禁 100% PASS | 全仓门禁 | `orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit && orca plugin validate . --json && orca plugin test . --json && orca plugin check . --json && orca plugin release-entry . --json` |

---

## 3. TDD 实施子任务（`T01..T04`）

| 任务ID | 任务描述 | 依赖 | 模式 | 文件边界 | 验证命令 |
|---|---|---|---|---|---|
| T01 | `RED -> GREEN`（动态全景归因规则引擎）：在 `src/agents-md-rules.test.ts` 先写缓存二分类（TTL 断层 vs 热命中率偏低）、突刺节点+量级、高频呼叫角色超基线、`>200k` 越界节点、0 告警健康链返回空数组及跨数值语义指纹去重失败单测；再升级 `src/protocol.ts`、`src/agents-md-rules.ts` 与 `src/token-diagnostics.ts` 跑绿 | 无 | 串行 | 允许写：`src/protocol.ts`, `src/agents-md-rules.ts`, `src/token-diagnostics.ts`, `src/agents-md-rules.test.ts` | `orca plugin test . --json` |
| T02 | `RED -> GREEN`（macOS UTF-8 剪贴板写入 + `pbpaste` 非空回读校验 & Worker 上下文归因）：在 `src/worker.test.ts` 先写 `C` Locale 注入 UTF-8 `env`、`/usr/bin/pbcopy`→`pbcopy` 回退、`pbpaste` 空回读抛错防假成功及 `getAgentsMdContext` 动态归因/健康空规则单测；再升级 `src/worker.ts` 跑绿 | T01 | 串行 | 允许写：`src/worker.ts`, `src/worker.test.ts` | `orca plugin test . --json` |
| T03 | `RED -> GREEN`（统一居中模态弹窗 Modal、执行链归因分层、紧凑抽屉入口与面板剪贴板兜底）：在 `src/panel.test.ts` 先写移除 `isTopPanel`、顶栏全局 Modal vs 执行链专属 Modal（含 `pipelineKey` 绑定、头部归因摘要、专属默认勾选 + 通用补充默认未勾选、健康链 0 病灶提示、遮罩/`Esc` 分层关闭、草稿保留）、`execCommand('copy')` 回退及双端失败只读文本框兜底测试；再升级 `panel/controller.mjs`、`panel/app.mjs`、`panel/styles.css` 跑绿 | T02 | 串行 | 允许写：`panel/controller.mjs`, `panel/app.mjs`, `panel/styles.css`, `src/panel.test.ts` | `orca plugin test . --json` |
| T04 | `REFACTOR`、版本递增 `0.7.1`、护栏沉淀、`blast-radius` 实证与 5 项硬门禁：更新 `orca-plugin.json`（`0.7.1`）、`README.md`、`docs/README.md`、`AGENTS.md` 与 `docs/harness/lessons.md`，运行 `blast-radius` 脚本实证、公开仓脱敏扫描与 1-Call 聚合 5 项硬门禁 | T03 | 串行 | 允许写：`orca-plugin.json`, `README.md`, `docs/README.md`, `AGENTS.md`, `docs/harness/lessons.md`, 本计划文档 | 1-Call 5 项 Hard Gates 全部 PASS（日志落盘 `/tmp/orca-req-28-gates.log`） |

---

## 4. 状态追踪表与执行记录

| 状态 | 任务ID | 当前状态 | 完成证据 |
|---|---|---|---|
| [x] | T01 | 已完成 | `src/agents-md-rules.ts` 实现缓存二分类（TTL vs 热命中率）、突刺节点量级、超基线呼叫、`>200k` 越界节点动态合成及健康链空数组返回，`src/agents-md-rules.test.ts` 7/7 全绿 |
| [x] | T02 | 已完成 | `src/worker.ts` 实现 `buildUtf8ClipboardEnv` + `createSystemClipboardWriter`（`/usr/bin/pbcopy` UTF-8 + `/usr/bin/pbpaste` 非空回读防假成功），`src/worker.test.ts` 66/66 全绿 |
| [x] | T03 | 已完成 | `panel/controller.mjs` + `panel/app.mjs` + `panel/styles.css` 移除顶部 `isTopPanel`，升级统一居中 Modal（绑定 `pipelineKey`、分层勾选、健康链 0 病灶提示、紧凑抽屉入口条、`execCommand('copy')` 与只读文本框兜底），67/67 全绿 |
| [x] | T04 | 已完成 | 递增 `orca-plugin.json` 至 `0.7.1`、更新 `AGENTS.md`（44 行 / 15 条护栏）与 `docs/harness/lessons.md`，实跑 `blast-radius` 代码实证（本机 `LANG=C` `pbcopy`/`pbpaste` 中文往返 + 5/5 跨数值动态规则指纹去重）并通过全部 5 项 Hard Gates |

### QA Round 1 返修记录

1. **Defect 1（`AC-01` P0 阻断：`LC_ALL=C` 压制 `LANG`/`LC_CTYPE` 导致 macOS `/usr/bin/pbcopy` 丢弃中文）**：
   - **根因**：`src/worker.ts` 中 `buildUtf8ClipboardEnv` 展开 `...baseEnv` 时未清除非 UTF-8 的 `LC_ALL`（且 `LANG` 判断仅匹配大写 `'UTF-8'`）。按 POSIX `setlocale(3)` 优先级 `LC_ALL > LC_CTYPE > LANG`，当宿主环境携带 `LC_ALL=C` 或 `LC_ALL=POSIX` 时，`/usr/bin/pbcopy` 仍退化为 `C` locale 丢弃全部非 ASCII 中文并触发 `pbpaste` 空回读报错；首轮单测 `fakeSpawn` 未模拟 `LC_ALL` 最高优先级导致漏检。
   - **修复方案**：在 `buildUtf8ClipboardEnv` 中对非 `/utf-?8/i`（或 `undefined`）的 `LC_ALL` 执行 `delete next.LC_ALL`（保留合法 UTF-8 `LC_ALL`），并将 `LANG` 检测升级为大小写与连字符兼容的 `/utf-?8/i`（不匹配时回退 `'en_US.UTF-8'`，固定 `LC_CTYPE: 'UTF-8'`），且全程浅拷贝不污染 `process.env`。
   - **新增单测与实证**：在 `src/worker.test.ts` 补齐 `{ LANG: 'C', LC_ALL: 'C' }`、`{ LANG: 'en_US.utf8', LC_ALL: 'POSIX' }`、`{ LC_ALL: 'zh_CN.UTF-8' }` 断言，升级 `fakeSpawn` 还原 POSIX `LC_ALL > LC_CTYPE > LANG` 优先级，并在 macOS 实机验证 `LC_ALL=C` 环境下 `/usr/bin/pbcopy` + `/usr/bin/pbpaste` 中文规则完整往返 0 丢失。
2. **Defect 2（`AC-02` / `AC-03` / `AC-04` P1 阻断：Modal 透明背景透字、`.agents-rule-list[hidden]` 折叠失效、5 处 `--ny-*` 变量未定义丢色）**：
   - **根因**：① `.agents-modal-dialog` 与 `.agents-repo-select` 误用极低不透明度卡片底色 `var(--ny-card-bg)`，导致一级沉淀弹窗与二级 Diff 预览弹窗底层文字严重穿透重叠；② `.agents-rule-list { display: flex; }` 覆盖了浏览器 UA `[hidden]` 默认样式，使次级通用补充规则列表默认无法收起；③ 5 处手写变量名（`--ny-amber-fg`、`--ny-green-fg`、`--ny-red-bg`、`--ny-red-border`、`--ny-red`）与 `:root` 主题定义不一致导致证据标签、健康横幅与高危徽标静默丢色。
   - **修复方案**：在 `panel/styles.css` 将 `.agents-modal-dialog` 背景改为不透明 `var(--ny-popover-bg)`、`.agents-repo-select` 背景改为 `var(--ny-input-bg)`（并显式声明 `.agents-repo-select option` 底色与前景色防跨平台下拉菜单反色），补齐 `.agents-rule-list[hidden] { display: none; }`，并将 5 处未定义变量统一修正为 `:root` 已定义的 `--ny-amber`、`--ny-green`、`--ny-danger-bg`、`--ny-danger-border`、`--ny-danger`。
   - **新增单测与防复发立法**：在 `src/panel.test.ts` 新增样式表静态门禁单测（扫描全表 `var(--ny-*)` 零未定义引用、断言 `.agents-rule-list[hidden]` 声明 `display: none`、断言 `.agents-modal-dialog` 与 `.agents-repo-select` 禁用 `--ny-card-bg`）；原位浓缩增补 `AGENTS.md` 第 4 节第 13 条（保持总长 `44 <= 120` 行、护栏 `15/15` 条不越界），并将完整根因归档至 `docs/harness/lessons.md`。
