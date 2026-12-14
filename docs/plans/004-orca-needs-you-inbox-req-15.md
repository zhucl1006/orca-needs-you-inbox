# 跨 Bot 多级单据合流、节点级 Item/Worker 挂载、胶囊四态微章与前线焦点锁定实施计划

**Plan ID：** `004-orca-needs-you-inbox-req-15`  
**创建时间：** 2026-12-14  
**最后更新：** 2026-12-15 00:10
**当前状态：** 已完成  
**负责人：** Developer  
**目标：** 将 `Needs You Inbox` 升级至 `v0.5.0`，在不新增任何宿主权限的前提下彻底解决多 Bot 委托流水线中的三大痛点：通过共享规范化业务单外链 URL（Notion 页面 ID / GitHub·GitLab·Jira·Linear PR 与 Issue）及 Handoff `fromChatId ➔ toChatId` 双向派生链实现跨级无单号立项单与带单号执行单唯一合流；在每一棒 `RelayNode` 独立挂载其自身 `#Item`、状态、`Waits on` 与全部运行中/已完成 `WorkerPods[]`；落地横向胶囊四态微章（`✓` / `#Item ⏳` / `⚙️ N` + 旋转环 / 本尊旋转环）与详情区上下级委派关系及 `├─ / └─` 子 Worker 树；锁定前线焦点优先级并阻断上游补充说明引发的虚假 `R2` 倒退节点；同步刷新 4 张 100% 脱敏社区截图并通过全部 6 项门禁。  
**架构摘要：** 保持 `orca-plugin.json` `trusted-worker` 与 3 项最小权限（`storage:own`、`settings:own`、`notifications:show`）零变更；采用第一性原理重构领域聚合模型——在 `src/domain.ts` 引入规范化业务单 URL 锚点提取器（`extractCanonicalBusinessUrlKeys`）、带 `taskKey` 冲突阻断的连通分量聚类（`PipelineCluster`）、节点级 Item 与 `worktree ps` + `item.links[kind="dispatch"]` 去重合并器、前线活跃度优先级排序器以及基于拓扑方向（`fromIdx < toIdx` 原地合并 vs `fromIdx > toIdx` 真实返修递增 `R2`）的接力链构建器；在 `panel/controller.mjs` 与 `panel/styles.css` 实现四态微章胶囊、前线焦点选择、上下级委派关系栏与 `├─ / └─` 子 Worker 缩进树。  
**技术栈：** TypeScript、Node.js、Orca Sandboxed HTML Frame API（`window.orca`）、`orca/testing`。

---

## 0. 状态管理

### 0.1 整体进度

- [x] 阶段 A：需求分析、本机 CLI Schema 实测与分支基线确认完成
- [x] 阶段 B：实施计划编写完成
- [x] 阶段 C：领域层与协议层 TDD 开发完成（AC-01 / AC-02 / AC-04）
- [x] 阶段 D：面板层四态胶囊与详情检视 TDD 开发完成（AC-03 / AC-04）
- [x] 阶段 E：升版 `v0.5.0`、4 张脱敏截图重制目视核验、`blast-radius` 与全门禁交付完成（AC-05）

**完成度：** 5/5（100%）

### 0.2 任务状态总览

| 任务ID | 任务名称 | 执行模式 | 依赖任务 | 状态 | 负责人 | 开始时间 | 完成时间 | 阻塞原因 | 验证证据 |
|---|---|---|---|---|---|---|---|---|---|
| T01 | 扩展 `src/protocol.ts` 节点级 Item/委派元数据与已结案 `WorkerPod` 状态契约，实现规范化业务单 URL 提取与连通分量合流（AC-01） | 串行 | 无 | 已完成 | Developer | 22:29 | 22:39 | 无 | `src/worker.test.ts` URL 规范化边界与 `#158/#159/#160` 跨级合流及防串台单测全绿 |
| T02 | 实现节点级 Item 独立挂载、`worktree ps` + `dispatch` 子 Worker 去重归并、前线焦点优先级锁定与上游补充通知防假 `R2`（AC-02 / AC-04） | 串行 | T01 | 已完成 | Developer | 22:39 | 22:45 | 无 | `src/worker.test.ts` 多级单据挂载、子 Worker 1:1 去重与防假 `R2` 单测全绿 |
| T03 | 实现 `panel/*` 横向胶囊四态微章、前线默认焦点、上下级委派关系展示与 `├─ / └─` 子 Worker 树渲染（AC-03 / AC-04） | 串行 | T02 | 已完成 | Developer | 22:45 | 22:50 | 无 | `src/panel.test.ts` 四态微章、检视详情、默认焦点与 sticky 护栏全绿 |
| T04 | 升级 `orca-plugin.json` 至 `0.5.0`、同步 `README.md` / `docs/README.md`，重制并逐张目视核验 4 张脱敏展示图（AC-05） | 串行 | T03 | 已完成 | Developer | 22:50 | 22:58 | 无 | `read_file` 4 张 PNG 逐张目视确认 `⚙️ N` 与 `#Item ⏳` 清晰、三区完整无截断且 0 敏感词 |
| T05 | 执行 Chromium 沙盒实机渲染自检、`blast-radius` 影响证明、6 项全门禁校验并开具 Draft PR | 串行 | T04 | 已完成 | Developer | 22:58 | 23:00 | 无 | Chromium `380x500` sticky `top===0`、`v0.4.0` 缓存兼容验证、`tsc` + 31/31 单测 + `validate`/`test`/`check`/`release-entry` 全 0 |
| T06 | 修复 QA-Reject Round 1 4 项阻断缺陷（测试脱敏、并查集实时归并+伞状父单隔离、双 `needs_you` 卡片焦点/批复归属、上游先结案防误收拢下游 `waiting`）并补齐回归单测与 `AGENTS.md` 护栏 | 串行 | T05 | 已完成 | Developer | 23:58 | 00:10 | 无 | 3 个 QA 对抗脚本全通过；新增 2 组端到端回归测试（33/33 全绿）；`git grep` 真实 Notion ID 0 命中；6 项硬门禁全 0 |

### 0.3 执行记录

| 时间 | 任务ID | 变更 | 操作人 | 备注 |
|---|---|---|---|---|
| 2026-12-14 22:28 | INIT | 同步 `origin/main` (`08fd76a`)、核对本机 Orca CLI 真实 `dispatch` 与 Notion URL Schema 并初始化计划 | Developer | 确认 `item.links[kind="dispatch"]` 含 `state/agent/title/startedAt/settledAt/latest/reason/report` 且 Notion 外链含 `app.notion.com/p/<32hex>` |
| 2026-12-14 22:45 | T01/T02 | 完成协议扩展、规范化业务单 URL 提取、冲突安全连通分量聚类、节点级 Item 与 `dispatch` 子 Worker 1:1 去重挂载、前线焦点选举及防假 `R2` | Developer | RED → GREEN 验证通过，`src/worker.test.ts` 24 项用例全绿 |
| 2026-12-14 22:50 | T03 | 完成横向胶囊四态微章、四层前线焦点选择、上下级委派关系展示与 `├─ / └─` 子 Worker 缩进树 | Developer | RED → GREEN 验证通过，`src/panel.test.ts` 7 项用例全绿，Chromium `380x500` sticky `top===0` |
| 2026-12-14 22:58 | T04 | 升版 `v0.5.0`、同步文档并基于真实面板控制器与原创几何头像重制 4 张社区脱敏截图 | Developer | `read_file` 逐张目视确认排版清晰无截断，敏感词正则扫描 0 命中 |
| 2026-12-14 23:00 | T05 | 完成 `v0.4.0` 持久化快照向后兼容审计与全量门禁校验 | Developer | `tsc --noEmit`、31/31 测试、`validate`、`test`、`check`、`release-entry` 全部退出码 0 |
| 2026-12-15 00:10 | T06 | 完成 QA-Reject Round 1 4 项阻断（BLOCKER-01~04）修复、补写回归单测并写入 2 条 `AGENTS.md` 防复发护栏 | Developer | 替换测试夹具真实 Notion ID 为合成占位串；`tryUnion` 实时同步 `rootBotIds`/`rootTaskKey` 并按字典序遍历 URL 与两步隔离伞状无单号父单；面板新增 `doesNodeMatchApprovalItem` 严格绑定焦点与批复表单；孤儿 `waiting` 收拢按交接拓扑与单号阻断误收拢下游在途单 |

---

## 1. 需求与代码影响分析

### 1.1 需求摘要与隐含约束
1. **跨 Bot 多级单据唯一合流（AC-01）**：上游无 `[TaskID]` 立项单（如 `#158`）与下游带 `[TaskID]` 执行单（如 `#159`、`#160`）通过共享规范化业务单 URL 或非 Home 会话 `fromChatId ➔ toChatId` 派生边自动合流为单张卡片；泛域名、仓库根路径、代码文件 `/blob/`、Notion 数据库视图（含 `?v=` 且无 `?p=`）、Home 会话及跨 `TaskID` 异单必须严格阻断，绝不误合流。
2. **节点级独立挂载 Item 与多 Worker（AC-02）**：每棒 `RelayNode` 独立持有自身 `itemNumber`、`itemStatus`、`waitingNote`（仅取 `rawItem.wait`）、`delegatedFrom` / `delegatedTo` 及 `workerPods[]`（将 `worktree ps` 运行态 Worker 与 `item.links[kind="dispatch"]` 运行/已完成子 Worker 按 1:1 去重融合，避免同一活跃 Worker 重复计为 `⚙️ 2`）。
3. **横向胶囊四态微章与详情联动（AC-03）**：
   - 已结案交棒：`✓`（可选 `#Item`）
   - 上游挂起督办：`#Item ⏳`（静态无旋转；点选显示 `上下级委派关系：承接自 X ➔ 已委派给下游 Y` 与 `Waits on` 条件）
   - 等待旗下子 Worker 执行：`#Item` + `⚙️ N` + 蓝色旋转环（点选显示 `等待旗下 Worker 回报（N 运行中 / M 已完成）` 与 `├─ / └─` 缩进子 Worker 列表）
   - Bot 本尊对话执行中：蓝色旋转环（无 `⚙️`）
4. **前线焦点锁定与防假 `R2`（AC-04）**：默认焦点与整卡代表节点严格按 `needs_you > 有活跃 Worker 或自身 working 的最下游节点 > in_progress > 最下游 waiting` 选定；上游向已存在下游会话补发说明（`fromIdx < toIdx`）或被动 `status` 回报原地刷新节点摘要，仅真实下游打回返修（`fromIdx > toIdx` 的显式交接）递增 `R2`。
5. **隐含约束**：保持 `capabilities` 三项权限零新增；保留 `html, body { overflow-x: clip }` sticky 顶栏护栏；新协议字段全部可选以兼容旧版持久化缓存 `STORAGE_KEY_CACHED`。

### 1.2 代码影响分析与执行编排
- **图谱状态与降级说明**：本机 `uvx code-review-graph` 在 Python 3.14 / macOS 27.2 SDK 下编译 `watchdog` 失败，已记录一次限制并降级为全量源码阅读、`rg` 调用点追踪、`tsc --noEmit` 与 `orca plugin` 官方测试套件交叉验证。
- **受影响模块**：
  - `src/protocol.ts`：扩展 `WorkerPodStatus`（新增 `'completed' | 'failed' | 'stopped'`）、`WorkerPod`（可选 `settledAt`、`dispatchRef`）及 `RelayNode`（可选 `itemNumber`、`itemStatus`、`delegatedFrom`、`delegatedTo`）。
  - `src/domain.ts`：升级 `classifyLinkKind`（支持 `notion.com` / `app.notion.com`），新增 `extractCanonicalBusinessUrlKeys`、连通分量合流、节点级 Item/Worker 绑定、前线焦点选举与防假 `R2` 拓扑合并。
  - `src/worker.ts`：Phase 2 `botsNeedingChatsIds` 补充正向 `fromChatId ➔ toChatId` 派生会话扫描，确保上下游双向会话均可拉取 `bot chats --all`。
  - `panel/controller.mjs` & `panel/styles.css`：升级 `pickDefaultNodeId`、`renderRelayChainHtml`、`renderNodeInspectorHtml`、`renderWorkerPodsHtml` 及微章/树形样式。
  - `orca-plugin.json`、`README.md`、`docs/README.md`、`assets/*.png`：升版 `0.5.0` 并重制脱敏截图。
- **Subagent 适用性**：按任务调度约束（`Do only this task, yourself: no subagents or helper workers`），全程单 Worker 串行完成，不使用 subagent。

### 1.3 文件写入边界

| 边界类别 | 路径 | 说明 |
|---|---|---|
| 允许修改 | `orca-plugin.json`, `src/protocol.ts`, `src/domain.ts`, `src/worker.ts`, `src/worker.test.ts`, `src/panel.test.ts`, `panel/controller.mjs`, `panel/styles.css`, `README.md`, `docs/README.md`, `AGENTS.md`（仅在需要追加护栏或同步说明时，≤120 行）, `assets/cover.png`, `assets/screenshot-inbox-overview.png`, `assets/screenshot-multi-reply.png`, `assets/screenshot-zero-inbox-settings.png` | 协议、领域、Worker、面板、测试、文档与脱敏展示图 |
| 允许新增 | `docs/plans/004-orca-needs-you-inbox-req-15.md` | 本次实施计划 |
| 只读参考 | `panel/app.mjs`, `panel/markdown.mjs`, `panel/index.html`, `src/cli.ts`, `.github/workflows/release.yml` | 保持最小改动半径 |
| 禁止修改 | `orca-plugin.json` 中的 `capabilities` 与 `execution`、`src/cli.ts`、`.github/workflows/release.yml` | 严守权限零新增与发布流水线稳定 |

### 1.4 AC 到验证映射矩阵

| AC | 核心验收点 | 自动化测试 / 验证手段 |
|---|---|---|
| AC-01 | 共享规范化 Notion 页面 ID / PR / Issue URL 与非 Home `fromChatId ➔ toChatId` 双向合流父子单；泛域名、仓库根链接、`/blob/`、数据库视图 `?v=`、Home 会话及异 `TaskID` 严格不串台 | `src/worker.test.ts`（`extractCanonicalBusinessUrlKeys` 边界 + `#158/#159/#160` 跨级合流与防误合流单测） |
| AC-02 | 每棒节点独立保留 `itemNumber`、`itemStatus`、`waitingNote`、最新结论与 `workerPods[]`（活跃 Worker + `dispatch` 已完成 Worker，且活跃 Worker 不重复计数） | `src/worker.test.ts`（多级 Item 节点绑定、`worktree ps` 与 `links[kind="dispatch"]` 1:1 去重融合单测） |
| AC-03 | 横向胶囊四态（`✓`、`#Item ⏳`、`⚙️ N` + 蓝色旋转环、本尊蓝色旋转环）；点选 `⏳` 显示 `承接自 X ➔ 已委派给下游 Y` 与 `Waits on`；点选 `⚙️ N` 显示 `等待旗下 Worker 回报（N 运行中 / M 已完成）` 与 `├─ / └─` 列表 | `src/panel.test.ts`（四态微章 DOM 断言、节点点击联动检视断言）+ Chromium 实机渲染核验 |
| AC-04 | 默认焦点严格遵循 `needs_you > working/active-worker 最下游 > in_progress > waiting 最下游`；上游 `waiting` 更新 `updatedAt` 不抢焦点；上游向已有下游补发说明不产生虚假 `R2`；真实 `QA ➔ Dev` 打回正常递增 `R2` | `src/worker.test.ts` + `src/panel.test.ts`（上游补发说明防假 `R2` 与 `updatedAt` 防抢焦点回归单测） |
| AC-05 | `orca-plugin.json` 升至 `"0.5.0"`（权限不变），刷新 4 张 100% 脱敏截图并用 `read_file` 逐张目视确认，6 项门禁命令全部退出码 0 | `read_file` 逐张看图 + 敏感词扫描 + `tsc` / `validate` / `test` / `check` / `release-entry` |

---

## 2. TDD 子任务拆解（RED → GREEN → REFACTOR）

### T01 协议扩展、规范化业务单 URL 提取与跨 Bot 连通分量合流（AC-01）
- **创建文件**：无
- **修改文件**：`src/protocol.ts`, `src/domain.ts`, `src/worker.ts`
- **测试文件**：`src/worker.test.ts`
- **只读参考**：`AGENTS.md`
- **禁止修改**：`orca-plugin.json` `capabilities`、`src/cli.ts`
- **执行步骤**：
  - [x] **RED**：在 `src/worker.test.ts` 新增 `extractCanonicalBusinessUrlKeys` 边界单测（覆盖 `app.notion.com/p/<32hex>`、`notion.so/<team>/<slug>-<32hex>`、`?v=<db>&p=<page>` 提取 pageId，以及拒绝 `notion.so/?v=<db>` 数据库视图、`github.com/org/repo`、`github.com/org/repo/blob/main/README.md`、空/非法 URL）与跨级无单号 `#158` + 带单号 `#159` / `#160` 合流单测，运行 `orca plugin test . --json` 确认失败。
  - [x] **GREEN**：在 `src/protocol.ts` 扩展可选节点/Worker 字段；在 `src/domain.ts` 实现 `extractCanonicalBusinessUrlKeys` 与冲突安全的连通分量合流；在 `src/worker.ts` 补齐 Phase 2 正向派生会话扫描。
  - [x] **REFACTOR**：确保 Home 会话隔离（`homeIsolation`）与跨命名空间防串台测试 100% 保持绿灯。
- **验证命令**：`orca plugin test . --json`（预期：`ok: true`）

### T02 节点级 Item/Worker 独立挂载、前线焦点选举与防假 `R2` 倒退（AC-02 / AC-04）
- **创建文件**：无
- **修改文件**：`src/domain.ts`
- **测试文件**：`src/worker.test.ts`
- **只读参考**：`src/protocol.ts`
- **禁止修改**：`src/cli.ts`
- **执行步骤**：
  - [x] **RED**：在 `src/worker.test.ts` 编写多级单据节点绑定（`#158 waiting` + `#159 waiting` + `#160 in_progress` 各自保留 `#Item`、`waitingNote`、`workerPods`）、`worktree ps` 与 `links[kind="dispatch"]`（1 运行中 + 2 已完成）1:1 去重融合、上游 `#158` 更新 `updatedAt` 不覆盖前线 `#160`、上游向已有下游补发 `handoff`/`status` 不追加假 `R2` 而 `QA ➔ Dev` 打回正常产生 `R2` 的失败单测。
  - [x] **GREEN**：重构 `buildRelayChain` 与 `aggregateDualZoneState` 中的簇代表选举、节点级 Item/Dispatch Pods 归并及 `fromIdx < toIdx` 原地更新逻辑。
  - [x] **REFACTOR**：核查缓存截断 `truncateSnapshotForCache` 对节点新增字段的保留与体积安全。
- **验证命令**：`orca plugin test . --json`（预期：`ok: true`）

### T03 面板四态微章胶囊、前线默认焦点与父子缩进详情检视（AC-03 / AC-04）
- **创建文件**：无
- **修改文件**：`panel/controller.mjs`, `panel/styles.css`
- **测试文件**：`src/panel.test.ts`
- **只读参考**：`panel/app.mjs`, `panel/markdown.mjs`
- **禁止修改**：`panel/styles.css` 中 `html, body { overflow-x: clip }` 吸顶护栏
- **执行步骤**：
  - [x] **RED**：在 `src/panel.test.ts` 新增四态微章（`✓`、`#158 ⏳`、`#160` + `⚙️ 2` + 旋转环、本尊旋转环无 `⚙️`）、点选上游 `⏳` 节点渲染 `上下级委派关系：承接自 你 ➔ 已委派给下游 项目经理` 与 `Waits on`、点选 `⚙️` 节点渲染 `等待旗下 Worker 回报（2 运行中 / 1 已完成）` 与 `├─` / `└─` 子 Worker 树、以及前线默认焦点优先级的失败单测。
  - [x] **GREEN**：更新 `panel/controller.mjs` 与 `panel/styles.css` 完成四态胶囊、默认焦点阶梯、上下级委派关系条与 `├─ / └─` 缩进子 Worker 列表渲染。
  - [x] **REFACTOR**：校验窄边栏（360px~400px）胶囊流式折行排版与暗黑/浅色双主题对比度，确认 sticky 护栏单测全绿。
- **验证命令**：`orca plugin test . --json`（预期：`ok: true`）

### T04 升版 `v0.5.0`、文档同步与 4 张脱敏社区截图重制核验（AC-05）
- **创建文件**：无
- **修改文件**：`orca-plugin.json`, `README.md`, `docs/README.md`, `assets/cover.png`, `assets/screenshot-inbox-overview.png`, `assets/screenshot-multi-reply.png`, `assets/screenshot-zero-inbox-settings.png`
- **测试文件**：无
- **只读参考**：`panel/styles.css`, `panel/controller.mjs`
- **禁止修改**：`orca-plugin.json` `capabilities`
- **执行步骤**：
  - [x] 将 `orca-plugin.json` `"version"` 升至 `"0.5.0"`，同步更新 `orca-plugin.json`、`README.md` 与 `docs/README.md` 中关于多级单据合流、`#Item ⏳` 督办态与 `⚙️ N` 子 Worker 微章的描述。
  - [x] 在 `/tmp/` 使用真实 `panel/styles.css` + `panel/controller.mjs` 渲染引擎、原创几何头图与 100% 虚构开源演示数据重制 `cover.png`（`1600x1000`）与 3 张 `screenshot-*.png`（`1440x900`），清晰呈现三态同屏、`#Item ⏳` 上游挂起督办、`⚙️ N` 并行子 Worker 微章与 `├─ / └─` 子 Worker 检视树，随后删除临时脚本。
  - [x] 使用 `read_file` 逐张目视检视全部 4 张 PNG，确认无文字截断/重叠且 100% 脱敏合规。
- **验证命令**：`read_file` 逐张看图 + 全仓敏感词正则扫描

### T05 沙盒实机自测、`blast-radius` 核查、6 项全门禁与 Draft PR 交付
- **创建文件**：无
- **修改文件**：`docs/plans/004-orca-needs-you-inbox-req-15.md`（回填状态与实测记录）
- **测试文件**：`src/worker.test.ts`, `src/panel.test.ts`
- **只读参考**：`.github/workflows/release.yml`
- **禁止修改**：严禁将 Draft PR 转 Ready 或执行 Merge
- **执行步骤**：
  - [x] 使用无头 Chromium 在 `380x500` 沙盒视口实测四态胶囊点击切换、`├─ / └─` 展示与滚动 sticky 吸顶 `top === 0` 零回退。
  - [x] 按 `blast-radius` 执行影响面证明与全仓脱敏扫描。
  - [x] 依次运行 `orca plugin types .`、`npx tsc --noEmit`、`orca plugin validate . --json`、`orca plugin test . --json`、`orca plugin check . --json`；提交 Commit 后运行 `orca plugin release-entry . --json` 确认全部退出码 0。
  - [x] 推送分支并使用 `gh pr create --draft` 创建 Draft PR，回填汇报。
- **验证命令**：6 项门禁命令全部退出码 0
