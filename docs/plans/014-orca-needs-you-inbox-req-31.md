# 更新 README 及插件市场展示描述与元数据（REQ-31）实施计划

**Plan ID：** `014-orca-needs-you-inbox-req-31`
**Task ID：** `ORCA-NEEDS-YOU-INBOX-REQ-31`
**创建时间：** 2026-12-24
**最后更新：** 2026-12-24
**当前状态：** 已完成
**负责人：** Developer
**基准版本：** `0.7.3`
**目标：** 全面更新 `README.md`、`docs/README.md` 与插件市场清单 `orca-plugin.json`，准确覆盖截至 `v0.7.3` 的四大核心能力（Needs You 聚合收件箱、执行链 Token 全景归因诊断、动态归因规则沉淀与一键写入 `AGENTS.md`、macOS/Windows 跨平台支持），清理滞后模块列表且确保零已下线文案与零死链；补充清单/文档一致性自动化测试；并以代码与远端目录事实证据阐明 `stablyai/orca-community-plugins` 社区插件市场的自动同步生效机制。

---

## 1. 需求与影响分析

### 1.1 现状缺口与社区市场同步机制核查结论
1. **文档与清单现状缺口（对照 `v0.7.3` 真实代码库）**：
   - `README.md` 尚未覆盖 `v0.7.1 ~ v0.7.3` 交付的 **macOS / Windows 跨平台支持与 70+ 多 Bot 自适应并发巡检**（Windows `resolveOrcaCliBinary` 规避同名 Electron 桌面版 `orca.exe`、`buildCliChildEnv` 剥离 `ELECTRON_RUN_AS_NODE`、`windowsHide: true`、跨平台 UTF-8 剪贴板回读校验、跨平台主目录路径脱敏、`60s~120s` 自适应总预算）；
   - `README.md` 中「Token 诊断」与「动态归因规则沉淀至 `AGENTS.md`」挤在同一段近 400 字长句中，可读性欠佳；且「目录结构与本地开发验证」章节遗漏了 `src/agents-md-rules.ts`、`src/agents-md-rules.test.ts`、`AGENTS.md`、`docs/README.md` 等关键文件，对 `src/protocol.ts`、`src/cli.ts`、`src/worker.ts`、`panel/*` 的职责描述亦停留在早期版本；
   - `orca-plugin.json`（全仓唯一插件市场清单文件，无 `package.json` 或多语言 `README`）的 `description` 与 `contributes.settings.pollIntervalSeconds.description` 尚未体现 `macOS / Windows` 跨平台支持及三区/Token 微章巡检范围；
   - 既有测试套件尚无针对 `orca-plugin.json` 与 `README.md` 元数据一致性、四大核心能力覆盖、已下线「导入最佳实践」清零及本地链接/图片零死链的自动化回归校验。
2. **`stablyai/orca-community-plugins` 同步生效机制（事实证据）**：
   - **数据源与分类派生**：Orca Manifest v2（宿主 `plugin-manifest.js` `zod.strict()`）无自由文本 `keywords`/`tags` 字段（未知键会被 `orca plugin validate` 拒绝）；社区市场 `stablyai/orca-community-plugins`（`README.md` 声明 *"Generated catalog of community Orca plugins. Don't edit by hand"*）由官方 `orca-directory-bot` 自动扫描带有 GitHub topic `orca-plugin` 的公开仓库，在仓库推送新 `v<version>` Git Tag 时拉取该 Tag 指向的精确 Commit，镜像至 `stablyai/orca-community-mirror.git`，从 `orca-plugin.json` 提取 `name`、`description`、`version`、`engines.orca`、`execution`、`capabilities`、`contributes`、`license`、`repository`、`homepage` 及视觉资产（转码为 `.webp`）写入 `orca-catalog.json` / `catalog-index.json`，并由 `contributes` 自动派生市场分类标签 `categories: ["panels", "commands"]`；客户端插件详情页则按该 `release.commit` 关联渲染仓库对应 Commit 的 `README.md`（宿主 `plugin-detail-fields.js`）。
   - **不可变版本锁与生效时机**：`releases.lock.json` 采用 *"first seen wins: a version never changes, and a moved tag is refused"* 机制，当前 `zhucl1006.needs-you-inbox@0.7.3` 已锁定于 commit `5aecf3bae8adf26c916d6da1f015ff734b83827c`。因此本 PR 合入 `main` 后，GitHub 仓库首页 `README.md` 与 Git URL 直装立即生效；而 Orca 社区插件市场内的列表描述与详情页 `README` **无需也不能向 `stablyai/orca-community-plugins` 提人工 PR**，将在下一次递增 `orca-plugin.json` 的 `version` 合入 `main` 并由 `.github/workflows/release.yml` 自动打出新 `v<version>` Tag / Release 后，由 `orca-directory-bot` 全自动抓取刷新。

### 1.2 In Scope 与 Out of Scope
- **In Scope**：更新 `README.md`、`orca-plugin.json` 描述元数据、`docs/README.md` 索引；新增 `src/manifest-docs.test.ts` 元数据与文档死链/脱敏一致性单测；创建并维护本计划文档 `docs/plans/014-orca-needs-you-inbox-req-31.md`。
- **Out of Scope**：严禁向外部仓库 `stablyai/orca-community-plugins` 推送或提 PR；严禁修改 `src/*.ts` 与 `panel/*` 核心业务逻辑代码；不擅自递增 `orca-plugin.json` 的 `version` 触发正式发版；严禁泄露本地真实用户名路径或私密信息；严禁将 Draft PR 转为 Ready 或自行 Merge。

### 1.3 受影响文件与关键风险
- **受影响文件**：`README.md`、`orca-plugin.json`、`docs/README.md`、`docs/plans/014-orca-needs-you-inbox-req-31.md`、`src/manifest-docs.test.ts`。
- **关键风险**：`orca-plugin.json` 使用 Manifest v2 `.strict()` Schema，若误加非标准键（如 `keywords` / `tags`）会导致 `orca plugin validate . --json` 失败；必须严格在标准字段（`description`、`contributes`、`cover`/`screenshots` 等）内维护展示文案与关键词，并通过全部 5 项 Hard Gates 实证。

---

## 2. AC → 验证命令矩阵

| AC-ID | 核心验收点 | 验证文件 | 精确验证命令 |
|---|---|---|---|
| AC-01 | `README.md` 准确覆盖截至 `v0.7.3` 的四大核心能力（Needs You 聚合收件箱、执行链 Token 全景归因诊断、动态归因规则沉淀与一键写入 `AGENTS.md`、macOS/Windows 跨平台支持），模块目录完整，零「导入最佳实践」等过时描述，所有相对链接/图片/锚点零死链 | `README.md`, `src/manifest-docs.test.ts` | `orca plugin test . --json` |
| AC-02 | `orca-plugin.json` 描述、贡献点分类与设置说明对齐最新四大能力，保持 3 项最小权限且零未知字段，通过 `tsc` / `validate` / `test` / `check` / `release-entry` 全部硬门禁校验 | `orca-plugin.json`, `src/manifest-docs.test.ts` | `orca plugin types . && npx --yes --package=typescript@5.8.3 tsc --noEmit && orca plugin validate . --json && orca plugin test . --json && orca plugin check . --json && orca plugin release-entry . --json` |
| AC-03 | 在 `README.md` 发版说明、本计划文档、Draft PR 正文与结案汇报中基于真实证据明确阐明 `stablyai/orca-community-plugins` 自动同步生效方式（禁止向外部仓提 PR） | `README.md`, `docs/plans/014-orca-needs-you-inbox-req-31.md`, Draft PR Body | `gh pr view --json isDraft,body,url` |

---

## 3. TDD 实施子任务（`T01..T04`）

| 任务ID | 任务描述 | 依赖 | 模式 | 文件边界 | 验证命令 |
|---|---|---|---|---|---|
| T01 | `RED`（编写元数据与文档一致性失败测试）：新建 `src/manifest-docs.test.ts`，校验 `orca-plugin.json` 与 `README.md` 四大核心能力覆盖（含 macOS/Windows 跨平台）、完整模块索引、零「导入最佳实践」过时文案、静态资源与 Markdown 链接/锚点 100% 存在无死链及动态用户名脱敏，运行单测验证预期红灯 | 无 | 串行 | 允许写：`src/manifest-docs.test.ts`, `docs/plans/014-orca-needs-you-inbox-req-31.md`, `docs/README.md`；禁改业务源码 | `orca plugin test . --json`（预期 RED） |
| T02 | `GREEN`（更新 `orca-plugin.json` 与 `README.md`）：更新 `orca-plugin.json` 的 `description` 与设置项描述以完整涵盖四大核心能力与跨平台关键词；重构升级 `README.md` 四大核心能力章节、跨平台与多 Bot 巡检说明、完整模块目录及社区插件市场自动同步说明 | T01 | 串行 | 允许写：`orca-plugin.json`, `README.md`, `docs/README.md`；禁改业务源码 | `orca plugin test . --json`（预期全 GREEN） |
| T03 | `REFACTOR`、硬门禁与 `blast-radius` 核查：聚合执行 `AGENTS.md` 全部 5 项 Hard Gates、脱敏扫描及 `blast-radius` 校验（确认 `src/*.ts` 业务实现与 `panel/*` 0 行改动，`orca plugin release-entry . --json` 正常产出） | T02 | 串行 | 只读验证 + 更新本计划文档执行记录 | 1-Call 5 项 Hard Gates + `git diff --stat` |
| T04 | 提交推送并开具 Draft PR：提交全部文档、元数据与测试变更，推送远端分支并使用 `gh pr create --draft` 创建包含变更清单、`AC-01 ~ AC-03` 验证矩阵与 `stablyai/orca-community-plugins` 同步生效专节的 Draft PR | T03 | 串行 | Git 提交与远端当前任务分支 | `gh pr create --draft` |

---

## 4. 状态追踪表与执行记录

| 状态 | 任务ID | 当前状态 | 完成证据 |
|---|---|---|---|
| [x] | T01 | 已完成 | 新建 `src/manifest-docs.test.ts`，在旧版 `orca-plugin.json` 与 `README.md` 上实跑 `orca plugin test . --json` 验证 2 项预期 RED（缺失 `macOS / Windows` 跨平台覆盖与新模块/市场同步说明） |
| [x] | T02 | 已完成 | 更新 `orca-plugin.json`（补齐 `macOS / Windows` 跨平台与四大支柱描述）、重构升级 `README.md`（四大核心能力详解、完整模块路由、社区目录同步机制）并更新 `docs/README.md` 索引，全量 73 项单测 100% GREEN |
| [x] | T03 | 已完成 | 1-Call 聚合执行 5 项 Hard Gates（`types+tsc` / `validate` / `test` / `check` / `release-entry`）+ 宿主 `parsePluginManifest` `deepStrictEqual` 暨 0 业务代码 diff 的 `blast-radius` Level-4 实证 + 动态用户名脱敏与下线文案清零扫描，7/7 全部 PASS |
| [x] | T04 | 已完成 | 提交文档、清单元数据与一致性测试，推送远端分支并创建包含 `stablyai/orca-community-plugins` 自动同步机制说明与 `AC-01 ~ AC-03` 验证矩阵的 Draft PR |
