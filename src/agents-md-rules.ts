import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'

import {
  InboxRpcError,
  type AgentsMdGitDirtyStatus,
  type AgentsMdGuardrailRule,
  type AgentsMdWriteBlockReason,
  type AgentsMdWriteRulePreviewItem,
  type ApplyAgentsMdWriteResult,
  type PipelineTokenDiagnosisDetail,
  type PreviewAgentsMdWriteResult,
  type RegisteredRepoOption
} from './protocol.ts'

export const AGENTS_MD_MAX_LINES = 120
export const AGENTS_MD_MAX_GUARDRAILS = 15

export type GitExecFn = (
  args: readonly string[]
) => Promise<{ code: number; stdout: string; stderr: string }>

export const BEST_PRACTICE_GUARDRAIL_RULES: readonly AgentsMdGuardrailRule[] = [
  {
    id: 'bp_slice_read',
    title: '大文件 rg -n 符号定位与 <=120 行切片读取',
    line: '- [防复发] 禁止对 >250 行源码、测试脚本或大 JSON/日志执行全量读取与连续 >150 行伪分页线性通读 → 必须先用 rg -n / jq 定位行号与字段，再按 <=120 行窗口精准切片读取（根因：单步大输出会瞬间撑爆上下文窗口）。',
    reason: '消除单步 >=10k tokens 读取突刺，将单次文件读取控制在 <4k tokens。',
    source: 'best_practice',
    alertCode: null
  },
  {
    id: 'bp_flash_subagent',
    title: '跨段巨型文件委派轻量 flash 只读子代理调研',
    line: '- [防复发] 禁止在主会话跨多段通读 >800 行巨型文件或执行全仓盲搜污染上下文 → 跨段调研与确定性检索必须委派轻量 flash 只读子代理并仅返回 <=30 行行号索引表（根因：读写隔离保护主会话缓存前缀与低水位）。',
    reason: '保持主会话低上下文水位与热轮次 Prompt Cache 前缀稳定。',
    source: 'best_practice',
    alertCode: null
  },
  {
    id: 'bp_one_call_gates',
    title: '硬门禁与只读探查 1-Call 聚合落盘',
    line: '- [防复发] 禁止将无依赖只读探查与多项机械硬门禁拆成多轮串行调用或向上下文倾倒完整构建日志 → 首轮探查与提交前硬门禁必须分别合并为 1-Call 聚合命令并将完整日志落盘，stdout 仅输出 <=15 行汇总表（根因：压缩往返呼叫轮次并阻断噪音日志堆积）。',
    reason: '将 4~6 次串行检查合并为 1 次调用，显著降低单会话呼叫轮次。',
    source: 'best_practice',
    alertCode: null
  },
  {
    id: 'bp_relay_handoff',
    title: '25 步 / 100k tokens 水位拆棒与 <=15 行薄回传',
    line: '- [防复发] 禁止单会话突破 25 步或 100k tokens 硬水位继续长跑及向协调会话回灌长日志 → 触达水位或跨阶段边界必须写 <1.5k 交接卡收口拆棒，子任务最终仅回传 <=15 行结构化结论卡与证据路径（根因：阻断跨轮次 >200k 上下文滚雪球）。',
    reason: '将 >200k 高耗调用压至 0 次，避免协调主会话上下文跨轮次膨胀。',
    source: 'best_practice',
    alertCode: null
  }
]

export function deriveDiagnosticGuardrailRules(
  detail: Pick<
    PipelineTokenDiagnosisDetail,
    'badge' | 'spikes' | 'cacheBreakpoints' | 'nodeCallsBreakdown' | 'nodeModels'
  >
): AgentsMdGuardrailRule[] {
  const b = detail.badge
  const alerts = new Set(b.alerts ?? [])
  const rules: AgentsMdGuardrailRule[] = []

  if (alerts.has('over_200k') || (b.over200kCalls ?? 0) > 0) {
    rules.push({
      id: 'diag_over_200k_split',
      title: '超 200k 水位管控：25 步 / 100k 拆棒与薄回传',
      line: '- [防复发] 禁止单会话突破 25 步或 100k tokens 硬水位继续跨阶段长跑导致跨入 >200k 区间 → 触达水位或跨阶段边界必须写 <1.5k 交接卡收口拆棒，子任务最终仅回传 <=15 行结构化结论卡与证据路径（根因：消除超长上下文全量重放开销）。',
      reason: `本次任务链出现 ${b.over200kCalls ?? 0} 次 >200k 上下文调用，需通过阶段边界拆棒阻断雪球效应。`,
      source: 'diagnostic_alert',
      alertCode: 'over_200k'
    })
  }

  if (alerts.has('context_spike') || (b.spikeCount ?? 0) > 0 || detail.spikes.length > 0) {
    const topTool = detail.spikes[0]?.toolName ? `（如 ${detail.spikes[0].toolName}）` : ''
    rules.push({
      id: 'diag_context_spike_slice',
      title: '消除单步读取突刺：rg -n 定位与 <=120 行切片',
      line: '- [防复发] 禁止对 >250 行源码、测试脚本或大 JSON/日志执行全量读取与连续 >150 行伪分页线性通读 → 必须先用 rg -n / jq 定位行号与字段，再按 <=120 行窗口精准切片读取（根因：单步大输出会瞬间撑爆上下文窗口）。',
      reason: `本次任务链检测到单步 >=10k 上下文突刺${topTool}，需改为符号定位后小窗口切片读取。`,
      source: 'diagnostic_alert',
      alertCode: 'context_spike'
    })
  }

  const hasHighNodeCalls = detail.nodeCallsBreakdown.some(
    (n) => n.tone === 'warning' || n.tone === 'danger'
  )
  if (alerts.has('high_calls') || hasHighNodeCalls) {
    rules.push({
      id: 'diag_high_calls_batch',
      title: '收敛高频呼叫轮次：只读探查与硬门禁 1-Call 聚合落盘',
      line: '- [防复发] 禁止将无依赖只读探查与多项机械硬门禁拆成多轮串行调用或向上下文倾倒完整构建日志 → 首轮探查与提交前硬门禁必须分别合并为 1-Call 聚合命令并将完整日志落盘，stdout 仅输出 <=15 行汇总表（根因：压缩往返呼叫轮次并阻断噪音日志堆积）。',
      reason: '单会话呼叫次数超出角色健康基线，需合并无依赖探查与门禁命令。',
      source: 'diagnostic_alert',
      alertCode: 'high_calls'
    })
  }

  if (
    alerts.has('low_cache') ||
    (b.hotCacheBreakCount ?? 0) > 0 ||
    detail.cacheBreakpoints.length > 0
  ) {
    rules.push({
      id: 'diag_low_cache_prefix',
      title: '保护 Prompt Cache 前缀：巨型文件委派轻量 flash 子代理',
      line: '- [防复发] 禁止在主会话跨多段通读 >800 行巨型文件或执行全仓盲搜击穿 Prompt Cache 前缀 → 跨段调研与确定性检索必须委派轻量 flash 只读子代理并仅返回 <=30 行行号索引表（根因：读写隔离保护主会话热轮次缓存前缀命中率）。',
      reason: '检测到热轮次 Prompt Cache 命中率偏低或前缀断层，需隔离大范围探索输入。',
      source: 'diagnostic_alert',
      alertCode: 'low_cache'
    })
  }

  if (rules.length === 0) {
    return [BEST_PRACTICE_GUARDRAIL_RULES[0], BEST_PRACTICE_GUARDRAIL_RULES[2]]
  }

  return rules
}

function normalizeGuardrailCoreText(rawLine: string): string {
  let s = rawLine.trim()
  s = s.replace(/^(?:[-*+]|\d+\.)\s+/, '')
  s = s.replace(/[`*_~]/g, '')
  s = s.replace(/^(?:\[防复发\]|【防复发】)\s*/i, '')
  s = s.replace(/≤/g, '<=').replace(/≥/g, '>=')
  s = s.replace(/(?:->|=>|—>|-->|→)/g, '→')
  s = s.toLowerCase()
  s = s.replace(/[\s,.;:!?，。；：！？、（）()【】[\]"'“”‘’|/\\-]+/g, '')
  return s
}

export function computeGuardrailFingerprint(line: string): string {
  const core = normalizeGuardrailCoreText(line)
  return createHash('sha256').update(core, 'utf8').digest('hex').slice(0, 16)
}

function extractSemanticConcepts(rawLine: string): Set<string> {
  const text = rawLine.replace(/≤/g, '<=').replace(/≥/g, '>=').toLowerCase()
  const concepts = new Set<string>()

  if (
    /(?:>250|大文件|伪分页|线性通读|全量读取)/.test(text) &&
    /(?:rg\s*-n|<=120|切片)/.test(text)
  ) {
    concepts.add('concept:large_file_slice')
  }

  if (
    /(?:>800|巨型文件|跨多段|跨段)/.test(text) &&
    /(?:flash|只读子代理|<=30|行号索引|索引表)/.test(text)
  ) {
    concepts.add('concept:flash_subagent_research')
  }

  if (
    /(?:1-call|单条聚合|单次聚合)/.test(text) &&
    /(?:硬门禁|门禁|落盘|<=15)/.test(text)
  ) {
    concepts.add('concept:one_call_batch_gates')
  }

  if (
    /(?:25\s*步|100k|>200k)/.test(text) &&
    /(?:拆棒|交接卡)/.test(text)
  ) {
    concepts.add('concept:context_budget_relay_split')
  }

  if (
    /(?:prompt\s*cache|缓存前缀|缓存命中)/.test(text) &&
    /(?:击穿|前缀稳定|冷输入)/.test(text)
  ) {
    concepts.add('concept:cache_prefix_stability')
  }

  return concepts
}

export function isGuardrailEquivalent(existingLine: string, candidateLine: string): boolean {
  const coreA = normalizeGuardrailCoreText(existingLine)
  const coreB = normalizeGuardrailCoreText(candidateLine)
  if (!coreA || !coreB) {
    return false
  }
  if (coreA === coreB) {
    return true
  }
  if (coreA.length >= 24 && coreB.length >= 24 && (coreA.includes(coreB) || coreB.includes(coreA))) {
    return true
  }
  const conceptsExisting = extractSemanticConcepts(existingLine)
  const conceptsCandidate = extractSemanticConcepts(candidateLine)
  if (conceptsCandidate.size > 0 && conceptsExisting.size > 0) {
    let allCovered = true
    for (const c of conceptsCandidate) {
      if (!conceptsExisting.has(c)) {
        allCovered = false
        break
      }
    }
    if (allCovered) {
      return true
    }
  }
  return false
}

export function sanitizeGuardrailSingleLine(rawLine: string): string {
  const collapsed = rawLine.replace(/\r?\n+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!collapsed) {
    return ''
  }
  if (/^(?:[-*+]|\d+\.)\s+/.test(collapsed)) {
    return collapsed.replace(/^(?:[-*+]|\d+\.)\s+/, '- ')
  }
  return `- ${collapsed}`
}

export function normalizeInputRules(
  rawRules: readonly AgentsMdGuardrailRule[] | undefined | null
): AgentsMdGuardrailRule[] {
  if (!Array.isArray(rawRules)) {
    return []
  }
  const result: AgentsMdGuardrailRule[] = []
  for (let i = 0; i < rawRules.length; i++) {
    const r = rawRules[i]
    if (!r || typeof r.line !== 'string') {
      continue
    }
    const cleanLine = sanitizeGuardrailSingleLine(r.line)
    if (!cleanLine) {
      continue
    }
    const alreadyInBatch = result.some((prev) => isGuardrailEquivalent(prev.line, cleanLine))
    if (alreadyInBatch) {
      continue
    }
    result.push({
      id: typeof r.id === 'string' && r.id.trim() ? r.id.trim() : `rule_${i + 1}`,
      title: typeof r.title === 'string' && r.title.trim() ? r.title.trim() : `防复发护栏 #${i + 1}`,
      line: cleanLine,
      reason: typeof r.reason === 'string' ? r.reason.trim() : '',
      source: r.source === 'diagnostic_alert' ? 'diagnostic_alert' : 'best_practice',
      alertCode:
        r.alertCode === 'over_200k' ||
        r.alertCode === 'high_calls' ||
        r.alertCode === 'low_cache' ||
        r.alertCode === 'context_spike'
          ? r.alertCode
          : null
    })
  }
  return result
}

export function formatGuardrailRulesMarkdown(rules: readonly AgentsMdGuardrailRule[]): string {
  const normalized = normalizeInputRules(rules)
  return normalized.map((r) => r.line).join('\n')
}

export function buildAgentsMdMergePrompt(params: {
  repoDisplayName: string
  targetAgentsMdPath: string
  rules: readonly AgentsMdGuardrailRule[]
  pipelineTitle?: string | null
}): string {
  const normalized = normalizeInputRules(params.rules)
  const rulesBlock = normalized.map((r) => r.line).join('\n')
  const targetPath = params.targetAgentsMdPath.trim() || './AGENTS.md'
  const repoLabel = params.repoDisplayName.trim() || '目标项目'
  const contextLine =
    params.pipelineTitle && params.pipelineTitle.trim()
      ? `- 来源诊断任务: ${params.pipelineTitle.trim()}`
      : '- 来源: Token 健康度最佳实践约束注入'

  return [
    `# 请将以下 Token 防复发护栏安全合入项目根级 AGENTS.md`,
    `- 目标项目: ${repoLabel}`,
    `- 目标文件路径: \`${targetPath}\``,
    contextLine,
    '',
    '## 待合入防复发护栏（Markdown）',
    '```markdown',
    rulesBlock,
    '```',
    '',
    '## 严格合并与容量护栏要求',
    `1. **读取并核对现有结构**：先读取 \`${targetPath}\`。若文件尚不存在，请初始化标准四层骨架（\`## 1. Context Router\` / \`## 2. Hard Gates\` / \`## 3. Product & Domain Soft Constraints\` / \`## 4. Anti-Patterns & Guardrails\`）并将规则填入 \`## 4.\`。`,
    '2. **语义与指纹去重**：逐条比对现有护栏，若已存在相同语义或等价约束，跳过重复项或仅作精炼合并，严禁重复堆砌。',
    `3. **容量硬上限（<=${AGENTS_MD_MAX_LINES} 行 / <=${AGENTS_MD_MAX_GUARDRAILS} 条护栏）**：确保合入后 \`## 4. Anti-Patterns & Guardrails\` 护栏总数 \`<=${AGENTS_MD_MAX_GUARDRAILS}\` 条且整份 \`AGENTS.md\` 总行数 \`<=${AGENTS_MD_MAX_LINES}\` 行（用 \`wc -l\` 校验）。若超出上限，请将早期已固化为单测或 Linter 的旧护栏下沉归档至 \`docs/harness/lessons.md\`。`,
    '4. **边界约束**：仅更新本地文档并展示变更摘要与行数统计，不要自动执行 `git commit`、`git push` 或开具 PR。'
  ].join('\n')
}

export function countLogicalLines(content: string): number {
  if (!content) {
    return 0
  }
  const normalized = content.replace(/\r\n/g, '\n')
  const trimmedTrailing = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized
  if (!trimmedTrailing) {
    return 0
  }
  return trimmedTrailing.split('\n').length
}

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

const defaultGitExec: GitExecFn = (args) =>
  new Promise((resolve) => {
    execFile(
      'git',
      args,
      { shell: false, timeout: 5_000, maxBuffer: 512 * 1024, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === 'number' ? error.code : 1
          resolve({ code, stdout: stdout ?? '', stderr: stderr ?? error.message })
          return
        }
        resolve({ code: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
      }
    )
  })

function extractPorcelainPaths(line: string): string[] {
  if (line.length < 4) {
    return []
  }
  const rest = line.slice(3).trim()
  if (!rest) {
    return []
  }
  const parts = rest.includes(' -> ') ? rest.split(' -> ') : [rest]
  return parts.map((p) => {
    const trimmed = p.trim()
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
      return trimmed.slice(1, -1)
    }
    return trimmed
  })
}

export async function inspectGitDirtyStatus(
  realRepoRoot: string,
  gitExec: GitExecFn = defaultGitExec
): Promise<AgentsMdGitDirtyStatus> {
  const res = await gitExec([
    '-C',
    realRepoRoot,
    'status',
    '--porcelain',
    '--untracked-files=normal'
  ])

  if (res.code !== 0) {
    return {
      isGitRepo: false,
      repoDirty: false,
      agentsMdDirty: false,
      dirtyFilesCount: 0,
      agentsMdStatusCode: null,
      warningMessage: '目标目录未检测到可用的 Git 工作区状态，直写前请确认本地文件备份。'
    }
  }

  const lines = res.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0)
  let agentsMdDirty = false
  let agentsMdStatusCode: string | null = null

  for (const line of lines) {
    const xy = line.slice(0, 2)
    const paths = extractPorcelainPaths(line)
    if (paths.some((p) => p === 'AGENTS.md')) {
      agentsMdDirty = true
      agentsMdStatusCode = xy.trim() || 'M'
      break
    }
  }

  const dirtyFilesCount = lines.length
  const repoDirty = dirtyFilesCount > 0

  let warningMessage: string | null = null
  if (agentsMdDirty) {
    warningMessage = `检测到目标 AGENTS.md 存在未提交的本地改动（Git 状态: ${agentsMdStatusCode}）。为防止静默覆盖未提交工作，需勾选确认后方可合入，或改走「启动 Chat 整理」。`
  } else if (repoDirty) {
    warningMessage = `目标仓库存在 ${dirtyFilesCount} 个未提交改动文件（AGENTS.md 当前无未提交修改）。直写仅更新本地 AGENTS.md，不会自动执行 git commit。`
  }

  return {
    isGitRepo: true,
    repoDirty,
    agentsMdDirty,
    dirtyFilesCount,
    agentsMdStatusCode,
    warningMessage
  }
}

export async function resolveRegisteredRepoTarget(params: {
  repoId: string
  registeredRepos: readonly RegisteredRepoOption[]
}): Promise<{
  repo: RegisteredRepoOption
  realRepoRoot: string
  targetAgentsMdPath: string
}> {
  const id = typeof params.repoId === 'string' ? params.repoId.trim() : ''
  if (!id || id.includes('\0')) {
    throw new InboxRpcError('invalid_params', '请选择有效的 Orca 已登记本地项目。')
  }

  const matched = params.registeredRepos.find((r) => r.repoId === id)
  if (!matched || !matched.repoPath || matched.repoPath.includes('\0')) {
    throw new InboxRpcError(
      'invalid_params',
      '安全拦截：目标仓库不在 Orca 已登记本地项目白名单内，禁止跨目录写入。'
    )
  }

  if (!path.isAbsolute(matched.repoPath)) {
    throw new InboxRpcError('invalid_params', '安全拦截：目标仓库路径必须为绝对路径。')
  }

  let realRepoRoot: string
  try {
    realRepoRoot = await fs.realpath(path.resolve(matched.repoPath))
    const rootStat = await fs.stat(realRepoRoot)
    if (!rootStat.isDirectory()) {
      throw new InboxRpcError('invalid_params', '目标项目路径不是有效目录。')
    }
  } catch (err) {
    if (err instanceof InboxRpcError) {
      throw err
    }
    throw new InboxRpcError('unavailable', '目标本地项目目录不存在或无法访问。')
  }

  const targetAgentsMdPath = path.join(realRepoRoot, 'AGENTS.md')
  if (
    path.dirname(path.resolve(targetAgentsMdPath)) !== realRepoRoot ||
    path.basename(targetAgentsMdPath) !== 'AGENTS.md'
  ) {
    throw new InboxRpcError('invalid_params', '安全拦截：目标文件路径越出仓库根目录。')
  }

  try {
    const lst = await fs.lstat(targetAgentsMdPath)
    if (lst.isSymbolicLink()) {
      throw new InboxRpcError(
        'invalid_params',
        '安全拦截：目标仓库 AGENTS.md 为符号链接（Symlink），已阻断写入以防路径穿越。'
      )
    }
    if (!lst.isFile()) {
      throw new InboxRpcError('invalid_params', '目标 AGENTS.md 不是普通文本文件，已阻断写入。')
    }
    const realTarget = await fs.realpath(targetAgentsMdPath)
    if (realTarget !== targetAgentsMdPath) {
      throw new InboxRpcError('invalid_params', '安全拦截：目标 AGENTS.md 真实路径校验不一致。')
    }
  } catch (err) {
    if (err instanceof InboxRpcError) {
      throw err
    }
    const code = (err as { code?: unknown })?.code
    if (code !== 'ENOENT') {
      throw new InboxRpcError('unavailable', '读取目标 AGENTS.md 状态失败。')
    }
  }

  return {
    repo: {
      repoId: matched.repoId,
      displayName: matched.displayName,
      repoPath: realRepoRoot
    },
    realRepoRoot,
    targetAgentsMdPath
  }
}

function buildSkeletonAgentsMd(displayName: string, ruleLines: readonly string[]): string {
  const titleName = displayName.trim() || 'Project'
  const lines = [
    `# AGENTS.md — ${titleName}`,
    '',
    '## 1. Context Router',
    '- `README.md`: 项目概述、核心目录与本地启动说明。',
    '- `docs/`: 架构契约、实施计划（`docs/plans/`）与经验归档（`docs/harness/lessons.md`）。',
    '',
    '## 2. Hard Gates',
    '- 提交或开具 PR 前，必须在仓库根目录 100% 跑通构建、类型检查、Lint 与自动化测试门禁。',
    '',
    '## 3. Product & Domain Soft Constraints',
    '- 遵循模块职责边界与最小权限原则，严禁硬编码敏感凭据、私有 Token 或本机个人绝对路径。',
    '',
    '## 4. Anti-Patterns & Guardrails',
    ...ruleLines,
    ''
  ]
  return lines.join('\n')
}

type ParsedSection4Info = {
  found: boolean
  headerLineIdx: number
  endLineIdx: number
  sectionGuardrailLines: string[]
  allFileBulletLines: string[]
  insertAtLineIdx: number
}

function parseAgentsMdSection4(lines: readonly string[]): ParsedSection4Info {
  let inFence = false
  let headerLineIdx = -1
  let endLineIdx = lines.length
  const allFileBulletLines: string[] = []

  const section4HeaderRe =
    /^##\s+(?:4(?:\.|\s|、|:|：)\s*(?:Anti-Patterns|反模式|防复发)|Anti-Patterns\s*(?:&|and)\s*Guardrails\b)/i

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) {
      continue
    }
    if (/^(?:[-*+]|\d+\.)\s+\S/.test(trimmed)) {
      allFileBulletLines.push(trimmed)
    }
    if (/^##\s+\S/.test(trimmed)) {
      if (headerLineIdx === -1) {
        if (section4HeaderRe.test(trimmed)) {
          headerLineIdx = i
        }
      } else if (endLineIdx === lines.length) {
        endLineIdx = i
      }
    }
  }

  if (headerLineIdx === -1) {
    return {
      found: false,
      headerLineIdx: -1,
      endLineIdx: lines.length,
      sectionGuardrailLines: [],
      allFileBulletLines,
      insertAtLineIdx: -1
    }
  }

  inFence = false
  const sectionGuardrailLines: string[] = []
  let lastNonEmptyIdx = headerLineIdx

  for (let i = 0; i < endLineIdx; i++) {
    const trimmed = lines[i].trim()
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence
      if (i > headerLineIdx) {
        lastNonEmptyIdx = i
      }
      continue
    }
    if (i <= headerLineIdx) {
      continue
    }
    if (trimmed.length > 0) {
      lastNonEmptyIdx = i
    }
    if (!inFence && /^(?:[-*+]|\d+\.)\s+\S/.test(trimmed)) {
      sectionGuardrailLines.push(trimmed)
    }
  }

  return {
    found: true,
    headerLineIdx,
    endLineIdx,
    sectionGuardrailLines,
    allFileBulletLines,
    insertAtLineIdx: lastNonEmptyIdx + 1
  }
}

function buildUnifiedInsertionDiff(params: {
  fileExists: boolean
  beforeLines: readonly string[]
  insertAtLineIdx: number
  addedLines: readonly string[]
  proposedContent: string
}): string {
  if (params.addedLines.length === 0) {
    return '（无新增行：所选防复发护栏均已存在于目标 AGENTS.md）'
  }

  if (!params.fileExists) {
    const newLines = params.proposedContent.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n')
    return [
      '--- /dev/null',
      '+++ b/AGENTS.md',
      `@@ -0,0 +1,${newLines.length} @@`,
      ...newLines.map((l) => `+${l}`)
    ].join('\n')
  }

  const ctxBeforeStart = Math.max(0, params.insertAtLineIdx - 3)
  const ctxAfterEnd = Math.min(params.beforeLines.length, params.insertAtLineIdx + 2)
  const beforeSlice = params.beforeLines.slice(ctxBeforeStart, params.insertAtLineIdx)
  const afterSlice = params.beforeLines.slice(params.insertAtLineIdx, ctxAfterEnd)
  const oldStart = ctxBeforeStart + 1
  const oldCount = beforeSlice.length + afterSlice.length
  const newCount = oldCount + params.addedLines.length

  return [
    '--- a/AGENTS.md',
    '+++ b/AGENTS.md',
    `@@ -${oldStart},${oldCount} +${oldStart},${newCount} @@`,
    ...beforeSlice.map((l) => ` ${l}`),
    ...params.addedLines.map((l) => `+${l}`),
    ...afterSlice.map((l) => ` ${l}`)
  ].join('\n')
}

export async function previewAgentsMdWrite(params: {
  repoId: string
  rules: readonly AgentsMdGuardrailRule[]
  registeredRepos: readonly RegisteredRepoOption[]
  gitExec?: GitExecFn
}): Promise<PreviewAgentsMdWriteResult> {
  const normalizedRules = normalizeInputRules(params.rules)
  if (normalizedRules.length === 0) {
    throw new InboxRpcError('invalid_params', '请至少勾选 1 条待写入的防复发护栏规则。')
  }

  const { repo, realRepoRoot, targetAgentsMdPath } = await resolveRegisteredRepoTarget({
    repoId: params.repoId,
    registeredRepos: params.registeredRepos
  })

  const dirtyStatus = await inspectGitDirtyStatus(realRepoRoot, params.gitExec)

  let existingContent: string | null = null
  try {
    existingContent = await fs.readFile(targetAgentsMdPath, 'utf8')
  } catch (err) {
    const code = (err as { code?: unknown })?.code
    if (code !== 'ENOENT') {
      throw new InboxRpcError('unavailable', '读取目标 AGENTS.md 内容失败。')
    }
  }

  if (existingContent === null) {
    const items: AgentsMdWriteRulePreviewItem[] = normalizedRules.map((r) => ({
      id: r.id,
      title: r.title,
      line: r.line,
      status: 'to_add',
      matchedExistingLine: null
    }))
    const addedLines = items.map((i) => i.line)
    const proposedContent = buildSkeletonAgentsMd(repo.displayName, addedLines)
    const afterLineCount = countLogicalLines(proposedContent)
    const afterGuardrailCount = addedLines.length

    let blockReason: AgentsMdWriteBlockReason | null = null
    let blockMessage: string | null = null
    if (afterGuardrailCount > AGENTS_MD_MAX_GUARDRAILS) {
      blockReason = 'exceeds_max_guardrails'
      blockMessage = `初始化后 ## 4. 护栏条数将达 ${afterGuardrailCount}/${AGENTS_MD_MAX_GUARDRAILS} 条，超出上限，请精简勾选或改走「启动 Chat 整理」。`
    } else if (afterLineCount > AGENTS_MD_MAX_LINES) {
      blockReason = 'exceeds_max_lines'
      blockMessage = `初始化后整文件将达 ${afterLineCount}/${AGENTS_MD_MAX_LINES} 行，超出上限，请改走「启动 Chat 整理」。`
    }

    const canDirectWrite = blockReason === null
    return {
      repoId: repo.repoId,
      displayName: repo.displayName,
      repoPath: realRepoRoot,
      targetAgentsMdPath,
      fileExists: false,
      mode: canDirectWrite ? 'initialize_skeleton' : 'blocked',
      canDirectWrite,
      blockReason,
      blockMessage,
      baseSha256: null,
      beforeLineCount: 0,
      afterLineCount,
      maxLinesLimit: AGENTS_MD_MAX_LINES,
      beforeGuardrailCount: 0,
      afterGuardrailCount,
      maxGuardrailsLimit: AGENTS_MD_MAX_GUARDRAILS,
      dirtyStatus,
      items,
      diffPreview: buildUnifiedInsertionDiff({
        fileExists: false,
        beforeLines: [],
        insertAtLineIdx: 0,
        addedLines,
        proposedContent
      }),
      proposedContent
    }
  }

  const baseSha256 = sha256Hex(existingContent)
  const eol = existingContent.includes('\r\n') ? '\r\n' : '\n'
  const normalizedExisting = existingContent.replace(/\r\n/g, '\n')
  const beforeLines = normalizedExisting.endsWith('\n')
    ? normalizedExisting.slice(0, -1).split('\n')
    : normalizedExisting.length > 0
      ? normalizedExisting.split('\n')
      : []
  const beforeLineCount = countLogicalLines(existingContent)
  const sec4 = parseAgentsMdSection4(beforeLines)

  const comparisonPool = sec4.found ? sec4.sectionGuardrailLines : sec4.allFileBulletLines
  const items: AgentsMdWriteRulePreviewItem[] = normalizedRules.map((r) => {
    const matched = comparisonPool.find((existingLine) => isGuardrailEquivalent(existingLine, r.line))
    if (matched) {
      return {
        id: r.id,
        title: r.title,
        line: r.line,
        status: 'skipped_duplicate',
        matchedExistingLine: matched
      }
    }
    return {
      id: r.id,
      title: r.title,
      line: r.line,
      status: 'to_add',
      matchedExistingLine: null
    }
  })

  const addedLines = items.filter((i) => i.status === 'to_add').map((i) => i.line)
  const beforeGuardrailCount = sec4.sectionGuardrailLines.length

  if (!sec4.found) {
    return {
      repoId: repo.repoId,
      displayName: repo.displayName,
      repoPath: realRepoRoot,
      targetAgentsMdPath,
      fileExists: true,
      mode: 'blocked',
      canDirectWrite: false,
      blockReason: 'missing_section_4',
      blockMessage:
        '目标 AGENTS.md 未包含标准「## 4. Anti-Patterns & Guardrails」章节锚点。为防止破坏现有自定义结构已阻断盲写，请点击下方「启动 Chat 写入」交由 AI 对齐结构并合入。',
      baseSha256,
      beforeLineCount,
      afterLineCount: beforeLineCount + addedLines.length,
      maxLinesLimit: AGENTS_MD_MAX_LINES,
      beforeGuardrailCount: 0,
      afterGuardrailCount: addedLines.length,
      maxGuardrailsLimit: AGENTS_MD_MAX_GUARDRAILS,
      dirtyStatus,
      items,
      diffPreview:
        '（已阻断直写：未定位到 ## 4. Anti-Patterns & Guardrails 锚点，建议改走「启动 Chat 写入」）',
      proposedContent: existingContent
    }
  }

  if (addedLines.length === 0) {
    return {
      repoId: repo.repoId,
      displayName: repo.displayName,
      repoPath: realRepoRoot,
      targetAgentsMdPath,
      fileExists: true,
      mode: 'noop_all_duplicates',
      canDirectWrite: false,
      blockReason: 'no_new_rules',
      blockMessage: '所选规则均已在目标 AGENTS.md 中存在等价条款，已自动跳过，无需重复写入。',
      baseSha256,
      beforeLineCount,
      afterLineCount: beforeLineCount,
      maxLinesLimit: AGENTS_MD_MAX_LINES,
      beforeGuardrailCount,
      afterGuardrailCount: beforeGuardrailCount,
      maxGuardrailsLimit: AGENTS_MD_MAX_GUARDRAILS,
      dirtyStatus,
      items,
      diffPreview: '（无新增变更：所选规则均已存在等价护栏条款）',
      proposedContent: existingContent
    }
  }

  const nextLines = [
    ...beforeLines.slice(0, sec4.insertAtLineIdx),
    ...addedLines,
    ...beforeLines.slice(sec4.insertAtLineIdx)
  ]
  const proposedContent = `${nextLines.join(eol)}${eol}`
  const afterLineCount = countLogicalLines(proposedContent)
  const afterGuardrailCount = beforeGuardrailCount + addedLines.length

  let blockReason: AgentsMdWriteBlockReason | null = null
  let blockMessage: string | null = null
  if (afterGuardrailCount > AGENTS_MD_MAX_GUARDRAILS) {
    blockReason = 'exceeds_max_guardrails'
    blockMessage = `合入后 ## 4. 护栏总数将达 ${afterGuardrailCount}/${AGENTS_MD_MAX_GUARDRAILS} 条（超出 ${AGENTS_MD_MAX_GUARDRAILS} 条硬上限）。已阻断直接追加，请改走「启动 Chat 写入」将早期已固化为单测/Linter 的护栏下沉至 docs/harness/lessons.md。`
  } else if (afterLineCount > AGENTS_MD_MAX_LINES) {
    blockReason = 'exceeds_max_lines'
    blockMessage = `合入后整份 AGENTS.md 将达 ${afterLineCount}/${AGENTS_MD_MAX_LINES} 行（超出 ${AGENTS_MD_MAX_LINES} 行硬上限）。已阻断直接追加，请改走「启动 Chat 写入」精简或下沉 docs/harness/lessons.md。`
  }

  const canDirectWrite = blockReason === null
  return {
    repoId: repo.repoId,
    displayName: repo.displayName,
    repoPath: realRepoRoot,
    targetAgentsMdPath,
    fileExists: true,
    mode: canDirectWrite ? 'insert_section_4' : 'blocked',
    canDirectWrite,
    blockReason,
    blockMessage,
    baseSha256,
    beforeLineCount,
    afterLineCount,
    maxLinesLimit: AGENTS_MD_MAX_LINES,
    beforeGuardrailCount,
    afterGuardrailCount,
    maxGuardrailsLimit: AGENTS_MD_MAX_GUARDRAILS,
    dirtyStatus,
    items,
    diffPreview: buildUnifiedInsertionDiff({
      fileExists: true,
      beforeLines,
      insertAtLineIdx: sec4.insertAtLineIdx,
      addedLines,
      proposedContent
    }),
    proposedContent
  }
}

export async function applyAgentsMdWrite(params: {
  repoId: string
  rules: readonly AgentsMdGuardrailRule[]
  expectedBaseSha256: string | null
  acknowledgeDirty: boolean
  registeredRepos: readonly RegisteredRepoOption[]
  gitExec?: GitExecFn
}): Promise<ApplyAgentsMdWriteResult> {
  const preview = await previewAgentsMdWrite({
    repoId: params.repoId,
    rules: params.rules,
    registeredRepos: params.registeredRepos,
    gitExec: params.gitExec
  })

  if (preview.baseSha256 !== (params.expectedBaseSha256 ?? null)) {
    throw new InboxRpcError(
      'conflict',
      '目标 AGENTS.md 在预览期间发生了外部修改，请重新打开预览确认最新 Diff 后再写入。'
    )
  }

  if (preview.dirtyStatus.agentsMdDirty && !params.acknowledgeDirty) {
    throw new InboxRpcError(
      'conflict',
      '目标 AGENTS.md 存在未提交的本地 Git 改动，请先在预览框勾选风险确认后再执行写入。'
    )
  }

  if (!preview.canDirectWrite || (preview.mode !== 'initialize_skeleton' && preview.mode !== 'insert_section_4')) {
    throw new InboxRpcError(
      'invalid_params',
      preview.blockMessage || '当前目标 AGENTS.md 不满足安全直写门禁，请改走「启动 Chat 写入」。'
    )
  }

  // Final symlink re-check right before atomic write to mitigate TOCTOU race
  await resolveRegisteredRepoTarget({
    repoId: params.repoId,
    registeredRepos: params.registeredRepos
  })

  const tmpName = `.AGENTS.md.orca-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const tmpPath = path.join(preview.repoPath, tmpName)

  try {
    await fs.writeFile(tmpPath, preview.proposedContent, 'utf8')
    await fs.rename(tmpPath, preview.targetAgentsMdPath)
  } catch (err) {
    try {
      await fs.unlink(tmpPath)
    } catch {
      // ignore cleanup failure
    }
    throw new InboxRpcError(
      'action_failed',
      `原子写入 AGENTS.md 失败：${err instanceof Error ? err.message : String(err)}`
    )
  }

  const addedCount = preview.items.filter((i) => i.status === 'to_add').length
  const skippedDuplicateCount = preview.items.filter((i) => i.status === 'skipped_duplicate').length

  return {
    ok: true,
    targetAgentsMdPath: preview.targetAgentsMdPath,
    addedCount,
    skippedDuplicateCount,
    afterLineCount: preview.afterLineCount,
    afterGuardrailCount: preview.afterGuardrailCount,
    mode: preview.mode
  }
}
