# 分区独立折叠、顶栏秒级调频、状态胶囊直达导航与社区视觉资产焕新实施计划

**Plan ID：** `003-orca-needs-you-inbox-req-14`  
**创建时间：** 2026-12-14  
**最后更新：** 2026-12-14 21:24  
**当前状态：** 已完成  
**负责人：** Developer  
**目标：** 将 `Needs You Inbox` 升级至 `v0.4.0`，在不新增任何宿主权限的前提下落地「正在执行 / 已完成」独立持久化折叠、顶栏 `5s/10s/15s/30s/60s` 免重启双向同步调频、吸顶状态胶囊自动展开滚动导航，一并收敛 `v0.3.0` QA 观察项（`askContext` 前缀去重、旧缓存 `visualState: "active"` 兼容、计划文档笔误清理），并全面重制 100% 脱敏且三态同屏的 `cover.png` 与 3 张社区展示截图及 `README.md` 差异化卖点。  
**架构摘要：** 保持 `orca-plugin.json` `trusted-worker` 与 3 项最小权限（`storage:own`、`settings:own`、`notifications:show`）零变更；在 `src/protocol.ts` 扩展 `VALID_POLL_INTERVALS = [5, 10, 15, 30, 60]`、`STORAGE_KEY_COLLAPSED_ZONES` 与 `inbox.setPollInterval` RPC；在 `src/domain.ts` 实现边界安全的 `askContext` 前缀去重；在 `src/worker.ts` 实现 `inbox.setPollInterval`（写回 `orca.settings.set`、即时重排定时器并广播快照）及旧缓存 `visualState` 归一化；在 `panel/` 实现粘性吸顶态势栏、可点击三态胶囊跳转、秒数下拉选择器与跨轮询不丢失的分区折叠持久化。  
**技术栈：** TypeScript、Node.js、Orca Sandboxed HTML Frame API（`window.orca`）、`orca/testing`。

---

## 0. 状态管理

### 0.1 整体进度

- [x] 阶段 A：需求分析与基线确认完成
- [x] 阶段 B：实施计划编写完成
- [x] 阶段 C：TDD 开发与自测完成
- [x] 阶段 D：社区资产重制与全门禁验证完成
- [x] 阶段 E：影响面核查与 Draft PR 交付完成

**完成度：** 5/5（100%）

### 0.2 任务状态总览

| 任务ID | 任务名称 | 执行模式 | 依赖任务 | 状态 | 负责人 | 预估耗时 | 验证证据 |
|---|---|---|---|---|---|---|---|
| T01 | 升级 `src/protocol.ts`、`orca-plugin.json` 配置枚举、`src/domain.ts` 前缀去重与 `src/worker.ts` 双向调频 RPC | 串行 | 无 | 已完成 | Developer | 4 分钟 | `src/worker.test.ts` 新增去重与 `5s~60s` 双向同步单测通过 |
| T02 | 实现 `panel/*` 粘性吸顶栏、三态胶囊展开定位、顶栏调频选择器、独立折叠持久化与旧 `active` 状态兼容 | 串行 | T01 | 已完成 | Developer | 5 分钟 | `src/panel.test.ts` 覆盖 AC-01~AC-04 交互与跨轮询不变量全绿 |
| T03 | 清理 `docs/plans/002-*.md` 模板笔误，重构 `orca-plugin.json` 描述、`README.md` 四大卖点与 `docs/README.md` | 串行 | T02 | 已完成 | Developer | 3 分钟 | 文档结构完整、配置表同步 `5s/10s/15s/30s/60s` |
| T04 | 使用真实面板样式引擎 + 原创几何头图与 100% 脱敏开源演示集重制 `cover.png` 与 3 张 `screenshot-*.png` | 串行 | T03 | 已完成 | Developer | 5 分钟 | 逐张像素级目视核验：三态同屏、零旧死版本号、零敏感词泄露 |
| T05 | 执行全量硬门禁（`tsc` / `validate` / `test` / `check` / `release-entry` / `shot`）与 `blast-radius` 核查并提 Draft PR | 串行 | T04 | 已完成 | Developer | 4 分钟 | 全部门禁退出码 0，`git diff origin/main...HEAD` 零敏感泄露 |

### 0.3 执行记录

| 时间 | 任务ID | 变更 | 操作人 | 备注 |
|---|---|---|---|---|
| 2026-12-14 21:55 | QA-R1 | 修复 BLOCKER-01 粘性吸顶失效并补齐护栏 | Developer | 将 `panel/styles.css` `html, body` 的 `overflow-x: hidden` 改为 `overflow-x: clip`，动态同步 `--ny-telemetry-offset` 避让高度，补充 CSS 防回归单测、Chromium `380x500` 滚动/跳转实测与 `AGENTS.md` 防复发护栏 |
| 2026-12-14 21:24 | T01-T05 | 完成全部 TDD 实现、4 张全脱敏社区图重制与全量门禁校验 | Developer | 28/28 测试全绿，`tsc --noEmit` 0 错误，4 张 PNG 经 `read_file` 逐张核验无截断无敏感词 |
| 2026-12-14 21:14 | INIT | 初始化计划并切出干净分支 | Developer | 基于 `origin/main` (`fef5cff`) 切出 `feat/orca-needs-you-inbox-req-14`，整合 AC-01..AC-06 制定 5 步串行 TDD 计划 |

---

## 1. 写入边界与验证矩阵

### 1.1 文件写入边界

| 边界类别 | 路径 | 说明 |
|---|---|---|
| 允许修改 | `orca-plugin.json`, `src/protocol.ts`, `src/domain.ts`, `src/worker.ts`, `src/worker.test.ts`, `src/panel.test.ts`, `panel/controller.mjs`, `panel/app.mjs`, `panel/styles.css`, `README.md`, `AGENTS.md`, `docs/README.md`, `docs/plans/002-orca-needs-you-inbox-req-13.md`, `assets/cover.png`, `assets/screenshot-inbox-overview.png`, `assets/screenshot-multi-reply.png`, `assets/screenshot-zero-inbox-settings.png` | 协议、领域、Worker、面板、测试、文档与社区展示图 |
| 允许新增 | `docs/plans/003-orca-needs-you-inbox-req-14.md` | 本次实施计划 |
| 禁止修改/触碰 | `orca-plugin.json` 中的 `capabilities` 与 `execution`（严禁新增权限）、`src/cli.ts`、`.github/workflows/release.yml`、外部社区目录仓 | 严守最小权限与范围护栏 |

### 1.2 AC 到验证映射矩阵

| AC | 核心验收点 | 自动化测试 / 验证手段 |
|---|---|---|
| AC-01 | `🔵 正在执行` 与 `🟢 已完成` 独立折叠/展开（`▾`/`▸` + `aria-expanded`）、`storage`/`localStorage` 安全持久化、后台 `inbox.updated` 与手动刷新绝不重置折叠态或节点检视态 | `src/panel.test.ts`（折叠切换、持久化水合、轮询重绘不变量断言） |
| AC-02 | 顶栏 `⏱ Ns` 选择器支持 `5/10/15/30/60`（默认 `15`），面板切换即时调用 `inbox.setPollInterval` / `orca.settings.set` 重排定时器，Settings 修改双向推送同步面板 | `src/worker.test.ts` + `src/panel.test.ts`（双向同步与非法参数拒绝测试） |
| AC-03 | 吸顶不透明顶栏 + 3 个 `<button>` 状态胶囊；点击折叠分组自动展开、更新持久化并滚动定位（`scroll-margin-top` 避让）；点击 `0` 条分组温和提示/回顶绝不抛错 | `src/panel.test.ts`（折叠自动展开并触发 `onScrollToZone`、`0` 条分组非阻塞提示） |
| AC-04 | `waiting_owner` 场景 `question.text` 含 `askContext` 前缀去重（精确、换行空白、标点紧邻、词中防误删）；旧缓存 `visualState: "active"` 映射为运行态；清理 `docs/plans/002-*.md` 笔误 | `src/worker.test.ts`（前缀去重边界单测）+ `src/panel.test.ts`（旧 `active` 节点兼容单测） |
| AC-05 & AC-06 | `version: "0.4.0"`、权限零新增、差异化 `description` 与 `README.md` 四大卖点、4 张 PNG 重制（三态同屏 + 原创几何头图 + 100% 脱敏）及全门禁 exit 0 | `read_file` 4 图目视核验 + 全仓敏感词正则扫描 + `tsc`/`validate`/`test`/`check`/`release-entry`/`shot` |

---

## 2. TDD 子任务拆解（RED → GREEN → REFACTOR）

### T01 协议、设置枚举、领域层前缀去重与 Worker 双向调频 RPC
- [x] **RED**：在 `src/worker.test.ts` 编写 `buildItemContext` 前缀去重边界单测（精确重复、换行/空白前缀、中文句末标点前缀、词中如 `v1` vs `v10` 不误删、去重后余下 `firstPrompt` 不重复）及 `inbox.setPollInterval`（`5s` 合法更新写回 `settings` 并广播、非法值 `7s` 抛 `invalid_params`、旧缓存 `visualState: 'active'` 归一化）单测，确认失败。
- [x] **GREEN**：更新 `orca-plugin.json`（`enum: [5, 10, 15, 30, 60]`）、`src/protocol.ts`（`VALID_POLL_INTERVALS`、`STORAGE_KEY_COLLAPSED_ZONES`、`inbox.setPollInterval`）、`src/domain.ts`（`stripAskContextPrefix` + `buildItemContext`）、`src/worker.ts`（`setPollInterval` handler 与缓存归一化），跑通 `src/worker.test.ts`。
- [x] **REFACTOR**：确保 `setPollInterval` 与 `settings.onDidChange` 并发触发时幂等重排定时器。

### T02 面板分区折叠持久化、粘性顶栏调频与状态胶囊展开跳转
- [x] **RED**：在 `src/panel.test.ts` 编写覆盖 AC-01（独立折叠、`aria-expanded`、`storage` 持久化与恢复、`inbox.updated` / `refresh` 不重置折叠态与选中节点）、AC-02（顶栏 `⏱ 15s` 下拉切换 `5s` 与后台 `inbox.updated` 反向同步 `60s`）、AC-03（点击折叠分组胶囊自动展开持久化并调用 `onScrollToZone`、点击 `0` 条胶囊温和提示不报错）、AC-04（旧 `visualState: 'active'` 渲染为旋转运行态）的失败单测。
- [x] **GREEN**：更新 `panel/controller.mjs`、`panel/app.mjs`、`panel/styles.css` 实现上述交互、无障碍属性与粘性不透明顶栏样式，跑通 `src/panel.test.ts`。
- [x] **REFACTOR**：检查沙盒 `localStorage` `try/catch` 安全降级、避免 Node 实验性 `localStorage` 警告，并确保用户先点击后异步 storage 水合的防覆盖保护。

### T03 历史计划笔误清理与 `v0.4.0` 产品文案升级
- [x] 清理 `docs/plans/002-orca-needs-you-inbox-req-13.md` 中第 2.3 节残留的 `待开始` / 未勾选复选框与 `.js` → `.mjs` 扩展名笔误。
- [x] 将 `orca-plugin.json` 升版至 `"0.4.0"`，按 AC-06 更新 `description` 与 `screenshots` 说明。
- [x] 重构 `README.md` 开篇四大差异化亮点与 `5s/10s/15s/30s/60s` 配置说明，同步 `docs/README.md`。

### T04 重制 `assets/cover.png` 与 3 张 `assets/screenshot-*.png` 并目视脱敏核验
- [x] 在仓库外 `/tmp/` 编写一次性渲染脚本，直接复用真实 `panel/styles.css` + `panel/controller.mjs` 渲染引擎、原创几何 SVG 头图与 100% 虚构开源演示数据（`WEB-REQ-18`、`API-BUG-42`、`DOCS-REQ-09` 等），通过本机 Chrome Headless 输出 `1600x1000` `cover.png` 与 3 张 `1440x900` `screenshot-*.png`。
- [x] 使用 `read_file` 逐张检视 4 张图片确认三态同屏、折叠/下拉细节清晰、无旧死版本号残留、像素级 0 敏感信息，随后清理临时文件。

### T05 全门禁验收、`blast-radius` 影响核查与 Draft PR 交付
- [x] 依次运行 `orca plugin types .`、`npx tsc --noEmit`、`orca plugin validate . --json`、`orca plugin test . --json`、`orca plugin check . --json`、`orca plugin shot` 冒烟核验；提交 Commit 后运行 `orca plugin release-entry . --json` 核验退出码 0 且图像元数据完整匹配。
- [x] 按 `blast-radius` 执行影响面证明与全仓敏感词扫描，推送 `feat/orca-needs-you-inbox-req-14` 并创建 Draft PR。
