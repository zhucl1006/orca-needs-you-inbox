# Needs You Inbox

![Needs You Inbox Cover](./assets/cover.png)

**Needs You Inbox**（`zhucl1006.needs-you-inbox`）是面向多智能体并行研发场景的 **跨 Bot 协同指挥塔与统一审批收件箱**。它将本机所有 Orca Bot 的待拍板决策、在途推进链路与近期结案交付汇聚于同一侧边栏，告别在十几个会话与工作区之间反复切屏排查阻塞。

## 5 大核心差异化亮点

1. 🚦 **三区全生命周期同屏 + 跨 Bot 多级父子单自动合流**：粘性吸顶态势栏实时呈现 `🟠 待拍板 · 🔵 正在执行 · 🟢 已完成` 三态胶囊（点击自动展开并平滑滚动定位）；通过共享规范化业务单 URL（Notion 页面 ID / GitHub·GitLab·Jira·Linear PR 与 Issue）及 Handoff `fromChatId ➔ toChatId` 派生会话链，将上游无单号立项督办单与下游带单号执行单自动合流为唯一主链卡片，彻底消灭父子单分裂与补充说明引发的虚假 `R2` 倒退节点。
2. 🔗 **专属头图接力链 + 四态微章一眼识态势**：按需渲染本机各 Bot 真实圆形头图（Base64 绝不污染轮询广播与持久化存储），流式折行完整展示接力全链路与 `R2`/`R3` 真实返修轮次，并在横向胶囊上精准区分 **已结案交棒（`✓`）**、**上游挂起督办（`#Item ⏳`）**、**等待旗下子 Worker 执行（`⚙️ N` + 蓝色运行环）** 与 **Bot 本尊对话执行中（蓝色运行环）** 四种状态。
3. 🔍 **前线焦点锁定 + 点击节点就地检视委派关系与 `├─ / └─` 子 Worker 树**：卡片默认焦点严格锁定前线最活跃节点（`待拍板 > 活跃 Worker/working > in_progress > 最下游 waiting`），绝不因上游 `waiting` 单更新备注抢走焦点；点选上游 `⏳` 督办节点即刻展示「上下级委派关系：承接自 X ➔ 已委派给下游 Y」与 `Waits on` 条件，点选 `⚙️ N` 节点则以 `├─ / └─` 父子缩进树并列呈现全部运行中与已完成子 `Worker`（支持一键 `[聚焦]` 终端/工作区）。
4. 🔬 **跨三源任务链 Token 健康度诊断 + 全景归因动态防复发规则沉淀至 `AGENTS.md`（v0.7.1）**：零价格表与零金额换算，纯只读适配 **Antigravity（优先 `transcript.jsonl` 精确对账并过滤 `.db` `>100KB` 状态快照 Blob）/ Claude Code / Codex** 三类本地账单源（支持 `session_id` 去重、Home Chat 时间窗切片、自校验降级与 `v4` 伴生指纹增量缓存），在三区卡片呈现风险微章；点击即可懒加载 5 项核心指标、防裁切 5 要素通俗说明浮层、「复制优化 Prompt / 启动独立分析 Chat」，更内置 **独立居中模态弹窗「全景归因动态合成专属护栏 → 沉淀至目标项目根级 `AGENTS.md`」闭环**（基于缓存二分类 TTL 断层 vs 热命中率、突刺节点量级、超基线呼叫与 `>200k` 越界节点动态合成专属规则并分层呈现可选通用基线，支持自动推断关联仓库、UTF-8 回读校验一键复制、启动 Chat 智能整理合入、或经白名单软链防穿越 + `git status` 脏工作区校验 + 指纹去重 + `<=120` 行/`<=15` 条门禁的 Diff 预览原子直写）与顶栏 **「📦 导入最佳实践」** 模态弹窗入口。
5. ⚡ **顶栏 5s~60s 秒级热调频 + 乐观锁零冲突一键批复**：顶栏内置 `⏱ 5s / 10s / 15s / 30s / 60s` 刷新间隔快捷选择器，与 Orca 插件设置页免重启双向同步；批复内置 `orca bot item show` 乐观锁版本/事件校验、120 秒 Pending-Ack 防闪烁缓冲与冲突草稿 100% 保留保护。

## 功能细则

- **三区态势、节点级独立挂载与孤儿单自动归拢**：
  - `🟠 待你拍板`：跨 Bot（含暂停态 Bot）实时汇总所有 `needs_you` 决策事项，自动吸收同链路无单号上游督办单并去除提问正文中的重复上下文前缀。
  - `🔵 正在执行`：同一合并链路上每一棒 Bot 节点独立保留其自身 `#Item`、状态、`Waits on` 与名下全部 `WorkerPods[]`（1:1 去重融合 `worktree ps` 运行态 Worker 与 `item.links[kind="dispatch"]` 已完成子 Worker 摘要），同时捕获 `botHome` 直接对话信号。
  - `🟢 已完成`：聚合近 7 天内最多 20 条 `done` / `canceled` 链路按更新时间倒序归档，并在下游结案且无真运行节点时自动收拢上游遗留孤儿 `waiting` 旧单。
- **跨团队与泛链接严格防串台**：单号提取仅扫描单行结构化标题与分支名，严禁从长正文误提取举例单号；URL 合流仅识别精确业务单实体（排除泛域名、仓库根路径、代码文件 `/blob/`、Notion 数据库视图 `?v=` 及跨 `TaskID` 共享伞状链接）；Home 会话与异单会话严格截断。
- **底部状态栏实时指示器**：
  - `Needs You: 0`（中性态）：无阻塞与在途事项；存在在途链路时显示 `Needs You: 0 · M 运行中`。
  - `Needs You: 1..4`（琥珀色预警） / `Needs You: >=5`（高优提醒）：提示待处理数量及对应 Bot 名单，点击直接打开右侧面板。
  - `Needs You: !` / `Needs You: N (!)`：轮询异常降级提示，保留最近一次可用缓存供核查重试。
- **持久化去重桌面通知**：按 `(uid, askEventId)` 记录已通知状态，重启 Orca 或插件不重复弹窗打扰；同一事项产生新一轮提问时自动重新提醒。
- **一站式安全批复**：支持 `★ 推荐` 单选一键提交、多选复选框、多问题组合答复及 `Cmd/Ctrl + Enter` 补充说明合并发送；外部链接严格限制为 `http:` / `https:` 白名单协议。

## 界面预览

### 1. 三区全生命周期同屏态势、串行头图接力链与一键推荐批复

![三区全生命周期同屏态势与串行接力链](./assets/screenshot-inbox-overview.png)

### 2. 点击中间接力节点就地检视交付详情、多选门禁勾选与去重桌面通知

![点击中间节点就地检视详情与多选批复](./assets/screenshot-multi-reply.png)

### 3. 分区独立持久化折叠、顶栏 5s~60s 秒级热调频与插件设置双向同步

![分区折叠与顶栏秒级热调频双向同步](./assets/screenshot-zero-inbox-settings.png)

## 安装指南

要求宿主版本：**Orca `>= 1.4.248`**。支持以下三种安装方式：

### 方式一：Orca 插件目录搜索安装（推荐）

1. 打开 Orca，进入 **Settings → Plugins**（确保已开启插件系统）。
2. 在社区插件目录（Orca Community Plugins）中搜索 **`Needs You Inbox`** 或 **`zhucl1006.needs-you-inbox`**。
3. 点击 **Install**，核对插件请求的权限说明并确认授权后即可启用。

### 方式二：Orca CLI 安装

在终端执行以下命令从插件目录安装：

```sh
orca plugin install zhucl1006.needs-you-inbox
```

首次安装时 CLI 会列出所需权限并返回确认指纹，核对无误后按终端提示附带 `--approve <fingerprint>` 重新执行即可完成安装与启用。

### 方式三：GitHub 仓库 URL 安装

可通过仓库地址 `https://github.com/zhucl1006/orca-needs-you-inbox` 直接安装：

- **图形界面**：在 **Settings → Plugins** 中选择从 URL 安装，粘贴 `https://github.com/zhucl1006/orca-needs-you-inbox`。
- **命令行**：

```sh
orca plugin install https://github.com/zhucl1006/orca-needs-you-inbox
```

### 版本升级

已安装插件可通过以下命令同步至最新发布版本：

```sh
orca plugin update zhucl1006.needs-you-inbox
```

## 命令与设置项

### 命令面板（Command Palette）

| 命令 ID | 标题 | 说明 |
| --- | --- | --- |
| `needsYouInbox.open` | `Open Needs You Inbox` | 在右侧边栏打开收件箱面板并触发后台同步 |
| `needsYouInbox.refresh` | `Refresh Needs You Inbox` | 立即执行一次跨 Bot 态势手动巡检 |

### 插件设置（Settings → Plugins → Needs You Inbox）

| 配置键 | 类型 | 默认值 | 可选值 / 说明 |
| --- | --- | --- | --- |
| `pollIntervalSeconds` | `integer` | `15` | `5`、`10`、`15`、`30`、`60`（后台自动轮询间隔秒数；支持面板顶栏 `⏱` 选择器与设置页免重启双向热更新） |
| `notificationsEnabled` | `boolean` | `true` | 是否在新问题到达或提问更新时弹出桌面通知 |

## 最小权限说明（Capabilities）

本插件遵循最小权限原则，在 [orca-plugin.json](orca-plugin.json) 中仅声明以下 3 项宿主权限（执行模型为 `trusted-worker`）：

| 权限标识 | 用途说明 |
| --- | --- |
| `storage:own` | 仅在插件私有存储目录中持久化通知去重记录、Pending-Ack 批复缓冲、分区折叠偏好及最近一次收件箱缓存快照，不读写其他插件或工作区文件 |
| `settings:own` | 读取、写入并实时监听本插件自身的 `pollIntervalSeconds` 与 `notificationsEnabled` 配置项，实现面板顶栏与设置页双向同步 |
| `notifications:show` | 在检测到新的或更新的待确认问题时，发送带有插件名称标识的系统桌面通知 |

> 说明：后台 Worker 在 `trusted-worker` 进程中通过调用本机 `orca` CLI（关闭 Shell 解释器，`shell: false`）查询本机 Bot 状态并向目标会话发送你的批复，不发起任何外部网络请求。

## 目录结构与本地开发验证

- [orca-plugin.json](orca-plugin.json)：Manifest v2 插件声明（元数据、视觉资产、`panel/index.html` 面板、状态栏项、命令、设置与最小权限）
- [src/protocol.ts](src/protocol.ts)：Worker 与面板之间的类型化 RPC 协议（含 `inbox.getBotAvatars`、`inbox.focusWorker`、`inbox.setPollInterval`）与存储键定义
- [src/domain.ts](src/domain.ts)：纯函数领域逻辑（标题/分支单号提取、跨团队防串台、接力链与实时会话归并、孤儿单收拢、提问上下文前缀去重、Pending-Ack 对账与状态栏映射）
- [src/token-diagnostics.ts](src/token-diagnostics.ts)：三源只读 Token 健康度采集、自校验降级、去重切片、`mtimeMs + size` 增量缓存与懒加载优化 Prompt 组装
- [src/cli.ts](src/cli.ts)：基于 `execFile` 的本机 `orca` CLI 调用封装与并发控制
- [src/worker.ts](src/worker.ts)：后台三区轮询调度、按需内存缓存头像缩略图 RPC、双向轮询间隔热更新、乐观锁校验、批复投递与回查恢复
- [panel/index.html](panel/index.html)、[panel/app.mjs](panel/app.mjs)、[panel/controller.mjs](panel/controller.mjs)、[panel/markdown.mjs](panel/markdown.mjs)、[panel/styles.css](panel/styles.css)：右侧栏零构建沙盒 HTML 三区态势面板、粘性吸顶胶囊直达导航、顶栏调频、独立持久化折叠、Node Inspector 联动检视器与 XSS 安全 Markdown 渲染
- [src/worker.test.ts](src/worker.test.ts)、[src/panel.test.ts](src/panel.test.ts)：单元与端到端自动化测试套件
- [.github/workflows/release.yml](.github/workflows/release.yml)：GitHub Actions 门禁校验与自动发版流水线（合入 `main` 且 `orca-plugin.json` 版本号尚未发版时自动创建 `v<version>` Tag 与 GitHub Release）

在仓库根目录执行以下命令完成本地校验与测试：

```sh
orca plugin types .
npx --yes --package=typescript@5.8.3 tsc --noEmit
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin release-entry . --json
```

本地加载调试：

```sh
orca plugin dev watch .
```

## License

MIT
