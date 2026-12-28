import { statSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  areTaskKeysSuffixCompatible,
  buildItemSliceKey,
  classifyAuthoritativeTriggerToken,
  extractItemOwnTaskKey,
  extractTaskKey,
  normalizeChatId,
  normalizeDispatchRef,
  pickCanonicalTaskKey,
  toEpochMs,
  type ChatTriggerOrigin,
  type RawBotSummary,
  type RawCompletedDispatchRecord,
  type RawTerminalEntry,
  type RawWorktreeEntry
} from './domain.ts'
import {
  deriveDiagnosticGuardrailRules,
  formatGuardrailRulesMarkdown
} from './agents-md-rules.ts'
import {
  COMPLETED_RETENTION_MS,
  MAX_TOKEN_CACHE_SESSIONS,
  type ModelTier,
  type PipelineTokenBadgeSummary,
  type PipelineTokenDiagnosisDetail,
  type RelayNode,
  type TokenAlertCode,
  type TokenBillQuality,
  type TokenBotModelBreakdown,
  type TokenBotSummary,
  type TokenCacheBreakCategory,
  type TokenCacheBreakpoint,
  type TokenContextSpike,
  type TokenHealthTone,
  type TokenNodeModelSummary,
  type TokenNodeOver200kSummary,
  type TokenRelayNodeSummary,
  type WorkerPod
} from './protocol.ts'

export const DEFAULT_TOKEN_SOFT_BUDGET_MS = 1500
const HOME_WINDOW_PRE_PAD_MS = 2000
const HOME_WINDOW_POST_CLOSE_PAD_MS = 30_000
const MAX_TOOL_ARGS_CHARS = 120
const MAX_OPTIMIZATION_PROMPT_CHARS = 6000
const SPIKE_THRESHOLD_TOKENS = 10_000
const DANGER_SPIKE_THRESHOLD_TOKENS = 40_000
const OVER_200K_THRESHOLD = 200_000
const CACHE_TTL_EXPIRY_MS = 5 * 60 * 1000
const REGULAR_NODE_CALLS_HEALTHY_MAX = 25
const REGULAR_NODE_CALLS_WARNING_MAX = 40
const EXPERIENTIAL_NODE_CALLS_HEALTHY_MAX = 40
const EXPERIENTIAL_NODE_CALLS_WARNING_MAX = 60
const BILL_FINGERPRINT_SCHEMA = 'v4'
const AGY_MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024

function isSafePathSegmentId(id: string): boolean {
  if (typeof id !== 'string') {
    return false
  }
  const trimmed = id.trim()
  if (
    !trimmed ||
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    trimmed.includes('\0')
  ) {
    return false
  }
  return path.basename(trimmed) === trimmed
}

function isTranscriptWithinSizeLimit(transcriptPath: string | null): transcriptPath is string {
  if (!transcriptPath) {
    return false
  }
  try {
    const st = statSync(transcriptPath)
    return st.isFile() && st.size <= AGY_MAX_TRANSCRIPT_BYTES
  } catch {
    return false
  }
}

export function isExperientialNodeLabel(nodeLabel: string): boolean {
  return /体验官|实测/i.test(nodeLabel)
}

export function evaluateNodeCallSeverity(
  nodeLabel: string,
  llmCalls: number
): {
  isExperiential: boolean
  healthyMax: number
  warningMax: number
  tone: 'healthy' | 'warning' | 'danger'
  severity: 0 | 1 | 2
} {
  const isExperiential = isExperientialNodeLabel(nodeLabel)
  const healthyMax = isExperiential
    ? EXPERIENTIAL_NODE_CALLS_HEALTHY_MAX
    : REGULAR_NODE_CALLS_HEALTHY_MAX
  const warningMax = isExperiential
    ? EXPERIENTIAL_NODE_CALLS_WARNING_MAX
    : REGULAR_NODE_CALLS_WARNING_MAX
  if (llmCalls > warningMax) {
    return { isExperiential, healthyMax, warningMax, tone: 'danger', severity: 2 }
  }
  if (llmCalls > healthyMax) {
    return { isExperiential, healthyMax, warningMax, tone: 'warning', severity: 1 }
  }
  return { isExperiential, healthyMax, warningMax, tone: 'healthy', severity: 0 }
}

export function buildTokenBadgeSignature(
  badge: PipelineTokenBadgeSummary | null | undefined
): string {
  if (!badge) {
    return 'none'
  }
  return [
    badge.tone,
    badge.llmCalls,
    badge.peakNodeCalls ?? 'na',
    badge.peakNodeLabel ?? '',
    badge.callAlertTone ?? '',
    badge.totalInputTokens,
    badge.totalOutputTokens,
    badge.totalCacheReadTokens ?? 'na',
    badge.peakContextTokens,
    badge.over200kCalls,
    badge.cacheHitRate ?? 'na',
    badge.overallCacheHitRate ?? 'na',
    badge.warmLlmCalls ?? 'na',
    badge.ttlCacheDropCount ?? 0,
    badge.hotCacheBreakCount ?? 0,
    badge.spikeCount,
    badge.isEstimated ? '1' : '0',
    (badge.alerts ?? []).join(','),
    badge.reusedSessionCount ?? 0,
    (badge.reusedPrimaryTaskKeys ?? []).join(',')
  ].join('|')
}

export type TokenDataSourcesConfig = {
  orcaDataDir?: string
  claudeProjectsDir?: string
  codexSessionsDir?: string
}

export type TokenStep = {
  timestampMs: number | null
  uncachedInputTokens: number
  cacheWriteInputTokens: number
  cacheReadInputTokens: number
  totalOutputTokens: number
  thinkingTokens: number | null
  visibleOutputTokens: number | null
  totalInputTokens: number
  logModel: string | null
  isEstimated: boolean
}

export type TokenSummaryCacheEntry = {
  cacheKey: string
  fingerprint: string
  billFilePath: string
  provider: string
  model: string
  tier: ModelTier
  quality: TokenBillQuality
  sourceHint: string | null
  llmCalls: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCacheReadTokens: number
  warmLlmCalls?: number
  warmInputTokens?: number
  warmCacheReadTokens?: number
  nonTtlWarmCalls?: number
  nonTtlWarmInputTokens?: number
  nonTtlWarmCacheReadTokens?: number
  ttlCacheDropCount?: number
  hotCacheBreakCount?: number
  thinkingTokens: number | null
  peakContextTokens: number
  over200kCalls: number
  spikeCount: number
  maxSpikeDelta: number
  hasContinuousCalls: boolean
  lastAccessedAt: number
}

export type TokenPipelineTarget = {
  pipelineKey: string
  taskKey: string | null
  title: string
  isCompleted: boolean
  relayChain: RelayNode[]
  workerPods: WorkerPod[]
  homeChatIds?: ReadonlySet<string>
  worktreeSelectors?: readonly string[]
  updatedAt: number
}

export type TokenDiagnosticsMetrics = {
  billReads: number
  journalToolCallQueries: number
  cacheHits: number
}

type TimeWindow = {
  startMs: number
  endMs: number
  isOpenEnded: boolean
  stableKey: string
}

type CandidateNodeAffiliation = {
  nodeId: string | null
  botId: string | null
  botDisplayName: string
  round: number
  hopOrder: number
  scopeHint: string | null
}

type SessionCandidate = {
  sessionId: string
  nodeLabel: string
  isHomeChat: boolean
  timeWindows: TimeWindow[]
  affiliation?: CandidateNodeAffiliation
  allAffiliations?: CandidateNodeAffiliation[]
}

type SessionRecordMeta = {
  sessionId: string
  provider: string
  accountHome: string | null
  adoptedNativeId: string | null
  optionsModel: string | null
  resumeCursorModel: string | null
  effort: string | null
  isSettled: boolean
  workspaceSelector: string | null
  localWorkspacePath: string | null
}

type SessionParseResult = {
  quality: TokenBillQuality
  billFilePath: string | null
  fingerprint: string | null
  sourceHint: string | null
  steps: TokenStep[]
  logModel: string | null
}

type SessionEvaluation = {
  candidate: SessionCandidate
  meta: SessionRecordMeta | null
  summary: TokenSummaryCacheEntry
  steps: TokenStep[]
  providerLabel: string
  tierHint: string | null
}

export function resolveOrcaDataDir(override?: string): string {
  if (override && override.trim()) {
    return override.trim()
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'orca')
  }
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'orca')
  }
  return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'orca')
}

const LIGHT_MODEL_TOKENS = new Set(['flash', 'mini', 'haiku', 'lite', 'nano'])
const HEAVY_MODEL_TOKENS = new Set([
  'opus',
  'pro',
  'o1',
  'o3',
  'neon',
  'orchestrator',
  'ultra'
])
const MODEL_TIER_RANK: Record<ModelTier, number> = {
  unknown: 0,
  light: 1,
  standard: 2,
  heavy: 3
}

export function normalizeSessionModelField(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    return trimmed || null
  }
  if (Array.isArray(raw)) {
    const parts = raw
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim())
      .filter(Boolean)
    if (parts.length === 0) {
      return null
    }
    return parts[parts.length - 1]
  }
  return null
}

export function classifyModelTier(
  model: string | null | undefined,
  effort?: string | null
): ModelTier {
  const m = (model ?? '').trim().toLowerCase()
  if (!m || m === 'unknown') {
    return 'unknown'
  }
  const tokens = m.split(/[^a-z0-9]+/).filter(Boolean)
  if (tokens.length === 0) {
    return 'unknown'
  }
  const eff = (effort ?? '').trim().toLowerCase()
  if (tokens.some((t) => LIGHT_MODEL_TOKENS.has(t))) {
    return 'light'
  }
  if (
    tokens.some((t) => HEAVY_MODEL_TOKENS.has(t)) ||
    eff === 'high' ||
    eff === 'xhigh' ||
    eff === 'max'
  ) {
    return 'heavy'
  }
  return 'standard'
}

export function sanitizeToolArgsForPrompt(rawInput: unknown, homeDirOverride?: string): string {
  let raw = ''
  if (typeof rawInput === 'string') {
    raw = rawInput
  } else if (rawInput !== null && rawInput !== undefined) {
    try {
      raw = JSON.stringify(rawInput)
    } catch {
      raw = String(rawInput)
    }
  }
  if (!raw) {
    return ''
  }

  let cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  const rawHome = homeDirOverride ?? os.homedir()
  const home = rawHome ? rawHome.replace(/[\\/]+$/, '') : ''
  if (home && home.length > 1) {
    const replaceHomeWithBoundary = (input: string, prefix: string): string => {
      const escapedRegex = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return input.replace(new RegExp(`${escapedRegex}(?=$|[\\\\/\\s"';,)}\\]])`, 'g'), '~')
    }
    const escapedHome = home.replace(/\\/g, '\\\\')
    if (escapedHome !== home) {
      cleaned = replaceHomeWithBoundary(cleaned, escapedHome)
    }
    cleaned = replaceHomeWithBoundary(cleaned, home)
  }

  cleaned = cleaned
    .replace(/\/Users\/[^/\s"';,)}]+/g, '~')
    .replace(/\/home\/[^/\s"';,)}]+/g, '~')
    .replace(/[A-Za-z]:\\\\Users\\\\[^\\\s"';,)}]+/g, '~')
    .replace(/[A-Za-z]:\\Users\\[^\\\s"';,)}]+/g, '~')
    .replace(/\b(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@')
    .replace(
      /\b(Authorization\s*[:=]\s*)(?:"(?:(?:Bearer|Basic|Digest|Token)\s+)?[^"]*"|'(?:(?:Bearer|Basic|Digest|Token)\s+)?[^']*'|(?:(?:Bearer|Basic|Digest|Token)\s+)?[^\s"';,&}]+)/gi,
      '$1[REDACTED]'
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(
      /("(?:[A-Za-z0-9_.-]*?(?:password|passwd|pwd|token|api[-_]?key|apikey|secret|access[-_]?key|client[-_]?secret|authorization|auth))"\s*:\s*)(?:"[^"]*"|'[^']*'|[^\s,}\]]+)/gi,
      '$1"[REDACTED]"'
    )
    .replace(
      /(^|[\s(;])(--?(?:[A-Za-z0-9_-]*?(?:password|passwd|pwd|token|api[-_]?key|apikey|secret|access[-_]?key|client[-_]?secret)))(?:(\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s"';,&)]+)|(\s+)(?:"[^"]*"|'[^']*'|(?!--)[^\s"';,&)]+))/gi,
      (_m, pre: string, flag: string, eqSep?: string, wsSep?: string) =>
        `${pre}${flag}${eqSep ?? wsSep ?? ' '}[REDACTED]`
    )
    .replace(
      /\b([A-Za-z0-9_.-]*?(?:password|passwd|pwd|token|api[-_]?key|apikey|secret|access[-_]?key|client[-_]?secret|authorization|auth))(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s"';,&}]+)/gi,
      '$1$2[REDACTED]'
    )
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{16,}\b/g, '[REDACTED]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{2,}\b/g, '[REDACTED]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED]')

  if (cleaned.length <= MAX_TOOL_ARGS_CHARS) {
    return cleaned
  }
  return `${cleaned.slice(0, MAX_TOOL_ARGS_CHARS - 3)}...`
}

function readProtoVarint(
  buf: Uint8Array,
  offset: number
): { val: bigint; next: number } | null {
  let val = 0n
  let shift = 0n
  let pos = offset
  while (pos < buf.length) {
    const b = buf[pos++]
    if (shift === 63n && b > 0x01) {
      return null
    }
    val |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) {
      return { val, next: pos }
    }
    shift += 7n
    if (shift >= 64n) {
      return null
    }
  }
  return null
}

type ProtoField =
  | { fn: number; wt: 0; val: bigint }
  | { fn: number; wt: 2; buf: Uint8Array }

function parseProtoFields(buf: Uint8Array): ProtoField[] | null {
  const fields: ProtoField[] = []
  let pos = 0
  while (pos < buf.length) {
    const tag = readProtoVarint(buf, pos)
    if (!tag) {
      return null
    }
    pos = tag.next
    const fn = Number(tag.val >> 3n)
    const wt = Number(tag.val & 7n)
    if (wt === 0) {
      const v = readProtoVarint(buf, pos)
      if (!v) {
        return null
      }
      pos = v.next
      fields.push({ fn, wt: 0, val: v.val })
    } else if (wt === 2) {
      const len = readProtoVarint(buf, pos)
      if (!len) {
        return null
      }
      pos = len.next
      const n = Number(len.val)
      if (!Number.isSafeInteger(n) || n < 0 || pos + n > buf.length) {
        return null
      }
      fields.push({ fn, wt: 2, buf: buf.subarray(pos, pos + n) })
      pos += n
    } else if (wt === 1) {
      if (pos + 8 > buf.length) {
        return null
      }
      pos += 8
    } else if (wt === 5) {
      if (pos + 4 > buf.length) {
        return null
      }
      pos += 4
    } else {
      return null
    }
  }
  return fields
}

export type AntigravityMetadataParseResult =
  | ({ kind: 'step' } & TokenStep)
  | { kind: 'empty' }
  | { kind: 'corrupt'; reason: string }

export const AGY_MAX_SNAPSHOT_BLOB_BYTES = 102_400

function parseUsageFieldsFromProto(
  usageBuf: Uint8Array,
  timestampMs: number | null
): AntigravityMetadataParseResult {
  const usageFields = parseProtoFields(usageBuf)
  if (!usageFields) {
    return { kind: 'corrupt', reason: 'invalid_usage_wire' }
  }

  let invalidNumber = false
  const readNum = (fn: number): number => {
    const hit = usageFields.find((x) => x.fn === fn && x.wt === 0)
    if (!hit || hit.wt !== 0) {
      return 0
    }
    if (hit.val < 0n || hit.val > BigInt(Number.MAX_SAFE_INTEGER)) {
      invalidNumber = true
      return 0
    }
    return Number(hit.val)
  }

  const uncachedInputTokens = readNum(2)
  const totalOutputTokens = readNum(3)
  const cacheWriteInputTokens = readNum(4)
  const cacheReadInputTokens = readNum(5)
  const thinkingTokens = readNum(9)
  const visibleOutputTokens = readNum(10)
  if (invalidNumber) {
    return { kind: 'corrupt', reason: 'unsafe_token_varint' }
  }

  if (
    totalOutputTokens > 0 &&
    thinkingTokens + visibleOutputTokens !== totalOutputTokens
  ) {
    return { kind: 'corrupt', reason: 'output_tokens_mismatch' }
  }

  const totalInputTokens =
    uncachedInputTokens + cacheWriteInputTokens + cacheReadInputTokens

  if (totalInputTokens <= 0 && totalOutputTokens <= 0) {
    return { kind: 'empty' }
  }

  return {
    kind: 'step',
    timestampMs,
    uncachedInputTokens,
    cacheWriteInputTokens,
    cacheReadInputTokens,
    totalOutputTokens,
    thinkingTokens,
    visibleOutputTokens,
    totalInputTokens,
    logModel: null,
    isEstimated: false
  }
}

export function parseAntigravityMetadataBlob(blob: Uint8Array): AntigravityMetadataParseResult {
  if (!(blob instanceof Uint8Array)) {
    return { kind: 'corrupt', reason: 'not_uint8array' }
  }
  if (blob.length === 0) {
    return { kind: 'empty' }
  }
  const isOversizedSnapshot = blob.byteLength > AGY_MAX_SNAPSHOT_BLOB_BYTES
  const top = parseProtoFields(blob)
  if (!top) {
    return isOversizedSnapshot
      ? { kind: 'empty' }
      : { kind: 'corrupt', reason: 'invalid_top_wire' }
  }

  let timestampMs: number | null = null
  const f1 = top.find((x): x is { fn: 1; wt: 2; buf: Uint8Array } => x.fn === 1 && x.wt === 2)
  if (f1 && f1.buf.byteLength <= 64) {
    const tsFields = parseProtoFields(f1.buf)
    if (!tsFields) {
      if (!isOversizedSnapshot) {
        return { kind: 'corrupt', reason: 'invalid_timestamp_wire' }
      }
    } else {
      const secField = tsFields.find((x) => x.fn === 1 && x.wt === 0)
      const nanosField = tsFields.find((x) => x.fn === 2 && x.wt === 0)
      const sec = secField && secField.wt === 0 ? Number(secField.val) : 0
      const nanos = nanosField && nanosField.wt === 0 ? Number(nanosField.val) : 0
      if (Number.isFinite(sec) && sec > 0) {
        timestampMs = sec * 1000 + Math.floor(nanos / 1_000_000)
      }
    }
  }

  if (top.some((x) => x.fn === 9 && x.wt !== 2)) {
    return isOversizedSnapshot
      ? { kind: 'empty' }
      : { kind: 'corrupt', reason: 'invalid_usage_wire_type' }
  }
  const f9 = top.find((x): x is { fn: 9; wt: 2; buf: Uint8Array } => x.fn === 9 && x.wt === 2)
  if (!f9) {
    return { kind: 'empty' }
  }
  const parsed = parseUsageFieldsFromProto(f9.buf, timestampMs)
  if (parsed.kind === 'corrupt' && isOversizedSnapshot) {
    return { kind: 'empty' }
  }
  return parsed
}

export function parseAntigravityGenMetadataBlob(
  blob: Uint8Array
): AntigravityMetadataParseResult {
  if (!(blob instanceof Uint8Array)) {
    return { kind: 'corrupt', reason: 'not_uint8array' }
  }
  if (blob.length === 0) {
    return { kind: 'empty' }
  }
  const isOversizedSnapshot = blob.byteLength > AGY_MAX_SNAPSHOT_BLOB_BYTES
  // Strictly skip >100KB state/environment snapshot blobs that lack a compact exact usage structure;
  // NEVER estimate tokens from raw snapshot byte length.
  const top = parseProtoFields(blob)
  if (!top) {
    return isOversizedSnapshot
      ? { kind: 'empty' }
      : { kind: 'corrupt', reason: 'invalid_gen_wire' }
  }

  // Layout A: direct top-level field 9 usage (same as steps.metadata)
  const f9 = top.find((x): x is { fn: 9; wt: 2; buf: Uint8Array } => x.fn === 9 && x.wt === 2)
  if (f9 && f9.buf.byteLength <= 1024) {
    const directRes = parseUsageFieldsFromProto(f9.buf, null)
    if (directRes.kind === 'step') {
      return directRes
    }
  }

  // Layout B: gen_metadata record -> top field 1 (sub-message) -> field 4 (exact usage varints).
  // Retain >100KB records that genuinely carry a compact (<=1024B) field 1.4 exact usage block,
  // while filtering out >100KB bare state/environment snapshot blobs lacking compact field 1.4 usage.
  const f1 = top.find((x): x is { fn: 1; wt: 2; buf: Uint8Array } => x.fn === 1 && x.wt === 2)
  if (!f1) {
    return { kind: 'empty' }
  }
  const sub = parseProtoFields(f1.buf)
  if (!sub) {
    return { kind: 'empty' }
  }
  const f4 = sub.find((x): x is { fn: 4; wt: 2; buf: Uint8Array } => x.fn === 4 && x.wt === 2)
  if (!f4 || f4.buf.byteLength > 1024) {
    if (isOversizedSnapshot) {
      return { kind: 'empty' }
    }
    return { kind: 'empty' }
  }
  let timestampMs: number | null = null
  const f11 = sub.find((x): x is { fn: 11; wt: 2; buf: Uint8Array } => x.fn === 11 && x.wt === 2)
  if (f11 && f11.buf.byteLength <= 32) {
    const tsFields = parseProtoFields(f11.buf)
    const secField = tsFields?.find((x) => x.fn === 1 && x.wt === 0)
    const nanosField = tsFields?.find((x) => x.fn === 2 && x.wt === 0)
    const sec = secField && secField.wt === 0 ? Number(secField.val) : 0
    const nanos = nanosField && nanosField.wt === 0 ? Number(nanosField.val) : 0
    if (Number.isFinite(sec) && sec > 1_000_000_000) {
      timestampMs = sec * 1000 + Math.floor(nanos / 1_000_000)
    }
  }
  const parsed = parseUsageFieldsFromProto(f4.buf, timestampMs)
  return parsed.kind === 'step' ? parsed : { kind: 'empty' }
}

export function parseAntigravityTranscriptJsonl(content: string): {
  steps: TokenStep[]
  logModel: string | null
} {
  const lines = content.split(/\r?\n/)
  const byStepKey = new Map<string, TokenStep>()
  const orderedKeys: string[] = []
  let latestModel: string | null = null
  let anonSeq = 0

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) {
      continue
    }
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    if (!obj || typeof obj !== 'object') {
      continue
    }
    const recType = typeof obj.type === 'string' ? obj.type.trim().toUpperCase() : ''
    const nestedUsage =
      obj.usage && typeof obj.usage === 'object'
        ? (obj.usage as Record<string, unknown>)
        : null
    const hasExplicitTokenFields =
      typeof obj.input_tokens === 'number' ||
      typeof obj.cache_read_tokens === 'number' ||
      typeof obj.output_tokens === 'number' ||
      (nestedUsage !== null &&
        (typeof nestedUsage.input_tokens === 'number' ||
          typeof nestedUsage.cache_read_tokens === 'number' ||
          typeof nestedUsage.cache_read_input_tokens === 'number'))
    if (recType !== 'PLANNER_RESPONSE' && !hasExplicitTokenFields) {
      continue
    }

    const uncachedInputTokens = toPositiveInt(
      obj.input_tokens ?? nestedUsage?.input_tokens
    )
    const cacheReadInputTokens = toPositiveInt(
      obj.cache_read_tokens ??
        obj.cache_read_input_tokens ??
        nestedUsage?.cache_read_tokens ??
        nestedUsage?.cache_read_input_tokens
    )
    const cacheWriteInputTokens = toPositiveInt(
      obj.cache_write_tokens ??
        obj.cache_creation_input_tokens ??
        nestedUsage?.cache_write_tokens ??
        nestedUsage?.cache_creation_input_tokens
    )
    const totalOutputTokens = toPositiveInt(
      obj.output_tokens ?? nestedUsage?.output_tokens
    )
    const totalInputTokens =
      uncachedInputTokens + cacheWriteInputTokens + cacheReadInputTokens

    if (totalInputTokens <= 0 && totalOutputTokens <= 0) {
      continue
    }

    const rawThinkingNum =
      typeof obj.thinking_tokens === 'number'
        ? obj.thinking_tokens
        : typeof nestedUsage?.thinking_tokens === 'number'
          ? nestedUsage.thinking_tokens
          : null
    const thinkingTokens =
      rawThinkingNum !== null && Number.isFinite(rawThinkingNum) && rawThinkingNum >= 0
        ? Math.round(rawThinkingNum)
        : null
    const visibleOutputTokens =
      thinkingTokens !== null && totalOutputTokens >= thinkingTokens
        ? totalOutputTokens - thinkingTokens
        : null

    const stepModel =
      typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : null
    if (stepModel) {
      latestModel = stepModel
    }

    const timestampMs =
      parseTimestampMs(obj.created_at) ??
      parseTimestampMs(obj.timestamp) ??
      parseTimestampMs(obj.completed_at)

    const key =
      typeof obj.step_index === 'number' && Number.isFinite(obj.step_index)
        ? `step:${obj.step_index}`
        : `line:${anonSeq++}`
    if (!byStepKey.has(key)) {
      orderedKeys.push(key)
    }
    byStepKey.set(key, {
      timestampMs,
      uncachedInputTokens,
      cacheWriteInputTokens,
      cacheReadInputTokens,
      totalOutputTokens,
      thinkingTokens,
      visibleOutputTokens,
      totalInputTokens,
      logModel: stepModel,
      isEstimated: false
    })
  }

  return {
    steps: orderedKeys.map((k) => byStepKey.get(k)!),
    logModel: latestModel
  }
}

function toPositiveInt(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = toEpochMs(raw, 0)
    return ms > 0 ? ms : null
  }
  return null
}

export function parseClaudeJsonlContent(content: string): {
  steps: TokenStep[]
  logModel: string | null
} {
  const orderedKeys: string[] = []
  const dedupedByMsgId = new Map<string, TokenStep>()
  let anonCounter = 0
  let latestModel: string | null = null

  const lines = content.split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) {
      continue
    }
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const msg =
      parsed.message && typeof parsed.message === 'object'
        ? (parsed.message as Record<string, unknown>)
        : null
    const usage =
      msg?.usage && typeof msg.usage === 'object'
        ? (msg.usage as Record<string, unknown>)
        : null
    if (!usage) {
      continue
    }

    const uncachedInputTokens = toPositiveInt(usage.input_tokens)
    const cacheWriteInputTokens = toPositiveInt(usage.cache_creation_input_tokens)
    const cacheReadInputTokens = toPositiveInt(usage.cache_read_input_tokens)
    const totalOutputTokens = toPositiveInt(usage.output_tokens)
    const outDetails =
      usage.output_tokens_details && typeof usage.output_tokens_details === 'object'
        ? (usage.output_tokens_details as Record<string, unknown>)
        : null
    const thinkingTokens = outDetails ? toPositiveInt(outDetails.thinking_tokens) : 0
    const visibleOutputTokens = Math.max(0, totalOutputTokens - thinkingTokens)
    const totalInputTokens =
      uncachedInputTokens + cacheWriteInputTokens + cacheReadInputTokens

    if (totalInputTokens <= 0 && totalOutputTokens <= 0) {
      continue
    }

    const rawModel =
      typeof msg?.model === 'string' && msg.model.trim()
        ? msg.model.trim()
        : typeof parsed.requestedModel === 'string' && parsed.requestedModel.trim()
          ? parsed.requestedModel.trim()
          : null
    if (rawModel) {
      latestModel = rawModel
    }

    const msgId = typeof msg?.id === 'string' && msg.id.trim() ? msg.id.trim() : null
    const key = msgId ? `id:${msgId}` : `anon:${++anonCounter}`
    if (!dedupedByMsgId.has(key)) {
      orderedKeys.push(key)
    }

    dedupedByMsgId.set(key, {
      timestampMs: parseTimestampMs(parsed.timestamp ?? msg?.timestamp),
      uncachedInputTokens,
      cacheWriteInputTokens,
      cacheReadInputTokens,
      totalOutputTokens,
      thinkingTokens,
      visibleOutputTokens,
      totalInputTokens,
      logModel: rawModel,
      isEstimated: false
    })
  }

  return {
    steps: orderedKeys.map((k) => dedupedByMsgId.get(k)!),
    logModel: latestModel
  }
}

export function parseCodexJsonlContent(content: string): {
  steps: TokenStep[]
  logModel: string | null
  sessionMetaId: string | null
} {
  const steps: TokenStep[] = []
  let lastTotalTokens = -1
  let latestModel: string | null = null
  let sessionMetaId: string | null = null

  const lines = content.split('\n')
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || !line.startsWith('{')) {
      continue
    }
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }

    const payload =
      parsed.payload && typeof parsed.payload === 'object'
        ? (parsed.payload as Record<string, unknown>)
        : null
    if (!payload) {
      continue
    }

    if (parsed.type === 'session_meta') {
      if (typeof payload.id === 'string' && payload.id.trim()) {
        sessionMetaId = payload.id.trim()
      }
      if (typeof payload.model === 'string' && payload.model.trim()) {
        latestModel = payload.model.trim()
      }
      continue
    }

    if (parsed.type !== 'event_msg' || payload.type !== 'token_count') {
      continue
    }
    const info =
      payload.info && typeof payload.info === 'object'
        ? (payload.info as Record<string, unknown>)
        : null
    const lastUsage =
      info?.last_token_usage && typeof info.last_token_usage === 'object'
        ? (info.last_token_usage as Record<string, unknown>)
        : null
    if (!lastUsage) {
      continue
    }

    const totalInfo =
      info?.total_token_usage && typeof info.total_token_usage === 'object'
        ? (info.total_token_usage as Record<string, unknown>)
        : null
    const cumulativeTotal =
      typeof totalInfo?.total_tokens === 'number' && Number.isFinite(totalInfo.total_tokens)
        ? totalInfo.total_tokens
        : null
    if (cumulativeTotal !== null) {
      if (cumulativeTotal <= lastTotalTokens) {
        continue
      }
      lastTotalTokens = cumulativeTotal
    }

    const rawInput = toPositiveInt(lastUsage.input_tokens)
    const cacheReadInputTokens = toPositiveInt(lastUsage.cached_input_tokens)
    const cacheWriteInputTokens = toPositiveInt(lastUsage.cache_write_input_tokens)
    const uncachedInputTokens = Math.max(0, rawInput - cacheReadInputTokens - cacheWriteInputTokens)
    const totalOutputTokens = toPositiveInt(lastUsage.output_tokens)
    const thinkingTokens = toPositiveInt(lastUsage.reasoning_output_tokens)
    const visibleOutputTokens = Math.max(0, totalOutputTokens - thinkingTokens)
    const totalInputTokens =
      uncachedInputTokens + cacheWriteInputTokens + cacheReadInputTokens

    if (totalInputTokens <= 0 && totalOutputTokens <= 0) {
      continue
    }

    const stepModel =
      typeof info?.model === 'string' && info.model.trim()
        ? info.model.trim()
        : typeof payload.model === 'string' && payload.model.trim()
          ? payload.model.trim()
          : latestModel
    if (stepModel) {
      latestModel = stepModel
    }

    steps.push({
      timestampMs: parseTimestampMs(parsed.timestamp),
      uncachedInputTokens,
      cacheWriteInputTokens,
      cacheReadInputTokens,
      totalOutputTokens,
      thinkingTokens,
      visibleOutputTokens,
      totalInputTokens,
      logModel: stepModel,
      isEstimated: false
    })
  }

  return { steps, logModel: latestModel, sessionMetaId }
}

function buildBillFingerprint(
  filePath: string,
  st: { mtimeMs: number; size: number },
  walSt?: { mtimeMs: number; size: number } | null,
  companionSt?: { tag: string; mtimeMs: number; size: number } | null
): string {
  let out = `${BILL_FINGERPRINT_SCHEMA}|${filePath}|${st.mtimeMs}|${st.size}`
  if (walSt) {
    out += `|wal:${walSt.mtimeMs}|${walSt.size}`
  }
  if (companionSt) {
    out += `|${companionSt.tag}:${companionSt.mtimeMs}|${companionSt.size}`
  }
  return out
}

async function fileStatOrNull(filePath: string): Promise<fs.FileStats | null> {
  try {
    const st = await fs.stat(filePath)
    return st.isFile() ? st : null
  } catch {
    return null
  }
}

function resolveAgyCompanionPaths(filePath: string): {
  counterpartDbPath: string | null
  counterpartTranscriptPath: string | null
} {
  const normalized = path.normalize(filePath)
  const baseName = path.basename(normalized)
  if (baseName.toLowerCase().endsWith('.db')) {
    const parentDir = path.dirname(normalized)
    if (path.basename(parentDir) === 'conversations') {
      const agyHome = path.dirname(parentDir)
      const convId = baseName.slice(0, -3)
      if (!isSafePathSegmentId(convId)) {
        return { counterpartDbPath: null, counterpartTranscriptPath: null }
      }
      return {
        counterpartDbPath: null,
        counterpartTranscriptPath: path.join(
          agyHome,
          'brain',
          convId,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        )
      }
    }
  } else if (baseName === 'transcript.jsonl') {
    // .../<agyHome>/brain/<convId>/.system_generated/logs/transcript.jsonl
    const logsDir = path.dirname(normalized)
    const sysGenDir = path.dirname(logsDir)
    const convDir = path.dirname(sysGenDir)
    const brainDir = path.dirname(convDir)
    if (
      path.basename(logsDir) === 'logs' &&
      path.basename(sysGenDir) === '.system_generated' &&
      path.basename(brainDir) === 'brain'
    ) {
      const agyHome = path.dirname(brainDir)
      const convId = path.basename(convDir)
      if (!isSafePathSegmentId(convId)) {
        return { counterpartDbPath: null, counterpartTranscriptPath: null }
      }
      return {
        counterpartDbPath: path.join(agyHome, 'conversations', `${convId}.db`),
        counterpartTranscriptPath: null
      }
    }
  }
  return { counterpartDbPath: null, counterpartTranscriptPath: null }
}

async function statBillFileWithFingerprint(
  filePath: string
): Promise<{ stat: fs.FileStats; fingerprint: string } | null> {
  const st = await fileStatOrNull(filePath)
  if (!st) {
    return null
  }
  const lower = filePath.toLowerCase()
  let walSt =
    lower.endsWith('.db') || lower.endsWith('.sqlite')
      ? await fileStatOrNull(`${filePath}-wal`)
      : null
  let companionSt: { tag: string; mtimeMs: number; size: number } | null = null
  const { counterpartDbPath, counterpartTranscriptPath } = resolveAgyCompanionPaths(filePath)
  if (counterpartTranscriptPath) {
    const trSt = await fileStatOrNull(counterpartTranscriptPath)
    if (trSt) {
      companionSt = { tag: 'tr', mtimeMs: trSt.mtimeMs, size: trSt.size }
    }
  } else if (counterpartDbPath) {
    const dbSt = await fileStatOrNull(counterpartDbPath)
    if (dbSt) {
      const dbWalSt = await fileStatOrNull(`${counterpartDbPath}-wal`)
      if (dbWalSt && !walSt) {
        walSt = dbWalSt
      }
      companionSt = { tag: 'db', mtimeMs: dbSt.mtimeMs, size: dbSt.size }
    }
  }
  return {
    stat: st,
    fingerprint: buildBillFingerprint(filePath, st, walSt, companionSt)
  }
}

function withReadOnlySqlite<T>(dbPath: string, fn: (db: DatabaseSync) => T): T | null {
  let db: DatabaseSync | null = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    return fn(db)
  } catch {
    return null
  } finally {
    if (db) {
      try {
        db.close()
      } catch {
        // ignore close error
      }
    }
  }
}

function getTableColumns(db: DatabaseSync, tableName: string): Set<string> {
  const cols = new Set<string>()
  try {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all()
    for (const r of rows) {
      if (typeof r.name === 'string') {
        cols.add(r.name)
      }
    }
  } catch {
    // ignore missing table
  }
  return cols
}

function stripSessionPrefix(rawId: string | null | undefined): string | null {
  if (typeof rawId !== 'string') {
    return null
  }
  const clean = normalizeChatId(rawId.replace(/^chat:/i, ''))
  return clean || null
}

function parseIsoOrEpochMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw
  }
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim())
    return Number.isFinite(ms) && ms > 0 ? ms : null
  }
  return null
}

function filterStepsByTimeWindows(
  steps: readonly TokenStep[],
  windows: readonly TimeWindow[]
): { steps: TokenStep[]; missingTimestamp: boolean } {
  if (steps.length === 0) {
    return { steps: [], missingTimestamp: false }
  }
  if (windows.length === 0) {
    return { steps: [], missingTimestamp: true }
  }
  const anyMissing = steps.some((s) => s.timestampMs === null)
  if (anyMissing) {
    return { steps: [], missingTimestamp: true }
  }
  const filtered = steps.filter((s) => {
    const ts = s.timestampMs!
    return windows.some((w) => ts >= w.startMs && ts <= w.endMs)
  })
  return { steps: filtered, missingTimestamp: false }
}

function computeStepSpikesMeta(steps: readonly TokenStep[]): {
  spikeCount: number
  maxSpikeDelta: number
  stepSpikeDeltas: Array<{ idx: number; delta: number; timestampMs: number | null }>
} {
  let spikeCount = 0
  let maxSpikeDelta = 0
  const stepSpikeDeltas: Array<{ idx: number; delta: number; timestampMs: number | null }> = []

  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1]
    const curr = steps[i]
    if (curr.isEstimated || prev.isEstimated) {
      continue
    }
    const delta = curr.totalInputTokens - prev.totalInputTokens
    if (delta >= SPIKE_THRESHOLD_TOKENS) {
      spikeCount++
      if (delta > maxSpikeDelta) {
        maxSpikeDelta = delta
      }
      stepSpikeDeltas.push({ idx: i, delta, timestampMs: curr.timestampMs })
    }
  }
  return { spikeCount, maxSpikeDelta, stepSpikeDeltas }
}

function analyzeSessionWarmCacheAndBreakpoints(
  steps: readonly TokenStep[],
  nodeLabel: string
): {
  warmLlmCalls: number
  warmInputTokens: number
  warmCacheReadTokens: number
  nonTtlWarmCalls: number
  nonTtlWarmInputTokens: number
  nonTtlWarmCacheReadTokens: number
  ttlCacheDropCount: number
  hotCacheBreakCount: number
  breakpoints: TokenCacheBreakpoint[]
} {
  let warmLlmCalls = 0
  let warmInputTokens = 0
  let warmCacheReadTokens = 0
  let nonTtlWarmCalls = 0
  let nonTtlWarmInputTokens = 0
  let nonTtlWarmCacheReadTokens = 0
  let ttlCacheDropCount = 0
  let hotCacheBreakCount = 0
  const breakpoints: TokenCacheBreakpoint[] = []

  // Exclude step 0 (the session's initial cold-start LLM call); evaluate warm turns i >= 1
  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1]
    const curr = steps[i]

    warmLlmCalls++
    warmInputTokens += curr.totalInputTokens
    warmCacheReadTokens += curr.cacheReadInputTokens

    const deltaMs =
      prev.timestampMs !== null &&
      curr.timestampMs !== null &&
      curr.timestampMs >= prev.timestampMs
        ? curr.timestampMs - prev.timestampMs
        : null
    const isOverTtl = deltaMs !== null && deltaMs > CACHE_TTL_EXPIRY_MS

    if (!isOverTtl) {
      nonTtlWarmCalls++
      nonTtlWarmInputTokens += curr.totalInputTokens
      nonTtlWarmCacheReadTokens += curr.cacheReadInputTokens
    }

    if (curr.isEstimated || prev.isEstimated || prev.totalInputTokens < 4096) {
      continue
    }

    const prevHitPct =
      prev.totalInputTokens > 0
        ? Math.round((prev.cacheReadInputTokens / prev.totalInputTokens) * 1000) / 10
        : 0
    const currHitPct =
      curr.totalInputTokens > 0
        ? Math.round((curr.cacheReadInputTokens / curr.totalInputTokens) * 1000) / 10
        : 0

    const hadPriorCacheBasis =
      i === 1 || prev.cacheReadInputTokens > 0 || prev.cacheWriteInputTokens > 0
    const isZeroDrop =
      hadPriorCacheBasis &&
      curr.cacheReadInputTokens === 0 &&
      curr.uncachedInputTokens >= 4096
    const isRelativeDrop70 =
      prev.cacheReadInputTokens >= 4096 &&
      curr.uncachedInputTokens >= 4096 &&
      ((prev.cacheReadInputTokens - curr.cacheReadInputTokens) / prev.cacheReadInputTokens >
        0.7 ||
        (prevHitPct > 0 && (prevHitPct - currHitPct) / prevHitPct > 0.7))
    const isSharpPctDrop = prevHitPct - currHitPct >= 45 && curr.uncachedInputTokens >= 8000

    if (!isZeroDrop && !isRelativeDrop70 && !isSharpPctDrop) {
      continue
    }

    const pauseSeconds = deltaMs !== null ? Math.round(deltaMs / 1000) : null
    let category: TokenCacheBreakCategory
    let reason: string
    if (isOverTtl) {
      ttlCacheDropCount++
      category = 'ttl_expired'
      const totalSec = pauseSeconds ?? 301
      const mins = Math.floor(totalSec / 60)
      const secs = totalSec % 60
      reason = `TTL 自然过期：停顿 ${mins}m${secs}s 超出 5 分钟缓存存活窗口`
    } else {
      hotCacheBreakCount++
      category = 'hot_prefix_break'
      reason =
        pauseSeconds !== null
          ? `热执行前缀击穿：间隔 ${pauseSeconds}s (<=5m) 内缓存骤降，疑似动态上下文前缀或工具集切换`
          : '热执行前缀击穿：上下文前缀变化或工具集切换触发缓存重建'
    }

    breakpoints.push({
      nodeLabel,
      stepLabel: `Step #${i + 1}`,
      prevHitRatePct: prevHitPct,
      currHitRatePct: currHitPct,
      coldInputTokens: curr.uncachedInputTokens,
      pauseSeconds,
      category,
      deltaMs,
      reason
    })
  }

  return {
    warmLlmCalls,
    warmInputTokens,
    warmCacheReadTokens,
    nonTtlWarmCalls,
    nonTtlWarmInputTokens,
    nonTtlWarmCacheReadTokens,
    ttlCacheDropCount,
    hotCacheBreakCount,
    breakpoints
  }
}

function computeSessionCacheBreakpoints(
  steps: readonly TokenStep[],
  nodeLabel: string
): TokenCacheBreakpoint[] {
  return analyzeSessionWarmCacheAndBreakpoints(steps, nodeLabel).breakpoints
}

function resolveModelName(
  meta: SessionRecordMeta | null,
  logModel: string | null
): string {
  const candidates = [meta?.resumeCursorModel, meta?.optionsModel, logModel]
  for (const c of candidates) {
    if (typeof c === 'string' && c.trim()) {
      return c.trim()
    }
  }
  return 'Unknown'
}

function computeTierHint(
  tier: ModelTier,
  llmCalls: number,
  totalOutputTokens: number,
  thinkingRatioPct: number | null
): string | null {
  if (tier !== 'heavy') {
    return null
  }
  if (thinkingRatioPct !== null && thinkingRatioPct >= 70 && totalOutputTokens >= 5000) {
    return `Thinking 占 ${thinkingRatioPct}%，若为常规检索或文档整理步骤，建议子任务降级轻量模型`
  }
  if (llmCalls > 0 && llmCalls <= 6 && totalOutputTokens < 4000) {
    return '低呼叫简单动作使用了重型模型，若属于确定性分诊/扫描可考虑轻量模型'
  }
  return null
}

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(2)}M`
  }
  if (n >= 1000) {
    return `${(n / 1000).toFixed(1)}k`
  }
  return String(n)
}

type SessionSummaryWithNode = {
  summary: TokenSummaryCacheEntry
  nodeLabel: string
  affiliation?: CandidateNodeAffiliation
}

function computeCacheHitPct(cacheReadTokens: number | null, totalInputTokens: number): number | null {
  if (cacheReadTokens === null || totalInputTokens <= 0) {
    return null
  }
  return Math.round((cacheReadTokens / totalInputTokens) * 1000) / 10
}

type ReusedSessionBadgeMeta = {
  reusedSessionCount: number
  reusedPrimaryTaskKeys: string[]
}

function cleanDispatchId(rawRef: string | null | undefined): string {
  if (typeof rawRef !== 'string' || !rawRef.trim()) {
    return ''
  }
  return rawRef.trim().replace(/^dispatch:/i, '').trim()
}

type SharedPrimaryClaimContext = {
  claimedScopedItems: Set<string>
  reusedScopedItemWinnerByKey: Map<string, string>
  claimedDispatchIdsByChatId: Map<string, Set<string>>
  claimedPodIdsByChatId: Map<string, Set<string>>
  postCloseCandidateTaskKeyByChatId: Map<string, { pipelineKey: string; taskKey: string }>
}

function buildSharedPrimaryClaimContext(
  targets: readonly TokenPipelineTarget[]
): SharedPrimaryClaimContext {
  const claimedScopedItems = new Set<string>()
  const reusedScopedCandidates = new Map<string, string[]>()
  const claimedDispatchIdsByChatId = new Map<string, Set<string>>()
  const claimedPodIdsByChatId = new Map<string, Set<string>>()
  const postCloseCandidateTaskKeyByChatId = new Map<
    string,
    { pipelineKey: string; taskKey: string }
  >()

  const recordPrimaryPod = (chatKey: string, pod: WorkerPod): void => {
    let podSet = claimedPodIdsByChatId.get(chatKey)
    if (!podSet) {
      podSet = new Set<string>()
      claimedPodIdsByChatId.set(chatKey, podSet)
    }
    if (pod.podId) {
      podSet.add(pod.podId)
    }
    const cleanRef = cleanDispatchId(pod.dispatchRef)
    if (cleanRef) {
      let dispSet = claimedDispatchIdsByChatId.get(chatKey)
      if (!dispSet) {
        dispSet = new Set<string>()
        claimedDispatchIdsByChatId.set(chatKey, dispSet)
      }
      dispSet.add(cleanRef)
    }
  }

  for (const t of targets) {
    const chain = t.relayChain ?? []
    const hasAnyReusedBotNode = chain.some((n) => n.roleKind === 'bot' && Boolean(n.reusedSession))
    const primaryChatKeysInTarget = new Set<string>()

    for (const n of chain) {
      if (n.roleKind !== 'bot') {
        continue
      }
      const chatKey = stripSessionPrefix(n.chatId)
      if (n.postCloseOpenWindowCandidate && chatKey && typeof t.taskKey === 'string' && t.taskKey.trim()) {
        const prev = postCloseCandidateTaskKeyByChatId.get(chatKey)
        if (!prev || t.pipelineKey.localeCompare(prev.pipelineKey) < 0) {
          postCloseCandidateTaskKeyByChatId.set(chatKey, {
            pipelineKey: t.pipelineKey,
            taskKey: t.taskKey.trim()
          })
        }
      }

      if (!n.reusedSession) {
        if (
          n.botId &&
          typeof n.itemNumber === 'number' &&
          Number.isFinite(n.itemNumber)
        ) {
          claimedScopedItems.add(`${n.botId}::${n.itemNumber}`)
        }
        if (chatKey) {
          primaryChatKeysInTarget.add(chatKey)
          for (const pod of n.workerPods ?? []) {
            recordPrimaryPod(chatKey, pod)
          }
        }
      } else if (
        !n.reusedItemLinksClaimed &&
        n.botId &&
        typeof n.itemNumber === 'number' &&
        Number.isFinite(n.itemNumber)
      ) {
        const sk = `${n.botId}::${n.itemNumber}`
        const list = reusedScopedCandidates.get(sk) ?? []
        list.push(t.pipelineKey)
        reusedScopedCandidates.set(sk, list)
      }
    }

    if (!hasAnyReusedBotNode && primaryChatKeysInTarget.size > 0) {
      for (const chatKey of primaryChatKeysInTarget) {
        for (const pod of t.workerPods ?? []) {
          recordPrimaryPod(chatKey, pod)
        }
      }
    }
  }

  const reusedScopedItemWinnerByKey = new Map<string, string>()
  for (const [sk, pKeys] of reusedScopedCandidates.entries()) {
    if (claimedScopedItems.has(sk) || pKeys.length === 0) {
      continue
    }
    const sorted = [...pKeys].sort((a, b) => a.localeCompare(b))
    reusedScopedItemWinnerByKey.set(sk, sorted[0])
  }

  return {
    claimedScopedItems,
    reusedScopedItemWinnerByKey,
    claimedDispatchIdsByChatId,
    claimedPodIdsByChatId,
    postCloseCandidateTaskKeyByChatId
  }
}

function extractTargetReusedSessionMeta(
  chain: readonly RelayNode[] | undefined,
  promotedOpenWindowNodes?: ReadonlySet<string>,
  promotedPrimaryTaskKeyByChatId?: ReadonlyMap<string, string>
): ReusedSessionBadgeMeta {
  const seenReusedSessions = new Set<string>()
  const primaryKeys: string[] = []
  const seenPrimaryKeys = new Set<string>()
  for (const node of chain ?? []) {
    if (
      node.roleKind !== 'bot' ||
      !node.reusedSession ||
      promotedOpenWindowNodes?.has(node.nodeId)
    ) {
      continue
    }
    const rawChatKey = stripSessionPrefix(node.chatId)
    const sessionKey = rawChatKey ?? `node:${node.nodeId}`
    seenReusedSessions.add(sessionKey)
    const effectivePrimaryKey =
      (rawChatKey ? promotedPrimaryTaskKeyByChatId?.get(rawChatKey) : undefined) ??
      node.primaryTaskKey
    if (typeof effectivePrimaryKey === 'string' && effectivePrimaryKey.trim()) {
      const cleanKey = effectivePrimaryKey.trim()
      if (!seenPrimaryKeys.has(cleanKey)) {
        seenPrimaryKeys.add(cleanKey)
        primaryKeys.push(cleanKey)
      }
    }
  }
  return {
    reusedSessionCount: seenReusedSessions.size,
    reusedPrimaryTaskKeys: primaryKeys
  }
}

function aggregateBadgeFromSummaries(
  pipelineKey: string,
  items: readonly SessionSummaryWithNode[],
  reusedMeta?: ReusedSessionBadgeMeta
): PipelineTokenBadgeSummary {
  const reusedSpread =
    reusedMeta && reusedMeta.reusedSessionCount > 0
      ? {
          reusedSessionCount: reusedMeta.reusedSessionCount,
          ...(reusedMeta.reusedPrimaryTaskKeys.length > 0
            ? { reusedPrimaryTaskKeys: reusedMeta.reusedPrimaryTaskKeys }
            : {})
        }
      : {}
  const valid = items.filter(
    (it) => it.summary.quality !== 'unavailable' && it.summary.llmCalls > 0
  )
  if (valid.length === 0) {
    return {
      pipelineKey,
      tone: 'unavailable',
      llmCalls: 0,
      peakNodeCalls: 0,
      peakNodeLabel: null,
      callAlertTone: 'healthy',
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalCacheReadTokens: 0,
      peakContextTokens: 0,
      over200kCalls: 0,
      cacheHitRate: null,
      overallCacheHitRate: null,
      warmLlmCalls: 0,
      ttlCacheDropCount: 0,
      hotCacheBreakCount: 0,
      spikeCount: 0,
      isEstimated: false,
      alerts: [],
      nodeSummaries: [],
      ...reusedSpread
    }
  }

  let llmCalls = 0
  let peakNodeCalls = 0
  let peakNodeLabel: string | null = null
  let peakNodeSeverity = -1
  let maxCallSeverity: 0 | 1 | 2 = 0
  let callAlertTone: 'healthy' | 'warning' | 'danger' = 'healthy'

  let totalInputTokens = 0
  let totalOutputTokens = 0
  let totalCacheReadTokens = 0
  let warmLlmCalls = 0
  let warmInputTokens = 0
  let warmCacheReadTokens = 0
  let nonTtlWarmCalls = 0
  let nonTtlWarmInputTokens = 0
  let nonTtlWarmCacheReadTokens = 0
  let ttlCacheDropCount = 0
  let hotCacheBreakCount = 0

  let peakContextTokens = 0
  let over200kCalls = 0
  let spikeCount = 0
  let maxSpikeDelta = 0
  let hasContinuousCalls = false
  let isEstimated = false
  let hasExactBill = false

  type RelayNodeAccum = {
    nodeId: string
    botId: string | null
    displayName: string
    round: number
    hopOrder: number
    llmCalls: number
    totalInputTokens: number
    totalOutputTokens: number
    cacheReadSum: number
    hasExactBill: boolean
    hasEstimatedBill: boolean
    peakContextTokens: number
    over200kCalls: number
    models: Set<string>
  }
  const byRelayNodeId = new Map<string, RelayNodeAccum>()

  for (const { summary: s, nodeLabel, affiliation } of valid) {
    if (s.quality === 'exact') {
      hasExactBill = true
    }
    if (affiliation?.nodeId) {
      const existingNode = byRelayNodeId.get(affiliation.nodeId)
      if (!existingNode) {
        const models = new Set<string>()
        if (s.model && s.model !== 'Unknown') {
          models.add(s.model)
        }
        byRelayNodeId.set(affiliation.nodeId, {
          nodeId: affiliation.nodeId,
          botId: affiliation.botId,
          displayName: affiliation.botDisplayName || nodeLabel,
          round: affiliation.round || 1,
          hopOrder: affiliation.hopOrder,
          llmCalls: s.llmCalls,
          totalInputTokens: s.totalInputTokens,
          totalOutputTokens: s.totalOutputTokens,
          cacheReadSum: s.totalCacheReadTokens,
          hasExactBill: s.quality === 'exact',
          hasEstimatedBill: s.quality === 'estimated',
          peakContextTokens: s.peakContextTokens,
          over200kCalls: s.over200kCalls,
          models
        })
      } else {
        existingNode.llmCalls += s.llmCalls
        existingNode.totalInputTokens += s.totalInputTokens
        existingNode.totalOutputTokens += s.totalOutputTokens
        existingNode.cacheReadSum += s.totalCacheReadTokens
        if (s.quality === 'exact') {
          existingNode.hasExactBill = true
        }
        if (s.quality === 'estimated') {
          existingNode.hasEstimatedBill = true
        }
        if (s.peakContextTokens > existingNode.peakContextTokens) {
          existingNode.peakContextTokens = s.peakContextTokens
        }
        existingNode.over200kCalls += s.over200kCalls
        if (s.model && s.model !== 'Unknown') {
          existingNode.models.add(s.model)
        }
      }
    }
    llmCalls += s.llmCalls
    const callEval = evaluateNodeCallSeverity(nodeLabel, s.llmCalls)
    if (callEval.severity > maxCallSeverity) {
      maxCallSeverity = callEval.severity
      callAlertTone = callEval.tone
    }
    if (
      s.llmCalls > peakNodeCalls ||
      (s.llmCalls === peakNodeCalls && callEval.severity > peakNodeSeverity)
    ) {
      peakNodeCalls = s.llmCalls
      peakNodeLabel = nodeLabel
      peakNodeSeverity = callEval.severity
    }

    totalInputTokens += s.totalInputTokens
    totalOutputTokens += s.totalOutputTokens
    totalCacheReadTokens += s.totalCacheReadTokens
    warmLlmCalls += s.warmLlmCalls ?? 0
    warmInputTokens += s.warmInputTokens ?? 0
    warmCacheReadTokens += s.warmCacheReadTokens ?? 0
    nonTtlWarmCalls += s.nonTtlWarmCalls ?? 0
    nonTtlWarmInputTokens += s.nonTtlWarmInputTokens ?? 0
    nonTtlWarmCacheReadTokens += s.nonTtlWarmCacheReadTokens ?? 0
    ttlCacheDropCount += s.ttlCacheDropCount ?? 0
    hotCacheBreakCount += s.hotCacheBreakCount ?? 0

    if (s.peakContextTokens > peakContextTokens) {
      peakContextTokens = s.peakContextTokens
    }
    over200kCalls += s.over200kCalls
    spikeCount += s.spikeCount
    if (s.maxSpikeDelta > maxSpikeDelta) {
      maxSpikeDelta = s.maxSpikeDelta
    }
    if (s.hasContinuousCalls) {
      hasContinuousCalls = true
    }
    if (s.quality === 'estimated') {
      isEstimated = true
    }
  }

  const overallCacheHitRate =
    totalInputTokens > 0 && !(isEstimated && totalCacheReadTokens === 0)
      ? Math.round((totalCacheReadTokens / totalInputTokens) * 1000) / 10
      : null

  const cacheHitRate =
    warmLlmCalls > 0 && warmInputTokens > 0 && !(isEstimated && warmCacheReadTokens === 0)
      ? Math.round((warmCacheReadTokens / warmInputTokens) * 1000) / 10
      : null

  const nonTtlWarmHitRate =
    nonTtlWarmCalls > 0 &&
    nonTtlWarmInputTokens > 0 &&
    !(isEstimated && nonTtlWarmCacheReadTokens === 0)
      ? Math.round((nonTtlWarmCacheReadTokens / nonTtlWarmInputTokens) * 1000) / 10
      : null

  const alerts: TokenAlertCode[] = []
  if (over200kCalls > 0) {
    alerts.push('over_200k')
  }
  if (maxCallSeverity >= 1) {
    alerts.push('high_calls')
  }
  if (
    hotCacheBreakCount > 0 ||
    (warmLlmCalls > 0 &&
      hasContinuousCalls &&
      nonTtlWarmHitRate !== null &&
      nonTtlWarmHitRate < 70)
  ) {
    alerts.push('low_cache')
  }
  if (spikeCount > 0) {
    alerts.push('context_spike')
  }

  let tone: TokenHealthTone = isEstimated ? 'estimated' : 'healthy'
  if (
    over200kCalls > 0 ||
    maxCallSeverity >= 2 ||
    maxSpikeDelta >= DANGER_SPIKE_THRESHOLD_TOKENS
  ) {
    tone = 'danger'
  } else if (alerts.length > 0) {
    tone = 'warning'
  }

  const resolvedTotalCacheReadTokens =
    !hasExactBill && isEstimated && totalCacheReadTokens === 0 ? null : totalCacheReadTokens

  const nodeSummaries: TokenRelayNodeSummary[] = Array.from(byRelayNodeId.values())
    .sort((a, b) => a.hopOrder - b.hopOrder)
    .map((acc) => {
      const cacheReadTokens =
        !acc.hasExactBill && acc.hasEstimatedBill && acc.cacheReadSum === 0
          ? null
          : acc.cacheReadSum
      return {
        nodeId: acc.nodeId,
        botId: acc.botId,
        displayName: acc.displayName,
        round: acc.round,
        llmCalls: acc.llmCalls,
        totalInputTokens: acc.totalInputTokens,
        totalOutputTokens: acc.totalOutputTokens,
        cacheReadTokens,
        cacheHitRate: computeCacheHitPct(cacheReadTokens, acc.totalInputTokens),
        totalTokens: acc.totalInputTokens + acc.totalOutputTokens,
        peakContextTokens: acc.peakContextTokens,
        over200kCalls: acc.over200kCalls,
        quality: acc.hasEstimatedBill ? 'estimated' : 'exact',
        models: Array.from(acc.models)
      }
    })

  return {
    pipelineKey,
    tone,
    llmCalls,
    peakNodeCalls,
    peakNodeLabel,
    callAlertTone,
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens: resolvedTotalCacheReadTokens,
    peakContextTokens,
    over200kCalls,
    cacheHitRate,
    overallCacheHitRate,
    warmLlmCalls,
    ttlCacheDropCount,
    hotCacheBreakCount,
    spikeCount,
    isEstimated,
    alerts,
    nodeSummaries,
    ...reusedSpread
  }
}

function capTokenCache(
  cache: Record<string, TokenSummaryCacheEntry>
): Record<string, TokenSummaryCacheEntry> {
  const entries = Object.entries(cache)
  if (entries.length <= MAX_TOKEN_CACHE_SESSIONS) {
    return cache
  }
  entries.sort((a, b) => (b[1]?.lastAccessedAt ?? 0) - (a[1]?.lastAccessedAt ?? 0))
  const next: Record<string, TokenSummaryCacheEntry> = {}
  for (const [k, v] of entries.slice(0, MAX_TOKEN_CACHE_SESSIONS)) {
    next[k] = v
  }
  return next
}

function buildHomeWindowSignature(windows: readonly TimeWindow[]): string {
  if (windows.length === 0) {
    return 'empty'
  }
  return windows.map((w) => w.stableKey).join(',')
}

function extractDirFromWorkspaceSelector(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string' || !raw.trim()) {
    return null
  }
  const s = raw.trim()
  if (s.includes('::')) {
    const after = s.slice(s.indexOf('::') + 2).trim()
    return after || null
  }
  if (s.startsWith('path:')) {
    const after = s.slice(5).trim()
    return after || null
  }
  if (path.isAbsolute(s)) {
    return s
  }
  return null
}

export function createTokenDiagnosticsEngine(deps: {
  sources?: TokenDataSourcesConfig
  now?: () => number
  softBudgetMs?: number
  homedir?: string
} = {}) {
  const now = deps.now ?? (() => Date.now())
  const softBudgetMs = deps.softBudgetMs ?? DEFAULT_TOKEN_SOFT_BUDGET_MS
  const orcaDataDir = resolveOrcaDataDir(deps.sources?.orcaDataDir)
  const claudeProjectsDir =
    deps.sources?.claudeProjectsDir ?? path.join(os.homedir(), '.claude', 'projects')
  const codexSessionsDir =
    deps.sources?.codexSessionsDir ?? path.join(os.homedir(), '.codex', 'sessions')
  const homedir = deps.homedir ?? os.homedir()

  const activeMemoryCache = new Map<string, TokenSummaryCacheEntry>()
  const claudeFileIndex = new Map<string, string>()
  const codexFileIndex = new Map<string, string>()
  const metrics: TokenDiagnosticsMetrics = {
    billReads: 0,
    journalToolCallQueries: 0,
    cacheHits: 0
  }

  const botItemsDbPath = path.join(orcaDataDir, 'bot-items.sqlite')
  const orchDbPath = path.join(orcaDataDir, 'orchestration.db')
  const sessDbPath = path.join(orcaDataDir, 'agent-session-domain.db')

  const walkJsonlIndex = async (
    rootDir: string,
    targetIndex: Map<string, string>,
    mode: 'claude' | 'codex'
  ): Promise<void> => {
    targetIndex.clear()
    const walk = async (dir: string, depth: number): Promise<void> => {
      if (depth > 5) {
        return
      }
      let entries: fs.Dirent[]
      try {
        entries = await fs.readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const ent of entries) {
        const fullPath = path.join(dir, ent.name)
        if (ent.isDirectory()) {
          await walk(fullPath, depth + 1)
          continue
        }
        if (!ent.isFile() || !ent.name.endsWith('.jsonl')) {
          continue
        }
        if (mode === 'claude') {
          const base = ent.name.slice(0, -'.jsonl'.length)
          if (base) {
            targetIndex.set(base, fullPath)
          }
        } else {
          // Codex filenames often look like rollout-<date>-<uuid>.jsonl
          targetIndex.set(ent.name, fullPath)
          const uuidMatch = ent.name.match(
            /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i
          )
          if (uuidMatch) {
            targetIndex.set(uuidMatch[1].toLowerCase(), fullPath)
          }
        }
      }
    }
    await walk(rootDir, 0)
  }

  const findClaudeFile = async (nativeId: string): Promise<string | null> => {
    if (!isSafePathSegmentId(nativeId)) {
      return null
    }
    const cached = claudeFileIndex.get(nativeId)
    if (cached && (await fileStatOrNull(cached))) {
      return cached
    }
    await walkJsonlIndex(claudeProjectsDir, claudeFileIndex, 'claude')
    return claudeFileIndex.get(nativeId) ?? null
  }

  const findCodexFile = async (nativeId: string): Promise<string | null> => {
    if (!isSafePathSegmentId(nativeId)) {
      return null
    }
    const lowerId = nativeId.toLowerCase()
    const direct = codexFileIndex.get(lowerId)
    if (direct && (await fileStatOrNull(direct))) {
      return direct
    }
    await walkJsonlIndex(codexSessionsDir, codexFileIndex, 'codex')
    const afterWalk = codexFileIndex.get(lowerId)
    if (afterWalk) {
      return afterWalk
    }
    // Fallback: inspect session_meta line of indexed files when filename lacks UUID
    for (const [key, fullPath] of codexFileIndex.entries()) {
      if (!key.endsWith('.jsonl')) {
        continue
      }
      try {
        const text = await fs.readFile(fullPath, 'utf8')
        const firstLine = text.split('\n', 1)[0] ?? ''
        if (!firstLine.startsWith('{')) {
          continue
        }
        const meta = JSON.parse(firstLine) as {
          type?: unknown
          payload?: { id?: unknown }
        }
        if (
          meta.type === 'session_meta' &&
          typeof meta.payload?.id === 'string' &&
          meta.payload.id.trim().toLowerCase() === lowerId
        ) {
          codexFileIndex.set(lowerId, fullPath)
          return fullPath
        }
      } catch {
        // ignore unreadable file
      }
    }
    return null
  }

  const findAgySessionArtifacts = async (
    adoptedNativeId: string,
    accountHome: string | null
  ): Promise<{ dbPath: string | null; transcriptPath: string | null }> => {
    if (!isSafePathSegmentId(adoptedNativeId)) {
      return { dbPath: null, transcriptPath: null }
    }
    let dbPath: string | null = null
    let transcriptPath: string | null = null

    const checkHomeDir = async (homeDir: string): Promise<void> => {
      if (!dbPath) {
        const dbCandidate = path.join(homeDir, 'conversations', `${adoptedNativeId}.db`)
        if (await fileStatOrNull(dbCandidate)) {
          dbPath = dbCandidate
        }
      }
      if (!transcriptPath) {
        const trCandidate = path.join(
          homeDir,
          'brain',
          adoptedNativeId,
          '.system_generated',
          'logs',
          'transcript.jsonl'
        )
        if (await fileStatOrNull(trCandidate)) {
          transcriptPath = trCandidate
        }
      }
    }

    if (accountHome) {
      await checkHomeDir(accountHome)
    }

    if (!dbPath || !transcriptPath) {
      const agyRoot = path.join(orcaDataDir, 'agy-sessions')
      try {
        const subs = await fs.readdir(agyRoot, { withFileTypes: true })
        for (const sub of subs) {
          if (!sub.isDirectory()) {
            continue
          }
          await checkHomeDir(path.join(agyRoot, sub.name))
          if (dbPath && transcriptPath) {
            break
          }
        }
      } catch {
        // ignore missing agy-sessions directory
      }
    }

    return { dbPath, transcriptPath }
  }

  const resolveSessionsForTarget = async (
    target: TokenPipelineTarget,
    claimCtx?: SharedPrimaryClaimContext
  ): Promise<{
    candidates: SessionCandidate[]
    worktreeSelectors: string[]
    localPaths: string[]
    reusedMeta: ReusedSessionBadgeMeta
  }> => {
    const nowMs = now()
    const botDbExists = Boolean(await fileStatOrNull(botItemsDbPath))
    const orchDbExists = Boolean(await fileStatOrNull(orchDbPath))

    type CandidateAccum = {
      sessionId: string
      nodeLabel: string
      hasNonHomeRef: boolean
      timeWindows: TimeWindow[]
      affiliation?: CandidateNodeAffiliation
      allAffiliations: CandidateNodeAffiliation[]
    }
    const bySessionId = new Map<string, CandidateAccum>()
    const worktreeSelectorSet = new Set<string>(target.worktreeSelectors ?? [])
    const localPathSet = new Set<string>()

    const addCandidate = (
      rawSessionId: string | null | undefined,
      nodeLabel: string,
      isHome: boolean,
      window: TimeWindow | null,
      affiliation?: CandidateNodeAffiliation
    ): void => {
      const sessionId = stripSessionPrefix(rawSessionId)
      if (!sessionId) {
        return
      }
      const existing = bySessionId.get(sessionId)
      if (!existing) {
        bySessionId.set(sessionId, {
          sessionId,
          nodeLabel,
          hasNonHomeRef: !isHome,
          timeWindows: window ? [window] : [],
          affiliation,
          allAffiliations: affiliation ? [affiliation] : []
        })
        return
      }
      if (!isHome) {
        existing.hasNonHomeRef = true
      }
      if (window) {
        existing.timeWindows.push(window)
      }
      if (affiliation) {
        if (!existing.affiliation) {
          existing.affiliation = affiliation
        } else {
          const nextNodeId = existing.affiliation.nodeId ?? affiliation.nodeId
          const nextBotId = existing.affiliation.botId ?? affiliation.botId
          const nextDisplayName =
            existing.affiliation.nodeId || !affiliation.nodeId
              ? existing.affiliation.botDisplayName
              : affiliation.botDisplayName
          const nextScopeHint =
            existing.affiliation.scopeHint === 'Worker' &&
            affiliation.scopeHint &&
            affiliation.scopeHint.startsWith('Worker: ')
              ? affiliation.scopeHint
              : existing.affiliation.scopeHint ?? affiliation.scopeHint
          existing.affiliation = {
            ...existing.affiliation,
            nodeId: nextNodeId,
            botId: nextBotId,
            botDisplayName: nextDisplayName,
            scopeHint: nextScopeHint
          }
        }
        const dup = existing.allAffiliations.some(
          (a) => a.nodeId === affiliation.nodeId && a.round === affiliation.round && a.scopeHint === affiliation.scopeHint
        )
        if (!dup) {
          existing.allAffiliations.push(affiliation)
        }
      }
    }

    const itemUidsToQuery = new Set<string>()
    type DispatchQueryEntry = {
      dispatchId: string
      ownerLabel: string
      affiliation?: CandidateNodeAffiliation
    }
    const dispatchRefsById = new Map<string, DispatchQueryEntry>()

    const addDispatchRef = (
      rawRef: string | null | undefined,
      ownerLabel: string,
      affiliation?: CandidateNodeAffiliation
    ): void => {
      if (typeof rawRef !== 'string' || !rawRef.trim()) {
        return
      }
      const clean = rawRef.trim().replace(/^dispatch:/i, '')
      if (!clean) {
        return
      }
      const existing = dispatchRefsById.get(clean)
      if (!existing) {
        dispatchRefsById.set(clean, { dispatchId: clean, ownerLabel, affiliation })
        return
      }
      if (affiliation) {
        if (!existing.affiliation) {
          existing.affiliation = affiliation
          existing.ownerLabel = ownerLabel
        } else {
          const incomingHasNode = Boolean(affiliation.nodeId || affiliation.botId)
          const existingHasNode = Boolean(existing.affiliation.nodeId || existing.affiliation.botId)
          const richerScope =
            affiliation.scopeHint &&
            affiliation.scopeHint.startsWith('Worker: ') &&
            (!existing.affiliation.scopeHint || existing.affiliation.scopeHint === 'Worker')
              ? affiliation.scopeHint
              : existing.affiliation.scopeHint ?? affiliation.scopeHint
          if (incomingHasNode && !existingHasNode) {
            existing.affiliation = {
              ...affiliation,
              scopeHint: richerScope
            }
          } else {
            existing.affiliation = {
              ...existing.affiliation,
              nodeId: existing.affiliation.nodeId ?? affiliation.nodeId,
              botId: existing.affiliation.botId ?? affiliation.botId,
              scopeHint: richerScope
            }
          }
          if (ownerLabel.includes('/') && !existing.ownerLabel.includes('/')) {
            const workerSuffix = ownerLabel.split('/').slice(1).join('/')
            const baseOwner = existing.affiliation.botDisplayName || ownerLabel.split('/')[0]
            existing.ownerLabel =
              ownerLabel.startsWith('worker/') && existingHasNode
                ? `${baseOwner}/${workerSuffix}`
                : ownerLabel
          } else if (incomingHasNode && existing.ownerLabel.startsWith('worker/')) {
            const workerSuffix = existing.ownerLabel.split('/').slice(1).join('/')
            existing.ownerLabel = workerSuffix
              ? `${affiliation.botDisplayName}/${workerSuffix}`
              : ownerLabel
          }
        }
      }
    }

    const directPodSessions: Array<{
      sessionId: string
      ownerLabel: string
      affiliation: CandidateNodeAffiliation
    }> = []

    const collectPods = (
      pods: readonly WorkerPod[] | undefined,
      ownerLabel: string,
      parentNode?: { nodeId: string; botId: string | null; displayName: string; round: number; hopOrder: number }
    ): void => {
      for (let i = 0; i < (pods ?? []).length; i++) {
        const pod = pods![i]
        const workerName = pod.agentName || `worker-${i + 1}`
        const podLabel = `${ownerLabel}/${workerName}`
        const affiliation: CandidateNodeAffiliation = parentNode
          ? {
              nodeId: parentNode.nodeId,
              botId: parentNode.botId,
              botDisplayName: parentNode.displayName,
              round: parentNode.round,
              hopOrder: parentNode.hopOrder,
              scopeHint: `Worker: ${workerName}`
            }
          : {
              nodeId: null,
              botId: null,
              botDisplayName: podLabel,
              round: 1,
              hopOrder: 9999 + i,
              scopeHint: `Worker: ${workerName}`
            }
        addDispatchRef(pod.dispatchRef, podLabel, affiliation)
        const directSessId =
          stripSessionPrefix(pod.sessionId ?? undefined) ??
          (/^structured-agent-session-([^:]+)/.exec(pod.podId || '')?.[1] ?? null)
        if (directSessId) {
          directPodSessions.push({
            sessionId: directSessId,
            ownerLabel: podLabel,
            affiliation
          })
        }
        if (pod.worktreeId) {
          worktreeSelectorSet.add(pod.worktreeId)
        }
      }
    }

    const chain = target.relayChain ?? []
    type DbChatSiblingItem = {
      uid: string
      number: number | null
      status: string | null
      createdAt: number | null
      updatedAt: number | null
      closedAt: number | null
    }
    const chatSiblingsByChatId = new Map<string, DbChatSiblingItem[]>()
    const promotedOpenWindowNodes = new Set<string>()
    const promotedPrimaryTaskKeyByChatId = new Map<string, string>()
    const priorPrimaryItemUids = new Set<string>()
    const priorPrimarySeedDispatchIds = new Set<string>()
    const reusedNodeAllowedDispatchIds = new Map<string, Set<string>>()
    const linkedItemUidsByDispatchId = new Map<string, Set<string>>()
    const botRowsFromDb = new Map<
      string,
      {
        uid: string
        number: number | null
        status: string | null
        chatId: string | null
        createdAt: number | null
        updatedAt: number | null
        closedAt: number | null
        isSharedHomeByDb: boolean
      }
    >()

    for (const node of chain) {
      if (node.roleKind !== 'bot' || !node.reusedSession) {
        continue
      }
      const ck = stripSessionPrefix(node.chatId)
      if (ck && claimCtx?.claimedDispatchIdsByChatId.has(ck)) {
        for (const d of claimCtx.claimedDispatchIdsByChatId.get(ck)!) {
          priorPrimarySeedDispatchIds.add(d)
        }
      }
    }

    if (botDbExists) {
      withReadOnlySqlite(botItemsDbPath, (db) => {
        const itemCols = getTableColumns(db, 'items')
        if (!itemCols.has('uid')) {
          return
        }
        const linkCols = getTableColumns(db, 'item_links')
        const hasItemLinks = linkCols.has('item_uid') && linkCols.has('ref')
        const hasLinkKind = linkCols.has('kind')
        const statusSel = itemCols.has('status') ? ', status' : ''
        const numberSel = itemCols.has('number') ? ', number' : ''
        const byBotNumStmt = db.prepare(
          `SELECT uid${numberSel}, chat_id, title${statusSel}, created_at, updated_at, closed_at FROM items WHERE owner_bot_id = ? AND number = ?`
        )
        const byChatStmt = db.prepare(
          `SELECT uid${numberSel}, title${statusSel}, created_at, updated_at, closed_at FROM items WHERE chat_id = ?`
        )
        const linksStmt = hasItemLinks
          ? db.prepare(
              hasLinkKind
                ? "SELECT ref FROM item_links WHERE item_uid = ? AND kind = 'dispatch'"
                : 'SELECT ref FROM item_links WHERE item_uid = ?'
            )
          : null

        if (hasItemLinks) {
          const allDispatchLinksStmt = db.prepare(
            hasLinkKind
              ? "SELECT item_uid, ref FROM item_links WHERE kind = 'dispatch'"
              : 'SELECT item_uid, ref FROM item_links'
          )
          for (const lr of allDispatchLinksStmt.all() as Array<Record<string, unknown>>) {
            const iUid = typeof lr.item_uid === 'string' ? lr.item_uid.trim() : ''
            const dId = cleanDispatchId(lr.ref as string | undefined)
            if (!iUid || !dId) {
              continue
            }
            let set = linkedItemUidsByDispatchId.get(dId)
            if (!set) {
              set = new Set<string>()
              linkedItemUidsByDispatchId.set(dId, set)
            }
            set.add(iUid)
          }
        }

        const queryDistinctChatRows = (
          cid: string | null,
          rawCol: string | null
        ): Array<Record<string, unknown>> => {
          if (!cid && !rawCol) {
            return []
          }
          const queryKeys = Array.from(
            new Set(
              [cid, cid ? `orca_session_id:${cid}` : null, rawCol].filter(
                (x): x is string => typeof x === 'string' && x.length > 0
              )
            )
          )
          const seenUids = new Set<string>()
          const rows: Array<Record<string, unknown>> = []
          for (const qk of queryKeys) {
            for (const r of byChatStmt.all(qk) as Array<Record<string, unknown>>) {
              const rUid = typeof r.uid === 'string' ? r.uid : ''
              if (rUid && seenUids.has(rUid)) {
                continue
              }
              if (rUid) {
                seenUids.add(rUid)
              }
              rows.push(r)
            }
          }
          return rows
        }

        const inspectChatPostClosePromotion = (rows: readonly Record<string, unknown>[]): boolean => {
          if (rows.length === 0) {
            return false
          }
          const sliceKeys = new Set<string>()
          let allClosed = true
          for (const pr of rows) {
            const prTitle = typeof pr.title === 'string' ? pr.title : ''
            const prTk = extractItemOwnTaskKey(prTitle)
            const prNum =
              typeof pr.number === 'number' && Number.isFinite(pr.number) ? pr.number : null
            const prSliceKey = buildItemSliceKey({
              itemOwnTaskKey: prTk,
              itemNumber: prNum,
              uid: typeof pr.uid === 'string' ? pr.uid : null
            })
            if (prSliceKey) {
              sliceKeys.add(prSliceKey)
            }
            const prStatus =
              typeof pr.status === 'string' && pr.status.trim()
                ? pr.status.trim().toLowerCase()
                : null
            const prClosed = parseIsoOrEpochMs(pr.closed_at)
            const isPrClosed = prStatus === 'done' || prStatus === 'canceled' || prClosed !== null
            if (!isPrClosed) {
              allClosed = false
            }
          }
          return sliceKeys.size >= 2 && allClosed
        }

        for (let chainIdx = 0; chainIdx < chain.length; chainIdx++) {
          const node = chain[chainIdx]
          if (node.roleKind !== 'bot') {
            continue
          }
          let uid: string | null = null
          let itemNumber: number | null =
            typeof node.itemNumber === 'number' && Number.isFinite(node.itemNumber)
              ? node.itemNumber
              : null
          let status: string | null = null
          let chatId = stripSessionPrefix(node.chatId)
          let rawChatCol: string | null = typeof node.chatId === 'string' ? node.chatId : null
          let createdAt: number | null = null
          let updatedAt: number | null = null
          let closedAt: number | null = null

          if (node.reusedSession) {
            const ownRow =
              node.botId && itemNumber !== null ? byBotNumStmt.get(node.botId, itemNumber) : null
            const ownUid = ownRow && typeof ownRow.uid === 'string' ? ownRow.uid : ''
            const ownCreated = ownRow ? parseIsoOrEpochMs(ownRow.created_at) : null
            if (ownRow && typeof ownRow.chat_id === 'string' && ownRow.chat_id.trim()) {
              rawChatCol = rawChatCol ?? ownRow.chat_id.trim()
              chatId = chatId ?? stripSessionPrefix(ownRow.chat_id)
            }

            const probeRows = queryDistinctChatRows(chatId, rawChatCol)
            const isChatPostClosePromotable = inspectChatPostClosePromotion(probeRows)
            if (
              isChatPostClosePromotable &&
              chatId &&
              claimCtx?.postCloseCandidateTaskKeyByChatId.has(chatId)
            ) {
              promotedPrimaryTaskKeyByChatId.set(
                chatId,
                claimCtx.postCloseCandidateTaskKeyByChatId.get(chatId)!.taskKey
              )
            }

            if (
              node.postCloseOpenWindowCandidate &&
              itemNumber === null &&
              !target.isCompleted &&
              chatId &&
              isChatPostClosePromotable
            ) {
              promotedOpenWindowNodes.add(node.nodeId)
            } else {
              if (chatId && claimCtx?.claimedDispatchIdsByChatId.has(chatId)) {
                for (const d of claimCtx.claimedDispatchIdsByChatId.get(chatId)!) {
                  priorPrimarySeedDispatchIds.add(d)
                }
              }

              const scopedKey =
                node.botId && itemNumber !== null ? `${node.botId}::${itemNumber}` : null
              const claimedByPrimaryOrPeer = Boolean(
                node.reusedItemLinksClaimed ||
                  (scopedKey && claimCtx?.claimedScopedItems.has(scopedKey)) ||
                  (scopedKey &&
                    claimCtx?.reusedScopedItemWinnerByKey.has(scopedKey) &&
                    claimCtx.reusedScopedItemWinnerByKey.get(scopedKey) !== target.pipelineKey)
              )
              const hasUnclaimedOwnRow = Boolean(ownUid && !claimedByPrimaryOrPeer)

              for (const pr of probeRows) {
                const prUid = typeof pr.uid === 'string' ? pr.uid : ''
                if (!prUid) {
                  continue
                }
                const prNum =
                  typeof pr.number === 'number' && Number.isFinite(pr.number) ? pr.number : null
                const prCreated = parseIsoOrEpochMs(pr.created_at)
                let isPriorPrimary = false
                if (!hasUnclaimedOwnRow) {
                  isPriorPrimary = true
                } else if (prUid !== ownUid) {
                  if (prNum !== null && itemNumber !== null) {
                    isPriorPrimary = prNum < itemNumber
                  } else if ((prCreated ?? 0) !== (ownCreated ?? 0)) {
                    isPriorPrimary = (prCreated ?? 0) < (ownCreated ?? 0)
                  } else {
                    isPriorPrimary = prUid.localeCompare(ownUid) < 0
                  }
                }
                if (isPriorPrimary) {
                  priorPrimaryItemUids.add(prUid)
                  if (linksStmt) {
                    for (const pl of linksStmt.all(prUid)) {
                      const cleanPriorRef = cleanDispatchId(pl.ref as string | undefined)
                      if (cleanPriorRef) {
                        priorPrimarySeedDispatchIds.add(cleanPriorRef)
                      }
                    }
                  }
                }
              }

              if (hasUnclaimedOwnRow) {
                itemUidsToQuery.add(ownUid)
                const allowedSet = new Set<string>()
                reusedNodeAllowedDispatchIds.set(node.nodeId, allowedSet)
                if (linksStmt) {
                  const links = linksStmt.all(ownUid)
                  for (const l of links) {
                    const cleanOwnRef = cleanDispatchId(l.ref as string | undefined)
                    if (!cleanOwnRef || priorPrimarySeedDispatchIds.has(cleanOwnRef)) {
                      continue
                    }
                    allowedSet.add(cleanOwnRef)
                    addDispatchRef(cleanOwnRef, node.displayName, {
                      nodeId: node.nodeId,
                      botId: node.botId ?? null,
                      botDisplayName: node.displayName,
                      round: node.round || 1,
                      hopOrder: chainIdx,
                      scopeHint: 'Worker'
                    })
                  }
                }
              }
              continue
            }
          }

          if (node.botId && itemNumber !== null) {
            const row = byBotNumStmt.get(node.botId, itemNumber)
            if (row) {
              uid = typeof row.uid === 'string' ? row.uid : null
              if (typeof row.chat_id === 'string' && row.chat_id.trim()) {
                rawChatCol = row.chat_id.trim()
                chatId = chatId ?? stripSessionPrefix(row.chat_id)
              }
              if (typeof row.status === 'string' && row.status.trim()) {
                status = row.status.trim().toLowerCase()
              }
              createdAt = parseIsoOrEpochMs(row.created_at)
              updatedAt = parseIsoOrEpochMs(row.updated_at)
              closedAt = parseIsoOrEpochMs(row.closed_at)
            }
          }

          let isSharedHomeByDb = false
          const extraCompatibleLinkUids = new Set<string>()
          if (chatId) {
            const chatQueryKeys = Array.from(
              new Set(
                [chatId, `orca_session_id:${chatId}`, rawChatCol].filter(
                  (x): x is string => typeof x === 'string' && x.length > 0
                )
              )
            )
            const seenRowUids = new Set<string>()
            const chatRows: Array<Record<string, unknown>> = []
            for (const qk of chatQueryKeys) {
              for (const r of byChatStmt.all(qk) as Array<Record<string, unknown>>) {
                const rUid = typeof r.uid === 'string' ? r.uid : ''
                if (rUid && seenRowUids.has(rUid)) {
                  continue
                }
                if (rUid) {
                  seenRowUids.add(rUid)
                }
                chatRows.push(r)
              }
            }

            const distinctKeys = new Set<string>()
            const siblings: DbChatSiblingItem[] = []
            const isKnownHomeSession = Boolean(
              node.isHomeChat || (chatId && target.homeChatIds?.has(chatId))
            )
            const isActiveItemlessNode = Boolean(
              itemNumber === null &&
                !target.isCompleted &&
                (node.visualState === 'working' ||
                  node.visualState === 'waiting_owner' ||
                  node.visualState === 'waiting' ||
                  chainIdx === chain.length - 1)
            )
            let skippedStaleClosedForActiveNode = false
            const matchingTaskRows: Array<{
              uid: string
              number: number | null
              status: string | null
              createdAt: number | null
              updatedAt: number | null
              closedAt: number | null
            }> = []
            const sessionCandidateTaskKeys: string[] = []
            if (!isKnownHomeSession) {
              if (target.taskKey) {
                sessionCandidateTaskKeys.push(target.taskKey)
              }
              for (const cr of chatRows) {
                const tk = extractItemOwnTaskKey(typeof cr.title === 'string' ? cr.title : '')
                if (tk) sessionCandidateTaskKeys.push(tk)
              }
            }
            const upgradeNonHomeRowTaskKey = (rawRowTk: string | null): string | null => {
              if (!rawRowTk || isKnownHomeSession) return rawRowTk
              const compatibles = new Set<string>()
              for (const cand of sessionCandidateTaskKeys) {
                if (
                  cand &&
                  cand.length > rawRowTk.length &&
                  areTaskKeysSuffixCompatible(rawRowTk, cand)
                ) {
                  compatibles.add(cand)
                }
              }
              if (compatibles.size === 0) return rawRowTk
              let longest = ''
              for (const c of compatibles) {
                if (c.length > longest.length) longest = c
              }
              for (const c of compatibles) {
                if (c !== longest && !areTaskKeysSuffixCompatible(c, longest)) {
                  return rawRowTk
                }
              }
              return pickCanonicalTaskKey(rawRowTk, longest)
            }

            for (const cr of chatRows) {
              const titleStr = typeof cr.title === 'string' ? cr.title : ''
              const rawRowTaskKey = extractItemOwnTaskKey(titleStr)
              const rowTaskKey = upgradeNonHomeRowTaskKey(rawRowTaskKey)
              const crUid = typeof cr.uid === 'string' ? cr.uid : ''
              const crNum =
                typeof cr.number === 'number' && Number.isFinite(cr.number) ? cr.number : null
              const rowSliceKey = buildItemSliceKey({
                itemOwnTaskKey: rowTaskKey,
                itemNumber: crNum,
                uid: crUid
              })
              if (rowSliceKey) {
                distinctKeys.add(rowSliceKey)
              }
              const crStatus =
                typeof cr.status === 'string' && cr.status.trim()
                  ? cr.status.trim().toLowerCase()
                  : null
              const crCreated = parseIsoOrEpochMs(cr.created_at)
              const crUpdated = parseIsoOrEpochMs(cr.updated_at)
              const crClosed = parseIsoOrEpochMs(cr.closed_at)
              const isRowClosed =
                crStatus === 'done' || crStatus === 'canceled' || crClosed !== null
              const matchesTargetTaskKey = Boolean(
                target.taskKey &&
                  rowTaskKey &&
                  (rowTaskKey === target.taskKey ||
                    (!isKnownHomeSession && areTaskKeysSuffixCompatible(rowTaskKey, target.taskKey)))
              )
              const isStaleClosedOnActiveItemlessNode = Boolean(
                itemNumber === null &&
                  !target.isCompleted &&
                  isRowClosed &&
                  (isActiveItemlessNode || !matchesTargetTaskKey)
              )
              if (isStaleClosedOnActiveItemlessNode) {
                skippedStaleClosedForActiveNode = true
              }
              if (crCreated !== null) {
                siblings.push({
                  uid: crUid,
                  number: crNum,
                  status: crStatus,
                  createdAt: crCreated,
                  updatedAt: crUpdated,
                  closedAt: crClosed
                })
              }
              if (
                crUid &&
                matchesTargetTaskKey &&
                !isStaleClosedOnActiveItemlessNode
              ) {
                matchingTaskRows.push({
                  uid: crUid,
                  number: crNum,
                  status: crStatus,
                  createdAt: crCreated,
                  updatedAt: crUpdated,
                  closedAt: crClosed
                })
              }
              if (!uid && crUid && chatRows.length === 1 && !isKnownHomeSession) {
                const hasTaskConflict = Boolean(
                  target.taskKey && rowTaskKey && !matchesTargetTaskKey
                )
                if (!hasTaskConflict && !isStaleClosedOnActiveItemlessNode) {
                  uid = crUid
                  itemNumber = itemNumber ?? crNum
                  status = status ?? crStatus
                  createdAt = crCreated
                  updatedAt = crUpdated
                  closedAt = crClosed
                }
              }
            }
            if (!uid && matchingTaskRows.length === 1) {
              const matchedRow = matchingTaskRows[0]
              uid = matchedRow.uid
              itemNumber = itemNumber ?? matchedRow.number
              status = status ?? matchedRow.status
              createdAt = matchedRow.createdAt
              updatedAt = matchedRow.updatedAt
              closedAt = matchedRow.closedAt
            }
            if (
              distinctKeys.size > 1 ||
              (skippedStaleClosedForActiveNode && siblings.length > 0)
            ) {
              isSharedHomeByDb = true
            }
            if (siblings.length > 0 && !chatSiblingsByChatId.has(chatId)) {
              siblings.sort((a, b) => {
                const diff = (a.createdAt ?? 0) - (b.createdAt ?? 0)
                if (diff !== 0) return diff
                return (a.number ?? 0) - (b.number ?? 0)
              })
              chatSiblingsByChatId.set(chatId, siblings)
            }
            if (!isKnownHomeSession && !node.reusedSession && !node.sharedSession) {
              for (const mr of matchingTaskRows) {
                const isPriorClosedRound =
                  (mr.status === 'done' || mr.status === 'canceled' || mr.closedAt !== null) &&
                  (itemNumber === null ||
                    (mr.number !== null && mr.number < itemNumber) ||
                    (createdAt !== null && mr.createdAt !== null && mr.createdAt < createdAt))
                if (mr.uid && isPriorClosedRound) {
                  extraCompatibleLinkUids.add(mr.uid)
                }
              }
            }
          }

          const uidsForLinks = new Set<string>(extraCompatibleLinkUids)
          if (uid) {
            uidsForLinks.add(uid)
          }
          for (const linkUid of uidsForLinks) {
            itemUidsToQuery.add(linkUid)
            if (linksStmt) {
              const links = linksStmt.all(linkUid)
              for (const l of links) {
                addDispatchRef(l.ref as string | undefined, node.displayName, {
                  nodeId: node.nodeId,
                  botId: node.botId ?? null,
                  botDisplayName: node.displayName,
                  round: node.round || 1,
                  hopOrder: chainIdx,
                  scopeHint: 'Worker'
                })
              }
            }
          }

          botRowsFromDb.set(node.nodeId, {
            uid: uid ?? '',
            number: itemNumber,
            status,
            chatId,
            createdAt,
            updatedAt,
            closedAt,
            isSharedHomeByDb
          })
        }
      })
    }

    type SessionTurnSpan = {
      startMs: number
      endMs: number | null
    }
    const homeSessionIdsToQuery = new Set<string>()
    for (const node of chain) {
      if (
        node.roleKind !== 'bot' ||
        (node.reusedSession && !promotedOpenWindowNodes.has(node.nodeId))
      ) {
        continue
      }
      const dbInfo = botRowsFromDb.get(node.nodeId)
      const chatId = stripSessionPrefix(node.chatId) ?? dbInfo?.chatId ?? null
      if (!chatId) continue
      const isHome = Boolean(
        node.isHomeChat || target.homeChatIds?.has(chatId) || dbInfo?.isSharedHomeByDb
      )
      if (isHome) {
        homeSessionIdsToQuery.add(chatId)
      }
    }

    const turnsBySessionId = new Map<string, SessionTurnSpan[]>()
    if (homeSessionIdsToQuery.size > 0 && (await fileStatOrNull(sessDbPath))) {
      withReadOnlySqlite(sessDbPath, (db) => {
        const cols = getTableColumns(db, 'journal_items')
        const jsonCol = cols.has('payload_json')
          ? 'payload_json'
          : cols.has('body_json')
            ? 'body_json'
            : null
        if (!jsonCol) {
          return
        }
        const hasCompletedAt = cols.has('turn_completed_at')
        const sql = `SELECT ${jsonCol} AS jdoc${hasCompletedAt ? ', turn_completed_at' : ''} FROM journal_items WHERE (session_id = ? OR session_id = ?) AND kind = 'turn' ORDER BY ordinal ASC`
        const stmt = db.prepare(sql)
        for (const sid of homeSessionIdsToQuery) {
          const rows = stmt.all(sid, `orca_session_id:${sid}`)
          const spans: SessionTurnSpan[] = []
          for (const r of rows) {
            if (typeof r.jdoc !== 'string') continue
            try {
              const parsed = JSON.parse(r.jdoc) as Record<string, unknown>
              const body =
                parsed.body && typeof parsed.body === 'object'
                  ? (parsed.body as Record<string, unknown>)
                  : parsed
              const startMs =
                parseTimestampMs(body.startedAt) ?? parseTimestampMs(parsed.observedAt)
              let endMs =
                parseTimestampMs(body.completedAt) ?? parseTimestampMs(r.turn_completed_at)
              if (startMs !== null) {
                if (endMs !== null && endMs < startMs) {
                  endMs = startMs
                }
                spans.push({ startMs, endMs })
              }
            } catch {
              // ignore malformed turn json
            }
          }
          if (spans.length > 0) {
            spans.sort((a, b) => a.startMs - b.startMs)
            turnsBySessionId.set(sid, spans)
          }
        }
      })
    }

    const handledPodIds = new Set<string>()
    const rejectedReusedPodIds = new Set<string>()
    const rejectedReusedDispatchIds = new Set<string>()
    const allAllowedReusedDispatchIds = new Set<string>()
    for (const allowedSet of reusedNodeAllowedDispatchIds.values()) {
      for (const d of allowedSet) {
        allAllowedReusedDispatchIds.add(d)
      }
    }

    const canKeepPodForReusedNode = (node: RelayNode, pod: WorkerPod): boolean => {
      const cleanRef = cleanDispatchId(pod.dispatchRef)
      const chatKey = stripSessionPrefix(node.chatId)
      if (cleanRef && priorPrimarySeedDispatchIds.has(cleanRef)) {
        return false
      }
      if (chatKey && pod.podId && claimCtx?.claimedPodIdsByChatId.get(chatKey)?.has(pod.podId)) {
        return false
      }
      const nodeNum =
        typeof node.itemNumber === 'number' && Number.isFinite(node.itemNumber)
          ? node.itemNumber
          : null
      const scopedKey = node.botId && nodeNum !== null ? `${node.botId}::${nodeNum}` : null
      if (
        node.reusedItemLinksClaimed ||
        (scopedKey && claimCtx?.claimedScopedItems.has(scopedKey)) ||
        (scopedKey &&
          claimCtx?.reusedScopedItemWinnerByKey.has(scopedKey) &&
          claimCtx.reusedScopedItemWinnerByKey.get(scopedKey) !== target.pipelineKey)
      ) {
        return false
      }
      const isSameTaskOrBoundReusedNode =
        nodeNum !== null ||
        Boolean(target.taskKey && node.primaryTaskKey && target.taskKey === node.primaryTaskKey)
      if (isSameTaskOrBoundReusedNode) {
        if (botDbExists) {
          return Boolean(
            cleanRef && reusedNodeAllowedDispatchIds.get(node.nodeId)?.has(cleanRef)
          )
        }
        return Boolean(pod.worktreeId === null && cleanRef)
      }
      return true
    }

    for (let i = 0; i < chain.length; i++) {
      const node = chain[i]
      if (node.roleKind !== 'bot') {
        continue
      }
      if (node.reusedSession && !promotedOpenWindowNodes.has(node.nodeId)) {
        const keptPods: WorkerPod[] = []
        for (const pod of node.workerPods ?? []) {
          if (canKeepPodForReusedNode(node, pod)) {
            keptPods.push(pod)
            if (pod.podId) {
              handledPodIds.add(pod.podId)
            }
          } else {
            if (pod.podId) {
              rejectedReusedPodIds.add(pod.podId)
            }
            const cleanRef = cleanDispatchId(pod.dispatchRef)
            if (cleanRef && !allAllowedReusedDispatchIds.has(cleanRef)) {
              rejectedReusedDispatchIds.add(cleanRef)
            }
          }
        }
        if (keptPods.length > 0) {
          collectPods(keptPods, node.displayName, {
            nodeId: node.nodeId,
            botId: node.botId ?? null,
            displayName: node.displayName,
            round: node.round || 1,
            hopOrder: i
          })
        }
        continue
      }
      for (const pod of node.workerPods ?? []) {
        if (pod.podId) {
          handledPodIds.add(pod.podId)
        }
      }
      collectPods(node.workerPods, node.displayName, {
        nodeId: node.nodeId,
        botId: node.botId ?? null,
        displayName: node.displayName,
        round: node.round || 1,
        hopOrder: i
      })
      const dbInfo = botRowsFromDb.get(node.nodeId)
      const chatId = stripSessionPrefix(node.chatId) ?? dbInfo?.chatId ?? null
      if (!chatId) {
        continue
      }
      const isHome = Boolean(
        node.isHomeChat || target.homeChatIds?.has(chatId) || dbInfo?.isSharedHomeByDb
      )
      let window: TimeWindow | null = null
      if (isHome) {
        const startAnchorMs = dbInfo?.createdAt ?? node.handedOffAt ?? target.updatedAt ?? null
        if (startAnchorMs !== null && startAnchorMs !== undefined) {
          const turns = turnsBySessionId.get(chatId) ?? []
          const siblings = chatSiblingsByChatId.get(chatId) ?? []
          const nextHopTime = i + 1 < chain.length ? chain[i + 1].handedOffAt : null
          const upstreamOwnerHandoffMs =
            i > 0 &&
            (chain[i - 1].roleKind === 'owner' ||
              chain[i - 1].roleKind === 'automation' ||
              chain[i - 1].roleKind === 'system')
              ? chain[i - 1].handedOffAt
              : null

          const resolveNaturalStartMs = (
            anchorMs: number,
            explicitEarlyMs: number | null
          ): number => {
            const coveringTurns = turns.filter(
              (t) =>
                t.startMs <= anchorMs + HOME_WINDOW_PRE_PAD_MS &&
                (t.endMs === null || t.endMs >= anchorMs - HOME_WINDOW_PRE_PAD_MS)
            )
            if (coveringTurns.length > 0) {
              const earliestTurnStart = Math.min(...coveringTurns.map((t) => t.startMs))
              return Math.min(anchorMs, earliestTurnStart) - HOME_WINDOW_PRE_PAD_MS
            }
            const base =
              explicitEarlyMs !== null && explicitEarlyMs < anchorMs ? explicitEarlyMs : anchorMs
            return base - HOME_WINDOW_PRE_PAD_MS
          }

          const resolveClosedNaturalEndMs = (baseEndMs: number): number => {
            const closingTurns = turns.filter(
              (t) =>
                t.startMs <= baseEndMs + HOME_WINDOW_PRE_PAD_MS &&
                (t.endMs === null || t.endMs >= baseEndMs - HOME_WINDOW_PRE_PAD_MS)
            )
            let endMs = baseEndMs
            if (closingTurns.length > 0) {
              const lastTurn = closingTurns[closingTurns.length - 1]
              endMs =
                lastTurn.endMs !== null
                  ? Math.max(baseEndMs, lastTurn.endMs + HOME_WINDOW_PRE_PAD_MS)
                  : baseEndMs + HOME_WINDOW_POST_CLOSE_PAD_MS
            }
            const nextTurn = turns.find(
              (t) =>
                !closingTurns.includes(t) && t.startMs > baseEndMs + HOME_WINDOW_PRE_PAD_MS
            )
            if (nextTurn) {
              endMs = Math.min(endMs, Math.max(baseEndMs, nextTurn.startMs - 1))
            }
            return endMs
          }

          let currSiblingIdx = -1
          if (dbInfo?.uid) {
            currSiblingIdx = siblings.findIndex((s) => s.uid === dbInfo.uid)
          }
          if (currSiblingIdx < 0 && dbInfo?.number !== null && dbInfo?.number !== undefined) {
            currSiblingIdx = siblings.findIndex((s) => s.number === dbInfo.number)
          }
          const prevSibling =
            currSiblingIdx > 0
              ? siblings[currSiblingIdx - 1]
              : [...siblings].reverse().find((s) => (s.createdAt ?? 0) < startAnchorMs) ?? null
          const nextSibling =
            currSiblingIdx >= 0 && currSiblingIdx + 1 < siblings.length
              ? siblings[currSiblingIdx + 1]
              : siblings.find((s) => (s.createdAt ?? 0) > startAnchorMs) ?? null

          const earlyHandoffCandidates = [node.handedOffAt, upstreamOwnerHandoffMs].filter(
            (x): x is number =>
              typeof x === 'number' && Number.isFinite(x) && x > 0 && x < startAnchorMs
          )
          const earliestHandoffMs =
            earlyHandoffCandidates.length > 0 ? Math.min(...earlyHandoffCandidates) : null

          const currBaseEndMs = Math.max(
            startAnchorMs,
            dbInfo?.closedAt ?? 0,
            dbInfo?.updatedAt ?? 0
          )
          const prevBaseEndMs =
            prevSibling && prevSibling.createdAt !== null
              ? Math.max(
                  prevSibling.createdAt,
                  prevSibling.closedAt ?? 0,
                  prevSibling.updatedAt ?? 0
                )
              : null

          const naturalStartMs = resolveNaturalStartMs(startAnchorMs, earliestHandoffMs)
          let leftFenceMs = -Infinity
          for (const t of turns) {
            if (t.endMs !== null && t.endMs < startAnchorMs - HOME_WINDOW_PRE_PAD_MS) {
              leftFenceMs = Math.max(leftFenceMs, t.endMs + 1)
            }
          }
          if (prevSibling && prevSibling.createdAt !== null && prevBaseEndMs !== null) {
            const prevClosedEnd = resolveClosedNaturalEndMs(prevBaseEndMs)
            const clampedCurrStart = Math.max(naturalStartMs, prevBaseEndMs + 1)
            const prevEffectiveEnd = Math.min(
              prevClosedEnd,
              Math.max(prevBaseEndMs, clampedCurrStart - 1)
            )
            leftFenceMs = Math.max(leftFenceMs, prevEffectiveEnd + 1)
          }

          const windowStartMs =
            !dbInfo?.uid && Number.isFinite(leftFenceMs)
              ? Math.max(naturalStartMs, leftFenceMs)
              : leftFenceMs <= startAnchorMs
                ? Math.max(naturalStartMs, leftFenceMs)
                : startAnchorMs

          let isOpenItem: boolean
          if (dbInfo && dbInfo.uid) {
            const isClosedInDb =
              dbInfo.closedAt !== null ||
              dbInfo.status === 'done' ||
              dbInfo.status === 'canceled'
            isOpenItem = !isClosedInDb && !target.isCompleted
          } else {
            const isClosedOnNode =
              node.itemStatus === 'done' ||
              node.itemStatus === 'canceled' ||
              target.isCompleted
            const isActiveOnNode =
              node.itemStatus === 'in_progress' ||
              node.itemStatus === 'needs_you' ||
              node.itemStatus === 'waiting' ||
              node.visualState === 'working' ||
              node.visualState === 'waiting_owner' ||
              node.visualState === 'waiting'
            isOpenItem = !isClosedOnNode && isActiveOnNode
          }

          const maxEndBeforeNext =
            nextSibling && nextSibling.createdAt !== null
              ? Math.max(startAnchorMs, nextSibling.createdAt - 1)
              : Number.POSITIVE_INFINITY
          const clampedCurrBaseEndMs = Math.min(currBaseEndMs, maxEndBeforeNext)
          const rightFenceMs =
            nextSibling && nextSibling.createdAt !== null
              ? Math.min(
                  maxEndBeforeNext,
                  Math.max(
                    clampedCurrBaseEndMs,
                    resolveNaturalStartMs(nextSibling.createdAt, null) - 1
                  )
                )
              : null

          const anchor =
            dbInfo?.uid ||
            (typeof node.itemNumber === 'number' && Number.isFinite(node.itemNumber)
              ? `item:${node.itemNumber}`
              : `${target.pipelineKey}:${node.nodeId}`)

          if (isOpenItem && rightFenceMs === null) {
            window = {
              startMs: windowStartMs,
              endMs: Math.max(
                windowStartMs,
                startAnchorMs,
                dbInfo?.updatedAt ?? 0,
                nowMs + HOME_WINDOW_PRE_PAD_MS
              ),
              isOpenEnded: true,
              stableKey: `${windowStartMs}-open:${anchor}`
            }
          } else {
            const rawFixedEnd =
              dbInfo && (dbInfo.closedAt !== null || dbInfo.updatedAt !== null)
                ? Math.max(startAnchorMs, dbInfo.closedAt ?? 0, dbInfo.updatedAt ?? 0)
                : Math.max(
                    startAnchorMs,
                    nextHopTime ?? target.updatedAt ?? startAnchorMs
                  )
            const naturalEnd =
              isOpenItem && rightFenceMs !== null
                ? rightFenceMs
                : resolveClosedNaturalEndMs(rawFixedEnd)
            const cappedEnd =
              rightFenceMs !== null ? Math.min(naturalEnd, rightFenceMs) : naturalEnd
            const fixedEndMs = Math.max(windowStartMs, startAnchorMs, cappedEnd)
            window = {
              startMs: windowStartMs,
              endMs: fixedEndMs,
              isOpenEnded: false,
              stableKey: `${windowStartMs}-${fixedEndMs}`
            }
          }
        }
      }
      addCandidate(chatId, node.displayName, isHome, window, {
        nodeId: node.nodeId,
        botId: node.botId ?? null,
        botDisplayName: node.displayName,
        round: node.round || 1,
        hopOrder: i,
        scopeHint: `R${node.round || 1}`
      })
    }

    const botNodesInChain = chain.filter((n) => n.roleKind === 'bot')
    const allBotsAreUnpromotedReused =
      botNodesInChain.length > 0 &&
      botNodesInChain.every((n) => Boolean(n.reusedSession) && !promotedOpenWindowNodes.has(n.nodeId))
    const filteredTargetPods = (target.workerPods ?? []).filter((pod) => {
      if (pod.podId && (handledPodIds.has(pod.podId) || rejectedReusedPodIds.has(pod.podId))) {
        return false
      }
      const cleanRef = cleanDispatchId(pod.dispatchRef)
      if (
        cleanRef &&
        (rejectedReusedDispatchIds.has(cleanRef) || priorPrimarySeedDispatchIds.has(cleanRef))
      ) {
        return false
      }
      if (allBotsAreUnpromotedReused) {
        return botNodesInChain.some((n) => canKeepPodForReusedNode(n, pod))
      }
      return true
    })
    collectPods(filteredTargetPods, 'worker')

    const hasUnpromotedReusedBotNode = botNodesInChain.some(
      (n) => Boolean(n.reusedSession) && !promotedOpenWindowNodes.has(n.nodeId)
    )

    let resolvedExcludedPrimaryWorkerSessionIds = new Set<string>()
    if (orchDbExists && dispatchRefsById.size > 0) {
      withReadOnlySqlite(orchDbPath, (db) => {
        const cols = getTableColumns(db, 'dispatch_contexts')
        if (!cols.has('id') || !cols.has('assignee_orca_session_id')) {
          return
        }
        const byIdStmt = db.prepare(
          'SELECT id, assignee_orca_session_id, dispatched_at, created_at, completed_at, follow_up_of_dispatch_id FROM dispatch_contexts WHERE id = ?'
        )
        const followUpsStmt = cols.has('follow_up_of_dispatch_id')
          ? db.prepare(
              'SELECT id, assignee_orca_session_id, dispatched_at, created_at, completed_at, follow_up_of_dispatch_id FROM dispatch_contexts WHERE follow_up_of_dispatch_id = ?'
            )
          : null

        const excludedPrimaryDispatchIds = new Set<string>()
        const excludedPrimaryWorkerSessionIds = new Set<string>()
        if (priorPrimarySeedDispatchIds.size > 0) {
          const canPrimaryExpandTo = (candidateId: string): boolean => {
            const cleanCand = cleanDispatchId(candidateId)
            if (!cleanCand || excludedPrimaryDispatchIds.has(cleanCand)) {
              return false
            }
            const linkedUids = linkedItemUidsByDispatchId.get(cleanCand)
            if (linkedUids && linkedUids.size > 0) {
              return Array.from(linkedUids).some((u) => priorPrimaryItemUids.has(u))
            }
            return true
          }
          const primaryQueue = Array.from(priorPrimarySeedDispatchIds)
          while (primaryQueue.length > 0) {
            const pDispId = cleanDispatchId(primaryQueue.shift())
            if (!pDispId || excludedPrimaryDispatchIds.has(pDispId)) {
              continue
            }
            excludedPrimaryDispatchIds.add(pDispId)
            const pRow = byIdStmt.get(pDispId)
            if (pRow) {
              const pSessId = stripSessionPrefix(
                pRow.assignee_orca_session_id as string | undefined
              )
              if (pSessId && !target.homeChatIds?.has(pSessId)) {
                excludedPrimaryWorkerSessionIds.add(pSessId)
              }
              if (
                typeof pRow.follow_up_of_dispatch_id === 'string' &&
                canPrimaryExpandTo(pRow.follow_up_of_dispatch_id)
              ) {
                primaryQueue.push(cleanDispatchId(pRow.follow_up_of_dispatch_id))
              }
            }
            if (followUpsStmt) {
              for (const ch of followUpsStmt.all(pDispId)) {
                if (typeof ch.id === 'string' && canPrimaryExpandTo(ch.id)) {
                  primaryQueue.push(cleanDispatchId(ch.id))
                }
              }
            }
          }
        }

        resolvedExcludedPrimaryWorkerSessionIds = excludedPrimaryWorkerSessionIds
        for (const exclId of excludedPrimaryDispatchIds) {
          dispatchRefsById.delete(exclId)
        }

        const visitedDispatches = new Set<string>()
        const canTraverseFollowUp = (rawNextId: string | undefined): boolean => {
          const cleanNext = cleanDispatchId(rawNextId)
          if (
            !cleanNext ||
            visitedDispatches.has(cleanNext) ||
            excludedPrimaryDispatchIds.has(cleanNext)
          ) {
            return false
          }
          const linkedUids = linkedItemUidsByDispatchId.get(cleanNext)
          if (linkedUids && linkedUids.size > 0) {
            if (
              itemUidsToQuery.size > 0 &&
              !Array.from(linkedUids).some((u) => itemUidsToQuery.has(u))
            ) {
              return false
            }
            if (itemUidsToQuery.size === 0 && hasUnpromotedReusedBotNode) {
              return false
            }
          }
          return true
        }

        const queue: DispatchQueryEntry[] = Array.from(dispatchRefsById.values())
        while (queue.length > 0) {
          const { dispatchId, ownerLabel, affiliation } = queue.shift()!
          if (visitedDispatches.has(dispatchId) || excludedPrimaryDispatchIds.has(dispatchId)) {
            continue
          }
          visitedDispatches.add(dispatchId)
          const row = byIdStmt.get(dispatchId)
          if (row) {
            const sessId = stripSessionPrefix(row.assignee_orca_session_id as string | undefined)
            const startMs = parseIsoOrEpochMs(row.dispatched_at ?? row.created_at)
            const completedMs = parseIsoOrEpochMs(row.completed_at)
            let win: TimeWindow | null = null
            if (startMs !== null) {
              const windowStartMs = startMs - HOME_WINDOW_PRE_PAD_MS
              if (completedMs !== null) {
                const fixedEndMs = Math.max(startMs, completedMs)
                win = {
                  startMs: windowStartMs,
                  endMs: fixedEndMs,
                  isOpenEnded: false,
                  stableKey: `${windowStartMs}-${fixedEndMs}`
                }
              } else {
                win = {
                  startMs: windowStartMs,
                  endMs: Math.max(startMs, nowMs),
                  isOpenEnded: true,
                  stableKey: `${windowStartMs}-open:dispatch:${dispatchId}`
                }
              }
            }
            if (sessId) {
              const isHome = Boolean(target.homeChatIds?.has(sessId))
              if (isHome || !excludedPrimaryWorkerSessionIds.has(sessId)) {
                addCandidate(sessId, ownerLabel, isHome, isHome ? win : null, affiliation)
              }
            }
            if (
              typeof row.follow_up_of_dispatch_id === 'string' &&
              canTraverseFollowUp(row.follow_up_of_dispatch_id)
            ) {
              queue.push({
                dispatchId: cleanDispatchId(row.follow_up_of_dispatch_id),
                ownerLabel,
                affiliation
              })
            }
          }
          if (followUpsStmt) {
            const children = followUpsStmt.all(dispatchId)
            for (const ch of children) {
              if (typeof ch.id === 'string' && canTraverseFollowUp(ch.id)) {
                queue.push({ dispatchId: cleanDispatchId(ch.id), ownerLabel, affiliation })
              }
            }
          }
        }
      })
    }

    for (const dp of directPodSessions) {
      if (bySessionId.has(dp.sessionId)) {
        continue
      }
      const isHome = Boolean(target.homeChatIds?.has(dp.sessionId))
      if (isHome || !resolvedExcludedPrimaryWorkerSessionIds.has(dp.sessionId)) {
        addCandidate(dp.sessionId, dp.ownerLabel, isHome, null, dp.affiliation)
      }
    }

    const candidates: SessionCandidate[] = Array.from(bySessionId.values()).map((c) => ({
      sessionId: c.sessionId,
      nodeLabel: c.nodeLabel,
      isHomeChat: !c.hasNonHomeRef,
      timeWindows: c.timeWindows,
      affiliation: c.affiliation,
      allAffiliations: c.allAffiliations
    }))

    return {
      candidates,
      worktreeSelectors: Array.from(worktreeSelectorSet),
      localPaths: Array.from(localPathSet),
      reusedMeta: extractTargetReusedSessionMeta(
        chain,
        promotedOpenWindowNodes,
        promotedPrimaryTaskKeyByChatId
      )
    }
  }

  const readSessionRecordMetas = async (
    sessionIds: readonly string[]
  ): Promise<Map<string, SessionRecordMeta>> => {
    const map = new Map<string, SessionRecordMeta>()
    if (sessionIds.length === 0 || !(await fileStatOrNull(sessDbPath))) {
      return map
    }
    withReadOnlySqlite(sessDbPath, (db) => {
      const cols = getTableColumns(db, 'agent_session_records')
      if (!cols.has('session_id') || !cols.has('record_json')) {
        return
      }
      const selectSql = cols.has('adopted_native_id')
        ? 'SELECT session_id, record_json, adopted_native_id FROM agent_session_records WHERE session_id = ?'
        : 'SELECT session_id, record_json FROM agent_session_records WHERE session_id = ?'
      const stmt = db.prepare(selectSql)

      for (const sid of sessionIds) {
        const row = stmt.get(sid) ?? stmt.get(`orca_session_id:${sid}`)
        if (!row || typeof row.record_json !== 'string') {
          continue
        }
        let rec: Record<string, unknown>
        try {
          rec = JSON.parse(row.record_json) as Record<string, unknown>
        } catch {
          continue
        }
        const provider =
          typeof rec.provider === 'string' && rec.provider.trim()
            ? rec.provider.trim().toLowerCase()
            : 'unknown'
        let rawAccountHome: string | null = null
        if (typeof rec.accountHome === 'string' && rec.accountHome.trim()) {
          rawAccountHome = rec.accountHome.trim()
        } else if (rec.accountHome && typeof rec.accountHome === 'object') {
          const objPath = (rec.accountHome as Record<string, unknown>).path
          if (typeof objPath === 'string' && objPath.trim()) {
            rawAccountHome = objPath.trim()
          }
        }
        const accountHome = rawAccountHome
          ? path.isAbsolute(rawAccountHome)
            ? rawAccountHome
            : path.join(orcaDataDir, rawAccountHome)
          : null

        let adoptedNativeId =
          typeof row.adopted_native_id === 'string' && row.adopted_native_id.trim()
            ? row.adopted_native_id.trim()
            : typeof rec.adoptedNativeId === 'string' && rec.adoptedNativeId.trim()
              ? rec.adoptedNativeId.trim()
              : null

        if (!adoptedNativeId && Array.isArray(rec.providerHandleChain)) {
          for (let i = rec.providerHandleChain.length - 1; i >= 0; i--) {
            const link = rec.providerHandleChain[i] as { handle?: Record<string, unknown> } | null
            const h = link?.handle
            if (h && typeof h === 'object') {
              const candidateId = h.nativeId ?? h.sessionId ?? h.threadId
              if (typeof candidateId === 'string' && candidateId.trim()) {
                adoptedNativeId = candidateId.trim()
                break
              }
            }
          }
        }

        const resumeCursor =
          rec.resumeCursor && typeof rec.resumeCursor === 'object'
            ? (rec.resumeCursor as Record<string, unknown>)
            : null
        const options =
          rec.options && typeof rec.options === 'object'
            ? (rec.options as Record<string, unknown>)
            : null
        const lastTurn =
          rec.lastTurn && typeof rec.lastTurn === 'object'
            ? (rec.lastTurn as Record<string, unknown>)
            : null
        const location =
          rec.location && typeof rec.location === 'object'
            ? (rec.location as Record<string, unknown>)
            : null

        const rawWsId =
          typeof location?.workspaceId === 'string' && location.workspaceId.trim()
            ? location.workspaceId.trim()
            : null
        const rawLaunchDir =
          typeof rec.launchDirectory === 'string' && rec.launchDirectory.trim()
            ? rec.launchDirectory.trim()
            : null

        const localWorkspacePath: string | null =
          rawLaunchDir ?? extractDirFromWorkspaceSelector(rawWsId)

        map.set(sid, {
          sessionId: sid,
          provider,
          accountHome,
          adoptedNativeId,
          optionsModel: normalizeSessionModelField(options?.model),
          resumeCursorModel: normalizeSessionModelField(resumeCursor?.model),
          effort:
            typeof options?.effort === 'string' && options.effort.trim()
              ? options.effort.trim()
              : null,
          isSettled: lastTurn?.state === 'settled',
          workspaceSelector: localWorkspacePath ? `path:${localWorkspacePath}` : rawWsId,
          localWorkspacePath
        })
      }
    })
    return map
  }

  const readJournalTurnFallback = async (sessionId: string): Promise<TokenStep[]> => {
    if (!(await fileStatOrNull(sessDbPath))) {
      return []
    }
    const steps: TokenStep[] = []
    withReadOnlySqlite(sessDbPath, (db) => {
      const cols = getTableColumns(db, 'journal_items')
      const jsonCol = cols.has('payload_json')
        ? 'payload_json'
        : cols.has('body_json')
          ? 'body_json'
          : null
      if (!jsonCol) {
        return
      }
      const hasCompletedAt = cols.has('turn_completed_at')
      const sql = `SELECT ${jsonCol} AS jdoc${hasCompletedAt ? ', turn_completed_at' : ''} FROM journal_items WHERE (session_id = ? OR session_id = ?) AND kind = 'turn' ORDER BY ordinal ASC`
      const rows = db.prepare(sql).all(sessionId, `orca_session_id:${sessionId}`)
      for (const row of rows) {
        if (typeof row.jdoc !== 'string') {
          continue
        }
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(row.jdoc) as Record<string, unknown>
        } catch {
          continue
        }
        const body =
          parsed.body && typeof parsed.body === 'object'
            ? (parsed.body as Record<string, unknown>)
            : parsed
        const ctxUsage =
          body.contextUsage && typeof body.contextUsage === 'object'
            ? (body.contextUsage as Record<string, unknown>)
            : null
        const used =
          ctxUsage?.used && typeof ctxUsage.used === 'object'
            ? (ctxUsage.used as Record<string, unknown>)
            : null
        const usage =
          used?.usage && typeof used.usage === 'object'
            ? (used.usage as Record<string, unknown>)
            : null
        if (!usage) {
          continue
        }

        const uncachedInputTokens = toPositiveInt(usage.inputTokens)
        const cacheReadInputTokens = toPositiveInt(usage.cacheReadInputTokens)
        const cacheWriteInputTokens = toPositiveInt(usage.cacheCreationInputTokens)
        const totalOutputTokens = toPositiveInt(usage.outputTokens)
        const totalInputTokens =
          uncachedInputTokens + cacheReadInputTokens + cacheWriteInputTokens
        if (totalInputTokens <= 0 && totalOutputTokens <= 0) {
          continue
        }

        const tsMs =
          parseTimestampMs(body.completedAt) ??
          parseTimestampMs(body.startedAt) ??
          parseTimestampMs(parsed.observedAt) ??
          parseTimestampMs(used?.capturedAt) ??
          parseTimestampMs(row.turn_completed_at)

        steps.push({
          timestampMs: tsMs,
          uncachedInputTokens,
          cacheWriteInputTokens,
          cacheReadInputTokens,
          totalOutputTokens,
          thinkingTokens: null,
          visibleOutputTokens: null,
          totalInputTokens,
          logModel: null,
          isEstimated: true
        })
      }
    })
    return steps
  }

  const parseSessionBill = async (
    candidate: SessionCandidate,
    meta: SessionRecordMeta | null
  ): Promise<SessionParseResult> => {
    const provider = meta?.provider ?? 'unknown'
    const nativeId = meta?.adoptedNativeId ?? candidate.sessionId

    if (provider === 'antigravity') {
      const { dbPath, transcriptPath } = await findAgySessionArtifacts(
        nativeId,
        meta?.accountHome ?? null
      )

      const readAgyDbExactSteps = (
        targetDbPath: string
      ): {
        readOk: boolean
        selfCheckOk: boolean
        skippedOversizedSnapshot: boolean
        steps: TokenStep[]
      } => {
        let selfCheckOk = true
        let skippedOversizedSnapshot = false
        const steps: TokenStep[] = []
        const readOk = withReadOnlySqlite(targetDbPath, (db) => {
          const stepCols = getTableColumns(db, 'steps')
          if (stepCols.has('metadata')) {
            const rows = db
              .prepare('SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL ORDER BY idx ASC')
              .all()
            for (const r of rows) {
              const rawBlob = r.metadata
              if (!(rawBlob instanceof Uint8Array)) {
                selfCheckOk = false
                break
              }
              const parsed = parseAntigravityMetadataBlob(rawBlob)
              if (parsed.kind === 'empty') {
                if (rawBlob.byteLength > AGY_MAX_SNAPSHOT_BLOB_BYTES) {
                  skippedOversizedSnapshot = true
                }
                continue
              }
              if (parsed.kind === 'corrupt') {
                selfCheckOk = false
                break
              }
              const { kind: _kind, ...step } = parsed
              steps.push(step)
            }
          }

          // Fallback/supplement from gen_metadata when steps table has no exact usage rows yet,
          // strictly skipping >100KB trailing state/environment snapshot blobs without exact usage.
          if (selfCheckOk && steps.length === 0) {
            const genCols = getTableColumns(db, 'gen_metadata')
            if (genCols.has('data')) {
              const genRows = db
                .prepare('SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL ORDER BY idx ASC')
                .all()
              for (const r of genRows) {
                const rawBlob = r.data
                if (!(rawBlob instanceof Uint8Array)) {
                  continue
                }
                const parsed = parseAntigravityGenMetadataBlob(rawBlob)
                if (parsed.kind === 'empty') {
                  if (rawBlob.byteLength > AGY_MAX_SNAPSHOT_BLOB_BYTES) {
                    skippedOversizedSnapshot = true
                  }
                  continue
                }
                if (parsed.kind === 'corrupt') {
                  selfCheckOk = false
                  break
                }
                const { kind: _kind, ...step } = parsed
                steps.push(step)
              }
            }
          }
          return true
        })

        return {
          readOk: Boolean(readOk),
          selfCheckOk,
          skippedOversizedSnapshot,
          steps
        }
      }

      // Priority 1: Exact reconciliation via transcript.jsonl (PLANNER_RESPONSE input_tokens + cache_read_tokens)
      if (isTranscriptWithinSizeLimit(transcriptPath)) {
        const trBillInfo = await statBillFileWithFingerprint(transcriptPath)
        if (trBillInfo && trBillInfo.stat.size <= AGY_MAX_TRANSCRIPT_BYTES) {
          metrics.billReads++
          let trText = ''
          try {
            trText = await fs.readFile(transcriptPath, 'utf8')
          } catch {
            trText = ''
          }
          const trParsed = parseAntigravityTranscriptJsonl(trText)
          if (trParsed.steps.length > 0) {
            const mergedSteps = trParsed.steps.map((s) => ({ ...s }))
            if (dbPath) {
              const dbRes = readAgyDbExactSteps(dbPath)
              if (dbRes.readOk && dbRes.selfCheckOk && dbRes.steps.length > 0) {
                // Enrich missing thinkingTokens on aligned exact steps without altering token totals or step count
                const commonLen = Math.min(mergedSteps.length, dbRes.steps.length)
                for (let i = 0; i < commonLen; i++) {
                  const trStep = mergedSteps[i]
                  const dbStep = dbRes.steps[i]
                  if (
                    trStep.thinkingTokens === null &&
                    dbStep.thinkingTokens !== null &&
                    dbStep.totalOutputTokens === trStep.totalOutputTokens
                  ) {
                    trStep.thinkingTokens = dbStep.thinkingTokens
                    trStep.visibleOutputTokens = dbStep.visibleOutputTokens
                  }
                }
                // Append any newer exact DB steps that have not flushed to transcript.jsonl yet
                const lastTrTs = mergedSteps[mergedSteps.length - 1]?.timestampMs ?? null
                if (dbRes.steps.length > mergedSteps.length && lastTrTs !== null) {
                  for (let i = mergedSteps.length; i < dbRes.steps.length; i++) {
                    const extra = dbRes.steps[i]
                    if (
                      !extra.isEstimated &&
                      extra.timestampMs !== null &&
                      extra.timestampMs > lastTrTs
                    ) {
                      mergedSteps.push(extra)
                    }
                  }
                }
              }
            }
            return {
              quality: 'exact',
              billFilePath: transcriptPath,
              fingerprint: trBillInfo.fingerprint,
              sourceHint: null,
              steps: mergedSteps,
              logModel: trParsed.logModel
            }
          }
        }
      }

      // Priority 2: Antigravity .db exact usage (steps / gen_metadata with >100KB snapshot blob filtering)
      if (dbPath) {
        const billInfo = await statBillFileWithFingerprint(dbPath)
        if (billInfo) {
          metrics.billReads++
          const fp = billInfo.fingerprint
          const dbRes = readAgyDbExactSteps(dbPath)

          if (dbRes.readOk && dbRes.selfCheckOk && dbRes.steps.length > 0) {
            return {
              quality: 'exact',
              billFilePath: dbPath,
              fingerprint: fp,
              sourceHint: null,
              steps: dbRes.steps,
              logModel: null
            }
          }

          if (dbRes.readOk && dbRes.selfCheckOk && dbRes.skippedOversizedSnapshot) {
            return {
              quality: 'unavailable',
              billFilePath: dbPath,
              fingerprint: fp,
              sourceHint: '会话运行中尚未产出完整精确步骤（已过滤大体积状态快照块）',
              steps: [],
              logModel: null
            }
          }

          // Self-check failed or corrupt protobuf -> fallback to journal_items contextUsage
          const fallbackSteps = await readJournalTurnFallback(candidate.sessionId)
          if (fallbackSteps.length > 0) {
            return {
              quality: 'estimated',
              billFilePath: null,
              fingerprint: null,
              sourceHint: 'steps.metadata 自校验未通过，已降级为 contextUsage 估算值',
              steps: fallbackSteps,
              logModel: null
            }
          }
          return {
            quality: 'unavailable',
            billFilePath: null,
            fingerprint: null,
            sourceHint: '无可用账单记录',
            steps: [],
            logModel: null
          }
        }
      }

      // Antigravity db & transcript missing -> fallback to journal_items contextUsage
      const fallbackSteps = await readJournalTurnFallback(candidate.sessionId)
      if (fallbackSteps.length > 0) {
        return {
          quality: 'estimated',
          billFilePath: null,
          fingerprint: null,
          sourceHint: '底层会话库缺失，已降级为 contextUsage 估算值',
          steps: fallbackSteps,
          logModel: null
        }
      }
      return {
        quality: 'unavailable',
        billFilePath: null,
        fingerprint: null,
        sourceHint: '底层会话账单缺失',
        steps: [],
        logModel: null
      }
    }

    if (provider === 'claude') {
      const jsonlPath = await findClaudeFile(nativeId)
      if (!jsonlPath) {
        const fallbackSteps = await readJournalTurnFallback(candidate.sessionId)
        if (fallbackSteps.length > 0) {
          return {
            quality: 'estimated',
            billFilePath: null,
            fingerprint: null,
            sourceHint: 'Claude JSONL 日志缺失，已降级为 contextUsage 估算值',
            steps: fallbackSteps,
            logModel: null
          }
        }
        return {
          quality: 'unavailable',
          billFilePath: null,
          fingerprint: null,
          sourceHint: 'Claude JSONL 日志缺失',
          steps: [],
          logModel: null
        }
      }
      const billInfo = await statBillFileWithFingerprint(jsonlPath)
      if (!billInfo) {
        return {
          quality: 'unavailable',
          billFilePath: null,
          fingerprint: null,
          sourceHint: 'Claude JSONL 不可读',
          steps: [],
          logModel: null
        }
      }
      metrics.billReads++
      const text = await fs.readFile(jsonlPath, 'utf8')
      const { steps, logModel } = parseClaudeJsonlContent(text)
      if (steps.length === 0) {
        return {
          quality: 'unavailable',
          billFilePath: jsonlPath,
          fingerprint: billInfo.fingerprint,
          sourceHint: 'Claude JSONL 无有效 usage 事件',
          steps: [],
          logModel
        }
      }
      return {
        quality: 'exact',
        billFilePath: jsonlPath,
        fingerprint: billInfo.fingerprint,
        sourceHint: null,
        steps,
        logModel
      }
    }

    if (provider === 'codex') {
      const jsonlPath = await findCodexFile(nativeId)
      if (!jsonlPath) {
        const fallbackSteps = await readJournalTurnFallback(candidate.sessionId)
        if (fallbackSteps.length > 0) {
          return {
            quality: 'estimated',
            billFilePath: null,
            fingerprint: null,
            sourceHint: 'Codex JSONL 日志缺失，已降级为 contextUsage 估算值',
            steps: fallbackSteps,
            logModel: null
          }
        }
        return {
          quality: 'unavailable',
          billFilePath: null,
          fingerprint: null,
          sourceHint: 'Codex JSONL 日志缺失',
          steps: [],
          logModel: null
        }
      }
      const billInfo = await statBillFileWithFingerprint(jsonlPath)
      if (!billInfo) {
        return {
          quality: 'unavailable',
          billFilePath: null,
          fingerprint: null,
          sourceHint: 'Codex JSONL 不可读',
          steps: [],
          logModel: null
        }
      }
      metrics.billReads++
      const text = await fs.readFile(jsonlPath, 'utf8')
      const { steps, logModel } = parseCodexJsonlContent(text)
      if (steps.length === 0) {
        return {
          quality: 'unavailable',
          billFilePath: jsonlPath,
          fingerprint: billInfo.fingerprint,
          sourceHint: 'Codex JSONL 无 token_count 事件',
          steps: [],
          logModel
        }
      }
      return {
        quality: 'exact',
        billFilePath: jsonlPath,
        fingerprint: billInfo.fingerprint,
        sourceHint: null,
        steps,
        logModel
      }
    }

    // Unknown provider: best-effort contextUsage fallback
    const fallbackSteps = await readJournalTurnFallback(candidate.sessionId)
    if (fallbackSteps.length > 0) {
      return {
        quality: 'estimated',
        billFilePath: null,
        fingerprint: null,
        sourceHint: '已回退 contextUsage 估算值',
        steps: fallbackSteps,
        logModel: null
      }
    }
    return {
      quality: 'unavailable',
      billFilePath: null,
      fingerprint: null,
      sourceHint: '暂无账单日志',
      steps: [],
      logModel: null
    }
  }

  const locateBillFileForFingerprint = async (
    candidate: SessionCandidate,
    meta: SessionRecordMeta | null,
    cachedBillFilePath?: string
  ): Promise<{ path: string; stat: fs.FileStats; fingerprint: string } | null> => {
    if (cachedBillFilePath) {
      const info = await statBillFileWithFingerprint(cachedBillFilePath)
      if (info) {
        return { path: cachedBillFilePath, stat: info.stat, fingerprint: info.fingerprint }
      }
    }
    if (!meta) {
      return null
    }
    const nativeId = meta.adoptedNativeId ?? candidate.sessionId
    let p: string | null = null
    if (meta.provider === 'antigravity') {
      const arts = await findAgySessionArtifacts(nativeId, meta.accountHome)
      p = isTranscriptWithinSizeLimit(arts.transcriptPath) ? arts.transcriptPath : arts.dbPath
    } else if (meta.provider === 'claude') {
      p = await findClaudeFile(nativeId)
    } else if (meta.provider === 'codex') {
      p = await findCodexFile(nativeId)
    }
    if (!p) {
      return null
    }
    const info = await statBillFileWithFingerprint(p)
    return info ? { path: p, stat: info.stat, fingerprint: info.fingerprint } : null
  }

  const rememberActiveMemoryCache = (key: string, entry: TokenSummaryCacheEntry): void => {
    if (activeMemoryCache.has(key)) {
      activeMemoryCache.delete(key)
    }
    activeMemoryCache.set(key, entry)
    const maxMemEntries = MAX_TOKEN_CACHE_SESSIONS * 2
    while (activeMemoryCache.size > maxMemEntries) {
      const oldestKey = activeMemoryCache.keys().next().value
      if (oldestKey === undefined) {
        break
      }
      activeMemoryCache.delete(oldestKey)
    }
  }

  const evaluateSession = async (
    candidate: SessionCandidate,
    meta: SessionRecordMeta | null,
    persistedCache: Record<string, TokenSummaryCacheEntry>,
    options: { allowCache: boolean; includeSteps: boolean; isPipelineCompleted: boolean }
  ): Promise<{ evaluation: SessionEvaluation; cacheUpdatedEntry?: TokenSummaryCacheEntry }> => {
    const winSig = candidate.isHomeChat ? buildHomeWindowSignature(candidate.timeWindows) : ''
    const cacheKey = candidate.isHomeChat ? `${candidate.sessionId}#${winSig}` : candidate.sessionId
    const hasOpenEndedWindow =
      candidate.isHomeChat && candidate.timeWindows.some((w) => w.isOpenEnded)
    const canPersist =
      !hasOpenEndedWindow && Boolean(meta?.isSettled || options.isPipelineCompleted)
    const nowMs = now()

    if (options.allowCache && !options.includeSteps) {
      const existingCached = persistedCache[cacheKey] ?? activeMemoryCache.get(cacheKey)
      if (existingCached && existingCached.billFilePath) {
        const located = await locateBillFileForFingerprint(
          candidate,
          meta,
          existingCached.billFilePath
        )
        if (located && located.fingerprint === existingCached.fingerprint) {
          metrics.cacheHits++
          const touched: TokenSummaryCacheEntry = {
            ...existingCached,
            lastAccessedAt: nowMs
          }
          rememberActiveMemoryCache(cacheKey, touched)
          const providerLabel = formatProviderDisplayName(touched.provider, touched.quality)
          return {
            evaluation: {
              candidate,
              meta,
              summary: touched,
              steps: [],
              providerLabel,
              tierHint: computeTierHint(
                touched.tier,
                touched.llmCalls,
                touched.totalOutputTokens,
                touched.thinkingTokens !== null && touched.totalOutputTokens > 0
                  ? Math.round((touched.thinkingTokens / touched.totalOutputTokens) * 100)
                  : null
              )
            },
            cacheUpdatedEntry: canPersist ? touched : undefined
          }
        }
      }
    }

    const rawParsed = await parseSessionBill(candidate, meta)
    let quality = rawParsed.quality
    let sourceHint = rawParsed.sourceHint
    let steps = rawParsed.steps

    if (candidate.isHomeChat && steps.length > 0) {
      const sliced = filterStepsByTimeWindows(steps, candidate.timeWindows)
      if (sliced.missingTimestamp) {
        quality = 'unavailable'
        sourceHint = '复用 Home 会话步骤缺少时间戳，为防串台已降级隐藏'
        steps = []
      } else {
        steps = sliced.steps
        if (steps.length === 0) {
          quality = 'unavailable'
          sourceHint = '该 Home 时间窗内无匹配的模型调用步骤'
        }
      }
    }

    const model = resolveModelName(meta, rawParsed.logModel)
    const tier = classifyModelTier(model, meta?.effort)
    const provider = meta?.provider ?? 'unknown'

    let totalInputTokens = 0
    let totalOutputTokens = 0
    let totalCacheReadTokens = 0
    let thinkingSum = 0
    let anyNullThinking = false
    let peakContextTokens = 0
    let over200kCalls = 0

    for (const s of steps) {
      totalInputTokens += s.totalInputTokens
      totalOutputTokens += s.totalOutputTokens
      totalCacheReadTokens += s.cacheReadInputTokens
      if (s.thinkingTokens === null) {
        anyNullThinking = true
      } else {
        thinkingSum += s.thinkingTokens
      }
      if (s.totalInputTokens > peakContextTokens) {
        peakContextTokens = s.totalInputTokens
      }
      if (s.totalInputTokens > OVER_200K_THRESHOLD) {
        over200kCalls++
      }
    }

    const thinkingTokens =
      steps.length === 0 || quality === 'estimated' || anyNullThinking ? null : thinkingSum
    const { spikeCount, maxSpikeDelta } = computeStepSpikesMeta(steps)
    const warmStats = analyzeSessionWarmCacheAndBreakpoints(steps, candidate.nodeLabel)

    const summary: TokenSummaryCacheEntry = {
      cacheKey,
      fingerprint: rawParsed.fingerprint ?? '',
      billFilePath: rawParsed.billFilePath ?? '',
      provider,
      model,
      tier,
      quality,
      sourceHint,
      llmCalls: steps.length,
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      warmLlmCalls: warmStats.warmLlmCalls,
      warmInputTokens: warmStats.warmInputTokens,
      warmCacheReadTokens: warmStats.warmCacheReadTokens,
      nonTtlWarmCalls: warmStats.nonTtlWarmCalls,
      nonTtlWarmInputTokens: warmStats.nonTtlWarmInputTokens,
      nonTtlWarmCacheReadTokens: warmStats.nonTtlWarmCacheReadTokens,
      ttlCacheDropCount: warmStats.ttlCacheDropCount,
      hotCacheBreakCount: warmStats.hotCacheBreakCount,
      thinkingTokens,
      peakContextTokens,
      over200kCalls,
      spikeCount,
      maxSpikeDelta,
      hasContinuousCalls: steps.length >= 3,
      lastAccessedAt: nowMs
    }

    if (summary.billFilePath && summary.fingerprint) {
      rememberActiveMemoryCache(cacheKey, summary)
    }

    const thinkingRatioPct =
      thinkingTokens !== null && totalOutputTokens > 0
        ? Math.round((thinkingTokens / totalOutputTokens) * 100)
        : null

    return {
      evaluation: {
        candidate,
        meta,
        summary,
        steps,
        providerLabel: formatProviderDisplayName(provider, quality),
        tierHint: computeTierHint(tier, steps.length, totalOutputTokens, thinkingRatioPct)
      },
      cacheUpdatedEntry:
        canPersist && summary.billFilePath && summary.fingerprint ? summary : undefined
    }
  }

  const queryJournalToolCallSpikes = async (
    evaluations: readonly SessionEvaluation[]
  ): Promise<TokenContextSpike[]> => {
    if (evaluations.length === 0 || !(await fileStatOrNull(sessDbPath))) {
      return []
    }
    metrics.journalToolCallQueries++
    const spikes: TokenContextSpike[] = []

    withReadOnlySqlite(sessDbPath, (db) => {
      const cols = getTableColumns(db, 'journal_items')
      const jsonCol = cols.has('payload_json')
        ? 'payload_json'
        : cols.has('body_json')
          ? 'body_json'
          : null
      if (!jsonCol) {
        return
      }
      const hasBlob = cols.has('output_blob')
      const hasCompletedAt = cols.has('turn_completed_at')
      const sql = `SELECT ${jsonCol} AS jdoc${hasBlob ? ', length(output_blob) AS blob_len' : ''}${hasCompletedAt ? ', turn_completed_at' : ''} FROM journal_items WHERE (session_id = ? OR session_id = ?) AND kind = 'tool-call' ORDER BY ordinal ASC`
      const stmt = db.prepare(sql)

      for (const ev of evaluations) {
        const rows = stmt.all(ev.candidate.sessionId, `orca_session_id:${ev.candidate.sessionId}`)
        const { stepSpikeDeltas } = computeStepSpikesMeta(ev.steps)

        for (const r of rows) {
          if (typeof r.jdoc !== 'string') {
            continue
          }
          let parsed: Record<string, unknown>
          try {
            parsed = JSON.parse(r.jdoc) as Record<string, unknown>
          } catch {
            continue
          }
          const body =
            parsed.body && typeof parsed.body === 'object'
              ? (parsed.body as Record<string, unknown>)
              : parsed
          const tsMs =
            parseTimestampMs(parsed.observedAt) ??
            parseTimestampMs(body.observedAt) ??
            parseTimestampMs(r.turn_completed_at)

          if (ev.candidate.isHomeChat) {
            if (
              tsMs === null ||
              !ev.candidate.timeWindows.some((w) => tsMs >= w.startMs && tsMs <= w.endMs)
            ) {
              continue
            }
          }

          const toolName =
            typeof body.name === 'string' && body.name.trim()
              ? body.name.trim()
              : typeof body.toolName === 'string' && body.toolName.trim()
                ? body.toolName.trim()
                : typeof body.tool === 'string' && body.tool.trim()
                  ? body.tool.trim()
                  : 'tool_call'

          const blobBytes = typeof r.blob_len === 'number' && Number.isFinite(r.blob_len) ? r.blob_len : 0
          let bodyOutputChars = 0
          if (typeof body.output === 'string') {
            bodyOutputChars = body.output.length
          } else if (body.output && typeof body.output === 'object') {
            try {
              bodyOutputChars = JSON.stringify(body.output).length
            } catch {
              bodyOutputChars = 0
            }
          } else if (typeof body.result === 'string') {
            bodyOutputChars = body.result.length
          }

          const explicitTokens = toPositiveInt(body.tokens ?? body.outputTokens)
          const approxFromBytes = Math.round(Math.max(blobBytes, bodyOutputChars) / 4)
          let estimatedTokens = Math.max(explicitTokens, approxFromBytes)

          // Correlate with nearby step spike if raw payload length is small (e.g. truncated inline)
          if (estimatedTokens < SPIKE_THRESHOLD_TOKENS && tsMs !== null) {
            const matchedStep = stepSpikeDeltas.find(
              (sd) => sd.timestampMs !== null && Math.abs(sd.timestampMs - tsMs) <= 15_000
            )
            if (matchedStep && (blobBytes >= 2000 || bodyOutputChars >= 2000)) {
              estimatedTokens = Math.max(estimatedTokens, matchedStep.delta)
            }
          }

          if (estimatedTokens < SPIKE_THRESHOLD_TOKENS) {
            continue
          }

          const argsSummary = sanitizeToolArgsForPrompt(
            body.input ?? body.args ?? body.arguments ?? '',
            homedir
          )

          spikes.push({
            nodeLabel: ev.candidate.nodeLabel,
            toolName,
            argsSummary: argsSummary || '(无入参摘要)',
            deltaTokens: estimatedTokens,
            stepTokens: estimatedTokens,
            timestampMs: tsMs
          })
        }
      }
    })

    spikes.sort(
      (a, b) =>
        b.deltaTokens - a.deltaTokens ||
        a.nodeLabel.localeCompare(b.nodeLabel) ||
        a.toolName.localeCompare(b.toolName)
    )
    return spikes.slice(0, 5)
  }

  return {
    getMetrics(): TokenDiagnosticsMetrics {
      return { ...metrics }
    },

    async readKnownChatItemsForChats(
      chatIds: Iterable<string>
    ): Promise<
      Array<{
        chatId: string
        itemNumber: number | null
        uid: string | null
        taskKey: string | null
      }>
    > {
      const cleanIds = Array.from(
        new Set(
          Array.from(chatIds)
            .map((id) => stripSessionPrefix(id))
            .filter((id): id is string => Boolean(id))
        )
      )
      if (cleanIds.length === 0 || !(await fileStatOrNull(botItemsDbPath))) {
        return []
      }
      const out: Array<{
        chatId: string
        itemNumber: number | null
        uid: string | null
        taskKey: string | null
      }> = []
      withReadOnlySqlite(botItemsDbPath, (db) => {
        const itemCols = getTableColumns(db, 'items')
        if (!itemCols.has('uid') || !itemCols.has('chat_id')) {
          return
        }
        const numberSel = itemCols.has('number') ? ', number' : ''
        const titleSel = itemCols.has('title') ? ', title' : ''
        const byChatStmt = db.prepare(
          `SELECT uid${numberSel}${titleSel} FROM items WHERE chat_id = ?`
        )
        for (const cid of cleanIds) {
          const seenUids = new Set<string>()
          for (const qk of [cid, `orca_session_id:${cid}`]) {
            for (const r of byChatStmt.all(qk) as Array<Record<string, unknown>>) {
              const rUid = typeof r.uid === 'string' && r.uid.trim() ? r.uid.trim() : null
              if (rUid && seenUids.has(rUid)) {
                continue
              }
              if (rUid) {
                seenUids.add(rUid)
              }
              const rNum =
                typeof r.number === 'number' && Number.isFinite(r.number) ? r.number : null
              const rTitle = typeof r.title === 'string' ? r.title : ''
              out.push({
                chatId: cid,
                itemNumber: rNum,
                uid: rUid,
                taskKey: extractItemOwnTaskKey(rTitle)
              })
            }
          }
        }
      })
      return out
    },

    async readChatTriggerOriginsForChats(
      chatIds: Iterable<string>
    ): Promise<Map<string, ChatTriggerOrigin>> {
      const cleanIds = Array.from(
        new Set(
          Array.from(chatIds)
            .map((id) => stripSessionPrefix(id))
            .filter((id): id is string => Boolean(id))
        )
      )
      const out = new Map<string, ChatTriggerOrigin>()
      if (cleanIds.length === 0 || !(await fileStatOrNull(orchDbPath))) {
        return out
      }
      withReadOnlySqlite(orchDbPath, (db) => {
        const cols = getTableColumns(db, 'bot_conversation_acts_for')
        if (!cols.has('session_id')) {
          return
        }
        const autoSel = cols.has('automation_id') ? ', automation_id' : ', NULL AS automation_id'
        const trigSel = cols.has('triggered_by') ? ', triggered_by' : ', NULL AS triggered_by'
        const actsSel = cols.has('acts_for') ? ', acts_for' : ', NULL AS acts_for'
        const stmt = db.prepare(
          `SELECT session_id${autoSel}${trigSel}${actsSel} FROM bot_conversation_acts_for WHERE session_id = ? OR session_id = ? LIMIT 1`
        )
        for (const cid of cleanIds) {
          const row = stmt.get(cid, `orca_session_id:${cid}`) as Record<string, unknown> | undefined
          if (!row) continue
          const autoId =
            typeof row.automation_id === 'string' && row.automation_id.trim()
              ? row.automation_id.trim()
              : ''
          if (autoId) {
            out.set(cid, { roleKind: 'automation' })
            continue
          }
          const fromTrig = classifyAuthoritativeTriggerToken(row.triggered_by)
          if (fromTrig) {
            out.set(cid, { roleKind: fromTrig })
            continue
          }
          const fromActs = classifyAuthoritativeTriggerToken(row.acts_for)
          if (fromActs) {
            out.set(cid, { roleKind: fromActs })
          }
        }
      })
      return out
    },

    async readActiveWorkerTerminals(): Promise<RawTerminalEntry[]> {
      if (!(await fileStatOrNull(orchDbPath))) {
        return []
      }
      const entries: RawTerminalEntry[] = []
      const seenHandles = new Set<string>()
      const blockedHandles = new Set<string>()
      const isTerminalDcStatus = (st: string): boolean =>
        st === 'completed' ||
        st === 'done' ||
        st === 'succeeded' ||
        st === 'failed' ||
        st === 'failure' ||
        st === 'error' ||
        st === 'canceled' ||
        st === 'cancelled' ||
        st === 'stopped' ||
        st === 'abandoned' ||
        st === 'interrupted' ||
        st === 'timeout' ||
        st === 'crash' ||
        st === 'killed' ||
        st === 'terminated'
      const isActiveDcStatus = (st: string): boolean =>
        st === 'dispatched' ||
        st === 'in_progress' ||
        st === 'ready' ||
        st === 'blocked' ||
        st === 'running' ||
        st === 'waiting'
      const parseExecutionHostId = (rawHostScope: unknown): string => {
        if (typeof rawHostScope !== 'string' || !rawHostScope.trim()) {
          return 'local'
        }
        const trimmed = rawHostScope.trim()
        if (!trimmed.startsWith('{')) {
          return trimmed
        }
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>
          if (typeof parsed.hostId === 'string' && parsed.hostId.trim()) {
            return parsed.hostId.trim()
          }
          if (parsed.kind === 'local') {
            return 'local'
          }
        } catch {
          // ignore malformed host_scope json
        }
        return 'local'
      }
      const extractPaneSessionId = (paneKey: string | null): string | null => {
        if (!paneKey) return null
        const m = /^structured-agent-session-([^:]+)/.exec(paneKey)
        return m?.[1] ? stripSessionPrefix(m[1]) : null
      }

      withReadOnlySqlite(orchDbPath, (db) => {
        const wtrCols = getTableColumns(db, 'worker_terminal_resources')
        const dcCols = getTableColumns(db, 'dispatch_contexts')
        const hasDc = dcCols.has('id')

        if (wtrCols.has('terminal_handle')) {
          const ownerCol = wtrCols.has('owner_dispatch_id')
            ? 'wtr.owner_dispatch_id'
            : 'NULL'
          const originCol = wtrCols.has('origin_dispatch_id')
            ? 'wtr.origin_dispatch_id'
            : 'NULL'
          const joinExpr =
            hasDc && (wtrCols.has('owner_dispatch_id') || wtrCols.has('origin_dispatch_id'))
              ? `LEFT JOIN dispatch_contexts dc ON dc.id = COALESCE(${ownerCol}, ${originCol})`
              : ''
          const selParts = [
            'wtr.terminal_handle AS terminal_handle',
            wtrCols.has('pane_key') ? 'wtr.pane_key AS pane_key' : 'NULL AS pane_key',
            wtrCols.has('worktree_id') ? 'wtr.worktree_id AS worktree_id' : 'NULL AS worktree_id',
            `${ownerCol} AS owner_dispatch_id`,
            `${originCol} AS origin_dispatch_id`,
            wtrCols.has('ownership_state')
              ? 'wtr.ownership_state AS ownership_state'
              : 'NULL AS ownership_state',
            wtrCols.has('release_state')
              ? 'wtr.release_state AS release_state'
              : 'NULL AS release_state',
            wtrCols.has('host_scope') ? 'wtr.host_scope AS host_scope' : 'NULL AS host_scope',
            joinExpr && dcCols.has('assignee_orca_session_id')
              ? 'dc.assignee_orca_session_id AS assignee_sid'
              : 'NULL AS assignee_sid',
            joinExpr && dcCols.has('status') ? 'dc.status AS dc_status' : 'NULL AS dc_status',
            joinExpr && dcCols.has('completed_at')
              ? 'dc.completed_at AS dc_completed_at'
              : 'NULL AS dc_completed_at'
          ]
          const rows = db
            .prepare(
              `SELECT ${selParts.join(', ')} FROM worker_terminal_resources wtr ${joinExpr} ORDER BY wtr.rowid DESC LIMIT 200`
            )
            .all() as Array<Record<string, unknown>>
          for (const r of rows) {
            const handle =
              typeof r.terminal_handle === 'string' ? r.terminal_handle.trim() : ''
            if (!handle || seenHandles.has(handle) || blockedHandles.has(handle)) continue
            const ownershipState =
              typeof r.ownership_state === 'string'
                ? r.ownership_state.trim().toLowerCase()
                : ''
            const releaseState =
              typeof r.release_state === 'string' ? r.release_state.trim().toLowerCase() : ''
            const dcStatus =
              typeof r.dc_status === 'string' ? r.dc_status.trim().toLowerCase() : ''
            const dcCompletedAtMs = parseIsoOrEpochMs(r.dc_completed_at)
            if (
              ownershipState === 'released' ||
              releaseState === 'released' ||
              releaseState === 'release_pending' ||
              dcCompletedAtMs !== null ||
              (dcStatus !== '' && isTerminalDcStatus(dcStatus))
            ) {
              blockedHandles.add(handle)
              continue
            }
            const paneKey =
              typeof r.pane_key === 'string' && r.pane_key.trim() ? r.pane_key.trim() : null
            const worktreeId =
              typeof r.worktree_id === 'string' && r.worktree_id.trim()
                ? r.worktree_id.trim()
                : null
            const dispatchId =
              cleanDispatchId(r.owner_dispatch_id as string | undefined) ||
              cleanDispatchId(r.origin_dispatch_id as string | undefined) ||
              null
            const sessionId =
              stripSessionPrefix(
                typeof r.assignee_sid === 'string' ? r.assignee_sid : undefined
              ) ?? extractPaneSessionId(paneKey)
            seenHandles.add(handle)
            entries.push({
              handle,
              recordedPaneKey: paneKey,
              worktreeId,
              dispatchId,
              sessionId,
              connected: true,
              orphaned: false,
              executionHostId: parseExecutionHostId(r.host_scope)
            })
          }
        }

        if (hasDc && dcCols.has('assignee_handle')) {
          const selParts = [
            'dc.id AS id',
            'dc.assignee_handle AS assignee_handle',
            dcCols.has('assignee_pane_key')
              ? 'dc.assignee_pane_key AS assignee_pane_key'
              : 'NULL AS assignee_pane_key',
            dcCols.has('assignee_orca_session_id')
              ? 'dc.assignee_orca_session_id AS assignee_sid'
              : 'NULL AS assignee_sid',
            dcCols.has('status') ? 'dc.status AS dc_status' : 'NULL AS dc_status',
            dcCols.has('completed_at')
              ? 'dc.completed_at AS completed_at'
              : 'NULL AS completed_at',
            dcCols.has('host_scope') ? 'dc.host_scope AS host_scope' : 'NULL AS host_scope'
          ]
          const rows = db
            .prepare(
              `SELECT ${selParts.join(', ')} FROM dispatch_contexts dc WHERE dc.assignee_handle IS NOT NULL AND dc.assignee_handle != '' ORDER BY dc.rowid DESC LIMIT 200`
            )
            .all() as Array<Record<string, unknown>>
          for (const r of rows) {
            const handle =
              typeof r.assignee_handle === 'string' ? r.assignee_handle.trim() : ''
            if (!handle || seenHandles.has(handle) || blockedHandles.has(handle)) continue
            const dcStatus =
              typeof r.dc_status === 'string' ? r.dc_status.trim().toLowerCase() : ''
            const completedAtMs = parseIsoOrEpochMs(r.completed_at)
            const isActive =
              completedAtMs === null &&
              !isTerminalDcStatus(dcStatus) &&
              isActiveDcStatus(dcStatus)
            if (!isActive) {
              blockedHandles.add(handle)
              continue
            }
            const paneKey =
              typeof r.assignee_pane_key === 'string' && r.assignee_pane_key.trim()
                ? r.assignee_pane_key.trim()
                : null
            const dispatchId = cleanDispatchId(r.id as string | undefined) || null
            const sessionId =
              stripSessionPrefix(
                typeof r.assignee_sid === 'string' ? r.assignee_sid : undefined
              ) ?? extractPaneSessionId(paneKey)
            seenHandles.add(handle)
            entries.push({
              handle,
              recordedPaneKey: paneKey,
              worktreeId: null,
              dispatchId,
              sessionId,
              connected: true,
              orphaned: false,
              executionHostId: parseExecutionHostId(r.host_scope)
            })
          }
        }
      })

      return entries
    },

    async readRecentCompletedDispatches(params: {
      nowMs: number
      worktrees?: readonly RawWorktreeEntry[]
      bots?: readonly RawBotSummary[]
    }): Promise<RawCompletedDispatchRecord[]> {
      if (!(await fileStatOrNull(orchDbPath))) {
        return []
      }
      const cutoffMs = params.nowMs - COMPLETED_RETENTION_MS
      const botsList = params.bots ?? []
      const botsById = new Map(botsList.map((b) => [b.id, b]))
      const botsByNameLower = new Map(botsList.map((b) => [b.name.trim().toLowerCase(), b]))
      const wtBotByWorkspaceId = new Map<string, RawBotSummary>()
      const wtBotBySessionId = new Map<string, RawBotSummary>()
      for (const wt of params.worktrees ?? []) {
        if (!wt || typeof wt !== 'object') continue
        const rawBot = typeof wt.bot === 'string' ? wt.bot.trim() : ''
        if (!rawBot) continue
        const matched = botsById.get(rawBot) ?? botsByNameLower.get(rawBot.toLowerCase()) ?? null
        if (!matched) continue
        const wtId = typeof wt.worktreeId === 'string' ? wt.worktreeId.trim() : ''
        if (wtId) {
          wtBotByWorkspaceId.set(wtId, matched)
        }
        for (const a of Array.isArray(wt.agents) ? wt.agents : []) {
          if (!a || typeof a !== 'object') continue
          const sid = stripSessionPrefix(
            typeof a.orcaSessionId === 'string' ? a.orcaSessionId : undefined
          )
          if (sid) wtBotBySessionId.set(sid, matched)
          const pKey = typeof a.parentPaneKey === 'string' ? a.parentPaneKey.trim() : ''
          const pm = /^structured-agent-session-([^:]+)/.exec(pKey)
          if (pm?.[1]) wtBotBySessionId.set(pm[1], matched)
        }
      }

      const linkedDispatchIds = new Set<string>()
      const existingItemTaskKeys = new Set<string>()
      const botByKnownChatId = new Map<string, string>()
      if (await fileStatOrNull(botItemsDbPath)) {
        withReadOnlySqlite(botItemsDbPath, (db) => {
          const linkCols = getTableColumns(db, 'item_links')
          if (linkCols.has('ref')) {
            const sql = linkCols.has('kind')
              ? "SELECT ref FROM item_links WHERE kind = 'dispatch'"
              : 'SELECT ref FROM item_links'
            for (const r of db.prepare(sql).all() as Array<Record<string, unknown>>) {
              const dId = cleanDispatchId(r.ref as string | undefined)
              if (dId) linkedDispatchIds.add(dId)
            }
          }
          const itemCols = getTableColumns(db, 'items')
          if (itemCols.has('title')) {
            const chatSel = itemCols.has('chat_id') ? ', chat_id' : ''
            const botSel = itemCols.has('owner_bot_id') ? ', owner_bot_id' : ''
            for (const r of db
              .prepare(`SELECT title${chatSel}${botSel} FROM items`)
              .all() as Array<Record<string, unknown>>) {
              const tk = extractItemOwnTaskKey(typeof r.title === 'string' ? r.title : '')
              if (tk) existingItemTaskKeys.add(tk)
              const cid = stripSessionPrefix(
                typeof r.chat_id === 'string' ? r.chat_id : undefined
              )
              const bId =
                typeof r.owner_bot_id === 'string' && r.owner_bot_id.trim()
                  ? r.owner_bot_id.trim()
                  : ''
              if (cid && bId && !botByKnownChatId.has(cid)) {
                botByKnownChatId.set(cid, bId)
              }
            }
          }
        })
      }

      type RawDbRow = {
        id: string
        runId: string | null
        taskId: string | null
        dcStatus: string
        terminationReason: string | null
        creatorSessionId: string | null
        assigneeSessionId: string | null
        dispatchedAtMs: number | null
        completedAtMs: number | null
        followUpOfId: string | null
        creatorDispatchId: string | null
        taskTitle: string | null
        displayName: string | null
        taskStatus: string | null
        taskResult: string | null
        runObjective: string | null
        runCoordinatorSessionId: string | null
      }

      const activeTaskIds = new Set<string>()
      const activeDispatchIds = new Set<string>()
      const linkedTaskIds = new Set<string>()
      const followUpEdges: Array<{ id: string; followUpOfId: string }> = []
      const taskIdByDispatchId = new Map<string, string>()
      const rows: RawDbRow[] = []

      withReadOnlySqlite(orchDbPath, (db) => {
        const dcCols = getTableColumns(db, 'dispatch_contexts')
        // Require explicit `status` column so minimal token-fixture DBs without lifecycle status stay unaffected
        if (!dcCols.has('id') || !dcCols.has('status') || !dcCols.has('completed_at')) {
          return
        }
        const taskCols = getTableColumns(db, 'tasks')
        const runCols = getTableColumns(db, 'runs')
        const hasTasks = taskCols.has('id') && dcCols.has('task_id')
        const hasRuns = runCols.has('id') && dcCols.has('run_id')

        const selParts = [
          'dc.id AS id',
          'dc.status AS dc_status',
          'dc.completed_at AS completed_at',
          dcCols.has('run_id') ? 'dc.run_id AS run_id' : 'NULL AS run_id',
          dcCols.has('task_id') ? 'dc.task_id AS task_id' : 'NULL AS task_id',
          dcCols.has('termination_reason')
            ? 'dc.termination_reason AS termination_reason'
            : 'NULL AS termination_reason',
          dcCols.has('creator_orca_session_id')
            ? 'dc.creator_orca_session_id AS creator_orca_session_id'
            : 'NULL AS creator_orca_session_id',
          dcCols.has('assignee_orca_session_id')
            ? 'dc.assignee_orca_session_id AS assignee_orca_session_id'
            : 'NULL AS assignee_orca_session_id',
          dcCols.has('dispatched_at')
            ? 'dc.dispatched_at AS dispatched_at'
            : dcCols.has('created_at')
              ? 'dc.created_at AS dispatched_at'
              : 'NULL AS dispatched_at',
          dcCols.has('follow_up_of_dispatch_id')
            ? 'dc.follow_up_of_dispatch_id AS follow_up_of_dispatch_id'
            : 'NULL AS follow_up_of_dispatch_id',
          dcCols.has('creator_dispatch_id')
            ? 'dc.creator_dispatch_id AS creator_dispatch_id'
            : 'NULL AS creator_dispatch_id',
          hasTasks && taskCols.has('task_title') ? 't.task_title AS task_title' : 'NULL AS task_title',
          hasTasks && taskCols.has('display_name')
            ? 't.display_name AS display_name'
            : 'NULL AS display_name',
          hasTasks && taskCols.has('status') ? 't.status AS task_status' : 'NULL AS task_status',
          hasTasks && taskCols.has('result') ? 't.result AS task_result' : 'NULL AS task_result',
          hasRuns && runCols.has('objective') ? 'r.objective AS run_objective' : 'NULL AS run_objective',
          hasRuns && runCols.has('coordinator_orca_session_id')
            ? 'r.coordinator_orca_session_id AS run_coord_sid'
            : 'NULL AS run_coord_sid'
        ]
        const joins = [
          hasTasks ? 'LEFT JOIN tasks t ON t.id = dc.task_id' : '',
          hasRuns ? 'LEFT JOIN runs r ON r.id = dc.run_id' : ''
        ]
          .filter(Boolean)
          .join(' ')

        const allRows = db
          .prepare(
            `SELECT ${selParts.join(', ')} FROM dispatch_contexts dc ${joins} ORDER BY dc.rowid DESC LIMIT 300`
          )
          .all() as Array<Record<string, unknown>>

        for (const r of allRows) {
          const id = cleanDispatchId(r.id as string | undefined)
          if (!id) continue
          const dcStatus =
            typeof r.dc_status === 'string' ? r.dc_status.trim().toLowerCase() : ''
          const taskId =
            typeof r.task_id === 'string' && r.task_id.trim() ? r.task_id.trim() : null
          const followUpOfId =
            cleanDispatchId(r.follow_up_of_dispatch_id as string | undefined) || null
          if (taskId) {
            taskIdByDispatchId.set(id, taskId)
          }
          if (followUpOfId) {
            followUpEdges.push({ id, followUpOfId })
          }
          if (taskId && linkedDispatchIds.has(id)) {
            linkedTaskIds.add(taskId)
          }
          const completedAtMs = parseIsoOrEpochMs(r.completed_at)
          const isRunning =
            completedAtMs === null ||
            dcStatus === 'dispatched' ||
            dcStatus === 'in_progress' ||
            dcStatus === 'ready' ||
            dcStatus === 'blocked'
          if (isRunning) {
            activeDispatchIds.add(id)
            if (followUpOfId) activeDispatchIds.add(followUpOfId)
            if (taskId) activeTaskIds.add(taskId)
            continue
          }
          rows.push({
            id,
            runId: typeof r.run_id === 'string' && r.run_id.trim() ? r.run_id.trim() : null,
            taskId,
            dcStatus,
            terminationReason:
              typeof r.termination_reason === 'string' && r.termination_reason.trim()
                ? r.termination_reason.trim().toLowerCase()
                : null,
            creatorSessionId: stripSessionPrefix(
              typeof r.creator_orca_session_id === 'string'
                ? r.creator_orca_session_id
                : undefined
            ),
            assigneeSessionId: stripSessionPrefix(
              typeof r.assignee_orca_session_id === 'string'
                ? r.assignee_orca_session_id
                : undefined
            ),
            dispatchedAtMs: parseIsoOrEpochMs(r.dispatched_at),
            completedAtMs,
            followUpOfId,
            creatorDispatchId: cleanDispatchId(r.creator_dispatch_id as string | undefined) || null,
            taskTitle:
              typeof r.task_title === 'string' && r.task_title.trim()
                ? r.task_title.trim()
                : null,
            displayName:
              typeof r.display_name === 'string' && r.display_name.trim()
                ? r.display_name.trim()
                : null,
            taskStatus:
              typeof r.task_status === 'string' && r.task_status.trim()
                ? r.task_status.trim().toLowerCase()
                : null,
            taskResult:
              typeof r.task_result === 'string' && r.task_result.trim()
                ? r.task_result.trim()
                : null,
            runObjective:
              typeof r.run_objective === 'string' && r.run_objective.trim()
                ? r.run_objective.trim()
                : null,
            runCoordinatorSessionId: stripSessionPrefix(
              typeof r.run_coord_sid === 'string' ? r.run_coord_sid : undefined
            )
          })
        }
      })

      if (rows.length === 0) {
        return []
      }

      // Bidirectionally propagate `linkedDispatchIds` and `activeDispatchIds` across all scanned follow_up chains
      for (let pass = 0; pass <= followUpEdges.length; pass++) {
        let changed = false
        for (const edge of followUpEdges) {
          if (linkedDispatchIds.has(edge.id) && !linkedDispatchIds.has(edge.followUpOfId)) {
            linkedDispatchIds.add(edge.followUpOfId)
            changed = true
          } else if (linkedDispatchIds.has(edge.followUpOfId) && !linkedDispatchIds.has(edge.id)) {
            linkedDispatchIds.add(edge.id)
            changed = true
          }
          if (activeDispatchIds.has(edge.id) && !activeDispatchIds.has(edge.followUpOfId)) {
            activeDispatchIds.add(edge.followUpOfId)
            changed = true
          } else if (activeDispatchIds.has(edge.followUpOfId) && !activeDispatchIds.has(edge.id)) {
            activeDispatchIds.add(edge.id)
            changed = true
          }
        }
        if (!changed) break
      }
      for (const [dispId, tId] of taskIdByDispatchId.entries()) {
        if (activeDispatchIds.has(dispId)) activeTaskIds.add(tId)
        if (linkedDispatchIds.has(dispId)) linkedTaskIds.add(tId)
      }

      const candidateRows = rows.filter((r) => {
        if (r.completedAtMs === null || r.completedAtMs < cutoffMs) {
          return false
        }
        if (r.creatorDispatchId) {
          // Nested sub-helper dispatch under an outer worker dispatch
          return false
        }
        if (linkedDispatchIds.has(r.id) || (r.taskId && linkedTaskIds.has(r.taskId))) {
          return false
        }
        if (activeDispatchIds.has(r.id) || (r.taskId && activeTaskIds.has(r.taskId))) {
          return false
        }
        const isDcCompleted =
          r.dcStatus === 'completed' || r.dcStatus === 'done' || r.dcStatus === 'succeeded'
        const isDcCanceled = r.dcStatus === 'canceled' || r.dcStatus === 'cancelled'
        if (!isDcCompleted && !isDcCanceled) {
          return false
        }
        if (
          !isDcCanceled &&
          r.terminationReason &&
          (r.terminationReason === 'failed' ||
            r.terminationReason === 'failure' ||
            r.terminationReason === 'error' ||
            r.terminationReason === 'abandoned' ||
            r.terminationReason === 'stopped' ||
            r.terminationReason === 'operator_close' ||
            r.terminationReason === 'interrupted' ||
            r.terminationReason === 'timeout' ||
            r.terminationReason === 'crash' ||
            r.terminationReason === 'killed')
        ) {
          return false
        }
        if (
          r.taskStatus &&
          r.taskStatus !== 'completed' &&
          r.taskStatus !== 'done' &&
          r.taskStatus !== 'succeeded' &&
          r.taskStatus !== 'canceled' &&
          r.taskStatus !== 'cancelled'
        ) {
          return false
        }
        return true
      })

      if (candidateRows.length === 0) {
        return []
      }

      const sessionIdsToInspect = new Set<string>()
      for (const r of candidateRows) {
        const coord = r.creatorSessionId ?? r.runCoordinatorSessionId
        if (coord) sessionIdsToInspect.add(coord)
        if (r.assigneeSessionId) sessionIdsToInspect.add(r.assigneeSessionId)
      }

      const sessionInfoById = new Map<
        string,
        { workspaceId: string | null; conversationName: string | null; provider: string | null }
      >()
      if (sessionIdsToInspect.size > 0 && (await fileStatOrNull(sessDbPath))) {
        withReadOnlySqlite(sessDbPath, (db) => {
          const cols = getTableColumns(db, 'agent_session_records')
          if (!cols.has('session_id') || !cols.has('record_json')) return
          const stmt = db.prepare(
            'SELECT record_json FROM agent_session_records WHERE session_id = ? OR session_id = ? LIMIT 1'
          )
          for (const sid of sessionIdsToInspect) {
            const row = stmt.get(sid, `orca_session_id:${sid}`) as Record<string, unknown> | undefined
            if (!row || typeof row.record_json !== 'string') continue
            try {
              const parsed = JSON.parse(row.record_json) as Record<string, unknown>
              const loc =
                parsed.location && typeof parsed.location === 'object'
                  ? (parsed.location as Record<string, unknown>)
                  : null
              sessionInfoById.set(sid, {
                workspaceId:
                  typeof loc?.workspaceId === 'string' && loc.workspaceId.trim()
                    ? loc.workspaceId.trim()
                    : null,
                conversationName:
                  typeof parsed.conversationName === 'string' && parsed.conversationName.trim()
                    ? parsed.conversationName.trim()
                    : null,
                provider:
                  typeof parsed.provider === 'string' && parsed.provider.trim()
                    ? parsed.provider.trim()
                    : null
              })
            } catch {
              // ignore malformed record_json
            }
          }
        })
      }

      const coordTriggerKindById = new Map<string, 'owner' | 'automation' | 'system'>()
      const wtrWorktreeByDispatchId = new Map<string, string>()
      withReadOnlySqlite(orchDbPath, (db) => {
        if (sessionIdsToInspect.size > 0) {
          const actsCols = getTableColumns(db, 'bot_conversation_acts_for')
          if (actsCols.has('session_id')) {
            const autoSel = actsCols.has('automation_id') ? ', automation_id' : ', NULL AS automation_id'
            const trigSel = actsCols.has('triggered_by') ? ', triggered_by' : ', NULL AS triggered_by'
            const actsSel = actsCols.has('acts_for') ? ', acts_for' : ', NULL AS acts_for'
            const stmt = db.prepare(
              `SELECT session_id${autoSel}${trigSel}${actsSel} FROM bot_conversation_acts_for WHERE session_id = ? OR session_id = ? LIMIT 1`
            )
            for (const sid of sessionIdsToInspect) {
              const row = stmt.get(sid, `orca_session_id:${sid}`) as Record<string, unknown> | undefined
              if (!row) continue
              const autoId =
                typeof row.automation_id === 'string' ? row.automation_id.trim() : ''
              if (autoId) {
                coordTriggerKindById.set(sid, 'automation')
                continue
              }
              const classified =
                classifyAuthoritativeTriggerToken(row.triggered_by) ??
                classifyAuthoritativeTriggerToken(row.acts_for)
              if (classified) {
                coordTriggerKindById.set(sid, classified)
              }
            }
          }
        }
        const wtrCols = getTableColumns(db, 'worker_terminal_resources')
        if (
          wtrCols.has('worktree_id') &&
          (wtrCols.has('owner_dispatch_id') || wtrCols.has('origin_dispatch_id'))
        ) {
          const ownerExpr = wtrCols.has('owner_dispatch_id') ? 'owner_dispatch_id' : 'NULL'
          const originExpr = wtrCols.has('origin_dispatch_id') ? 'origin_dispatch_id' : 'NULL'
          const wtrRows = db
            .prepare(
              `SELECT worktree_id, ${ownerExpr} AS owner_id, ${originExpr} AS origin_id FROM worker_terminal_resources WHERE worktree_id IS NOT NULL AND worktree_id != '' ORDER BY rowid DESC LIMIT 300`
            )
            .all() as Array<Record<string, unknown>>
          for (const wr of wtrRows) {
            const wt = typeof wr.worktree_id === 'string' ? wr.worktree_id.trim() : ''
            if (!wt) continue
            const ow = cleanDispatchId(wr.owner_id as string | undefined)
            const og = cleanDispatchId(wr.origin_id as string | undefined)
            if (ow && !wtrWorktreeByDispatchId.has(ow)) wtrWorktreeByDispatchId.set(ow, wt)
            if (og && !wtrWorktreeByDispatchId.has(og)) wtrWorktreeByDispatchId.set(og, wt)
          }
        }
      })

      return candidateRows.map((r): RawCompletedDispatchRecord => {
        const coordSid = r.creatorSessionId ?? r.runCoordinatorSessionId ?? null
        const coordTriggerKind = coordSid ? coordTriggerKindById.get(coordSid) ?? null : null
        const coordInfo = coordSid ? sessionInfoById.get(coordSid) ?? null : null
        const assigneeInfo = r.assigneeSessionId
          ? sessionInfoById.get(r.assigneeSessionId) ?? null
          : null
        const matchedBot =
          (coordSid ? wtBotBySessionId.get(coordSid) : undefined) ??
          (coordInfo?.workspaceId ? wtBotByWorkspaceId.get(coordInfo.workspaceId) : undefined) ??
          (coordSid && botByKnownChatId.has(coordSid)
            ? botsById.get(botByKnownChatId.get(coordSid)!)
            : undefined) ??
          null
        const isCanceled =
          r.taskStatus === 'canceled' ||
          r.taskStatus === 'cancelled' ||
          r.dcStatus === 'canceled' ||
          r.dcStatus === 'cancelled'
        const normalizedRef = normalizeDispatchRef(r.id) ?? r.id
        return {
          dispatchId: normalizedRef,
          taskId: r.taskId,
          runId: r.runId,
          status: isCanceled ? 'canceled' : 'done',
          taskTitle: r.taskTitle ?? r.displayName ?? r.runObjective ?? null,
          summary: r.displayName ?? r.taskTitle ?? r.runObjective ?? null,
          resultMarkdown: r.taskResult,
          botId: matchedBot?.id ?? null,
          botName: matchedBot?.name ?? null,
          coordinatorChatId: coordSid,
          coordinatorTitle: coordInfo?.conversationName ?? null,
          assigneeSessionId: r.assigneeSessionId,
          agentName: assigneeInfo?.provider ?? 'worker',
          worktreeId: assigneeInfo?.workspaceId ?? wtrWorktreeByDispatchId.get(r.id) ?? null,
          dispatchedAt: r.dispatchedAtMs ?? r.completedAtMs!,
          completedAt: r.completedAtMs!,
          followUpOfDispatchId: r.followUpOfId,
          ...(coordTriggerKind ? { triggerKind: coordTriggerKind } : {})
        }
      })
    },

    async resolveLaunchContext(target: TokenPipelineTarget): Promise<{
      worktreeSelector: string | null
      primaryProvider: string | null
    }> {
      const { candidates, worktreeSelectors } = await resolveSessionsForTarget(target)
      const metas = await readSessionRecordMetas(candidates.map((c) => c.sessionId))

      let primaryProvider: string | null = null
      for (let i = candidates.length - 1; i >= 0; i--) {
        const m = metas.get(candidates[i].sessionId)
        if (m && m.provider && m.provider !== 'unknown') {
          primaryProvider = m.provider
          break
        }
      }

      // Check candidate local paths from session metas first, then worktreeSelectors.
      // Always prefer stable `path:<dir>` selector once verified as an existing directory on disk.
      for (let i = candidates.length - 1; i >= 0; i--) {
        const m = metas.get(candidates[i].sessionId)
        if (m?.localWorkspacePath) {
          try {
            const st = await fs.stat(m.localWorkspacePath)
            if (st.isDirectory()) {
              return {
                worktreeSelector: `path:${m.localWorkspacePath}`,
                primaryProvider
              }
            }
          } catch {
            // cleaned up workspace; ignore and fall through
          }
        }
      }

      for (const sel of worktreeSelectors) {
        const pathCandidate = extractDirFromWorkspaceSelector(sel)
        if (pathCandidate) {
          try {
            const st = await fs.stat(pathCandidate)
            if (st.isDirectory()) {
              return { worktreeSelector: `path:${pathCandidate}`, primaryProvider }
            }
          } catch {
            // cleaned up
          }
        }
      }

      return { worktreeSelector: null, primaryProvider }
    },

    async collectPipelineBadges(
      targets: readonly TokenPipelineTarget[],
      persistedCache: Record<string, TokenSummaryCacheEntry>,
      signal?: AbortSignal
    ): Promise<{
      badgesByPipelineKey: Map<string, PipelineTokenBadgeSummary>
      nextPersistedCache: Record<string, TokenSummaryCacheEntry>
      cacheChanged: boolean
    }> {
      const startTime = now()
      const badgesByPipelineKey = new Map<string, PipelineTokenBadgeSummary>()
      const nextPersistedCache: Record<string, TokenSummaryCacheEntry> = { ...persistedCache }
      let cacheChanged = false

      const claimCtx = buildSharedPrimaryClaimContext(targets)

      for (const target of targets) {
        if (signal?.aborted || now() - startTime > softBudgetMs) {
          break
        }
        try {
          const { candidates, reusedMeta } = await resolveSessionsForTarget(target, claimCtx)
          if (candidates.length === 0) {
            badgesByPipelineKey.set(
              target.pipelineKey,
              aggregateBadgeFromSummaries(target.pipelineKey, [], reusedMeta)
            )
            continue
          }
          const metas = await readSessionRecordMetas(candidates.map((c) => c.sessionId))
          const summaryItems: SessionSummaryWithNode[] = []

          for (const candidate of candidates) {
            if (signal?.aborted || now() - startTime > softBudgetMs) {
              break
            }
            const meta = metas.get(candidate.sessionId) ?? null
            const { evaluation, cacheUpdatedEntry } = await evaluateSession(
              candidate,
              meta,
              nextPersistedCache,
              {
                allowCache: true,
                includeSteps: false,
                isPipelineCompleted: target.isCompleted
              }
            )
            summaryItems.push({
              summary: evaluation.summary,
              nodeLabel: candidate.nodeLabel,
              affiliation: candidate.affiliation
            })
            if (cacheUpdatedEntry) {
              const prev = nextPersistedCache[cacheUpdatedEntry.cacheKey]
              if (
                !prev ||
                prev.fingerprint !== cacheUpdatedEntry.fingerprint ||
                prev.llmCalls !== cacheUpdatedEntry.llmCalls
              ) {
                cacheChanged = true
              }
              nextPersistedCache[cacheUpdatedEntry.cacheKey] = cacheUpdatedEntry
            }
          }

          if (summaryItems.length > 0) {
            badgesByPipelineKey.set(
              target.pipelineKey,
              aggregateBadgeFromSummaries(target.pipelineKey, summaryItems, reusedMeta)
            )
          }
        } catch {
          // Graceful non-blocking degradation per pipeline
        }
      }

      const capped = capTokenCache(nextPersistedCache)
      if (Object.keys(capped).length !== Object.keys(nextPersistedCache).length) {
        cacheChanged = true
      }

      return {
        badgesByPipelineKey,
        nextPersistedCache: capped,
        cacheChanged
      }
    },

    async diagnosePipeline(
      target: TokenPipelineTarget,
      peerTargets?: readonly TokenPipelineTarget[]
    ): Promise<PipelineTokenDiagnosisDetail> {
      const claimCtx = buildSharedPrimaryClaimContext(
        peerTargets && peerTargets.length > 0 ? peerTargets : [target]
      )
      const { candidates, reusedMeta } = await resolveSessionsForTarget(target, claimCtx)
      const metas = await readSessionRecordMetas(candidates.map((c) => c.sessionId))
      const evaluations: SessionEvaluation[] = []

      for (const candidate of candidates) {
        const meta = metas.get(candidate.sessionId) ?? null
        const { evaluation } = await evaluateSession(candidate, meta, {}, {
          allowCache: false,
          includeSteps: true,
          isPipelineCompleted: target.isCompleted
        })
        evaluations.push(evaluation)
      }

      const badge = aggregateBadgeFromSummaries(
        target.pipelineKey,
        evaluations.map((e) => ({
          summary: e.summary,
          nodeLabel: e.candidate.nodeLabel,
          affiliation: e.candidate.affiliation
        })),
        reusedMeta
      )

      const sourcesSet = new Set<string>()
      const degradedNodesSet = new Set<string>()
      const callsByNode = new Map<string, { llmCalls: number; peakSessionCalls: number }>()
      const over200kByNode = new Map<
        string,
        { over200kCalls: number; peakContextTokens: number; isEstimated: boolean }
      >()
      const cacheBreakpoints: TokenCacheBreakpoint[] = []
      type NodeModelAccum = {
        nodeLabel: string
        provider: string
        model: string
        tier: ModelTier
        llmCalls: number
        totalInputTokens: number
        totalOutputTokens: number
        cacheReadSum: number
        hasExactBill: boolean
        thinkingSum: number
        hasNullThinking: boolean
        quality: TokenBillQuality
        sourceHint: string | null
        botKey: string
        botDisplayName: string
        nodeIds: Set<string>
        rounds: Set<number>
      }
      const nodeModelsMap = new Map<string, NodeModelAccum>()

      type BotModelAccum = {
        model: string
        provider: string
        tier: ModelTier
        scopeLabels: Set<string>
        llmCalls: number
        totalInputTokens: number
        totalOutputTokens: number
        cacheReadSum: number
        hasExactBill: boolean
        thinkingSum: number
        hasNullThinking: boolean
        quality: TokenBillQuality
      }
      type BotSummaryAccum = {
        botKey: string
        botId: string | null
        displayName: string
        firstHopOrder: number
        rounds: Set<number>
        nodeIds: Set<string>
        llmCalls: number
        totalInputTokens: number
        totalOutputTokens: number
        cacheReadSum: number
        hasExactBill: boolean
        quality: TokenBillQuality
        modelsMap: Map<string, BotModelAccum>
      }
      const botSummariesMap = new Map<string, BotSummaryAccum>()
      const distinctBotIdsByName = new Map<string, Set<string>>()
      for (const ev of evaluations) {
        if (ev.summary.quality === 'unavailable' || ev.summary.llmCalls <= 0) {
          continue
        }
        const aff = ev.candidate.affiliation
        const baseName =
          (
            aff?.botDisplayName ||
            ev.candidate.nodeLabel.split('/')[0] ||
            ev.candidate.nodeLabel
          ).trim() || 'Unknown'
        const cleanBotId =
          typeof aff?.botId === 'string' && aff.botId.trim() ? aff.botId.trim() : null
        if (cleanBotId) {
          let idSet = distinctBotIdsByName.get(baseName)
          if (!idSet) {
            idSet = new Set<string>()
            distinctBotIdsByName.set(baseName, idSet)
          }
          idSet.add(cleanBotId)
        }
      }
      const validEvaluations: SessionEvaluation[] = []
      let cacheHitCount = 0

      for (const ev of evaluations) {
        if (ev.summary.quality === 'estimated' || ev.summary.quality === 'unavailable') {
          degradedNodesSet.add(
            `${ev.candidate.nodeLabel}: ${ev.summary.sourceHint ?? '暂无可用账单'}`
          )
        }
        if (ev.summary.quality === 'unavailable' || ev.summary.llmCalls <= 0) {
          continue
        }

        validEvaluations.push(ev)
        sourcesSet.add(ev.providerLabel)

        if (ev.summary.billFilePath) {
          const hit = activeMemoryCache.get(ev.summary.cacheKey)
          if (hit && hit.fingerprint === ev.summary.fingerprint) {
            cacheHitCount++
          }
        }
        const existingCalls = callsByNode.get(ev.candidate.nodeLabel)
        if (!existingCalls) {
          callsByNode.set(ev.candidate.nodeLabel, {
            llmCalls: ev.summary.llmCalls,
            peakSessionCalls: ev.summary.llmCalls
          })
        } else {
          existingCalls.llmCalls += ev.summary.llmCalls
          if (ev.summary.llmCalls > existingCalls.peakSessionCalls) {
            existingCalls.peakSessionCalls = ev.summary.llmCalls
          }
        }
        const existingOver = over200kByNode.get(ev.candidate.nodeLabel)
        if (!existingOver) {
          over200kByNode.set(ev.candidate.nodeLabel, {
            over200kCalls: ev.summary.over200kCalls,
            peakContextTokens: ev.summary.peakContextTokens,
            isEstimated: ev.summary.quality === 'estimated'
          })
        } else {
          existingOver.over200kCalls += ev.summary.over200kCalls
          if (ev.summary.peakContextTokens > existingOver.peakContextTokens) {
            existingOver.peakContextTokens = ev.summary.peakContextTokens
          }
          if (ev.summary.quality === 'estimated') {
            existingOver.isEstimated = true
          }
        }
        cacheBreakpoints.push(
          ...computeSessionCacheBreakpoints(ev.steps, ev.candidate.nodeLabel)
        )

        const aff = ev.candidate.affiliation
        const allAffs =
          ev.candidate.allAffiliations && ev.candidate.allAffiliations.length > 0
            ? ev.candidate.allAffiliations
            : aff
              ? [aff]
              : []
        const baseBotName = (
          aff?.botDisplayName ||
          ev.candidate.nodeLabel.split('/')[0] ||
          ev.candidate.nodeLabel
        ).trim() || 'Unknown'
        const rawBotId =
          typeof aff?.botId === 'string' && aff.botId.trim() ? aff.botId.trim() : null
        const knownBotIdsForName = distinctBotIdsByName.get(baseBotName)
        const botId =
          rawBotId ??
          (knownBotIdsForName && knownBotIdsForName.size === 1
            ? Array.from(knownBotIdsForName)[0]
            : null)
        const botKey = botId ? `bot:${botId}` : `name:${baseBotName}`
        const roundNum = aff?.round ?? 1
        const hopOrder = aff?.hopOrder ?? 9999
        const allRounds = allAffs.length > 0 ? allAffs.map((a) => a.round || 1) : [roundNum]
        const allNodeIds = allAffs.map((a) => a.nodeId).filter((id): id is string => Boolean(id))
        const allScopeHints = allAffs
          .map((a) => a.scopeHint)
          .filter((sh): sh is string => Boolean(sh))

        const modelGroupKey = `${ev.candidate.nodeLabel}\0${ev.summary.provider}\0${ev.summary.model}`
        const existingModel = nodeModelsMap.get(modelGroupKey)
        if (!existingModel) {
          const nodeIds = new Set<string>(allNodeIds)
          const rounds = new Set<number>(allRounds)
          nodeModelsMap.set(modelGroupKey, {
            nodeLabel: ev.candidate.nodeLabel,
            provider: ev.summary.provider,
            model: ev.summary.model,
            tier: ev.summary.tier,
            llmCalls: ev.summary.llmCalls,
            totalInputTokens: ev.summary.totalInputTokens,
            totalOutputTokens: ev.summary.totalOutputTokens,
            cacheReadSum: ev.summary.totalCacheReadTokens,
            hasExactBill: ev.summary.quality === 'exact',
            thinkingSum: ev.summary.thinkingTokens ?? 0,
            hasNullThinking:
              ev.summary.thinkingTokens === null || ev.summary.quality === 'estimated',
            quality: ev.summary.quality,
            sourceHint: ev.summary.sourceHint,
            botKey,
            botDisplayName: baseBotName,
            nodeIds,
            rounds
          })
        } else {
          if (MODEL_TIER_RANK[ev.summary.tier] > MODEL_TIER_RANK[existingModel.tier]) {
            existingModel.tier = ev.summary.tier
          }
          existingModel.llmCalls += ev.summary.llmCalls
          existingModel.totalInputTokens += ev.summary.totalInputTokens
          existingModel.totalOutputTokens += ev.summary.totalOutputTokens
          existingModel.cacheReadSum += ev.summary.totalCacheReadTokens
          if (ev.summary.quality === 'exact') {
            existingModel.hasExactBill = true
          }
          if (ev.summary.thinkingTokens === null || ev.summary.quality === 'estimated') {
            existingModel.hasNullThinking = true
          } else {
            existingModel.thinkingSum += ev.summary.thinkingTokens
          }
          if (ev.summary.quality === 'estimated') {
            existingModel.quality = 'estimated'
          }
          if (!existingModel.sourceHint && ev.summary.sourceHint) {
            existingModel.sourceHint = ev.summary.sourceHint
          }
          for (const nid of allNodeIds) {
            existingModel.nodeIds.add(nid)
          }
          for (const r of allRounds) {
            existingModel.rounds.add(r)
          }
        }

        let botAccum = botSummariesMap.get(botKey)
        if (!botAccum) {
          botAccum = {
            botKey,
            botId,
            displayName: baseBotName,
            firstHopOrder: hopOrder,
            rounds: new Set<number>(allRounds),
            nodeIds: new Set<string>(allNodeIds),
            llmCalls: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            cacheReadSum: 0,
            hasExactBill: false,
            quality: 'exact',
            modelsMap: new Map<string, BotModelAccum>()
          }
          botSummariesMap.set(botKey, botAccum)
        } else {
          if (!botAccum.botId && botId) {
            botAccum.botId = botId
            botAccum.botKey = `bot:${botId}`
          }
          if (hopOrder < botAccum.firstHopOrder) {
            botAccum.firstHopOrder = hopOrder
          }
          for (const r of allRounds) {
            botAccum.rounds.add(r)
          }
          for (const nid of allNodeIds) {
            botAccum.nodeIds.add(nid)
          }
        }
        botAccum.llmCalls += ev.summary.llmCalls
        botAccum.totalInputTokens += ev.summary.totalInputTokens
        botAccum.totalOutputTokens += ev.summary.totalOutputTokens
        botAccum.cacheReadSum += ev.summary.totalCacheReadTokens
        if (ev.summary.quality === 'exact') {
          botAccum.hasExactBill = true
        }
        if (ev.summary.quality === 'estimated') {
          botAccum.quality = 'estimated'
        }

        const botModelKey = `${ev.summary.provider}\0${ev.summary.model}`
        const existingBotModel = botAccum.modelsMap.get(botModelKey)
        if (!existingBotModel) {
          const scopeLabels = new Set<string>(allScopeHints)
          botAccum.modelsMap.set(botModelKey, {
            model: ev.summary.model,
            provider: ev.summary.provider,
            tier: ev.summary.tier,
            scopeLabels,
            llmCalls: ev.summary.llmCalls,
            totalInputTokens: ev.summary.totalInputTokens,
            totalOutputTokens: ev.summary.totalOutputTokens,
            cacheReadSum: ev.summary.totalCacheReadTokens,
            hasExactBill: ev.summary.quality === 'exact',
            thinkingSum: ev.summary.thinkingTokens ?? 0,
            hasNullThinking:
              ev.summary.thinkingTokens === null || ev.summary.quality === 'estimated',
            quality: ev.summary.quality
          })
        } else {
          if (MODEL_TIER_RANK[ev.summary.tier] > MODEL_TIER_RANK[existingBotModel.tier]) {
            existingBotModel.tier = ev.summary.tier
          }
          for (const sh of allScopeHints) {
            existingBotModel.scopeLabels.add(sh)
          }
          existingBotModel.llmCalls += ev.summary.llmCalls
          existingBotModel.totalInputTokens += ev.summary.totalInputTokens
          existingBotModel.totalOutputTokens += ev.summary.totalOutputTokens
          existingBotModel.cacheReadSum += ev.summary.totalCacheReadTokens
          if (ev.summary.quality === 'exact') {
            existingBotModel.hasExactBill = true
          }
          if (ev.summary.thinkingTokens === null || ev.summary.quality === 'estimated') {
            existingBotModel.hasNullThinking = true
          } else {
            existingBotModel.thinkingSum += ev.summary.thinkingTokens
          }
          if (ev.summary.quality === 'estimated') {
            existingBotModel.quality = 'estimated'
          }
        }
      }

      const nodeModels: TokenNodeModelSummary[] = Array.from(nodeModelsMap.values()).map((acc) => {
        const thinkingTokens = acc.hasNullThinking ? null : acc.thinkingSum
        const thinkingRatioPct =
          thinkingTokens !== null && acc.totalOutputTokens > 0
            ? Math.round((thinkingTokens / acc.totalOutputTokens) * 100)
            : null
        const cacheReadTokens =
          !acc.hasExactBill && acc.quality === 'estimated' && acc.cacheReadSum === 0
            ? null
            : acc.cacheReadSum
        return {
          nodeLabel: acc.nodeLabel,
          provider: acc.provider,
          model: acc.model,
          tier: acc.tier,
          llmCalls: acc.llmCalls,
          totalInputTokens: acc.totalInputTokens,
          totalOutputTokens: acc.totalOutputTokens,
          cacheReadTokens,
          cacheHitRate: computeCacheHitPct(cacheReadTokens, acc.totalInputTokens),
          totalTokens: acc.totalInputTokens + acc.totalOutputTokens,
          thinkingTokens,
          thinkingRatioPct,
          quality: acc.quality,
          sourceHint: acc.sourceHint,
          tierHint: computeTierHint(
            acc.tier,
            acc.llmCalls,
            acc.totalOutputTokens,
            thinkingRatioPct
          ),
          botKey: acc.botKey,
          botDisplayName: acc.botDisplayName,
          nodeIds: Array.from(acc.nodeIds),
          rounds: Array.from(acc.rounds).sort((a, b) => a - b)
        }
      })

      const botSummaries: TokenBotSummary[] = Array.from(botSummariesMap.values())
        .sort(
          (a, b) =>
            a.firstHopOrder - b.firstHopOrder || a.displayName.localeCompare(b.displayName)
        )
        .map((botAcc) => {
          const cacheReadTokens =
            !botAcc.hasExactBill && botAcc.quality === 'estimated' && botAcc.cacheReadSum === 0
              ? null
              : botAcc.cacheReadSum
          const models: TokenBotModelBreakdown[] = Array.from(botAcc.modelsMap.values())
            .map((mAcc) => {
              const thinkingTokens = mAcc.hasNullThinking ? null : mAcc.thinkingSum
              const thinkingRatioPct =
                thinkingTokens !== null && mAcc.totalOutputTokens > 0
                  ? Math.round((thinkingTokens / mAcc.totalOutputTokens) * 100)
                  : null
              const mCacheRead =
                !mAcc.hasExactBill && mAcc.quality === 'estimated' && mAcc.cacheReadSum === 0
                  ? null
                  : mAcc.cacheReadSum
              return {
                model: mAcc.model,
                provider: mAcc.provider,
                tier: mAcc.tier,
                scopeLabels: Array.from(mAcc.scopeLabels),
                llmCalls: mAcc.llmCalls,
                totalInputTokens: mAcc.totalInputTokens,
                totalOutputTokens: mAcc.totalOutputTokens,
                cacheReadTokens: mCacheRead,
                cacheHitRate: computeCacheHitPct(mCacheRead, mAcc.totalInputTokens),
                totalTokens: mAcc.totalInputTokens + mAcc.totalOutputTokens,
                thinkingTokens,
                thinkingRatioPct,
                quality: mAcc.quality
              }
            })
            .sort(
              (a, b) =>
                b.totalTokens - a.totalTokens ||
                b.llmCalls - a.llmCalls ||
                a.model.localeCompare(b.model)
            )
          return {
            botKey: botAcc.botKey,
            botId: botAcc.botId,
            displayName: botAcc.displayName,
            rounds: Array.from(botAcc.rounds).sort((a, b) => a - b),
            nodeIds: Array.from(botAcc.nodeIds),
            llmCalls: botAcc.llmCalls,
            totalInputTokens: botAcc.totalInputTokens,
            totalOutputTokens: botAcc.totalOutputTokens,
            cacheReadTokens,
            cacheHitRate: computeCacheHitPct(cacheReadTokens, botAcc.totalInputTokens),
            totalTokens: botAcc.totalInputTokens + botAcc.totalOutputTokens,
            quality: botAcc.quality,
            models
          }
        })

      const degradedNodes = Array.from(degradedNodesSet)
      const spikes = await queryJournalToolCallSpikes(validEvaluations)
      const nodeCallsBreakdown = Array.from(callsByNode.entries())
        .map(([nodeLabel, acc]) => {
          const callEval = evaluateNodeCallSeverity(nodeLabel, acc.peakSessionCalls)
          return {
            nodeLabel,
            llmCalls: acc.llmCalls,
            peakSessionCalls: acc.peakSessionCalls,
            baselineLimit: callEval.healthyMax,
            isExperiential: callEval.isExperiential,
            tone: callEval.tone
          }
        })
        .sort(
          (a, b) =>
            b.llmCalls - a.llmCalls ||
            b.peakSessionCalls - a.peakSessionCalls ||
            a.nodeLabel.localeCompare(b.nodeLabel)
        )
      const nodeOver200kBreakdown: TokenNodeOver200kSummary[] = Array.from(
        over200kByNode.entries()
      )
        .map(([nodeLabel, acc]) => ({
          nodeLabel,
          over200kCalls: acc.over200kCalls,
          peakContextTokens: acc.peakContextTokens,
          isOver200k:
            acc.over200kCalls > 0 || acc.peakContextTokens > OVER_200K_THRESHOLD,
          isEstimated: acc.isEstimated
        }))
        .sort(
          (a, b) =>
            Number(b.isOver200k) - Number(a.isOver200k) ||
            b.over200kCalls - a.over200kCalls ||
            b.peakContextTokens - a.peakContextTokens ||
            a.nodeLabel.localeCompare(b.nodeLabel)
        )

      const detailWithoutPrompt = {
        pipelineKey: target.pipelineKey,
        taskKey: target.taskKey,
        title: target.title,
        badge,
        sources: Array.from(sourcesSet),
        cacheHitCount,
        totalSessionsCount: evaluations.length,
        degradedNodes,
        nodeOver200kBreakdown,
        nodeCallsBreakdown,
        cacheBreakpoints,
        spikes,
        nodeModels,
        botSummaries,
        relayNodeSummaries: badge.nodeSummaries ?? []
      }

      return {
        ...detailWithoutPrompt,
        diagnosticRules: deriveDiagnosticGuardrailRules(detailWithoutPrompt),
        optimizationPrompt: buildOptimizationPrompt(detailWithoutPrompt)
      }
    }
  }
}

function formatProviderDisplayName(provider: string, quality: TokenBillQuality): string {
  const base =
    provider === 'antigravity'
      ? 'Antigravity'
      : provider === 'claude'
        ? 'Claude Code'
        : provider === 'codex'
          ? 'Codex'
          : provider === 'unknown'
            ? 'Unknown'
            : provider
  return quality === 'estimated' ? `${base} (≈估算降级)` : base
}

export function buildOptimizationPrompt(
  detail: Omit<PipelineTokenDiagnosisDetail, 'optimizationPrompt'>
): string {
  const b = detail.badge
  const prefix = b.isEstimated ? '≈ ' : ''
  const tierLabel = (tier: ModelTier): string =>
    tier === 'heavy'
      ? '重型'
      : tier === 'standard'
        ? '标准'
        : tier === 'light'
          ? '轻量'
          : '未知'

  const cacheRate =
    b.cacheHitRate !== null &&
    b.cacheHitRate !== undefined &&
    typeof b.cacheHitRate === 'number' &&
    Number.isFinite(b.cacheHitRate)
      ? b.cacheHitRate
      : null
  const overallRate =
    b.overallCacheHitRate !== null &&
    b.overallCacheHitRate !== undefined &&
    typeof b.overallCacheHitRate === 'number' &&
    Number.isFinite(b.overallCacheHitRate)
      ? b.overallCacheHitRate
      : null
  const isAllSingleColdStart =
    cacheRate === null &&
    typeof b.warmLlmCalls === 'number' &&
    b.warmLlmCalls === 0 &&
    b.llmCalls > 0 &&
    !b.isEstimated
  const ttlCount = b.ttlCacheDropCount ?? 0
  const hotCount = b.hotCacheBreakCount ?? 0

  const over200kNodeLines =
    detail.nodeOver200kBreakdown && detail.nodeOver200kBreakdown.length > 0
      ? detail.nodeOver200kBreakdown
          .map((n) => {
            const nApprox = n.isEstimated ? '≈ ' : ''
            const flag = n.isOver200k ? ' 🔴 [超限 >200k]' : ''
            return `  - ${n.nodeLabel}: ${n.over200kCalls} 次${flag} · 峰值 ${nApprox}${formatCompactTokens(n.peakContextTokens)}`
          })
          .join('\n')
      : null

  let fallbackPeakCalls = 0
  let fallbackPeakNodeName = ''
  for (const nc of detail.nodeCallsBreakdown) {
    if (
      typeof nc.peakSessionCalls === 'number' &&
      Number.isFinite(nc.peakSessionCalls) &&
      nc.peakSessionCalls > fallbackPeakCalls
    ) {
      fallbackPeakCalls = nc.peakSessionCalls
      fallbackPeakNodeName = nc.nodeLabel
    }
  }
  const peakCalls =
    typeof b.peakNodeCalls === 'number' && Number.isFinite(b.peakNodeCalls)
      ? b.peakNodeCalls
      : fallbackPeakCalls
  const peakNodeName =
    b.peakNodeLabel ||
    fallbackPeakNodeName ||
    detail.nodeCallsBreakdown[0]?.nodeLabel ||
    '暂无活跃节点'
  const callsNodeLines =
    detail.nodeCallsBreakdown.length > 0
      ? detail.nodeCallsBreakdown
          .map((nc) => {
            const hasExplicitPeak =
              typeof nc.peakSessionCalls === 'number' && Number.isFinite(nc.peakSessionCalls)
            const ev = hasExplicitPeak
              ? evaluateNodeCallSeverity(nc.nodeLabel, nc.peakSessionCalls!)
              : null
            const nodeTone = nc.tone ?? ev?.tone ?? 'healthy'
            const limit =
              typeof nc.baselineLimit === 'number' && Number.isFinite(nc.baselineLimit)
                ? nc.baselineLimit
                : isExperientialNodeLabel(nc.nodeLabel)
                  ? EXPERIENTIAL_NODE_CALLS_HEALTHY_MAX
                  : REGULAR_NODE_CALLS_HEALTHY_MAX
            const flag =
              nodeTone === 'danger'
                ? ' 🔴 [单会话超限告警]'
                : nodeTone === 'warning'
                  ? ' 🟠 [单会话超基线关注]'
                  : ''
            if (hasExplicitPeak && nc.llmCalls > nc.peakSessionCalls!) {
              return `  - ${nc.nodeLabel}: 共 ${nc.llmCalls} 次（单会话峰值 ${nc.peakSessionCalls} 次，基线 <=${limit}${flag}）`
            }
            return `  - ${nc.nodeLabel}: ${nc.llmCalls} 次（基线 <=${limit}${flag}）`
          })
          .join('\n')
      : null

  const cachePromptLine = isAllSingleColdStart
    ? `3. Prompt Cache 命中率（热轮次主口径）: 首轮冷启动（无热轮次）（含首呼全量命中率: ${overallRate !== null ? `${overallRate}%` : '0%'} | 断层二分类: TTL 自然过期 ${ttlCount} 次 · 热执行前缀击穿 ${hotCount} 次）`
    : cacheRate !== null
      ? `3. Prompt Cache 命中率（热轮次主口径）: ${prefix}${cacheRate}%（含首呼全量命中率: ${overallRate !== null ? `${prefix}${overallRate}%` : 'N/A'} | 热轮次理想阈值: >70% | 断层二分类: TTL 自然过期 ${ttlCount} 次 · 热执行前缀击穿 ${hotCount} 次）`
      : `3. Prompt Cache 命中率: N/A（估算账单或无调用暂无缓存命中数据 | 断层二分类: TTL 自然过期 ${ttlCount} 次 · 热执行前缀击穿 ${hotCount} 次）`

  const bpLines =
    detail.cacheBreakpoints.length > 0
      ? detail.cacheBreakpoints
          .slice(0, 5)
          .map(
            (bp) =>
              `  - ${bp.nodeLabel} (${bp.stepLabel}): 命中率 ${bp.prevHitRatePct}% -> ${bp.currHitRatePct}%, +${formatCompactTokens(bp.coldInputTokens)} 冷输入（${bp.reason}）`
          )
          .join('\n')
      : isAllSingleColdStart
        ? '  - 各节点均仅 1 次冷启动调用，无热轮次缓存复用与断层'
        : cacheRate === null
          ? '  - 单轮调用或估算账单暂无缓存命中数据（N/A）'
          : cacheRate < 70
            ? '  - 热轮次整体缓存命中率偏低，未定位到单步骤降断层'
            : '  - 无显著缓存断层'

  const spikeLines =
    detail.spikes.length > 0
      ? detail.spikes
          .map(
            (s) =>
              `  - ${s.nodeLabel} 调用 [${s.toolName}]: 单步激增 +${formatCompactTokens(s.deltaTokens)} | 入参摘要: ${s.argsSummary}`
          )
          .join('\n')
      : b.spikeCount > 0
        ? '  - 检测到上下文跃升，未定位到大体积工具调用记录'
        : '  - 无 >=10k 单步上下文突刺'

  const modelLines =
    detail.nodeModels.length > 0
      ? detail.nodeModels
          .map(
            (m) =>
              `  - ${m.nodeLabel}: ${m.model} [${tierLabel(m.tier)}] | 输入 ${formatCompactTokens(m.totalInputTokens)} · 输出 ${formatCompactTokens(m.totalOutputTokens)} (Thinking ${m.thinkingRatioPct !== null ? `${m.thinkingRatioPct}%` : 'N/A'})`
          )
          .join('\n')
      : '  - 暂无节点模型明细'

  const idLabel = detail.taskKey ? `${detail.taskKey} (${detail.title})` : detail.title
  const chainGrandTotal = (b.totalInputTokens ?? 0) + (b.totalOutputTokens ?? 0)
  const chainCacheReadSegment =
    typeof b.totalCacheReadTokens === 'number'
      ? ` | 缓存命中: ${prefix}${formatCompactTokens(b.totalCacheReadTokens)} tokens`
      : ''
  const lines = [
    '# 任务链 Token 健康度冷启动复盘与工作流优化请求',
    `- 任务标识: ${idLabel}`,
    `- 数据源覆盖: ${detail.sources.length > 0 ? detail.sources.join(' / ') : '暂无'}（已按 session_id 去重 + Home Chat 时间窗切片）`,
    `- 整链总计: ${prefix}${formatCompactTokens(chainGrandTotal)} tokens | 总输入: ${prefix}${formatCompactTokens(b.totalInputTokens)} tokens${chainCacheReadSegment} | 总输出: ${prefix}${formatCompactTokens(b.totalOutputTokens)} tokens`,
    '',
    '## 5 项核心诊断指标实测 vs 健康基线',
    `1. >200k 调用次数: ${b.over200kCalls} 次 · 峰值 ${prefix}${formatCompactTokens(b.peakContextTokens)}（理想阈值: 0 次）`,
    ...(over200kNodeLines ? [over200kNodeLines] : []),
    `2. LLM 呼叫次数: ${b.llmCalls} 次（整链共 ${b.llmCalls} 次 · 单节点峰值 ${peakCalls} 次 [${peakNodeName}]；动态健康基线: 常规单节点 <=25 次 / 实测类 <=40 次，跨站拆棒重在控制单会话步数而非限制整链总步数）`,
    ...(callsNodeLines ? [callsNodeLines] : []),
    cachePromptLine,
    bpLines,
    `4. 单步上下文突刺 (>=10k): ${b.spikeCount} 处（理想阈值: 单步返回 <10k）`,
    spikeLines,
    '5. 分节点模型档位 & 输出/思考占比:',
    modelLines,
    '',
    '## 请协助输出的优化方案（不修改运行中会话，给出可审阅的变更建议）',
    '1. 针对上述 Top 突刺工具与入参，给出具体的分页/行切片/grep 替代写法，并提炼 1~2 条防复发规则写入相关 SKILL.md 或 AGENTS.md；',
    '2. 针对高呼叫节点与缓存断层，给出并行工具批处理（Batching）或拆棒/子代理上下文隔离建议；',
    '3. 评估是否存在“重型推理模型处理简单确定性搬运任务”，给出模型档位分层建议；',
    '4. 在回复末尾单独附一段可一键复制进目标仓库根级 `AGENTS.md`（`## 4. Anti-Patterns & Guardrails`，保持整文件 `<=120` 行、护栏 `<=15` 条，超限归档 `docs/harness/lessons.md`）的防复发护栏草稿（可参考下方命中基线）：',
    '```markdown',
    (() => {
      const derived = deriveDiagnosticGuardrailRules(detail)
      return derived.length > 0
        ? formatGuardrailRulesMarkdown(derived)
        : '- [健康基线] 当前执行链未检出异常归因病灶，无需新增防复发护栏。'
    })(),
    '```'
  ]

  const prompt = lines.join('\n')
  if (prompt.length <= MAX_OPTIMIZATION_PROMPT_CHARS) {
    return prompt
  }
  return `${prompt.slice(0, MAX_OPTIMIZATION_PROMPT_CHARS - 20)}\n...[内容已截断]`
}
