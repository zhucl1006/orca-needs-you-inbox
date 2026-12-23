# [ORCA-NEEDS-YOU-INBOX-REQ-12] 双区同屏态势与全链路串行派单溯源 Executable Spec

> <b>上游 Story</b>：<code>ORCA-NEEDS-YOU-INBOX-REQ-12</code><br /><b>目标仓库</b>：<code>zhucl1006/orca-needs-you-inbox</code>（GitHub 公开仓，严格脱敏）<br /><b>插件模型</b>：Orca Plugin Manifest v2 · <code>execution: "trusted-worker"</code> · <code>ui: "components"</code>（<code>engines.orca: ">=1.4.248"</code>, <code>ui.catalog >= 4</code>）<br /><b>审批状态</b>：<code>Approved 已批准</code>（主人已在 Orca Item #118 批准 Executable Spec 与 360px\~450px 可交互 HTML 原型）

## 1. 目标与范围红线

### 核心目标

在保留现有低打扰审批闭环（乐观锁校验、双端同步防重入锁、120s Pending-Ack、草稿零丢失、桌面通知去重）的基础上，将 <code>Needs You Inbox</code> 升级为<b>单页双区同屏态势面板</b>（上半区 <code>🟠 待你拍板</code> + 下半区 <code>🔵 正在执行</code>），并在每张卡片顶部展示<b>从发起源头到当前节点的全量串行接力链</b>、内嵌子 <code>Worker</code> 执行舱、每棒交接记录原地展开及精准深跳入口。

### Out of Scope（严格继承上游红线，禁止实现）

- ❌ 不绘制组织架构拓扑图或树状连线（不在 Bot 与子 Worker 之间画分叉线，不画返修交叉回环折线）。
- ❌ 不提供「显示全部闲置 Bot」开关或底部闲置头像栏；闲置 <code>listening</code> Bot 与已结案 <code>Done</code>/<code>Canceled</code> 记录 100% 隐藏。
- ❌ 不折叠串行中间节点为 <code>+N 站</code>，不允许窄边栏出现横向滚动条。
- ❌ 不修改 Orca 宿主源码、不做跨机未配对汇总或自动代批，不新增未授权外部网络请求。
- ❌ 不在「正在执行」卡片上提供强杀 Worker 或改写源码操作。

---

## 2. 领域模型与数据契约（<code>src/protocol.ts</code>）

- <b>向后兼容</b>：新增字段均以向后兼容方式扩展至 <code>InboxSnapshot</code>（新增 <code>activePipelines: ActivePipelineItem[]</code>、<code>partialWarnings: string[]</code>）与 <code>InboxItem</code>（新增 <code>taskKey?</code>、<code>relayChain?</code>、<code>workerPods?</code>）；读取旧版缓存自动兜底为空数组。
- <b><code>RelayNode</code></b>：<code>nodeId</code>, <code>roleKind ('owner' | 'bot')</code>, <code>botId</code>, <code>displayName</code>, <code>visualState ('completed' | 'active' | 'waiting_owner')</code>, <code>round (>=1, 返修递增为 R2/R3)</code>, <code>chatId</code>, <code>chatAvailable</code>, <code>handedOffAt</code>, <code>handoffSummary (<=160字)</code>, <code>links (经 sanitizeExternalUrl 清洗)</code>。
- <b><code>WorkerPod</code></b>：<code>podId</code>, <code>status ('running' | 'blocked' | 'waiting')</code>, <code>agentName</code>, <code>branch</code>, <code>taskSummary (<=120字)</code>, <code>startedAt</code>, <code>terminalHandle</code>, <code>worktreeId</code>, <code>workspaceKind ('worktree' | 'folder-workspace')</code>, <code>hostId ('local')</code>。
- <b><code>ActivePipelineItem</code></b>：<code>pipelineKey</code>, <code>taskKey</code>, <code>title</code>, <code>status ('working' | 'worker_running' | 'in_progress' | 'waiting')</code>, <code>currentBotId</code>, <code>currentBotName</code>, <code>currentChatId</code>, <code>itemNumber</code>, <code>relayChain</code>, <code>workerPods</code>, <code>waitingNote</code>, <code>externalLinks</code>, <code>updatedAt</code>。

---

## 3. 多源聚合与串行接力归并算法（<code>src/domain.ts</code> + <code>src/worker.ts</code>）

1. <b>轮询预算</b>：沿用 <code>POLL_TOTAL_BUDGET_MS = 20_000</code>、<code>POLL_CLI_TIMEOUT_MS = 10_000</code>、<code>POLL_CONCURRENCY = 4</code>，所有新增 CLI 调用均经 <code>execFile(..., { shell: false })</code>。
2. <b>两阶段并行抓取与局部降级</b>：
   - Phase 1 并行：<code>orca bot list --json</code>、<code>orca orchestration inbox --limit 100 --json</code>、<code>orca worktree ps --since 24h --limit 100 --json</code>（仅取 <code>hostId === 'local'</code>）；后两者失败仅记入 <code>partialWarnings</code>，绝不覆盖已有卡片。
   - Phase 2 受限并发（≤4）：<code>orca bot item list --bot <botId> --json</code>（拉取 <code>needs_you</code> + <code>in_progress</code> + <code>waiting</code>，排除 <code>done</code>/<code>canceled</code>），仅对活跃 Bot 按需拉取 <code>orca bot chats --bot <botId> --json</code> 与未命中缓存的 <code>orca bot item show</code>。
3. <b>归并键优先级</b>：标准任务号正则 <code>/\[([A-Z][A-Z0-9_-]{1,39}-\d+)\]/</code> > <code>thread_id</code>/<code>requestId</code> > <code>chat:<botId>:<chatId></code>；无消息链时按会话标题前缀 <code><派单Bot>: <标题></code> 推断上一棒，无前缀记源头为 <code>你</code>。
4. <b>返修单向追加</b>：同一 Bot 再次承接该任务时向 <code>relayChain</code> 末尾追加新节点并递增 <code>round</code>（渲染 <code>R2</code>/<code>R3</code>），绝不合并覆盖或画回环线。

---

## 4. RPC 与精准深跳契约

- <b><code>inbox.openChat({ botId, chatId })</code></b>：校验 <code>botId</code> 与 <code>normalizeChatId(chatId)</code> 非空后执行 <code>orca bot chats open <chatId> --bot <botId> --focus --json</code>；<code>chatId</code> 缺失或子会话失效时抛错并在面板提示降级原因，<b>严禁静默误跳至 Home 会话</b>。
- <b><code>inbox.focusWorker({ terminalHandle?, worktreeId?, workspaceKind? })</code></b>（新增）：优先 <code>orca terminal switch --terminal <handle> --json</code>；无句柄且 <code>workspaceKind === 'worktree'</code> 时降级 <code>orca worktree activate --worktree <worktreeId> --json</code>；<code>folder-workspace</code> 或均不可用时返回 <code>unavailable</code> 明确提示。

---

## 5. Orca <code>ui: "components"</code> 窄边栏映射（<code>360px ~ 450px</code>）

- 顶部单行态势栏：<code><Row justify="between" align="center"></code> 渲染 <code>🟠 N 待拍板</code> 与 <code>🔵 M 链路运行</code> + 刷新按钮，无 Tab、无闲置开关。
- 双区同屏：<code><Stack gap="md"></code> 顺排上半区 <code>🟠 待你拍板</code> 与下半区 <code>🔵 正在执行</code>；<code>0+0</code> 时渲染 <code><EmptyState title="全员待命" ... /></code>。
- 流式折行接力链：<code><Row gap="xs" align="center" wrap></code> 逐棒渲染节点与 <code>➔</code>；已完成上游用 <code>variant="ghost" icon="check"</code>，当前执行用 <code><Box border="accent" background="accent"></code> + <code><Spinner></code>，待审末端用 <code><Badge tone="warning">🟠 🫵 等你拍板</Badge></code>。
- 内嵌 Worker 执行舱：紧贴接力链下方渲染 <code><Box border="accent" background="muted" padding="sm"></code>，含 <code><RelativeTime format="duration" /></code>、分支/摘要与聚焦按钮。
- 每棒交接记录：<code><Collapsible title="展开每棒记录 (K 棒)"></code> 原地展开交接时间、摘要及 <code>sanitizeExternalUrl</code> 白名单外链。

---

## 6. AC → 自动化测试验证矩阵

| AC-ID | 验证要点 | 验证层级 |
| --- | --- | --- |
| AC-01 | 单页双区同屏态势栏，无 Tab/无闲置开关，保留上半区批复能力 | Panel Test + <code>plugin check</code> |
| AC-02 | 全路径串行接力链 Flex-Wrap 折行，严禁 <code>+N 站</code> 与横向滚动；任务号/<code>thread_id</code>/标题前缀归并 | Unit + Panel Test |
| AC-03 | 三档视觉层次、内嵌 Worker 执行舱无树状线、返修单向追加 <code>R2</code> | Unit + Panel Test |
| AC-04 | 下半区上浮至上半区触发去重通知；批复后移除并回落下半区；乐观锁与草稿零丢失无回退 | Integration (<code>worker.test.ts</code>) |
| AC-05 | 点击 Bot 胶囊精准打开 <code>chatId</code>（失效有提示不跳 Home）；点击 Worker 聚焦现场；展开每棒记录与外链协议清洗 | Integration + Panel Test |
| AC-06 | 闲置 Bot 与已结案项 100% 隐藏；仅 <code>0+0</code> 渲染全员待命空态 | Unit + Panel Test + <code>plugin check</code> |
| AC-07 | 单数据源超时/失败局部降级不清空卡片；最小权限不变；<code>types</code>/<code>validate</code>/<code>test</code>/<code>check</code> 四门禁全过 | Integration + Hard Gates |

---

## 7. Harness 门禁与待同步 <code>AGENTS.md</code> 软约束

- 必过门禁：<code>orca plugin types .</code>、<code>orca plugin validate . --json</code>、<code>orca plugin test . --json</code>、<code>orca plugin check . --json</code>。
- <code>src/panel.check.ts</code> 需覆盖 <code>empty</code>（0+0）、<code>dualZone</code>（双区+折行链+Worker舱+R2）、<code>partialDegraded</code>（局部降级）三类确定性场景。
- 新增 Anti-Patterns：严禁折叠 <code>+N 站</code>/横向滚动；严禁子会话失效时静默回退 Home；严禁对闲置 Bot 全量轮询 <code>bot chats</code>。
- 可交互 HTML 原型已附于 Orca Item #118（<code>ORCA-NEEDS-YOU-INBOX-REQ-12-prototype.html</code>），支持 360/400/450px 宽度与全交互场景验收。
