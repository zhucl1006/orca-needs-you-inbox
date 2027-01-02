# Needs You Inbox

![Needs You Inbox Cover](./assets/cover.png)

**Needs You Inbox**（`zhucl1006.needs-you-inbox`）是面向 Orca 多智能体并行研发场景的 **跨 Bot 协同指挥塔、统一审批收件箱与执行链 Token 治理面板**（原生支持 **macOS & Windows**）。它将本机与已配对远端 Orca 服务器上所有 Bot 的待拍板决策、在途推进接力链、Token 健康度归因与项目级防复发护栏沉淀汇聚于同一侧边栏，告别在十几个会话与工作区之间反复切屏排查阻塞。

| 核心能力支柱 | 关键价值速览（截至 `v0.8.1`） |
| --- | --- |
| **1. Needs You 聚合收件箱** | 本机与已配对远端服务器 Bot 统一巡检（`🌐` 环境徽章与 `--environment` 自动透传）、跨级父子单自动合流、`🟠 待拍板 · 🔵 正在执行 · 🟢 已完成` 三区同屏、四态微章头图接力链、就地检视上下级委派与 `├─ / └─` 子 Worker 树（含聚焦反馈，卡片专注审批零 Token 噪音）、乐观锁零冲突批复与 `5s~60s` 免重启热调频 |
| **2. 执行链 Token 全景归因诊断** | 纯只读零锁适配 **Antigravity / Claude Code / Codex** 三源本地账单（零价格表/零金额换算），支持顶栏 KPI（整链合计与 `cacheRead` 缓存命中）点击释义、异常优先全景面板（健康项与分 Bot 去重明细默认折叠、同名异 `botId` 隔离、断层单行紧凑化）、角色动态呼叫基线、热轮次缓存与 `5m` TTL 二分类、`>200k` 越界与 Top 突刺定位及一键独立会话分析 |
| **3. 动态归因规则沉淀至 `AGENTS.md`** | 基于执行链真实命中的 5 维病灶动态合成专属祈使句护栏，支持跨平台 UTF-8 校验复制、拉起独立 Chat 智能合入，或经白名单软链校验 + `git status` 脏工作区确认 + 双层指纹去重 + `<=120` 行 / `<=15` 条门禁的 **安全 Diff 预览原子直写** |
| **4. macOS & Windows 跨平台支持** | Windows 真实 `orca` CLI 精准解析（规避同名 Electron 桌面版 `orca.exe`）、剥离 `ELECTRON_RUN_AS_NODE`、`windowsHide: true` 无弹窗静默运行、双平台 UTF-8 剪贴板回读校验及 `60s~120s` 自适应预算支撑 **70+ 多 Bot** 稳定巡检 |

---

## 四大核心能力详解

### 1. 🚦 Needs You 聚合收件箱与三区全生命周期协同

- **三区同屏态势与顶栏秒级调频**：
  - 粘性吸顶态势栏实时呈现 `🟠 待拍板 · 🔵 正在执行 · 🟢 已完成` 三态胶囊（点击自动展开目标分区并平滑滚动定位，各分区折叠偏好独立持久化）。
  - 顶栏内置 `⏱ 5s / 10s / 15s / 30s / 60s` 刷新间隔快捷选择器，与 Orca 插件设置页免重启双向同步。
  - `🟠 待拍板` 汇总本机全部（含暂停态）Bot 的 `needs_you` 决策事项并自动去除提问正文中的重复上下文前缀；`🔵 正在执行` 保留每一棒 Bot 独立的 `#Item`、`Waits on` 与名下运行中/已完成 `WorkerPods[]`（同时捕获 `botHome` 直接对话信号）；`🟢 已完成` 倒序归档近 7 天内最多 20 条结案链路，并在下游结案且无真运行节点时自动归拢上游遗留孤儿 `waiting` 旧单。
- **跨 Bot 多级父子单自动合流与严格防串台**：
  - 通过共享规范化精确业务单 URL（Notion 页面 ID / GitHub·GitLab·Jira·Linear PR 与 Issue，自动排除泛域名、仓库根路径、代码文件 `/blob/`、Notion 数据库视图 `?v=` 及跨单伞状链接）及 Handoff `fromChatId ➔ toChatId` 派生会话链，将上游无单号立项督办单与下游带单号执行单自动合流为唯一主链卡片，消除父子单分裂与补充说明引发的虚假 `R2` 倒退节点。
  - 单号提取仅扫描单行结构化标题与分支名，严禁从长正文误提取举例单号；跨任务键聚合项对具有强归属证据的子 Worker 执行舱自动融合防重并保留实时分支标签，Home 泛会话与无强归属异单严格隔离截断。
- **专属头图接力链、四态微章与就地节点检视（Node Inspector）**：
  - 按需内存缓存渲染本机各 Bot 真实圆形头图（Base64 绝不污染轮询广播与持久化存储），流式折行全量展示接力链路与 `R2` / `R3` 返修轮次。
  - 横向胶囊精准区分 **已结案交棒（`✓`）**、**上游挂起督办（`#Item ⏳`）**、**等待旗下子 Worker 执行（`⚙️ N` + 蓝色运行环）** 与 **Bot 本尊对话执行中（蓝色运行环）** 四种状态。
  - 默认焦点严格锁定前线最活跃节点（`待拍板 > 活跃 Worker/working > in_progress > 最下游 waiting`），节点卡片移出本棒 Token 展示以专注审批与执行上下文；点选 `#Item ⏳` 节点原地展示「上下级委派关系：承接自 X ➔ 已委派给下游 Y」与 `Waits on` 等待条件，点选 `⚙️ N` 节点以 `├─ / └─` 父子缩进树并列展示运行中与已完成子 Worker（运行中 Worker 一键 `[聚焦]` 优先尝试 `terminal switch` 直达活跃句柄并自动降级激活 Worktree，已结束或 Worktree 已清理的 Worker 自动降级打开有效协调会话或展示原因提示，并提供按钮级 loading 与视口悬浮 Toast 即时结果反馈），仅点击 `[↗ 打开该会话]` 才跳转对应会话。
- **乐观锁安全批复、草稿零丢失与去重桌面通知**：
  - 支持 `★ 推荐` 单选一键提交、多选复选框、多问题组合答复及 `Cmd/Ctrl + Enter` 补充说明合并发送；所有外链严格经 `http:` / `https:` 白名单校验与 HTML 转义。
  - 提交前经 `orca bot item show` 校验事项仍处于 `needs_you` 且 `version` / `askEventId` 未发生漂移，投递成功后启用 120 秒 Pending-Ack 缓冲防止轮询闪烁；切换节点检视、开关抽屉/弹窗或提交遇版本冲突/超时时，100% 保留已勾选选项与文本草稿。
  - 按 `(uid, askEventId)` 持久化去重桌面通知（重启不重弹，新提问自动提醒），并在底部状态栏实时更新 `Needs You: 0` / `Needs You: 0 · M 运行中` / `Needs You: N` / `Needs You: !` 指示器。

### 2. 🔬 执行链 Token 全景归因诊断（三源纯只读 · 零价格表）

- **跨三源纯只读零锁账单解析**：全程不包含任何厂商价格表与货币金额换算，统一以只读零锁方式适配本机三类 Agent 账单源：
  - **Antigravity**：优先读取 `transcript.jsonl` 精确对账，自动跳过 `.db` 中无精确 Usage 的 `>100KB` 状态快照 Blob；二进制/协议帧区分合法缺省与损坏截断，任一步损坏整会话立即自校验降级为 `estimated`。
  - **Claude Code**：按 `message.id` 取流式末块，杜绝流式分块导致的 Token 翻倍累加。
  - **Codex**：从 `input_tokens` 中扣减 `cached_input_tokens`，防止缓存输入重复计费统计。
- **防串台切片与 `v4` 伴生指纹增量缓存**：支持 `session_id` 全局去重、复用 `Home Chat` 时的 Turn 感知互斥时间窗切片，以及覆盖 `.db-wal` 伴生日志的 `mtimeMs + size` 内容指纹缓存；常规轮询期仅计算轻量微章签名，绝不全量扫描 `journal_items` 或将重明细塞入主快照。
- **单会话角色动态基线与缓存二分类**：
  - **动态呼叫基线**：按单会话角色区分呼叫阈值（常规节点 `<=25` 次、实测/QA 验证类节点 `<=40` 次），逐节点取最差等级触发微章，避免多棒正常接力被整链累加误报高频呼叫。
  - **热轮次缓存命中率与 `5m` TTL 二分类**：主口径自动剔除各会话首呼冷启动，并以 `300,000 ms`（5 分钟）间隔区分 **TTL 自然过期断层** 与 **热执行前缀击穿**。
  - **节点级越界与突刺归因**：逐节点定位 `>200k` 长上下文阶梯越界轮次与 Top 突刺工具调用。
- **异常优先全景面板、顶栏 KPI 点击释义与分 Bot 去重折叠明细**：点击卡片风险微章即可懒加载视觉降噪的 Token 全景归因抽屉——顶栏 KPI 总览整链输入+输出合计与 `cacheRead` 缓存命中绝对值（支持点击展开指标释义并保持键盘焦点归还）；诊断指标采用**异常优先**编排，自动折叠健康达标项并将缓存断层压缩为单行紧凑展示；按 Bot（分 Bot）Token 消耗明细默认折叠，内置重复记录去重、同名异 `botId` 严格隔离及多模型/多轮返修展开明细，配合防裁切 5 要素通俗说明浮层；支持一键复制经严格脱敏（覆盖 `Authorization`、CLI 密码参数、`ghp_`/`AKIA`/JWT/`xox*-`/`sk-` 凭据、邮箱及跨平台主目录路径，单行 `<=120` 字符截断）的优化 Prompt，或通过 `orca agent launch --surface chat --focus` 拉起独立分析 Chat，绝不污染原任务会话。

### 3. 🛡️ 动态归因规则沉淀与一键写入 `AGENTS.md`

- **执行链病灶动态合成专属护栏**：在 Token 诊断抽屉底部点击 `📦 沉淀规则到 AGENTS.md`，开启深/浅色 100% 不透明实色居中模态弹窗（打开二级预览确认框时自动挂起一级弹窗 DOM 防止双层叠影）。引擎基于当前执行链真实命中的 5 维告警（热执行前缀击穿、TTL 冷却断层、Top 工具突刺量级、单节点超角色基线呼叫、`>200k` 长上下文越界）动态合成可勾选的祈使句防复发护栏；健康 0 告警链路清晰提示零病灶并禁用空写入。
- **自动推断关联仓库与三种安全落盘闭环**：自动关联并允许切换 `orca repo list` 已登记本地项目，提供三路落盘方式：
  1. **一键复制规则**：输出标准 Markdown 护栏列表，经系统剪贴板 UTF-8 非空回读校验（面板配 `execCommand('copy')` 与只读文本框兜底，绝不静默假报“已复制”）。
  2. **启动独立 Chat 智能整理（`🚀 启动 Chat 写入 AGENTS.md`）**：优先携带 `path:<repoDir>`（失败自动无 `--worktree` 重试 1 次）拉起新 Chat，预填语义去重及超限下沉 `docs/harness/lessons.md` 合入指令。
  3. **安全 Diff 预览原子直写（`🛡️ 一键写入 AGENTS.md`）**：强制通过 `orca repo list` 白名单校验、`realpath` / `lstat` 软链防穿越检查、`git status --porcelain` 脏工作区显式勾选确认（仅改本地文件，不自动 `git commit`）、双层文本与语义指纹去重、`baseSha256` 乐观锁以及整文件 `<=120` 行 / 护栏 `<=15` 条上限门禁（目标仓库缺失 `AGENTS.md` 时自动初始化四层标准骨架；自定义文件缺失 `## 4.` 锚点或超出容量上限时一律拦截并引导启动 Chat 整理），在二级 Diff 预览弹窗确认后经同目录临时文件 `rename` 原子落盘。

### 4. 💻 macOS & Windows 跨平台支持与 70+ 多 Bot 稳定巡检

- **Windows 真实 CLI 定位与环境变量净化**：`resolveOrcaCliBinary` 自动剥离环境变量路径首尾引号并优先解析 `ORCA_CLI_COMMAND` 与安装目录 `resources\bin\orca.exe`，规避在 Windows 下裸调 `'orca'` 误命中 `cwd`、`execPath` 或 `PATH` 中同名 Electron 桌面主程序 `orca.exe`；`buildCliChildEnv` 自动剥离 `ELECTRON_RUN_AS_NODE` 防止运行时冲突，全部子进程启用 `shell: false` 与 `windowsHide: true` 无控制台黑框闪烁。
- **跨平台 UTF-8 系统剪贴板回读校验**：macOS 子进程自动清除非 UTF-8 `LC_ALL` 并注入 UTF-8 `LANG` / `LC_CTYPE`，通过 `pbcopy` 写入后立即以 `pbpaste` 回读核验；Windows 通过 `powershell -NoProfile -Sta` 强制 UTF-8 编码执行 `Set-Clipboard` 与 `Get-Clipboard` 非空回读校验。
- **70+ 多 Bot 自适应并发轮询预算**：后台巡检采用 `10` 并发受控队列与 `60s~120s` 自适应总预算（`computeAdaptivePollBudgetMs`，所有并发度与预算入参内置 `Number.isFinite` 正数兜底），在 70+ Bot 大规模工作区下保持零预算截断与零空跑。

---

## 界面预览

### 1. 三区全生命周期同屏态势、串行头图接力链与一键推荐批复

![三区全生命周期同屏态势与串行接力链](./assets/screenshot-inbox-overview.png)

### 2. 点击中间接力节点就地检视交付详情、多选门禁勾选与去重桌面通知

![点击中间节点就地检视详情与多选批复](./assets/screenshot-multi-reply.png)

### 3. 分区独立持久化折叠、顶栏 5s~60s 秒级热调频与插件设置双向同步

![分区折叠与顶栏秒级热调频双向同步](./assets/screenshot-zero-inbox-settings.png)

---

## 安装与升级指南

支持平台：**macOS** 与 **Windows**（要求宿主版本：**Orca `>= 1.4.248`**）。

### 方式一：Orca 插件市场搜索安装（推荐）

1. 打开 Orca，进入 **Settings → Plugins**（确保已启用社区插件目录 `stablyai/orca-community-plugins`）。
2. 搜索 **`Needs You Inbox`** 或 **`zhucl1006.needs-you-inbox`**。
3. 点击 **Install**，核对插件请求的 3 项最小权限并确认授权后即可启用。

### 方式二：Orca CLI 安装

```sh
orca plugin install zhucl1006.needs-you-inbox
```

首次安装时 CLI 会列出所需权限并返回确认指纹，核对无误后按终端提示附带 `--approve <fingerprint>` 重新执行即可完成安装与启用。

### 方式三：GitHub 仓库 URL 直装

可通过仓库地址 `https://github.com/zhucl1006/orca-needs-you-inbox` 直接安装最新 `main` 分支版本：

```sh
orca plugin install https://github.com/zhucl1006/orca-needs-you-inbox
```

### 版本升级

```sh
orca plugin update zhucl1006.needs-you-inbox
```

#### `v0.8.1` 变更摘要

- **Waiting 区远端作用域对齐、环境徽章隔离与存储裁剪加固（#49）**：修复远端 Bot `succeededBotIds` 统一经 `getBotScopeKey` 作用域判定，消除跨主机同 ID 冲突；为 Waiting 区卡片补齐远端服务器 `🌐` 环境徽章与本机头像隔离；兼容 `@item` 消歧后缀解析；补齐 `docs/feature-map.md` Waiting 区选择器自验证地图，并新增存储预算 `waitingPipelines` 淘汰测试与静态防回归护栏。

#### `v0.8.0` 变更摘要

- **拆分静态等待流水线至独立 Waiting 区（#47）**：将无在途活跃节点或运行中子 Worker 的静态挂起等待流水线从「正在执行」拆分至独立的 Waiting 区（`waitingPipelines`），并在顶栏态势栏新增第 4 枚遥测导航胶囊与分区独立折叠偏好持久化；通过 `SnapshotRequestInput.supportsWaitingZone` 协议协商向后兼容旧版面板，同时将 200 KiB 快照存储预算裁剪优先级更新为 `items > activePipelines > waitingPipelines > completedPipelines`。

#### `v0.7.14` 变更摘要

- **Windows CLI 进程风暴限流与 256 KiB 存储键预算控制（#45）**：在 Windows 环境下对轮询 CLI 子进程并发与调度做限流收敛以缓解进程风暴，同时强制实施单键 256 KiB 持久化存储预算上限，防止快照或缓存膨胀超限。
- **节点历史子 Worker 智能折叠展示（#37）**：在节点详情的子 Worker 树中自动折叠较早的已结束历史子 Worker，保留活跃与最新子 Worker 直出展示，并对齐跨区状态键、排序 tie-breaker 与功能验证地图。

#### `v0.7.13` 变更摘要

- **Windows 路径解析、同前缀主目录脱敏边界与跨平台测试兼容修复（#43）**：修复 Windows 环境 CLI 路径解析选择器 `selectPathApi` 与 `fileURLToPath` 文件 URL 转换兼容问题；收紧诊断入参脱敏 `sanitizeToolArgsForPrompt` 的用户主目录路径分隔符边界判定，避免误替换同前缀相邻目录；加固测试套件在跨平台环境下的路径构造与断言兼容性。

#### `v0.7.12` 变更摘要

- **已配对远端 Orca 服务器 Bot 轮询、展示与批复 `--environment` 全链路透传（#41 / #40）**：保留 `orca bot list --json` 远端 `server: { name, on }` 元数据并按 `getBotScopeKey` 隔离跨主机同 ID / 同单据号作用域；轮询（`bot item list` / `show` / `chats`）、会话跳转（`bot chats open`）与批复回写（`agent send` / `read` 及休眠会话唤醒重开）全链路经 `withEnvironmentArgs` 自动透传 `--environment <server.on>`，修复远端 Bot `No bot named <uuid>` 报错；面板新增 `🌐 <server.name>` 远端环境徽章并隔离本机头像与审批归属（本机 Bot 100% 零回归）。

#### `v0.7.11` 变更摘要

- **运行中 Worker 终端优先聚焦与 Worktree 降级（#38）**：运行中 Worker 聚焦优先尝试 `terminal switch`（`structworker` 活跃句柄），不可达时自动降级激活所属 Worktree 并给出明确状态提示。
- **已结束/已清理 Worker 聚焦按钮收敛与协调会话降级（#38）**：已结束或 Worktree 已清理的 Worker 不再展示无效聚焦按钮，改为降级打开所属协调会话（排除 `Home Chat` 与已关闭会话）或展示明确原因提示。
- **同协调会话/同仓历史短号与全称 `taskKey` 后缀归一（#38）**：同协调会话/同仓下历史短号与全称 `taskKey`（如 `REQ-56` 与 `ORCA-NEEDS-YOU-INBOX-REQ-56`）按尾部后缀归一合并，隔离跨仓同名短号并完整保留首轮 Token 归因与 `item_links`。

#### `v0.7.10` 变更摘要

- **同非 Home 协调会话多轮 Worker 合并与真实触发源还原（#35）**：完善多段连字符敏捷单号与 `task-` 分支提取（防 URL/`%XX` 与普通连字符词误配）；同一非 Home 协调会话下无单号冲突的多轮 `worker-start`（跨子 worktree、父子同仓或绑定 Bot Item）自动按时间正序合并为单条调用链且 Token 统计零重复，同时保持 Home Chat 与异单号防串台去重；结合 SQLite `bot_conversation_acts_for`、会话元数据与严格句柄白名单还原定时任务（`⏰ 定时任务`）与系统自动触发（`⚡ 自动化触发`）首棒身份，守护人工会话 `👤 你` 首棒不被误改。

#### `v0.7.9` 变更摘要

- **「已完成」列表支持无 Bot Item 的独立已结束 Worker/任务链路（#32 / #33）**：「已完成」列表新增收录未关联 Bot Item 的已结束独立 Worker 与任务链路，与常规结案单据统一按完成时间降序排列、遵循 7 天保留窗口去重展示，并支持完整的节点检视与 Token 归因诊断。

#### `v0.7.8` 变更摘要

- **共享父会话链路展示与 Token 去重防串台（#29）**：优化多任务共享同一父 Bot 会话时的接力链复用标识、子派发归属隔离与 Token 重复统计去重，消除主副卡双挂双计。
- **统一内存态与 SQLite 态共享会话切片真源（#30）**：统一面板内存态与 SQLite 持久态的共享父会话单据切片键与开放时间窗对齐逻辑，消除续派或结案后新单的账单偏移与串台。

#### `v0.7.7` 变更摘要

- **Token 消耗明细去重与顶栏 KPI 点击释义（#26）**：修复按 Bot 消耗明细重复累计，严格隔离同名异 `botId` 节点，并为全景面板顶栏 KPI（整链合计 / `cacheRead` 缓存命中等）新增点击释义浮层与键盘焦点保留归还。
- **节点卡片减负与异常优先全景面板重构（#27）**：从节点检视卡片移出本棒 Token 展示；将 Token 全景归因面板重构为异常优先布局（自动折叠健康达标项、缓存断层单行紧凑化、按 Bot 明细默认折叠与整体视觉降噪）。

---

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

---

## 最小权限说明（Capabilities）

本插件遵循最小权限原则，在 [orca-plugin.json](orca-plugin.json) 中仅声明以下 3 项宿主权限（执行模型为 `trusted-worker`）：

| 权限标识 | 用途说明 |
| --- | --- |
| `storage:own` | 仅在插件私有存储目录中持久化通知去重记录、Pending-Ack 批复缓冲、分区折叠偏好、Token 增量指纹缓存及最近一次收件箱快照，不越界读写其他插件数据 |
| `settings:own` | 读取、写入并实时监听本插件自身的 `pollIntervalSeconds` 与 `notificationsEnabled` 配置项，实现面板顶栏与设置页双向同步 |
| `notifications:show` | 在检测到新的或更新的待确认问题时，发送带有插件名称标识的系统桌面通知 |

> 说明：后台 Worker 在 `trusted-worker` 进程中通过调用本机 `orca` CLI（强制关闭 Shell 解释器，`shell: false`）读取本机 Bot 态势与只读账单日志并投递批复；写入项目 `AGENTS.md` 仅在用户主动触发且经已登记本地仓库白名单、软链校验与 Diff 预览二次确认后方可执行，全程不发起任何外部网络请求。

---

## 目录结构、本地开发验证与插件市场同步机制

### 核心目录结构

- [orca-plugin.json](orca-plugin.json)：Orca Plugin Manifest v2 清单（元数据、视觉资产、`panel/index.html` 面板、状态栏项、命令、设置与 3 项最小权限声明）
- [AGENTS.md](AGENTS.md) 与 [docs/README.md](docs/README.md)：仓库代码路由（Context Router）、硬门禁规范、历史工程规格与迭代计划索引
- [src/protocol.ts](src/protocol.ts)：Worker 与面板之间的类型化 RPC 契约（含三区快照、Token 诊断懒加载、`AGENTS.md` 动态归因规则沉淀与安全预览直写、剪贴板复制、独立分析 Chat 拉起、按需头像与轮询热调频）及持久化存储键
- [src/domain.ts](src/domain.ts)：无副作用纯函数领域层（JSON 安全清洗、精确业务单 URL 与标题/分支单号提取、跨级父子单合流与跨团队防串台、节点级 Item/Worker 挂载、孤儿单收拢、提问前缀去重与 Pending-Ack 对账）
- [src/token-diagnostics.ts](src/token-diagnostics.ts)：三源（Antigravity / Claude Code / Codex）纯只读 Token 账单解析、单会话角色动态呼叫基线、热轮次缓存命中率与 `5m` TTL 二分类、`v4` 伴生指纹增量缓存与入参脱敏优化 Prompt 组装
- [src/agents-md-rules.ts](src/agents-md-rules.ts)：`AGENTS.md` 动态归因规则合成、双层指纹与语义去重、已登记本地仓库白名单与软链防穿越校验、`git status` 脏工作区检查、四层骨架初始化及 `<=120` 行 / `<=15` 条门禁原子直写引擎
- [src/cli.ts](src/cli.ts)：跨平台 `orca` CLI 定位（`resolveOrcaCliBinary`）、`ELECTRON_RUN_AS_NODE` 环境净化（`buildCliChildEnv`）、`execFile`（`shell: false`, `windowsHide: true`）JSON 信封执行器与并发限制器
- [src/worker.ts](src/worker.ts)：后台三区自适应并发轮询（`10` 并发 + `60s~120s` 自适应预算）、轻量 Token 微章摘要、按需头像缩略图、跨平台 UTF-8 回读校验剪贴板、`AGENTS.md` 沉淀直写 RPC 与乐观锁批复投递
- [panel/index.html](panel/index.html)、[panel/app.mjs](panel/app.mjs)、[panel/controller.mjs](panel/controller.mjs)、[panel/markdown.mjs](panel/markdown.mjs)、[panel/styles.css](panel/styles.css)：零构建沙盒 HTML 三区态势面板、四态微章胶囊、Node Inspector、异常优先 Token 全景归因抽屉（顶栏 KPI 点击释义、健康项与按 Bot 去重明细默认折叠、断层单行紧凑化）、不透明居中 `AGENTS.md` 规则沉淀与安全 Diff 预览确认弹窗及草稿保护
- [src/worker.test.ts](src/worker.test.ts)、[src/panel.test.ts](src/panel.test.ts)、[src/agents-md-rules.test.ts](src/agents-md-rules.test.ts)、[src/manifest-docs.test.ts](src/manifest-docs.test.ts)：覆盖领域层、后台 Worker、沙盒面板、`AGENTS.md` 规则引擎及清单/文档一致性的自动化测试套件
- [.github/workflows/release.yml](.github/workflows/release.yml)：GitHub Actions 门禁校验与基于 `orca-plugin.json` `version` 的幂等 `v<version>` Tag / GitHub Release 自动发版流水线

### 本地开发与硬门禁校验

在仓库根目录执行以下命令完成完整类型、清单、单测、离线渲染与发布条目校验：

```sh
orca plugin types .
npx --yes --package=typescript@5.8.3 tsc --noEmit
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin release-entry . --json
```

本地热重载调试：

```sh
orca plugin dev watch .
```

### 发布与社区插件市场（`stablyai/orca-community-plugins`）自动同步机制

- **自动抓取免提外部 PR**：本仓库已配置 GitHub topic `orca-plugin` 并在官方社区目录 `stablyai/orca-community-plugins` 登记为 `listed`。社区目录为 `orca-directory-bot` 自动生成的只读追加仓库（*Don't edit by hand*），**无需也不应向 `stablyai/orca-community-plugins` 手动提交 PR**。
- **元数据与分类标签来源**：每次递增 [orca-plugin.json](orca-plugin.json) 的 `version` 并合入 `main` 后，[.github/workflows/release.yml](.github/workflows/release.yml) 会自动推送 `v<version>` Git Tag 与 GitHub Release；`orca-directory-bot` 随后自动抓取该 Tag 指向的精确 Commit，从 `orca-plugin.json` 同步 `name`、`description`、`version`、`engines.orca`、`capabilities`、`contributes`（自动派生市场分类标签 `panels` / `commands`）及封面截图，并在 Orca 客户端插件详情页按该 Release Commit 关联渲染 `README.md`。
- **不可变版本锁（First-Seen-Wins）**：社区目录 `releases.lock.json` 对已收录的 `<plugin>@<version>` 锁定首次抓取的 Commit 与 `contentHash`；仅在 `main` 分支修改文档而不递增 `version` 时，GitHub 仓库首页与 Git URL 直装立即更新，而插件市场内的列表描述与详情页 `README` 将随下一次新版本 Release Tag 发布自动刷新。

## License

MIT
