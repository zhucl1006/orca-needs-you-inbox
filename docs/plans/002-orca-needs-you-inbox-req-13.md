# 三区同屏态势、真实 Bot 头像渲染与链路数据准确性升级实施计划

> **执行方式：** 使用 `project-workflow` 按任务顺序与 TDD（`RED → GREEN → REFACTOR`）执行本计划。

**Plan ID：** `002-orca-needs-you-inbox-req-13`  
**创建时间：** 2026-12-14  
**最后更新：** 2026-12-14 20:25  
**当前状态：** 已完成  
**负责人：** Developer  
**目标：** 将 `Needs You Inbox` 升级至 `v0.3.0`，在不新增任何宿主权限的前提下迁移至沙盒 HTML 面板以支持各 Bot 真实头像按需渲染、三区同屏态势（新增 `🟢 已完成`）与节点联动检视器（Node Inspector），并根治跨团队单号串台、`botHome` 活跃会话漏显及静态 `waiting` 假转圈/孤儿单滞留三大缺陷。  
**架构摘要：** 保持 `orca-plugin.json` 的 `execution: "trusted-worker"` 与 3 项最小权限（`storage:own`、`settings:own`、`notifications:show`）100% 不变，将面板入口切换为 `panel/index.html`（原生 ES Module + `--orca-*` 主题变量，零构建步骤）；在 `src/worker.ts` 新增独立按需 `inbox.getBotAvatars` RPC（基于 `mtimeMs` 内存缓存缩略图 Base64，绝不进入轮询广播快照与持久化存储）；在 `src/domain.ts` 扩展三区归并纯函数、节点级产出/归属模型与严格标题/分支单号边界校验。  
**技术栈：** TypeScript、Node.js（`node:fs/promises`、`node:child_process.execFile`）、Orca Sandboxed HTML Frame API（`window.orca`）、`orca/testing`。

---

## 0. 状态管理

### 0.1 整体进度

- [x] 阶段 A：需求分析完成
- [x] 阶段 B：实施计划完成
- [x] 阶段 C：开发与自测完成
- [x] 阶段 D：集成验证完成
- [x] 阶段 E：文档与交付完成

**完成度：** 5/5（100%）

### 0.2 任务状态总览

| 任务ID | 任务名称 | 执行模式 | 并行组 | 依赖任务 | 状态 | 负责人 | 开始时间 | 完成时间 | 阻塞原因 | 验证证据 |
|---|---|---|---|---|---|---|---|---|---|---|
| T01 | 升级 `src/protocol.ts` 三区快照、节点检视字段与 `inbox.getBotAvatars` 契约 | 串行 | - | 无 | 已完成 | Developer | 2026-12-14 19:45 | 2026-12-14 19:49 | 无 | `orca plugin types .` & `tsc --noEmit` 通过 |
| T02 | 修复 `src/domain.ts` 三大底层缺陷并实现三区归并（含孤儿单归拢与节点产出映射） | 串行 | - | T01 | 已完成 | Developer | 2026-12-14 19:49 | 2026-12-14 20:01 | 无 | `src/worker.test.ts` 三大缺陷回归与多轮同会话防误亮单测全绿 |
| T03 | 在 `src/worker.ts` 接入 `done/canceled` 聚合、`botHome` 会话拉取与 `inbox.getBotAvatars` 缓存 RPC | 串行 | - | T02 | 已完成 | Developer | 2026-12-14 20:01 | 2026-12-14 20:09 | 无 | `src/worker.test.ts` 21/21 通过，快照与缓存零 Base64 头像 |
| T04 | 实现 `panel/` 沙盒 HTML 三区面板、头像按需加载、Node Inspector 联动与 XSS 安全 Markdown 渲染并清理旧 TSX 死代码 | 串行 | - | T03 | 已完成 | Developer | 2026-12-14 20:09 | 2026-12-14 20:19 | 无 | `src/panel.test.ts` 4/4 与 `tsc --noEmit`（含 `checkJs`）0 错误 |
| T05 | 升版 `0.3.0`、同步文档与护栏、执行全量门禁与 `orca plugin shot` 实机截图验收 | 串行 | - | T04 | 已完成 | Developer | 2026-12-14 20:19 | 2026-12-14 20:25 | 无 | `validate` / `test` (25/25) / `check` / `shot` 全绿，`AGENTS.md` (≤120 行) 已同步 |

**状态定义：** 待开始 / 进行中 / 阻塞 / 已完成 / 已取消  
**更新规则：** 任务状态每次变化都必须同步更新本表和“执行记录”。

### 0.3 执行记录

| 时间 | 任务ID | 变更 | 操作人 | 备注 |
|---|---|---|---|---|
| 2026-12-14 20:25 | T05 | 完成实机截图核验、细节打磨与全量门禁闭环 | Developer | 通过 `orca plugin shot` 实机检验发现并修复 `ORCA:ITEMS` 系统信封清洗、嵌套方括号链接渲染及同 `chatId` 多轮返修仅末尾轮点亮三项真实数据细节，卸载临时 dev 插件并完成文档与脱敏自检 |
| 2026-12-14 20:19 | T01-T04 | 完成协议、领域层三大缺陷修复、头像缓存 RPC 与沙盒 HTML 三区面板 | Developer | 25/25 单元与集成测试全绿，`tsc --noEmit`（开启 `checkJs`）0 错误，删除旧 TSX 死代码 |
| 2026-12-14 19:42 | INIT | 初始化计划 | Developer | 完成 `origin/main` 基线核验、本机真实 CLI JSON 字段与 `sips` 缩略图验证，制定 T01-T05 串行 TDD 计划 |

---

## 1. 需求分析

### 1.1 需求摘要

**业务背景：**
- `v0.2.0` 的 `ui: "components"` 声明式面板中 `<Image>` 仅允许引用插件包内静态资源，无法加载用户本机各 Bot 真实头像（公开仓库亦严禁打包私人头像）。
- 实测暴露三项数据准确性问题：① 从消息/描述长正文提取 `[TaskKey]` 导致举例词引发跨单/跨团队串台；② `botHome === true` 一刀切过滤导致用户直接与 Bot 对话执行时在途列表漏显；③ 静态 `waiting` 假转圈、误用 `description` 截断源码当等待说明，且下游已结案时上游遗留孤儿 `waiting` 单据滞留在途列表。
- 卡片底部折叠“展开每棒记录”与中间截断摘要层信息重复杂乱，缺少近期已完成（`🟢 已完成`）同屏回溯与点击横向节点直接检视该棒产出的交互。

**核心目标：**
- 零权限膨胀切换至 `panel/index.html` 沙盒 HTML 面板 + 按需 `inbox.getBotAvatars` RPC，渲染各 Bot 真实头像（缺失或 `你` 节点优雅回退徽章），严禁头像 Base64 进入轮询广播或本地缓存。
- 单页三区同屏展示：`🟠 待你拍板`、`🔵 正在执行`、`🟢 已完成`（近 7 天内最多 20 条倒序），顶部单行态势栏实时展示三区计数与刷新按钮。
- 卡片精简为「卡片头 ➔ 横向自动折行串行接力链 ➔ 选中节点内容检视区（Node Inspector）」三层结构，单击节点联动切换内容（再次单击收起），仅点检视区右上角 `[↗ 打开该会话]` 才跳会话。
- 根治三大 `domain.ts` 数据缺陷，将插件版本升至 `0.3.0` 并通过全量类型、测试、校验与实机截图门禁。

**范围内（In Scope）：**
- [x] `orca-plugin.json` 面板入口切换为 `panel/index.html`，版本升至 `"0.3.0"`，保持 `trusted-worker` 与 3 项最小权限不变
- [x] `inbox.getBotAvatars` Worker RPC（扫描本机 `~/.orca/bots/*/bot.json` 与 `avatar.png`，`mtimeMs` 内存缓存 + 缩略图降级容错）
- [x] 单页三区同屏态势栏与 `🟢 已完成` 分区（近 7 天、上限 20 条、按更新时间倒序）
- [x] 横向自动折行头像接力链 + Node Inspector 点击联动检视器 + XSS 安全 Markdown 渲染 + 审批草稿零丢失与防重入锁
- [x] `extractTaskKey` 仅扫结构化标题与分支名 + 跨团队前缀与异单会话截断防串台
- [x] `botHome === true` 且 `agent.state === 'working'` 实时执行信号点亮与独立在途链路生成
- [x] 真运行（`working` / `running` Worker）与静态 `waiting` 严格区分、`waitingNote` 仅读 `rawItem.wait`、下游结案自动归拢上游孤儿 `waiting` 旧单
- [x] 清理废弃 `src/panel.tsx` / `src/panel.check.ts`，迁移并扩充自动化测试套件

**范围外（Out of Scope）：**
- [ ] 不绘制树状分叉拓扑图或交叉回环折线
- [ ] 绝不将本机私人 Bot 头像打包提交进公开仓库
- [ ] 不扩大宿主权限（不申请额外文件系统/网络/工作区宿主权限）
- [ ] 验证截图输出至仓库外临时目录，严禁提交进 Git 仓库
- [ ] 本单不向 `stablyai/orca-community-plugins` 提社区目录 PR

### 1.2 用户路径与核心交互

| 步骤 | 角色 | 操作 | 系统响应 | 验证点 |
|---|---|---|---|---|
| 1 | Owner | 打开侧边栏 Needs You Inbox | 顶部展示 `🟠 N 待拍板 · 🔵 M 正在执行 · 🟢 K 已完成` + 刷新按钮；面板按需拉取 1 次未知 `botId` 头像并渲染三区卡片 | AC-01, AC-02 |
| 2 | Owner | 在卡片中单击横向接力链上任一节点 | 不跳走当前屏幕；下方 Node Inspector 切换为该棒头像、名称、第 X 棒状态、时间、`[↗ 打开该会话]`、承接摘要、Markdown 产出结论、专属子 Worker 舱与外链；再次单击同一节点收起 | AC-03 |
| 3 | Owner | 在 `🟠 待你拍板` 卡片回看上游节点后点回末尾待拍板节点并批复 | 检视区恢复审批问题、快捷选项与原草稿/勾选状态；提交过程具备同步防重入锁与乐观锁冲突草稿保留 | AC-03 |
| 4 | Owner | 直接在某 Bot 主会话发起对话（`agent.state === 'working'`） | `🔵 正在执行` 实时出现 `[你] ➔ [🔄 Bot]`（或点亮对应在途链路节点为旋转高亮态），检视区展示当前提问摘要 | AC-04 |
| 5 | Owner | 查看静态 `waiting` 任务及下游已 `done` 的多棒任务 | 静态 `waiting` 仅显示 `⏳` 与真实 `rawItem.wait.text`（不假转圈、不截断 `description`）；下游结案且无真运行节点时整链自动归拢至 `🟢 已完成` | AC-05 |

### 1.3 验收标准（AC）草案

| AC-ID | 可测试条目 | 验证方式（自动/手动） | 对应测试 | 状态 |
|---|---|---|---|---|
| AC-01 | 顶部单行三区态势栏（无 Tab）+ `🟠 待你拍板` / `🔵 正在执行` / `🟢 已完成`（近 7 天 ≤20 条倒序），纯闲置 Bot 隐藏 | 自动 + 实机截图 | `src/worker.test.ts`, `src/panel.test.ts`, `orca plugin shot` | 已验证 |
| AC-02 | 接力链节点展示真实 Bot 头图 + 名称 + 四态角标（`✓` / 真运行旋转蓝框 / `⏳` / 待拍板琥珀高亮），缺失头像或 `你` 回退徽章，头像绝不进 `InboxSnapshot` 或 `storage` | 自动 + 实机截图 | `src/worker.test.ts`, `src/panel.test.ts`, `orca plugin shot` | 已验证 |
| AC-03 | 移除“展开每棒记录”与杂乱中间层，统一三层卡片与 Node Inspector 点击联动/收起、各区默认选中节点、右上角 `[↗ 打开该会话]` 独立触发跳会话、安全 Markdown 排版与每棒专属 Worker/外链 | 自动 + 实机截图 | `src/panel.test.ts`, `orca plugin shot` | 已验证 |
| AC-04 | `botHome === true` 且 `agent.state === 'working'` 实时点亮已有链路或生成 `[你] ➔ [🔄 Bot]` 在途链路，不作为子 `WorkerPod` 吸附 | 自动 + 实机截图 | `src/worker.test.ts`, `orca plugin shot` | 已验证 |
| AC-05 | 仅真 `working` / `running` Worker 显示旋转动画；静态 `waiting` 显示 `⏳` 且 `waitingNote` 仅读 `rawItem.wait`；下游已结案链路自动收拢孤儿 `waiting` 单至 `🟢 已完成` | 自动 | `src/worker.test.ts`, `src/panel.test.ts` | 已验证 |
| AC-06 | `extractTaskKey` 仅扫结构化标题与分支名（禁扫 `body`/`description`/`context`/`prompt`），无直接非 Home 会话传递禁止跨前缀混拼，上游异单严格截断 | 自动 + 实机截图 | `src/worker.test.ts`, `orca plugin shot` | 已验证 |
| AC-07 | `orca-plugin.json` 升版 `"0.3.0"` 且权限零膨胀；通过 `tsc --noEmit`、`validate`、`test`、`check` 及 `orca plugin shot` | 自动 | 四项 CLI 门禁 + `tsc` + `shot` | 已验证 |

### 1.4 Code Review Graph 影响分析

**仓库与图谱状态：**

| 项目 | 结果 | 证据/命令 |
|---|---|---|
| 仓库根目录 | 当前 worktree 根目录 | `git rev-parse --show-toplevel` |
| CLI 状态 | 不可用（本机 CommandLineTools SDK 编译 `watchdog` C 扩展失败） | `uvx code-review-graph repos` |
| 注册状态 | 未知（CLI 构建受阻） | 同上 |
| 图谱新鲜度 | 不可用 | 记录一次限制并降级为源码与测试交叉分析 |
| MCP 状态 | 未暴露 | 当前会话 MCP 列表不含 `code-review-graph` |
| 分析路径 | 降级源码分析（全量源码审阅 + CLI `--json` 实机契约比对 + TypeScript 编译器检查） | 全仓 `src/`、`orca-plugin.json`、`.github/workflows/release.yml` |

**影响矩阵：**

| 影响类型 | 模块/契约 | 影响说明 | 证据来源 | 风险等级 |
|---|---|---|---|---|
| 公共契约 | `src/protocol.ts` | 新增 `CompletedPipelineItem`、`completedPipelines`、`GetBotAvatarsInput/Result`、扩展 `RelayNode` 检视字段与 `RelayNodeVisualState` | 源码审阅 | 中 |
| 领域层 | `src/domain.ts` | 修正全部 `extractTaskKey` 调用点、增加跨前缀防串台与会话截断、新增 `extractBotHomeWorkingSignals`、三区归并及孤儿 `waiting` 收拢 | 源码 + 真实 CLI 输出核对 | 高 |
| 后台 Worker | `src/worker.ts` | `bot item list` 纳入 `done,canceled`（兼顾 >100 条开放项兜底）、Phase 2 纳入活跃 `botHome` 与近期完结链路 Bot、新增 `inbox.getBotAvatars` 内存缓存 handler | 源码 + 真实 CLI 校验 | 高 |
| UI 面板 | `orca-plugin.json`, `panel/*`, 删除 `src/panel.tsx` & `src/panel.check.ts` | 切换为 `panel/index.html` + 模块化 JS/CSS，实现三区 UI、头像按需拉取、Node Inspector、安全 Markdown 与草稿保护 | 官方 `panel` 模板与 `validate`/`check` 原型验证 | 高 |
| 持久化 | `STORAGE_KEY_CACHED` | 向后兼容新增 `completedPipelines` 字段裁剪，严禁写入头像 Base64 | `parseStoredSnapshot` / `truncateSnapshotForCache` | 低 |
| CI 流水线 | `.github/workflows/release.yml`, `tsconfig.json` | CI 依次运行 `orca plugin types`、`tsc --noEmit`、`validate`、`test`、`check`，合入 `main` 后按 `"version": "0.3.0"` 自动发布 `v0.3.0` | `.github/workflows/release.yml` | 中 |

**源码与测试交叉验证：**
- [x] 已用本机真实 `orca` CLI 核实 `--status needs-you,in-progress,waiting,done,canceled`、`rawItem.wait`（`{ text, at }` 对象结构）、`rawItem.closeNote`（字符串）、`botHome` Agent 字段与 `sips -Z 96` 缩略图耗时（~24ms，体积从 448KB 降至 21KB）
- [x] 已用原型目录核实 `execution: "trusted-worker"` + `"entry": "panel/index.html"` + 3 项原权限完全通过 `orca plugin validate` 与 `orca plugin check`
- [x] 图谱降级未替代类型检查、单测、契约校验或实机渲染检查

**验证矩阵：**

| 风险/影响 | 验证动作 | 命令/测试 | 通过条件 |
|---|---|---|---|
| 头像体积撑爆 IPC 或污染缓存 | 单元/集成测试 | `orca plugin test . --json` | `STORAGE_KEY_CACHED` 与 `inbox.updated` 不含 `data:image/`；`mtimeMs` 不变命中缓存；未知 `botId` 仅拉取 1 次 |
| 跨团队单号串台与正文误提取 | 单元测试 | `orca plugin test . --json` | `body`/`description`/`context`/`prompt` 含 `[TEAMB-4289]` 不被提取；异前缀无会话边绝不混拼，上游异单严格截断 |
| HTML 面板 XSS 与输入焦点丢失 | 面板控制器与安全渲染单测 | `orca plugin test . --json` | `<script>`、`<img onerror>`、`javascript:` 100% 转义/拦截；草稿输入与冲突保留零丢失 |
| CI 门禁与实机渲染兼容性 | 静态检查 + CLI 门禁 + 截图 | `npx tsc --noEmit && orca plugin validate . --json && orca plugin test . --json && orca plugin check . --json && orca plugin shot` | 全部退出码 0，明暗主题实机截图渲染正常、无报错、无横向滚动条 |

**降级说明：** `code-review-graph` CLI 因本机 macOS SDK 编译 `watchdog` 失败不可用；已对全仓仅有的 8 个源码/配置文件执行 100% 逐行交叉审阅与本机 CLI 原型验证。

### 1.5 风险与应对

| 风险ID | 风险描述 | 影响 | 概率 | 是否阻塞开发 | 前置处理任务 | 应对策略 | 责任人 |
|---|---|---|---|---|---|---|---|
| R-01 | 本机 `avatar.png` 原图约 450KB/张，全量原图传输体积过大 | 高 | 高 | 否 | 已前置验证 | Worker 侧按 `mtimeMs` 内存缓存，macOS 下对 >32KB 图片调用 `sips -Z 96` 生成 ~20KB 缩略图，失败优雅回退原图（≤2MB），绝不进轮询快照与 `storage` | Developer |
| R-02 | 单 Bot 历史 `done` 项超过 100 条时可能挤占较早的开放项分页 | 中 | 低 | 否 | T03 | 首页拉取全状态 100 条最新变更；仅当 `nextCursor` 非空时追加开放状态分页补齐，常见场景零额外 CLI 开销 | Developer |
| R-03 | 无头像 Bot 若面板未记录“已查询但无头像”，每次轮询广播会重复请求 `getBotAvatars` | 中 | 高 | 否 | T04 | 面板维护 `knownAvatarBotIds` 集合，凡已请求过的 `botId`（无论有无头像）均不再重复触发 RPC | Developer |
| R-04 | 沙盒 HTML 面板动态拼接 Markdown 存在 XSS 风险或轮询重绘打断打字 | 高 | 中 | 否 | T04 | 先 HTML 转义再渲染受控语法并经 `sanitizeUrl` 过滤链接；草稿 `input` 事件局部更新按钮禁用态，后台广播保持焦点与光标位置 | Developer |

### 1.6 隐含需求检查清单

- [x] 权限与角色控制（保持 3 项最小权限零膨胀）
- [x] 空状态（三区均为 0 且无 `pollError` 时显示“全员待命”空态）
- [x] 错误状态与重试策略（权限异常、轮询失败、局部降级、批复冲突保留草稿）
- [x] 性能目标（20 秒轮询总预算、闲置 Bot 不拉 `bot chats`、头像按需单次拉取 + `mtimeMs` 缓存）
- [x] 兼容性（支持 Orca 明暗双主题 `--orca-*` 变量与 `html.light`/`html.dark`，旧版缓存快照缺 `completedPipelines` 平滑兜底为 `[]`）
- [x] 可观测性（日志仅记录单号/错误码，严禁打印用户批复正文或本机隐私路径）
- [x] 安全性（`execFile` `shell: false`、`sanitizeExternalUrl` 仅放行 `http/https`、HTML 严格转义防 XSS、仓库零私人数据）

### 1.7 方案对比与选型结论

**方案 A（推荐）：`panel/index.html` 原生模块化 ES Module + `trusted-worker` 按需 `inbox.getBotAvatars` RPC + 节点级富数据归并**
- 优点：零构建步骤、零外部 npm 运行时依赖、100% 保持既有 3 项权限；`panel/*.js` 同时被浏览器直接加载、`tsc --noEmit` 静态检查与 `orca plugin test` 直接导入测试；每棒产出与归属 Worker 在纯函数领域层一次性算清。
- 缺点：需自行编写轻量安全的 Markdown 渲染与状态控制器（约 300 行，无框架包袱）。

**方案 B：保留 `ui: "components"` 并放弃真实头像仅画文字徽章**
- 优点：改动小。
- 缺点：直接违反 AC-02 真实 Bot 头像硬性要求（`<Image>` 拒绝 `data:` URI）。

**最终选型：** A  
**选型理由：** 完全满足宿主沙盒安全模型、最小权限红线、零构建复杂度与 AC-01 ~ AC-07 全部交互要求。

### 1.8 待确认问题

- 无未决阻塞问题（按裁剪版直写计划模式直接执行）。

---

## 2. 实施计划

### 2.1 执行编排策略

#### Subagent 适用性判断

**是否建议使用 subagent：** 否  
**不建议使用 subagent 的原因：**
- 当前处于受控 Worker 执行环境，工作流指令明确要求由当前 Worker 独立闭环全部任务（不派生子代理），且 `protocol.ts → domain.ts → worker.ts → panel/*` 存在紧密串行类型契约依赖。

#### 串行 / 并行执行图

| 执行组 | 任务 | 模式 | 前置条件 | 合并点 | 完成后进入 |
|---|---|---|---|---|---|
| G1 | T01 → T02 → T03 → T04 → T05 | 串行 | Git 基线基于最新 `origin/main` | - | Draft PR 交付 |

#### 阶段门禁

| Gate | 阶段 | 进入条件 | 通过条件 | 未通过处理 |
|---|---|---|---|---|
| Gate-1 | 契约与领域层 | T01-T02 完成 | 领域层新增回归单测（三大缺陷 + 三区归并 + 节点字段）全绿 | 回到 `src/domain.ts` 修复 |
| Gate-2 | Worker 集成 | T03 完成 | `src/worker.test.ts` 全量通过（含头像缓存、不进快照、三区轮询） | 回到 `src/worker.ts` 修复 |
| Gate-3 | HTML 面板与清理 | T04 完成 | 旧 `src/panel.tsx` / `src/panel.check.ts` 已删除，`src/panel.test.ts` 全绿 | 回到 `panel/*` 修复 |
| Gate-4 | 交付门禁 | T05 完成 | `tsc --noEmit`、`validate`、`test`、`check`、`shot` 全过且 `git status` 干净脱敏 | 补齐修复后再开 Draft PR |

#### 文件与模块写入边界

| 范围类型 | 路径/模块 | 适用任务 | 说明 |
|---|---|---|---|
| 允许修改 | `src/protocol.ts`, `src/domain.ts`, `src/worker.ts`, `src/worker.test.ts`, `orca-plugin.json`, `tsconfig.json`, `AGENTS.md`, `README.md`, `docs/README.md` | T01-T05 | 核心协议、领域逻辑、Worker、配置与文档 |
| 允许新增 | `panel/index.html`, `panel/styles.css`, `panel/markdown.mjs`, `panel/controller.mjs`, `panel/app.mjs`, `src/panel.test.ts`, `docs/plans/002-orca-needs-you-inbox-req-13.md` | T04-T05 | 沙盒 HTML 面板模块、测试与计划文档 |
| 允许删除 | `src/panel.tsx`, `src/panel.check.ts`, `src/panel.test.tsx` | T04 | 迁移至 HTML 面板后清理废弃声明式组件死代码 |
| 只读参考 | `.github/workflows/release.yml`, `src/cli.ts`, `docs/plans/001-dual-zone-chain-tracking.md` | 全部 | CI 门禁契约与 CLI 执行器保持稳定 |
| 禁止修改 | `.orca/**`（除 `orca plugin types .` 自动生成外）、`assets/*.png`（严禁混入私人头像） | 全部 | 宿主生成目录与公开静态资源边界 |

### 2.2 实施顺序与里程碑

| 里程碑 | 目标 | 入口条件 | 完成条件 |
|---|---|---|---|
| M1 | 三区协议与领域层三大 Bug 根治 | 计划就绪 | T01-T02 单测与类型检查通过 |
| M2 | Worker 三区轮询与按需头像缓存 RPC | M1 完成 | T03 Worker 集成测试全绿 |
| M3 | 沙盒 HTML 三区面板与 Node Inspector 落地 | M2 完成 | T04 面板单测、XSS 测试与死代码清理完成 |
| M4 | `v0.3.0` 全量门禁与实机截图取证 | M3 完成 | T05 全部门禁零错误并创建 Draft PR |

---

### 2.3 任务拆解

### T01 升级 `src/protocol.ts` 三区快照、节点检视字段与 `inbox.getBotAvatars` 契约

**状态：** 已完成  
**负责人：** Developer  
**优先级：** P0  
**预估耗时：** 3 分钟  
**执行模式：** 串行  
**并行组：** -  
**依赖任务：** 无  
**合并点：** 无  
**是否可委派给 subagent：** 否  
**建议 subagent 类型：** 不适用  
**开始时间：** 2026-12-14 19:45  
**完成时间：** 2026-12-14 19:49  
**阻塞原因：** 无  
**完成证据：** `orca plugin types .` & `tsc --noEmit` 通过  

**任务目标：**
- 在 `src/protocol.ts` 定义 `CompletedPipelineStatus`（`'done' | 'canceled'`）、`CompletedPipelineItem`、`InboxSnapshot.completedPipelines`、保留窗口常量（`COMPLETED_RETENTION_MS = 7d`、`MAX_COMPLETED_PIPELINES = 20`）、细化后的 `RelayNodeVisualState`（`'completed' | 'working' | 'waiting' | 'waiting_owner' | 'canceled'`）、`RelayNode` 检视字段（`assignmentSummary`、`outputMarkdown`、`waitingNote`、`workerPods`）以及 `inbox.getBotAvatars` 请求/响应类型。

**涉及文件：**
- 创建：无
- 修改：`src/protocol.ts`
- 测试：`src/worker.test.ts`
- 只读参考：`src/domain.ts`, `src/worker.ts`
- 禁止修改：`.github/workflows/release.yml`

#### RED / GREEN / REFACTOR
- [x] 在 `src/worker.test.ts` 增加针对新三区契约与 `inbox.getBotAvatars` 类型及快照字段的断言（RED）
- [x] 更新 `src/protocol.ts` 完成类型与常量定义（GREEN）
- [x] 检查向后兼容默认值与缓存上限常量命名清晰度（REFACTOR）

---

### T02 修复 `src/domain.ts` 三大底层缺陷并实现三区归并（含孤儿单归拢与节点产出映射）

**状态：** 已完成  
**负责人：** Developer  
**优先级：** P0  
**预估耗时：** 5 分钟  
**执行模式：** 串行  
**并行组：** -  
**依赖任务：** T01  
**合并点：** Gate-1  
**是否可委派给 subagent：** 否  
**建议 subagent 类型：** 不适用  
**开始时间：** 2026-12-14 19:49  
**完成时间：** 2026-12-14 20:01  
**阻塞原因：** 无  
**完成证据：** `src/worker.test.ts` 三大缺陷回归与多轮同会话防误亮单测全绿  

**任务目标：**
- 修复缺陷 1：`extractTaskKey` 仅接受结构化标题字段与分支名解析（严禁扫 `body`、`description`、`context`、`prompt`），在 `collectChainEvents` 与 `matchPodsForTask` 中实施 Home 会话隔离、跨任务前缀防串台与上游异单严格截断。
- 修复缺陷 2：新增 `extractBotHomeWorkingSignals` 提取 `botHome === true` 且 `agent.state === 'working'` 的实时会话信号，点亮匹配链路节点为 `working` 或生成 `[你] ➔ [🔄 Bot]` 独立在途链路，且绝不作为子 `WorkerPod` 吸附。
- 修复缺陷 3 与三区归并：仅真 `working` 或挂载 `running` WorkerPod 的节点赋 `visualState: 'working'`；纯静态 `waiting` 赋 `visualState: 'waiting'` 且 `waitingNote` 仅读 `rawItem.wait`；下游已进入 `done`/`canceled` 且无真运行/待拍板项时自动收拢上游孤儿 `waiting` 单至 `completedPipelines`（近 7 天最多 20 条倒序）；为每棒 `RelayNode` 填充 `assignmentSummary`、`outputMarkdown`、`waitingNote` 与归属 `workerPods`。

**涉及文件：**
- 创建：无
- 修改：`src/domain.ts`
- 测试：`src/worker.test.ts`
- 只读参考：`src/protocol.ts`
- 禁止修改：`src/cli.ts`

#### RED / GREEN / REFACTOR
- [x] 在 `src/worker.test.ts` 先行编写覆盖三大缺陷（正文 `[TEAMB-4289]` 串台、`botHome` working 漏显、静态 `waiting` 假转圈与 `rawItem.wait` 读取、孤儿 `waiting` 归拢至 `completedPipelines`、每棒产出与专属 Worker 归属）的失败单测（RED）
- [x] 在 `src/domain.ts` 实现最小纯净领域函数并跑通单测（GREEN）
- [x] 整理缓存裁剪 `truncateSnapshotForCache`（支持 `completedPipelines` 与 `outputMarkdown` 段落安全裁剪）并回归全量领域测试（REFACTOR）

---

### T03 在 `src/worker.ts` 接入 `done/canceled` 聚合、`botHome` 会话拉取与 `inbox.getBotAvatars` 缓存 RPC

**状态：** 已完成  
**负责人：** Developer  
**优先级：** P0  
**预估耗时：** 5 分钟  
**执行模式：** 串行  
**并行组：** -  
**依赖任务：** T02  
**合并点：** Gate-2  
**是否可委派给 subagent：** 否  
**建议 subagent 类型：** 不适用  
**开始时间：** 2026-12-14 20:01  
**完成时间：** 2026-12-14 20:09  
**阻塞原因：** 无  
**完成证据：** `src/worker.test.ts` 21/21 通过，快照与缓存零 Base64 头像  

**任务目标：**
- 扩展 `src/worker.ts` 第一阶段拉取 `needs-you,in-progress,waiting,done,canceled`（当单页满 100 条存在 `nextCursor` 时补拉开放状态分页防止开放项漏检），修正 Phase 2 预检 `extractTaskKey` 不扫 `description` 且不因共享 Home 会话串台，按需为活跃/活跃 `botHome`/近期已完成链路关联 Bot 拉取 `bot chats --all`（纯闲置 Bot 仍 0 次拉取）。
- 新增 `inbox.getBotAvatars` RPC：扫描 `botsRootDir`（默认 `~/.orca/bots`）下 `*/bot.json` 与 `avatar.png`，按 `mtimeMs` + `size` 在 Worker 内存缓存 `data:image/png;base64,...`（支持可选 `botIds` 过滤与大图轻量缩略图降级），确保 `InboxSnapshot` 与 `STORAGE_KEY_CACHED` 零头像数据污染。

**涉及文件：**
- 创建：无
- 修改：`src/worker.ts`
- 测试：`src/worker.test.ts`
- 只读参考：`src/protocol.ts`, `src/domain.ts`, `src/cli.ts`
- 禁止修改：`.github/workflows/release.yml`

#### RED / GREEN / REFACTOR
- [x] 在 `src/worker.test.ts` 新增 `inbox.getBotAvatars`（临时目录 `bot.json` + `avatar.png`、`botIds` 过滤、`mtimeMs` 缓存命中与失效更新、缺失头像容错、快照与存储零 `data:image/` 断言）及三区端到端轮询测试（RED）
- [x] 在 `src/worker.ts` 实现 `inbox.getBotAvatars` 与三区轮询聚合（GREEN）
- [x] 复核部分 Bot 失败时的 `completedPipelines` 保留逻辑与日志脱敏，回归 `src/worker.test.ts`（REFACTOR）

---

### T04 实现 `panel/` 沙盒 HTML 三区面板、头像按需加载、Node Inspector 联动与 XSS 安全 Markdown 渲染并清理旧 TSX 死代码

**状态：** 已完成  
**负责人：** Developer  
**优先级：** P0  
**预估耗时：** 5 分钟  
**执行模式：** 串行  
**并行组：** -  
**依赖任务：** T03  
**合并点：** Gate-3  
**是否可委派给 subagent：** 否  
**建议 subagent 类型：** 不适用  
**开始时间：** 2026-12-14 20:09  
**完成时间：** 2026-12-14 20:19  
**阻塞原因：** 无  
**完成证据：** `src/panel.test.ts` 4/4 与 `tsc --noEmit`（含 `checkJs`）0 错误  

**任务目标：**
- 创建 `panel/index.html`、`panel/styles.css`、`panel/markdown.mjs`、`panel/controller.mjs`、`panel/app.mjs`：
  - 顶部单行三区态势栏（`🟠 N 待拍板 · 🔵 M 正在执行 · 🟢 K 已完成` + 刷新按钮）与三区卡片列表；
  - 按需单次调用 `inbox.getBotAvatars`（维护 `knownAvatarBotIds` 防无头像 Bot 重复轮询），展示真实头像或首字母/角色圆形徽章及四态角标；
  - 三层卡片与 Node Inspector 点击切换/收起联动（各区默认选中对应节点，右上角独立 `[↗ 打开该会话]` 按钮，彻底移除“展开每棒记录”与旧 4 行截断层）；
  - XSS 安全 Markdown 排版渲染、每棒专属 Worker 执行舱 `[聚焦]` 与安全外链、审批表单双端防重入锁与草稿 100% 保留。
- 更新 `orca-plugin.json`（`"entry": "panel/index.html"`）与 `tsconfig.json`（纳入 `panel` JS 类型检查），删除废弃 `src/panel.tsx`、`src/panel.check.ts`、`src/panel.test.tsx`，新增完整 `src/panel.test.ts`。

**涉及文件：**
- 创建：`panel/index.html`, `panel/styles.css`, `panel/markdown.mjs`, `panel/controller.mjs`, `panel/app.mjs`, `src/panel.test.ts`
- 修改：`orca-plugin.json`, `tsconfig.json`
- 删除：`src/panel.tsx`, `src/panel.check.ts`, `src/panel.test.tsx`
- 测试：`src/panel.test.ts`
- 只读参考：`src/protocol.ts`, `src/domain.ts`

#### RED / GREEN / REFACTOR
- [x] 编写 `src/panel.test.ts` 覆盖三区渲染、头像按需单次拉取与回退、Node Inspector 节点切换/收起与 `openChat` 解耦、安全 Markdown 防 XSS、审批草稿保留与防重入锁，确认初始失败（RED）
- [x] 实现 `panel/*` 模块、切换 `orca-plugin.json` 并清理旧 `src/panel.tsx` / `src/panel.check.ts`（GREEN）
- [x] 开启 `tsconfig.json` 对 `panel/` 的静态检查并消除全部类型与样式边界问题（REFACTOR）

---

### T05 升版 `0.3.0`、同步文档与护栏、执行全量门禁与 `orca plugin shot` 实机截图验收

**状态：** 已完成  
**负责人：** Developer  
**优先级：** P0  
**预估耗时：** 4 分钟  
**执行模式：** 串行  
**并行组：** -  
**依赖任务：** T04  
**合并点：** Gate-4  
**是否可委派给 subagent：** 否  
**建议 subagent 类型：** 不适用  
**开始时间：** 2026-12-14 20:19  
**完成时间：** 2026-12-14 20:25  
**阻塞原因：** 无  
**完成证据：** `validate` / `test` (25/25) / `check` / `shot` 全绿，`AGENTS.md` (≤120 行) 已同步  

**任务目标：**
- 确认 `orca-plugin.json` `"version": "0.3.0"` 与 3 项最小权限。
- 同步更新 `AGENTS.md`、`docs/README.md`、`README.md` 反映 `v0.3.0` 沙盒 HTML 面板架构、按需头像 RPC 与新增防复发护栏。
- 跑通 `orca plugin types .`、`npx tsc --noEmit`、`orca plugin validate . --json`、`orca plugin test . --json`、`orca plugin check . --json`。
- 通过 `orca plugin dev load` + `orca plugin shot` 输出实机明暗主题截图至 `/tmp/req13-shots/` 并读取核验画面质量，随后恢复干净开发环境并执行全仓脱敏扫描。

**涉及文件：**
- 创建：无（截图仅存 `/tmp/req13-shots/`，不入库）
- 修改：`orca-plugin.json`, `AGENTS.md`, `docs/README.md`, `README.md`, `docs/plans/002-orca-needs-you-inbox-req-13.md`
- 测试：`src/worker.test.ts`, `src/panel.test.ts`
- 只读参考：`.github/workflows/release.yml`

#### RED / GREEN / REFACTOR
- [x] 编写/运行版本与清单契约校验及全仓脱敏扫描检查（RED/Check）
- [x] 完成版本升级、文档同步、全量门禁与 `orca plugin shot` 实机渲染验证（GREEN）
- [x] 复查 `git diff origin/main` 与 `blast-radius` 影响证明，更新本计划全部任务状态至“已完成”（REFACTOR）

---

## 3. 验证与交付

### 3.1 验证清单

- [x] 所有任务状态已闭环（无遗漏）
- [x] AC-01 ~ AC-07 状态全部为“已验证”
- [x] 单元与集成测试全部通过
- [x] XSS 转义、外链白名单、头像不进快照/缓存、跨团队防串台已验证
- [x] 全仓脱敏检查通过，零私人路径/头像/敏感名称污染

### 3.2 验证命令

```bash
orca plugin types .
npx --yes --package=typescript@5.8.3 tsc --noEmit
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
mkdir -p /tmp/req13-shots
orca plugin shot . --panel needs-you-inbox --width 380 --out /tmp/req13-shots/panel-default.png --json
```

### 3.3 交付说明

- 交付范围：见任务总览 T01-T05，完成后推送分支并创建 Draft PR（不转 Ready、不 Merge）。

---

## 4. 决策与复盘

### 4.1 关键决策

| 日期 | 决策 | 原因 | 影响 |
|---|---|---|---|
| 2026-12-14 | 采用 `panel/index.html` + 原生 ES Module + `trusted-worker` `inbox.getBotAvatars` 按需缩略图缓存 | 突破 `ui: "components"` `<Image>` 禁止 `data:` URI 的宿主限制，同时保持 3 项最小权限零膨胀、零构建依赖与 256KiB 广播限额安全 | `orca-plugin.json`, `src/worker.ts`, `panel/*` |
| 2026-12-14 | 在 `RelayNode` 上直接建模每棒 `assignmentSummary`、`outputMarkdown`、`waitingNote` 与专属 `workerPods` | 让 Node Inspector 拥有单一事实来源，消除 UI 层跨数组猜测拼接与 160 字截断破坏 Markdown 结构的根因 | `src/protocol.ts`, `src/domain.ts`, `panel/controller.mjs` |
