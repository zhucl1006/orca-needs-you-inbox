# Harness Lessons Archive

已固化为自动化单测或架构门禁的早期经验规则归档于此，保持仓库根级 `AGENTS.md` 的 `Anti-Patterns & Guardrails` 精简在 15 条以内：

- **禁止首次发送携带 `--retry-request`**：`--retry-request <id>` 仅用于重放宿主已发出的请求标识，首次 `orca agent send` 严禁传入客户端自生 UUID（已固化于 `src/worker.test.ts` 投递幂等单测）。
- **提交入口必须具备双端同步防重入锁**：面板侧与 Worker 侧必须在首个 `await` 前建立同步内存锁，杜绝连点或并发触发重复 mutation（已固化于 `src/panel.test.ts` 与 `src/worker.test.ts`）。
- **不确定错误必须先回查再定性**：捕获 `retry_not_replayable` 或投递超时后，必须回查事项状态/版本/事件及会话记录后再收敛或放行重试（已固化于 `src/worker.test.ts` 回查收敛单测）。
- **并查集合并根必须同步归并组件级附加索引**：多级单据 URL 连通分量合并根时必须同步归并已占用 Bot 集合与 TaskKey 集合并按确定性键序遍历，禁止多轮读取静态快照导致防碰撞失效（已固化于 `src/worker.test.ts` `REQ-15` 回归单测）。
- **严禁对闲置 Bot 全量轮询 `bot chats`**：`bot chats --all` 仅对活跃、活跃 `botHome` 或近 7 天前 20 条已完成链路关联 Bot 按需受限并发拉取（已固化于 `src/worker.test.ts` 选择性会话拉取单测）。
- **模型档位分类必须按非字母数字词边界分词匹配**：严禁裸子串 `.includes()` 匹配，防止 `gemini-3-pro` 误命中 `mini` 被错判为 `light`（已固化于 `src/worker.test.ts` `classifyModelTier` 词边界单测）。
- **沙盒 HTML 面板禁止在 `html` / `body` 上设置 `overflow-x: hidden`**：Blink 内核下会触发滚动容器劫持导致 `sticky` 吸顶失效，必须统一使用 `overflow-x: clip`（已固化于 `src/panel.test.ts` sticky 护栏单测）。
- **严禁让静态 `waiting` 假转圈或截断 `description` 当等待说明**：仅真 `working` 会话或挂载 `running` 子 Worker 的当前轮次节点可展示动态旋转指示，`waitingNote` 仅读取 `rawItem.wait`（已固化于 `src/panel.test.ts` 与 `src/worker.test.ts` 旋转指示隔离单测）。
