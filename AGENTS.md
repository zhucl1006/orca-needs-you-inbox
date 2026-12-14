# AGENTS.md — Needs You Inbox (`zhucl1006.needs-you-inbox`)

## 1. Context Router
- `orca-plugin.json`: Orca Plugin Manifest v2（`trusted-worker` 模型、面板/状态栏/命令/配置与最小权限声明）。
- `src/protocol.ts`: Worker 与 Panel 之间的类型化 RPC 契约（含 `inbox.focusWorker`）、双区快照结构与持久化存储键。
- `src/domain.ts`: 纯函数领域层（配置解析、URL 协议清洗、问题映射、多源串行接力链归并、返修轮次计算、活跃态过滤、Pending-Ack 对账与状态栏映射）。
- `src/cli.ts`: 基于 `node:child_process.execFile`（`shell: false`）的本机 `orca` CLI JSON 信封调用与并发限制器。
- `src/worker.ts`: 后台两阶段轮询调度、局部数据源降级、乐观锁校验、批复幂等投递、不确定状态回查与精准聚焦 RPC。
- `src/panel.tsx`: 侧边栏双区声明式 UI 组件、流式折行接力链、内嵌 Worker 执行舱、同步防重入提交锁与草稿保留。
- `src/panel.check.ts`: 供 `orca plugin check` 执行确定性离线渲染校验的场景桩（覆盖 `empty`、`dualZone`、`partialDegraded`）。
- `.github/workflows/release.yml`: GitHub Actions 门禁校验与 `main` 分支合入幂等自动打标/发版流水线。
- `docs/README.md`: 仓库架构、实施计划与开发验证文档索引。

## 2. Hard Gates
每次提交与开具 PR 前，必须在仓库根目录全部跑通以下门禁且零错误：
1. 生成/同步宿主类型定义：`orca plugin types .`
2. 校验插件清单与权限契约：`orca plugin validate . --json`
3. 运行单元与集成测试套件：`orca plugin test . --json`
4. 运行离线面板确定性渲染检查：`orca plugin check . --json`

## 3. Product & Domain Soft Constraints
- **最小权限边界**：仅使用 `storage:own`、`settings:own`、`notifications:show` 三项宿主权限，不新增未授权的宿主能力或外部网络调用。
- **草稿零丢失**：当提交遇到版本冲突、网络超时或未生效异常时，必须 100% 保留用户已勾选的选项与自定义文本草稿，便于核查后直接重试。
- **乐观锁与确认缓冲**：发送批复前必须通过 `orca bot item show` 校验事项仍处于 `needs_you` 且 `version` / `askEventId` 未发生漂移；投递成功后启用 120 秒 Pending-Ack 缓冲防止轮询闪烁。
- **公开仓库脱敏要求**：代码、测试、注释、文档、Commit 与 PR 描述严禁包含私人本地绝对路径、凭据 Token 或真实业务敏感名称（统一使用 `item #42`、`PROJ-12`、`dev-bot`、`qa-bot` 等通用示例）。

## 4. Anti-Patterns & Guardrails
- **禁止首次发送携带 `--retry-request`**：Orca CLI 的 `--retry-request <id>` 仅用于重放宿主已记录 receipt 或仍在途的请求，首次 `orca agent send` 严禁传入客户端自生 UUID，否则必触发 `retry_not_replayable`（`has no receipt to replay`）。
- **提交入口必须具备双端同步防重入锁**：面板侧（快速选项按钮、发送按钮、`Cmd+Enter`）与 Worker 侧（按 `uid` 跟踪在途提交）必须在首个 `await` 前建立同步内存锁，杜绝连点或并发触发重复 mutation。
- **不确定错误必须先回查再定性**：捕获 `retry_not_replayable`（`no receipt to replay`）或投递超时后，必须回查事项最新状态（状态/版本/评论事件及会话记录）；已生效则收敛为成功并移除待办，未生效则清理旧请求标识并允许全新请求重试。
- **严禁将串行接力链折叠为 `+N 站` 或引入横向滚动条**：窄边栏必须使用 `<Row wrap>` 流式折行全量展示从发起源头到当前节点的每一棒。
- **严禁在 Bot 胶囊深跳失败时静默回退至 Home 会话**：缺失 `chatId` 或子会话失效必须显式提示，避免将用户误导至无关上下文。
- **严禁对闲置 Bot 全量轮询 `bot chats`**：`bot chats` 仅允许对活跃或关联接力 Bot 按需并发受限拉取，保障 20 秒轮询预算。
- **禁止拼接 Shell 命令执行 CLI**：所有本机 `orca` 调用必须经 `execFile(..., { shell: false })` 参数数组传递，严防批复文本引发命令注入。
- **禁止放行非 HTTP(S) 外链**：外部链接渲染与打开前必须经过 `sanitizeExternalUrl` 白名单校验，仅允许 `http:` 与 `https:`。
- **禁止在日志中打印用户批复正文或问题上下文**：`orca.log` 仅允许记录事项编号、任务号、版本号与错误码，严禁输出 `customText` 或原始业务提示词。
- **严禁直接信任 Mock CLI Schema 而跳过本机实跑字段比对**：凡新增或修改依赖 `orca` CLI `--json` 的解析逻辑（如 `bot chats` 需传 `--all` 含已关闭会话、`worktree ps` 无 `terminalHandle` 需关联 `terminal list`、`orchestration inbox` 的 `botRequest.for` 为字面量 `"your owner"` 而非目标 Bot 名且需按原始 `to_handle` 会话 ID 关联 `bot chats --all`），必须先以本机真实 CLI 输出校验顶层结构、可选标志与字段语义后再合入测试桩。
