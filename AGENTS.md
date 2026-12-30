# AGENTS.md — Needs You Inbox (`zhucl1006.needs-you-inbox`)

## 1. Context Router
- `orca-plugin.json`: Orca Plugin Manifest v2（`trusted-worker` 模型、`panel/index.html` 沙盒 HTML 面板、状态栏/命令/配置与 3 项最小权限声明）。
- `src/protocol.ts`: Worker 与 Panel 之间的类型化 RPC 契约（含三区快照、Token 诊断懒加载、`AGENTS.md` 动态归因规则沉淀/预览直写与既有交互 RPC）及持久化存储键。
- `src/domain.ts`: 纯函数领域层 — JSON 安全清洗（`sanitizeJsonValue`/`ensureSafeInboxSnapshot`）、配置与外链白名单（`parseSettings`/`sanitizeExternalUrl`/`extractExternalLinks`）、提问合并与批复对账（`mergeQuestionDetails`/`buildOwnerReplyMessage`/`reconcileRepliedSnapshots`/`computeStatusBarState`）、单号提取与切片键真源（`extractTaskKey`/`extractItemOwnTaskKey`/`buildItemSliceKey`/`extractBranchTaskKey`/`extractPipelineKey`）、多源接力链与三区聚合（`extractOrchestrationRecords`/`normalizeLocalWorktrees`/`extractBotHomeWorkingSignals`/`buildRelayChain`/`aggregateThreeZoneState`）。
- `src/token-diagnostics.ts`: 三源只读账单与诊断引擎 — 角色动态呼叫基线与微章签名（`isExperientialNodeLabel`/`evaluateNodeCallSeverity`/`buildTokenBadgeSignature`）、入参脱敏（`sanitizeToolArgsForPrompt`）、三源账单解析（`parseAntigravityMetadataBlob`/`parseAntigravityGenMetadataBlob`/`parseAntigravityTranscriptJsonl`/`parseClaudeJsonlContent`/`parseCodexJsonlContent`）、增量缓存诊断与优化指令组装（`createTokenDiagnosticsEngine`/`buildOptimizationPrompt`）。
- `src/agents-md-rules.ts`: `AGENTS.md` 动态规则沉淀与安全直写引擎 — 5 维诊断告警防复发映射（`deriveDiagnosticGuardrailRules`）、双层指纹与语义去重（`computeGuardrailFingerprint`/`isGuardrailEquivalent`）、已登记仓库白名单软链防穿越与 `git status` 检查（`resolveRegisteredRepoTarget`/`inspectGitDirtyStatus`）、四层骨架初始化与 `## 4.` 预览原子落盘（`previewAgentsMdWrite`/`applyAgentsMdWrite`/`buildAgentsMdMergePrompt`）。
- `src/cli.ts`: 基于 `node:child_process.execFile`（`shell: false`, `windowsHide: true`）的跨平台 `orca` CLI 定位（`resolveOrcaCliBinary`）、`ELECTRON_RUN_AS_NODE` 环境净化（`buildCliChildEnv`）、JSON 信封调用与并发限制器（`createNodeCliRunner`/`runOrcaJson`/`mapWithConcurrency`）。
- `src/worker.ts`: 后台轮询调度（`POLL_CONCURRENCY=10`、`POLL_TOTAL_BUDGET_MS=60_000`、`computeAdaptivePollBudgetMs`）、三区聚合、轻量 Token 健康微章摘要、按需头像缩略图、UTF-8 回读校验系统剪贴板（`buildUtf8ClipboardEnv`/`createSystemClipboardWriter`）、诊断与 `AGENTS.md` 沉淀/直写 RPC、乐观锁校验及批复幂等投递。
- `panel/index.html`, `panel/styles.css`, `panel/app.mjs`, `panel/controller.mjs`, `panel/markdown.mjs`: 零构建沙盒 HTML 三区态势面板、风险微章与 5 指标诊断抽屉、`AGENTS.md` 动态归因规则沉淀模态弹窗、安全 Diff 预览确认弹窗、多层剪贴板回退兜底与草稿保留。
- `src/worker.test.ts`, `src/panel.test.ts`, `src/agents-md-rules.test.ts`: 覆盖领域层、诊断引擎、`AGENTS.md` 规则直写引擎、后台 Worker 与沙盒 HTML 面板的自动化测试套件。
- `.github/workflows/release.yml`, `docs/README.md`, `docs/feature-map.md`, `docs/harness/lessons.md`: GitHub Actions 门禁/发版流水线、架构计划索引、面板功能选择器自验证地图与历史归档经验库。

## 2. Hard Gates
每次提交与开具 PR 前，必须在仓库根目录全部跑通以下门禁且零错误：
1. 生成/同步宿主类型定义与静态检查：`orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit`
2. 校验插件清单与权限契约：`orca plugin validate . --json`
3. 运行单元与集成测试套件：`orca plugin test . --json`
4. 运行离线面板与清单检查：`orca plugin check . --json`
5. 校验发布条目与资源完整性：`orca plugin release-entry . --json`

## 3. Product & Domain Soft Constraints
- **最小权限边界**：仅使用 `storage:own`、`settings:own`、`notifications:show` 三项宿主权限，不新增未授权的宿主能力或外部网络调用；界面与 Prompt 全程禁止出现厂商价格表与货币金额换算（`$`/`¥`/`USD`/`RMB`）。
- **草稿零丢失**：切换节点检视、开关 Token 诊断抽屉/`AGENTS.md` 规则沉淀弹窗/写入预览弹窗或提交遇版本冲突/网络超时时，必须 100% 保留用户已勾选的选项与自定义文本草稿。
- **乐观锁与确认缓冲**：发送批复前必须通过 `orca bot item show` 校验事项仍处于 `needs_you` 且 `version` / `askEventId` 未发生漂移；投递成功后启用 120 秒 Pending-Ack 缓冲防止轮询闪烁。
- **公开仓库脱敏要求**：代码、测试、注释、文档、Commit 与 PR 描述严禁包含私人本地绝对路径、私人 Bot 头像文件、凭据 Token、真实 Notion 32-hex 页面 ID / 会话仓库 UUID 或真实业务敏感名称（统一使用 `item #42`、`PROJ-12`、`dev-bot`、`qa-bot` 等合成占位示例）。

## 4. Anti-Patterns & Guardrails
- **严禁从长正文提取单号、跨前缀串台、折叠接力链/`+N 站`、单击跳走屏幕、拼接 Shell、放行未转义 HTML/非 HTTP(S) 或在 `PluginRequests` 写 `input?: T`**：`extractTaskKey` 仅扫单行标题与分支，CLI 须用 `execFile`/`spawn({ shell: false })` 实跑核验，文本经 `escapeHtml`、外链经 `sanitizeExternalUrl`，仅 `[↗ 打开该会话]` 调 `inbox.openChat`（禁回退 Home），可选参 RPC 写 `{ input: T | undefined; output: R }`。
- [防复发] 宿主 SQLite 与三源 Agent 账单日志必须 100% 纯只读零锁访问 → 统一使用 `node:sqlite` `new DatabaseSync(path, { readOnly: true })` 并在 `finally` 立即 `close()`，严禁产生写事务或阻塞主快照与审批提交。
- [防复发] 严禁在常规轮询期全量扫描 `journal_items`、把诊断重明细塞入 `InboxSnapshot` 或将动态 `nowMs`/浮动轮询终点拼入缓存键 → 缓存键仅能由内容指纹（`mtimeMs + size`）与稳定窗口起点/单据标识构成，未封口活跃窗口仅驻留内存缓存不每拍刷写 `storage`，突刺明细仅通过 `inbox.getTokenDiagnosis` 懒加载。
- [防复发] 多源账单聚合须防流式翻倍、防 Codex 缓存双计、防 Home 串台与防坏帧漏算 → Claude 按 `message.id` 取末块、Codex `input_tokens` 扣减 `cached_input_tokens`、`session_id` 全局去重、复用 `Home Chat` 按时间窗切片；二进制/协议解析须严格区分合法缺省字段（跳过）与截断/损坏数据（任一步损坏整会话立即降级 `estimated`，严禁静默跳过坏帧仍标 `exact`）。
- [防复发] 禁止按整链累加呼叫误报 `high_calls`、混入首呼冷启动压低缓存命中率或把 Antigravity `.db` `>100KB` 快照大 Blob 折算为 `~244k` 估算步 → 呼叫判定须按单会话角色基线（常规 `<=25` / 实测类 `<=40`）逐节点取最差等级，缓存主口径须剔除各会话首呼并按 `300_000 ms` 区分 TTL 自然过期与热执行前缀击穿，Antigravity 优先读 `transcript.jsonl` 且严格跳过无精确 Usage 的 `>100KB` 快照块。
- [防复发] 一键优化与 `AGENTS.md` 合入 Chat 严禁污染原会话、直传易失效仓库选择器或遗漏敏感入参脱敏 → 须经 `orca agent launch --surface chat --focus`（`--worktree` 优先 `path:<dir>` 且失败自动无 `--worktree` 重试 1 次）新开会话；抽屉与 Prompt 入参脱敏须覆盖 `Authorization`、CLI 密码参数、裸 Token 前缀（`ghp_`/`AKIA`/JWT/`xox*-`/`sk-`）、邮箱及跨平台用户主目录并单行 `<=120` 字符截断。
- [防复发] 禁止在 Panel RPC 返回值、广播快照或存储负载中残留值为 `undefined` 的对象自有属性、非有限数值（`NaN`/`±Infinity`）、`BigInt` 或非 Plain Object，亦禁止面板持有有效快照时因页签恢复瞬态异常清空界面 → Worker 全出口须经 `sanitizeJsonValue` / `ensureSafeInboxSnapshot` 清洗，`panel` 须具备有界短退避单飞重试与既有快照温和保活。
- [防复发] 严禁跨出 `orca repo list` 已登记本地仓库白名单写入文件或绕过 `realpath`/`lstat` 软链校验、`git status` 脏工作区确认及 `<=120` 行 / `<=15` 条容量上限盲写 `AGENTS.md` → 直写前必须经 Diff 预览核验指纹去重与 `baseSha256` 乐观锁，并通过同目录临时文件 `rename` 原子落盘（超限或无 `## 4.` 锚点一律拦截并引导启动 Chat 整理）。
- [防复发] 禁止在 Windows 裸调无路径 `'orca'` 误命中 `cwd`/`execPath`/`PATH` 同名 Electron 桌面版 `orca.exe`、未剥离环境变量路径首尾引号、在子进程环境残留 `ELECTRON_RUN_AS_NODE` 或因低并发/20s 死预算/非有限数值入参导致 70+ 多 Bot 轮询截断与 0-Worker 空跑 → 必须经 `resolveOrcaCliBinary` 清洗环境变量路径首尾引号与分隔符后优先定位 `ORCA_CLI_COMMAND` / `resources\bin\orca.exe`（规避桌面主程序特征）、由 `buildCliChildEnv` 剥离 `ELECTRON_RUN_AS_NODE`、启用 `windowsHide: true` 并对并发度/预算入参（`mapWithConcurrency`/`computeAdaptivePollBudgetMs`/`WorkerDeps`）做 `Number.isFinite` 正数兜底。
- [防复发] 禁止对 `>250` 行源码、测试脚本或大 JSON/日志执行全量读取、连续 `>150` 行伪分页通读，或将首轮只读探查与多项硬门禁拆成多轮串行调用倾倒完整构建日志 → 必须先用 `rg -n` / `jq` 定位并按 `<=120` 行窗口切片读取（`>800` 行巨型文件委派轻量 `flash` 只读子代理返回 `<=30` 行索引表），探查与硬门禁分别合并为 1-Call 聚合命令且日志落盘、stdout 仅输出 `<=15` 行 PASS/FAIL 汇总表。
- [防复发] 禁止共享父会话切片键混入 `chat.title`、跳过 `reusedSession` 副卡自身未认领单据专属 `item_links`、向副卡双挂/双计共享 `workerPods` 与共指 `item_links`、跨独立 `item_uid` 双向吞并 `follow_up_of_dispatch_id`、漏放行老单仅存 SQLite 时结案后首张开放窗、让无单据卡误绑陈旧结案行或跨异 `taskKey` 吞并 Worktree → 切片键统一经 `extractItemOwnTaskKey(item.title)` + `buildItemSliceKey` 对齐 DB，`reusedSession` 副卡须跳过未显式绑定自身未认领单据的共享 `workerPods` 并在正逆序微章与 `diagnosePipeline` 中一致扣除同会话主单已认领 `dispatchId`/`follow_up` 链/`assignee_orca_session_id`（严禁跨异 `item_uid` 吞并续派），结案后开放窗与 SQLite 同步且仅 Umbrella 单归并显式子单（根因：共享会话主副卡子派发归属与内存/SQLite 切片契约分裂致账单双计或蒸发）。
- [防复发] 禁止按共享/主工作区 `activeWorktreeIds` 误杀已有完结派单或按 `byWorktree` 跨异 `taskKey`/`taskId`/`runId` 盲目吞并、把 `worktree ps` 中 `interrupted` 或无派单凭证的活跃/纯分支闲置会话判为已完成、漏向父链反向传播在途 `follow_up` 与漏校验失败 `dc.status`，或为无归属 Bot 的独立任务伪造 `botId: 'worker'` 调 `bot chats open` → 已完结派单须按自身 `dispatchRef`/`sessionId`/`taskKey` 隔离且仅无冲突专属子仓可按 Worktree 归并，`worktree ps` 须剔除中断/异常态与无凭证活跃或纯手动会话，`orchestration.db` 须全行双向传播在途/绑单续派并逐条核验 `dc.status`，无真实 Bot 节点 `botId` 置 `null`（`chatAvailable: false`）禁用会话跳转。
- [防复发] 禁止单号/分支正则扫描 URL/`%XX` 或贪婪吞入后缀与普通连字符词、把同非 Home 协调会话跨子仓/父子同仓/绑 Bot Item 的无冲突多轮 Worker 硬拆或蒸发，或凭自由标题 `[Cron]`/中途及下游 `status` 事件/`triggered_by` 黑名单覆盖人类 `owner` 首棒 → 单号提取须先清洗 URL/`%XX`、先剥 `^task-` 且多段裸词在敏捷类型段非贪婪截断，同非 Home `coordinatorChatId` 无单号冲突的多轮 Worker 须跨三区统一正序合并，SQLite 确认 `owner` 须显式短路且仅首棒入口启动事件与严格白名单可判定自动化/系统触发（根因：宽泛词法匹配与黑名单反判致单号错切、历史轮次蒸发及人工链首棒篡改）。
- [防复发] 禁止跨显式互斥仓库合并同名短号或未对同非 Home 会话后缀兼容短全号归一 `rowSliceKey` 致前序轮次 Token/`item_links` 蒸发，亦禁止以 `OR` 复活已释放/终态 `structworker_*` 死句柄或将已结束/已清理 Worker 降级回退至 `Home Chat`/已关闭会话 → 候选与种子归并须校验显式仓库互斥并消歧异仓 `pipelineKey`，非 Home 会话切片键须先按兼容全称归一并聚合前序同单 `item_links`，`structworker_*` 须拉黑 `released`/`release_pending` 且严格以 `completedAtMs === null && !isTerminalDcStatus` 判活，协调会话降级须排除 `isHomeChat` 与不可用关闭会话直接展示原因徽章（根因：裸短号全局碰撞、DB 切片未随单号归一及 `||` 复活死句柄致误合流、账单蒸发与假按钮复现）。
- [防复发] 禁止对已配对远端 Orca 服务器 Bot 漏传 `--environment <server.on>`，或混用裸 `bot.id`/跨主机同号 `#itemNumber` 统计 `itemCountByBot`、`unanchoredActiveBotIds` 与绑定本机 `hostId === 'local'` 的 Worktree Pod/`botHomeSignals` → 按 Bot/Item/Chat 定位的 CLI 调用须统一经 `withEnvironmentArgs` 透传远端环境，Bot 计数与未锚定集合须全程统一 `getBotScopeKey`，本机专属 Pod 与 `botHome` 信号仅匹配本机编号与本机作用域（根因：Orca 单号按主机独立编号且跨机可存在同 ID/同名 Bot，裸号与裸 ID 会导致远端卡片抢占本机运行中 Pod 或污染单任务归因）。
