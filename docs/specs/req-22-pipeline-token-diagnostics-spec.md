# [ORCA-NEEDS-YOU-INBOX-REQ-22] 任务链 Token 诊断与一键优化 Executable Spec (v0.6.0)

<b>规格与原型交付摘要（v0.6.0）</b>：严格遵循主人已批准的「单卡垂直闭环（Phase 1 M1 采集缓存引擎 → Phase 2 M2 窄边栏诊断 UI 与一键优化）」策略编写。基于 <code>origin/main</code>（<code>v0.5.0</code>）零构建架构与本机三源账单物理结构只读实证，完整锁死 SQLite/JSONL 采集、自校验降级、去重与时间窗切片、增量指纹缓存、RPC 接口、UI 五态矩阵、<code>AC-01..AC-07</code> 自动化测试验证矩阵及待同步仓库 <code>AGENTS.md</code> 的防复发护栏。


## 0. 窄边栏（360px\~450px）可交互 HTML 原型内嵌预览

- <b>关联 Backlog</b>：<mention url="https://app.notion.com/p/43e7c56b0c0f813db87dd4841608f382">[ORCA-NEEDS-YOU-INBOX-REQ-22] 升级 needs-you-inbox v0.6.0：任务链 Token 诊断与一键优化</mention>
- <b>上游已批准 User Story</b>：<mention url="https://app.notion.com/p/43e7c56b0c0f81589821f9f6939217d4">[ORCA-NEEDS-YOU-INBOX-REQ-22] 任务链 Token 诊断与一键优化（v0.6.0）</mention>
- <b>原型交互指引</b>：支持切换 <code>360px / 380px / 450px</code> 视口宽度与深浅色主题、点击四类风险微章（🔴 高耗告警 / 🟢 健康 / 🔵 估算降级 / ⚡ 缓存命中）展开诊断抽屉、点击 <code>? 说明</code> 展开防裁切 <b>5 要素直白中文说明</b>、点击「复制优化 Prompt / 预览全文」与「启动独立分析 Chat（含模拟异常兜底）」。

<embed source="notion-file-block://43e7c56b-0c0f-81e8-bec3-eeb7c3d8f334/3b3b85e8-6f62-4765-bcf3-b3663f5db380?space_id=63e42a1c-6a79-4263-8180-becedec564cd&name=orca-needs-you-inbox-req-22-prototype.html" />

---

## 1. 目标、架构选型与范围红线

### 1.1 核心目标

在不引入任何厂商价格表与货币金额换算、不新增宿主插件权限（维持 <code>storage:own</code> / <code>settings:own</code> / <code>notifications:show</code> 3 项最小权限）、绝不拖慢最快 <code>5s</code> 常规轮询的前提下，为 <code>Needs You Inbox</code> 三区任务链卡片赋予跨 <b>Antigravity / Claude Code / Codex</b> 三源统一的 Token 健康度透视、零门槛 5 要素通俗解读及「复制优化 Prompt + 启动独立分析 Chat」行动闭环。

### 1.2 架构形态对比与决策（Architect Two-Shape Evaluation）

- <b>Shape A（否决 — 轮询期全量联表与广播）</b>：每次轮询同步扫描 <code>journal_items</code> 与全部日志并将 5 项重明细塞入 <code>InboxSnapshot</code>。缺点：违背仓库「严禁将重载荷塞入轮询广播快照」护栏，在 <code>5s</code> 轮询下易引发 I/O 抖动。
- <b>Shape B（采纳 — 两层读写分离：增量指纹摘要随快照下发 + 归因重明细按需 RPC 懒加载）</b>：
  1. <b>轻量摘要层（Card Micro-Badge）</b>：新增独立模块 <code>src/token-diagnostics.ts</code>，使用 Node 内置 <code>node:sqlite</code>（<code>new DatabaseSync(dbPath, { readOnly: true })</code>，随查随关、零 npm 依赖、零写锁、不产生 WAL/SHM）与流式 JSONL 读取器计算单会话摘要；已完结会话按底层账单文件 <code>mtimeMs + size</code> 指纹持久化至 <code>STORAGE_KEY_TOKEN_CACHE</code>（<code>inbox.tokenSummaryCache.v1</code>），活跃会话在 Worker 内存按指纹增量刷新，三区卡片仅挂载小于 220B 的 <code>PipelineTokenBadgeSummary</code>。
  2. <b>按需懒加载层（Drawer Detail & Dual Actions）</b>：仅当用户点击卡片微章展开抽屉时，通过 <code>inbox.getTokenDiagnosis</code> 按需查询 <code>journal_items</code>（<code>kind = 'tool-call'</code>）提取 Top <code>>=10k</code> 单步突刺工具/脱敏入参摘要、计算缓存断层步骤并组装结构化诊断 Prompt；底部双动作通过 <code>inbox.copyDiagnosticPrompt</code> 与 <code>inbox.launchOptimizationChat</code> 执行。

### 1.3 In Scope & Out of Scope（刚性红线）

- <b>In Scope</b>：
  - <b>Phase 1（M1）</b>：只读关联链路（<code>bot-items.sqlite</code> → <code>orchestration.db</code> → <code>agent-session-domain.db</code>）、Antigravity Protobuf <code>steps.metadata</code> 自校验与 <code>contextUsage</code> 估算降级、Claude Code / Codex JSONL 适配、<code>session_id</code> 去重、复用 <code>Home Chat</code> 起止时间窗切片、模型三级回退、<code>mtimeMs + size</code> 持久化/增量缓存。
  - <b>Phase 2（M2）</b>：三区卡片 Token 健康度风险微章、<code>360px~450px</code> 窄边栏诊断详情抽屉、5 项指标防裁切 5 要素通俗说明浮层、「复制优化 Prompt」与「启动独立分析 Chat」双动作闭环。
- <b>Out of Scope（严格继承上游红线，禁止实现）</b>：
  - ❌ <b>不做价格表维护与货币费用换算</b>：不维护任何模型 Token 单价表，界面与 Prompt 全程严禁出现 <code>$</code> / <code>¥</code> / <code>USD</code> / <code>RMB</code> 或估算金额。
  - ❌ <b>严禁复用或注入原任务会话</b>：一键分析必须新开独立 Chat，严禁调用 <code>orca agent send</code> 或 <code>orca orchestration send</code> 向原任务 Bot 会话或运行中 Worker 注入诊断提示词。
  - ❌ <b>不强绑固定分析 Bot</b>：启动独立分析 Chat 时不硬编码绑定任何特定 Bot 角色。
  - ❌ <b>不做自动改写外部配置与业务代码</b>：绝不自动篡改 <code>SOUL.md</code>、<code>SKILL.md</code>、<code>AGENTS.md</code>、Bot 设置或仓库源码。
  - ❌ <b>不向宿主数据库写入且不做跨机重型 BI 大盘</b>：对宿主 SQLite 与 Agent 日志 100% 纯只读；本期不做跨周期全局趋势折线大盘。

---

## 2. 多源只读采集、去重切片与领域数据契约

### 2.1 任务链节点到 <code>session_id</code> 的只读关联路径

宿主数据根目录 <code>orcaDataDir</code> 按平台解析（macOS: <code>~/Library/Application Support/orca</code>；Linux: <code>${XDG_CONFIG_HOME:-~/.config}/orca</code>；Windows: <code>${APPDATA}/orca</code>），并支持 <code>WorkerDeps.orcaDataDir</code> 测试注入。所有 SQLite 访问强制使用 <code>new DatabaseSync(filePath, { readOnly: true })</code> 并在 <code>finally</code> 块立即 <code>close()</code>。

1. <b>接力链 Bot 节点（</b><b><code>RelayNode</code></b><b>）</b>：
   - 若 <code>node.chatId</code> 非空：剥离可选前缀（<code>chat:</code> / <code>orca_session_id:</code>）并小写规范化后，直接作为 <code>session_id</code> 匹配 <code>agent-session-domain.db</code> 的 <code>agent_session_records.session_id</code>。
   - 若 <code>node.chatId</code> 为空但存在 <code>(node.botId, node.itemNumber)</code>：只读查询 <code>bot-items.sqlite</code> 的 <code>items</code> 表（<code>WHERE owner_bot_id = ? AND number = ?</code>）补齐 <code>chat_id</code>、<code>created_at</code>、<code>updated_at</code>、<code>closed_at</code> 及 <code>uid</code>。
2. <b>节点挂载子 Worker（</b><b><code>WorkerPod</code></b><b> & </b><b><code>item_links</code></b><b>）</b>：
   - 从 <code>node.workerPods[].dispatchRef</code>（剥离 <code>dispatch:</code> 前缀）及 <code>bot-items.sqlite</code> 的 <code>item_links</code>（<code>WHERE item_uid = ? AND kind = 'dispatch'</code>）收集关联 <code>dispatch_id</code>；
   - 只读查询 <code>orchestration.db</code> 的 <code>dispatch_contexts</code> 表（同时追溯 <code>follow_up_of_dispatch_id</code> 链）：提取 <code>assignee_orca_session_id</code>、<code>dispatched_at</code>、<code>created_at</code>、<code>completed_at</code>；若 <code>worktree ps</code> 已携带 <code>orcaSessionId</code>，并入同一集合。
3. <b>会话元数据提取（</b><b><code>agent-session-domain.db</code></b><b>）</b>：
   - 查询 <code>SELECT session_id, record_json, adopted_native_id FROM agent_session_records WHERE session_id = ?</code>；
   - 解析 <code>record_json</code> 提取：<code>provider</code>、<code>accountHome</code>、<code>launchDirectory</code>、<code>options.model</code>、<code>options.effort</code>、<code>resumeCursor?.model</code>、<code>lastTurn?.state</code>（<code>'open' | 'settled'</code>）及生成列 <code>adopted_native_id</code>。

### 2.2 三源账单只读解析与自校验降级契约（AC-01）

| 数据源 | 账单文件定位策略 | 字段精确映射与去重规则 | 自校验与异常降级规则 |
| --- | --- | --- | --- |
| <b>Antigravity</b> | 优先 <code>${accountHome}/conversations/${adoptedNativeId}.db</code>；缺省扫描 <code>${orcaDataDir}/agy-sessions/*/conversations/${adoptedNativeId}.db</code> | 只读查询 <code>SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC</code>。零依赖解析 Protobuf Wire：顶层 <code>field 1</code>（Timestamp: <code>sec*1000 + floor(nanos/1e6)</code>）；顶层 <code>field 9</code> 嵌套消息（仅当存在且总输入或总输出 <code>>0</code> 计 1 次呼叫）：<code>f2 -> uncachedInputTokens</code>，<code>f3 -> totalOutputTokens</code>，<code>f4 -> cacheWriteInputTokens</code>，<code>f5 -> cacheReadInputTokens</code>，<code>f9 -> thinkingTokens</code>，<code>f10 -> visibleOutputTokens</code>（缺省 tag 均视为 <code>0</code>）。 | <b>自校验</b>：对每条 <code>totalOutputTokens > 0</code> 的步骤，必须满足 <code>(thinkingTokens + visibleOutputTokens) === totalOutputTokens</code>。任一步校验不通过、Protobuf 损坏或 <code>.db</code> 缺失/不可读时，<b>整会话自动降级</b>只读查询 <code>agent-session-domain.db</code> 的 <code>journal_items</code>（<code>WHERE session_id = ? AND kind = 'turn'</code>，读取 <code>$.body.contextUsage.used.usage</code>，<code>thinkingTokens = null</code>），标记 <code>quality = 'estimated'</code>；仍无记录则标记 <code>'unavailable'</code>。 |
| <b>Claude Code</b> | <code>~/.claude/projects/**/${adoptedNativeId}.jsonl</code>（内存路径索引避免重复全盘扫描，支持 <code>WorkerDeps.claudeProjectsDir</code> 注入） | 逐行解析含 <code>message.usage</code> 的记录。<b>流式多块防翻倍去重</b>：Claude 同一轮响应多块共享同一 <code>message.id</code>（不同 <code>apiBlockIndex</code>），必须按 <code>message.id</code> 去重并保留<b>最后一条</b>完整 <code>usage</code>。映射：<code>uncachedInput = usage.input_tokens ?? 0</code>，<code>cacheWrite = usage.cache_creation_input_tokens ?? 0</code>，<code>cacheRead = usage.cache_read_input_tokens ?? 0</code>，<code>totalOutput = usage.output_tokens ?? 0</code>，<code>thinking = usage.output_tokens_details?.thinking_tokens ?? 0</code>，<code>logModel = message.model ?? requestedModel ?? null</code>。 | 末尾正在写入的残缺 JSON 行静默跳过；文件缺失或无有效 <code>usage</code> 行标记 <code>quality = 'unavailable'</code>，绝不抛未捕获异常。 |
| <b>Codex</b> | <code>~/.codex/sessions/**/*${adoptedNativeId}*.jsonl</code>（或匹配首行 <code>session_meta.payload.id === adoptedNativeId</code>，支持 <code>WorkerDeps.codexSessionsDir</code> 注入） | 提取 <code>type === 'event_msg' && payload.type === 'token_count'</code> 事件。<b>重复上报去重</b>：按 <code>payload.info.total_token_usage.total_tokens</code> 严格单调递增去重后读取单步增量 <code>u = payload.info.last_token_usage</code>。<b>OpenAI 含缓存输入折算</b>：Codex 的 <code>u.input_tokens</code> 已包含 <code>cached_input_tokens</code>，故 <code>cacheRead = u.cached_input_tokens ?? 0</code>，<code>cacheWrite = u.cache_write_input_tokens ?? 0</code>，<code>uncachedInput = Math.max(0, (u.input_tokens ?? 0) - cacheRead - cacheWrite)</code>，<code>totalOutput = u.output_tokens ?? 0</code>，<code>thinking = u.reasoning_output_tokens ?? 0</code>。 | 残缺行跳过；文件缺失或无 <code>token_count</code> 事件标记 <code>quality = 'unavailable'</code>。 |

### 2.3 会话去重、复用 Home Chat 时间窗切片与模型三级回退（AC-02）

1. <b>按 </b><b><code>session_id</code></b><b> 全局去重</b>：同一任务链（<code>pipelineKey</code>）内所有节点与子 Worker 解析出的规范化 <code>session_id</code> 建立唯一集合；同一 <code>session_id</code>（如 Worker 多轮 <code>follow_up</code> 唤醒或 R1/R2 复用同一非 Home 子会话）仅合并统计一次，严防呼叫次数与 Token 总量翻倍。
2. <b>复用 </b><b><code>Home Chat</code></b><b> 时间窗严格切片</b>：
   - 判定条件：<code>chat.home === true</code>、<code>rawItem.chat?.kind === 'home'</code>，或同一 <code>session_id</code> 在 <code>bot-items.sqlite</code> 中关联了多个不同 <code>taskKey</code> 的 Item。
   - 时间窗边界 <code>[windowStartMs, windowEndMs]</code>：关联 <code>Item</code> 取 <code>[created_at - 2000, closed_at ?? (isActiveNode ? nowMs : nextNodeHandedOffAt ?? updated_at)]</code>；关联 <code>Dispatch</code> 取 <code>[Date.parse(dispatched_at ?? created_at) - 2000, completed_at ? Date.parse(completed_at) : nowMs]</code>。
   - 仅保留落入该时间窗内的步骤与工具调用；若复用 Home 会话步骤缺失时间戳，为防串台污染降级为 <code>unavailable</code>。
3. <b>模型档位三级回退与档位分类</b>：
   - 优先级：<code>nonEmpty(record.resumeCursor?.model) → nonEmpty(record.options?.model) → nonEmpty(latestStep.logModel) → 'Unknown'</code>。
   - 可读档位分类 <code>classifyModelTier(model, effort)</code>（零价格绑定）：<code>'light'</code>（含 <code>flash|mini|haiku|lite|nano</code>）、<code>'heavy'</code>（含 <code>opus|pro|o1|o3|neon|orchestrator|ultra</code> 或 <code>effort</code> 为 <code>high|xhigh|max</code>）、<code>'standard'</code>（其余已知模型）、<code>'unknown'</code>（<code>Unknown</code>）。

### 2.4 5 项核心指标与异常阈值计算公式（AC-04 / AC-05）

| 指标 | 聚合与归因计算规则 | 卡片风险微章告警条件 |
| --- | --- | --- |
| <b>① </b><b><code>>200k tokens</code></b><b> 调用次数</b> | <code>over200kCalls = steps.filter(s => s.totalInputTokens > 200_000).length</code>；<code>peakContextTokens = max(s.totalInputTokens)</code> | <code>over200kCalls > 0</code>（高耗告警 <code>danger</code>） |
| <b>② LLM 呼叫次数</b> | <code>totalLlmCalls = sum(session.steps.length)</code>；按节点/子 Worker 输出呼叫分布（单节点 <code>>=20</code> 标橙，<code>>=30</code> 标红） | 整链 <code>totalLlmCalls >= 20</code>（<code>warning</code>；<code>>=40</code> 升 <code>danger</code>） |
| <b>③ Prompt Cache 命中率</b> | <code>cacheHitRate = totalInput > 0 ? round(totalCacheRead / totalInput * 1000) / 10 : null</code>。<b>缓存断层定位（懒加载）</b>：同会话第 2 步起，若前步 <code>totalInput >= 4096</code> 且当前步满足 <code>(cacheRead === 0 && uncachedInput >= 4096)</code> 或 <code>(prevHitRate - currHitRate >= 45 && uncachedInput >= 8000)</code>，记为断层点（输出节点、Step、命中率跳水、新增冷输入及停顿秒数）。 | 存在连续对话会话（<code>steps.length >= 3</code>）且整链 <code>cacheHitRate < 70%</code>（<code>warning</code>） |
| <b>④ 单步上下文“突刺”</b> | <b>轮询轻量计数</b>：统计 <code>(idx === 0 && totalInput >= 40_000) \|\| (idx >= 1 && (curr.totalInput - prev.totalInput) >= 10_000)</code> 步数作为 <code>spikeCount</code>。<b>抽屉懒加载归因</b>：按需只读查询 <code>journal_items</code>（<code>kind = 'tool-call'</code>），提取工具名、经脱敏与 <code><=120</code> 字符截断的入参摘要及估算 Token 体量，筛选 <code>>=10_000</code> 降序取 Top 5。 | <code>spikeCount > 0</code>（<code>warning</code>；单步 <code>>=40_000</code> 升 <code>danger</code>） |
| <b>⑤ 模型档位 & 输出/思考</b> | 分节点列出 <code>model</code>、<code>tier</code>、<code>totalOutputTokens</code>、<code>thinkingTokens</code>、<code>thinkingRatioPct</code>（估算源显式为 <code>null / N/A</code>，禁编造 <code>0%</code>）。重型模型处理低呼叫简单动作或高输出且 Thinking 占比 <code>>=70%</code> 时输出温和优化提示。 | 不单独触发卡片头部红/橙告警（避免正常重型架构任务误报）。 |

---

## 3. RPC 协议、持久化缓存与一键优化契约（<code>src/protocol.ts</code> & <code>src/worker.ts</code>）

### 3.1 新增协议类型与 RPC 接口

```ts
export const STORAGE_KEY_TOKEN_CACHE = 'inbox.tokenSummaryCache.v1'
export const MAX_TOKEN_CACHE_SESSIONS = 300

export type TokenHealthTone = 'healthy' | 'warning' | 'danger' | 'estimated' | 'unavailable'
export type TokenAlertCode = 'over_200k' | 'high_calls' | 'low_cache' | 'context_spike'
export type ModelTier = 'light' | 'standard' | 'heavy' | 'unknown'

export type PipelineTokenBadgeSummary = {
  pipelineKey: string
  tone: TokenHealthTone
  llmCalls: number
  totalInputTokens: number
  totalOutputTokens: number
  peakContextTokens: number
  over200kCalls: number
  cacheHitRate: number | null
  spikeCount: number
  isEstimated: boolean
  alerts: TokenAlertCode[]
}
```

在 <code>InboxItem</code>、<code>ActivePipelineItem</code>、<code>CompletedPipelineItem</code> 增量挂载可选字段 <code>tokenBadge?: PipelineTokenBadgeSummary | null</code>，并在 <code>PluginRequests</code> 新增 3 个按需 RPC：

1. <code>'inbox.getTokenDiagnosis': { input: { pipelineKey: string }; output: PipelineTokenDiagnosisDetail }</code> — 点击微章展开抽屉时按需懒加载缓存断层、<code>journal_items</code> Top 突刺工具/脱敏入参、分节点模型/Thinking 明细及预组装的 <code>optimizationPrompt</code>。
2. <code>'inbox.copyDiagnosticPrompt': { input: { pipelineKey: string; text?: string }; output: { ok: true } }</code> — 面板 Web Clipboard 受沙盒限制时的系统级剪贴板双保险（通过 <code>spawn</code> stdin 管道写入 <code>pbcopy</code> / <code>clip</code> / <code>wl-copy</code>，<code>shell: false</code>）。
3. <code>'inbox.launchOptimizationChat': { input: { pipelineKey: string }; output: { ok: true; agentId: string; worktreeSelector: string | null } }</code> — 启动独立冷启动分析 Chat 并自动聚焦。

### 3.2 性能隔离与 <code>mtime + size</code> 缓存机制（AC-03）

- <b>已完结会话持久化缓存</b>：按 <code>"${billFilePath}|${stat.mtimeMs}|${stat.size}"</code> 指纹将单会话聚合摘要持久化至 <code>STORAGE_KEY_TOKEN_CACHE</code>（LRU 上限 300 条）；指纹未变时直接命中缓存，<b>零重复 SQLite/JSONL 解析 I/O</b>。
- <b>活跃会话内存指纹增量刷新 + 软超时护栏</b>：活跃会话仅在文件 <code>mtimeMs</code> 或 <code>size</code> 增长时增量重读该单会话；单轮轮询 Token 采集设 <code>1500ms</code> 软时间预算，超出预算延至下一拍补齐，严禁阻塞 <code>5s</code> 轮询与审批主快照广播。

### 3.3 「一键优化」双动作与安全脱敏契约（AC-07）

- <b>入参脱敏与截断（</b><b><code>sanitizeToolArgsForPrompt</code></b><b>）</b>：剥离控制字符与换行压缩为单行；正则脱敏 <code>Bearer / token / api_key / password / secret</code> 为 <code>[REDACTED]</code>；将本机 <code>os.homedir()</code> 替换为 <code>~</code>；单条入参截断至 <code><=120</code> 字符，整份 <code>optimizationPrompt</code> 总长严格 <code><=6000</code> 字符。
- <b>启动独立分析 Chat CLI 契约（</b><b><code>shell: false</code></b><b>，绝不绑固定 Bot、绝不复用原会话）</b>：
  - 先通过 <code>orca agent installed --json</code> 选择 <code>default === true</code> 的已安装 Agent ID（无 default 时取任务链最近节点已安装 <code>provider</code> 或列表首项，如 <code>antigravity</code>）；
  - 若任务链关联有效本地工作区（经 <code>fs.stat</code> 校验仍存在），附带 <code>--worktree &lt;selector&gt;</code>，若已清理则省略以安全回退默认工作区；
  - 执行 <code>execFile('orca', ['agent', 'launch', '--agent', selectedAgentId, ...worktreeArgs, '--surface', 'chat', '--focus', '--prompt', optimizationPrompt, '--json'], { timeout: 15_000, shell: false })</code>；
  - 若命令报错或超时，面板原地展示琥珀色兜底引导条，提示点击左侧「复制优化 Prompt」手动粘贴分析。

---

## 4. 窄边栏 UI 状态矩阵与 5 要素通俗说明契约（<code>360px~450px</code>）

### 4.1 五态覆盖与 <code>v0.5.0</code> 既有交互零冲突保证

- <b>Loading（懒加载中）</b>：抽屉展开拉取 <code>inbox.getTokenDiagnosis</code> 期间展示紧凑脉冲加载条，不阻塞其他卡片操作。
- <b>Normal — Healthy（🟢 健康态）</b>：5 项指标均达标时展示低打扰绿色微章（如 <code>🟢 11 呼 · 86% 缓存</code>）。
- <b>Normal — Warning / Danger（🟠 关注 / 🔴 高耗告警态）</b>：任一指标触发硬阈值时展示醒目橙/红微章，抽屉内高亮超标指标卡并展开断层与 Top 突刺明细。
- <b>Degraded / Empty（🔵 估算降级 / ⚪ 暂无账单态）</b>：回退 <code>contextUsage</code> 时微章标注 <code>≈ 估算</code> 且抽屉顶部温和提示；旧日志已清理无账单时显示低对比度 <code>⚪ 暂无账单</code>，零报错阻塞。
- <b>Error / Action Fallback（动作异常兜底态）</b>：启动独立 Chat 异常时原地展示引导条高亮「复制优化 Prompt」；展开/收起诊断抽屉与 <code>.node-inspector</code> 节点检视器、待拍板选项勾选及文本草稿 100% 独立共存、零草稿丢失。
- <b>窄边栏防裁切保证</b>：<code>? 说明</code> 点击后在当前指标卡内流式展开 <code>100%</code> 宽度的 <code>.explainer-popover</code>（手风琴互斥），在 <code>360px</code> 极窄边栏内物理杜绝悬浮 Tooltip 左右溢出裁切；全局维持 <code>html, body { overflow-x: clip }</code>，严防破坏粘性吸顶顶栏。

### 4.2 5 项核心指标说明浮层标准文案（必备 5 要素，AC-06）

每项指标的说明浮层均结构化固定呈现 <b>① 指标含义 / ② 理想阈值 / ③ 超标放大原理 / ④ 常见诱因 / ⑤ 可落地优化方法</b>（详见顶部内嵌 HTML 原型中 <code>METRIC_EXPLAINERS</code> 完整中文文案字典，全程零货币金额换算）。

---

## 5. AC → 自动化测试验证矩阵（核心）


<b>真人体验走查建议（联动 </b><b><code>bot:首席体验官</code></b><b>）</b>：本次 <code>v0.6.0</code> 新增了 <code>360px</code> 窄边栏内嵌诊断抽屉、5 要素防裁切说明浮层与 <code>orca agent launch --surface chat --focus</code> 跨会话拉起聚焦交互，建议在 <code>QA</code> 验收通过后（或合并前）联动 <code>bot:首席体验官</code> 在本机真实 Orca 右侧窄边栏执行 1 次真人模拟走查。


| AC-ID | 验收标准摘要 | 验证层级 | 关键测试场景与通过断言（公开仓全部使用脱敏合成样本） |
| --- | --- | --- | --- |
| <b>AC-01</b> | 三源只读适配、Antigravity 自校验降级与零阻塞容错 | Unit + Integration (<code>src/worker.test.ts</code>) | 校验 Antigravity Protobuf <code>field 9</code> 解析与 <code>f9+f10===f3</code> 自校验、失败自动回退 <code>journal_items</code> <code>contextUsage</code> 估算态、Claude 同 <code>message.id</code> 去重、Codex 含缓存输入折算、<code>readOnly: true</code> 零写锁，以及文件全缺失时不阻塞收件箱渲染与审批提交。 |
| <b>AC-02</b> | <code>session_id</code> 去重、复用 Home Chat 时间窗切片、模型三级回退 | Unit (<code>src/worker.test.ts</code>) | 校验多轮 <code>follow_up</code> 同一 <code>session_id</code> 不翻倍、复用 Home Chat 严格剔除 Item/Dispatch 时间窗外步骤、模型按 <code>resumeCursor.model → options.model → 日志 model → 'Unknown'</code> 依次回退。 |
| <b>AC-03</b> | <code>mtime + size</code> 持久化缓存与抽屉重明细懒加载 | Unit + Integration (<code>src/worker.test.ts</code>) | 校验已完结会话文件指纹未变时第二次轮询零解析 I/O、常规轮询不查 <code>journal_items</code> <code>tool-call</code>，仅调用 <code>inbox.getTokenDiagnosis</code> 时懒加载突刺与断层明细。 |
| <b>AC-04</b> | 卡片风险微章与 <code>v0.5.0</code> 既有布局/审批共存 | DOM Integration (<code>src/panel.test.ts</code>) | 校验三区卡片正确渲染健康/告警/估算/暂无账单微章，点击开关抽屉不影响 <code>.relay-chain</code> 流式折行、<code>.node-inspector</code> 检视态与待拍板草稿。 |
| <b>AC-05</b> | <code>360px~450px</code> 窄边栏诊断抽屉与 5 项指标全景归因 | DOM Integration (<code>src/panel.test.ts</code>) | 校验抽屉完整呈现 5 项指标、缓存断层节点/Step、Top <code>>=10k</code> 突刺工具/脱敏截断入参、分节点模型档位与 Thinking 占比；断言零货币符号且样式维持 <code>overflow-x: clip</code>。 |
| <b>AC-06</b> | 5 项指标防裁切通俗说明浮层（必备 5 要素） | DOM Integration (<code>src/panel.test.ts</code>) | 依次触发 5 项指标的 <code>? 说明</code>，断言每项均无溢出渲染且完整包含含义、阈值、放大原理、常见诱因、优化方法 5 要素。 |
| <b>AC-07</b> | 「一键优化」双动作闭环与异常兜底 | Integration (<code>src/worker.test.ts</code>  • <code>src/panel.test.ts</code>) | 校验复制 Prompt 脱敏截断与成功状态反馈；校验启动独立分析 Chat 精确调用 <code>orca agent launch --surface chat --focus</code>（零 <code>agent send</code> 原会话注入、零固定 Bot 绑定），CLI 异常时展示复制兜底提示。 |

---

## 6. Harness 门禁与产品软约束（待同步仓库 <code>AGENTS.md</code>）

### 6.1 提交前必过硬门禁（Hard Gates）

1. <code>src/node-shims.d.ts</code> 补齐 <code>declare module 'node:sqlite'</code> 只读类型声明，执行 <code>orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit</code> 零错误；
2. <code>orca plugin validate . --json</code>（<code>orca-plugin.json</code> 版本号升至 <code>0.6.0</code>，capabilities 维持 3 项不变）；
3. <code>orca plugin test . --json</code>（全量新增与既有测试 100% 绿灯）；
4. <code>orca plugin check . --json</code>（离线面板与清单检查通过）。

### 6.2 待随 PR 写入仓库 <code>AGENTS.md</code> 的 4 条防复发护栏

- <code>[防复发] 宿主 SQLite 与三源 Agent 账单日志必须 100% 纯只读零锁访问</code> → 统一使用 <code>node:sqlite</code> <code>new DatabaseSync(path, { readOnly: true })</code> 并在 <code>finally</code> 立即 <code>close()</code>，严禁产生写事务或因账单异常阻塞收件箱主快照与审批提交。
- <code>[防复发] 严禁在常规轮询期全量扫描 journal_items 或把诊断重明细塞入 InboxSnapshot</code> → 轮询仅基于账单文件 <code>mtimeMs + size</code> 指纹增量刷新轻量 <code>tokenBadge</code>，Top 单步突刺工具入参与缓存断层明细仅通过 <code>inbox.getTokenDiagnosis</code> 按需懒加载。
- <code>[防复发] 多源账单聚合必须防流式块翻倍、防 Codex 含缓存输入双计、防复用 Home Chat 串台</code> → Claude JSONL 按 <code>message.id</code> 取最终块、Codex <code>input_tokens</code> 须扣减 <code>cached_input_tokens</code>、同一 <code>session_id</code> 全局去重、复用 <code>Home Chat</code> 严格按关联 <code>Item</code>/<code>Dispatch</code> 起止时间窗切片。
- <code>[防复发] 一键优化分析严禁复用/污染原任务会话或拼接未脱敏超长命令</code> → 必须通过 <code>orca agent launch --surface chat --focus</code>（<code>shell: false</code>，不绑固定 Bot）新开独立会话，传入的突刺工具入参摘要必须经凭据/主目录脱敏与 <code><=120</code> 字符单行截断。
