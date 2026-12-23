# [ORCA-NEEDS-YOU-INBOX-REQ-5] Needs You Inbox MVP Executable Spec

> <b>上游 Story</b>：<mention url="https://app.notion.com/p/42c7c56b0c0f814898c5dab55ea6188d">[ORCA-NEEDS-YOU-INBOX-REQ-5] Orca 统一审批收件箱插件（needs-you-inbox）</mention><br /><b>关联 Backlog</b>：<mention url="https://app.notion.com/p/42c7c56b0c0f8172a9f8f48a98f5befd">[ORCA-NEEDS-YOU-INBOX-REQ-5] 开发 Orca 统一审批收件箱插件 needs-you-inbox</mention><br /><b>目标仓库</b>：[zhucl1006/orca-needs-you-inbox](https://github.com/zhucl1006/orca-needs-you-inbox)（GitHub 公开仓，全量脱敏）<br /><b>状态</b>：Approved 已批准（Ready for Implementation）

---

## 0. 可交互 HTML 原型预览（UI 五态 + 通知去重 + 审批演练）

下方内嵌单文件交互原型严格按 Orca <code>ui: "components"</code> 组件语义与暗/亮双主题映射，支持一键切换 <code>Normal / Empty / Loading / Error / Conflict</code> 五态、实时演练单选/多选/自定义文本批复、验证 <code>AC-02</code> 桌面通知去重与 <code>AC-06</code> 设置热更新（示例数据已全量脱敏）：

<embed source="notion-file-block://42e7c56b-0c0f-81cf-b578-d95276a6bced/2869b084-c2f3-40d1-866e-30670270c912?space_id=63e42a1c-6a79-4263-8180-becedec564cd&name=needs-you-inbox-prototype.html" />

---

## 1. 目标与范围红线

- <b>核心目标</b>：基于 Orca 插件 v2 规范（<code>trusted-worker</code> + <code>ui: "components"</code> 侧边栏面板 + 底部状态栏项）交付独立插件 <code>needs-you-inbox</code>，聚合本机所有 Bot 的 <code>needs-you</code> 待确认事项，提供状态栏常驻高亮提醒、新增/新一轮提问的 macOS 去重桌面通知，以及侧边栏一站式快捷/自定义批复闭环。
- <b>In Scope</b>：
  - <code>orca-plugin.json</code> 清单配置（面板、状态栏项、命令、插件设置项与最小化 3 项宿主能力）；
  - 后台常驻 Worker 周期轮询本机全部 Bot 的 <code>needs_you</code> 事项、更新底部状态栏与推送去重桌面通知；
  - 侧边栏 <code>Needs You Inbox</code> 面板聚合展示（按最近更新时间倒序、含等待时长、上下文、问题行、外跳链接、手动刷新与零积压空态）；
  - 卡片内单选 <code>--option</code>（高亮推荐项并展示 <code>detail</code>）、多选 <code>--multi</code>、多题组合与自定义批复文本（<code>Cmd+Enter</code>）一站式提交，含提交锁、乐观移除与并发冲突保草稿兜底；
  - 插件设置热更新（轮询间隔与桌面通知开关）及全套 <code>orca plugin validate / test / check --json</code> 自动化验证。
- <b>Out of Scope（严格继承上游红线，禁止实现）</b>：
  - ❌ <b>不修改 Orca 宿主源码或私有数据库文件</b>：严格在公开 <code>manifestVersion: 2</code> 插件 API 与本机 <code>orca</code> CLI 边界内实现；
  - ❌ <b>不做全状态任务看板或跨机集群管控</b>：仅聚合本机 <code>status = needs_you</code> 事项，不展示 <code>in_progress / waiting / planned / done / canceled</code>，不做 <code>--environment</code> / <code>--on</code> 跨机聚合；
  - ❌ <b>不提供自动审批或门禁绕过能力</b>：严禁任何未经用户显式交互就自动批复或默认放行的逻辑；
  - ❌ <b>不在侧边栏重造完整聊天终端与大文件/图片附件上传器</b>：聚焦纯文本与结构化选项批复，历史长对话通过「打开原会话」交给 Orca 原生标签页；
  - ❌ <b>严禁身份伪造与隐私泄露</b>：严禁伪造 <code>ORCA_SESSION_ID</code> / <code>ORCA_TERMINAL_HANDLE</code> 冒充 Bot 写 Item；公开仓代码、文案、测试夹具与截图全量脱敏，禁止包含私有项目 Key、内部地址或真实会话内容。

---

## 2. Manifest 与最小权限契约（<code>orca-plugin.json</code>）

- <code>manifestVersion</code>: <code>2</code>
- <code>id</code>: <code>"needs-you-inbox"</code>（省略 <code>publisher</code>，由安装源自动推导：<code>local.needs-you-inbox</code> 或 <code>zhucl1006.needs-you-inbox</code>）
- <code>engines.orca</code>: <code>">=1.4.248"</code>（<code>statusBarItems</code> 与 <code>Box</code> 组件最低宿主版本要求）
- <code>execution</code>: <code>"trusted-worker"</code>，<code>pluginApi</code>: <code>1</code>，<code>main</code>: <code>"src/worker.ts"</code>
- <b>最小化权限清单（仅 3 项，禁止多申）</b>：

| Capability | 用途 | 对应 AC |
| --- | --- | --- |
| <code>storage:own</code> | 持久化桌面通知去重键表、已提交待确认（Pending-Ack）防闪烁快照、最近一次成功缓存快照 | AC-02, AC-04, AC-05 |
| <code>settings:own</code> | 读取并监听用户配置的轮询间隔与桌面通知开关，免重启生效 | AC-02, AC-06 |
| <code>notifications:show</code> | 检测到新增或新一轮 <code>needs_you</code> 提问时调用 <code>orca.host.call('notifications.show', ...)</code> 推送桌面通知 | AC-02 |

- <b>贡献点（</b><b><code>contributes</code></b><b>）契约</b>：
  - <code>panels</code>: <code>[{ "id": "needs-you-inbox", "title": "Needs You Inbox", "icon": "bell", "entry": "src/panel.tsx", "ui": "components" }]</code>
  - <code>statusBarItems</code>: <code>[{ "id": "needs-you-count", "text": "Needs You: 0", "icon": "bell", "tone": "neutral", "tooltip": "Needs You Inbox — No pending approvals", "command": "needsYouInbox.open" }]</code>（宿主规范保证：声明 <code>main</code> + <code>statusBarItems</code> 的插件在启用期间后台 Worker 自动常驻运行）
  - <code>commands</code>:
    - <code>{ "id": "needsYouInbox.open", "title": "Open Needs You Inbox", "when": "global" }</code>（点击状态栏触发：动态解析本插件 <code>pluginKey</code> 并调用 <code>orca plugin open <pluginKey> --panel needs-you-inbox --json</code>，同时触发即时刷新）
    - <code>{ "id": "needsYouInbox.refresh", "title": "Refresh Needs You Inbox", "when": "global" }</code>
  - <code>settings</code>:

| Key | Type | Default | 约束 / 选项 | 说明 |
| --- | --- | --- | --- | --- |
| <code>pollIntervalSeconds</code> | <code>integer</code> | <code>15</code> | <code>enum: [10, 15, 30, 60]</code>，<code>enumLabels: ["10s", "15s (Default)", "30s", "60s"]</code> | 后台轮询周期（秒），变更后 Worker 立即重设定时器 |
| <code>notificationsEnabled</code> | <code>boolean</code> | <code>true</code> | — | 新增/新一轮 <code>needs_you</code> 时是否推送 macOS 桌面通知 |

---

## 3. 干净 Worker 进程下本机 <code>orca</code> CLI 读写契约（实机已核验）

> 本节所有命令均已在隔离干净环境（<code>env -i PATH="$PATH" HOME="$HOME"</code>，无任何 <code>ORCA_SESSION_ID</code> / <code>ORCA_TERMINAL_HANDLE</code>）下实机核验通过。Worker 通过 <code>node:child_process</code> 的 <code>execFile('orca', args, { timeout })</code>（数组传参，禁止拼接 shell 字符串）调用，并通过 <code>CliRunner</code> 接口注入以支持全离线单测。

### 3.1 读取跨 Bot <code>needs_you</code> 事项（AC-01 / AC-02 / AC-03）

1. <b>枚举本机 Bot</b>：
   - 命令：<code>orca bot list --json</code>
   - 解析：<code>result.bots[]</code> → 提取 <code>{ id, name, paused }</code>（注意：不跳过 <code>paused</code> Bot 的历史未处理事项，避免遗漏暂停前发起的审批）。
2. <b>按 Bot 并发拉取 </b><b><code>needs_you</code></b><b> 事项</b>（并发上限 <code>4</code>，单次超时 <code>10_000ms</code>）：
   - 命令：<code>orca bot item list --bot <bot.id> --status needs-you --limit 100 [--cursor <nextCursor>] --json</code>
   - <b>关键防坑</b>：CLI 筛选参数为连字符 <code>needs-you</code>，而返回 JSON 中 <code>item.status</code> 字段值为下划线 <code>"needs_you"</code>；<code>--bot</code> 优先传 UUID <code>bot.id</code> 避免中文名或重名歧义；若 <code>result.nextCursor</code> 非空则翻页拉全（上限 5 页防死循环）。
3. <b>快速读取 </b><b><code>item.question</code></b><b> 与按需补拉 </b><b><code>item show</code></b><b>（实机已验证）</b>：
   - <code>orca bot item list --bot <bot.id> --status needs-you --json</code> 对处于 <code>needs_you</code> 状态的事项已直接返回结构化 <code>item.question</code>：
     - <code>question.eventId</code>（如 <code>"e205"</code>）：可直接作为 <code>AC-02</code> 桌面通知去重键与 <code>AC-05</code> 冲突检测指纹；
     - <code>question.gist</code>：首段摘要，可直接用于 <code>AC-02</code> 桌面通知正文；
     - <code>question.text</code>：完整提问正文；
     - <code>question.decisions[]</code>：<code>[{ question: string, replies: [{ label: string, detail?: string, recommended?: boolean }], multi?: boolean }]</code>（此处 <code>recommended</code> 为布尔值）。
   - 因此日常轮询可在 <b>0 次额外 </b><b><code>item show</code></b> 的情况下完成状态栏计数（<code>AC-01</code>）与新增通知判断（<code>AC-02</code>）；仅在需提取纯上下文 <code>data.ask.context</code>（去除末尾选项文本）或精确 <code>askedAt</code> 时间戳且 <code>(uid, question.eventId)</code> 缓存未命中时，按需调用 <code>orca bot item show <item.number> --json</code> 补全（若解析 <code>events[].data.ask.questions[]</code>，注意其 <code>recommended</code> 为 <b>0-based 索引</b>，与 <code>item.question.decisions[].replies[].recommended</code> 布尔字段区分映射）。

### 3.2 以 Owner 身份回写批复并推进状态（AC-04 / AC-05 核心锁定）

- <b>实机边界核验结论</b>：
  - 干净 Worker 进程下直接调用 <code>orca bot item comment</code> / <code>orca bot item set</code> 会被宿主拒绝（<code>code: "invalid_argument"</code>, <code>"Only a bot writes items, from one of its own chats"</code>）；<code>orca orchestration send</code> 会返回 <code>no_active_sender_terminal</code>。
  - <b>合规原则</b>：严禁伪造 <code>ORCA_SESSION_ID</code> / <code>ORCA_TERMINAL_HANDLE</code> 绕过权限检查，严禁直写 Orca 内部存储。
  - <b>锁定官方合规写回命令</b>：<code>orca agent send orca_session_id:<item.chat.id> <formattedText> --retry-request <submissionId> --json</code>（实测在干净进程下直接路由至目标 Bot 会话，以人类 Owner 身份入队投递并唤醒该 Bot，且原生支持 <code>--retry-request</code> 幂等防重发）。
- <b>3 步提交闭环协议</b>：
  1. <b>Step 1 — 提交前乐观锁核验（AC-05）</b>：
     - Worker 调用 <code>orca bot item show <input.itemNumber> --json</code> 获取实时快照。
     - 若 <code>item.status !== 'needs_you'</code> → 立即终止投递，抛出 <code>HostCallError(code: 'conflict')</code>（原因：该事项已在其他会话中处理或关闭，当前状态：<code><status></code>），并触发一次后台全量刷新推送。
     - 若 <code>item.version !== input.expectedVersion || currentAskEventId !== input.expectedAskEventId</code> → 立即终止投递，抛出 <code>HostCallError(code: 'conflict')</code>（原因：该事项已更新为新一轮提问，请查看最新问题后再批复），保留草稿并触发全量刷新推送。
  2. <b>Step 2 — 投递结构化 Owner 决策消息（AC-04）</b>：
     - 构造确定性、人机双读的 Owner 批复消息体（示例）：

```txt
[Needs You Inbox — Owner 批复 | Item #<number> (v<version>)]
标题：<item.title>
批复内容：<单选标签 / 多选拼接 / 分题 Q1..Qn 答案 / 自定义说明>

（由 Owner 通过 Needs You Inbox 提交。请记录本决策，并将 Item #<number> 状态从 needs-you 推进为 in-progress 或按流程继续处理。）
```

\- 调用 <code>orca agent send orca_session_id:<item.chat.id> <message> --retry-request <input.submissionId> --json</code>（超时 <code>15_000ms</code>）。<br />- <b>会话未加载自愈</b>：若首次返回 <code>error.code === 'agent_unknown'</code>（如 Orca 重启后该 Bot 会话标签未展开），自动执行一次 <code>orca bot chats open <item.chat.id> --bot <item.botId> --json</code> 后复用<b>同一个 </b><b><code>--retry-request <input.submissionId></code></b> 重试一次 <code>orca agent send</code>；若仍失败则映射为 <code>code: 'unavailable'</code> 返回给面板（不丢草稿）。<br />3. <b>Step 3 — 乐观移除与 Pending-Ack 防闪烁机制（AC-04 + 防抖动）</b>：<br />- 因为 Bot 收到聊天消息后需要数秒完成回合才把 Item 改为 <code>in_progress</code> / <code>done</code>，投递成功后 Worker 立即在 <code>storage:own</code> 写入 <code>repliedSnapshots[uid] = { version, askEventId, repliedAt, summary }</code>，立刻从可见待办列表移除该项、扣减底部状态栏计数并广播 <code>inbox.updated</code>。<br />- 后续轮询若仍读到该 Item 处于 <code>needs_you</code>：<br />- <b>同一 </b><b><code>(version, askEventId)</code></b><b> 且未超宽限期（</b><b><code>PENDING_ACK_TTL_MS = 120_000</code></b><b>）</b>：保持隐藏不闪烁、不计入待办红点；<br />- <b>已不再处于 </b><b><code>needs_you</code></b>：说明 Bot 已推进状态，立即清除 <code>repliedSnapshots[uid]</code>；<br />- <b><code>version</code></b><b> 或 </b><b><code>askEventId</code></b><b> 变化</b>：说明 Bot 发起了新一轮提问，立即清除抑制、重新展示卡片并触发新的桌面通知（<code>AC-02</code>）；<br />- <b>超过 </b><b><code>120s</code></b><b> 宽限期仍停留原版本 </b><b><code>needs_you</code></b>（例如 Bot 暂停或执行异常）：自动解除抑制重新浮现卡片，并在卡片顶部展示 <code>staleReplyWarning</code> 提示（「已于 2 分钟前发送批复但 Bot 尚未推进状态，可点击打开原会话核查或重新发送」），确保绝不静默丢单。

### 3.3 辅助命令：打开原会话与状态栏跳转

- <b>打开原会话（</b><b><code>inbox.openChat</code></b><b>）</b>：<code>orca bot chats open <chatId> --bot <botId> --focus --json</code>。
- <b>点击状态栏打开面板（</b><b><code>needsYouInbox.open</code></b><b>）</b>：首次通过 <code>orca plugin list --json</code> 定位 <code>panels</code> 含 <code>id === 'needs-you-inbox'</code> 的 <code>pluginKey</code> 并缓存，执行 <code>orca plugin open <pluginKey> --panel needs-you-inbox --json</code>（若无活跃工作区返回 <code>no_workspace</code> 则优雅返回可读提示文案，不抛未捕获异常）。

---

## 4. 数据模型、持久化存储与通信协议（<code>src/protocol.ts</code>）

### 4.1 核心领域模型

| 类型 / 字段 | 类型 | 必填 | 校验 / 约束 | 说明 |
| --- | --- | --- | --- | --- |
| <code>InboxItem.uid</code> | <code>string</code> | 是 | 非空 UUID | 事项全局唯一标识（跨重启稳定） |
| <code>InboxItem.number</code> | <code>number</code> | 是 | 正整数 | 本机事项编号（如 <code>#24</code>） |
| <code>InboxItem.botId</code> / <code>botName</code> | <code>string</code> | 是 | 非空 | 所属 Bot UUID 与展示名 |
| <code>InboxItem.chatId</code> | <code>string</code> | 是 | 非空 | 所属 Bot 会话 ID（投递目标） |
| <code>InboxItem.title</code> | <code>string</code> | 是 | 长度 >= 1 | 事项标题 |
| <code>InboxItem.context</code> | <code>string</code> | 是 | 可为空串 | 提问上下文（Markdown 渲染，超 320 字符可折叠） |
| <code>InboxItem.questions</code> | <code>InboxQuestion[]</code> | 是 | <code>0..N</code> 项 | <code>{ prompt: string; options: { label: string; detail?: string }[]; recommended?: number; multi?: boolean }</code> |
| <code>InboxItem.externalLinks</code> | <code>ExternalLink[]</code> | 是 | 仅允许 <code>http:</code> / <code>https:</code> | <code>{ label: string; url: string; kind: 'pr' \| 'issue' \| 'notion' \| 'url' }</code> |
| <code>InboxItem.version</code> | <code>number</code> | 是 | 正整数 | 乐观锁版本号 |
| <code>InboxItem.askEventId</code> | <code>string</code> | 是 | 非空 | 最新提问事件 ID（用于通知去重与版本冲突检测） |
| <code>InboxItem.askedAt</code> / <code>updatedAt</code> | <code>number</code> | 是 | Epoch ms | 用于 <code><RelativeTime></code> 展示等待时长与按 <code>updatedAt DESC</code> 排序 |
| <code>InboxItem.staleReplyWarning</code> | <code>string \| null</code> | 否 | — | Pending-Ack 超过 120s 未推进时展示的告警文案 |

### 4.2 <code>storage:own</code> 持久化键空间

| Storage Key | Schema | 容量上限 / 清理策略 | 用途 |
| --- | --- | --- | --- |
| <code>inbox.notifiedKeys.v1</code> | <code>Record<string, number></code>（<code>key = "${uid}:${askEventId}"</code>, <code>value = notifiedAtMs</code>） | 最多保留最近 <code>500</code> 条（按时间戳 LRU 裁剪） | <code>AC-02</code> 跨轮询与跨重启桌面通知去重 |
| <code>inbox.repliedSnapshots.v1</code> | <code>Record<string, { version: number; askEventId: string; repliedAt: number; summary: string }></code> | 离开 <code>needs_you</code> 或版本变更即删；最多保留 <code>100</code> 条 | <code>AC-04</code> 乐观移除防闪烁与超时兜底浮现 |
| <code>inbox.cachedSnapshot.v1</code> | <code>InboxSnapshot</code>（最近一次成功轮询快照） | 截断单条 <code>context</code> \<= 4096 字符 | Worker 重载冷启动秒开 + 轮询异常降级展示 + <code>panel.check.ts</code> 夹具种子 |

### 4.3 Panel ↔ Worker RPC 协议（<code>src/protocol.ts</code>）

```ts
export type InboxErrorCode =
  | 'conflict'        // 事项已处理、已关闭或已更新至新一轮提问
  | 'invalid_params'  // 空回复或非法入参
  | 'timeout'         // CLI 子进程超时
  | 'unavailable'     // Orca CLI 不可达或目标会话无法唤醒
  | 'action_failed'   // 其他 CLI 非零退出

export interface InboxSnapshot {
  items: InboxItem[]          // 已过滤 Pending-Ack 并按 updatedAt DESC 排序
  lastSyncedAt: number | null
  pollError: string | null    // 非空时面板展示非阻断告警横幅
  pollIntervalSeconds: number
  notificationsEnabled: boolean
}

export interface SubmitReplyInput {
  uid: string
  itemNumber: number
  botId: string
  chatId: string
  expectedVersion: number
  expectedAskEventId: string
  submissionId: string        // 面板单次提交生成的幂等键（--retry-request）
  answers: Array<{
    prompt: string
    selectedLabels: string[]
  }>
  customText?: string
}

declare module 'orca' {
  interface PluginRequests {
    'inbox.getState': { output: InboxSnapshot }
    'inbox.refresh': { output: InboxSnapshot }
    'inbox.submitReply': {
      input: SubmitReplyInput
      output: { ok: true; snapshot: InboxSnapshot }
    }
    'inbox.openChat': {
      input: { botId: string; chatId: string }
      output: { opened: boolean }
    }
  }
  interface PluginPanelEvents {
    'inbox.updated': InboxSnapshot
  }
}
```

---

## 5. 状态流转与 UI 五态矩阵（<code>ui: "components"</code> 精确映射）

### 5.1 底部状态栏状态迁移（AC-01）

| 条件 | <code>text</code> | <code>icon</code> | <code>tone</code> | <code>tooltip</code> |
| --- | --- | --- | --- | --- |
| 轮询正常且 <code>N = 0</code> | <code>Needs You: 0</code> | <code>bell</code> | <code>neutral</code> | <code>Needs You Inbox — No pending approvals</code> |
| 轮询正常且 <code>1 <= N <= 4</code> | <code>Needs You: <N></code> | <code>bell</code> | <code>warning</code> | <code>Pending (<N>): <去重 Bot 名称列表></code> |
| 轮询正常且 <code>N >= 5</code> | <code>Needs You: <N></code> | <code>bell</code> | <code>danger</code> | <code>Pending (<N>): <去重 Bot 名称列表></code> |
| 最近一次轮询异常（无缓存或有缓存） | <code>Needs You: !</code>（或 <code>Needs You: <N> (!)</code>） | <code>warning</code> | <code>danger</code> | <code>Poll failed: <简短错误原因>. Click to open & retry.</code> |

### 5.2 单张待确认卡片提交状态机（AC-04 / AC-05）

| 当前状态 | 触发事件 | 目标状态 | 副作用 / UI 表现 |
| --- | --- | --- | --- |
| <code>idle</code> | 点击单选选项 / 点击「提交已选」/ 点击「发送批复」/ <code>Textarea</code> 按 <code>Cmd+Enter</code> | <code>submitting</code> | 生成 <code>submissionId</code>，锁定本卡全部按钮、复选框与输入框，展示 <code><Spinner></code>；清除旧错误横幅 |
| <code>submitting</code> | Worker 返回 <code>{ ok: true, snapshot }</code> | <code>removed</code> | 清空本卡 <code>draftsByUid[uid]</code> 与多选态，按新 <code>snapshot</code> 立即移出列表并扣减状态栏计数 |
| <code>submitting</code> | Worker 抛错（<code>conflict</code> / <code>timeout</code> / <code>unavailable</code> / <code>action_failed</code>） | <code>error</code> | 解除锁定；<b>严格保留 </b><b><code>draftsByUid[uid]</code></b><b> 与已勾选状态不清空</b>；卡片内渲染 <code><Callout tone="danger"></code> 可读原因；自动触发刷新同步最新状态 |

### 5.3 UI 五态覆盖与 Orca <code>ui: "components"</code> 组件映射

| UI 状态 | 触发条件 | 渲染组件与交互要点 |
| --- | --- | --- |
| <b>Loading</b> | 面板首次挂载且 <code>snapshot === null</code> | 顶部 <code><Heading level={2}>Needs You Inbox</Heading></code>  • 禁用态刷新 <code><IconButton></code>；正文展示 2 张 <code><Card></code> 内嵌 <code><Skeleton shape="text" lines={3} /></code> |
| <b>Empty</b> | <code>snapshot !== null && items.length === 0 && !pollError</code> | <code><EmptyState icon="check" title="当前无待确认事项" description="所有本机 Bot 均未阻塞；后台每 N 秒自动巡检。" /></code>；底部状态栏保持 <code>neutral</code> 常驻 <code>Needs You: 0</code> |
| <b>Normal</b> | <code>items.length >= 1</code> | 顶部展示总数 <code><Badge tone="warning"></code> 与「立即刷新」<code><IconButton icon="refresh"></code>；卡片按 <code>updatedAt DESC</code> 排列：<code><Badge tone="accent">{botName}</Badge></code>  • <code>#number</code>  • <code><RelativeTime at={askedAt} format="duration" /></code>  • <code><Heading level={3}></code>  • <code><Markdown></code>（超 320 字收进 <code><Collapsible></code>）+ 外链 <code><Button variant="ghost" size="xs" icon="open-external"></code>（仅在 <code>onPress</code> 内调 <code>shell.openExternal</code>）+ 单选快捷 <code><Button></code>（推荐项 <code>variant="solid" tone="accent"</code>  • <code>★ 推荐</code> 并渲染 <code>detail</code>）/ 多选 <code><Checkbox></code>  • 统一 <code><Textarea></code> 与「发送批复」<code><Button></code>  • 「打开原会话」<code><Button variant="ghost"></code> |
| <b>Error</b> | <code>pollError !== null</code> 或单卡提交报错 | 轮询异常：顶部展示非阻断 <code><Callout tone="warning" title="轮询异常"></code> 与「重试」按钮，下方保留上次缓存卡片；提交异常：卡内展示 <code><Callout tone="danger"></code> 并完整保留草稿 |
| <b>No-Permission / Unavailable</b> | <code>capability_denied</code> / <code>consent_required</code> 或宿主无 <code>orca</code> CLI | <code><Callout tone="danger" title="权限未就绪或环境受限"></code> 提示用户在 Orca <code>Settings → Plugins</code> 确认已启用并批准 <code>Needs You Inbox</code> 权限（不崩溃、不静默） |

---

## 6. 非功能与安全约束

- <b>性能与防叠加</b>：
  - Worker 维护单飞锁 <code>inFlightPollPromise</code>，手动刷新与定时轮询并发触发时复用同一轮询，绝不产生子进程风暴；
  - <code>orca bot item list</code> 并发度上限 <code>4</code>，单 CLI 子进程超时 <code>10_000ms</code>（投递写回 <code>15_000ms</code>），单轮总预算 \<= <code>20_000ms</code>；
  - <code>orca bot item show</code> 按 <code>(uid, lastEventId)</code> 缓存命中复用，稳态轮询下对未变更事项实现 <b>0 次额外 </b><b><code>item show</code></b><b> 调用</b>；
  - <code>export function deactivate()</code> 必须清除轮询 <code>setTimeout</code> 并调用 <code>AbortController.abort()</code> 回收所有进行中的子进程，防止 <code>orca plugin test/check</code> 悬挂。
- <b>安全与脱敏</b>：
  - 所有子进程调用严格使用 <code>execFile</code> 参数数组，绝不拼接 shell 字符串；
  - <code>externalLinks</code> 仅允许 <code>http:</code> / <code>https:</code> URL，拒绝 <code>javascript:</code> / <code>file:</code> / <code>data:</code> 协议；
  - 公开仓库 <code>zhucl1006/orca-needs-you-inbox</code> 源码、单测夹具、<code>panel.check.ts</code> 场景及文档严禁出现私有项目 Key、私有仓库地址、Token 或真实隐私聊天内容；
  - Worker 日志（<code>orca.log</code>）仅记录 Bot 名、Item 编号、版本与错误码，<b>禁止打印用户自定义批复原文或提问正文</b>以保护隐私。
- <b>可测试性要求（面向 </b><b><code>AC-06</code></b><b>）</b>：
  - <code>src/worker.ts</code> 导出可注入 <code>CliRunner</code>（默认实现调用本机 <code>orca</code> CLI）的工厂/激活入口；
  - <code>src/panel.check.ts</code> 至少覆盖 <code>empty</code>、<code>pending</code>、<code>pollError</code> 三组无副作用种子场景（通过 <code>storage</code> 预置 <code>inbox.cachedSnapshot.v1</code> 并在测试/检查模式下跳过真实外部子进程，确保 <code>orca plugin check --json</code> 在任何 CI/本地环境下 100% 稳定快速通过）。

---

## 7. AC → 自动化测试验证矩阵（核心）

| AC-ID | 上游验收标准摘要 | 验证层级 | 测试文件与关键断言 |
| --- | --- | --- | --- |
| <b>AC-01</b> | 状态栏常驻轮询跨 Bot <code>needs-you</code>，<code>N>=1</code> 高亮、<code>N=0</code> 恢复 <code>neutral</code> 常驻 <code>0</code>、单次异常不崩进程 | Unit (<code>worker.test.ts</code>) + Check (<code>panel.check.ts</code>) + Manual | 1) Given 模拟 2 个 Bot 共 3 条 <code>needs_you</code> When Worker 执行轮询 Then <code>statusBar.update</code> 收到 <code>{ id: 'needs-you-count', text: 'Needs You: 3', tone: 'warning' }</code> 且 <code>tooltip</code> 含两 Bot 名；2) Given 全部清零 When 再次轮询 Then 收到 <code>{ text: 'Needs You: 0', tone: 'neutral', visible: undefined }</code>（不隐藏）；3) Given CLI 超时报错 When 轮询失败 Then Worker 不崩溃、<code>statusBar.update</code> 切至 <code>danger</code> 错误提示且保留下次轮询调度。 |
| <b>AC-02</b> | 新增或新一轮 <code>needs-you</code> 推送 macOS 桌面通知，按 <code>uid + askEventId</code> 持久化去重防重启轰炸 | Unit (<code>worker.test.ts</code>) | 1) Given <code>notificationsEnabled=true</code> 且存储去重表为空 When 轮询发现 <code>#108 (e402)</code> Then 调用 <code>notifications.show</code> 一次并写入 <code>inbox.notifiedKeys.v1['uid:e402']</code>；2) When 后续轮询或重启 Worker（保留 <code>storage</code>）再次读到 <code>#108 (e402)</code> Then <code>notifications.show</code> 调用次数为 <code>0</code>；3) When <code>#108</code> 升级为新一轮 <code>e415</code> Then 再次触发一次 <code>notifications.show</code>；4) Given <code>notificationsEnabled=false</code> Then 不触发通知。 |
| <b>AC-03</b> | 侧边栏按更新时间倒序展示卡片（Bot、标题编号、<code>context</code>/<code>prompt</code>、等待时长、外链 <code>shell.openExternal</code>、手动刷新与空态） | Unit (<code>panel.test.tsx</code>) + Check (<code>panel.check.ts</code>) | 1) Given 3 条不同 <code>updatedAt</code> 事项 When 挂载面板 Then 渲染顺序严格为 <code>updatedAt DESC</code>，每张卡片包含 Bot <code>Badge</code>、<code>#number</code>、<code>context</code>、<code>prompt</code> 与 <code>RelativeTime</code>；2) When 点击外链按钮 Then <code>shell.openExternal</code> 在用户手势下被调用且 <code>view.refusals</code> 为空；3) Given <code>items=[]</code> When 挂载 Then 渲染 <code>EmptyState</code>；4) When 点击刷新图标 Then 触发 <code>inbox.refresh</code>。 |
| <b>AC-04</b> | 单选 <code>--option</code>（含 <code>recommended</code> 与 <code>detail</code>）、多选 <code>--multi</code>、自定义文本批复、防重入锁、写回会话唤醒 Bot、乐观移除与计数扣减 | Unit (<code>worker.test.ts</code>  • <code>panel.test.tsx</code>) + Live E2E | 1) Given 单选含 <code>recommended: 0</code> 与 <code>detail</code> When 点击选项 Then 卡片控件在请求未决期间全部 <code>disabled</code> 且展示 <code>Spinner</code>，Worker 调用 <code>orca bot item show</code> 核验版本并调用 <code>orca agent send</code>（带 <code>--retry-request</code>），成功后事项立即移出列表、状态栏计数减 1、写入 <code>repliedSnapshots</code> 防下一轮轮询闪烁；2) Given <code>--multi</code> 事项 When 勾选 2 项并提交 Then 组合所选标签提交成功；3) Given 开放题 When 输入自定义文本并发送/按 <code>Cmd+Enter</code> Then 正确投递并清空草稿。 |
| <b>AC-05</b> | 并发状态变更（已回复/已关闭/版本升级）或 CLI 失败时展示明确错误、保留草稿、自动刷新同步最新态 | Unit (<code>worker.test.ts</code>  • <code>panel.test.tsx</code>) | 1) Given 卡片处于 <code>v2</code>，提交前 <code>item show</code> 返回 <code>status='in_progress'</code> 或 <code>version=3</code> When 用户点击提交 Then Worker 拒绝调用 <code>agent send</code> 并返回 <code>conflict</code> 错误；2) 面板渲染 <code>Callout(tone='danger')</code>，<b>断言输入框中已键入的自定义草稿原文 100% 保留未丢失</b>，且自动触发列表刷新同步最新快照；3) Given CLI 超时 Then 展示超时错误提示并保留草稿。 |
| <b>AC-06</b> | 设置项热更新免重启生效，且通过 <code>orca plugin validate/test/check --json</code> 全绿校验 | Unit (<code>worker.test.ts</code>) + CLI Toolchain | 1) Given Worker 运行中 When <code>settings</code> 将 <code>pollIntervalSeconds</code> 从 <code>15</code> 改为 <code>30</code> 或关闭 <code>notificationsEnabled</code> Then <code>settings.onDidChange</code> 触发即时重设定时器与通知策略（免重启）；2) 在仓库根目录执行 <code>orca plugin validate . --json</code>、<code>orca plugin test . --json</code>、<code>orca plugin check . --json</code> 与 <code>npx tsc -p .</code> 全部返回 <code>0</code>（零错误、零 refusal、零 warning）。 |

---

## 8. 假设与待确认项（Open Questions）

- <b>已采用工程假设（请主人在 Design Gate 一并确认）</b>：
  1. <b>Owner 写回机制</b>：鉴于实机核验干净 Worker 进程下 <code>orca bot item set/comment</code> 拒绝非 Bot 会话调用，采用官方公开的 <b><code>orca agent send</code></b><b>（带 </b><b><code>--retry-request</code></b><b>）+ 前置 </b><b><code>item show</code></b><b> 乐观锁校验 + </b><b><code>storage:own</code></b><b> 120 秒 Pending-Ack 防闪烁/超时浮现</b> 作为唯一合规闭环方案，绝不伪造 Bot 身份环境变量。
  2. <b>多选/单选与自定义文本组合行为</b>：单题单选卡片点击快捷按钮时，若用户已在下方自定义框输入补充说明，则将「选中项 + 补充说明」合并发送；多选（<code>--multi</code>）及多题卡片通过勾选/选择后点击「提交已选」一并发送。
  3. <b>多 Bot 异常容错</b>：若单轮轮询中仅部分 Bot 查询超时，保留其余成功 Bot 的结果并在状态栏/顶部横幅提示「部分 Bot 轮询失败」，不清空其他正常 Bot 的待办事项。
- <b>待确认阻塞项</b>：无高阻塞技术缺口；待主人评审本 Executable Spec 与上方可交互 HTML 原型后即可移交排期开发。

---

## 9. Spec 就绪门禁（DoR for Implementation）

- [x] 上游全部 <code>AC-01..AC-06</code> 均已 1:1 映射到具体测试层级与确定性断言
- [x] 干净 Worker 进程下本机 <code>orca</code> CLI 跨 Bot 读取与 Owner 写回契约已实机核验并锁定，无身份伪造或模糊字段
- [x] 底部状态栏状态机、卡片提交状态机、UI 五态矩阵及 <code>ui: "components"</code> 组件映射已完备
- [x] 关键异常（并发冲突保草稿、会话未加载自愈、Pending-Ack 防闪烁与超时浮现、轮询超时降级）已定义
- [x] 公开仓库脱敏红线与最小化 3 项权限边界已锁死，待主人 Design Gate 审批后移交 <code>项目经理</code> 排期开发
