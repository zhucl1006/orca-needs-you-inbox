# AGENTS.md — Needs You Inbox (`zhucl1006.needs-you-inbox`)

## 1. Context Router
- `orca-plugin.json`: Orca Plugin Manifest v2（`trusted-worker` 模型、`panel/index.html` 沙盒 HTML 面板、状态栏/命令/配置与 3 项最小权限声明）。
- `src/protocol.ts`: Worker 与 Panel 之间的类型化 RPC 契约（含 Token 诊断懒加载、剪贴板复制、独立分析 Chat 拉起与既有交互 RPC）、三区快照结构与持久化存储键。
- `src/domain.ts`: 纯函数领域层（配置解析、URL 协议清洗、结构化标题/分支单号提取、跨团队防串台、多源串行接力链归并、`botHome` 活跃会话信号、孤儿 `waiting` 归拢与状态栏映射）。
- `src/token-diagnostics.ts`: 三源（Antigravity `transcript.jsonl` 精确对账 + `.db` `>100KB` 快照过滤 / Claude Code / Codex）纯只读 Token 账单采集、单会话角色动态呼叫基线、热轮次缓存命中率与 `5m` TTL 断层二分类、按节点 `>200k` 归因、Home Chat 时间窗切片、`v4` 增量缓存及脱敏优化 Prompt 组装。
- `src/cli.ts`: 基于 `node:child_process.execFile`（`shell: false`）的本机 `orca` CLI JSON 信封调用与并发限制器。
- `src/worker.ts`: 后台轮询调度、三区聚合、轻量 Token 健康微章摘要、按需头像缩略图与诊断 RPC、乐观锁校验、批复幂等投递与不确定状态回查。
- `panel/index.html`, `panel/styles.css`, `panel/app.mjs`, `panel/controller.mjs`, `panel/markdown.mjs`: 零构建沙盒 HTML 三区态势面板、风险微章与懒加载 5 指标诊断抽屉、5 要素防裁切说明浮层、一键优化双动作、吸顶导航与调频、Node Inspector 与草稿保留。
- `src/worker.test.ts`, `src/panel.test.ts`: 覆盖领域层、采集诊断引擎、后台 Worker 与沙盒 HTML 面板的自动化测试套件。
- `.github/workflows/release.yml`: GitHub Actions 门禁校验与 `main` 分支合入幂等自动打标/发版流水线。
- `docs/README.md` & `docs/harness/lessons.md`: 仓库架构、实施计划与归档经验索引。

## 2. Hard Gates
每次提交与开具 PR 前，必须在仓库根目录全部跑通以下门禁且零错误：
1. 生成/同步宿主类型定义与静态检查：`orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit`
2. 校验插件清单与权限契约：`orca plugin validate . --json`
3. 运行单元与集成测试套件：`orca plugin test . --json`
4. 运行离线面板与清单检查：`orca plugin check . --json`
5. 校验发布条目与资源完整性：`orca plugin release-entry . --json`

## 3. Product & Domain Soft Constraints
- **最小权限边界**：仅使用 `storage:own`、`settings:own`、`notifications:show` 三项宿主权限，不新增未授权的宿主能力或外部网络调用；界面与 Prompt 全程禁止出现厂商价格表与货币金额换算（`$`/`¥`/`USD`/`RMB`）。
- **草稿零丢失**：切换节点检视、开关 Token 诊断抽屉或提交遇版本冲突/网络超时时，必须 100% 保留用户已勾选的选项与自定义文本草稿。
- **乐观锁与确认缓冲**：发送批复前必须通过 `orca bot item show` 校验事项仍处于 `needs_you` 且 `version` / `askEventId` 未发生漂移；投递成功后启用 120 秒 Pending-Ack 缓冲防止轮询闪烁。
- **公开仓库脱敏要求**：代码、测试、注释、文档、Commit 与 PR 描述严禁包含私人本地绝对路径、私人 Bot 头像文件、凭据 Token 或真实业务敏感名称（统一使用 `item #42`、`PROJ-12`、`dev-bot`、`qa-bot` 等通用示例）。

## 4. Anti-Patterns & Guardrails
- **严禁将 Base64 头像塞入轮询广播快照或本地持久化存储**：头像仅允许通过独立按需 RPC `inbox.getBotAvatars`（Worker 侧按 `mtimeMs` 内存缓存，面板侧单次拉取）传递，绝不写入 `InboxSnapshot` 或 `STORAGE_KEY_CACHED`。
- **严禁从长正文提取任务单号或跨前缀串台**：`extractTaskKey` 仅扫描单行结构化标题与分支名，严禁扫描长正文；存在会话边但上游关联异单时必须严格截断。
- **严禁折叠接力链 `+N 站`、引入横向滚动条或单击节点直接跳走屏幕**：接力链必须流式折行全量展示；仅点击 `[↗ 打开该会话]` 才调用 `inbox.openChat`（禁回退 Home）。
- **禁止拼接 Shell 命令或放行非 HTTP(S) / 未转义 HTML**：所有 CLI 调用必须使用 `execFile`/`spawn(..., { shell: false })`；面板动态文本经 `escapeHtml` 转义且外链经 `sanitizeExternalUrl` 白名单校验。
- **严禁直接信任 Mock CLI Schema 或在 `PluginRequests` 使用可选属性键 `input?: T`**：新增 CLI / SQLite 解析前须以本机实跑输出核对；声明无参/可选参 RPC 须写 `{ input: T | undefined; output: R }`。
- [防复发] 严禁把派单上下文中的真实 Notion 页面 32-hex ID、会话或仓库 UUID 复制进公开仓测试与文档 → 统一使用明显虚构的合成占位串。
- [防复发] 宿主 SQLite 与三源 Agent 账单日志必须 100% 纯只读零锁访问 → 统一使用 `node:sqlite` `new DatabaseSync(path, { readOnly: true })` 并在 `finally` 立即 `close()`，严禁产生写事务或阻塞主快照与审批提交。
- [防复发] 严禁在常规轮询期全量扫描 `journal_items`、把诊断重明细塞入 `InboxSnapshot` 或将动态 `nowMs`/浮动轮询终点拼入缓存键 → 缓存键仅能由内容指纹（`mtimeMs + size`）与稳定窗口起点/单据标识构成，未封口活跃窗口仅驻留内存缓存不每拍刷写 `storage`，突刺明细仅通过 `inbox.getTokenDiagnosis` 懒加载。
- [防复发] 多源账单聚合须防流式翻倍、防 Codex 缓存双计、防 Home 串台与防坏帧漏算 → Claude 按 `message.id` 取末块、Codex `input_tokens` 扣减 `cached_input_tokens`、`session_id` 全局去重、复用 `Home Chat` 按时间窗切片；二进制/协议解析须严格区分合法缺省字段（跳过）与截断/损坏数据（任一步损坏整会话立即降级 `estimated`，严禁静默跳过坏帧仍标 `exact`）。
- [防复发] 禁止按整链累加呼叫误报 `high_calls`、混入首呼冷启动压低缓存命中率或把 Antigravity `.db` `>100KB` 快照大 Blob 折算为 `~244k` 估算步 → 呼叫判定须按单会话角色基线（常规 `<=25` / 实测类 `<=40`）逐节点取最差等级，缓存主口径须剔除各会话首呼并按 `300_000 ms` 区分 TTL 自然过期与热执行前缀击穿，Antigravity 优先读 `transcript.jsonl` 且严格跳过无精确 Usage 的 `>100KB` 快照块。
- [防复发] 一键优化严禁污染原会话、直传易失效仓库选择器或遗漏敏感入参脱敏 → 须经 `orca agent launch --surface chat --focus`（`--worktree` 优先 `path:<dir>` 且失败自动无 `--worktree` 重试 1 次）新开会话；抽屉与 Prompt 入参脱敏须覆盖 `Authorization`（含 `Basic`/`Bearer`）、CLI 密码参数（`--password` 等）、裸 Token 前缀（`ghp_`/`AKIA`/JWT/`xox*-`/`sk-`）、邮箱及跨平台任意用户主目录（`/Users/<name>`、`/home/<name>`、`C:\Users\<name>`）并单行 `<=120` 字符截断。
- [防复发] 禁止将首轮/估算帧计入单步突刺、对单轮或零缓存估算输出 `0%` 命中率、或渲染已回收空壳会话卡片 → 突刺仅统计相邻精确步骤增量，`cacheHitRate` 在 `llmCalls < 2` 或估算零缓存时须判 `null`（JS 端显式校验有限数值防 `null < N` 隐式转换），模块 5 须跳过 `unavailable`/`<=0` 呼会话并按 `(nodeLabel, provider, model)` 聚合重算且兼容数组型 `options.model`。
- [防复发] 禁止胶囊微章与展开归因抽屉维护分裂的时间窗/目标构造、忽略 SQLite `-wal` 指纹或静态缓存详情不随胶囊签名失效 → Home Chat 时间窗须统一结合 `journal_items` 轮次起止与同会话相邻单据互斥夹逼，SQLite 账单指纹须纳入 `.db-wal`，Worker 与面板详情缓存须随 `buildTokenBadgeSignature` 变化即时失效重拉。
- [防复发] 禁止同名 nodeLabel 跨多轮返修/子 Worker 聚合 nodeCallsBreakdown 时丢失单会话峰值或由面板用全局 peakNodeCalls/节点累加值反推告警，亦禁止 panel.test.ts 手写 token-diagnostics.ts 未实际产出的可选字段 → 必须由生产者产出单会话 peakSessionCalls 与 tone 并经 Worker→Panel 真实产物联调单测校验（根因：R1+R2 各 15 呼合并为 30 呼误报单会话超限且被手写 Mock 掩盖）。
- [防复发] 禁止在 Panel RPC 返回值、广播快照或存储负载中残留值为 `undefined` 的对象自有属性、非有限数值（`NaN`/`±Infinity`）、`BigInt` 或非 Plain Object，亦禁止面板在持有有效快照时因页签恢复/刷新瞬态异常清空界面或裸露桥接英文报错 → Worker 全出口须经 `sanitizeJsonValue` / `ensureSafeInboxSnapshot` 清洗，`panel` 须具备有界短退避单飞重试与既有快照温和保活（根因：桌面宿主走 V8 Structured Clone IPC 保留 `{ recommended: undefined }` 等属性后被 `PluginPanelBridge` 的 `z.json()` 拒绝并抛出 `answered with a non-JSON value`）。
