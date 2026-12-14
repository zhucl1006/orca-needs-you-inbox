# AGENTS.md — Needs You Inbox (`zhucl1006.needs-you-inbox`)

## 1. Context Router
- `orca-plugin.json`: Orca Plugin Manifest v2（`trusted-worker` 模型、`panel/index.html` 沙盒 HTML 面板、状态栏/命令/配置与 3 项最小权限声明）。
- `src/protocol.ts`: Worker 与 Panel 之间的类型化 RPC 契约（含 `inbox.focusWorker`、`inbox.getBotAvatars`、`inbox.setPollInterval`）、三区快照结构与持久化存储键。
- `src/domain.ts`: 纯函数领域层（配置解析、URL 协议清洗、结构化标题/分支单号提取、跨团队防串台、多源串行接力链归并、`botHome` 活跃会话信号、孤儿 `waiting` 归拢与状态栏映射）。
- `src/cli.ts`: 基于 `node:child_process.execFile`（`shell: false`）的本机 `orca` CLI JSON 信封调用与并发限制器。
- `src/worker.ts`: 后台两阶段轮询调度、三区聚合、按需 `mtimeMs` 内存缓存的 Bot 头像缩略图 RPC、乐观锁校验、批复幂等投递与不确定状态回查。
- `panel/index.html`, `panel/styles.css`, `panel/app.mjs`, `panel/controller.mjs`, `panel/markdown.mjs`: 零构建沙盒 HTML 三区态势面板、粘性顶栏胶囊导航与秒级调频、分区独立持久化折叠、按需单次头像拉取、Node Inspector 联动检视器、XSS 安全 Markdown 渲染、同步防重入提交锁与草稿保留。
- `src/worker.test.ts`, `src/panel.test.ts`: 覆盖领域层、后台 Worker 与沙盒 HTML 面板控制器的单元及端到端集成测试套件。
- `.github/workflows/release.yml`: GitHub Actions 门禁校验与 `main` 分支合入幂等自动打标/发版流水线。
- `docs/README.md`: 仓库架构、实施计划与开发验证文档索引。

## 2. Hard Gates
每次提交与开具 PR 前，必须在仓库根目录全部跑通以下门禁且零错误：
1. 生成/同步宿主类型定义与静态检查：`orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit`
2. 校验插件清单与权限契约：`orca plugin validate . --json`
3. 运行单元与集成测试套件：`orca plugin test . --json`
4. 运行离线面板与清单检查：`orca plugin check . --json`

## 3. Product & Domain Soft Constraints
- **最小权限边界**：仅使用 `storage:own`、`settings:own`、`notifications:show` 三项宿主权限，不新增未授权的宿主能力或外部网络调用。
- **草稿零丢失**：当切换节点检视或提交遇到版本冲突、网络超时及未生效异常时，必须 100% 保留用户已勾选的选项与自定义文本草稿，便于核查后直接重试。
- **乐观锁与确认缓冲**：发送批复前必须通过 `orca bot item show` 校验事项仍处于 `needs_you` 且 `version` / `askEventId` 未发生漂移；投递成功后启用 120 秒 Pending-Ack 缓冲防止轮询闪烁。
- **公开仓库脱敏要求**：代码、测试、注释、文档、Commit 与 PR 描述严禁包含私人本地绝对路径、私人 Bot 头像文件、凭据 Token 或真实业务敏感名称（统一使用 `item #42`、`PROJ-12`、`dev-bot`、`qa-bot` 等通用示例）。

## 4. Anti-Patterns & Guardrails
- **严禁将 Base64 头像塞入轮询广播快照或本地持久化存储**：头像仅允许通过独立按需 RPC `inbox.getBotAvatars`（Worker 侧按 `mtimeMs` 内存缓存，面板侧按 `knownAvatarBotIds` 单次拉取）传递，绝不写入 `InboxSnapshot` 或 `STORAGE_KEY_CACHED`。
- **严禁从长正文提取任务单号或跨前缀串台**：`extractTaskKey` 仅允许扫描单行结构化标题（`item.title`、`chat.title`、`message.subject`、`taskTitle`、`conversationName`）与分支名，严禁扫描 `message.body`、`item.description`、`item.context`、`agent.prompt`；存在会话边但上游关联异单时必须严格截断。
- **严禁让静态 `waiting` 假转圈或截断 `description` 当等待说明**：仅真 `working` 会话或挂载 `running` 子 Worker 的当前轮次节点可展示动态旋转指示；`waitingNote` 仅读取 `rawItem.wait`。
- **禁止首次发送携带 `--retry-request`**：`--retry-request <id>` 仅用于重放宿主已发出的请求标识，首次 `orca agent send` 严禁传入客户端自生 UUID。
- **提交入口必须具备双端同步防重入锁**：面板侧与 Worker 侧必须在首个 `await` 前建立同步内存锁，杜绝连点或并发触发重复 mutation。
- **不确定错误必须先回查再定性**：捕获 `retry_not_replayable` 或投递超时后，必须回查事项状态/版本/事件及会话记录后再收敛或放行重试。
- **严禁折叠接力链 `+N 站`、引入横向滚动条或单击节点直接跳走屏幕**：接力链必须流式折行全量展示；单击节点仅联动切换下方 Node Inspector，仅点击检视区右上角 `[↗ 打开该会话]` 才调用 `inbox.openChat`（缺失/失效显式提示，禁回退 Home）。
- **严禁对闲置 Bot 全量轮询 `bot chats`**：`bot chats --all` 仅对活跃、活跃 `botHome` 或近 7 天前 20 条已完成链路关联 Bot 按需受限并发拉取。
- **禁止拼接 Shell 命令或放行非 HTTP(S) / 未转义 HTML**：所有 CLI 调用必须使用 `execFile(..., { shell: false })`；沙盒 HTML 面板所有动态文本必须经 `escapeHtml` 转义且外链经 `sanitizeExternalUrl` 白名单校验；`orca.log` 严禁打印批复正文或本机隐私路径。
- **严禁直接信任 Mock CLI Schema 或在 `PluginRequests` 使用可选属性键 `input?: T`**：新增 CLI JSON 解析（如 `rawItem.wait` 为 `{ text, at }` 对象、`bot chats --all`、`worktree ps` 关联 `terminal list`）前必须以本机实跑输出核对；声明无参/可选参 RPC 必须写 `{ input: T | undefined; output: R }` 以满足 `orca` 严格类型推导。
- [防复发] 禁止在沙盒 HTML 面板 html / body 上设置 overflow-x: hidden → 必须统一使用 overflow-x: clip（Blink 下 html/body 同时设 overflow-x: hidden 会触发 body overflow-y: auto 滚动容器劫持，导致 position: sticky 吸顶失效）。
- [防复发] 严禁把派单上下文中的真实 Notion 页面 32-hex ID、会话或仓库 UUID 复制进公开仓测试与文档 → 统一使用明显虚构的合成占位串。
- [防复发] 并查集合并根时必须同步归并组件级附加索引（已占用 Bot 集合、TaskKey 集合）并按确定性键序遍历 → 严禁在多轮 tryUnion 期间读取合并前的静态快照导致防碰撞失效或输入顺序依赖。
