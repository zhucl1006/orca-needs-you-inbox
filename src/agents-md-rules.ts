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
    alertCode: null,
    evidenceTag: null
  },
  {
    id: 'bp_flash_subagent',
    title: '跨段巨型文件委派轻量 flash 只读子代理调研',
    line: '- [防复发] 禁止在主会话跨多段通读 >800 行巨型文件或执行全仓盲搜污染上下文 → 跨段调研与确定性检索必须委派轻量 flash 只读子代理并仅返回 <=30 行行号索引表（根因：读写隔离保护主会话缓存前缀与低水位）。',
    reason: '保持主会话低上下文水位与热轮次 Prompt Cache 前缀稳定。',
    source: 'best_practice',
    alertCode: null,
    evidenceTag: null
  },
  {
    id: 'bp_one_call_gates',
    title: '硬门禁与只读探查 1-Call 聚合落盘',
    line: '- [防复发] 禁止将无依赖只读探查与多项机械硬门禁拆成多轮串行调用或向上下文倾倒完整构建日志 → 首轮探查与提交前硬门禁必须分别合并为 1-Call 聚合命令并将完整日志落盘，stdout 仅输出 <=15 行汇总表（根因：压缩往返呼叫轮次并阻断噪音日志堆积）。',
    reason: '将 4~6 次串行检查合并为 1 次调用，显著降低单会话呼叫轮次。',
    source: 'best_practice',
    alertCode: null,
    evidenceTag: null
  },
  {
    id: 'bp_relay_handoff',
    title: '25 步 / 100k tokens 水位拆棒与 <=15 行薄回传',
    line: '- [防复发] 禁止单会话突破 25 步或 100k tokens 硬水位继续长跑及向协调会话回灌长日志 → 触达水位或跨阶段边界必须写 <1.5k 交接卡收口拆棒，子任务最终仅回传 <=15 行结构化结论卡与证据路径（根因：阻断跨轮次 >200k 上下文滚雪球）。',
    reason: '将 >200k 高耗调用压至 0 次，避免协调主会话上下文跨轮次膨胀。',
    source: 'best_practice',
    alertCode: null,
    evidenceTag: null
  }
]

function formatCompactTokensForRule(tokens: number): string {
  const safe = Number.isFinite(tokens) ? Math.max(0, tokens) : 0
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(2)}M`
  }
  if (safe >= 1_000) {
    return `${(safe / 1_000).toFixed(1)}k`
  }
  return `${Math.round(safe)}`
}

function sanitizeLabelForRule(raw: string | undefined | null, fallback: string): string {
  if (typeof raw !== 'string') {
    return fallback
  }
  const cleaned = raw
    .replace(/[\r\n`]+/g, ' ')
    .replace(/(?:\/Users\/|\/home\/|[A-Za-z]:\\)\S+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) {
    return fallback
  }
  return cleaned.length > 40 ? `${cleaned.slice(0, 39)}…` : cleaned
}

export function deriveDiagnosticGuardrailRules(
  detail: Pick<
    PipelineTokenDiagnosisDetail,
    | 'badge'
    | 'spikes'
    | 'cacheBreakpoints'
    | 'nodeCallsBreakdown'
    | 'nodeModels'
    | 'nodeOver200kBreakdown'
  >
): AgentsMdGuardrailRule[] {
  const b = detail.badge
  const alerts = new Set(b.alerts ?? [])
  const rules: AgentsMdGuardrailRule[] = []

  // 1) >200k high-water node attribution
  const rawOverNodes =
    detail.nodeOver200kBreakdown ??
    (detail as { over200kByNode?: PipelineTokenDiagnosisDetail['nodeOver200kBreakdown'] })
      .over200kByNode ??
    []
  const overNodes = [...rawOverNodes]
    .filter((n) => n.isOver200k || (n.over200kCalls ?? 0) > 0)
    .sort(
      (a, b2) =>
        (b2.peakContextTokens ?? 0) - (a.peakContextTokens ?? 0) ||
        (b2.over200kCalls ?? 0) - (a.over200kCalls ?? 0)
    )
  if (alerts.has('over_200k') || (b.over200kCalls ?? 0) > 0 || overNodes.length > 0) {
    const topOver = overNodes[0]
    const overNodeLabel = topOver ? sanitizeLabelForRule(topOver.nodeLabel, '') : ''
    const peakTokens = Math.max(topOver?.peakContextTokens ?? 0, b.peakContextTokens ?? 0)
    const peakStr = peakTokens > 0 ? formatCompactTokensForRule(peakTokens) : '>200k'
    const overCalls =
      (b.over200kCalls ?? 0) > 0 ? b.over200kCalls : Math.max(1, topOver?.over200kCalls ?? 1)
    const nodeTarget = overNodeLabel
      ? `${overNodeLabel}${overNodes.length > 1 ? ` 等 ${overNodes.length} 个` : ' 等'}节点`
      : '执行节点'
    const evidenceTag = overNodeLabel
      ? `实测证据：${overNodeLabel} 峰值 ${peakStr}（>200k 共 ${overCalls} 次）`
      : `实测证据：峰值 ${peakStr}（>200k 共 ${overCalls} 次）`
    rules.push({
      id: 'diag_over_200k_split',
      title: `硬水位拆棒熔断：${overNodeLabel ? `${overNodeLabel} 峰值 ${peakStr}` : `峰值 ${peakStr}`}（>200k ${overCalls} 次）`,
      line: `- [防复发] 禁止 ${nodeTarget} 单会话突破 25 步或 100k tokens 硬水位继续跨阶段长跑导致跨入 >200k 区间（本链实测峰值 ${peakStr} · 越界 ${overCalls} 次） → 触达水位或阶段边界必须立即写 <1.5k 交接卡收口拆棒，子任务最终仅回传 <=15 行结构化结论卡。`,
      reason: `${evidenceTag}，需通过 25 步 / 100k 硬水位拆棒熔断阻断超长上下文重放。`,
      source: 'diagnostic_alert',
      alertCode: 'over_200k',
      evidenceTag
    })
  }

  // 2) Single-step context spike attribution
  const sortedSpikes = [...(detail.spikes ?? [])].sort(
    (a, b2) => (b2.deltaTokens ?? 0) - (a.deltaTokens ?? 0)
  )
  if (alerts.has('context_spike') || (b.spikeCount ?? 0) > 0 || sortedSpikes.length > 0) {
    const topSpike = sortedSpikes[0]
    const totalSpikes = Math.max(b.spikeCount ?? 0, sortedSpikes.length)
    if (topSpike) {
      const spNode = sanitizeLabelForRule(topSpike.nodeLabel, '执行节点')
      const spTool = sanitizeLabelForRule(topSpike.toolName, '工具调用')
      const deltaStr = `+${formatCompactTokensForRule(topSpike.deltaTokens)}`
      const stepStr =
        topSpike.stepTokens > 0 ? `步水位 ${formatCompactTokensForRule(topSpike.stepTokens)}` : ''
      const evidenceTag = `实测证据：${spNode} 调用 ${spTool} 单步暴涨 ${deltaStr}${
        stepStr
          ? `（${stepStr}${totalSpikes > 1 ? ` · 共 ${totalSpikes} 处` : ''}）`
          : totalSpikes > 1
            ? `（共 ${totalSpikes} 处）`
            : ''
      }`
      rules.push({
        id: 'diag_context_spike_slice',
        title: `消除 ${spNode} 单步突刺（${deltaStr}）：大文件 rg -n 切片与大 JSON jq 投影`,
        line: `- [防复发] 禁止在 ${spNode} 等节点通过 ${spTool} 对 >250 行源码/脚本或大 JSON/日志执行全量读取与连续 >150 行伪分页线性通读（本链实测单步暴涨 ${deltaStr}${stepStr ? ` · ${stepStr}` : ''}） → 必须先用 rg -n 定位行号或 jq 按字段投影，再按 <=120 行窗口精准切片读取。`,
        reason: `${evidenceTag}，需将大文件读取与大 JSON 输出收敛为符号定位切片及字段投影。`,
        source: 'diagnostic_alert',
        alertCode: 'context_spike',
        evidenceTag
      })
    } else {
      const evidenceTag = `实测证据：检出 ${totalSpikes} 处 >=10k 单步上下文突刺`
      rules.push({
        id: 'diag_context_spike_slice',
        title: `消除单步读取突刺（实测 ${totalSpikes} 处）：rg -n 切片与 jq 字段投影`,
        line: `- [防复发] 禁止对 >250 行源码、测试脚本或大 JSON/日志执行全量读取与连续 >150 行伪分页线性通读（本链实测 ${totalSpikes} 处 >=10k 突刺） → 必须先用 rg -n 定位行号或 jq 按字段投影，再按 <=120 行窗口精准切片读取。`,
        reason: `${evidenceTag}，需改为符号定位后小窗口切片读取。`,
        source: 'diagnostic_alert',
        alertCode: 'context_spike',
        evidenceTag
      })
    }
  }

  // 3) Single-session high calls attribution against role baseline
  const offendingCallNodes = (detail.nodeCallsBreakdown ?? [])
    .map((n) => {
      const peak = n.peakSessionCalls ?? n.llmCalls
      const limit = n.baselineLimit ?? (n.isExperiential ? 40 : 25)
      return {
        ...n,
        peak,
        limit,
        excess: peak - limit
      }
    })
    .filter((n) => n.tone === 'warning' || n.tone === 'danger' || n.peak > n.limit)
    .sort((a, b2) => b2.excess - a.excess || b2.peak - a.peak)

  if (alerts.has('high_calls') || offendingCallNodes.length > 0) {
    const topCall = offendingCallNodes[0]
    if (topCall) {
      const callNode = sanitizeLabelForRule(topCall.nodeLabel, '高频节点')
      const roleLabel = topCall.isExperiential ? '实测类基线' : '常规基线'
      const compareStr = `${topCall.peak} 呼 > ${topCall.limit} 呼基线`
      const evidenceTag = `实测证据：${callNode} 单会话 ${compareStr}${
        offendingCallNodes.length > 1 ? `（共 ${offendingCallNodes.length} 个节点超基线）` : ''
      }`
      rules.push({
        id: 'diag_high_calls_batch',
        title: `收敛 ${callNode} 高频呼叫（${compareStr}）：探查与硬门禁 1-Call 聚合落盘`,
        line: `- [防复发] 禁止 ${callNode} 等角色将无依赖只读探查与多项机械硬门禁拆成多轮串行调用或向上下文倾倒完整日志（本链实测单会话 ${topCall.peak} 呼 > ${topCall.limit} 呼${roleLabel}） → 首轮探查与提交前硬门禁必须分别合并为 1-Call 聚合命令并将完整日志落盘 /tmp，stdout 仅输出 <=15 行汇总表。`,
        reason: `${evidenceTag}，需通过 1-Call 聚合只读探查与聚合门禁落盘压缩单会话呼叫轮次。`,
        source: 'diagnostic_alert',
        alertCode: 'high_calls',
        evidenceTag
      })
    } else {
      const fallbackNode = b.peakNodeLabel
        ? sanitizeLabelForRule(b.peakNodeLabel, '执行节点')
        : '执行节点'
      const fallbackCalls = b.peakNodeCalls ?? b.llmCalls ?? 26
      const evidenceTag = `实测证据：${fallbackNode} 单会话 ${fallbackCalls} 呼超出健康基线`
      rules.push({
        id: 'diag_high_calls_batch',
        title: `收敛 ${fallbackNode} 高频呼叫（实测 ${fallbackCalls} 呼）：探查与硬门禁 1-Call 聚合落盘`,
        line: `- [防复发] 禁止 ${fallbackNode} 等角色将无依赖只读探查与多项机械硬门禁拆成多轮串行调用或向上下文倾倒完整日志（本链实测单会话 ${fallbackCalls} 呼超出角色基线） → 首轮探查与提交前硬门禁必须分别合并为 1-Call 聚合命令并将完整日志落盘 /tmp，stdout 仅输出 <=15 行汇总表。`,
        reason: `${evidenceTag}，需合并无依赖探查与门禁命令。`,
        source: 'diagnostic_alert',
        alertCode: 'high_calls',
        evidenceTag
      })
    }
  }

  // 4) Cache attribution two-way split: >5m TTL cooldown drop vs hot-turn low hit rate / hot prefix break
  const allBps = detail.cacheBreakpoints ?? []
  const ttlBreakpoints = allBps.filter(
    (bp) =>
      bp.category === 'ttl_expired' ||
      (bp.pauseSeconds !== null && bp.pauseSeconds >= 300) ||
      (typeof bp.deltaMs === 'number' && bp.deltaMs >= 300_000)
  )
  const hotBreakpoints = allBps.filter(
    (bp) => bp.category === 'hot_prefix_break' || (!ttlBreakpoints.includes(bp) && bp.category !== 'ttl_expired')
  )
  const rawTtlCount =
    (b as { ttlBreakCount?: number }).ttlBreakCount ?? b.ttlCacheDropCount
  const ttlCount =
    typeof rawTtlCount === 'number'
      ? Math.max(rawTtlCount, ttlBreakpoints.length)
      : ttlBreakpoints.length
  const rawHotCount = b.hotCacheBreakCount
  const hotCount =
    typeof rawHotCount === 'number'
      ? Math.max(rawHotCount, hotBreakpoints.length)
      : hotBreakpoints.length
  const rawHotRate =
    (b as { hotCacheHitRate?: number | null }).hotCacheHitRate ?? b.cacheHitRate
  const hotRate =
    typeof rawHotRate === 'number' && Number.isFinite(rawHotRate) ? Math.round(rawHotRate) : null

  if (ttlCount > 0) {
    const coldReplaySum = ttlBreakpoints.reduce(
      (acc, bp) => acc + (bp.coldInputTokens > 0 ? bp.coldInputTokens : 0),
      0
    )
    const ttlNode = ttlBreakpoints[0]?.nodeLabel
      ? sanitizeLabelForRule(ttlBreakpoints[0].nodeLabel, '')
      : ''
    const coldStr =
      coldReplaySum > 0 ? ` · 冷重放 +${formatCompactTokensForRule(coldReplaySum)}` : ''
    const evidenceTag = `实测证据：>5m 冷却断层 ${ttlCount} 次${
      coldReplaySum > 0
        ? `（冷重放 +${formatCompactTokensForRule(coldReplaySum)}${ttlNode ? ` · ${ttlNode}` : ''}）`
        : ttlNode
          ? `（${ttlNode}）`
          : ''
    }`
    rules.push({
      id: 'diag_cache_ttl_cooldown',
      title: `防 >5m 冷却断层冷重放（实测 ${ttlCount} 次${coldStr}）：主会话瘦身与跨等待期拆棒`,
      line: `- [防复发] 禁止${ttlNode ? ` ${ttlNode} 等` : ''}长上下文会话携带臃肿历史跨 >5m 外部等待期（审批/CI/子任务）原会话续跑引发 Prompt Cache TTL 冷却断层冷重放（本链实测断层 ${ttlCount} 次${coldStr}） → 跨等待期前必须先沉淀精简交接摘要瘦身主会话或拆棒启新会话承接。`,
      reason: `${evidenceTag}，需在跨 >5m 等待期前瘦身主会话或拆棒阻断历史前缀全量冷重放。`,
      source: 'diagnostic_alert',
      alertCode: 'low_cache',
      evidenceTag
    })
  }

  const isHotCacheAnomaly =
    hotCount > 0 ||
    (hotRate !== null && hotRate < 70 && (alerts.has('low_cache') || hotRate < 50)) ||
    (alerts.has('low_cache') && ttlCount === 0)

  if (isHotCacheAnomaly) {
    const hotBp = hotBreakpoints[0]
    const hotNode = hotBp?.nodeLabel ? sanitizeLabelForRule(hotBp.nodeLabel, '') : ''
    const ratePhrase = hotRate !== null ? `热命中率 ${hotRate}%` : '热轮次前缀击穿'
    const breakPhrase = hotCount > 0 ? ` · 热前缀击穿 ${hotCount} 次` : ''
    const evidenceTag = `实测证据：${ratePhrase}${breakPhrase}${
      hotNode ? `（${hotNode}${hotBp?.stepLabel ? ` ${hotBp.stepLabel}` : ''}）` : ''
    }`
    rules.push({
      id: 'diag_cache_hot_prefix',
      title: `锁定热轮次缓存前缀（实测 ${ratePhrase}）：禁止中途动态切工具或改系统前缀`,
      line: `- [防复发] 禁止在${hotNode ? ` ${hotNode} 等` : ''}热执行轮次中途动态切换工具集/MCP 或注入浮动时间戳改写系统前缀击穿 Prompt Cache（本链实测${ratePhrase}${breakPhrase}） → 必须全程锁定静态系统提示词与工具前缀，保持连续热轮次高缓存复用。`,
      reason: `${evidenceTag}，需锁定静态前缀并杜绝热轮次中途动态增删工具或改写系统提示词。`,
      source: 'diagnostic_alert',
      alertCode: 'low_cache',
      evidenceTag
    })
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
    /(?:>5m|5\s*分钟|ttl|冷却断层|外部等待期)/.test(text) &&
    /(?:冷重放|瘦身|跨等待期)/.test(text)
  ) {
    concepts.add('concept:cache_ttl_cooldown')
  }

  if (
    /(?:25\s*步|100k|>200k)/.test(text) &&
    /(?:拆棒|交接卡)/.test(text) &&
    !concepts.has('concept:cache_ttl_cooldown')
  ) {
    concepts.add('concept:context_budget_relay_split')
  }

  if (
    /(?:锁定静态|动态切换工具|动态增删|热执行轮次|热命中率)/.test(text) &&
    /(?:prompt\s*cache|前缀)/.test(text)
  ) {
    concepts.add('concept:cache_hot_prefix_lock')
  } else if (
    /(?:prompt\s*cache|缓存前缀|缓存命中)/.test(text) &&
    /(?:击穿|前缀稳定|冷输入)/.test(text) &&
    !concepts.has('concept:cache_ttl_cooldown')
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
          : null,
      evidenceTag:
        typeof r.evidenceTag === 'string' && r.evidenceTag.trim() ? r.evidenceTag.trim() : null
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
