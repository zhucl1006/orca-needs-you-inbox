# Needs You Inbox 功能与选择器地图（Feature Map）

供 Builder 前置自验证与 QA 回归核对核心交互入口、DOM 选择器与 RPC 契约。

## 1. 宿主贡献点与全局入口
| 入口 | 标识 / 选择器 | 对应处理器 / 契约 |
| --- | --- | --- |
| 沙盒面板 | `needs-you-inbox` (`panel/index.html`) | `inbox.getState` / `inbox.updated` |
| 状态栏徽章 | `needs-you-count` | `computeStatusBarState`（含远端 `Bot (Server)` 提示） |
| 打开面板命令 | `needsYouInbox.open` | `orca.panels.open('needs-you-inbox')` |
| 立即刷新命令 | `needsYouInbox.refresh` | `inbox.refresh` → `pollOnce()` |

## 2. 四区态势面板与核心交互选择器
| 功能模块 | 关键 DOM 选择器 / 属性 | 预期行为与 RPC |
| --- | --- | --- |
| 顶栏吸顶直达与调频 | `[data-action="jump-zone"]`（含 `data-zone="needs"` / `"active"` / `"waiting"` / `"completed"`）、`[data-action="set-poll-interval"]` | 平滑定位（目标分区已折叠时自动展开）至对应分区；热更新 `5s~60s` 轮询间隔（`inbox.setPollInterval`） |
| 四区容器与折叠面板 | `#zone-needs`、`#zone-active`、`#zone-waiting`、`#zone-completed`；`#zone-cards-needs`、`#zone-cards-active`、`#zone-cards-waiting`、`#zone-cards-completed`；`[data-action="toggle-zone"][data-zone="waiting"]` | 分别渲染待拍板（`.card-needs`）、正在执行（`.card-active`）、等待中（`.card-waiting`，纯静态等待链路独立成区，支持折叠持久化 `inbox.collapsedZones.v1`）、最近完成（`.card-completed`） |
| 远端服务器标识 | `.server-badge`、`.node-server-tag`、`.inspector-server-tag` | 仅当 Bot 携带 `server: { name, on }` 时在四区卡片头、接力节点与检视器渲染 `🌐 <server.name>`；本机 Bot 零额外标签 |
| 接力链节点切换 | `.relay-node[data-action="select-node"]` | 切换下方 `.node-inspector` 检视棒次，不跳转离开收件箱且保留全部未提交草稿 |
| 打开节点会话 | `.open-chat-btn[data-action="open-chat"]`（远端含 `data-environment`） | 调用 `inbox.openChat` → `orca bot chats open <chatId> --bot <botId> --focus`（远端自动附带 `--environment <server.on>`） |
| Worker 聚焦与降级 | `[data-action="focus-worker"]`、`[data-action="open-worker-coordinator"]` | 活跃 Worker 直达终端/Worktree；已结束或已清理 Worker 打开所属非 Home 协调会话（远端自动透传 `data-environment`） |
| 历史子 Worker 折叠 | `[data-action="toggle-worker-pods"][data-worker-scope-key]` | 节点下已结束子 Worker `> 2` 条时在树首行折叠较早历史并提示失败数；支持展开/收起、跨区保持展开态与焦点保留 |
| 审批表单与一键批复 | `[data-action="quick-reply"]`、`textarea[data-draft-uid]`、`[data-action="submit-reply"]` | 调用 `inbox.submitReply`（`bot item show` 乐观锁 + `agent send` 投递 + `bot chats open` 唤醒 + `agent read` 对账，远端全程透传 `--environment <server.on>`） |
| Token 诊断与规则沉淀 | `[data-action="toggle-token-drawer"]`、`[data-action="open-agents-md-modal"]` | 懒加载 `inbox.getTokenDiagnosis`，支持一键拉起优化会话与 `AGENTS.md` Diff 预览原子直写 |

## 3. 确定性自验证命令
在仓库根目录运行单条聚合硬门禁：
```bash
orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit && orca plugin validate . --json && orca plugin test . --json && orca plugin check . --json && orca plugin release-entry . --json
```
