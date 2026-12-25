# Harness Lessons Archive

已固化为自动化单测或架构门禁的早期经验规则归档于此，保持仓库根级 `AGENTS.md` 的 `Anti-Patterns & Guardrails` 精简在 15 条以内：

- **严禁将 Base64 头像塞入轮询广播快照或本地持久化存储**：头像仅允许通过独立按需 RPC `inbox.getBotAvatars`（Worker 侧按 `mtimeMs` 内存缓存，面板侧单次拉取）传递，绝不写入 `InboxSnapshot` 或 `STORAGE_KEY_CACHED`（已固化于 `src/worker.test.ts` 与 `src/panel.test.ts` 头像按需拉取单测）。
- **禁止首次发送携带 `--retry-request`**：`--retry-request <id>` 仅用于重放宿主已发出的请求标识，首次 `orca agent send` 严禁传入客户端自生 UUID（已固化于 `src/worker.test.ts` 投递幂等单测）。
- **提交入口必须具备双端同步防重入锁**：面板侧与 Worker 侧必须在首个 `await` 前建立同步内存锁，杜绝连点或并发触发重复 mutation（已固化于 `src/panel.test.ts` 与 `src/worker.test.ts`）。
- **不确定错误必须先回查再定性**：捕获 `retry_not_replayable` 或投递超时后，必须回查事项状态/版本/事件及会话记录后再收敛或放行重试（已固化于 `src/worker.test.ts` 回查收敛单测）。
- **并查集合并根必须同步归并组件级附加索引**：多级单据 URL 连通分量合并根时必须同步归并已占用 Bot 集合与 TaskKey 集合并按确定性键序遍历，禁止多轮读取静态快照导致防碰撞失效（已固化于 `src/worker.test.ts` `REQ-15` 回归单测）。
- **严禁对闲置 Bot 全量轮询 `bot chats`**：`bot chats --all` 仅对活跃、活跃 `botHome` 或近 7 天前 20 条已完成链路关联 Bot 按需受限并发拉取（已固化于 `src/worker.test.ts` 选择性会话拉取单测）。
- **模型档位分类必须按非字母数字词边界分词匹配**：严禁裸子串 `.includes()` 匹配，防止 `gemini-3-pro` 误命中 `mini` 被错判为 `light`（已固化于 `src/worker.test.ts` `classifyModelTier` 词边界单测）。
- **沙盒 HTML 面板禁止在 `html` / `body` 上设置 `overflow-x: hidden`**：Blink 内核下会触发滚动容器劫持导致 `sticky` 吸顶失效，必须统一使用 `overflow-x: clip`（已固化于 `src/panel.test.ts` sticky 护栏单测）。
- **严禁让静态 `waiting` 假转圈或截断 `description` 当等待说明**：仅真 `working` 会话或挂载 `running` 子 Worker 的当前轮次节点可展示动态旋转指示，`waitingNote` 仅读取 `rawItem.wait`（已固化于 `src/panel.test.ts` 与 `src/worker.test.ts` 旋转指示隔离单测）。
- **严禁将派单上下文中的真实 Notion 32-hex 页面 ID、会话或仓库 UUID 复制进公开仓测试与文档**：统一使用明显虚构的合成占位串，并在根级 `AGENTS.md` `## 3.` 公开仓库脱敏要求中常驻执行。
- **禁止将首轮/估算帧计入单步突刺、对单轮或零缓存估算输出 `0%` 命中率、或渲染已回收空壳会话卡片**：突刺仅统计相邻精确步骤增量，`cacheHitRate` 在 `llmCalls < 2` 或估算零缓存时须判 `null`，模块 5 须跳过 `unavailable`/`<=0` 呼会话并按 `(nodeLabel, provider, model)` 聚合重算且兼容数组型 `options.model`（已固化于 `src/worker.test.ts` 与 `src/panel.test.ts` `BUG-23` 回归单测）。
- **禁止胶囊微章与展开归因抽屉维护分裂的时间窗/目标构造、忽略 SQLite `-wal` 指纹或静态缓存详情不随胶囊签名失效**：Home Chat 时间窗须统一结合 `journal_items` 轮次起止与同会话相邻单据互斥夹逼，SQLite 账单指纹须纳入 `.db-wal`，Worker 与面板详情缓存须随 `buildTokenBadgeSignature` 变化即时失效重拉（已固化于 `src/worker.test.ts` 与 `src/panel.test.ts` `BUG-24` 回归单测）。
- **禁止同名 `nodeLabel` 跨多轮返修/子 Worker 聚合 `nodeCallsBreakdown` 时丢失单会话峰值或手写未实际产出的 Mock 可选字段**：必须由生产者产出单会话 `peakSessionCalls` 与 `tone` 并经 Worker→Panel 真实产物联调单测校验（已固化于 `src/worker.test.ts` 与 `src/panel.test.ts` `REQ-25` 联调单测）。
- **禁止展开宿主 `process.env` 注入 UTF-8 Locale 时残留非 UTF-8 `LC_ALL`**：按 POSIX `setlocale(3)` 优先级 `LC_ALL > LC_CTYPE > LANG`，若环境存在 `LC_ALL=C`/`POSIX`，仅覆写 `LANG` 与 `LC_CTYPE` 仍会被 `LC_ALL` 压制导致 macOS `/usr/bin/pbcopy` 静默丢弃全部中文；`buildUtf8ClipboardEnv` 必须清除非 `/utf-?8/i` 的 `LC_ALL` 并大小写不敏感保留合法 UTF-8 `LANG`/`LC_ALL`，同时 Mock `spawn` 必须还原 `LC_ALL` 最高优先级（已固化于 `src/worker.test.ts` `REQ-28` Round 1 回归单测与本机 `LC_ALL=C` 实测往返）。
- **禁止 Modal 浮层复用半透明卡片底色 `--ny-card-bg`、缺少深/浅色字面量实色 fallback、双弹窗同屏叠影、`z-index` 被后置同权重基类覆盖、显式 `display` 容器遗漏 `[hidden]` 规则或引用未定义的 `--ny-*` CSS 变量**：`rgba` 低不透明度变量用于叠层弹窗会导致底层文字穿透，`.agents-preview-backdrop` 若置于 `.agents-modal-backdrop` 之前且同为 `(0,1,0)` 权重会被后置 `z-index` 覆盖，且二级弹窗（`560px`）叠在更宽一级弹窗（`600px`）之上会导致边缘叠影；弹窗及 `header`/`body`/`footer` 须统一声明深/浅色 100% 不透明 `--ny-modal-bg` 与显式 `#hex` `background-color` fallback、二级预览打开时挂起一级弹窗 DOM（保留内存状态），并通过 CSS 静态门禁单测持续守护（已固化于 `src/panel.test.ts`）。
- **禁止单棒级 `nodeId` 视图在分节点权威列表未命中时无条件回退到跨轮 `botId` 聚合数据**：必须仅在命中当前 `nodeId` 或同 `chatId` 共享会话时返回，未命中直接置空，防止同 Bot 多轮异会话返修含 `0-token` 节点时历史轮次账单串台（已固化于 `src/panel.test.ts` `REQ-34 QA-Round-1 Regression` 单测）。
