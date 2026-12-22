# Harness Lessons Archive

已固化为自动化单测或架构门禁的早期经验规则归档于此，保持仓库根级 `AGENTS.md` 的 `Anti-Patterns & Guardrails` 精简在 15 条以内：

- **禁止首次发送携带 `--retry-request`**：`--retry-request <id>` 仅用于重放宿主已发出的请求标识，首次 `orca agent send` 严禁传入客户端自生 UUID（已固化于 `src/worker.test.ts` 投递幂等单测）。
- **提交入口必须具备双端同步防重入锁**：面板侧与 Worker 侧必须在首个 `await` 前建立同步内存锁，杜绝连点或并发触发重复 mutation（已固化于 `src/panel.test.ts` 与 `src/worker.test.ts`）。
- **不确定错误必须先回查再定性**：捕获 `retry_not_replayable` 或投递超时后，必须回查事项状态/版本/事件及会话记录后再收敛或放行重试（已固化于 `src/worker.test.ts` 回查收敛单测）。
