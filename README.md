# Needs You Inbox

![Needs You Inbox Cover](./assets/cover.png)

**Needs You Inbox**（`zhucl1006.needs-you-inbox`）是一款面向多智能体协作场景的 Orca 插件。它自动汇聚本机所有 Orca Bot 待你拍板确认的审批与决策事项，提供底部状态栏实时计数、持久化去重桌面通知以及右侧栏一键批复面板，无需在多个 Bot 会话之间反复切换排查阻塞。

## 典型使用场景

- **多 Bot 并行流水线巡检**：当发版 Bot、测试 Bot、文档 Bot 同时在后台执行任务时，任何进入待确认（`needs_you`）状态的节点都会第一时间汇总到同一收件箱，即使 Bot 处于暂停态也不会遗漏。
- **低打扰后台值守**：专注编码时只需看一眼底部状态栏计数或等待新问题桌面通知，点击状态栏即可直达右侧审批卡片。
- **结构化决策快速批复**：在侧边栏直接点选推荐方案、勾选多项检查门禁，或补充一段自定义批复意见（支持 `Cmd+Enter` 快捷提交），一键将决策发回对应会话。

## 核心特性

- **单页三区同屏态势总览**：顶部单行态势栏实时展示 `🟠 N 待拍板 · 🔵 M 正在执行 · 🟢 K 已完成`（无 Tab），同屏依次呈现「待你拍板」、「正在执行」与「已完成」（聚合近 7 天内最多 20 条 `done`/`canceled` 链路按更新时间倒序，自动收拢上游遗留孤儿 `waiting` 旧单并隐藏纯闲置 Bot）。
- **真实 Bot 头图与全路径流式折行接力链**：通过独立按需内存缓存 RPC 渲染本机各 Bot 真实圆形头图（缺失头像或发起人优雅回退为角色/首字母徽章，头像 Base64 绝不进入轮询广播或持久化缓存），自动折行展示每一棒名称、`R2`/`R3` 返修轮次与四态角标（已完成 `✓` / 真运行动态旋转蓝框 / 静态等待 `⏳` / 待拍板琥珀高亮）。
- **点击联动节点检视器（Node Inspector）与安全 Markdown 排版**：卡片精简为「卡片头 ➔ 横向接力链 ➔ 选中节点内容检视区」三层结构；单击任一节点直接在下方切换查看该棒承接事项、真实产出结论（支持标题、加粗、列表、代码与白名单链接的 XSS 安全 Markdown 渲染）、专属子 `Worker` 执行舱（带 `[聚焦]` 按钮）与外链，仅点击检视区右上角 `[↗ 打开该会话]` 才精准跳转目标子会话。
- **实时捕获 Bot 主会话对话（`botHome` 活跃信号）**：当直接与任一 Bot 对话且其处于 `working` 状态时，`🔵 正在执行` 实时展示该在途执行链路或点亮对应在途节点。
- **局部数据源容错降级**：单数据源超时或失败仅顶部温和提示，保留已有待拍板与在途卡片交互不受影响。
- **跨 Bot 自动聚合与排序**：定期巡检本机全部 Bot 待确认与在途事项，按最新更新时间倒序排列，长上下文自动折叠展示。
- **底部状态栏实时指示器**：
  - `Needs You: 0`（中性态）：当前无阻塞与在途事项；若存在在途链路则显示 `Needs You: 0 · M 运行中`。
  - `Needs You: 1..4`（琥珀色预警） / `Needs You: >=5`（高优提醒）：提示待处理数量及对应 Bot 列表，点击直接打开右侧面板。
  - `Needs You: !` / `Needs You: N (!)`：轮询异常降级提示，保留最近一次可用缓存供核查重试。
- **去重桌面通知**：按问题事件标识持久化记录已通知状态，重启 Orca 或插件不会重复弹窗打扰；当同一事项产生新一轮提问时自动重新提醒。
- **一站式安全批复**：
  - 支持单选一键提交（高亮标记 `★ 推荐` 选项及说明）、多选复选框、多问题组合答复及纯文本回复。
  - 提交前自动执行乐观锁校验（核对事项状态、版本号与提问事件 ID），内置 120 秒确认缓冲防闪烁机制；若会话状态已变更，100% 保留当前已勾选内容与输入草稿。
  - 外部关联链接（如 PR / Issue）严格过滤为 `http:` 与 `https:` 协议，仅在用户主动点击时安全打开。
- **免重启热更新配置**：支持在设置页随时调整后台轮询间隔（`10s / 15s / 30s / 60s`）与桌面通知开关，保存后立即生效。

## 界面预览

### 1. 跨 Bot 聚合收件箱与单选快捷批复

![跨 Bot 聚合收件箱与单选快捷批复](./assets/screenshot-inbox-overview.png)

### 2. 多选决策勾选、补充说明合并提交与桌面通知

![多选决策勾选与桌面通知](./assets/screenshot-multi-reply.png)

### 3. 清零空状态与免重启热更新设置

![清零空状态与插件设置](./assets/screenshot-zero-inbox-settings.png)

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

由于插件包含后台巡检 Worker 与面板交互，首次安装时 CLI 会列出所需权限并返回确认指纹，核对无误后按终端提示附带 `--approve <fingerprint>` 重新执行即可完成安装与启用。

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
| `needsYouInbox.refresh` | `Refresh Needs You Inbox` | 立即执行一次跨 Bot 待确认事项手动巡检 |

### 插件设置（Settings → Plugins → Needs You Inbox）

| 配置键 | 类型 | 默认值 | 可选值 / 说明 |
| --- | --- | --- | --- |
| `pollIntervalSeconds` | `integer` | `15` | `10`、`15`、`30`、`60`（后台自动轮询间隔秒数，修改后立即热更新） |
| `notificationsEnabled` | `boolean` | `true` | 是否在新问题到达或提问更新时弹出桌面通知 |

## 最小权限说明（Capabilities）

本插件遵循最小权限原则，在 [orca-plugin.json](orca-plugin.json) 中仅声明以下 3 项宿主权限（执行模型为 `trusted-worker`）：

| 权限标识 | 用途说明 |
| --- | --- |
| `storage:own` | 仅在插件私有存储目录中持久化通知去重记录、批复缓冲快照（Pending-Ack）及最近一次收件箱缓存快照，不读写其他插件或工作区文件 |
| `settings:own` | 读取并实时监听本插件自身的 `pollIntervalSeconds` 与 `notificationsEnabled` 配置项 |
| `notifications:show` | 在检测到新的或更新的待确认问题时，发送带有插件名称标识的系统桌面通知 |

> 说明：后台 Worker 在 `trusted-worker` 进程中通过调用本机 `orca` CLI（关闭 Shell 解释器，`shell: false`）查询本机 Bot 待确认列表并向目标会话发送你的批复，不发起任何外部网络请求。

## 目录结构与本地开发验证

- [orca-plugin.json](orca-plugin.json)：Manifest v2 插件声明（元数据、视觉资产、`panel/index.html` 面板、状态栏项、命令、设置与最小权限）
- [src/protocol.ts](src/protocol.ts)：Worker 与面板之间的类型化 RPC 协议（含 `inbox.getBotAvatars`、`inbox.focusWorker`）与存储键定义
- [src/domain.ts](src/domain.ts)：纯函数领域逻辑（标题/分支单号提取、跨团队防串台、接力链与实时会话归并、孤儿单收拢、Pending-Ack 对账与状态栏映射）
- [src/cli.ts](src/cli.ts)：基于 `execFile` 的本机 `orca` CLI 调用封装与并发控制
- [src/worker.ts](src/worker.ts)：后台三区轮询调度、按需内存缓存头像缩略图 RPC、乐观锁校验、批复投递与配置热更新
- [panel/index.html](panel/index.html)、[panel/controller.mjs](panel/controller.mjs)、[panel/markdown.mjs](panel/markdown.mjs)、[panel/styles.css](panel/styles.css)：右侧栏零构建沙盒 HTML 三区态势面板、Node Inspector 联动检视器与 XSS 安全 Markdown 渲染
- [src/worker.test.ts](src/worker.test.ts)、[src/panel.test.ts](src/panel.test.ts)：单元与端到端自动化测试套件
- [.github/workflows/release.yml](.github/workflows/release.yml)：GitHub Actions 门禁校验与自动发版流水线（合入 `main` 且 `orca-plugin.json` 版本号尚未发版时自动创建 `v<version>` Tag 与 GitHub Release）

在仓库根目录执行以下命令完成本地校验与测试：

```sh
orca plugin types .
npx --yes --package=typescript@5.8.3 tsc --noEmit
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

本地加载调试：

```sh
orca plugin dev watch .
```

## License

MIT
