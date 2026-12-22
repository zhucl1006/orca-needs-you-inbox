# AGENTS.md — Needs You Inbox (`zhucl1006.needs-you-inbox`)

## 1. Context Router
- `orca-plugin.json`: Orca Plugin Manifest v2（`trusted-worker` 模型、`panel/index.html` 沙盒 HTML 面板、状态栏/命令/配置与 3 项最小权限声明）。
- `src/protocol.ts`: Worker 与 Panel 之间的类型化 RPC 契约（含 Token 诊断懒加载、剪贴板复制、独立分析 Chat 拉起与既有交互 RPC）、三区快照结构与持久化存储键。
- `src/domain.ts`: 纯函数领域层（配置解析、URL 协议清洗、结构化标题/分支单号提取、跨团队防串台、多源串行接力链归并、`botHome` 活跃会话信号、孤儿 `waiting` 归拢与状态栏映射）。
- `src/token-diagnostics.ts`: 三源（Antigravity / Claude Code / Codex）纯只读 Token 账单采集、自校验降级、`session_id` 去重与 Home Chat 时间窗切片、模型三级回退、`mtimeMs + size` 增量缓存、懒加载归因与脱敏优化 Prompt 组装。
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
- **严禁让静态 `waiting` 假转圈或截断 `description` 当等待说明**：仅真 `working` 会话或挂载 `running` 子 Worker 的当前轮次节点可展示动态旋转指示；`waitingNote` 仅读取 `rawItem.wait`。
- **严禁折叠接力链 `+N 站`、引入横向滚动条或单击节点直接跳走屏幕**：接力链必须流式折行全量展示；仅点击 `[↗ 打开该会话]` 才调用 `inbox.openChat`（禁回退 Home）。
- **严禁对闲置 Bot 全量轮询 `bot chats`**：`bot chats --all` 仅对活跃、活跃 `botHome` 或近 7 天前 20 条已完成链路关联 Bot 按需受限并发拉取。
- **禁止拼接 Shell 命令或放行非 HTTP(S) / 未转义 HTML**：所有 CLI 调用必须使用 `execFile`/`spawn(..., { shell: false })`；面板动态文本经 `escapeHtml` 转义且外链经 `sanitizeExternalUrl` 白名单校验。
- **严禁直接信任 Mock CLI Schema 或在 `PluginRequests` 使用可选属性键 `input?: T`**：新增 CLI / SQLite 解析前须以本机实跑输出核对；声明无参/可选参 RPC 须写 `{ input: T | undefined; output: R }`。
- [防复发] 禁止在沙盒 HTML 面板 html / body 上设置 overflow-x: hidden → 必须统一使用 overflow-x: clip（Blink 下会触发滚动容器劫持导致 sticky 吸顶失效）。
- [防复发] 严禁把派单上下文中的真实 Notion 页面 32-hex ID、会话或仓库 UUID 复制进公开仓测试与文档 → 统一使用明显虚构的合成占位串。
- [防复发] 并查集合并根时必须同步归并组件级附加索引（已占用 Bot 集合、TaskKey 集合）并按确定性键序遍历 → 严禁多轮读取静态快照导致防碰撞失效。
- [防复发] 宿主 SQLite 与三源 Agent 账单日志必须 100% 纯只读零锁访问 → 统一使用 `node:sqlite` `new DatabaseSync(path, { readOnly: true })` 并在 `finally` 立即 `close()`，严禁产生写事务或阻塞主快照与审批提交。
- [防复发] 严禁在常规轮询期全量扫描 `journal_items` 或把诊断重明细塞入 `InboxSnapshot` → 轮询仅基于账单文件 `mtimeMs + size` 指纹增量刷新轻量 `tokenBadge`，突刺工具入参与断层明细仅通过 `inbox.getTokenDiagnosis` 按需懒加载。
- [防复发] 多源账单聚合必须防流式块翻倍、防 Codex 含缓存输入双计、防复用 Home Chat 串台 → Claude JSONL 按 `message.id` 取最终块、Codex `input_tokens` 须扣减 `cached_input_tokens`、同一 `session_id` 全局去重、复用 `Home Chat` 严格按起止时间窗切片。
- [防复发] 一键优化分析严禁复用/污染原任务会话或拼接未脱敏超长命令 → 必须通过 `orca agent launch --surface chat --focus`（`shell: false`，不绑固定 Bot）新开独立会话，突刺入参须经凭据/主目录脱敏与 `<=120` 字符单行截断。
