import {
  COMPLETED_RETENTION_MS,
  DEFAULT_NOTIFICATIONS_ENABLED,
  DEFAULT_POLL_INTERVAL_SECONDS,
  InboxRpcError,
  MAX_BRANCH_CHARS,
  MAX_CACHED_CONTEXT_CHARS,
  MAX_CACHED_PIPELINES,
  MAX_COMPLETED_PIPELINES,
  MAX_DISPLAY_NAME_CHARS,
  MAX_HANDOFF_SUMMARY_CHARS,
  MAX_NODE_MARKDOWN_CHARS,
  MAX_NOTIFIED_KEYS,
  MAX_REPLIED_SNAPSHOTS,
  MAX_WORKER_TASK_SUMMARY_CHARS,
  PENDING_ACK_TTL_MS,
  STATUS_BAR_ITEM_ID,
  VALID_POLL_INTERVALS,
  type ActivePipelineItem,
  type ActivePipelineStatus,
  type BotServerInfo,
  type CompletedPipelineItem,
  type CompletedPipelineStatus,
  type InboxExternalLink,
  type InboxExternalLinkKind,
  type InboxItem,
  type InboxOption,
  type InboxQuestion,
  type InboxSnapshot,
  type NotifiedKeysMap,
  type PipelineTriggerKind,
  type RelayNode,
  type RelayNodeItemStatus,
  type RelayNodeRoleKind,
  type RelayNodeVisualState,
  type RepliedSnapshotsMap,
  type StatusBarState,
  type SubmitReplyInput,
  type WorkerPod,
  type WorkerPodStatus,
  type WorkerWorkspaceKind
} from './protocol.ts'

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER)
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER)

function sanitizeJsonInner(value: unknown, ancestors: Set<object>): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === 'bigint') {
    return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT ? Number(value) : value.toString()
  }
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
    return null
  }
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value !== 'object') {
    return null
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    return []
  }
  if (ancestors.has(value)) {
    return Array.isArray(value) || value instanceof Set ? [] : {}
  }

  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeJsonInner(item, ancestors))
    }
    if (value instanceof Set) {
      return Array.from(value, (item) => sanitizeJsonInner(item, ancestors))
    }
    if (value instanceof Map) {
      const out: Record<string, unknown> = {}
      for (const [rawKey, rawVal] of value.entries()) {
        if (rawVal === undefined || typeof rawVal === 'function' || typeof rawVal === 'symbol') {
          continue
        }
        out[String(rawKey)] = sanitizeJsonInner(rawVal, ancestors)
      }
      return out
    }

    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>)) {
      let propVal: unknown
      try {
        propVal = (value as Record<string, unknown>)[key]
      } catch {
        continue
      }
      if (propVal === undefined || typeof propVal === 'function' || typeof propVal === 'symbol') {
        continue
      }
      out[key] = sanitizeJsonInner(propVal, ancestors)
    }
    return out
  } finally {
    ancestors.delete(value)
  }
}

/**
 * Recursively strips `undefined` / function / symbol own properties, converts non-finite numbers
 * to `null`, safely coerces `bigint` / `Date` / `Map` / `Set`, and normalizes every object prototype
 * to `Object.prototype` so responses pass Orca's `PluginPanelBridge` strict `z.json()` check over
 * `serialization: "advanced"` (V8 Structured Clone) IPC.
 */
export function sanitizeJsonValue<T>(value: T): T {
  return sanitizeJsonInner(value, new Set<object>()) as T
}

function toFiniteNumberOrNull(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw
  }
  if (typeof raw === 'bigint' && raw >= MIN_SAFE_BIGINT && raw <= MAX_SAFE_BIGINT) {
    return Number(raw)
  }
  return null
}

function normalizeRelayChainArray(rawChain: unknown): RelayNode[] | undefined {
  if (!Array.isArray(rawChain)) {
    return undefined
  }
  const out: RelayNode[] = []
  for (const node of rawChain) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) {
      continue
    }
    const rec = node as Record<string, unknown>
    if (rec.visualState === 'active') {
      out.push({ ...(rec as unknown as RelayNode), visualState: 'working' })
    } else {
      out.push(rec as unknown as RelayNode)
    }
  }
  return out
}

/**
 * Guarantees a valid, strict-JSON `InboxSnapshot` plain object regardless of cold-start state,
 * corrupted storage payloads, `BigInt`/`NaN`/`Infinity` fields, or `undefined` own properties.
 */
export function ensureSafeInboxSnapshot(
  candidate: unknown,
  fallbackSettings?: Partial<PluginSettingsValues> | null
): InboxSnapshot {
  const settings = parseSettings(
    fallbackSettings && typeof fallbackSettings === 'object'
      ? (fallbackSettings as Record<string, unknown>)
      : undefined
  )
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return {
      items: [],
      activePipelines: [],
      waitingPipelines: [],
      completedPipelines: [],
      lastSyncedAt: null,
      pollError: null,
      partialWarnings: [],
      pollIntervalSeconds: settings.pollIntervalSeconds,
      notificationsEnabled: settings.notificationsEnabled
    }
  }

  const obj = candidate as Record<string, unknown>
  const items: InboxItem[] = []
  if (Array.isArray(obj.items)) {
    for (const rawItem of obj.items) {
      if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
        continue
      }
      const itemRec = rawItem as Record<string, unknown>
      const normalizedChain = normalizeRelayChainArray(itemRec.relayChain)
      const sanitizedItem: Record<string, unknown> = {
        ...itemRec,
        number: toFiniteNumberOrNull(itemRec.number) ?? 0,
        version: toFiniteNumberOrNull(itemRec.version) ?? 1,
        askedAt: toFiniteNumberOrNull(itemRec.askedAt) ?? 0,
        updatedAt: toFiniteNumberOrNull(itemRec.updatedAt) ?? 0,
        questions: Array.isArray(itemRec.questions) ? itemRec.questions : [],
        externalLinks: Array.isArray(itemRec.externalLinks) ? itemRec.externalLinks : [],
        staleReplyWarning:
          typeof itemRec.staleReplyWarning === 'string' ? itemRec.staleReplyWarning : null
      }
      if (normalizedChain !== undefined) {
        sanitizedItem.relayChain = normalizedChain
      } else {
        delete sanitizedItem.relayChain
      }
      items.push(sanitizedItem as unknown as InboxItem)
    }
  }

  const sanitizeActivePipelineList = (rawList: unknown): ActivePipelineItem[] => {
    const out: ActivePipelineItem[] = []
    if (!Array.isArray(rawList)) {
      return out
    }
    for (const rawPipe of rawList) {
      if (!rawPipe || typeof rawPipe !== 'object' || Array.isArray(rawPipe)) {
        continue
      }
      const pipeRec = rawPipe as Record<string, unknown>
      out.push({
        ...(pipeRec as unknown as ActivePipelineItem),
        updatedAt: toFiniteNumberOrNull(pipeRec.updatedAt) ?? 0,
        relayChain: normalizeRelayChainArray(pipeRec.relayChain) ?? [],
        workerPods: Array.isArray(pipeRec.workerPods)
          ? (pipeRec.workerPods as WorkerPod[])
          : [],
        externalLinks: Array.isArray(pipeRec.externalLinks)
          ? (pipeRec.externalLinks as InboxExternalLink[])
          : []
      })
    }
    return out
  }

  const activePipelines = sanitizeActivePipelineList(obj.activePipelines)
  const waitingPipelines = sanitizeActivePipelineList(obj.waitingPipelines)

  const completedPipelines: CompletedPipelineItem[] = []
  if (Array.isArray(obj.completedPipelines)) {
    for (const rawPipe of obj.completedPipelines) {
      if (!rawPipe || typeof rawPipe !== 'object' || Array.isArray(rawPipe)) {
        continue
      }
      const pipeRec = rawPipe as Record<string, unknown>
      const completedAt = toFiniteNumberOrNull(pipeRec.completedAt) ?? 0
      completedPipelines.push({
        ...(pipeRec as unknown as CompletedPipelineItem),
        completedAt,
        updatedAt: toFiniteNumberOrNull(pipeRec.updatedAt) ?? completedAt,
        relayChain: normalizeRelayChainArray(pipeRec.relayChain) ?? [],
        externalLinks: Array.isArray(pipeRec.externalLinks)
          ? (pipeRec.externalLinks as InboxExternalLink[])
          : []
      })
    }
  }

  const assembled: InboxSnapshot = {
    items,
    activePipelines,
    waitingPipelines,
    completedPipelines,
    lastSyncedAt: toFiniteNumberOrNull(obj.lastSyncedAt),
    pollError: typeof obj.pollError === 'string' ? obj.pollError : null,
    partialWarnings: Array.isArray(obj.partialWarnings)
      ? obj.partialWarnings.filter((w): w is string => typeof w === 'string')
      : [],
    pollIntervalSeconds: isValidPollInterval(obj.pollIntervalSeconds)
      ? obj.pollIntervalSeconds
      : settings.pollIntervalSeconds,
    notificationsEnabled:
      typeof obj.notificationsEnabled === 'boolean'
        ? obj.notificationsEnabled
        : settings.notificationsEnabled
  }

  return sanitizeJsonValue(assembled)
}

export type RawBotSummary = {
  id: string
  name: string
  paused?: boolean
  server?: BotServerInfo | null
}

export function normalizeEnvironmentSelector(raw: unknown): string | null {
  if (typeof raw === 'string') {
    const clean = raw.trim()
    if (!clean || clean.toLowerCase() === 'local') {
      return null
    }
    return clean
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>
    const rawOn = typeof rec.on === 'string' ? rec.on.trim() : ''
    const rawName = typeof rec.name === 'string' ? rec.name.trim() : ''
    const selector = rawOn || rawName
    if (!selector || selector.toLowerCase() === 'local') {
      return null
    }
    return selector
  }
  return null
}

export function normalizeBotServer(raw: unknown): BotServerInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const rec = raw as Record<string, unknown>
  const rawOn = typeof rec.on === 'string' ? rec.on.trim() : ''
  const rawName = typeof rec.name === 'string' ? rec.name.trim() : ''
  const on = rawOn || rawName
  if (!on || on.toLowerCase() === 'local') {
    return null
  }
  const name = rawName || on
  return { name, on }
}

export function getBotScopeKey(
  botId: string,
  serverOrEnv?: BotServerInfo | string | null
): string {
  const cleanId = typeof botId === 'string' ? botId.trim() : ''
  const env = normalizeEnvironmentSelector(serverOrEnv)
  return env ? `${env}::${cleanId}` : cleanId
}

export function withEnvironmentArgs(
  args: readonly string[],
  serverOrEnv?: BotServerInfo | string | null
): string[] {
  const env = normalizeEnvironmentSelector(serverOrEnv)
  if (!env) {
    return [...args]
  }
  const out = [...args]
  for (let i = 0; i < out.length; i++) {
    if (out[i] === '--environment') {
      return out
    }
  }
  const jsonIdx = out.lastIndexOf('--json')
  if (jsonIdx >= 0) {
    out.splice(jsonIdx, 0, '--environment', env)
  } else {
    out.push('--environment', env)
  }
  return out
}

function buildBotLookupMaps(bots: readonly RawBotSummary[]): {
  botsByScopeKey: Map<string, RawBotSummary>
  botsById: Map<string, RawBotSummary>
  botsByNameLower: Map<string, RawBotSummary>
} {
  const botsByScopeKey = new Map<string, RawBotSummary>()
  const botsById = new Map<string, RawBotSummary>()
  const botsByNameLower = new Map<string, RawBotSummary>()

  for (const rawBot of bots) {
    const server = normalizeBotServer(rawBot.server)
    const bot: RawBotSummary = server
      ? { ...rawBot, server }
      : rawBot.server !== undefined
        ? { id: rawBot.id, name: rawBot.name, ...(rawBot.paused !== undefined ? { paused: rawBot.paused } : {}) }
        : rawBot
    const scopeKey = getBotScopeKey(bot.id, server)
    botsByScopeKey.set(scopeKey, bot)

    const prevById = botsById.get(bot.id)
    if (!prevById || (normalizeBotServer(prevById.server) && !server)) {
      botsById.set(bot.id, bot)
    }

    const lowerName = bot.name.trim().toLowerCase()
    if (lowerName) {
      const prevByName = botsByNameLower.get(lowerName)
      if (!prevByName || (normalizeBotServer(prevByName.server) && !server)) {
        botsByNameLower.set(lowerName, bot)
      }
    }
  }

  return { botsByScopeKey, botsById, botsByNameLower }
}

export type RawQuestionReply = {
  label?: unknown
  detail?: unknown
  recommended?: unknown
}

export type RawDecision = {
  question?: unknown
  prompt?: unknown
  multi?: unknown
  replies?: RawQuestionReply[]
}

export type RawAskQuestion = {
  question?: unknown
  prompt?: unknown
  multi?: unknown
  recommended?: unknown
  options?: RawQuestionReply[]
  replies?: RawQuestionReply[]
}

export type RawItemLink = {
  kind?: unknown
  ref?: unknown
  url?: unknown
  title?: unknown
  label?: unknown
  state?: unknown
  agent?: unknown
  host?: unknown
  startedAt?: unknown
  settledAt?: unknown
  latest?: unknown
  reason?: unknown
  report?: unknown
  pr?: {
    number?: unknown
    url?: unknown
    title?: unknown
    ref?: unknown
  } | null
}

export type RawBotItem = {
  uid?: unknown
  number?: unknown
  title?: unknown
  description?: unknown
  status?: unknown
  source?: unknown
  madeBy?: unknown
  made_by?: unknown
  trigger?: unknown
  automationId?: unknown
  automation_id?: unknown
  chat?: {
    id?: unknown
    kind?: unknown
    title?: unknown
    self?: unknown
    source?: unknown
    trigger?: unknown
    automationId?: unknown
  } | null
  question?: {
    eventId?: unknown
    gist?: unknown
    text?: unknown
    decisions?: RawDecision[]
  } | null
  wait?: unknown
  closeNote?: unknown
  links?: RawItemLink[]
  version?: unknown
  lastEventId?: unknown
  lastActivityAt?: unknown
  createdAt?: unknown
  updatedAt?: unknown
  closedAt?: unknown
}

export type RawItemEvent = {
  id?: unknown
  kind?: unknown
  at?: unknown
  data?: {
    ask?: {
      context?: unknown
      questions?: RawAskQuestion[]
    } | null
  } | null
}

export type RawItemShowResult = {
  item?: RawBotItem | null
  events?: RawItemEvent[]
}

export type RawBotChat = {
  id?: unknown
  kind?: unknown
  title?: unknown
  lastActivityAt?: unknown
  lastAsked?: unknown
  lastSaid?: unknown
  home?: unknown
  self?: unknown
  closed?: unknown
  threadId?: unknown
  source?: unknown
  trigger?: unknown
  automationId?: unknown
  automation_id?: unknown
}

export type RawOrchestrationMessage = {
  id?: unknown
  type?: unknown
  from?: unknown
  to?: unknown
  from_handle?: unknown
  to_handle?: unknown
  subject?: unknown
  body?: unknown
  thread_id?: unknown
  threadId?: unknown
  run_id?: unknown
  runId?: unknown
  chatId?: unknown
  sequence?: unknown
  created_at?: unknown
  createdAt?: unknown
  timestamp?: unknown
  delivered_at?: unknown
  payload?: unknown
  handled?: unknown
}

export type RawWorktreeAgent = {
  paneKey?: unknown
  address?: unknown
  orcaSessionId?: unknown
  parentPaneKey?: unknown
  terminalHandle?: unknown
  terminal?: unknown
  state?: unknown
  interrupted?: unknown
  outcome?: unknown
  agentType?: unknown
  prompt?: unknown
  taskTitle?: unknown
  conversationName?: unknown
  lastAsked?: unknown
  lastAssistantMessage?: unknown
  displayName?: unknown
  preview?: unknown
  stateStartedAt?: unknown
  updatedAt?: unknown
  structuredHostOwned?: unknown
  mainAgent?: unknown
}

export type RawWorktreeEntry = {
  workspaceKind?: unknown
  worktreeId?: unknown
  worktreeCleaned?: unknown
  hostId?: unknown
  bot?: unknown
  botHome?: unknown
  isMainWorktree?: unknown
  branch?: unknown
  displayName?: unknown
  isArchived?: unknown
  status?: unknown
  liveTerminalCount?: unknown
  hasAttachedPty?: unknown
  preview?: unknown
  lastActivityAt?: unknown
  createdAt?: unknown
  linkedItems?: unknown
  linkedIssue?: unknown
  linkedPR?: unknown
  linkedGitLabIssue?: unknown
  linkedGitLabMR?: unknown
  agents?: RawWorktreeAgent[]
}

export type RawCompletedDispatchRecord = {
  dispatchId: string
  taskId?: string | null
  runId?: string | null
  status?: 'done' | 'canceled' | string | null
  taskTitle?: string | null
  summary?: string | null
  resultMarkdown?: string | null
  botId?: string | null
  botName?: string | null
  coordinatorChatId?: string | null
  coordinatorTitle?: string | null
  assigneeSessionId?: string | null
  agentName?: string | null
  branch?: string | null
  worktreeId?: string | null
  worktreeCleaned?: boolean
  workspaceKind?: WorkerWorkspaceKind | null
  dispatchedAt?: number | string | null
  completedAt: number | string
  followUpOfDispatchId?: string | null
  linkedToBotItem?: boolean
  triggerKind?: 'owner' | 'automation' | 'system' | null
}

export type ChatTriggerOrigin = {
  roleKind: 'owner' | 'automation' | 'system'
  summary?: string | null
}

export type RawTerminalEntry = {
  handle?: unknown
  ptyId?: unknown
  orphaned?: unknown
  recordedPaneKey?: unknown
  worktreeId?: unknown
  dispatchId?: unknown
  sessionId?: unknown
  branch?: unknown
  connected?: unknown
  writable?: unknown
  executionHostId?: unknown
}

export type PluginSettingsValues = {
  pollIntervalSeconds: number
  notificationsEnabled: boolean
}

export const STALE_REPLY_WARNING_TEXT =
  '已于 2 分钟前发送批复但 Bot 尚未推进状态，可点击打开原会话核查或重新发送'

export function isValidPollInterval(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    (VALID_POLL_INTERVALS as readonly number[]).includes(value)
  )
}

export function parseSettings(raw: Record<string, unknown> | null | undefined): PluginSettingsValues {
  const rawInterval = raw?.pollIntervalSeconds
  const pollIntervalSeconds = isValidPollInterval(rawInterval)
    ? rawInterval
    : DEFAULT_POLL_INTERVAL_SECONDS

  const rawNotifications = raw?.notificationsEnabled
  const notificationsEnabled =
    typeof rawNotifications === 'boolean' ? rawNotifications : DEFAULT_NOTIFICATIONS_ENABLED

  return { pollIntervalSeconds, notificationsEnabled }
}

export function normalizeChatId(rawChatId: string): string {
  return rawChatId
    .trim()
    .replace(/^chat:/, '')
    .replace(/^orca_session_id:/, '')
}

export function toEpochMs(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed
    }
  }
  return fallback
}

export function sanitizeExternalUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return null
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

function isNotionHost(host: string): boolean {
  return (
    host === 'notion.so' ||
    host.endsWith('.notion.so') ||
    host === 'notion.com' ||
    host.endsWith('.notion.com') ||
    host.endsWith('.notion.site')
  )
}

function extractNotionHex32(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(
    trimmed
  )
  if (uuidMatch?.[1]) {
    return uuidMatch[1].replace(/-/g, '').toLowerCase()
  }
  const hexMatch = /(?:^|[^0-9a-f])([0-9a-f]{32})$/i.exec(trimmed)
  if (hexMatch?.[1]) {
    return hexMatch[1].toLowerCase()
  }
  return null
}

export function extractCanonicalBusinessUrlKey(rawUrl: string): string | null {
  const sanitized = sanitizeExternalUrl(rawUrl)
  if (!sanitized) {
    return null
  }
  try {
    const parsed = new URL(sanitized)
    const host = parsed.hostname.toLowerCase()
    const cleanPath = parsed.pathname.replace(/\/+$/, '')

    if (isNotionHost(host)) {
      const pParam = parsed.searchParams.get('p')
      if (pParam) {
        const pageHex = extractNotionHex32(pParam)
        if (pageHex) {
          return `url:notion:${pageHex}`
        }
      }
      if (parsed.searchParams.has('v')) {
        return null
      }
      const segments = cleanPath.split('/').filter(Boolean)
      if (segments.length === 0) {
        return null
      }
      const lastHex = extractNotionHex32(segments[segments.length - 1])
      return lastHex ? `url:notion:${lastHex}` : null
    }

    if (!cleanPath || cleanPath === '/') {
      return null
    }

    const gitlabMrMatch = /^\/(.+?)(?:\/-)?\/merge_requests\/(\d+)(?:\/|$)/i.exec(cleanPath)
    if (gitlabMrMatch?.[1] && gitlabMrMatch?.[2]) {
      return `url:pr:${host}/${gitlabMrMatch[1].toLowerCase()}#${gitlabMrMatch[2]}`
    }

    const gitlabIssueMatch = /^\/(.+?)\/-\/issues\/(\d+)(?:\/|$)/i.exec(cleanPath)
    if (gitlabIssueMatch?.[1] && gitlabIssueMatch?.[2]) {
      return `url:issue:${host}/${gitlabIssueMatch[1].toLowerCase()}#${gitlabIssueMatch[2]}`
    }

    const ghPrMatch = /^\/([^/]+)\/([^/]+)\/pulls?\/(\d+)(?:\/|$)/i.exec(cleanPath)
    if (ghPrMatch?.[1] && ghPrMatch?.[2] && ghPrMatch?.[3]) {
      return `url:pr:${host}/${ghPrMatch[1].toLowerCase()}/${ghPrMatch[2].toLowerCase()}#${ghPrMatch[3]}`
    }

    const ghIssueMatch = /^\/(.+?)\/issues\/(\d+)(?:\/|$)/i.exec(cleanPath)
    if (ghIssueMatch?.[1] && ghIssueMatch[1].includes('/') && ghIssueMatch?.[2]) {
      return `url:issue:${host}/${ghIssueMatch[1].toLowerCase()}#${ghIssueMatch[2]}`
    }

    const jiraMatch = /^\/browse\/([A-Z][A-Z0-9_-]{1,39}-\d+)(?:\/|$)/i.exec(cleanPath)
    if (jiraMatch?.[1]) {
      return `url:issue:${host}/${jiraMatch[1].toUpperCase()}`
    }

    const linearMatch = /^\/[^/]+\/issue\/([A-Z][A-Z0-9_-]{1,39}-\d+)(?:\/|$)/i.exec(cleanPath)
    if (linearMatch?.[1]) {
      return `url:issue:${host}/${linearMatch[1].toUpperCase()}`
    }

    return null
  } catch {
    return null
  }
}

export function extractCanonicalBusinessUrlKeys(
  links: readonly Pick<InboxExternalLink, 'url'>[]
): string[] {
  const seen = new Set<string>()
  for (const link of links) {
    if (!link || typeof link.url !== 'string') {
      continue
    }
    const key = extractCanonicalBusinessUrlKey(link.url)
    if (key) {
      seen.add(key)
    }
  }
  return Array.from(seen)
}

export function classifyLinkKind(url: string, rawKind?: string): InboxExternalLinkKind {
  const kind = rawKind?.toLowerCase()
  if (kind === 'pr') {
    return 'pr'
  }
  if (kind === 'issue') {
    return 'issue'
  }
  if (kind === 'notion') {
    return 'notion'
  }
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    const path = parsed.pathname.toLowerCase()
    if (isNotionHost(host)) {
      return 'notion'
    }
    if (/\/pulls?\/\d+/.test(path) || /\/merge_requests\/\d+/.test(path)) {
      return 'pr'
    }
    if (/\/issues\/\d+/.test(path) || /\/browse\/[a-z0-9]+-\d+/i.test(path)) {
      return 'issue'
    }
  } catch {
    return 'url'
  }
  return 'url'
}

function defaultLabelForUrl(url: string, kind: InboxExternalLinkKind): string {
  try {
    const parsed = new URL(url)
    const segments = parsed.pathname.split('/').filter(Boolean)
    if (kind === 'pr' && segments.length >= 2) {
      return `PR #${segments[segments.length - 1]}`
    }
    if (kind === 'issue' && segments.length >= 1) {
      return `Issue ${segments[segments.length - 1]}`
    }
    if (kind === 'notion') {
      return 'Notion 文档'
    }
    return parsed.hostname
  } catch {
    return '外部链接'
  }
}

export function extractExternalLinks(
  rawLinks: readonly RawItemLink[] | undefined,
  extraTexts: readonly string[]
): InboxExternalLink[] {
  const seen = new Map<string, InboxExternalLink>()

  const addLink = (rawUrl: string, preferredLabel?: string, rawKind?: string): void => {
    const sanitized = sanitizeExternalUrl(rawUrl)
    if (!sanitized) {
      return
    }
    const kind = classifyLinkKind(sanitized, rawKind)
    const label = preferredLabel?.trim() || defaultLabelForUrl(sanitized, kind)
    const existing = seen.get(sanitized)
    if (!existing) {
      seen.set(sanitized, { label, url: sanitized, kind })
      return
    }
    if (preferredLabel?.trim() && existing.label === defaultLabelForUrl(sanitized, existing.kind)) {
      seen.set(sanitized, { label: preferredLabel.trim(), url: sanitized, kind })
    }
  }

  for (const link of rawLinks ?? []) {
    if (!link || typeof link !== 'object') {
      continue
    }
    const rawKind = typeof link.kind === 'string' ? link.kind : undefined
    if (rawKind === 'pr' && link.pr && typeof link.pr === 'object') {
      const prUrl = typeof link.pr.url === 'string' ? link.pr.url : ''
      const prNum = typeof link.pr.number === 'number' ? `#${link.pr.number}` : ''
      const prTitle = typeof link.pr.title === 'string' ? link.pr.title.trim() : ''
      const label = prTitle ? `PR ${prNum}: ${prTitle}`.trim() : prNum ? `PR ${prNum}` : undefined
      if (prUrl) {
        addLink(prUrl, label, 'pr')
      }
    }
    if (typeof link.url === 'string') {
      const label =
        typeof link.title === 'string'
          ? link.title
          : typeof link.label === 'string'
            ? link.label
            : undefined
      addLink(link.url, label, rawKind)
    }
    if (typeof link.ref === 'string') {
      const label =
        typeof link.title === 'string'
          ? link.title
          : typeof link.label === 'string'
            ? link.label
            : undefined
      addLink(link.ref, label, rawKind)
    }
    if (typeof link.report === 'string') {
      addLink(link.report, '报告链接', rawKind)
    }
  }

  const markdownLinkRe = /\[([^\]]+)\]\(([^)\s]+)\)/g
  const bareUrlRe =
    /https?:\/\/[^\s<>"')\]`\uff08\uff09\u3010\u3011\u300a\u300b\u300c\u300d\u300e\u300f\uff0c\u3002\uff1b\uff1a\uff01\uff1f\u3001]+/g

  for (const text of extraTexts) {
    if (!text) {
      continue
    }
    let match: RegExpExecArray | null
    markdownLinkRe.lastIndex = 0
    while ((match = markdownLinkRe.exec(text)) !== null) {
      addLink(match[2], match[1])
    }
    bareUrlRe.lastIndex = 0
    while ((match = bareUrlRe.exec(text)) !== null) {
      const cleaned = match[0].replace(/[.,;:!?`）》】」』，。；：！？、]+$/, '')
      addLink(cleaned)
    }
  }

  return Array.from(seen.values())
}

function filterValidOptions(rawOptions: readonly RawQuestionReply[] | undefined): RawQuestionReply[] {
  const out: RawQuestionReply[] = []
  for (const opt of rawOptions ?? []) {
    if (!opt || typeof opt.label !== 'string') {
      continue
    }
    if (!opt.label.trim()) {
      continue
    }
    out.push(opt)
  }
  return out
}

function mapOptions(validOptions: readonly RawQuestionReply[]): InboxOption[] {
  return validOptions.map((opt) => {
    const label = (opt.label as string).trim()
    const detail = typeof opt.detail === 'string' && opt.detail.trim() ? opt.detail.trim() : undefined
    return detail ? { label, detail } : { label }
  })
}

export function mapDecisionsToQuestions(decisions: readonly RawDecision[] | undefined): InboxQuestion[] {
  const out: InboxQuestion[] = []
  for (const decision of decisions ?? []) {
    if (!decision || typeof decision !== 'object') {
      continue
    }
    const prompt =
      typeof decision.question === 'string' && decision.question.trim()
        ? decision.question.trim()
        : typeof decision.prompt === 'string' && decision.prompt.trim()
          ? decision.prompt.trim()
          : '请选择批复'
    const validReplies = filterValidOptions(decision.replies)
    const options = mapOptions(validReplies)
    const recommendedIndex = validReplies.findIndex((reply) => reply.recommended === true)
    const question: InboxQuestion = {
      prompt,
      options,
      multi: Boolean(decision.multi)
    }
    if (recommendedIndex >= 0 && recommendedIndex < options.length) {
      question.recommended = recommendedIndex
    }
    out.push(question)
  }
  return out
}

export function mapAskEventQuestions(askQuestions: readonly RawAskQuestion[] | undefined): InboxQuestion[] {
  const out: InboxQuestion[] = []
  for (const q of askQuestions ?? []) {
    if (!q || typeof q !== 'object') {
      continue
    }
    const prompt =
      typeof q.prompt === 'string' && q.prompt.trim()
        ? q.prompt.trim()
        : typeof q.question === 'string' && q.question.trim()
          ? q.question.trim()
          : '请选择批复'
    const validChoices = filterValidOptions(q.options ?? q.replies)
    const options = mapOptions(validChoices)
    let recommended: number | undefined
    if (
      typeof q.recommended === 'number' &&
      Number.isInteger(q.recommended) &&
      q.recommended >= 0 &&
      q.recommended < options.length
    ) {
      recommended = q.recommended
    } else {
      const boolIdx = validChoices.findIndex((choice) => choice.recommended === true)
      if (boolIdx >= 0 && boolIdx < options.length) {
        recommended = boolIdx
      }
    }
    const question: InboxQuestion = {
      prompt,
      options,
      multi: Boolean(q.multi)
    }
    if (recommended !== undefined) {
      question.recommended = recommended
    }
    out.push(question)
  }
  return out
}

export function findLatestAskEvent(
  events: readonly RawItemEvent[] | undefined,
  preferredEventId?: string
): RawItemEvent | null {
  if (!events || events.length === 0) {
    return null
  }
  if (preferredEventId) {
    const exact = events.find((ev) => ev?.id === preferredEventId && ev?.data?.ask)
    if (exact) {
      return exact
    }
  }
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.data?.ask) {
      return events[i]
    }
  }
  return null
}

export function mergeQuestionDetails(
  fromDecisions: InboxQuestion[],
  fromShow: InboxQuestion[]
): InboxQuestion[] {
  if (fromDecisions.length === 0) {
    return fromShow
  }
  if (fromShow.length === 0) {
    return fromDecisions
  }
  return fromDecisions.map((q, idx) => {
    const showQ = fromShow[idx]
    if (!showQ) {
      return q
    }
    const mergedOptions = q.options.map((opt, optIdx) => {
      if (opt.detail) {
        return opt
      }
      const showOpt = showQ.options[optIdx]
      return showOpt?.detail && showOpt.label === opt.label
        ? { label: opt.label, detail: showOpt.detail }
        : opt
    })
    const recommended = q.recommended ?? showQ.recommended
    const mergedQuestion: InboxQuestion = {
      prompt: q.prompt,
      options: mergedOptions,
      multi: Boolean(q.multi || showQ.multi)
    }
    if (
      typeof recommended === 'number' &&
      Number.isInteger(recommended) &&
      recommended >= 0 &&
      recommended < mergedOptions.length
    ) {
      mergedQuestion.recommended = recommended
    }
    return mergedQuestion
  })
}

function normalizeContextBlock(raw: string): string {
  return raw.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').trim()
}

export function stripAskContextPrefix(questionText: string, askContext?: string): string {
  const cleanQ = normalizeContextBlock(questionText)
  if (!cleanQ || !askContext) {
    return cleanQ
  }
  const cleanAsk = normalizeContextBlock(askContext)
  if (!cleanAsk || !cleanQ.startsWith(cleanAsk)) {
    return cleanQ
  }
  const rest = cleanQ.slice(cleanAsk.length)
  if (rest.length === 0) {
    return ''
  }
  const hasWhitespaceBoundary = /^[\s\n]/.test(rest)
  const endsWithSentencePunct = /[。！？；：.!?:;]$/.test(cleanAsk)
  if (hasWhitespaceBoundary || endsWithSentencePunct) {
    return rest.trim()
  }
  return cleanQ
}

export function buildItemContext(parts: {
  askContext?: string
  questionText?: string
  description?: string
  firstPrompt?: string
}): string {
  const chunks: string[] = []
  const seen = new Set<string>()
  const pushUnique = (raw?: string): void => {
    if (!raw) {
      return
    }
    const text = normalizeContextBlock(raw)
    if (!text || seen.has(text)) {
      return
    }
    seen.add(text)
    chunks.push(text)
  }

  pushUnique(parts.askContext)
  if (parts.questionText) {
    const strippedQuestion = stripAskContextPrefix(parts.questionText, parts.askContext)
    const cleanFirstPrompt = parts.firstPrompt ? normalizeContextBlock(parts.firstPrompt) : ''
    if (strippedQuestion && strippedQuestion !== cleanFirstPrompt) {
      pushUnique(strippedQuestion)
    }
  }
  if (chunks.length === 0) {
    pushUnique(parts.description)
  }
  return chunks.join('\n\n')
}

export function mapRawItemToInboxItem(
  rawItem: RawBotItem,
  bot: { id: string; name: string; server?: BotServerInfo | null },
  showResult?: RawItemShowResult | null,
  nowMs = Date.now()
): InboxItem | null {
  if (rawItem.status !== 'needs_you') {
    return null
  }
  const uid = typeof rawItem.uid === 'string' ? rawItem.uid.trim() : ''
  const number = typeof rawItem.number === 'number' ? rawItem.number : NaN
  const rawChatId = typeof rawItem.chat?.id === 'string' ? rawItem.chat.id : ''
  const chatId = normalizeChatId(rawChatId)
  if (!uid || !Number.isFinite(number) || !chatId) {
    return null
  }

  const version = typeof rawItem.version === 'number' && Number.isFinite(rawItem.version) ? rawItem.version : 1
  const qEventId = typeof rawItem.question?.eventId === 'string' ? rawItem.question.eventId.trim() : ''
  const lastEventId = typeof rawItem.lastEventId === 'string' ? rawItem.lastEventId.trim() : ''
  const askEvent = findLatestAskEvent(showResult?.events, qEventId || undefined)
  const askEventId =
    qEventId ||
    (typeof askEvent?.id === 'string' ? askEvent.id.trim() : '') ||
    lastEventId ||
    `v${version}`

  const fromDecisions = mapDecisionsToQuestions(rawItem.question?.decisions)
  const fromShow = mapAskEventQuestions(askEvent?.data?.ask?.questions)
  const questions = mergeQuestionDetails(fromDecisions, fromShow)

  const askContext =
    typeof askEvent?.data?.ask?.context === 'string' ? askEvent.data.ask.context : undefined
  const questionText =
    typeof rawItem.question?.text === 'string' ? rawItem.question.text : undefined
  const description = typeof rawItem.description === 'string' ? rawItem.description : undefined

  const context = buildItemContext({
    askContext,
    questionText,
    description,
    firstPrompt: questions[0]?.prompt
  })

  const updatedAt = toEpochMs(rawItem.updatedAt, toEpochMs(rawItem.lastActivityAt, nowMs))
  const askedAt = toEpochMs(askEvent?.at, toEpochMs(rawItem.lastActivityAt, updatedAt))

  const allLinks = [...(rawItem.links ?? []), ...(showResult?.item?.links ?? [])]
  const externalLinks = extractExternalLinks(allLinks, [
    context,
    questionText ?? '',
    description ?? ''
  ])

  const title =
    typeof rawItem.title === 'string' && rawItem.title.trim()
      ? rawItem.title.trim()
      : `Item #${number}`

  const rawTriggerKind = detectRawItemTriggerKind(rawItem)
  const triggerKind =
    rawTriggerKind === 'automation' || rawTriggerKind === 'system' ? rawTriggerKind : undefined
  const botServer = normalizeBotServer(bot.server)

  return {
    uid,
    number,
    botId: bot.id,
    botName: bot.name,
    ...(botServer ? { server: botServer } : {}),
    chatId,
    ...(rawItem.chat?.kind === 'home' ? { isHomeChat: true } : {}),
    ...(triggerKind ? { triggerKind } : {}),
    title,
    context,
    questions,
    externalLinks,
    version,
    askEventId,
    askedAt,
    updatedAt,
    staleReplyWarning: null
  }
}

export function sortInboxItems(items: readonly InboxItem[]): InboxItem[] {
  return [...items].sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt
    }
    if (b.askedAt !== a.askedAt) {
      return b.askedAt - a.askedAt
    }
    return b.number - a.number
  })
}

export function formatReplySummary(input: SubmitReplyInput): string {
  const nonEmptyAnswers = input.answers
    .map((ans, index) => ({
      questionNumber: index + 1,
      prompt: ans.prompt.trim(),
      labels: ans.selectedLabels.map((l) => l.trim()).filter(Boolean)
    }))
    .filter((ans) => ans.labels.length > 0)

  const customText = input.customText?.trim() ?? ''

  if (nonEmptyAnswers.length === 0 && !customText) {
    throw new InboxRpcError('invalid_params', '请选择至少一个选项或填写自定义批复内容。')
  }

  let answerPart = ''
  if (nonEmptyAnswers.length === 1 && input.answers.length <= 1) {
    answerPart = nonEmptyAnswers[0].labels.join('、')
  } else if (nonEmptyAnswers.length >= 1) {
    answerPart = nonEmptyAnswers
      .map(
        (ans) => `Q${ans.questionNumber} (${ans.prompt || '问题'}): ${ans.labels.join('、')}`
      )
      .join('；')
  }

  if (answerPart && customText) {
    return `${answerPart}\n补充说明：${customText}`
  }
  return answerPart || customText
}

export function buildOwnerReplyMessage(
  item: { number: number; version: number; title: string },
  input: SubmitReplyInput
): string {
  const summary = formatReplySummary(input)
  return [
    `[Needs You Inbox — Owner 批复 | Item #${item.number} (v${item.version})]`,
    `标题：${item.title}`,
    `批复内容：${summary}`,
    '',
    `（由 Owner 通过 Needs You Inbox 提交。请记录本决策，并将 Item #${item.number} 状态从 needs-you 推进为 in-progress 或按流程继续处理。）`
  ].join('\n')
}

export function reconcileRepliedSnapshots(
  items: readonly InboxItem[],
  replied: RepliedSnapshotsMap,
  nowMs: number,
  options?: { preserveMissing?: boolean | ReadonlySet<string> }
): { visibleItems: InboxItem[]; nextReplied: RepliedSnapshotsMap; changed: boolean } {
  const rawByUid = new Map<string, InboxItem>()
  for (const item of items) {
    rawByUid.set(item.uid, item)
  }

  const nextReplied: RepliedSnapshotsMap = {}
  let changed = false

  for (const [uid, snap] of Object.entries(replied)) {
    const live = rawByUid.get(uid)
    if (!live) {
      const shouldPreserve =
        options?.preserveMissing === true
          ? nowMs - snap.repliedAt < PENDING_ACK_TTL_MS
          : options?.preserveMissing instanceof Set
            ? options.preserveMissing.has(uid)
            : false
      if (shouldPreserve) {
        nextReplied[uid] = snap
        continue
      }
      changed = true
      continue
    }
    if (live.version !== snap.version || live.askEventId !== snap.askEventId) {
      changed = true
      continue
    }
    nextReplied[uid] = snap
  }

  const visibleItems: InboxItem[] = []
  for (const item of items) {
    const snap = nextReplied[item.uid]
    if (!snap) {
      visibleItems.push(item)
      continue
    }
    const elapsed = nowMs - snap.repliedAt
    if (elapsed < PENDING_ACK_TTL_MS) {
      continue
    }
    visibleItems.push({
      ...item,
      staleReplyWarning: STALE_REPLY_WARNING_TEXT
    })
  }

  const capped = capRepliedSnapshots(nextReplied)
  if (Object.keys(capped).length !== Object.keys(nextReplied).length) {
    changed = true
  }

  return {
    visibleItems: sortInboxItems(visibleItems),
    nextReplied: capped,
    changed
  }
}

export function capRepliedSnapshots(replied: RepliedSnapshotsMap): RepliedSnapshotsMap {
  const entries = Object.entries(replied)
  if (entries.length <= MAX_REPLIED_SNAPSHOTS) {
    return replied
  }
  entries.sort((a, b) => b[1].repliedAt - a[1].repliedAt)
  return Object.fromEntries(entries.slice(0, MAX_REPLIED_SNAPSHOTS))
}

export function notificationKey(item: Pick<InboxItem, 'uid' | 'askEventId' | 'version'>): string {
  return `${item.uid}:${item.askEventId || `v${item.version}`}`
}

export function pruneNotifiedKeys(map: NotifiedKeysMap): NotifiedKeysMap {
  const entries = Object.entries(map)
  if (entries.length <= MAX_NOTIFIED_KEYS) {
    return map
  }
  entries.sort((a, b) => b[1] - a[1])
  return Object.fromEntries(entries.slice(0, MAX_NOTIFIED_KEYS))
}

export function selectItemsToNotify(
  visibleItems: readonly InboxItem[],
  notifiedKeys: NotifiedKeysMap,
  notificationsEnabled: boolean,
  nowMs: number
): { toNotify: InboxItem[]; nextNotified: NotifiedKeysMap; changed: boolean } {
  if (!notificationsEnabled) {
    return { toNotify: [], nextNotified: notifiedKeys, changed: false }
  }
  const nextNotified: NotifiedKeysMap = { ...notifiedKeys }
  const toNotify: InboxItem[] = []
  let changed = false

  for (const item of visibleItems) {
    if (item.staleReplyWarning) {
      continue
    }
    const key = notificationKey(item)
    if (typeof nextNotified[key] === 'number') {
      continue
    }
    nextNotified[key] = nowMs
    toNotify.push(item)
    changed = true
  }

  const pruned = pruneNotifiedKeys(nextNotified)
  return { toNotify, nextNotified: pruned, changed }
}

function shortPollReason(reason: string): string {
  const singleLine = reason.replace(/\s+/g, ' ').trim()
  return singleLine.length > 80 ? `${singleLine.slice(0, 77)}...` : singleLine
}

export function toLegacyCompatibleSnapshot(snapshot: InboxSnapshot): InboxSnapshot {
  const waiting = snapshot.waitingPipelines ?? []
  if (waiting.length === 0) {
    return snapshot
  }
  const seenKeys = new Set<string>()
  const mergedActive: ActivePipelineItem[] = []
  for (const pipe of snapshot.activePipelines ?? []) {
    if (!seenKeys.has(pipe.pipelineKey)) {
      seenKeys.add(pipe.pipelineKey)
      mergedActive.push(pipe)
    }
  }
  for (const pipe of waiting) {
    if (!seenKeys.has(pipe.pipelineKey)) {
      seenKeys.add(pipe.pipelineKey)
      mergedActive.push(pipe)
    }
  }
  mergedActive.sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt
    }
    return a.pipelineKey.localeCompare(b.pipelineKey)
  })
  return {
    ...snapshot,
    activePipelines: mergedActive,
    waitingPipelines: waiting
  }
}

export function isStaticWaitingPipeline(pipe: ActivePipelineItem): boolean {
  if (pipe.status !== 'waiting') {
    return false
  }
  if ((pipe.workerPods ?? []).some((p) => p.status === 'running')) {
    return false
  }
  if (
    (pipe.relayChain ?? []).some((n) => {
      if ((n.workerPods ?? []).some((p) => p.status === 'running')) {
        return true
      }
      // Historical terminal nodes (done/canceled) with no running child workers are not active work.
      if (n.itemStatus === 'done' || n.itemStatus === 'canceled') {
        return false
      }
      return (
        n.visualState === 'working' ||
        n.visualState === 'waiting_owner' ||
        n.itemStatus === 'in_progress' ||
        n.itemStatus === 'needs_you'
      )
    })
  ) {
    return false
  }
  return true
}

export function computeStatusBarState(snapshot: InboxSnapshot): StatusBarState {
  const count = snapshot.items.length
  const activeCount = snapshot.activePipelines?.length ?? 0
  const waitingCount = snapshot.waitingPipelines?.length ?? 0
  if (snapshot.pollError !== null) {
    return {
      id: STATUS_BAR_ITEM_ID,
      text: count > 0 ? `Needs You: ${count} (!)` : 'Needs You: !',
      icon: 'warning',
      tone: 'danger',
      tooltip: `Poll failed: ${shortPollReason(snapshot.pollError)}. Click to open & retry.`
    }
  }
  if (count === 0) {
    if (activeCount > 0 && waitingCount > 0) {
      return {
        id: STATUS_BAR_ITEM_ID,
        text: `Needs You: 0 · ${activeCount} 运行中 · ${waitingCount} 等待中`,
        icon: 'bell',
        tone: 'neutral',
        tooltip: `Needs You: 0 · 正在执行 ${activeCount} · 等待中 ${waitingCount}`
      }
    }
    if (activeCount > 0) {
      return {
        id: STATUS_BAR_ITEM_ID,
        text: `Needs You: 0 · ${activeCount} 运行中`,
        icon: 'bell',
        tone: 'neutral',
        tooltip: `Needs You: 0 · 正在执行 ${activeCount} 条跨 Bot 链路`
      }
    }
    if (waitingCount > 0) {
      return {
        id: STATUS_BAR_ITEM_ID,
        text: `Needs You: 0 · ${waitingCount} 等待中`,
        icon: 'bell',
        tone: 'neutral',
        tooltip: `Needs You: 0 · 正在执行 0 · 等待中 ${waitingCount}`
      }
    }
    return {
      id: STATUS_BAR_ITEM_ID,
      text: 'Needs You: 0',
      icon: 'bell',
      tone: 'neutral',
      tooltip: '全员待命，暂无待拍板与在途任务'
    }
  }
  const botNames = Array.from(
    new Set(
      snapshot.items.map((item) =>
        item.server?.name ? `${item.botName} (${item.server.name})` : item.botName
      )
    )
  )
  const activeSuffix = activeCount > 0 ? ` · Active Pipelines: ${activeCount}` : ''
  const waitingSuffix = waitingCount > 0 ? ` · 等待中 ${waitingCount}` : ''
  return {
    id: STATUS_BAR_ITEM_ID,
    text: `Needs You: ${count}`,
    icon: 'bell',
    tone: count >= 5 ? 'danger' : 'warning',
    tooltip: `Pending (${count}): ${botNames.join(', ')}${activeSuffix}${waitingSuffix}`
  }
}

export function truncateMarkdownSafe(
  raw: string | null | undefined,
  maxChars: number
): string | null {
  if (typeof raw !== 'string') {
    return null
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return null
  }
  if (trimmed.length <= maxChars) {
    return trimmed
  }
  const slice = trimmed.slice(0, Math.max(1, maxChars - 16))
  const lastNewline = slice.lastIndexOf('\n')
  let cut = lastNewline >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastNewline) : slice
  cut = cut.trimEnd()
  const fenceMatches = cut.match(/^```/gm)
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    cut = `${cut}\n\`\`\``
  }
  return `${cut}\n\n…`
}

export function extractRawWaitText(rawWait: unknown): string | null {
  if (typeof rawWait === 'string') {
    const trimmed = rawWait.trim()
    return trimmed || null
  }
  if (rawWait && typeof rawWait === 'object' && !Array.isArray(rawWait)) {
    const obj = rawWait as Record<string, unknown>
    for (const key of ['text', 'note', 'reason', 'summary']) {
      if (typeof obj[key] === 'string' && (obj[key] as string).trim()) {
        return (obj[key] as string).trim()
      }
    }
  }
  return null
}

function truncateRelayChainForCache(chain: readonly RelayNode[] | undefined): RelayNode[] | undefined {
  if (!chain) {
    return undefined
  }
  return chain.map((node) => ({
    ...node,
    handoffSummary:
      typeof node.handoffSummary === 'string' && node.handoffSummary.length > MAX_HANDOFF_SUMMARY_CHARS
        ? `${node.handoffSummary.slice(0, MAX_HANDOFF_SUMMARY_CHARS - 3)}...`
        : node.handoffSummary ?? null,
    ...(node.assignmentSummary !== undefined
      ? {
          assignmentSummary:
            typeof node.assignmentSummary === 'string'
              ? truncateSingleLine(node.assignmentSummary, MAX_HANDOFF_SUMMARY_CHARS)
              : null
        }
      : {}),
    ...(node.outputMarkdown !== undefined
      ? {
          outputMarkdown: truncateMarkdownSafe(node.outputMarkdown, MAX_NODE_MARKDOWN_CHARS)
        }
      : {})
  }))
}

export function truncateSnapshotForCache(snapshot: InboxSnapshot): InboxSnapshot {
  const pipelines = (snapshot.activePipelines ?? []).slice(0, MAX_CACHED_PIPELINES).map((pipe) => ({
    ...pipe,
    relayChain: truncateRelayChainForCache(pipe.relayChain) ?? []
  }))
  const waiting = (snapshot.waitingPipelines ?? []).slice(0, MAX_CACHED_PIPELINES).map((pipe) => ({
    ...pipe,
    relayChain: truncateRelayChainForCache(pipe.relayChain) ?? []
  }))
  const completed = (snapshot.completedPipelines ?? [])
    .slice(0, MAX_COMPLETED_PIPELINES)
    .map((pipe) => ({
      ...pipe,
      closeNote: truncateMarkdownSafe(pipe.closeNote, MAX_NODE_MARKDOWN_CHARS),
      relayChain: truncateRelayChainForCache(pipe.relayChain) ?? []
    }))
  return {
    ...snapshot,
    items: snapshot.items.map((item) => ({
      ...item,
      context:
        item.context.length > MAX_CACHED_CONTEXT_CHARS
          ? (truncateMarkdownSafe(item.context, MAX_CACHED_CONTEXT_CHARS) ??
            `${item.context.slice(0, MAX_CACHED_CONTEXT_CHARS - 3)}...`)
          : item.context,
      ...(item.relayChain ? { relayChain: truncateRelayChainForCache(item.relayChain) } : {})
    })),
    activePipelines: pipelines,
    waitingPipelines: waiting,
    completedPipelines: completed,
    partialWarnings: [...(snapshot.partialWarnings ?? [])]
  }
}

const TASK_KEY_BRACKET_RE = /(?<!\])\[([A-Z][A-Z0-9_]*(?:-[A-Z0-9_]+)*-\d+)\](?!\()/g
const TASK_KEY_BARE_MULTI_AGILE_RE =
  /(?<![A-Za-z0-9_%/:.-])([A-Z]{2}[A-Z0-9_]{0,22}(?:-[A-Z]{2}[A-Z0-9_]{0,22})*?-(?:REQ|BUG|TASK|FEAT|EPIC|STORY|ISSUE|TICKET|HOTFIX|INC|PROJ)-\d+)(?=$|[^A-Za-z0-9_%/:]|-[A-Za-z0-9_])/g
const TASK_KEY_BARE_SINGLE_RE =
  /(?<![A-Za-z0-9_%/:.-])([A-Z]{2}[A-Z0-9_]{0,22}-\d+)(?![A-Za-z0-9_%/:.-])/g
const BRANCH_CATEGORY_PREFIX_RE = /^(?:feat|fix|bugfix|hotfix|chore|refactor|docs|test|release)\//i
const TITLE_BOT_PREFIX_RE = /^([^:\uff1a]{1,24})[:\uff1a]\s*(.+)$/

export function truncateSingleLine(raw: string, maxChars: number): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  if (!collapsed) {
    return ''
  }
  if (collapsed.length <= maxChars) {
    return collapsed
  }
  return maxChars > 3 ? `${collapsed.slice(0, maxChars - 3)}...` : collapsed.slice(0, maxChars)
}

function isAllowedExtractedTaskKey(candidate: string): boolean {
  if (!candidate || candidate.length > 64) {
    return false
  }
  const firstPrefix = candidate.split('-')[0] ?? ''
  if (!firstPrefix || NON_TASK_TECH_PREFIXES.has(firstPrefix)) {
    return false
  }
  return true
}

function scrubUrlsAndPercentEncodings(line: string): string {
  return line
    .replace(/\]\((?:https?:\/\/|mailto:)[^)\s]*\)/gi, '] ')
    .replace(/\bhttps?:\/\/\S+/gi, ' ')
    .replace(/%[0-9A-Fa-f]{2}/g, ' ')
}

function extractBracketedTaskKeyFromLine(line: string): string | null {
  TASK_KEY_BRACKET_RE.lastIndex = 0
  let bracketMatch: RegExpExecArray | null
  while ((bracketMatch = TASK_KEY_BRACKET_RE.exec(line)) !== null) {
    if (bracketMatch[1] && isAllowedExtractedTaskKey(bracketMatch[1])) {
      return bracketMatch[1]
    }
  }
  return null
}

export function extractTaskKey(...titles: ReadonlyArray<string | null | undefined>): string | null {
  for (const rawTitle of titles) {
    if (typeof rawTitle !== 'string' || !rawTitle) {
      continue
    }
    const firstLine = rawTitle
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0)
    if (!firstLine) {
      continue
    }
    const scrubbed = scrubUrlsAndPercentEncodings(firstLine.slice(0, 240))
    const bracketed = extractBracketedTaskKeyFromLine(scrubbed)
    if (bracketed) {
      return bracketed
    }
    let bestBare: { key: string; index: number } | null = null
    TASK_KEY_BARE_MULTI_AGILE_RE.lastIndex = 0
    let multiMatch: RegExpExecArray | null
    while ((multiMatch = TASK_KEY_BARE_MULTI_AGILE_RE.exec(scrubbed)) !== null) {
      if (multiMatch[1] && isAllowedExtractedTaskKey(multiMatch[1])) {
        bestBare = { key: multiMatch[1], index: multiMatch.index }
        break
      }
    }
    TASK_KEY_BARE_SINGLE_RE.lastIndex = 0
    let singleMatch: RegExpExecArray | null
    while ((singleMatch = TASK_KEY_BARE_SINGLE_RE.exec(scrubbed)) !== null) {
      if (singleMatch[1] && isAllowedExtractedTaskKey(singleMatch[1])) {
        if (!bestBare || singleMatch.index < bestBare.index) {
          bestBare = { key: singleMatch[1], index: singleMatch.index }
        }
        break
      }
    }
    if (bestBare) {
      return bestBare.key
    }
  }
  return null
}

/**
 * Single source of truth for per-item slice keys shared across in-memory `domain.ts`, `worker.ts`,
 * and SQLite `token-diagnostics.ts`: extracts explicit `[TASK-ID]` strictly from the item's own
 * `item.title` without ever falling back to `chat.title`.
 */
export function extractItemOwnTaskKey(itemTitle: string | null | undefined): string | null {
  return extractTaskKey(itemTitle)
}

export function buildItemSliceKey(params: {
  itemOwnTaskKey: string | null | undefined
  itemNumber?: number | null
  uid?: string | null
}): string | null {
  if (typeof params.itemOwnTaskKey === 'string' && params.itemOwnTaskKey.trim()) {
    return `task:${params.itemOwnTaskKey.trim()}`
  }
  if (typeof params.itemNumber === 'number' && Number.isFinite(params.itemNumber)) {
    return `item:${params.itemNumber}`
  }
  if (typeof params.uid === 'string' && params.uid.trim()) {
    return `uid:${params.uid.trim()}`
  }
  return null
}

export function extractBranchTaskKey(rawBranch: string | null | undefined): string | null {
  if (typeof rawBranch !== 'string' || !rawBranch.trim()) {
    return null
  }
  let cleaned = scrubUrlsAndPercentEncodings(rawBranch.trim()).trim().replace(/^refs\/heads\//, '')
  const bracketed = extractBracketedTaskKeyFromLine(cleaned)
  if (bracketed) {
    return bracketed
  }
  if (BRANCH_CATEGORY_PREFIX_RE.test(cleaned)) {
    cleaned = cleaned.replace(BRANCH_CATEGORY_PREFIX_RE, '')
  } else {
    const slashIdx = cleaned.indexOf('/')
    if (slashIdx > 0) {
      const rest = cleaned.slice(slashIdx + 1)
      cleaned = BRANCH_CATEGORY_PREFIX_RE.test(rest)
        ? rest.replace(BRANCH_CATEGORY_PREFIX_RE, '')
        : rest
    }
  }
  if (/^task-/i.test(cleaned)) {
    const taskBody = cleaned.slice(5)
    const agileTaskMatch =
      /^((?:[a-z][a-z0-9_]*?-)*?(?:req|bug|task|feat|epic|story|issue|ticket|hotfix|inc|proj)-\d+)(?:$|[/_-])/i.exec(
        taskBody
      )
    if (agileTaskMatch?.[1]) {
      const candidate = agileTaskMatch[1].toUpperCase()
      if (isAllowedExtractedTaskKey(candidate)) {
        return candidate
      }
    }
    const singleTaskMatch = /^([a-z][a-z0-9_]*-\d+)(?:$|[/_-])/i.exec(taskBody)
    if (singleTaskMatch?.[1]) {
      const candidate = singleTaskMatch[1].toUpperCase()
      if (isAllowedExtractedTaskKey(candidate)) {
        return candidate
      }
    }
    return null
  }
  const upperMultiAgileMatch =
    /^([A-Z][A-Z0-9_]*(?:-[A-Z][A-Z0-9_]*)*?-(?:REQ|BUG|TASK|FEAT|EPIC|STORY|ISSUE|TICKET|HOTFIX|INC|PROJ)-\d+)(?:$|[/_-])/.exec(
      cleaned
    )
  if (upperMultiAgileMatch?.[1] && isAllowedExtractedTaskKey(upperMultiAgileMatch[1])) {
    return upperMultiAgileMatch[1]
  }
  const upperSingleTicketMatch = /^([A-Z][A-Z0-9_]{1,39}-\d+)(?:$|[/_-])/.exec(cleaned)
  if (upperSingleTicketMatch?.[1] && isAllowedExtractedTaskKey(upperSingleTicketMatch[1])) {
    return upperSingleTicketMatch[1]
  }
  return null
}

export function extractTaskNamespace(taskKey: string | null | undefined): string | null {
  if (typeof taskKey !== 'string' || !taskKey.trim()) {
    return null
  }
  const match = /^([A-Z][A-Z0-9_]*)-/.exec(taskKey.trim())
  return match?.[1] ?? null
}

const AGILE_TASK_SUFFIX_RE =
  /^(?:[A-Z][A-Z0-9_]*-)*?(?:REQ|BUG|TASK|FEAT|EPIC|STORY|ISSUE|TICKET|HOTFIX|INC|PROJ)-\d+$/
const MULTI_AGILE_NAMESPACE_RE =
  /^([A-Z][A-Z0-9_]*(?:-[A-Z][A-Z0-9_]*)*)-(?:REQ|BUG|TASK|FEAT|EPIC|STORY|ISSUE|TICKET|HOTFIX|INC|PROJ)-\d+$/
const GIT_HOST_REPO_URL_RE =
  /https?:\/\/(github\.com|gitlab\.[a-z0-9.-]+|gitee\.com|bitbucket\.org)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?=$|[/?#)\s"'>])/gi
const EXPLICIT_REPO_DECL_RE =
  /(?:仓库|repo(?:sitory)?)\s*[:：]\s*`?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)`?(?=$|[\s,，。;；)`"'])/gi

/**
 * Checks whether two task keys are identical or represent a short agile suffix and its
 * prefixed full task key (e.g. `REQ-56` vs `ORCA-NEEDS-YOU-INBOX-REQ-56`).
 * Rejects different numbers, different agile types, or distinct conflicting project prefixes.
 */
export function areTaskKeysSuffixCompatible(
  keyA: string | null | undefined,
  keyB: string | null | undefined
): boolean {
  const a = typeof keyA === 'string' ? keyA.trim().toUpperCase() : ''
  const b = typeof keyB === 'string' ? keyB.trim().toUpperCase() : ''
  if (!a || !b) return false
  if (a === b) return true
  const [shortKey, fullKey] = a.length <= b.length ? [a, b] : [b, a]
  if (fullKey.length === shortKey.length) return false
  if (!fullKey.endsWith(`-${shortKey}`)) return false
  return AGILE_TASK_SUFFIX_RE.test(shortKey)
}

export function pickCanonicalTaskKey(keyA: string, keyB: string): string {
  const a = keyA.trim().toUpperCase()
  const b = keyB.trim().toUpperCase()
  if (!areTaskKeysSuffixCompatible(a, b)) return a
  return b.length > a.length ? b : a
}

export function extractFullTaskKeyNamespaceSlug(
  taskKey: string | null | undefined
): string | null {
  if (typeof taskKey !== 'string' || !taskKey.trim()) return null
  const m = MULTI_AGILE_NAMESPACE_RE.exec(taskKey.trim().toUpperCase())
  if (!m?.[1]) return null
  return m[1].toLowerCase().replace(/_/g, '-')
}

export function extractRepoIdentityKeys(input: {
  worktreeId?: string | null
  isMainWorktree?: boolean
  links?: ReadonlyArray<{ url?: string | null }> | null
  texts?: ReadonlyArray<string | null | undefined> | null
}): string[] {
  const out = new Set<string>()
  const rawWt = typeof input.worktreeId === 'string' ? input.worktreeId.trim() : ''
  if (rawWt && !rawWt.startsWith('wt:') && !rawWt.startsWith('folder:')) {
    const sepIdx = rawWt.indexOf('::')
    let rawPath = ''
    if (sepIdx > 0) {
      const rawPrefix = rawWt
        .slice(0, sepIdx)
        .trim()
        .replace(/^id:/i, '')
        .toLowerCase()
      if (
        rawPrefix &&
        rawPrefix !== 'repo' &&
        rawPrefix !== 'path' &&
        rawPrefix !== 'wt' &&
        rawPrefix !== 'folder' &&
        rawPrefix !== 'local'
      ) {
        out.add(`repo-id:${rawPrefix}`)
      }
      rawPath = rawWt.slice(sepIdx + 2).trim()
    } else if (/^path:/i.test(rawWt)) {
      rawPath = rawWt.slice(5).trim()
    }
    if (rawPath) {
      const normPath = rawPath.replace(/\\/g, '/').replace(/\/+$/, '')
      const wsMatch = /\/workspaces\/([^/]+)\/[^/]+$/i.exec(normPath)
      if (wsMatch?.[1]) {
        out.add(`repo-slug:${wsMatch[1].toLowerCase()}`)
      } else if (input.isMainWorktree === true) {
        const parts = normPath.split('/').filter(Boolean)
        const base = parts[parts.length - 1]
        if (base) {
          out.add(`repo-slug:${base.toLowerCase()}`)
        }
      }
    }
  }

  const scanGitUrls = (text: string): void => {
    GIT_HOST_REPO_URL_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = GIT_HOST_REPO_URL_RE.exec(text)) !== null) {
      const host = m[1].toLowerCase()
      const owner = m[2].toLowerCase()
      const repo = m[3].replace(/\.git$/i, '').toLowerCase()
      if (repo) {
        out.add(`repo-full:${host}/${owner}/${repo}`)
        out.add(`repo-slug:${repo}`)
      }
    }
  }

  for (const link of input.links ?? []) {
    if (link && typeof link.url === 'string' && link.url) {
      scanGitUrls(link.url)
    }
  }
  for (const txt of input.texts ?? []) {
    if (typeof txt !== 'string' || !txt) continue
    scanGitUrls(txt)
    EXPLICIT_REPO_DECL_RE.lastIndex = 0
    let dm: RegExpExecArray | null
    while ((dm = EXPLICIT_REPO_DECL_RE.exec(txt)) !== null) {
      const owner = dm[1].toLowerCase()
      const repo = dm[2].replace(/\.git$/i, '').toLowerCase()
      if (repo) {
        out.add(`repo-owner:${owner}/${repo}`)
        out.add(`repo-slug:${repo}`)
      }
    }
  }
  return Array.from(out)
}

function pickUniqueLongestCompatibleTaskKey(
  rawKey: string,
  candidates: Iterable<string>
): string | null {
  const compatibles = new Set<string>()
  for (const cand of candidates) {
    if (cand && cand.length > rawKey.length && areTaskKeysSuffixCompatible(rawKey, cand)) {
      compatibles.add(cand)
    }
  }
  if (compatibles.size === 0) return null
  let longest = ''
  for (const c of compatibles) {
    if (c.length > longest.length) {
      longest = c
    }
  }
  for (const c of compatibles) {
    if (c !== longest && !areTaskKeysSuffixCompatible(c, longest)) {
      return null
    }
  }
  return longest
}

function extractRepoDimensionSet(keys: ReadonlySet<string>, prefix: string): Set<string> {
  const out = new Set<string>()
  for (const k of keys) {
    if (k.startsWith(prefix)) {
      out.add(k.slice(prefix.length))
    }
  }
  return out
}

function doRepoIdentitiesMatchForTaskKey(
  shortRepos: ReadonlySet<string>,
  fullExplicitRepos: ReadonlySet<string>,
  fullNamespaceSlug: string | null
): boolean {
  if (shortRepos.size === 0) return false
  if (doRepoIdentitiesConflict(shortRepos, fullExplicitRepos)) {
    return false
  }
  if (fullExplicitRepos.size > 0) {
    if (Array.from(shortRepos).some((k) => fullExplicitRepos.has(k))) {
      return true
    }
    const fullSlugs = extractRepoDimensionSet(fullExplicitRepos, 'repo-slug:')
    if (fullSlugs.size === 0 && fullNamespaceSlug) {
      return shortRepos.has(`repo-slug:${fullNamespaceSlug}`)
    }
    return false
  }
  if (fullNamespaceSlug) {
    return shortRepos.has(`repo-slug:${fullNamespaceSlug}`)
  }
  return false
}

export function doRepoIdentitiesConflict(
  reposA: ReadonlySet<string>,
  reposB: ReadonlySet<string>
): boolean {
  if (reposA.size === 0 || reposB.size === 0) {
    return false
  }
  const fullsA = extractRepoDimensionSet(reposA, 'repo-full:')
  const fullsB = extractRepoDimensionSet(reposB, 'repo-full:')
  if (fullsA.size > 0 && fullsB.size > 0) {
    if (!Array.from(fullsA).some((f) => fullsB.has(f))) return true
  }
  const ownersA = extractRepoDimensionSet(reposA, 'repo-owner:')
  const ownersB = extractRepoDimensionSet(reposB, 'repo-owner:')
  if (ownersA.size > 0 && ownersB.size > 0) {
    if (!Array.from(ownersA).some((o) => ownersB.has(o))) return true
  }
  const slugsA = extractRepoDimensionSet(reposA, 'repo-slug:')
  const slugsB = extractRepoDimensionSet(reposB, 'repo-slug:')
  if (slugsA.size > 0 && slugsB.size > 0) {
    if (!Array.from(slugsA).some((s) => slugsB.has(s))) return true
  }
  const idsA = extractRepoDimensionSet(reposA, 'repo-id:')
  const idsB = extractRepoDimensionSet(reposB, 'repo-id:')
  if (idsA.size > 0 && idsB.size > 0 && !Array.from(idsA).some((id) => idsB.has(id))) {
    const shareAnyHigherDim =
      (fullsA.size > 0 && Array.from(fullsA).some((f) => fullsB.has(f))) ||
      (ownersA.size > 0 && Array.from(ownersA).some((o) => ownersB.has(o))) ||
      (slugsA.size > 0 && Array.from(slugsA).some((s) => slugsB.has(s)))
    if (!shareAnyHigherDim) {
      return true
    }
  }
  return false
}

export type ParsedPipelineDisambiguator =
  | { kind: 'repo'; value: string; repoKeys: string[] }
  | { kind: 'scope'; value: string; repoKeys: [] }

export function parsePipelineKeyDisambiguator(
  pipelineKey: string | null | undefined
): ParsedPipelineDisambiguator | null {
  if (!pipelineKey) {
    return null
  }
  const cardItemIdx = pipelineKey.indexOf(':item:')
  const withoutCardItem = cardItemIdx > 0 ? pipelineKey.slice(0, cardItemIdx) : pipelineKey
  const clusterItemIdx = withoutCardItem.indexOf('@item:')
  const base = clusterItemIdx > 0 ? withoutCardItem.slice(0, clusterItemIdx) : withoutCardItem
  const lowerBase = base.toLowerCase()
  const repoTagIdx = lowerBase.indexOf('@repo:')
  const scopeTagIdx = lowerBase.indexOf('@scope:')
  const atIdx =
    repoTagIdx > 0 && scopeTagIdx > 0
      ? Math.min(repoTagIdx, scopeTagIdx)
      : repoTagIdx > 0
        ? repoTagIdx
        : scopeTagIdx > 0
          ? scopeTagIdx
          : base.lastIndexOf('@')
  if (atIdx <= 0) {
    return null
  }
  const rawTag = lowerBase.slice(atIdx + 1).trim()
  if (!rawTag) {
    return null
  }
  if (rawTag.startsWith('scope:')) {
    const val = rawTag.slice('scope:'.length).trim()
    return val ? { kind: 'scope', value: val, repoKeys: [] } : null
  }
  if (rawTag.startsWith('repo:')) {
    const val = rawTag.slice('repo:'.length).trim()
    if (!val) {
      return null
    }
    const repoKeys = new Set<string>()
    if (
      val.startsWith('repo-full:') ||
      val.startsWith('repo-owner:') ||
      val.startsWith('repo-slug:') ||
      val.startsWith('repo-id:')
    ) {
      repoKeys.add(val)
    } else if (val.includes('/')) {
      const parts = val.split('/').filter(Boolean)
      if (parts.length >= 3) {
        const host = parts[parts.length - 3]
        const owner = parts[parts.length - 2]
        const slug = parts[parts.length - 1]
        repoKeys.add(`repo-full:${host}/${owner}/${slug}`)
        repoKeys.add(`repo-owner:${owner}/${slug}`)
        repoKeys.add(`repo-slug:${slug}`)
      } else if (parts.length === 2) {
        const owner = parts[0]
        const slug = parts[1]
        repoKeys.add(`repo-owner:${owner}/${slug}`)
        repoKeys.add(`repo-slug:${slug}`)
      }
    } else {
      repoKeys.add(`repo-slug:${val}`)
    }
    return { kind: 'repo', value: val, repoKeys: Array.from(repoKeys) }
  }
  return null
}

function hasExplicitSameRepoMatch(
  reposA: ReadonlySet<string>,
  reposB: ReadonlySet<string>
): boolean {
  if (reposA.size === 0 || reposB.size === 0) {
    return false
  }
  if (doRepoIdentitiesConflict(reposA, reposB)) {
    return false
  }
  for (const key of reposA) {
    if (reposB.has(key)) {
      return true
    }
  }
  return false
}

export function extractCardRepoIdentityKeys(card: {
  pipelineKey?: string | null
  title?: string | null
  context?: string | null
  externalLinks?: ReadonlyArray<{ url?: string | null }>
  relayChain?: ReadonlyArray<{
    links?: ReadonlyArray<{ url?: string | null }>
    handoffSummary?: string | null
    outputMarkdown?: string | null
    workerPods?: ReadonlyArray<{ worktreeId?: string | null }>
  }>
  workerPods?: ReadonlyArray<{ worktreeId?: string | null }>
}): Set<string> {
  const keys = new Set<string>()
  const disambiguator = parsePipelineKeyDisambiguator(card.pipelineKey)
  if (disambiguator?.kind === 'repo') {
    for (const k of disambiguator.repoKeys) {
      keys.add(k)
    }
  }
  const links: Array<{ url?: string | null }> = [...(card.externalLinks ?? [])]
  const texts: Array<string | null | undefined> = [card.title, card.context]
  const worktreeIds: string[] = []
  for (const wp of card.workerPods ?? []) {
    if (wp.worktreeId) worktreeIds.push(wp.worktreeId)
  }
  for (const node of card.relayChain ?? []) {
    if (node.links) links.push(...node.links)
    texts.push(node.handoffSummary, node.outputMarkdown)
    for (const wp of node.workerPods ?? []) {
      if (wp.worktreeId) worktreeIds.push(wp.worktreeId)
    }
  }
  for (const k of extractRepoIdentityKeys({ links, texts })) {
    keys.add(k)
  }
  for (const wtId of worktreeIds) {
    for (const k of extractRepoIdentityKeys({ worktreeId: wtId })) {
      keys.add(k)
    }
  }
  return keys
}

function collectNonHomeCardChatIds(card: {
  chatId?: string | null
  currentChatId?: string | null
  isHomeChat?: boolean
  relayChain?: ReadonlyArray<{
    chatId?: string | null
    isHomeChat?: boolean
  }>
}): Set<string> {
  const out = new Set<string>()
  if (card.isHomeChat !== true) {
    const rawPrimary = card.chatId ?? card.currentChatId
    if (typeof rawPrimary === 'string' && rawPrimary.trim()) {
      const cid = normalizeChatId(rawPrimary)
      if (cid) out.add(cid)
    }
  }
  for (const node of card.relayChain ?? []) {
    if (node.isHomeChat !== true && typeof node.chatId === 'string' && node.chatId.trim()) {
      const cid = normalizeChatId(node.chatId)
      if (cid) out.add(cid)
    }
  }
  return out
}

export function isPreservedPipelineSupersededByUpperNeeds(
  card: {
    pipelineKey: string
    taskKey: string | null
    title: string
    currentBotId?: string | null
    currentChatId?: string | null
    server?: InboxItem['server']
    itemNumber?: number | null
    externalLinks?: ReadonlyArray<{ url?: string | null }>
    relayChain?: ReadonlyArray<{
      chatId?: string | null
      isHomeChat?: boolean
      links?: ReadonlyArray<{ url?: string | null }>
      handoffSummary?: string | null
      outputMarkdown?: string | null
      workerPods?: ReadonlyArray<{ worktreeId?: string | null }>
    }>
    workerPods?: ReadonlyArray<{ worktreeId?: string | null }>
  },
  upperItems: readonly InboxItem[]
): boolean {
  if (upperItems.length === 0) {
    return false
  }
  const cardRepoKeys = extractCardRepoIdentityKeys(card)
  const cardChatIds = collectNonHomeCardChatIds(card)
  const cardBotId = card.currentBotId?.trim() || null
  const cardBotScope = cardBotId ? getBotScopeKey(cardBotId, card.server) : null
  const cardItemNum =
    typeof card.itemNumber === 'number' && Number.isFinite(card.itemNumber) ? card.itemNumber : null

  return upperItems.some((item) => {
    const itemPKey = item.pipelineKey ?? `needs:${item.uid}`
    const itemPKeys = new Set<string>([itemPKey])
    const suffixIdx = itemPKey.indexOf(':item:')
    if (suffixIdx > 0) {
      itemPKeys.add(itemPKey.slice(0, suffixIdx))
    }
    const itemRepoKeys = extractCardRepoIdentityKeys(item)
    if (doRepoIdentitiesConflict(itemRepoKeys, cardRepoKeys)) {
      return false
    }

    if (itemPKeys.has(card.pipelineKey)) {
      return true
    }

    const sameTaskKey =
      Boolean(item.taskKey) && Boolean(card.taskKey) && item.taskKey === card.taskKey
    if (!sameTaskKey) {
      return false
    }

    // Different pipelineKeys sharing only a bare taskKey require explicit same-repo
    // OR same-item/same-non-home-chat ownership evidence (never supersede on one-sided repo info).
    if (hasExplicitSameRepoMatch(itemRepoKeys, cardRepoKeys)) {
      return true
    }
    const itemBotId = item.botId?.trim() || null
    const itemBotScope = itemBotId ? getBotScopeKey(itemBotId, item.server) : null
    if (
      cardBotScope &&
      itemBotScope &&
      cardBotScope === itemBotScope &&
      cardItemNum !== null &&
      typeof item.number === 'number' &&
      Number.isFinite(item.number) &&
      cardItemNum === item.number
    ) {
      return true
    }
    const itemChatIds = collectNonHomeCardChatIds(item)
    for (const cid of cardChatIds) {
      if (itemChatIds.has(cid)) {
        return true
      }
    }
    return false
  })
}

function pickPrimaryRepoDisambiguator(repoKeys: ReadonlySet<string>): string | null {
  for (const prefix of ['repo-full:', 'repo-owner:', 'repo-slug:', 'repo-id:']) {
    const vals = Array.from(extractRepoDimensionSet(repoKeys, prefix)).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    )
    if (vals.length > 0) {
      return vals[0]
    }
  }
  return null
}

const NON_TASK_TECH_PREFIXES = new Set([
  'UTF',
  'SHA',
  'ISO',
  'HTTP',
  'HTTPS',
  'RFC',
  'CVE',
  'ECMA',
  'IEEE',
  'ANSI',
  'ASCII',
  'PR',
  'MR',
  'AC',
  'STEP',
  'STAGE',
  'PHASE',
  'ROUND',
  'TIER',
  'ZONE',
  'PART',
  'CASE',
  'RULE',
  'ITEM',
  'LINE',
  'PORT',
  'EXIT',
  'CODE',
  'ERR',
  'ERROR',
  'WARN',
  'AES',
  'RSA',
  'TLS',
  'SSL',
  'SSH',
  'IPV',
  'TCP',
  'UDP',
  'RC',
  'BETA',
  'ALPHA',
  'VER',
  'VERSION',
  'GPT',
  'GLM',
  'QWEN',
  'LLAMA',
  'CLAUDE',
  'GEMINI',
  'SONNET',
  'OPUS',
  'HAIKU',
  'DAY',
  'WEEK',
  'MONTH',
  'YEAR',
  'QTR',
  'UTC',
  'GMT'
])

const AGILE_TICKET_TYPES = new Set([
  'REQ',
  'BUG',
  'TASK',
  'FEAT',
  'EPIC',
  'STORY',
  'ISSUE',
  'TICKET',
  'HOTFIX',
  'INC',
  'PROJ'
])

function escapeRegExpLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function containsTokenBounded(upperText: string, token: string): boolean {
  if (!token) {
    return false
  }
  const re = new RegExp(`(?<![A-Z0-9_-])${escapeRegExpLiteral(token)}(?![A-Z0-9_-])`)
  return re.test(upperText)
}

/**
 * Returns true when `text` explicitly references one or more foreign task keys
 * (bracketed `[TASK-123]`, same-prefix/namespace siblings, or agile ticket IDs like `REQ-40`)
 * while NOT referencing `currentTaskKey` (or its agile short suffix such as `REQ-42`).
 */
export function hasForeignTaskReferenceOnly(
  text: string | null | undefined,
  currentTaskKey: string | null | undefined
): boolean {
  if (typeof text !== 'string' || !text.trim() || typeof currentTaskKey !== 'string' || !currentTaskKey.trim()) {
    return false
  }
  const normTask = currentTaskKey.trim().toUpperCase()
  const upperText = text.toUpperCase()
  if (containsTokenBounded(upperText, normTask)) {
    return false
  }

  const shortSuffixMatch = /(?:^|-)([A-Z]+)-(\d+)$/.exec(normTask)
  const shortSuffix =
    shortSuffixMatch && AGILE_TICKET_TYPES.has(shortSuffixMatch[1])
      ? `${shortSuffixMatch[1]}-${shortSuffixMatch[2]}`
      : null
  if (shortSuffix && containsTokenBounded(upperText, shortSuffix)) {
    return false
  }

  const isForeignCandidate = (candRaw: string): boolean => {
    const cand = candRaw.trim().toUpperCase()
    if (!cand || cand === normTask || (shortSuffix && cand === shortSuffix)) {
      return false
    }
    const prefix = cand.split('-')[0] ?? ''
    if (NON_TASK_TECH_PREFIXES.has(prefix)) {
      return false
    }
    return true
  }

  const bracketRe = /\[([A-Z][A-Z0-9_-]{1,39}-\d+)\]/g
  let m: RegExpExecArray | null
  while ((m = bracketRe.exec(upperText)) !== null) {
    if (isForeignCandidate(m[1])) {
      return true
    }
  }

  const stemMatch = /^([A-Z][A-Z0-9_-]*?)-\d+$/.exec(normTask)
  if (stemMatch?.[1] && !NON_TASK_TECH_PREFIXES.has(stemMatch[1])) {
    const sameStemRe = new RegExp(
      `(?<![A-Z0-9_-])(${escapeRegExpLiteral(stemMatch[1])}-\\d+)(?![A-Z0-9_-])`,
      'g'
    )
    while ((m = sameStemRe.exec(upperText)) !== null) {
      if (isForeignCandidate(m[1])) {
        return true
      }
    }
  }

  const ns = extractTaskNamespace(normTask)
  if (ns && ns.length >= 2 && !NON_TASK_TECH_PREFIXES.has(ns)) {
    const sameNsRe = new RegExp(
      `(?<![A-Z0-9_-])(${escapeRegExpLiteral(ns)}-(?:[A-Z0-9]+-)*\\d+)(?![A-Z0-9_-])`,
      'g'
    )
    while ((m = sameNsRe.exec(upperText)) !== null) {
      if (isForeignCandidate(m[1])) {
        return true
      }
    }
  }

  const agileBareRe =
    /(?<![A-Z0-9_-])((?:[A-Z][A-Z0-9]+-)*(?:REQ|BUG|TASK|FEAT|EPIC|STORY|ISSUE|TICKET|HOTFIX|INC|PROJ)-\d+)(?![A-Z0-9_-])/g
  while ((m = agileBareRe.exec(upperText)) !== null) {
    if (isForeignCandidate(m[1])) {
      return true
    }
  }

  return false
}

export function parseTitleBotPrefix(
  title: string,
  botsByNameLower: ReadonlyMap<string, RawBotSummary>
): { bot: RawBotSummary | null; cleanTitle: string } {
  const trimmed = title.trim()
  const match = TITLE_BOT_PREFIX_RE.exec(trimmed)
  if (!match) {
    return { bot: null, cleanTitle: trimmed }
  }
  const prefix = match[1].trim().toLowerCase()
  const rest = match[2].trim()
  const matched = botsByNameLower.get(prefix) ?? null
  if (!matched || !rest) {
    return { bot: null, cleanTitle: trimmed }
  }
  return { bot: matched, cleanTitle: rest }
}

export function cleanPipelineTitle(
  rawTitle: string,
  taskKey: string | null,
  botsByNameLower: ReadonlyMap<string, RawBotSummary>
): string {
  const { cleanTitle } = parseTitleBotPrefix(rawTitle, botsByNameLower)
  let result = cleanTitle
  if (taskKey) {
    const keyTag = `[${taskKey}]`
    if (result.startsWith(keyTag)) {
      const stripped = result.slice(keyTag.length).trim()
      if (stripped) {
        result = stripped
      }
    }
  }
  return result || rawTitle.trim()
}

export function extractPipelineKey(params: {
  taskKey?: string | null
  threadId?: string | null
  botId: string
  chatId?: string | null
  fallbackId?: string | null
}): string {
  if (params.taskKey) {
    return `task:${params.taskKey}`
  }
  const cleanThread = typeof params.threadId === 'string' ? params.threadId.trim() : ''
  if (cleanThread) {
    return `thread:${cleanThread}`
  }
  const cleanChat =
    typeof params.chatId === 'string' && params.chatId.trim()
      ? normalizeChatId(params.chatId)
      : ''
  const suffix = cleanChat || (typeof params.fallbackId === 'string' && params.fallbackId.trim()) || 'home'
  return `chat:${params.botId}:${suffix}`
}

type ActorRef = {
  roleKind: RelayNodeRoleKind
  botId: string | null
  displayName: string
  server?: BotServerInfo | null
  chatId: string | null
}

function isOriginRoleKind(
  roleKind: RelayNodeRoleKind
): roleKind is 'owner' | 'automation' | 'system' {
  return roleKind === 'owner' || roleKind === 'automation' || roleKind === 'system'
}

function formatTriggerDisplayName(roleKind: 'automation' | 'system'): string {
  return roleKind === 'automation' ? '定时任务' : '自动化触发'
}

function defaultTriggerAssignmentSummary(roleKind: 'owner' | 'automation' | 'system'): string {
  if (roleKind === 'automation') {
    return '触发定时巡检/自动调度'
  }
  if (roleKind === 'system') {
    return '触发自动调度'
  }
  return '发起需求'
}

export function classifyAuthoritativeTriggerToken(
  raw: unknown
): 'owner' | 'automation' | 'system' | null {
  if (typeof raw !== 'string') {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>
      return (
        classifyAuthoritativeTriggerToken(rec.kind) ??
        classifyAuthoritativeTriggerToken(rec.source) ??
        classifyAuthoritativeTriggerToken(rec.trigger)
      )
    }
    return null
  }
  const s = raw.trim()
  if (!s) {
    return null
  }
  if (s.startsWith('{') || s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s) as unknown
      if (Array.isArray(parsed)) {
        let hasOwner = false
        let foundNonOwner: 'automation' | 'system' | null = null
        for (const el of parsed) {
          if (el && typeof el === 'object') {
            const k = classifyAuthoritativeTriggerToken((el as Record<string, unknown>).kind)
            if (k === 'owner') {
              hasOwner = true
            } else if (k === 'automation' || k === 'system') {
              foundNonOwner = foundNonOwner ?? k
            }
          }
        }
        if (hasOwner) {
          return 'owner'
        }
        return foundNonOwner
      }
      return classifyAuthoritativeTriggerToken(parsed)
    } catch {
      // fall through
    }
  }
  const lower = s.toLowerCase()
  if (
    lower === 'owner' ||
    lower === 'user' ||
    lower === 'human' ||
    lower === 'person' ||
    lower === 'manual' ||
    /^(?:owner|user|human|person):/.test(lower)
  ) {
    return 'owner'
  }
  if (
    lower === 'automation' ||
    lower === 'automations' ||
    lower === 'schedule' ||
    lower === 'scheduled' ||
    lower === 'scheduler' ||
    lower === 'cron' ||
    lower === 'timer' ||
    /^(?:automation|automations|schedule|scheduled|scheduler|cron|timer):/.test(lower) ||
    /^orca:(?:automation|automations|schedule|scheduled|scheduler|cron|timer)(?:$|:)/.test(lower)
  ) {
    return 'automation'
  }
  if (
    lower === 'system' ||
    lower === 'bot_self' ||
    lower === 'self' ||
    /^system:/.test(lower) ||
    /^orca:(?:system|trigger|watchdog|daemon|auto)(?:$|:)/.test(lower)
  ) {
    return 'system'
  }
  return null
}

export function detectRawChatTriggerOrigin(
  chat: RawBotChat | null | undefined
): ChatTriggerOrigin | null {
  if (!chat || typeof chat !== 'object' || chat.home === true || chat.kind === 'home') {
    return chat && typeof chat === 'object' && (chat.home === true || chat.kind === 'home')
      ? { roleKind: 'owner' }
      : null
  }
  const autoId =
    (typeof chat.automationId === 'string' && chat.automationId.trim()) ||
    (typeof chat.automation_id === 'string' && chat.automation_id.trim()) ||
    ''
  if (autoId) {
    return { roleKind: 'automation' }
  }
  const fromMeta =
    classifyAuthoritativeTriggerToken(chat.kind) ??
    classifyAuthoritativeTriggerToken(chat.trigger) ??
    classifyAuthoritativeTriggerToken(chat.source)
  if (fromMeta) {
    return { roleKind: fromMeta }
  }
  if (chat.self === true) {
    return { roleKind: 'system' }
  }
  return null
}

export function detectRawItemTriggerKind(
  rawItem: RawBotItem | null | undefined
): 'owner' | 'automation' | 'system' | null {
  if (!rawItem || typeof rawItem !== 'object') {
    return null
  }
  if (rawItem.chat?.kind === 'home') {
    return 'owner'
  }
  const autoId =
    (typeof rawItem.automationId === 'string' && rawItem.automationId.trim()) ||
    (typeof rawItem.automation_id === 'string' && rawItem.automation_id.trim()) ||
    (typeof rawItem.chat?.automationId === 'string' && rawItem.chat.automationId.trim()) ||
    ''
  if (autoId) {
    return 'automation'
  }
  const fromMeta =
    classifyAuthoritativeTriggerToken(rawItem.chat?.kind) ??
    classifyAuthoritativeTriggerToken(rawItem.chat?.trigger) ??
    classifyAuthoritativeTriggerToken(rawItem.chat?.source) ??
    classifyAuthoritativeTriggerToken(rawItem.trigger) ??
    classifyAuthoritativeTriggerToken(rawItem.source) ??
    classifyAuthoritativeTriggerToken(rawItem.madeBy) ??
    classifyAuthoritativeTriggerToken(rawItem.made_by)
  if (fromMeta) {
    return fromMeta
  }
  if (rawItem.chat?.self === true) {
    return 'system'
  }
  return null
}

const OWNER_ACTIVITY_NOTICE_RE =
  /\byour owner\b|\bowner\s+(?:updated|replied|approved|answered|created|closed|commented)\b/i

function detectHandleTriggerOrigin(params: {
  rawFromHandle: unknown
  rawToHandle: unknown
  type: string
  subject: string
  body: string
}): { roleKind: 'automation' | 'system'; summary?: string | null } | null {
  // Only explicit initiation/dispatch message types can ever represent a chain launch trigger;
  // mid-run `status`, `worker_done`, or `escalation` notifications must never rewrite 1st-hop origin.
  const normType = params.type.trim().toLowerCase()
  if (normType !== 'handoff' && normType !== 'dispatch' && normType !== 'trigger') {
    return null
  }
  const fromHandle = typeof params.rawFromHandle === 'string' ? params.rawFromHandle.trim() : ''
  if (!fromHandle) {
    return null
  }
  const lowerFrom = fromHandle.toLowerCase()
  const toHandle = typeof params.rawToHandle === 'string' ? params.rawToHandle.trim() : ''
  const lowerTo = toHandle.toLowerCase()
  if (lowerTo.startsWith('dispatch:') || lowerTo.startsWith('run:')) {
    return null
  }
  const trimmedSubj = params.subject.trim()
  if (/^re:/i.test(trimmedSubj)) {
    return null
  }
  if (OWNER_ACTIVITY_NOTICE_RE.test(`${trimmedSubj}\n${params.body}`)) {
    return null
  }
  if (
    /^(?:automation|automations|schedule|scheduled|scheduler|cron|timer):/.test(lowerFrom) ||
    /^orca:(?:automation|automations|schedule|scheduled|scheduler|cron|timer)(?:$|:)/.test(lowerFrom)
  ) {
    return { roleKind: 'automation' }
  }
  if (
    /^system:/.test(lowerFrom) ||
    /^orca:(?:system|trigger|watchdog|daemon|auto)(?:$|:)/.test(lowerFrom) ||
    lowerFrom.startsWith('run:')
  ) {
    return { roleKind: 'system' }
  }
  return null
}

export type NormalizedDispatchEvent = {
  id: string
  type: string
  sequence: number
  timestamp: number
  threadId: string | null
  taskKey: string | null
  fromChatId: string | null
  toChatId: string | null
  fromActor: ActorRef | null
  toActor: ActorRef | null
  triggerOrigin?: ChatTriggerOrigin | null
  subject: string | null
  bodyMarkdown: string | null
  summary: string | null
  links: InboxExternalLink[]
}

export type ChatLookupEntry = {
  botId: string
  botName: string
  server?: BotServerInfo | null
  chat: RawBotChat
}

function normalizeMessagePayload(rawPayload: unknown): Record<string, unknown> | null {
  if (!rawPayload) {
    return null
  }
  if (typeof rawPayload === 'string') {
    const trimmed = rawPayload.trim()
    if (!trimmed.startsWith('{')) {
      return null
    }
    try {
      const parsed = JSON.parse(trimmed) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null
    } catch {
      return null
    }
  }
  if (typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
    return rawPayload as Record<string, unknown>
  }
  return null
}

const NON_BOT_PLACEHOLDERS = new Set(['your owner', 'my owner'])

function isNonBotPlaceholder(raw: string): boolean {
  const normalized = raw.trim().replace(/\s+/g, ' ').toLowerCase()
  return NON_BOT_PLACEHOLDERS.has(normalized)
}

function stripHandlePrefix(handle: string): string {
  return handle
    .trim()
    .replace(/^dispatch:/, '')
    .replace(/^orca_session_id:/, '')
    .replace(/^chat:/, '')
}

function extractChatIdFromHandle(
  rawHandle: unknown,
  explicitChatId: string | null,
  chatLookup: ReadonlyMap<string, ChatLookupEntry>
): string | null {
  if (explicitChatId) {
    return explicitChatId
  }
  const handle = typeof rawHandle === 'string' ? rawHandle.trim() : ''
  if (!handle) {
    return null
  }
  const withoutDispatch = handle.replace(/^dispatch:/, '')
  if (withoutDispatch.startsWith('orca_session_id:') || withoutDispatch.startsWith('chat:')) {
    const clean = stripHandlePrefix(handle)
    return clean || null
  }
  const clean = stripHandlePrefix(handle)
  if (clean && chatLookup.has(clean)) {
    return clean
  }
  return null
}

function resolveActor(
  rawHandle: unknown,
  hintName: string | null,
  explicitChatId: string | null,
  botsById: ReadonlyMap<string, RawBotSummary>,
  botsByNameLower: ReadonlyMap<string, RawBotSummary>,
  chatLookup: ReadonlyMap<string, ChatLookupEntry>
): ActorRef | null {
  const handle = typeof rawHandle === 'string' ? rawHandle.trim() : ''
  const cleanHandle = handle ? stripHandlePrefix(handle) : ''
  const lowerHandle = handle.toLowerCase()

  if (cleanHandle && isNonBotPlaceholder(cleanHandle)) {
    return null
  }

  if (lowerHandle === 'owner' || lowerHandle === 'user' || lowerHandle === 'human' || lowerHandle === '你') {
    return { roleKind: 'owner', botId: null, displayName: '你', chatId: null }
  }

  if (handle.startsWith('orca:') || handle.startsWith('run:')) {
    return null
  }

  const chatId = extractChatIdFromHandle(rawHandle, explicitChatId, chatLookup)

  if (chatId) {
    const chatHit = chatLookup.get(chatId)
    if (chatHit) {
      const hitServer = normalizeBotServer(chatHit.server)
      return {
        roleKind: 'bot',
        botId: chatHit.botId,
        displayName: truncateSingleLine(chatHit.botName, MAX_DISPLAY_NAME_CHARS),
        ...(hitServer ? { server: hitServer } : {}),
        chatId
      }
    }
  }

  if (handle.startsWith('bot:')) {
    const botSelector = handle.slice(4).trim()
    if (!botSelector || isNonBotPlaceholder(botSelector)) {
      return null
    }
    const matched = botsById.get(botSelector) ?? botsByNameLower.get(botSelector.toLowerCase())
    if (matched) {
      const matchedServer = normalizeBotServer(matched.server)
      return {
        roleKind: 'bot',
        botId: matched.id,
        displayName: truncateSingleLine(matched.name, MAX_DISPLAY_NAME_CHARS),
        ...(matchedServer ? { server: matchedServer } : {}),
        chatId
      }
    }
    return {
      roleKind: 'bot',
      botId: botSelector,
      displayName: truncateSingleLine(botSelector, MAX_DISPLAY_NAME_CHARS),
      chatId
    }
  }

  const directBot = botsById.get(cleanHandle) ?? botsByNameLower.get(cleanHandle.toLowerCase())
  if (directBot) {
    const directServer = normalizeBotServer(directBot.server)
    return {
      roleKind: 'bot',
      botId: directBot.id,
      displayName: truncateSingleLine(directBot.name, MAX_DISPLAY_NAME_CHARS),
      ...(directServer ? { server: directServer } : {}),
      chatId: chatId && chatId !== cleanHandle ? chatId : null
    }
  }

  if (hintName) {
    const cleanHint = hintName.trim()
    if (!cleanHint || isNonBotPlaceholder(cleanHint)) {
      return null
    }
    const lowerHint = cleanHint.toLowerCase()
    if (lowerHint === 'owner' || lowerHint === 'user' || lowerHint === 'human' || cleanHint === '你') {
      return { roleKind: 'owner', botId: null, displayName: '你', chatId: null }
    }
    const hintedBot = botsById.get(cleanHint) ?? botsByNameLower.get(lowerHint)
    if (hintedBot) {
      const hintedServer = normalizeBotServer(hintedBot.server)
      return {
        roleKind: 'bot',
        botId: hintedBot.id,
        displayName: truncateSingleLine(hintedBot.name, MAX_DISPLAY_NAME_CHARS),
        ...(hintedServer ? { server: hintedServer } : {}),
        chatId
      }
    }
    return {
      roleKind: 'bot',
      botId: cleanHint,
      displayName: truncateSingleLine(cleanHint, MAX_DISPLAY_NAME_CHARS),
      chatId
    }
  }

  return null
}

export function extractOrchestrationRecords(
  rawMessages: readonly RawOrchestrationMessage[],
  bots: readonly RawBotSummary[],
  chatLookup: ReadonlyMap<string, ChatLookupEntry>,
  nowMs: number
): NormalizedDispatchEvent[] {
  const { botsById, botsByNameLower } = buildBotLookupMaps(bots)
  const events: NormalizedDispatchEvent[] = []

  for (let i = 0; i < rawMessages.length; i++) {
    const msg = rawMessages[i]
    if (!msg || typeof msg !== 'object') {
      continue
    }
    const id = typeof msg.id === 'string' && msg.id.trim() ? msg.id.trim() : `msg_${i}`
    const type = typeof msg.type === 'string' && msg.type.trim() ? msg.type.trim() : 'status'
    const subject = typeof msg.subject === 'string' ? msg.subject : ''
    const body = typeof msg.body === 'string' ? msg.body : ''
    const payloadObj = normalizeMessagePayload(msg.payload)
    const botReq =
      payloadObj?.botRequest && typeof payloadObj.botRequest === 'object'
        ? (payloadObj.botRequest as Record<string, unknown>)
        : null
    const botAns =
      payloadObj?.botAnswer && typeof payloadObj.botAnswer === 'object'
        ? (payloadObj.botAnswer as Record<string, unknown>)
        : null

    const fromHint =
      typeof botReq?.from === 'string' && botReq.from.trim()
        ? botReq.from
        : typeof botAns?.from === 'string' && botAns.from.trim()
          ? botAns.from
          : null

    const rawThread =
      typeof msg.thread_id === 'string' && msg.thread_id.trim()
        ? msg.thread_id.trim()
        : typeof msg.threadId === 'string' && msg.threadId.trim()
          ? msg.threadId.trim()
          : typeof payloadObj?.threadId === 'string' && payloadObj.threadId.trim()
            ? payloadObj.threadId.trim()
            : typeof payloadObj?.requestId === 'string' && payloadObj.requestId.trim()
              ? payloadObj.requestId.trim()
              : null

    const rawFromHandle = msg.from_handle ?? msg.from
    const rawToHandle = msg.to_handle ?? msg.to
    const explicitChatId =
      typeof msg.chatId === 'string' && msg.chatId.trim() ? normalizeChatId(msg.chatId) : null
    const fromChatId = extractChatIdFromHandle(rawFromHandle, null, chatLookup)
    const toChatId = extractChatIdFromHandle(rawToHandle, explicitChatId, chatLookup)

    const fromActor = resolveActor(
      rawFromHandle,
      fromHint,
      null,
      botsById,
      botsByNameLower,
      chatLookup
    )
    const toActor = resolveActor(
      rawToHandle,
      null,
      explicitChatId,
      botsById,
      botsByNameLower,
      chatLookup
    )

    const timestamp = toEpochMs(
      msg.created_at ?? msg.timestamp ?? msg.createdAt ?? msg.delivered_at,
      nowMs
    )
    const sequence =
      typeof msg.sequence === 'number' && Number.isFinite(msg.sequence) ? msg.sequence : i

    // Strictly extract taskKey from structured subject line ONLY; never scan message.body prose.
    const taskKey = extractTaskKey(subject)
    const cleanSubject = subject
      .replace(/^\[[A-Z][A-Z0-9_-]{1,63}-\d+\]\s*/, '')
      .trim()
    const summaryText = truncateSingleLine(body || cleanSubject || subject, MAX_HANDOFF_SUMMARY_CHARS)
    const bodyMarkdown = body.trim() || null
    const links = extractExternalLinks(undefined, [subject, body])
    const triggerOrigin = detectHandleTriggerOrigin({
      rawFromHandle,
      rawToHandle,
      type,
      subject,
      body
    })

    events.push({
      id,
      type,
      sequence,
      timestamp,
      threadId: rawThread,
      taskKey,
      fromChatId,
      toChatId,
      fromActor,
      toActor,
      ...(triggerOrigin ? { triggerOrigin } : {}),
      subject: cleanSubject || subject.trim() || null,
      bodyMarkdown,
      summary: summaryText || null,
      links
    })
  }

  events.sort((a, b) => {
    if (a.timestamp !== b.timestamp) {
      return a.timestamp - b.timestamp
    }
    return a.sequence - b.sequence
  })
  return events
}

export type WorktreePodRecord = {
  pod: WorkerPod
  botId: string | null
  botName: string | null
  taskKey: string | null
  parentChatId: string | null
  agentChatId: string | null
  linkedItemNumbers: number[]
  linkedItemUids: string[]
  explicitItemNumbers?: number[]
  explicitScopedItemKeys?: string[]
  externalLinks?: InboxExternalLink[]
  dispatchRef?: string | null
}

function mapAgentStateToPodStatus(rawState: unknown): WorkerPodStatus | null {
  if (rawState === 'working' || rawState === 'running') {
    return 'running'
  }
  if (rawState === 'blocked') {
    return 'blocked'
  }
  if (rawState === 'waiting') {
    return 'waiting'
  }
  return null
}

function normalizeWorkspaceKind(rawKind: unknown): WorkerWorkspaceKind {
  return rawKind === 'folder-workspace' || rawKind === 'folder' ? 'folder-workspace' : 'worktree'
}

function extractChatIdFromPaneKey(rawPaneKey: unknown): string | null {
  if (typeof rawPaneKey !== 'string') {
    return null
  }
  const trimmed = rawPaneKey.trim()
  if (!trimmed) {
    return null
  }
  const match = /^structured-agent-session-([^:]+)/.exec(trimmed)
  if (match?.[1]) {
    return match[1]
  }
  return null
}

export function normalizeDispatchRef(rawRef: unknown): string | null {
  if (typeof rawRef !== 'string') {
    return null
  }
  const clean = rawRef.trim().replace(/^dispatch:/, '').trim()
  return clean || null
}

function extractLinkedItems(
  rawEntry: RawWorktreeEntry,
  botsById: ReadonlyMap<string, RawBotSummary>,
  botsByNameLower: ReadonlyMap<string, RawBotSummary>
): {
  numbers: number[]
  uids: string[]
  explicitNumbers: number[]
  explicitScopedKeys: string[]
  externalLinks: InboxExternalLink[]
} {
  const numbers: number[] = []
  const uids: string[] = []
  const explicitNumbers: number[] = []
  const explicitScopedKeys: string[] = []
  const rawExternalLinks: RawItemLink[] = []
  const addFromObj = (val: unknown, isExplicitBotItem: boolean): void => {
    if (typeof val === 'number' && Number.isFinite(val)) {
      numbers.push(val)
      if (isExplicitBotItem) {
        explicitNumbers.push(val)
      }
      return
    }
    if (typeof val === 'string' && val.trim()) {
      const n = Number(val.trim())
      if (Number.isFinite(n)) {
        numbers.push(n)
        if (isExplicitBotItem) {
          explicitNumbers.push(n)
        }
      } else {
        uids.push(val.trim())
      }
      return
    }
    if (val && typeof val === 'object') {
      const obj = val as Record<string, unknown>
      const uidStr = typeof obj.uid === 'string' && obj.uid.trim() ? obj.uid.trim() : ''
      const rawItemBot =
        typeof obj.botId === 'string' && obj.botId.trim()
          ? obj.botId.trim()
          : typeof obj.bot === 'string' && obj.bot.trim()
            ? obj.bot.trim()
            : ''
      const hasBotItemIdentity = Boolean(uidStr || rawItemBot)
      const rawProvider =
        typeof obj.provider === 'string' ? obj.provider.trim().toLowerCase() : ''
      const hasExternalProvider = Boolean(rawProvider && rawProvider !== 'orca')
      const hasExternalOrigin =
        Array.isArray(obj.origins) &&
        obj.origins.some(
          (o) =>
            typeof o === 'string' &&
            o.trim().length > 0 &&
            o.trim().toLowerCase() !== 'orca'
        )
      const rawType =
        typeof obj.type === 'string' && obj.type.trim()
          ? obj.type.trim().toLowerCase()
          : typeof obj.kind === 'string' && obj.kind.trim()
            ? obj.kind.trim().toLowerCase()
            : ''
      const isExternalArtifactType =
        rawType === 'pr' ||
        rawType === 'pull_request' ||
        rawType === 'pull-request' ||
        rawType === 'mr' ||
        rawType === 'merge_request' ||
        rawType === 'merge-request' ||
        rawType === 'issue'
      const rawUrl = typeof obj.url === 'string' ? obj.url.trim() : ''
      const hasHttpUrl = /^https?:\/\//i.test(rawUrl)
      const isExternalTrackerRef =
        hasExternalProvider ||
        hasExternalOrigin ||
        isExternalArtifactType ||
        (hasHttpUrl && !hasBotItemIdentity)

      if (isExternalTrackerRef && hasHttpUrl) {
        const rawLabel =
          typeof obj.label === 'string' && obj.label.trim()
            ? obj.label.trim()
            : typeof obj.title === 'string' && obj.title.trim()
              ? obj.title.trim()
              : undefined
        rawExternalLinks.push({
          url: rawUrl,
          ...(rawType ? { kind: rawType } : {}),
          ...(rawLabel ? { label: rawLabel } : {})
        })
      }

      const num =
        typeof obj.number === 'number' && Number.isFinite(obj.number) ? obj.number : null
      if (num !== null && !isExternalTrackerRef) {
        numbers.push(num)
        if (isExplicitBotItem) {
          explicitNumbers.push(num)
          if (rawItemBot) {
            const matchedItemBot =
              botsById.get(rawItemBot) ??
              botsByNameLower.get(rawItemBot.toLowerCase()) ??
              null
            const resolvedItemBotId = matchedItemBot?.id ?? rawItemBot
            explicitScopedKeys.push(`${resolvedItemBotId}::${num}`)
          }
        }
      }
      if (uidStr && !isExternalTrackerRef) {
        uids.push(uidStr)
      }
    }
  }

  if (Array.isArray(rawEntry.linkedItems)) {
    for (const item of rawEntry.linkedItems) {
      addFromObj(item, true)
    }
  }
  addFromObj(rawEntry.linkedIssue, false)
  return {
    numbers,
    uids,
    explicitNumbers,
    explicitScopedKeys,
    externalLinks: rawExternalLinks.length > 0 ? extractExternalLinks(rawExternalLinks, []) : []
  }
}

function extractAgentDispatchMeta(agent: RawWorktreeAgent): {
  coordinatorChatId: string | null
  dispatchRef: string | null
} {
  const agentObj = agent as Record<string, unknown>
  let dispatchRef =
    normalizeDispatchRef(agentObj.dispatchRef) ?? normalizeDispatchRef(agentObj.dispatchId)
  let coordinatorChatId: string | null = null

  if (typeof agent.prompt === 'string' && agent.prompt.trim()) {
    const taskMarker = '=== TASK ==='
    const markerIdx = agent.prompt.indexOf(taskMarker)
    const preamble = (
      markerIdx >= 0 ? agent.prompt.slice(0, markerIdx) : agent.prompt.slice(0, 4_000)
    ).slice(0, 4_000)

    if (!coordinatorChatId) {
      const coordMatch =
        /Your coordinator's Orca session ID is:\s*((?:orca_session_id:|chat:)[A-Za-z0-9_.:-]+)/i.exec(
          preamble
        )
      if (coordMatch?.[1]) {
        const cleanCoord = normalizeChatId(coordMatch[1])
        if (cleanCoord) {
          coordinatorChatId = cleanCoord
        }
      }
    }
    if (!dispatchRef) {
      const dispMatch = /--dispatch-id\s+(ctx_[A-Za-z0-9_-]+)/.exec(preamble)
      if (dispMatch?.[1]) {
        dispatchRef = normalizeDispatchRef(dispMatch[1])
      }
    }
  }

  return { coordinatorChatId, dispatchRef }
}

function extractAgentPromptSummary(rawPrompt: unknown): string {
  if (typeof rawPrompt !== 'string') {
    return ''
  }
  const trimmed = rawPrompt.trim()
  if (!trimmed) {
    return ''
  }
  const taskMarker = '=== TASK ==='
  const markerIdx = trimmed.indexOf(taskMarker)
  const candidateBlock =
    markerIdx >= 0 ? trimmed.slice(markerIdx + taskMarker.length).trim() : trimmed
  if (!candidateBlock) {
    return ''
  }
  const firstMeaningfulLine = candidateBlock
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line.length > 0 && line !== '---')
  return firstMeaningfulLine ?? candidateBlock.replace(/^#+\s*/, '').trim()
}

type NormalizedTerminalEntry = {
  handle: string
  recordedPaneKey: string | null
  worktreeId: string | null
  dispatchId: string | null
  sessionId: string | null
  orphaned: boolean
}

function normalizeTerminalEntries(rawTerminals: readonly RawTerminalEntry[]): NormalizedTerminalEntry[] {
  const active: NormalizedTerminalEntry[] = []
  const orphaned: NormalizedTerminalEntry[] = []
  for (const raw of rawTerminals) {
    if (!raw || typeof raw !== 'object') {
      continue
    }
    const handle = typeof raw.handle === 'string' ? raw.handle.trim() : ''
    if (!handle) {
      continue
    }
    if (raw.connected === false) {
      continue
    }
    const hostId =
      typeof raw.executionHostId === 'string' && raw.executionHostId.trim()
        ? raw.executionHostId.trim()
        : 'local'
    if (hostId !== 'local') {
      continue
    }
    const recordedPaneKey =
      typeof raw.recordedPaneKey === 'string' && raw.recordedPaneKey.trim()
        ? raw.recordedPaneKey.trim()
        : null
    const worktreeId =
      typeof raw.worktreeId === 'string' && raw.worktreeId.trim() ? raw.worktreeId.trim() : null
    const dispatchId = normalizeDispatchRef(raw.dispatchId)
    const explicitSessionId =
      typeof raw.sessionId === 'string' && raw.sessionId.trim()
        ? normalizeChatId(raw.sessionId)
        : null
    const sessionId = explicitSessionId ?? extractChatIdFromPaneKey(recordedPaneKey)
    const isOrphaned = raw.orphaned === true
    const entry: NormalizedTerminalEntry = {
      handle,
      recordedPaneKey,
      worktreeId,
      dispatchId,
      sessionId,
      orphaned: isOrphaned
    }
    if (isOrphaned) {
      orphaned.push(entry)
    } else {
      active.push(entry)
    }
  }
  const ordered = [...active, ...orphaned]
  const seenHandles = new Set<string>()
  return ordered.filter((entry) => {
    if (seenHandles.has(entry.handle)) {
      return false
    }
    seenHandles.add(entry.handle)
    return true
  })
}

export function normalizeLocalWorktrees(
  rawWorktrees: readonly RawWorktreeEntry[],
  bots: readonly RawBotSummary[],
  nowMs: number,
  rawTerminals: readonly RawTerminalEntry[] = []
): WorktreePodRecord[] {
  const localBots = bots.filter((b) => !normalizeBotServer(b.server))
  const { botsById, botsByNameLower } = buildBotLookupMaps(localBots)
  const validTerminals = normalizeTerminalEntries(rawTerminals)
  const claimedTerminalHandles = new Set<string>()

  type PendingPodDraft = {
    wIdx: number
    aIdx: number
    paneKey: string | null
    terminalHandle: string | null
    status: WorkerPodStatus
    agentName: string
    branch: string | null
    taskSummary: string
    startedAt: number
    worktreeId: string | null
    worktreeCleaned: boolean
    workspaceKind: WorkerWorkspaceKind
    hostId: string
    botId: string | null
    botName: string | null
    taskKey: string | null
    parentChatId: string | null
    agentChatId: string | null
    linkedItemNumbers: number[]
    linkedItemUids: string[]
    explicitItemNumbers: number[]
    explicitScopedItemKeys: string[]
    externalLinks: InboxExternalLink[]
    dispatchRef: string | null
  }

  const drafts: PendingPodDraft[] = []

  for (let wIdx = 0; wIdx < rawWorktrees.length; wIdx++) {
    const entry = rawWorktrees[wIdx]
    if (!entry || typeof entry !== 'object') {
      continue
    }
    const hostId =
      typeof entry.hostId === 'string' && entry.hostId.trim() ? entry.hostId.trim() : 'local'
    if (hostId !== 'local') {
      continue
    }
    if (entry.isArchived === true || entry.botHome === true) {
      continue
    }

    const agents = Array.isArray(entry.agents) ? entry.agents : []
    const workspaceKind = normalizeWorkspaceKind(entry.workspaceKind)
    const worktreeId =
      typeof entry.worktreeId === 'string' && entry.worktreeId.trim()
        ? entry.worktreeId.trim()
        : null
    const rawBranch =
      typeof entry.branch === 'string' && entry.branch.trim()
        ? entry.branch.trim().replace(/^refs\/heads\//, '')
        : ''
    const branch = rawBranch ? truncateSingleLine(rawBranch, MAX_BRANCH_CHARS) : null

    const rawBot = typeof entry.bot === 'string' ? entry.bot.trim() : ''
    const matchedBot = rawBot
      ? botsById.get(rawBot) ?? botsByNameLower.get(rawBot.toLowerCase()) ?? null
      : null
    const botId = matchedBot?.id ?? (rawBot || null)
    const botName = matchedBot?.name ?? (rawBot || null)
    const linked = extractLinkedItems(entry, botsById, botsByNameLower)
    const entryDisplayName =
      typeof entry.displayName === 'string' ? entry.displayName.trim() : ''
    const entryPreview = typeof entry.preview === 'string' ? entry.preview.trim() : ''
    const parentCoordIdsInEntry = new Set<string>()
    for (const a of agents) {
      if (!a || typeof a !== 'object') continue
      const aSid =
        typeof a.orcaSessionId === 'string' && a.orcaSessionId.trim()
          ? normalizeChatId(a.orcaSessionId)
          : extractChatIdFromPaneKey(a.paneKey)
      const aMeta = extractAgentDispatchMeta(a)
      const pSid =
        extractChatIdFromPaneKey(a.parentPaneKey) ??
        (aMeta.coordinatorChatId && aMeta.coordinatorChatId !== aSid
          ? aMeta.coordinatorChatId
          : null)
      if (pSid) {
        parentCoordIdsInEntry.add(pSid)
      }
    }

    for (let aIdx = 0; aIdx < agents.length; aIdx++) {
      const agent = agents[aIdx]
      if (!agent || typeof agent !== 'object') {
        continue
      }
      const podStatus = mapAgentStateToPodStatus(agent.state)
      if (!podStatus) {
        continue
      }

      const paneKey =
        typeof agent.paneKey === 'string' && agent.paneKey.trim() ? agent.paneKey.trim() : null

      const agentName = truncateSingleLine(
        (typeof agent.agentType === 'string' && agent.agentType.trim()) ||
          (typeof agent.displayName === 'string' && agent.displayName.trim()) ||
          'worker',
        MAX_DISPLAY_NAME_CHARS
      )

      const conversationName =
        typeof agent.conversationName === 'string' ? agent.conversationName.trim() : ''
      const promptSummary = extractAgentPromptSummary(agent.prompt)
      const summaryCandidate =
        (typeof agent.taskTitle === 'string' && agent.taskTitle.trim()) ||
        conversationName ||
        (typeof agent.lastAsked === 'string' && agent.lastAsked.trim()) ||
        (typeof agent.displayName === 'string' && agent.displayName.trim()) ||
        promptSummary ||
        (typeof agent.preview === 'string' && agent.preview.trim()) ||
        entryPreview ||
        entryDisplayName ||
        '运行中'
      const taskSummary = truncateSingleLine(summaryCandidate, MAX_WORKER_TASK_SUMMARY_CHARS)

      const startedAt = toEpochMs(
        agent.stateStartedAt,
        toEpochMs(entry.lastActivityAt, nowMs)
      )

      // Strictly extract taskKey from structured title fields or branch name ONLY; never scan agent.prompt body.
      const taskKey =
        extractTaskKey(
          typeof agent.taskTitle === 'string' ? agent.taskTitle : '',
          conversationName,
          entryDisplayName
        ) ?? extractBranchTaskKey(rawBranch)
      const agentChatId =
        typeof agent.orcaSessionId === 'string' && agent.orcaSessionId.trim()
          ? normalizeChatId(agent.orcaSessionId)
          : extractChatIdFromPaneKey(agent.paneKey)
      const dispatchMeta = extractAgentDispatchMeta(agent)
      const parentChatId =
        extractChatIdFromPaneKey(agent.parentPaneKey) ??
        (dispatchMeta.coordinatorChatId && dispatchMeta.coordinatorChatId !== agentChatId
          ? dispatchMeta.coordinatorChatId
          : null)
      // Do not emit the cohabiting parent coordinator session itself as a self-referential child WorkerPod
      if (
        !parentChatId &&
        !dispatchMeta.dispatchRef &&
        agentChatId &&
        parentCoordIdsInEntry.has(agentChatId)
      ) {
        continue
      }

      drafts.push({
        wIdx,
        aIdx,
        paneKey,
        terminalHandle: (() => {
          const directHandle =
            typeof agent.terminalHandle === 'string' && agent.terminalHandle.trim()
              ? agent.terminalHandle.trim()
              : typeof agent.terminal === 'string' && agent.terminal.trim()
                ? agent.terminal.trim()
                : ''
          if (directHandle && !claimedTerminalHandles.has(directHandle)) {
            claimedTerminalHandles.add(directHandle)
            return directHandle
          }
          return null
        })(),
        status: podStatus,
        agentName,
        branch,
        taskSummary,
        startedAt,
        worktreeId,
        worktreeCleaned: entry.worktreeCleaned === true,
        workspaceKind,
        hostId,
        botId,
        botName,
        taskKey,
        parentChatId,
        agentChatId,
        linkedItemNumbers: linked.numbers,
        linkedItemUids: linked.uids,
        explicitItemNumbers: linked.explicitNumbers,
        explicitScopedItemKeys: linked.explicitScopedKeys,
        externalLinks: linked.externalLinks,
        dispatchRef: dispatchMeta.dispatchRef
      })
    }
  }

  // Pass 1: Bind terminal handles by exact recordedPaneKey === agent.paneKey
  for (const draft of drafts) {
    if (draft.terminalHandle || !draft.paneKey) {
      continue
    }
    const exactMatch = validTerminals.find(
      (t) => !claimedTerminalHandles.has(t.handle) && t.recordedPaneKey === draft.paneKey
    )
    if (exactMatch) {
      claimedTerminalHandles.add(exactMatch.handle)
      draft.terminalHandle = exactMatch.handle
    }
  }

  // Pass 1b: Bind structured worker handles (e.g. `structworker_*`) by exact dispatchRef or agent sessionId
  for (const draft of drafts) {
    if (draft.terminalHandle || !draft.dispatchRef) {
      continue
    }
    const byDispatch = validTerminals.find(
      (t) => !claimedTerminalHandles.has(t.handle) && t.dispatchId === draft.dispatchRef
    )
    if (byDispatch) {
      claimedTerminalHandles.add(byDispatch.handle)
      draft.terminalHandle = byDispatch.handle
    }
  }
  for (const draft of drafts) {
    if (draft.terminalHandle || !draft.agentChatId) {
      continue
    }
    const bySession = validTerminals.find(
      (t) => !claimedTerminalHandles.has(t.handle) && t.sessionId === draft.agentChatId
    )
    if (bySession) {
      claimedTerminalHandles.add(bySession.handle)
      draft.terminalHandle = bySession.handle
    }
  }

  // Pass 2: Fallback bind by exact worktreeId only when unambiguous
  // (1 unbound agent and 1 unclaimed valid terminal in that worktreeId)
  const unboundDraftsByWorktreeId = new Map<string, PendingPodDraft[]>()
  for (const draft of drafts) {
    if (draft.terminalHandle || !draft.worktreeId) {
      continue
    }
    const list = unboundDraftsByWorktreeId.get(draft.worktreeId) ?? []
    list.push(draft)
    unboundDraftsByWorktreeId.set(draft.worktreeId, list)
  }

  const unclaimedTerminalsByWorktreeId = new Map<string, NormalizedTerminalEntry[]>()
  for (const term of validTerminals) {
    if (claimedTerminalHandles.has(term.handle) || !term.worktreeId) {
      continue
    }
    const list = unclaimedTerminalsByWorktreeId.get(term.worktreeId) ?? []
    list.push(term)
    unclaimedTerminalsByWorktreeId.set(term.worktreeId, list)
  }

  for (const [wtId, unboundDrafts] of unboundDraftsByWorktreeId.entries()) {
    const unclaimedTerms = unclaimedTerminalsByWorktreeId.get(wtId) ?? []
    if (unboundDrafts.length === 1 && unclaimedTerms.length === 1) {
      const chosen = unclaimedTerms[0]
      claimedTerminalHandles.add(chosen.handle)
      unboundDrafts[0].terminalHandle = chosen.handle
    }
  }

  return drafts.map((draft) => {
    const podId =
      draft.terminalHandle ||
      draft.paneKey ||
      (draft.worktreeId ? `${draft.worktreeId}:${draft.aIdx}` : `pod:${draft.wIdx}:${draft.aIdx}`)
    return {
      pod: {
        podId,
        status: draft.status,
        agentName: draft.agentName,
        branch: draft.branch,
        taskSummary: draft.taskSummary,
        startedAt: draft.startedAt,
        ...(draft.dispatchRef ? { dispatchRef: draft.dispatchRef } : {}),
        ...(draft.agentChatId ? { sessionId: draft.agentChatId } : {}),
        terminalHandle: draft.terminalHandle,
        worktreeId: draft.worktreeId,
        ...(draft.worktreeCleaned ? { worktreeCleaned: true } : {}),
        workspaceKind: draft.workspaceKind,
        hostId: draft.hostId
      },
      botId: draft.botId,
      botName: draft.botName,
      taskKey: draft.taskKey,
      parentChatId: draft.parentChatId,
      agentChatId: draft.agentChatId,
      linkedItemNumbers: draft.linkedItemNumbers,
      linkedItemUids: draft.linkedItemUids,
      explicitItemNumbers: draft.explicitItemNumbers,
      explicitScopedItemKeys: draft.explicitScopedItemKeys,
      ...(draft.externalLinks.length > 0 ? { externalLinks: draft.externalLinks } : {}),
      dispatchRef: draft.dispatchRef
    }
  })
}

export type BotHomeWorkingSignal = {
  signalKey: string
  botId: string
  botName: string
  chatId: string | null
  isHomeChat: boolean
  taskKey: string | null
  questionSummary: string
  latestReply: string | null
  startedAt: number
  updatedAt: number
}

function cleanSystemPromptText(raw: unknown): string {
  if (typeof raw !== 'string') {
    return ''
  }
  const trimmed = raw.trim()
  if (!trimmed) {
    return ''
  }
  if (/^[-─═]{2,}\s*From:\s*ORCA:/i.test(trimmed) || /^From:\s*ORCA:ITEMS\b/i.test(trimmed)) {
    return ''
  }
  return trimmed
}

export function extractBotHomeWorkingSignals(
  rawWorktrees: readonly RawWorktreeEntry[],
  bots: readonly RawBotSummary[],
  chatLookup: ReadonlyMap<string, ChatLookupEntry>,
  nowMs: number
): BotHomeWorkingSignal[] {
  const localBots = bots.filter((b) => !normalizeBotServer(b.server))
  const { botsById, botsByNameLower } = buildBotLookupMaps(localBots)
  const signals: BotHomeWorkingSignal[] = []
  const seenKeys = new Set<string>()

  for (let wIdx = 0; wIdx < rawWorktrees.length; wIdx++) {
    const entry = rawWorktrees[wIdx]
    if (!entry || typeof entry !== 'object') {
      continue
    }
    const hostId =
      typeof entry.hostId === 'string' && entry.hostId.trim() ? entry.hostId.trim() : 'local'
    if (hostId !== 'local' || entry.isArchived === true || entry.botHome !== true) {
      continue
    }
    const rawBot = typeof entry.bot === 'string' ? entry.bot.trim() : ''
    const matchedFromEntry = rawBot
      ? botsById.get(rawBot) ?? botsByNameLower.get(rawBot.toLowerCase()) ?? null
      : null
    const entryDisplayName =
      typeof entry.displayName === 'string' ? entry.displayName.trim() : ''
    const agents = Array.isArray(entry.agents) ? entry.agents : []

    for (let aIdx = 0; aIdx < agents.length; aIdx++) {
      const agent = agents[aIdx]
      if (!agent || typeof agent !== 'object') {
        continue
      }
      if (agent.state !== 'working' && agent.state !== 'running') {
        continue
      }
      const chatId =
        typeof agent.orcaSessionId === 'string' && agent.orcaSessionId.trim()
          ? normalizeChatId(agent.orcaSessionId)
          : extractChatIdFromPaneKey(agent.paneKey)
      const chatHit = chatId ? chatLookup.get(chatId) ?? null : null
      if (chatHit && normalizeBotServer(chatHit.server)) {
        continue
      }
      const botId = matchedFromEntry?.id ?? chatHit?.botId ?? (rawBot || null)
      const botName = matchedFromEntry?.name ?? chatHit?.botName ?? (rawBot || null)
      if (!botId || !botName) {
        continue
      }
      const chat = chatHit?.chat
      const isHomeChat = chat?.home === true
      const conversationName =
        typeof agent.conversationName === 'string' ? agent.conversationName.trim() : ''
      const taskTitle = typeof agent.taskTitle === 'string' ? agent.taskTitle.trim() : ''
      const chatTitle =
        !isHomeChat && typeof chat?.title === 'string' ? chat.title.trim() : ''

      const taskKey = extractTaskKey(taskTitle, conversationName, chatTitle, entryDisplayName)

      const promptSummary = cleanSystemPromptText(extractAgentPromptSummary(agent.prompt))
      const questionCandidate =
        cleanSystemPromptText(chat?.lastAsked) ||
        cleanSystemPromptText(agent.lastAsked) ||
        promptSummary ||
        cleanSystemPromptText(taskTitle) ||
        cleanSystemPromptText(conversationName) ||
        cleanSystemPromptText(chatTitle) ||
        '正在对话处理中'
      const questionSummary = truncateSingleLine(questionCandidate, MAX_HANDOFF_SUMMARY_CHARS)

      const latestReply =
        (typeof chat?.lastSaid === 'string' && chat.lastSaid.trim()
          ? chat.lastSaid.trim()
          : null) ||
        (typeof agent.lastAssistantMessage === 'string' && agent.lastAssistantMessage.trim()
          ? agent.lastAssistantMessage.trim()
          : null)

      const startedAt = toEpochMs(
        agent.stateStartedAt,
        toEpochMs(entry.lastActivityAt, nowMs)
      )
      const updatedAt = Math.max(
        startedAt,
        toEpochMs(agent.updatedAt, 0),
        toEpochMs(chat?.lastActivityAt, 0)
      )

      const dedupeKey = `${botId}:${chatId ?? `${wIdx}:${aIdx}`}`
      if (seenKeys.has(dedupeKey)) {
        continue
      }
      seenKeys.add(dedupeKey)

      signals.push({
        signalKey: dedupeKey,
        botId,
        botName,
        chatId,
        isHomeChat,
        taskKey,
        questionSummary,
        latestReply,
        startedAt,
        updatedAt
      })
    }
  }
  return signals
}

type HopDraft = {
  roleKind: RelayNodeRoleKind
  botId: string | null
  displayName: string
  server?: BotServerInfo | null
  round: number
  chatId: string | null
  handedOffAt: number | null
  handoffSummary: string | null
  incomingSubject: string | null
  outgoingMarkdown: string | null
  links: InboxExternalLink[]
}

export type ClusterBoundItem = {
  bot: RawBotSummary
  rawItem: RawBotItem
  chatId: string | null
  isHome: boolean
}

function sameActor(a: HopDraft | ActorRef, b: ActorRef): boolean {
  if (a.roleKind !== b.roleKind) {
    return false
  }
  if (isOriginRoleKind(a.roleKind)) {
    return true
  }
  if ((a.botId ?? a.displayName) !== (b.botId ?? b.displayName)) {
    return false
  }
  return normalizeEnvironmentSelector(a.server) === normalizeEnvironmentSelector(b.server)
}

function mergeLinks(
  existing: readonly InboxExternalLink[],
  incoming: readonly InboxExternalLink[]
): InboxExternalLink[] {
  if (incoming.length === 0) {
    return [...existing]
  }
  const seen = new Map<string, InboxExternalLink>()
  for (const link of existing) {
    seen.set(link.url, link)
  }
  for (const link of incoming) {
    if (!seen.has(link.url)) {
      seen.set(link.url, link)
    }
  }
  return Array.from(seen.values())
}

function isPodStatusActive(status: WorkerPodStatus): boolean {
  return status === 'running' || status === 'blocked' || status === 'waiting'
}

function extractDispatchPodsFromItem(
  rawItem: RawBotItem | undefined,
  fallbackNowMs: number
): WorkerPod[] {
  if (!rawItem || !Array.isArray(rawItem.links)) {
    return []
  }
  const itemClosed = rawItem.status === 'done' || rawItem.status === 'canceled'
  const pods: WorkerPod[] = []
  for (let i = 0; i < rawItem.links.length; i++) {
    const link = rawItem.links[i]
    if (!link || typeof link !== 'object' || link.kind !== 'dispatch') {
      continue
    }
    const ref = typeof link.ref === 'string' && link.ref.trim() ? link.ref.trim() : null
    const rawState = typeof link.state === 'string' ? link.state.trim().toLowerCase() : ''
    let status: WorkerPodStatus
    if (rawState === 'completed' || rawState === 'done' || rawState === 'succeeded') {
      status = 'completed'
    } else if (rawState === 'failed' || rawState === 'error') {
      status = 'failed'
    } else if (
      rawState === 'stopped' ||
      rawState === 'canceled' ||
      rawState === 'cancelled' ||
      rawState === 'missing' ||
      rawState === 'abandoned'
    ) {
      status = 'stopped'
    } else if (rawState === 'blocked') {
      status = itemClosed ? 'stopped' : 'blocked'
    } else if (rawState === 'waiting') {
      status = itemClosed ? 'completed' : 'waiting'
    } else if (rawState === 'working' || rawState === 'running') {
      status = itemClosed
        ? rawItem.status === 'canceled'
          ? 'stopped'
          : 'completed'
        : 'running'
    } else {
      status = link.settledAt != null || itemClosed ? 'completed' : 'running'
    }

    const agentName = truncateSingleLine(
      (typeof link.agent === 'string' && link.agent.trim()) || 'worker',
      MAX_DISPLAY_NAME_CHARS
    )
    const titleText = typeof link.title === 'string' ? link.title.trim() : ''
    const latestText = typeof link.latest === 'string' ? link.latest.trim() : ''
    const reasonText = typeof link.reason === 'string' ? link.reason.trim() : ''
    const reportObj =
      link.report && typeof link.report === 'object' && !Array.isArray(link.report)
        ? (link.report as Record<string, unknown>)
        : null
    const reportSubject =
      typeof reportObj?.subject === 'string' ? reportObj.subject.trim() : ''

    const summaryCandidate = isPodStatusActive(status)
      ? titleText || latestText || reportSubject || '运行中'
      : reportSubject || titleText || latestText || reasonText || '已结束'
    const taskSummary = truncateSingleLine(summaryCandidate, MAX_WORKER_TASK_SUMMARY_CHARS)

    const startedAt = toEpochMs(link.startedAt, fallbackNowMs)
    const rawSettled = link.settledAt != null ? toEpochMs(link.settledAt, 0) : 0
    const settledAt = rawSettled > 0 ? rawSettled : null
    const hostId =
      typeof link.host === 'string' && link.host.trim() ? link.host.trim() : 'local'
    const rawPrRef =
      link.pr && typeof link.pr === 'object' && typeof link.pr.ref === 'string'
        ? link.pr.ref.trim()
        : ''
    const branch =
      rawPrRef && !rawPrRef.includes('#')
        ? truncateSingleLine(rawPrRef.replace(/^refs\/heads\//, ''), MAX_BRANCH_CHARS)
        : null

    pods.push({
      podId: ref ?? `dispatch:${i}`,
      status,
      agentName,
      branch,
      taskSummary,
      startedAt,
      ...(settledAt !== null ? { settledAt } : {}),
      ...(ref ? { dispatchRef: ref } : {}),
      terminalHandle: null,
      worktreeId: null,
      workspaceKind: 'worktree',
      hostId
    })
  }
  return pods
}

function extractItemDispatchRefs(rawItem: RawBotItem | null | undefined): string[] {
  if (!rawItem || !Array.isArray(rawItem.links)) {
    return []
  }
  const refs: string[] = []
  for (const link of rawItem.links) {
    if (!link || typeof link !== 'object' || link.kind !== 'dispatch') {
      continue
    }
    const cleanRef = normalizeDispatchRef(link.ref)
    if (cleanRef) {
      refs.push(cleanRef)
    }
  }
  return refs
}

function extractItemClaimedChildTaskKeys(rawItem: RawBotItem | null | undefined): string[] {
  if (!rawItem || !Array.isArray(rawItem.links)) {
    return []
  }
  const keys: string[] = []
  for (const link of rawItem.links) {
    if (!link || typeof link !== 'object' || link.kind !== 'dispatch') {
      continue
    }
    const titleTk = typeof link.title === 'string' ? extractTaskKey(link.title) : null
    if (titleTk) {
      keys.push(titleTk)
    }
    const rawPrRef =
      link.pr && typeof link.pr === 'object' && typeof link.pr.ref === 'string'
        ? link.pr.ref.trim()
        : ''
    const branchTk = rawPrRef ? extractBranchTaskKey(rawPrRef) : null
    if (branchTk) {
      keys.push(branchTk)
    }
  }
  return keys
}

function sortWorkerPodsChronologically(pods: WorkerPod[]): WorkerPod[] {
  return pods.sort((a, b) => {
    if (a.startedAt !== b.startedAt) {
      return a.startedAt - b.startedAt
    }
    const aSettled = a.settledAt ?? a.startedAt
    const bSettled = b.settledAt ?? b.startedAt
    if (aSettled !== bSettled) {
      return aSettled - bSettled
    }
    return a.podId.localeCompare(b.podId)
  })
}

function mergeNodeWorkerPods(
  livePods: readonly WorkerPod[],
  dispatchPods: readonly WorkerPod[]
): WorkerPod[] {
  if (dispatchPods.length === 0) {
    return sortWorkerPodsChronologically([...livePods])
  }
  const merged: WorkerPod[] = livePods.map((p) => ({ ...p }))
  const liveMetas = merged.map((lp, idx) => ({
    idx,
    active: isPodStatusActive(lp.status),
    ref: normalizeDispatchRef(lp.dispatchRef),
    taskKey:
      extractTaskKey(lp.taskSummary ?? '') ??
      (lp.branch ? extractBranchTaskKey(lp.branch) : null),
    agentLower: lp.agentName.toLowerCase()
  }))

  type ActiveDispatchCandidate = {
    dIdx: number
    dPod: WorkerPod
    ref: string | null
    taskKey: string | null
    agentLower: string
  }

  const activeDispatches: ActiveDispatchCandidate[] = []
  const inactiveDispatches: Array<{ dPod: WorkerPod; ref: string | null }> = []

  for (let dIdx = 0; dIdx < dispatchPods.length; dIdx++) {
    const dPod = dispatchPods[dIdx]
    const cleanRef = normalizeDispatchRef(dPod.dispatchRef)
    if (isPodStatusActive(dPod.status)) {
      activeDispatches.push({
        dIdx,
        dPod,
        ref: cleanRef,
        taskKey:
          extractTaskKey(dPod.taskSummary ?? '') ??
          (dPod.branch ? extractBranchTaskKey(dPod.branch) : null),
        agentLower: dPod.agentName.toLowerCase()
      })
    } else {
      inactiveDispatches.push({ dPod, ref: cleanRef })
    }
  }

  const claimedLiveIndices = new Set<number>()
  const matchedLiveByDIdx = new Map<number, number>()

  const hasRefConflict = (
    lp: (typeof liveMetas)[number],
    dp: ActiveDispatchCandidate
  ): boolean => Boolean(lp.ref && dp.ref && lp.ref !== dp.ref)

  const hasTaskConflict = (
    lp: (typeof liveMetas)[number],
    dp: ActiveDispatchCandidate
  ): boolean =>
    Boolean(lp.taskKey && dp.taskKey && !areTaskKeysSuffixCompatible(lp.taskKey, dp.taskKey))

  const tryPairPass = (
    predicate: (lp: (typeof liveMetas)[number], dp: ActiveDispatchCandidate) => boolean
  ): void => {
    for (const dp of activeDispatches) {
      if (matchedLiveByDIdx.has(dp.dIdx)) {
        continue
      }
      const found = liveMetas.find(
        (lp) => lp.active && !claimedLiveIndices.has(lp.idx) && predicate(lp, dp)
      )
      if (found) {
        claimedLiveIndices.add(found.idx)
        matchedLiveByDIdx.set(dp.dIdx, found.idx)
      }
    }
  }

  // Pass 1: Exact dispatchRef match across all active dispatches
  tryPairPass((lp, dp) => Boolean(dp.ref && lp.ref === dp.ref))

  // Pass 2a: Exact/suffix-compatible taskKey + compatible agentName without dispatchRef conflict
  tryPairPass(
    (lp, dp) =>
      Boolean(dp.taskKey && areTaskKeysSuffixCompatible(lp.taskKey, dp.taskKey)) &&
      !hasRefConflict(lp, dp) &&
      (lp.agentLower === dp.agentLower || dp.agentLower === 'worker' || lp.agentLower === 'worker')
  )

  // Pass 2b: Exact/suffix-compatible taskKey without dispatchRef conflict
  tryPairPass(
    (lp, dp) =>
      Boolean(dp.taskKey && areTaskKeysSuffixCompatible(lp.taskKey, dp.taskKey)) &&
      !hasRefConflict(lp, dp)
  )

  // Pass 3: Fuzzy same agentName ONLY when neither dispatchRef nor taskKey conflicts
  tryPairPass(
    (lp, dp) =>
      !hasRefConflict(lp, dp) &&
      !hasTaskConflict(lp, dp) &&
      lp.agentLower === dp.agentLower
  )

  // Pass 4: Fallback active pod ONLY when neither dispatchRef nor taskKey conflicts
  tryPairPass((lp, dp) => !hasRefConflict(lp, dp) && !hasTaskConflict(lp, dp))

  for (const dp of activeDispatches) {
    const liveIdx = matchedLiveByDIdx.get(dp.dIdx)
    if (liveIdx !== undefined) {
      const target = merged[liveIdx]
      if (!target.dispatchRef && dp.dPod.dispatchRef) {
        target.dispatchRef = dp.dPod.dispatchRef
      }
      if (!target.terminalHandle && dp.dPod.terminalHandle) {
        target.terminalHandle = dp.dPod.terminalHandle
      }
      if ((!target.taskSummary || target.taskSummary === '运行中') && dp.dPod.taskSummary) {
        target.taskSummary = dp.dPod.taskSummary
      }
    } else {
      merged.push(dp.dPod)
    }
  }

  for (const item of inactiveDispatches) {
    const alreadyExists =
      Boolean(item.ref) &&
      merged.some((lp) => normalizeDispatchRef(lp.dispatchRef) === item.ref)
    if (!alreadyExists) {
      merged.push(item.dPod)
    }
  }

  return sortWorkerPodsChronologically(merged)
}

function normalizeRawItemStatus(rawStatus: unknown): RelayNodeItemStatus | null {
  if (
    rawStatus === 'needs_you' ||
    rawStatus === 'in_progress' ||
    rawStatus === 'waiting' ||
    rawStatus === 'done' ||
    rawStatus === 'canceled'
  ) {
    return rawStatus
  }
  return null
}

function itemStageOrderRank(rawStatus: unknown): number {
  switch (rawStatus) {
    case 'done':
    case 'canceled':
      return 0
    case 'waiting':
      return 1
    case 'in_progress':
      return 2
    case 'needs_you':
      return 3
    default:
      return 1
  }
}

export function buildRelayChain(params: {
  currentBot: { id: string | null; name: string; server?: BotServerInfo | null }
  currentChatId: string | null
  isWaitingOwner: boolean
  isTailWorking?: boolean
  terminalStatus?: CompletedPipelineStatus | null
  askedAt?: number | null
  updatedAt: number
  events: readonly NormalizedDispatchEvent[]
  titleCandidates: readonly string[]
  botsByNameLower: ReadonlyMap<string, RawBotSummary>
  openChatIdsByBotId: ReadonlyMap<string, ReadonlySet<string>>
  fetchedChatsBotIds: ReadonlySet<string>
  currentSummary?: string | null
  currentAssignmentSummary?: string | null
  currentOutputMarkdown?: string | null
  currentWaitingNote?: string | null
  chatLookup?: ReadonlyMap<string, ChatLookupEntry>
  itemsByChatId?: ReadonlyMap<string, RawBotItem>
  itemsByBotTaskKey?: ReadonlyMap<string, RawBotItem>
  sharedOrOccupiedChatIds?: ReadonlySet<string>
  clusterItems?: readonly ClusterBoundItem[]
  currentRawItem?: RawBotItem | null
  taskKey?: string | null
  podRecords?: readonly WorktreePodRecord[]
  workingChatIds?: ReadonlySet<string>
  workingBotIds?: ReadonlySet<string>
  chatTriggerOrigins?: ReadonlyMap<string, ChatTriggerOrigin>
  seedTriggerKind?: 'owner' | 'automation' | 'system' | null
}): RelayNode[] {
  const hops: HopDraft[] = []
  const roundsByActor = new Map<string, number>()

  const applyMetaToHop = (
    hop: HopDraft,
    actorChatId: string | null,
    meta: {
      handedOffAt?: number | null
      handoffSummary?: string | null
      incomingSubject?: string | null
      outgoingMarkdown?: string | null
      links?: readonly InboxExternalLink[]
    }
  ): HopDraft => {
    if (!hop.chatId && actorChatId) {
      hop.chatId = actorChatId
    }
    if (meta.handedOffAt !== undefined && meta.handedOffAt !== null) {
      hop.handedOffAt = meta.handedOffAt
    }
    if (meta.handoffSummary) {
      hop.handoffSummary = meta.handoffSummary
    }
    if (meta.incomingSubject) {
      hop.incomingSubject = meta.incomingSubject
    }
    if (meta.outgoingMarkdown) {
      hop.outgoingMarkdown = meta.outgoingMarkdown
    }
    if (meta.links && meta.links.length > 0) {
      hop.links = mergeLinks(hop.links, meta.links)
    }
    return hop
  }

  const findLatestActorHopIdx = (actor: ActorRef): number => {
    for (let i = hops.length - 1; i >= 0; i--) {
      if (sameActor(hops[i], actor)) {
        return i
      }
    }
    return -1
  }

  const pushOrRefreshHop = (
    actor: ActorRef,
    meta: {
      handedOffAt?: number | null
      handoffSummary?: string | null
      incomingSubject?: string | null
      outgoingMarkdown?: string | null
      links?: readonly InboxExternalLink[]
    } = {}
  ): HopDraft => {
    const tail = hops[hops.length - 1]
    if (tail && sameActor(tail, actor)) {
      return applyMetaToHop(tail, actor.chatId, {
        ...meta,
        incomingSubject: meta.incomingSubject && !tail.incomingSubject ? meta.incomingSubject : undefined
      })
    }
    const actorServer = normalizeBotServer(actor.server)
    const actorKey = isOriginRoleKind(actor.roleKind)
      ? actor.roleKind
      : `bot:${getBotScopeKey(actor.botId ?? actor.displayName, actorServer)}`
    const round = (roundsByActor.get(actorKey) ?? 0) + 1
    roundsByActor.set(actorKey, round)
    const next: HopDraft = {
      roleKind: actor.roleKind,
      botId: actor.botId,
      displayName: truncateSingleLine(actor.displayName, MAX_DISPLAY_NAME_CHARS) || 'Bot',
      ...(actorServer ? { server: actorServer } : {}),
      round,
      chatId: actor.chatId,
      handedOffAt: meta.handedOffAt ?? null,
      handoffSummary: meta.handoffSummary ?? null,
      incomingSubject: meta.incomingSubject ?? null,
      outgoingMarkdown: meta.outgoingMarkdown ?? null,
      links: meta.links ? [...meta.links] : []
    }
    hops.push(next)
    return next
  }

  const currentBotServer = normalizeBotServer(params.currentBot.server)
  const currentActor: ActorRef = {
    roleKind: 'bot',
    botId: params.currentBot.id,
    displayName: params.currentBot.name,
    ...(currentBotServer ? { server: currentBotServer } : {}),
    chatId: params.currentChatId
  }

  for (const ev of params.events) {
    // Passive progress / worker completion messages update the sender in-place and never create cross-actor R2 jumps.
    if (ev.type === 'status' || ev.type === 'worker_done') {
      if (ev.fromActor) {
        const fromIdx = findLatestActorHopIdx(ev.fromActor)
        if (fromIdx >= 0) {
          applyMetaToHop(hops[fromIdx], ev.fromActor.chatId, {
            handedOffAt: ev.timestamp,
            handoffSummary: ev.summary,
            outgoingMarkdown: ev.bodyMarkdown ?? ev.summary,
            links: ev.links
          })
        }
      }
      continue
    }

    const isExplicitDispatch = ev.type === 'handoff' || ev.type === 'question'
    const isCrossActorDispatch =
      ev.fromActor !== null && ev.toActor !== null && !sameActor(ev.fromActor, ev.toActor)

    if ((isExplicitDispatch || isCrossActorDispatch) && ev.fromActor && ev.toActor) {
      const fromIdx = findLatestActorHopIdx(ev.fromActor)
      const toIdx = findLatestActorHopIdx(ev.toActor)

      // AC-04: Upstream sending supplementary note/question to an already-existing downstream node session
      // merges into existing nodes in-place without appending fake `上游 R2 -> 下级 R2` hops.
      if (
        fromIdx >= 0 &&
        toIdx >= 0 &&
        fromIdx < toIdx &&
        (!ev.toActor.chatId || !hops[toIdx].chatId || ev.toActor.chatId === hops[toIdx].chatId)
      ) {
        applyMetaToHop(hops[fromIdx], ev.fromActor.chatId, {
          handedOffAt: ev.timestamp,
          handoffSummary: ev.summary,
          outgoingMarkdown: ev.bodyMarkdown ?? ev.summary,
          links: ev.links
        })
        applyMetaToHop(hops[toIdx], ev.toActor.chatId, {
          incomingSubject: ev.subject ?? ev.summary,
          links: ev.links
        })
        continue
      }

      // If an earlier upstream coordinator dispatches a brand-new downstream stage (`toIdx === -1`)
      // without having been rejected back to, refresh the coordinator hop in-place rather than inventing `上游 R2`.
      if (fromIdx >= 0 && fromIdx < hops.length - 1 && toIdx === -1) {
        applyMetaToHop(hops[fromIdx], ev.fromActor.chatId, {
          handedOffAt: ev.timestamp,
          handoffSummary: ev.summary,
          outgoingMarkdown: ev.bodyMarkdown ?? ev.summary,
          links: ev.links
        })
        pushOrRefreshHop(ev.toActor, {
          handedOffAt: ev.timestamp,
          incomingSubject: ev.subject ?? ev.summary
        })
        continue
      }

      pushOrRefreshHop(ev.fromActor, {
        handedOffAt: ev.timestamp,
        handoffSummary: ev.summary,
        outgoingMarkdown: ev.bodyMarkdown ?? ev.summary,
        links: ev.links
      })
      pushOrRefreshHop(ev.toActor, {
        handedOffAt: ev.timestamp,
        incomingSubject: ev.subject ?? ev.summary
      })
      continue
    }

    if (isExplicitDispatch && ev.fromActor && !ev.toActor) {
      if (hops.length > 0 || !sameActor(ev.fromActor, currentActor)) {
        const fromIdx = findLatestActorHopIdx(ev.fromActor)
        if (fromIdx >= 0 && fromIdx < hops.length - 1) {
          applyMetaToHop(hops[fromIdx], ev.fromActor.chatId, {
            handedOffAt: ev.timestamp,
            handoffSummary: ev.summary,
            outgoingMarkdown: ev.bodyMarkdown ?? ev.summary,
            links: ev.links
          })
        } else {
          pushOrRefreshHop(ev.fromActor, {
            handedOffAt: ev.timestamp,
            handoffSummary: ev.summary,
            outgoingMarkdown: ev.bodyMarkdown ?? ev.summary,
            links: ev.links
          })
        }
      }
      continue
    }

    if (ev.fromActor) {
      const fromIdx = findLatestActorHopIdx(ev.fromActor)
      if (fromIdx >= 0) {
        applyMetaToHop(hops[fromIdx], ev.fromActor.chatId, {
          handedOffAt: ev.timestamp,
          handoffSummary: ev.summary,
          outgoingMarkdown: ev.bodyMarkdown ?? ev.summary,
          links: ev.links
        })
      }
    }
  }

  const sortedClusterItems = params.clusterItems
    ? [...params.clusterItems].sort((a, b) => {
        const stageDiff = itemStageOrderRank(a.rawItem.status) - itemStageOrderRank(b.rawItem.status)
        if (stageDiff !== 0) {
          return stageDiff
        }
        const numA = typeof a.rawItem.number === 'number' && Number.isFinite(a.rawItem.number) ? a.rawItem.number : Infinity
        const numB = typeof b.rawItem.number === 'number' && Number.isFinite(b.rawItem.number) ? b.rawItem.number : Infinity
        if (numA !== numB) {
          return numA - numB
        }
        const createdA = toEpochMs(a.rawItem.createdAt, toEpochMs(a.rawItem.updatedAt, 0))
        const createdB = toEpochMs(b.rawItem.createdAt, toEpochMs(b.rawItem.updatedAt, 0))
        if (createdA !== createdB) {
          return createdA - createdB
        }
        return a.bot.id.localeCompare(b.bot.id)
      })
    : []

  const hasExplicitOwnerEvent =
    hops.some((h) => h.roleKind === 'owner') ||
    params.events.some(
      (ev) => ev.fromActor?.roleKind === 'owner' || ev.toActor?.roleKind === 'owner'
    )

  let resolvedNonOwnerOrigin: {
    roleKind: 'automation' | 'system'
    summary: string | null
    handedOffAt: number | null
    links: readonly InboxExternalLink[]
  } | null = null

  if (!hasExplicitOwnerEvent) {
    const entryChatId =
      hops.length > 0 && hops[0].roleKind === 'bot'
        ? (hops[0].chatId ?? params.currentChatId)
        : (sortedClusterItems[0]?.chatId ?? params.currentChatId)
    const entryIsHome = isChatHome(
      entryChatId,
      params.currentRawItem?.chat?.kind,
      params.chatLookup
    )

    const chatOrigin =
      (entryChatId && params.chatTriggerOrigins?.get(entryChatId)) ||
      (entryChatId && detectRawChatTriggerOrigin(params.chatLookup?.get(entryChatId)?.chat)) ||
      (params.currentChatId &&
        params.currentChatId !== entryChatId &&
        hops.length === 0 &&
        params.chatTriggerOrigins?.get(params.currentChatId)) ||
      null

    const itemTriggerKind = detectRawItemTriggerKind(params.currentRawItem)
    const clusterEntryOrigin =
      !chatOrigin && !itemTriggerKind && sortedClusterItems.length > 0
        ? (() => {
            const firstCi = sortedClusterItems[0]
            if (firstCi.isHome) return { roleKind: 'owner' as const }
            if (firstCi.chatId && params.chatTriggerOrigins?.get(firstCi.chatId)) {
              return params.chatTriggerOrigins.get(firstCi.chatId)!
            }
            if (firstCi.chatId && params.chatLookup?.get(firstCi.chatId)?.chat) {
              const co = detectRawChatTriggerOrigin(params.chatLookup.get(firstCi.chatId)!.chat)
              if (co) return co
            }
            const ik = detectRawItemTriggerKind(firstCi.rawItem)
            return ik ? { roleKind: ik } : null
          })()
        : null

    const authoritativeKind =
      chatOrigin?.roleKind ??
      itemTriggerKind ??
      clusterEntryOrigin?.roleKind ??
      params.seedTriggerKind ??
      null

    // Short-circuit immediately when SQLite / session metadata confirms human `owner` or Home Chat
    const isConfirmedHumanOrigin = entryIsHome || authoritativeKind === 'owner'

    if (!isConfirmedHumanOrigin) {
      // Only the very first entry-hop initiation event (`params.events[0]`) targeting `entryChatId`
      // may act as an event-level trigger; mid-run or downstream-hop notifications must NEVER rewrite 1st hop.
      const firstEv = params.events.length > 0 ? params.events[0] : null
      const firstEvTargetChatId = firstEv ? (firstEv.toChatId ?? firstEv.toActor?.chatId ?? null) : null
      const firstEvMatchesEntryHop = Boolean(
        firstEv?.triggerOrigin &&
          ((entryChatId && firstEvTargetChatId === entryChatId) ||
            (!entryChatId && hops.length === 0))
      )
      const triggerEv = firstEvMatchesEntryHop ? firstEv : null

      if (chatOrigin && (chatOrigin.roleKind === 'automation' || chatOrigin.roleKind === 'system')) {
        resolvedNonOwnerOrigin = {
          roleKind: chatOrigin.roleKind,
          summary: chatOrigin.summary ?? triggerEv?.summary ?? null,
          handedOffAt: triggerEv?.timestamp ?? null,
          links: triggerEv?.links ?? []
        }
      } else if (itemTriggerKind === 'automation' || itemTriggerKind === 'system') {
        resolvedNonOwnerOrigin = {
          roleKind: itemTriggerKind,
          summary: triggerEv?.summary ?? null,
          handedOffAt: triggerEv?.timestamp ?? null,
          links: triggerEv?.links ?? []
        }
      } else if (
        clusterEntryOrigin &&
        (clusterEntryOrigin.roleKind === 'automation' || clusterEntryOrigin.roleKind === 'system')
      ) {
        resolvedNonOwnerOrigin = {
          roleKind: clusterEntryOrigin.roleKind,
          summary: clusterEntryOrigin.summary ?? triggerEv?.summary ?? null,
          handedOffAt: triggerEv?.timestamp ?? null,
          links: triggerEv?.links ?? []
        }
      } else if (params.seedTriggerKind === 'automation' || params.seedTriggerKind === 'system') {
        resolvedNonOwnerOrigin = {
          roleKind: params.seedTriggerKind,
          summary: triggerEv?.summary ?? null,
          handedOffAt: triggerEv?.timestamp ?? null,
          links: triggerEv?.links ?? []
        }
      } else if (
        triggerEv?.triggerOrigin &&
        (triggerEv.triggerOrigin.roleKind === 'automation' ||
          triggerEv.triggerOrigin.roleKind === 'system')
      ) {
        resolvedNonOwnerOrigin = {
          roleKind: triggerEv.triggerOrigin.roleKind,
          summary: triggerEv.triggerOrigin.summary ?? triggerEv.summary ?? null,
          handedOffAt: triggerEv.timestamp,
          links: triggerEv.links
        }
      }
    }
  }

  if (hops.length === 0) {
    let originBot: RawBotSummary | null = null
    const clusterBotIds = new Set(sortedClusterItems.map((ci) => ci.bot.id))
    for (const candidate of params.titleCandidates) {
      if (!candidate) {
        continue
      }
      const parsed = parseTitleBotPrefix(candidate, params.botsByNameLower)
      if (parsed.bot && parsed.bot.id !== params.currentBot.id && !clusterBotIds.has(parsed.bot.id)) {
        originBot = parsed.bot
        break
      }
    }
    if (resolvedNonOwnerOrigin) {
      pushOrRefreshHop(
        {
          roleKind: resolvedNonOwnerOrigin.roleKind,
          botId: null,
          displayName: formatTriggerDisplayName(resolvedNonOwnerOrigin.roleKind),
          chatId: null
        },
        {
          handedOffAt: resolvedNonOwnerOrigin.handedOffAt,
          handoffSummary: resolvedNonOwnerOrigin.summary,
          outgoingMarkdown: resolvedNonOwnerOrigin.summary,
          links: resolvedNonOwnerOrigin.links
        }
      )
      if (originBot) {
        const originServer = normalizeBotServer(originBot.server)
        pushOrRefreshHop({
          roleKind: 'bot',
          botId: originBot.id,
          displayName: originBot.name,
          ...(originServer ? { server: originServer } : {}),
          chatId: null
        })
      }
    } else if (originBot) {
      const originServer = normalizeBotServer(originBot.server)
      pushOrRefreshHop({
        roleKind: 'bot',
        botId: originBot.id,
        displayName: originBot.name,
        ...(originServer ? { server: originServer } : {}),
        chatId: null
      })
    } else {
      pushOrRefreshHop({
        roleKind: 'owner',
        botId: null,
        displayName: '你',
        chatId: null
      })
    }
  } else if (!isOriginRoleKind(hops[0].roleKind) && resolvedNonOwnerOrigin) {
    roundsByActor.set(resolvedNonOwnerOrigin.roleKind, 1)
    hops.unshift({
      roleKind: resolvedNonOwnerOrigin.roleKind,
      botId: null,
      displayName: formatTriggerDisplayName(resolvedNonOwnerOrigin.roleKind),
      round: 1,
      chatId: null,
      handedOffAt: resolvedNonOwnerOrigin.handedOffAt ?? hops[0].handedOffAt,
      handoffSummary: resolvedNonOwnerOrigin.summary,
      incomingSubject: null,
      outgoingMarkdown: resolvedNonOwnerOrigin.summary,
      links: [...resolvedNonOwnerOrigin.links]
    })
  }

  for (const ci of sortedClusterItems) {
    const ciServer = normalizeBotServer(ci.bot.server)
    const actor: ActorRef = {
      roleKind: 'bot',
      botId: ci.bot.id,
      displayName: ci.bot.name,
      ...(ciServer ? { server: ciServer } : {}),
      chatId: ci.isHome ? null : ci.chatId
    }
    const existingIdx = findLatestActorHopIdx(actor)
    if (existingIdx >= 0) {
      if (!hops[existingIdx].chatId && actor.chatId) {
        hops[existingIdx].chatId = actor.chatId
      }
      if (hops[existingIdx].handedOffAt === null) {
        hops[existingIdx].handedOffAt = toEpochMs(
          ci.rawItem.updatedAt,
          toEpochMs(ci.rawItem.createdAt, params.updatedAt)
        )
      }
    } else {
      pushOrRefreshHop(actor, {
        handedOffAt: toEpochMs(
          ci.rawItem.updatedAt,
          toEpochMs(ci.rawItem.createdAt, params.updatedAt)
        ),
        handoffSummary:
          typeof ci.rawItem.title === 'string' && ci.rawItem.title.trim()
            ? truncateSingleLine(
                cleanPipelineTitle(ci.rawItem.title.trim(), params.taskKey ?? null, params.botsByNameLower),
                MAX_HANDOFF_SUMMARY_CHARS
              )
            : null
      })
    }
  }

  const existingCurrentIdx = findLatestActorHopIdx(currentActor)
  const currentHandedAt = params.isWaitingOwner
    ? (params.askedAt ?? params.updatedAt)
    : params.updatedAt
  if (existingCurrentIdx >= 0) {
    const target = hops[existingCurrentIdx]
    if (!target.chatId && currentActor.chatId) {
      target.chatId = currentActor.chatId
    }
    if (params.currentRawItem || target.handedOffAt === null || existingCurrentIdx === hops.length - 1) {
      target.handedOffAt = currentHandedAt
    }
    if (
      params.currentSummary &&
      (params.currentRawItem || !target.handoffSummary || existingCurrentIdx === hops.length - 1)
    ) {
      target.handoffSummary = params.currentSummary
    }
  } else {
    pushOrRefreshHop(currentActor, {
      handedOffAt: currentHandedAt,
      handoffSummary: params.currentSummary ?? null
    })
  }

  const latestHopIdxByBotId = new Map<string, number>()
  const latestHopIdxByChatId = new Map<string, number>()
  for (let i = 0; i < hops.length; i++) {
    const hBotId = hops[i].botId
    if (hBotId) {
      latestHopIdxByBotId.set(getBotScopeKey(hBotId, hops[i].server), i)
    }
    const hChat = hops[i].chatId
    if (hChat) {
      latestHopIdxByChatId.set(hChat, i)
    }
  }

  // Bind each hop's own RawBotItem independently (AC-02)
  const boundItemByHopIdx = new Map<number, RawBotItem>()
  const reusedSharedChatHopIdxs = new Set<number>()
  const clusterItemsByChatId = new Map<string, RawBotItem>()
  const clusterItemsByBotId = new Map<string, RawBotItem>()
  for (const ci of sortedClusterItems) {
    if (ci.chatId && !ci.isHome) {
      clusterItemsByChatId.set(ci.chatId, ci.rawItem)
    }
    clusterItemsByBotId.set(getBotScopeKey(ci.bot.id, ci.bot.server), ci.rawItem)
  }
  if (params.currentRawItem) {
    const hopChatEntry =
      params.currentChatId && params.chatLookup
        ? params.chatLookup.get(params.currentChatId)?.chat
        : undefined
    const isCurrentChatHome = Boolean(
      hopChatEntry?.home === true || params.currentRawItem.chat?.kind === 'home'
    )
    if (params.currentChatId && !isCurrentChatHome) {
      clusterItemsByChatId.set(params.currentChatId, params.currentRawItem)
    }
    if (params.currentBot.id) {
      clusterItemsByBotId.set(
        getBotScopeKey(params.currentBot.id, params.currentBot.server),
        params.currentRawItem
      )
    }
  }

  const isPodLinkedToRawItem = (rawItem: RawBotItem): boolean => {
    const rUid = typeof rawItem.uid === 'string' ? rawItem.uid.trim() : ''
    const rNum = typeof rawItem.number === 'number' && Number.isFinite(rawItem.number) ? rawItem.number : null
    for (const rec of params.podRecords ?? []) {
      if (rUid && rec.linkedItemUids.includes(rUid)) {
        return true
      }
      if (
        rNum !== null &&
        ((rec.explicitItemNumbers ?? []).includes(rNum) || rec.linkedItemNumbers.includes(rNum))
      ) {
        return true
      }
    }
    return false
  }

  const canBindFallbackChatItem = (rawItem: RawBotItem): boolean => {
    if (!params.taskKey) {
      return true
    }
    const rawTitle = typeof rawItem.title === 'string' ? rawItem.title.trim() : ''
    const itemTk = extractTaskKey(rawTitle)
    if (itemTk && itemTk !== params.taskKey) {
      return false
    }
    if (hasForeignTaskReferenceOnly(rawTitle, params.taskKey)) {
      return false
    }
    if (
      !params.terminalStatus &&
      (rawItem.status === 'done' || rawItem.status === 'canceled') &&
      itemTk !== params.taskKey &&
      !isPodLinkedToRawItem(rawItem)
    ) {
      return false
    }
    return true
  }

  for (let idx = 0; idx < hops.length; idx++) {
    const hop = hops[idx]
    if (hop.roleKind !== 'bot') {
      continue
    }
    const hopScopeKey = hop.botId ? getBotScopeKey(hop.botId, hop.server) : ''
    const isLatestForBot = !hop.botId || latestHopIdxByBotId.get(hopScopeKey) === idx
    let hopItem: RawBotItem | undefined
    let rejectedForeignChatItem = false
    if (hop.chatId) {
      const directClusterItem = clusterItemsByChatId.get(hop.chatId)
      if (directClusterItem) {
        hopItem = directClusterItem
      } else if (params.itemsByChatId) {
        const fallbackItem = params.itemsByChatId.get(hop.chatId)
        if (fallbackItem) {
          if (canBindFallbackChatItem(fallbackItem)) {
            hopItem = fallbackItem
          } else {
            rejectedForeignChatItem = true
          }
        }
      }
      // If a Bot reused the same chatId across R1 -> R2, attach its active open item only to its latest round
      if (
        hopItem &&
        !isLatestForBot &&
        hopItem.status !== 'done' &&
        hopItem.status !== 'canceled'
      ) {
        hopItem = undefined
      }
    }
    if (!hopItem && isLatestForBot && hop.botId) {
      hopItem =
        clusterItemsByBotId.get(hopScopeKey) ??
        (params.taskKey && params.itemsByBotTaskKey
          ? params.itemsByBotTaskKey.get(`${hopScopeKey}::${params.taskKey}`)
          : undefined)
    }
    if (hopItem) {
      boundItemByHopIdx.set(idx, hopItem)
    } else if (hop.chatId) {
      const hopChatEntry = params.chatLookup?.get(hop.chatId)?.chat
      const hopChatTitle =
        hopChatEntry?.home !== true && typeof hopChatEntry?.title === 'string'
          ? hopChatEntry.title.trim()
          : ''
      const hopChatTk = extractTaskKey(hopChatTitle)
      if (
        rejectedForeignChatItem ||
        Boolean(params.sharedOrOccupiedChatIds?.has(hop.chatId)) ||
        (params.taskKey &&
          ((hopChatTk && hopChatTk !== params.taskKey) ||
            hasForeignTaskReferenceOnly(hopChatTitle, params.taskKey)))
      ) {
        reusedSharedChatHopIdxs.add(idx)
      }
    }
  }

  const podsByHopIdx = new Map<number, WorkerPod[]>()
  const podLinksByHopIdx = new Map<number, InboxExternalLink[]>()
  for (const rec of params.podRecords ?? []) {
    const isLocalPod = !rec.pod.hostId || rec.pod.hostId === 'local'
    const recScopeKey = rec.botId
      ? getBotScopeKey(rec.botId, isLocalPod ? null : rec.pod.hostId)
      : null
    let targetIdx = -1
    if (rec.linkedItemNumbers.length > 0 || rec.linkedItemUids.length > 0) {
      for (let i = hops.length - 1; i >= 0; i--) {
        const bItem = boundItemByHopIdx.get(i)
        if (!bItem) {
          continue
        }
        const hopIsRemote = Boolean(normalizeBotServer(hops[i].server))
        const bNum = typeof bItem.number === 'number' ? bItem.number : null
        const bUid = typeof bItem.uid === 'string' ? bItem.uid.trim() : ''
        const canMatchLocalNum = !isLocalPod || !hopIsRemote
        if (
          (bUid && rec.linkedItemUids.includes(bUid)) ||
          (canMatchLocalNum && bNum !== null && rec.linkedItemNumbers.includes(bNum))
        ) {
          targetIdx = i
          break
        }
      }
    }
    const hasExplicitRecItemBinding =
      rec.linkedItemNumbers.length > 0 || rec.linkedItemUids.length > 0
    const isHopBoundToConflictingItem = (hopIdx: number): boolean => {
      if (!hasExplicitRecItemBinding) {
        return false
      }
      const bItem = boundItemByHopIdx.get(hopIdx)
      if (!bItem) {
        return false
      }
      const hopIsRemote = Boolean(normalizeBotServer(hops[hopIdx].server))
      const bNum = typeof bItem.number === 'number' ? bItem.number : null
      const bUid = typeof bItem.uid === 'string' ? bItem.uid.trim() : ''
      const matchesNum =
        (!isLocalPod || !hopIsRemote) && bNum !== null && rec.linkedItemNumbers.includes(bNum)
      const matchesUid = Boolean(bUid && rec.linkedItemUids.includes(bUid))
      return !matchesNum && !matchesUid
    }
    if (targetIdx < 0 && (rec.parentChatId || rec.agentChatId)) {
      for (let i = hops.length - 1; i >= 0; i--) {
        const hChat = hops[i].chatId
        if (
          hChat &&
          (hChat === rec.parentChatId || hChat === rec.agentChatId) &&
          !isHopBoundToConflictingItem(i)
        ) {
          targetIdx = i
          break
        }
      }
    }
    if (targetIdx < 0 && recScopeKey) {
      for (let i = hops.length - 1; i >= 0; i--) {
        const hopBotId = hops[i].botId
        const hopScope = hopBotId ? getBotScopeKey(hopBotId, hops[i].server) : null
        if (hopScope === recScopeKey && !isHopBoundToConflictingItem(i)) {
          targetIdx = i
          break
        }
      }
    }
    if (targetIdx < 0) {
      for (let i = hops.length - 1; i >= 0; i--) {
        const hopIsRemote = Boolean(normalizeBotServer(hops[i].server))
        if (
          hops[i].roleKind === 'bot' &&
          (!isLocalPod || !hopIsRemote) &&
          !isHopBoundToConflictingItem(i)
        ) {
          targetIdx = i
          break
        }
      }
    }
    if (targetIdx >= 0) {
      const list = podsByHopIdx.get(targetIdx) ?? []
      list.push(rec.pod)
      podsByHopIdx.set(targetIdx, list)
      if (rec.externalLinks && rec.externalLinks.length > 0) {
        const prevLinks = podLinksByHopIdx.get(targetIdx) ?? []
        podLinksByHopIdx.set(targetIdx, mergeLinks(prevLinks, rec.externalLinks))
      }
    }
  }

  const nodes: RelayNode[] = hops.map((hop, idx) => {
    const isLastHop = idx === hops.length - 1
    const hopScopeKey = hop.botId ? getBotScopeKey(hop.botId, hop.server) : ''
    const isLatestForBot =
      hop.roleKind !== 'bot' || !hop.botId || latestHopIdxByBotId.get(hopScopeKey) === idx
    let chatAvailable = false
    if (hop.roleKind === 'bot' && hop.botId && hop.chatId) {
      const hasScopedChats = params.fetchedChatsBotIds.has(hopScopeKey)
      const hasLegacyChats = !hop.server && params.fetchedChatsBotIds.has(hop.botId)
      if (hasScopedChats || hasLegacyChats) {
        const openSet = hasScopedChats
          ? params.openChatIdsByBotId.get(hopScopeKey)
          : params.openChatIdsByBotId.get(hop.botId)
        chatAvailable = openSet?.has(hop.chatId) ?? false
      } else {
        chatAvailable = Boolean(params.currentChatId && hop.chatId === params.currentChatId)
      }
    }

    const hopItem = boundItemByHopIdx.get(idx)
    const itemNumber =
      typeof hopItem?.number === 'number' && Number.isFinite(hopItem.number)
        ? hopItem.number
        : null
    const itemStatus = normalizeRawItemStatus(hopItem?.status)

    const liveHopPods = podsByHopIdx.get(idx) ?? []
    const dispatchHopPods = isLatestForBot
      ? extractDispatchPodsFromItem(hopItem, params.updatedAt)
      : []
    const hopPods = mergeNodeWorkerPods(liveHopPods, dispatchHopPods)

    const hasRunningPod = hopPods.some((p) => p.status === 'running')
    const isLatestHopForChat = Boolean(hop.chatId && latestHopIdxByChatId.get(hop.chatId) === idx)
    const currentBotScopeKey = params.currentBot.id
      ? getBotScopeKey(params.currentBot.id, params.currentBot.server)
      : ''
    const isCurrentBotLatestHop = Boolean(
      hop.roleKind === 'bot' &&
        isLatestForBot &&
        (params.currentBot.id ? hopScopeKey === currentBotScopeKey : !hop.botId && isLastHop)
    )
    const hasWorkingSession = Boolean(
      hop.roleKind === 'bot' &&
        isLatestForBot &&
        ((isLatestHopForChat && hop.chatId && params.workingChatIds?.has(hop.chatId)) ||
          (hop.botId &&
            (params.workingBotIds?.has(hopScopeKey) ||
              (!hop.server && params.workingBotIds?.has(hop.botId)))))
    )

    let visualState: RelayNodeVisualState
    if (isOriginRoleKind(hop.roleKind)) {
      visualState = 'completed'
    } else if (params.terminalStatus === 'done') {
      visualState = itemStatus === 'canceled' ? 'canceled' : 'completed'
    } else if (params.terminalStatus === 'canceled') {
      visualState = isLastHop || itemStatus === 'canceled' ? 'canceled' : 'completed'
    } else if (!isLatestForBot) {
      visualState = 'completed'
    } else if (
      itemStatus === 'needs_you' ||
      (params.isWaitingOwner && isCurrentBotLatestHop && !hopItem)
    ) {
      visualState = 'waiting_owner'
    } else if (
      hasRunningPod ||
      (hasWorkingSession && itemStatus !== 'done' && itemStatus !== 'canceled') ||
      (isLastHop && params.isTailWorking && itemStatus !== 'waiting' && itemStatus !== 'done' && itemStatus !== 'canceled')
    ) {
      visualState = 'working'
    } else if (itemStatus === 'waiting') {
      visualState = 'waiting'
    } else if (itemStatus === 'done') {
      visualState = 'completed'
    } else if (itemStatus === 'canceled') {
      visualState = 'canceled'
    } else if (isLastHop) {
      visualState = 'waiting'
    } else {
      visualState = 'completed'
    }

    const hopChat =
      hop.chatId && params.chatLookup ? params.chatLookup.get(hop.chatId)?.chat : undefined
    const isHomeNode = Boolean(hopChat?.home === true || hopItem?.chat?.kind === 'home')
    const hopChatRawTitleForCheck =
      hopChat?.home !== true && typeof hopChat?.title === 'string' ? hopChat.title.trim() : ''
    const hopChatTitleTk = extractTaskKey(hopChatRawTitleForCheck)
    const hasForeignChatTitle = Boolean(
      params.taskKey &&
        ((hopChatTitleTk && hopChatTitleTk !== params.taskKey) ||
          hasForeignTaskReferenceOnly(hopChatRawTitleForCheck, params.taskKey))
    )
    const isCrossTaskReusedChat =
      !isHomeNode && (reusedSharedChatHopIdxs.has(idx) || hasForeignChatTitle)
    const canKeepSharedChatText = (txt: string | null | undefined): boolean => {
      if (!txt || !txt.trim()) {
        return false
      }
      if (!params.taskKey) {
        return true
      }
      if (hasForeignTaskReferenceOnly(txt, params.taskKey)) {
        return false
      }
      if (isCrossTaskReusedChat) {
        return containsTokenBounded(txt.toUpperCase(), params.taskKey.toUpperCase())
      }
      return true
    }

    const rawItemTitle =
      typeof hopItem?.title === 'string' && hopItem.title.trim() ? hopItem.title.trim() : ''
    const cleanItemTitle = rawItemTitle
      ? cleanPipelineTitle(rawItemTitle, params.taskKey ?? null, params.botsByNameLower)
      : ''
    const candidateChatTitle =
      hopChat?.home !== true && typeof hopChat?.title === 'string' && hopChat.title.trim()
        ? hopChat.title.trim()
        : ''
    const rawChatTitle = canKeepSharedChatText(candidateChatTitle) ? candidateChatTitle : ''
    const cleanChatTitle = rawChatTitle
      ? cleanPipelineTitle(rawChatTitle, params.taskKey ?? null, params.botsByNameLower)
      : ''
    const rawLastAskedText = cleanSystemPromptText(hopChat?.lastAsked)
    const lastAsked =
      rawLastAskedText && canKeepSharedChatText(rawLastAskedText)
        ? truncateSingleLine(rawLastAskedText, MAX_HANDOFF_SUMMARY_CHARS)
        : ''

    let assignmentSummary: string | null = null
    if (isOriginRoleKind(hop.roleKind)) {
      assignmentSummary = hop.handoffSummary || defaultTriggerAssignmentSummary(hop.roleKind)
    } else if (isCurrentBotLatestHop && params.currentAssignmentSummary && !cleanItemTitle) {
      assignmentSummary = params.currentAssignmentSummary
    } else {
      const safeIncomingSubject =
        hop.incomingSubject && !hasForeignTaskReferenceOnly(hop.incomingSubject, params.taskKey)
          ? hop.incomingSubject
          : null
      assignmentSummary =
        cleanItemTitle ||
        (isCurrentBotLatestHop ? params.currentAssignmentSummary ?? null : null) ||
        safeIncomingSubject ||
        cleanChatTitle ||
        lastAsked ||
        null
    }

    const rawChatLastSaid =
      typeof hopChat?.lastSaid === 'string' && hopChat.lastSaid.trim()
        ? hopChat.lastSaid.trim()
        : null
    const chatLastSaid = canKeepSharedChatText(rawChatLastSaid) ? rawChatLastSaid : null
    const itemCloseNote =
      typeof hopItem?.closeNote === 'string' && hopItem.closeNote.trim()
        ? hopItem.closeNote.trim()
        : null

    let outputMarkdown: string | null = null
    if (isOriginRoleKind(hop.roleKind)) {
      outputMarkdown = hop.outgoingMarkdown || hop.handoffSummary || null
    } else if (visualState === 'waiting_owner' && isCurrentBotLatestHop) {
      outputMarkdown =
        params.currentOutputMarkdown || chatLastSaid || itemCloseNote || hop.outgoingMarkdown || null
    } else {
      const preferCloseNote =
        Boolean(itemCloseNote) &&
        (!chatLastSaid ||
          (params.terminalStatus != null && itemCloseNote!.length >= chatLastSaid.length))
      outputMarkdown =
        (preferCloseNote ? itemCloseNote : chatLastSaid) ||
        itemCloseNote ||
        chatLastSaid ||
        (isCurrentBotLatestHop ? params.currentOutputMarkdown ?? null : null) ||
        hop.outgoingMarkdown ||
        hopPods[0]?.taskSummary ||
        hop.handoffSummary ||
        null
    }

    const waitingNote =
      visualState === 'waiting'
        ? extractRawWaitText(hopItem?.wait) ??
          (isCurrentBotLatestHop ? params.currentWaitingNote ?? null : null)
        : null

    const podHopLinks = podLinksByHopIdx.get(idx) ?? []
    const safeEventLinks = params.taskKey
      ? hop.links.filter((l) => !hasForeignTaskReferenceOnly(l.label, params.taskKey))
      : hop.links
    const itemLinks = hopItem ? extractExternalLinks(hopItem.links, [itemCloseNote ?? '']) : []
    const mergedHopLinks = mergeLinks(
      podHopLinks,
      mergeLinks(
        safeEventLinks,
        mergeLinks(itemLinks, extractExternalLinks(undefined, [outputMarkdown ?? '']))
      )
    )

    const delegatedFrom = idx > 0 ? hops[idx - 1].displayName : null
    const delegatedTo = idx < hops.length - 1 ? hops[idx + 1].displayName : null

    const hopServer = normalizeBotServer(hop.server)

    return {
      nodeId: `${isOriginRoleKind(hop.roleKind) ? 'origin' : (hop.botId ?? 'worker')}:${idx}`,
      roleKind: hop.roleKind,
      botId: hop.botId,
      displayName: hop.displayName,
      ...(hopServer ? { server: hopServer } : {}),
      visualState,
      round: hop.round,
      chatId: hop.chatId,
      ...(hop.chatId ? { isHomeChat: isHomeNode } : {}),
      chatAvailable,
      handedOffAt: hop.handedOffAt,
      handoffSummary: hop.handoffSummary,
      links: mergedHopLinks,
      assignmentSummary,
      outputMarkdown,
      waitingNote,
      workerPods: hopPods,
      itemNumber,
      itemStatus,
      delegatedFrom,
      delegatedTo
    }
  })

  return nodes
}

function isChatHome(
  chatId: string | null,
  rawChatKind: unknown,
  chatLookup?: ReadonlyMap<string, ChatLookupEntry>
): boolean {
  if (rawChatKind === 'home') {
    return true
  }
  if (!chatId) {
    return false
  }
  return chatLookup?.get(chatId)?.chat.home === true
}

function collectChainEvents(params: {
  taskKey: string | null
  seedChatIds?: ReadonlySet<string>
  seedRepoKeys?: ReadonlySet<string>
  chatId: string | null
  isHomeChat?: boolean
  allEvents: readonly NormalizedDispatchEvent[]
  chatLookup: ReadonlyMap<string, ChatLookupEntry>
  chatTaskKeyByChatId?: ReadonlyMap<string, string>
  eventRepoKeys?: WeakMap<NormalizedDispatchEvent, ReadonlySet<string>>
  chatRepoKeysByChatId?: ReadonlyMap<string, ReadonlySet<string>>
}): { events: NormalizedDispatchEvent[]; discoveredTaskKey: string | null } {
  let resolvedTaskKey = params.taskKey
  let resolvedThreadId: string | null = null
  const activeRepoKeys = new Set<string>(params.seedRepoKeys ?? [])
  const hasEventRepoConflict = (
    ev: NormalizedDispatchEvent,
    evFromChatId: string | null,
    evToChatId: string | null
  ): boolean => {
    if (activeRepoKeys.size === 0) return false
    const evRepos = params.eventRepoKeys?.get(ev)
    if (evRepos && doRepoIdentitiesConflict(activeRepoKeys, evRepos)) {
      return true
    }
    const fromRepos =
      evFromChatId && params.chatLookup.get(evFromChatId)?.chat.home !== true
        ? params.chatRepoKeysByChatId?.get(evFromChatId)
        : undefined
    if (fromRepos && doRepoIdentitiesConflict(activeRepoKeys, fromRepos)) {
      return true
    }
    const toRepos =
      evToChatId && params.chatLookup.get(evToChatId)?.chat.home !== true
        ? params.chatRepoKeysByChatId?.get(evToChatId)
        : undefined
    if (toRepos && doRepoIdentitiesConflict(activeRepoKeys, toRepos)) {
      return true
    }
    return false
  }
  const targetIsHome =
    params.isHomeChat ?? Boolean(params.chatId && params.chatLookup.get(params.chatId)?.chat.home === true)
  const linkedChatIds = new Set<string>()
  if (params.chatId && !targetIsHome) {
    linkedChatIds.add(params.chatId)
  }
  if (params.seedChatIds) {
    for (const cid of params.seedChatIds) {
      if (cid && params.chatLookup.get(cid)?.chat.home !== true) {
        linkedChatIds.add(cid)
      }
    }
  }

  const resolveEventTaskKey = (
    ev: NormalizedDispatchEvent,
    evFromChatId: string | null,
    evToChatId: string | null
  ): {
    evTaskKey: string | null
    upstreamChatTaskKey: string | null
    targetChatTaskKey: string | null
  } => {
    const fromIsHome = Boolean(evFromChatId && params.chatLookup.get(evFromChatId)?.chat.home === true)
    const toIsHome = Boolean(evToChatId && params.chatLookup.get(evToChatId)?.chat.home === true)
    const upstreamChatTaskKey =
      !fromIsHome && evFromChatId ? params.chatTaskKeyByChatId?.get(evFromChatId) ?? null : null
    const targetChatTaskKey =
      !toIsHome && evToChatId ? params.chatTaskKeyByChatId?.get(evToChatId) ?? null : null
    const evTaskKey = ev.taskKey ?? upstreamChatTaskKey ?? targetChatTaskKey
    return { evTaskKey, upstreamChatTaskKey, targetChatTaskKey }
  }

  const hasConflictingTaskKey = (candidateKey: string | null): boolean => {
    if (!resolvedTaskKey || !candidateKey) {
      return false
    }
    return candidateKey !== resolvedTaskKey
  }

  const hasCrossNamespaceConflict = (a: string | null, b: string | null): boolean => {
    const nsA = extractTaskNamespace(a)
    const nsB = extractTaskNamespace(b)
    if (!nsA || !nsB) {
      return false
    }
    return nsA !== nsB
  }

  for (let pass = 0; pass < 6; pass++) {
    let grew = false
    for (const ev of params.allEvents) {
      const evToChatId = ev.toChatId ?? ev.toActor?.chatId ?? null
      const evFromChatId = ev.fromChatId ?? ev.fromActor?.chatId ?? null
      const { evTaskKey, upstreamChatTaskKey, targetChatTaskKey } = resolveEventTaskKey(
        ev,
        evFromChatId,
        evToChatId
      )

      if (
        hasConflictingTaskKey(ev.taskKey) ||
        hasConflictingTaskKey(upstreamChatTaskKey) ||
        hasConflictingTaskKey(targetChatTaskKey) ||
        hasEventRepoConflict(ev, evFromChatId, evToChatId)
      ) {
        continue
      }
      if (resolvedTaskKey && hasCrossNamespaceConflict(resolvedTaskKey, evTaskKey)) {
        continue
      }
      if (
        upstreamChatTaskKey &&
        targetChatTaskKey &&
        upstreamChatTaskKey !== targetChatTaskKey
      ) {
        continue
      }

      const matchesTask = Boolean(resolvedTaskKey && ev.taskKey === resolvedTaskKey)
      const matchesThread = Boolean(
        resolvedThreadId && ev.threadId === resolvedThreadId && !hasConflictingTaskKey(evTaskKey)
      )
      const matchesTargetChat = Boolean(evToChatId && linkedChatIds.has(evToChatId))
      const isDirectDerivation = ev.type === 'handoff' || ev.type === 'question'
      const matchesSourceChat = Boolean(
        isDirectDerivation && evFromChatId && linkedChatIds.has(evFromChatId)
      )

      if (!matchesTask && !matchesThread && !matchesTargetChat && !matchesSourceChat) {
        continue
      }
      if (!resolvedTaskKey && evTaskKey) {
        resolvedTaskKey = evTaskKey
        grew = true
      }
      if (!resolvedThreadId && ev.threadId) {
        resolvedThreadId = ev.threadId
        grew = true
      }
      if (evFromChatId && !linkedChatIds.has(evFromChatId)) {
        const isHome = params.chatLookup.get(evFromChatId)?.chat.home === true
        if (!isHome && !hasConflictingTaskKey(upstreamChatTaskKey)) {
          linkedChatIds.add(evFromChatId)
          grew = true
        }
      }
      if (isDirectDerivation && evToChatId && !linkedChatIds.has(evToChatId)) {
        const isHome = params.chatLookup.get(evToChatId)?.chat.home === true
        if (!isHome && !hasConflictingTaskKey(targetChatTaskKey)) {
          linkedChatIds.add(evToChatId)
          grew = true
        }
      }
    }
    if (!grew) {
      break
    }
  }

  const matched = params.allEvents.filter((ev) => {
    const evToChatId = ev.toChatId ?? ev.toActor?.chatId ?? null
    const evFromChatId = ev.fromChatId ?? ev.fromActor?.chatId ?? null
    const { evTaskKey, upstreamChatTaskKey, targetChatTaskKey } = resolveEventTaskKey(
      ev,
      evFromChatId,
      evToChatId
    )
    if (
      upstreamChatTaskKey &&
      targetChatTaskKey &&
      upstreamChatTaskKey !== targetChatTaskKey
    ) {
      return false
    }

    if (resolvedTaskKey) {
      if (
        hasConflictingTaskKey(ev.taskKey) ||
        hasConflictingTaskKey(upstreamChatTaskKey) ||
        hasConflictingTaskKey(targetChatTaskKey)
      ) {
        return false
      }
      if (hasCrossNamespaceConflict(resolvedTaskKey, evTaskKey)) {
        return false
      }
      if (ev.taskKey === resolvedTaskKey) {
        return true
      }
      if (resolvedThreadId && ev.threadId === resolvedThreadId) {
        return true
      }
      return Boolean(
        (evToChatId && linkedChatIds.has(evToChatId)) ||
          (evFromChatId && linkedChatIds.has(evFromChatId))
      )
    }

    if (ev.taskKey || upstreamChatTaskKey || targetChatTaskKey) {
      return false
    }
    if (resolvedThreadId) {
      return ev.threadId === resolvedThreadId
    }
    if (linkedChatIds.size === 0) {
      return false
    }
    return Boolean(
      (evToChatId && linkedChatIds.has(evToChatId)) ||
        (evFromChatId && linkedChatIds.has(evFromChatId))
    )
  })

  return { events: matched, discoveredTaskKey: resolvedTaskKey }
}

function matchPodRecordsForTask(params: {
  botScopeKeys: ReadonlySet<string>
  taskKey: string | null
  repoKeys?: ReadonlySet<string>
  podRepoKeysByPodId?: ReadonlyMap<string, ReadonlySet<string>>
  chatIds: ReadonlySet<string>
  localItemNumbers: ReadonlySet<number>
  itemUids: ReadonlySet<string>
  scopedBotItemKeys?: ReadonlySet<string>
  dispatchRefs?: ReadonlySet<string>
  claimedChildTaskKeys?: ReadonlySet<string>
  conflictingChatTaskKeys?: ReadonlyMap<string, ReadonlySet<string>>
  singleBotScopeKeyForFallback: string | null
  botItemCount: number
  podRecords: readonly WorktreePodRecord[]
  claimedPodIds: Set<string>
}): WorktreePodRecord[] {
  const matched: WorktreePodRecord[] = []
  for (const rec of params.podRecords) {
    if (params.claimedPodIds.has(rec.pod.podId)) {
      continue
    }
    const podRepos = params.podRepoKeysByPodId?.get(rec.pod.podId)
    if (
      params.repoKeys &&
      params.repoKeys.size > 0 &&
      podRepos &&
      podRepos.size > 0 &&
      doRepoIdentitiesConflict(params.repoKeys, podRepos)
    ) {
      continue
    }
    const isLocalPod = !rec.pod.hostId || rec.pod.hostId === 'local'
    const recScopeKey = rec.botId
      ? getBotScopeKey(rec.botId, isLocalPod ? null : rec.pod.hostId)
      : null
    const byItemUid = rec.linkedItemUids.some((u) => params.itemUids.has(u))
    const cleanRecDispatch = normalizeDispatchRef(rec.dispatchRef ?? rec.pod.dispatchRef)
    const byDispatchRef = Boolean(
      cleanRecDispatch && params.dispatchRefs?.has(cleanRecDispatch)
    )
    const explicitNums = rec.explicitItemNumbers ?? []
    const explicitScoped = rec.explicitScopedItemKeys ?? []
    const byScopedItemNum =
      Boolean(
        params.scopedBotItemKeys &&
          explicitScoped.some((k) => params.scopedBotItemKeys!.has(k))
      ) ||
      Boolean(
        recScopeKey &&
          params.scopedBotItemKeys &&
          explicitNums.some((n) => params.scopedBotItemKeys!.has(`${recScopeKey}::${n}`))
      )

    const matchedChatId =
      rec.parentChatId && params.chatIds.has(rec.parentChatId)
        ? rec.parentChatId
        : rec.agentChatId && params.chatIds.has(rec.agentChatId)
          ? rec.agentChatId
          : null
    const byChat = matchedChatId !== null

    const hasTaskKeyConflict = Boolean(
      params.taskKey && rec.taskKey && params.taskKey !== rec.taskKey
    )
    const yieldedToExactChatSibling = Boolean(
      hasTaskKeyConflict &&
        matchedChatId &&
        rec.taskKey &&
        params.conflictingChatTaskKeys?.get(matchedChatId)?.has(rec.taskKey)
    )
    const isClaimedUmbrellaChild = Boolean(
      rec.taskKey && params.claimedChildTaskKeys?.has(rec.taskKey)
    )
    const canClaimByChat =
      byChat &&
      !yieldedToExactChatSibling &&
      (!hasTaskKeyConflict || isClaimedUmbrellaChild)
    const hasStrongAttribution =
      byItemUid || byDispatchRef || byScopedItemNum || canClaimByChat

    if (hasTaskKeyConflict && !hasStrongAttribution) {
      continue
    }

    const byItemNum =
      !hasTaskKeyConflict &&
      isLocalPod &&
      (explicitScoped.length === 0 || byScopedItemNum) &&
      rec.linkedItemNumbers.some((n) => params.localItemNumbers.has(n))
    const byTaskKey = params.taskKey !== null && rec.taskKey === params.taskKey
    const bySingleBotTask =
      params.singleBotScopeKeyForFallback !== null &&
      recScopeKey !== null &&
      recScopeKey === params.singleBotScopeKeyForFallback &&
      params.botItemCount === 1 &&
      !rec.taskKey &&
      !params.taskKey

    if (hasStrongAttribution || byItemNum || byTaskKey || bySingleBotTask) {
      params.claimedPodIds.add(rec.pod.podId)
      matched.push(rec)
    }
  }
  return matched
}

function mergeOrphanPodsIntoActivePipeline(
  targetPipe: ActivePipelineItem,
  extraRecs: readonly WorktreePodRecord[]
): void {
  if (extraRecs.length === 0) {
    return
  }
  const nodes = targetPipe.relayChain
  const extraByNodeIdx = new Map<number, WorkerPod[]>()
  const extraLinksByNodeIdx = new Map<number, InboxExternalLink[]>()

  for (const rec of extraRecs) {
    const isLocalPod = !rec.pod.hostId || rec.pod.hostId === 'local'
    const recScopeKey = rec.botId
      ? getBotScopeKey(rec.botId, isLocalPod ? null : rec.pod.hostId)
      : ''
    let targetIdx = -1
    const explicitNums = rec.explicitItemNumbers ?? []
    const explicitScoped = rec.explicitScopedItemKeys ?? []
    if (explicitNums.length > 0 || explicitScoped.length > 0) {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const node = nodes[i]
        const nodeScopeKey = node.botId ? getBotScopeKey(node.botId, node.server) : ''
        if (
          node.roleKind === 'bot' &&
          node.botId &&
          node.itemNumber !== null &&
          node.itemNumber !== undefined &&
          (explicitScoped.includes(`${nodeScopeKey}::${node.itemNumber}`) ||
            (Boolean(recScopeKey && recScopeKey === nodeScopeKey) &&
              explicitNums.includes(node.itemNumber)))
        ) {
          targetIdx = i
          break
        }
      }
    }
    if (targetIdx < 0 && (rec.parentChatId || rec.agentChatId)) {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const nChat = nodes[i].chatId
        if (
          nodes[i].roleKind === 'bot' &&
          nChat &&
          (nChat === rec.parentChatId || nChat === rec.agentChatId)
        ) {
          targetIdx = i
          break
        }
      }
    }
    if (targetIdx < 0 && recScopeKey) {
      for (let i = nodes.length - 1; i >= 0; i--) {
        const nodeScopeKey = nodes[i].botId ? getBotScopeKey(nodes[i].botId!, nodes[i].server) : ''
        if (nodes[i].roleKind === 'bot' && nodeScopeKey === recScopeKey) {
          targetIdx = i
          break
        }
      }
    }
    if (targetIdx < 0) {
      for (let i = nodes.length - 1; i >= 0; i--) {
        if (
          nodes[i].roleKind === 'bot' &&
          (!isLocalPod || !normalizeBotServer(nodes[i].server))
        ) {
          targetIdx = i
          break
        }
      }
    }
    if (targetIdx >= 0) {
      const list = extraByNodeIdx.get(targetIdx) ?? []
      list.push(rec.pod)
      extraByNodeIdx.set(targetIdx, list)
      if (rec.externalLinks && rec.externalLinks.length > 0) {
        const prevLinks = extraLinksByNodeIdx.get(targetIdx) ?? []
        extraLinksByNodeIdx.set(targetIdx, mergeLinks(prevLinks, rec.externalLinks))
      }
    }
  }

  for (const [nodeIdx, addedPods] of extraByNodeIdx.entries()) {
    const node = nodes[nodeIdx]
    const existingPods = node.workerPods ?? []
    const existingRealLive: WorkerPod[] = []
    const existingDispatchOnly: WorkerPod[] = []
    for (const ep of existingPods) {
      if (ep.worktreeId || ep.terminalHandle) {
        existingRealLive.push(ep)
      } else {
        existingDispatchOnly.push(ep)
      }
    }
    const existingIds = new Set(existingRealLive.map((p) => p.podId))
    const dedupedAdded = addedPods.filter((p) => !existingIds.has(p.podId))
    const mergedPods = mergeNodeWorkerPods(
      [...existingRealLive, ...dedupedAdded],
      existingDispatchOnly
    )
    node.workerPods = mergedPods
    if (
      mergedPods.some((p) => p.status === 'running') &&
      node.visualState !== 'waiting_owner'
    ) {
      node.visualState = 'working'
      node.waitingNote = null
    }
  }

  for (const [nodeIdx, addedLinks] of extraLinksByNodeIdx.entries()) {
    const node = nodes[nodeIdx]
    node.links = mergeLinks(node.links ?? [], addedLinks)
    targetPipe.externalLinks = mergeLinks(targetPipe.externalLinks ?? [], addedLinks)
  }

  const allChainPods = nodes.flatMap((n) => n.workerPods ?? [])
  targetPipe.workerPods = allChainPods
  if (allChainPods.some((p) => p.status === 'running')) {
    targetPipe.status = 'worker_running'
    targetPipe.waitingNote = null
  }
  const maxExtraTs = Math.max(...extraRecs.map((r) => r.pod.startedAt))
  if (maxExtraTs > targetPipe.updatedAt) {
    targetPipe.updatedAt = maxExtraTs
  }
}

function pickFrontlineNodeAndCandidate<T extends { bot: RawBotSummary; chatId: string | null; isHome: boolean; rawItem: RawBotItem; number: number | null; timestamp: number }>(
  relayChain: readonly RelayNode[],
  candidates: readonly T[]
): { frontlineNode: RelayNode | null; frontlineCand: T } {
  const botNodes = relayChain.filter((n) => n.roleKind === 'bot')
  let frontlineNode: RelayNode | null = null

  // AC-04 Priority: waiting_owner > working (active Worker or working session) > in_progress > waiting > tail
  const tiers: Array<(n: RelayNode) => boolean> = [
    (n) => n.visualState === 'waiting_owner' || n.itemStatus === 'needs_you',
    (n) => n.visualState === 'working',
    (n) => n.itemStatus === 'in_progress',
    (n) => n.visualState === 'waiting' || n.itemStatus === 'waiting'
  ]
  for (const predicate of tiers) {
    for (let i = botNodes.length - 1; i >= 0; i--) {
      if (predicate(botNodes[i])) {
        frontlineNode = botNodes[i]
        break
      }
    }
    if (frontlineNode) {
      break
    }
  }
  if (!frontlineNode && botNodes.length > 0) {
    frontlineNode = botNodes[botNodes.length - 1]
  }

  if (frontlineNode) {
    if (frontlineNode.itemNumber !== null && frontlineNode.itemNumber !== undefined) {
      const byNum = candidates.find((c) => c.number === frontlineNode!.itemNumber)
      if (byNum) {
        return { frontlineNode, frontlineCand: byNum }
      }
    }
    if (frontlineNode.chatId) {
      const byChat = candidates.find((c) => !c.isHome && c.chatId === frontlineNode!.chatId)
      if (byChat) {
        return { frontlineNode, frontlineCand: byChat }
      }
    }
    if (frontlineNode.botId) {
      const byBot = candidates.find((c) => c.bot.id === frontlineNode!.botId)
      if (byBot) {
        return { frontlineNode, frontlineCand: byBot }
      }
    }
  }

  const ranked = [...candidates].sort((a, b) => {
    const stageDiff = itemStageOrderRank(b.rawItem.status) - itemStageOrderRank(a.rawItem.status)
    if (stageDiff !== 0) {
      return stageDiff
    }
    if (b.timestamp !== a.timestamp) {
      return b.timestamp - a.timestamp
    }
    return (b.number ?? 0) - (a.number ?? 0)
  })
  return { frontlineNode, frontlineCand: ranked[0] }
}

export function aggregateDualZoneState(params: {
  bots: readonly RawBotSummary[]
  needsYouItems: readonly InboxItem[]
  activeItems: readonly { bot: RawBotSummary; rawItem: RawBotItem }[]
  closedItems?: readonly { bot: RawBotSummary; rawItem: RawBotItem }[]
  messages: readonly RawOrchestrationMessage[]
  worktrees: readonly RawWorktreeEntry[]
  terminals?: readonly RawTerminalEntry[]
  chatsByBotId: ReadonlyMap<string, readonly RawBotChat[]>
  extraKnownChatItems?: ReadonlyArray<{
    chatId: string | null | undefined
    itemNumber?: number | null
    uid?: string | null
    taskKey?: string | null
  }>
  completedDispatches?: readonly RawCompletedDispatchRecord[]
  chatTriggerOrigins?: ReadonlyMap<string, ChatTriggerOrigin>
  isWorktreeCleaned?: (worktreeId: string) => boolean
  nowMs: number
}): {
  items: InboxItem[]
  activePipelines: ActivePipelineItem[]
  waitingPipelines: ActivePipelineItem[]
  completedPipelines: CompletedPipelineItem[]
} {
  const { botsByScopeKey, botsById, botsByNameLower } = buildBotLookupMaps(params.bots)

  const chatLookup = new Map<string, ChatLookupEntry>()
  const openChatIdsByBotId = new Map<string, Set<string>>()
  const fetchedChatsBotIds = new Set<string>()
  const chatTitleByChatId = new Map<string, string>()
  const chatTaskKeyByChatId = new Map<string, string>()
  const resolvedChatTriggerOrigins = new Map<string, ChatTriggerOrigin>()
  if (params.chatTriggerOrigins) {
    for (const [rawCid, origin] of params.chatTriggerOrigins.entries()) {
      const cid = typeof rawCid === 'string' && rawCid.trim() ? normalizeChatId(rawCid) : ''
      if (
        cid &&
        origin &&
        (origin.roleKind === 'owner' ||
          origin.roleKind === 'automation' ||
          origin.roleKind === 'system')
      ) {
        resolvedChatTriggerOrigins.set(cid, origin)
      }
    }
  }

  for (const [rawBotKey, chats] of params.chatsByBotId.entries()) {
    const matchedBot = botsByScopeKey.get(rawBotKey) ?? botsById.get(rawBotKey) ?? null
    const botId = matchedBot?.id ?? rawBotKey
    const botName = matchedBot?.name ?? rawBotKey
    const botServer = normalizeBotServer(matchedBot?.server)
    const scopeKey = getBotScopeKey(botId, botServer)
    fetchedChatsBotIds.add(scopeKey)
    if (!botServer) {
      fetchedChatsBotIds.add(botId)
    }
    const openSet = new Set<string>()
    for (const chat of chats) {
      if (!chat || typeof chat.id !== 'string' || !chat.id.trim()) {
        continue
      }
      const cleanId = normalizeChatId(chat.id)
      chatLookup.set(cleanId, {
        botId,
        botName,
        ...(botServer ? { server: botServer } : {}),
        chat
      })
      if (!resolvedChatTriggerOrigins.has(cleanId)) {
        const detectedOrigin = detectRawChatTriggerOrigin(chat)
        if (detectedOrigin) {
          resolvedChatTriggerOrigins.set(cleanId, detectedOrigin)
        }
      }
      if (typeof chat.title === 'string' && chat.title.trim()) {
        const cleanTitle = chat.title.trim()
        chatTitleByChatId.set(cleanId, cleanTitle)
        if (chat.home !== true) {
          const ck = extractTaskKey(cleanTitle)
          if (ck) {
            chatTaskKeyByChatId.set(cleanId, ck)
          }
        }
      }
      if (chat.closed !== true) {
        openSet.add(cleanId)
      }
    }
    openChatIdsByBotId.set(scopeKey, openSet)
    if (!botServer || !openChatIdsByBotId.has(botId)) {
      openChatIdsByBotId.set(botId, openSet)
    }
  }

  const allCombinedRawPairs = [
    ...params.activeItems,
    ...(params.closedItems ?? [])
  ]
  for (const pair of allCombinedRawPairs) {
    const rawChatId =
      typeof pair.rawItem.chat?.id === 'string' && pair.rawItem.chat.id.trim()
        ? normalizeChatId(pair.rawItem.chat.id)
        : ''
    if (
      rawChatId &&
      !isChatHome(rawChatId, pair.rawItem.chat?.kind, chatLookup) &&
      !resolvedChatTriggerOrigins.has(rawChatId)
    ) {
      const detectedKind = detectRawItemTriggerKind(pair.rawItem)
      if (detectedKind) {
        resolvedChatTriggerOrigins.set(rawChatId, { roleKind: detectedKind })
      }
    }
  }
  for (const it of params.needsYouItems) {
    const cleanId = typeof it.chatId === 'string' && it.chatId.trim() ? normalizeChatId(it.chatId) : ''
    if (
      cleanId &&
      !it.isHomeChat &&
      !isChatHome(cleanId, undefined, chatLookup) &&
      !resolvedChatTriggerOrigins.has(cleanId) &&
      (it.triggerKind === 'automation' || it.triggerKind === 'system')
    ) {
      resolvedChatTriggerOrigins.set(cleanId, { roleKind: it.triggerKind })
    }
  }
  const openActiveItems: Array<{ bot: RawBotSummary; rawItem: RawBotItem }> = []
  const closedRawItems: Array<{ bot: RawBotSummary; rawItem: RawBotItem }> = []
  const seenRawUids = new Set<string>()

  const itemsByChatId = new Map<string, RawBotItem>()
  const itemsByBotTaskKey = new Map<string, RawBotItem>()
  const knownChatItems: Array<{
    chatId: string
    itemNumber: number | null
    uid: string | null
    taskKey: string | null
  }> = []
  for (const ki of params.extraKnownChatItems ?? []) {
    if (typeof ki.chatId !== 'string' || !ki.chatId.trim()) {
      continue
    }
    const cleanId = normalizeChatId(ki.chatId)
    if (!cleanId) {
      continue
    }
    knownChatItems.push({
      chatId: cleanId,
      itemNumber:
        typeof ki.itemNumber === 'number' && Number.isFinite(ki.itemNumber) ? ki.itemNumber : null,
      uid: typeof ki.uid === 'string' && ki.uid.trim() ? ki.uid.trim() : null,
      taskKey: typeof ki.taskKey === 'string' && ki.taskKey.trim() ? ki.taskKey.trim() : null
    })
  }

  const getItemTimestamp = (rawItem: RawBotItem): number =>
    Math.max(
      toEpochMs(rawItem.closedAt, 0),
      toEpochMs(
        rawItem.updatedAt,
        toEpochMs(rawItem.lastActivityAt, toEpochMs(rawItem.createdAt, 0))
      )
    )

  const allEvents = extractOrchestrationRecords(
    params.messages,
    params.bots,
    chatLookup,
    params.nowMs
  )
  const podRecords = normalizeLocalWorktrees(
    params.worktrees,
    params.bots,
    params.nowMs,
    params.terminals ?? []
  )
  const botHomeSignals = extractBotHomeWorkingSignals(
    params.worktrees,
    params.bots,
    chatLookup,
    params.nowMs
  )

  const resolveContextualTaskKey = (() => {
    const taskKeysByChat = new Map<string, Set<string>>()
    const reposByChat = new Map<string, Set<string>>()
    const taskKeysByUrlKey = new Map<string, Set<string>>()
    const explicitReposByTaskKey = new Map<string, Set<string>>()
    const allMultiSegmentKeys = new Set<string>()

    const addSetItem = (map: Map<string, Set<string>>, k: string, v: string): boolean => {
      let s = map.get(k)
      if (!s) {
        s = new Set<string>()
        map.set(k, s)
      }
      if (s.has(v)) return false
      s.add(v)
      return true
    }

    const observeSample = (sample: {
      taskKey: string | null | undefined
      chatIds?: ReadonlyArray<string | null | undefined>
      repoKeys?: ReadonlyArray<string>
      urlKeys?: ReadonlyArray<string>
    }): void => {
      const tk = typeof sample.taskKey === 'string' && sample.taskKey.trim() ? sample.taskKey.trim() : null
      const nonHomeChats: string[] = []
      for (const rawCid of sample.chatIds ?? []) {
        if (typeof rawCid === 'string' && rawCid.trim()) {
          const cid = normalizeChatId(rawCid)
          if (cid && !isChatHome(cid, undefined, chatLookup)) {
            nonHomeChats.push(cid)
          }
        }
      }
      const rKeys = sample.repoKeys ?? []
      for (const cid of nonHomeChats) {
        if (tk) addSetItem(taskKeysByChat, cid, tk)
        for (const rk of rKeys) addSetItem(reposByChat, cid, rk)
      }
      if (tk) {
        if (extractFullTaskKeyNamespaceSlug(tk)) {
          allMultiSegmentKeys.add(tk)
        }
        for (const rk of rKeys) {
          addSetItem(explicitReposByTaskKey, tk, rk)
        }
        for (const uk of sample.urlKeys ?? []) {
          if (uk) addSetItem(taskKeysByUrlKey, uk, tk)
        }
      }
    }

    for (const [cid, ck] of chatTaskKeyByChatId.entries()) {
      observeSample({ taskKey: ck, chatIds: [cid] })
    }
    for (const pair of allCombinedRawPairs) {
      if (!pair?.rawItem) continue
      const rawCid = typeof pair.rawItem.chat?.id === 'string' ? pair.rawItem.chat.id : ''
      const cid = rawCid ? normalizeChatId(rawCid) : null
      const homeFlag = isChatHome(cid, pair.rawItem.chat?.kind, chatLookup)
      const itemTitle = typeof pair.rawItem.title === 'string' ? pair.rawItem.title : ''
      const chatTitle =
        (!homeFlag && typeof pair.rawItem.chat?.title === 'string' ? pair.rawItem.chat.title : '') ||
        (!homeFlag && cid ? chatTitleByChatId.get(cid) ?? '' : '')
      const tk = extractItemOwnTaskKey(itemTitle) ?? extractTaskKey(chatTitle)
      const desc = typeof pair.rawItem.description === 'string' ? pair.rawItem.description : ''
      const closeNote = typeof pair.rawItem.closeNote === 'string' ? pair.rawItem.closeNote : ''
      const links = extractExternalLinks(pair.rawItem.links, [desc, closeNote])
      observeSample({
        taskKey: tk,
        chatIds: !homeFlag && cid ? [cid] : [],
        repoKeys: extractRepoIdentityKeys({ links, texts: [itemTitle, desc, closeNote] }),
        urlKeys: extractCanonicalBusinessUrlKeys(links)
      })
      for (const childTk of extractItemClaimedChildTaskKeys(pair.rawItem)) {
        observeSample({
          taskKey: childTk,
          chatIds: !homeFlag && cid ? [cid] : [],
          repoKeys: extractRepoIdentityKeys({ links, texts: [itemTitle, desc, closeNote] })
        })
      }
    }
    for (const item of params.needsYouItems) {
      const homeFlag = isChatHome(item.chatId, undefined, chatLookup)
      const chatTitle = !homeFlag ? chatTitleByChatId.get(item.chatId) ?? '' : ''
      const tk = item.taskKey ?? extractItemOwnTaskKey(item.title) ?? extractTaskKey(chatTitle)
      const links = item.externalLinks ?? []
      observeSample({
        taskKey: tk,
        chatIds: !homeFlag && item.chatId ? [item.chatId] : [],
        repoKeys: extractRepoIdentityKeys({ links, texts: [item.title, item.context] }),
        urlKeys: extractCanonicalBusinessUrlKeys(links)
      })
    }
    for (let i = 0; i < allEvents.length; i++) {
      const ev = allEvents[i]
      const rawMsg = params.messages[i]
      const rawSubj = typeof rawMsg?.subject === 'string' ? rawMsg.subject : ''
      const rawBody = typeof rawMsg?.body === 'string' ? rawMsg.body : ''
      const links = extractExternalLinks(undefined, [rawSubj, rawBody])
      observeSample({
        taskKey: ev.taskKey,
        chatIds: [
          ev.fromChatId ?? ev.fromActor?.chatId ?? null,
          ev.toChatId ?? ev.toActor?.chatId ?? null
        ],
        repoKeys: extractRepoIdentityKeys({ links, texts: [rawSubj, rawBody] }),
        urlKeys: extractCanonicalBusinessUrlKeys(links)
      })
    }
    for (const rec of podRecords) {
      observeSample({
        taskKey: rec.taskKey,
        chatIds: [rec.parentChatId, rec.agentChatId],
        repoKeys: extractRepoIdentityKeys({
          worktreeId: rec.pod.worktreeId,
          links: rec.externalLinks ?? [],
          texts: [rec.pod.taskSummary]
        }),
        urlKeys: extractCanonicalBusinessUrlKeys(rec.externalLinks ?? [])
      })
    }
    for (const sig of botHomeSignals) {
      observeSample({
        taskKey: sig.taskKey,
        chatIds: !sig.isHomeChat && sig.chatId ? [sig.chatId] : []
      })
    }
    for (const wt of params.worktrees) {
      if (!wt || typeof wt !== 'object' || wt.isArchived === true || wt.botHome === true) continue
      const wtId = typeof wt.worktreeId === 'string' && wt.worktreeId.trim() ? wt.worktreeId.trim() : null
      const isMainWt = wt.isMainWorktree === true
      const rawBranch =
        typeof wt.branch === 'string' && wt.branch.trim()
          ? wt.branch.trim().replace(/^refs\/heads\//, '')
          : ''
      const linked = extractLinkedItems(wt, botsById, botsByNameLower)
      const wtRepos = extractRepoIdentityKeys({
        worktreeId: wtId,
        isMainWorktree: isMainWt,
        links: linked.externalLinks
      })
      const wtUrls = extractCanonicalBusinessUrlKeys(linked.externalLinks)
      for (const a of Array.isArray(wt.agents) ? wt.agents : []) {
        if (!a || typeof a !== 'object') continue
        const aSid =
          typeof a.orcaSessionId === 'string' && a.orcaSessionId.trim()
            ? normalizeChatId(a.orcaSessionId)
            : extractChatIdFromPaneKey(a.paneKey)
        const meta = extractAgentDispatchMeta(a)
        const parentCid =
          extractChatIdFromPaneKey(a.parentPaneKey) ??
          (meta.coordinatorChatId && meta.coordinatorChatId !== aSid
            ? meta.coordinatorChatId
            : null)
        const tk =
          extractTaskKey(
            typeof a.taskTitle === 'string' ? a.taskTitle : '',
            typeof a.conversationName === 'string' ? a.conversationName : '',
            typeof wt.displayName === 'string' ? wt.displayName : ''
          ) ?? extractBranchTaskKey(rawBranch)
        observeSample({
          taskKey: tk,
          chatIds: [parentCid, aSid],
          repoKeys: wtRepos,
          urlKeys: wtUrls
        })
      }
    }
    for (const rec of params.completedDispatches ?? []) {
      if (!rec || rec.linkedToBotItem === true) continue
      const coordCid =
        typeof rec.coordinatorChatId === 'string' && rec.coordinatorChatId.trim()
          ? normalizeChatId(rec.coordinatorChatId)
          : null
      const isCoordHome = isChatHome(coordCid, undefined, chatLookup)
      const coordTitle =
        !isCoordHome && coordCid
          ? chatTitleByChatId.get(coordCid) ??
            (typeof rec.coordinatorTitle === 'string' ? rec.coordinatorTitle.trim() : '')
          : ''
      const rawTitle = typeof rec.taskTitle === 'string' ? rec.taskTitle.trim() : ''
      const rawBranch =
        typeof rec.branch === 'string' && rec.branch.trim()
          ? rec.branch.trim().replace(/^refs\/heads\//, '')
          : ''
      const tk = extractTaskKey(rawTitle, coordTitle) ?? extractBranchTaskKey(rawBranch)
      const resMd = typeof rec.resultMarkdown === 'string' ? rec.resultMarkdown : ''
      const links = extractExternalLinks(undefined, [rawTitle, resMd])
      observeSample({
        taskKey: tk,
        chatIds: !isCoordHome && coordCid ? [coordCid] : [],
        repoKeys: extractRepoIdentityKeys({
          worktreeId: rec.worktreeId ?? null,
          links,
          texts: [rawTitle, resMd]
        }),
        urlKeys: extractCanonicalBusinessUrlKeys(links)
      })
    }

    // Propagate suffix-compatible canonical taskKeys across non-home chat handoff/question edges
    for (let pass = 0; pass < 4; pass++) {
      let grew = false
      for (const ev of allEvents) {
        const fromId = ev.fromChatId ?? ev.fromActor?.chatId ?? null
        const toId = ev.toChatId ?? ev.toActor?.chatId ?? null
        if (
          !fromId ||
          !toId ||
          fromId === toId ||
          isChatHome(fromId, undefined, chatLookup) ||
          isChatHome(toId, undefined, chatLookup)
        ) {
          continue
        }
        const keysA = taskKeysByChat.get(fromId)
        const keysB = taskKeysByChat.get(toId)
        if (!keysA && !keysB) continue
        const snapshotA = keysA ? Array.from(keysA) : []
        const snapshotB = keysB ? Array.from(keysB) : []
        for (const ka of snapshotA) {
          if (ev.taskKey && !areTaskKeysSuffixCompatible(ka, ev.taskKey)) continue
          for (const kb of snapshotB) {
            if (ev.taskKey && !areTaskKeysSuffixCompatible(kb, ev.taskKey)) continue
            if (areTaskKeysSuffixCompatible(ka, kb)) {
              const canon = pickCanonicalTaskKey(ka, kb)
              if (addSetItem(taskKeysByChat, fromId, canon)) grew = true
              if (addSetItem(taskKeysByChat, toId, canon)) grew = true
            }
          }
        }
      }
      if (!grew) break
    }

    return (
      rawTaskKey: string | null | undefined,
      ctx?: {
        chatIds?: ReadonlyArray<string | null | undefined>
        repoKeys?: ReadonlyArray<string>
        urlKeys?: ReadonlyArray<string>
      }
    ): string | null => {
      const tk = typeof rawTaskKey === 'string' && rawTaskKey.trim() ? rawTaskKey.trim() : null
      if (!tk || allMultiSegmentKeys.size === 0) {
        return tk
      }

      const directCandidates = new Set<string>()
      const effectiveRepos = new Set<string>(ctx?.repoKeys ?? [])

      for (const rawCid of ctx?.chatIds ?? []) {
        if (typeof rawCid !== 'string' || !rawCid.trim()) continue
        const cid = normalizeChatId(rawCid)
        if (!cid || isChatHome(cid, undefined, chatLookup)) continue
        const chatKeys = taskKeysByChat.get(cid)
        if (chatKeys) {
          for (const ck of chatKeys) directCandidates.add(ck)
        }
        const chatRepos = reposByChat.get(cid)
        if (chatRepos && effectiveRepos.size === 0) {
          const chatSlugs = extractRepoDimensionSet(chatRepos, 'repo-slug:')
          if (chatSlugs.size <= 1) {
            for (const rk of chatRepos) effectiveRepos.add(rk)
          }
        }
      }
      for (const uk of ctx?.urlKeys ?? []) {
        const urlTks = taskKeysByUrlKey.get(uk)
        if (urlTks) {
          for (const utk of urlTks) directCandidates.add(utk)
        }
      }

      const directUpgraded = pickUniqueLongestCompatibleTaskKey(tk, directCandidates)
      if (directUpgraded) {
        return directUpgraded
      }

      if (effectiveRepos.size > 0) {
        const repoCandidates = new Set<string>()
        for (const fullKey of allMultiSegmentKeys) {
          if (fullKey.length <= tk.length || !areTaskKeysSuffixCompatible(tk, fullKey)) {
            continue
          }
          const fullExplicitRepos = explicitReposByTaskKey.get(fullKey) ?? new Set<string>()
          const fullNsSlug = extractFullTaskKeyNamespaceSlug(fullKey)
          if (doRepoIdentitiesMatchForTaskKey(effectiveRepos, fullExplicitRepos, fullNsSlug)) {
            repoCandidates.add(fullKey)
          }
        }
        const repoUpgraded = pickUniqueLongestCompatibleTaskKey(tk, repoCandidates)
        if (repoUpgraded) {
          return repoUpgraded
        }
      }

      return tk
    }
  })()

  for (const [cid, ck] of Array.from(chatTaskKeyByChatId.entries())) {
    const resolved = resolveContextualTaskKey(ck, { chatIds: [cid] })
    if (resolved && resolved !== ck) {
      chatTaskKeyByChatId.set(cid, resolved)
    }
  }
  const eventRepoKeys = new WeakMap<NormalizedDispatchEvent, ReadonlySet<string>>()
  const chatRepoKeysByChatId = new Map<string, Set<string>>()
  const recordChatRepoKeys = (cid: string | null | undefined, rks: readonly string[]): void => {
    if (!cid || rks.length === 0 || isChatHome(cid, undefined, chatLookup)) return
    let s = chatRepoKeysByChatId.get(cid)
    if (!s) {
      s = new Set<string>()
      chatRepoKeysByChatId.set(cid, s)
    }
    for (const rk of rks) s.add(rk)
  }
  const observedRepoSetsByFinalTaskKey = new Map<string, Array<ReadonlySet<string>>>()
  const recordFinalTaskRepoSet = (tk: string | null | undefined, rks: ReadonlySet<string>): void => {
    if (!tk || rks.size === 0) return
    const list = observedRepoSetsByFinalTaskKey.get(tk) ?? []
    list.push(rks)
    observedRepoSetsByFinalTaskKey.set(tk, list)
  }

  for (let i = 0; i < allEvents.length; i++) {
    const ev = allEvents[i]
    const rawMsg = params.messages[i]
    const rawSubj = typeof rawMsg?.subject === 'string' ? rawMsg.subject : ''
    const rawBody = typeof rawMsg?.body === 'string' ? rawMsg.body : ''
    const links = extractExternalLinks(undefined, [rawSubj, rawBody])
    const evRks = extractRepoIdentityKeys({ links, texts: [rawSubj, rawBody] })
    if (evRks.length > 0) {
      const evRkSet = new Set(evRks)
      eventRepoKeys.set(ev, evRkSet)
      recordChatRepoKeys(ev.fromChatId ?? ev.fromActor?.chatId ?? null, evRks)
      recordChatRepoKeys(ev.toChatId ?? ev.toActor?.chatId ?? null, evRks)
    }
    if (!ev.taskKey) continue
    ev.taskKey = resolveContextualTaskKey(ev.taskKey, {
      chatIds: [
        ev.fromChatId ?? ev.fromActor?.chatId ?? null,
        ev.toChatId ?? ev.toActor?.chatId ?? null
      ],
      repoKeys: evRks,
      urlKeys: extractCanonicalBusinessUrlKeys(links)
    })
    if (evRks.length > 0) {
      recordFinalTaskRepoSet(ev.taskKey, new Set(evRks))
    }
  }
  const podRepoKeysByPodId = new Map<string, ReadonlySet<string>>()
  for (const rec of podRecords) {
    const pRks = extractRepoIdentityKeys({
      worktreeId: rec.pod.worktreeId,
      links: rec.externalLinks ?? [],
      texts: [rec.pod.taskSummary]
    })
    const pRkSet = new Set(pRks)
    if (pRkSet.size > 0) {
      podRepoKeysByPodId.set(rec.pod.podId, pRkSet)
      recordChatRepoKeys(rec.parentChatId, pRks)
      recordChatRepoKeys(rec.agentChatId, pRks)
    }
    if (!rec.taskKey) continue
    rec.taskKey = resolveContextualTaskKey(rec.taskKey, {
      chatIds: [rec.parentChatId, rec.agentChatId],
      repoKeys: pRks,
      urlKeys: extractCanonicalBusinessUrlKeys(rec.externalLinks ?? [])
    })
    recordFinalTaskRepoSet(rec.taskKey, pRkSet)
  }
  for (const sig of botHomeSignals) {
    if (!sig.taskKey) continue
    sig.taskKey = resolveContextualTaskKey(sig.taskKey, {
      chatIds: !sig.isHomeChat && sig.chatId ? [sig.chatId] : []
    })
  }

  for (const pair of allCombinedRawPairs) {
    if (!pair?.rawItem) {
      continue
    }
    const uid = typeof pair.rawItem.uid === 'string' ? pair.rawItem.uid.trim() : ''
    if (uid) {
      if (seenRawUids.has(uid)) {
        continue
      }
      seenRawUids.add(uid)
    }
    const st = pair.rawItem.status
    if (st === 'in_progress' || st === 'waiting') {
      openActiveItems.push(pair)
    } else if (st === 'done' || st === 'canceled') {
      closedRawItems.push(pair)
    } else {
      continue
    }

    const rawChatId = typeof pair.rawItem.chat?.id === 'string' ? pair.rawItem.chat.id : ''
    const cleanChatId = rawChatId ? normalizeChatId(rawChatId) : null
    const homeFlag = isChatHome(cleanChatId, pair.rawItem.chat?.kind, chatLookup)
    const itemTitle = typeof pair.rawItem.title === 'string' ? pair.rawItem.title : ''
    const itemChatTitle =
      (!homeFlag && typeof pair.rawItem.chat?.title === 'string' ? pair.rawItem.chat.title : '') ||
      (!homeFlag && cleanChatId ? chatTitleByChatId.get(cleanChatId) ?? '' : '')
    const itemOwnTaskKey = extractItemOwnTaskKey(itemTitle)
    const rawTk = itemOwnTaskKey ?? extractTaskKey(itemChatTitle)
    const itemDesc = typeof pair.rawItem.description === 'string' ? pair.rawItem.description : ''
    const itemCloseNote = typeof pair.rawItem.closeNote === 'string' ? pair.rawItem.closeNote : ''
    const itemLinks = extractExternalLinks(pair.rawItem.links, [itemDesc, itemCloseNote])
    const itemRks = extractRepoIdentityKeys({
      links: itemLinks,
      texts: [itemTitle, itemDesc, itemCloseNote]
    })
    if (!homeFlag && cleanChatId) {
      recordChatRepoKeys(cleanChatId, itemRks)
    }
    const tk = resolveContextualTaskKey(rawTk, {
      chatIds: !homeFlag && cleanChatId ? [cleanChatId] : [],
      repoKeys: itemRks,
      urlKeys: extractCanonicalBusinessUrlKeys(itemLinks)
    })
    if (itemRks.length > 0) {
      recordFinalTaskRepoSet(tk, new Set(itemRks))
    }

    if (cleanChatId) {
      const rawNum =
        typeof pair.rawItem.number === 'number' && Number.isFinite(pair.rawItem.number)
          ? pair.rawItem.number
          : null
      knownChatItems.push({
        chatId: cleanChatId,
        itemNumber: rawNum,
        uid: uid || null,
        taskKey: itemOwnTaskKey
      })
    }

    if (cleanChatId && !homeFlag) {
      if (tk && !chatTaskKeyByChatId.has(cleanChatId)) {
        chatTaskKeyByChatId.set(cleanChatId, tk)
      }
      const prev = itemsByChatId.get(cleanChatId)
      if (!prev || getItemTimestamp(pair.rawItem) >= getItemTimestamp(prev)) {
        itemsByChatId.set(cleanChatId, pair.rawItem)
      }
    }
    if (tk) {
      const btk = `${getBotScopeKey(pair.bot.id, pair.bot.server)}::${tk}`
      const prev = itemsByBotTaskKey.get(btk)
      if (!prev || getItemTimestamp(pair.rawItem) >= getItemTimestamp(prev)) {
        itemsByBotTaskKey.set(btk, pair.rawItem)
      }
    }
  }

  const upperItemUids = new Set<string>()
  for (const item of params.needsYouItems) {
    upperItemUids.add(item.uid)
    const homeFlag = isChatHome(item.chatId, undefined, chatLookup)
    const chatTitle = !homeFlag ? chatTitleByChatId.get(item.chatId) ?? '' : ''
    const itemOwnTaskKey = extractItemOwnTaskKey(item.title)
    const rawTk = item.taskKey ?? itemOwnTaskKey ?? extractTaskKey(chatTitle)
    const itemLinks = item.externalLinks ?? []
    const itemRks = extractRepoIdentityKeys({ links: itemLinks, texts: [item.title, item.context] })
    if (!homeFlag && item.chatId) {
      recordChatRepoKeys(item.chatId, itemRks)
    }
    const tk = resolveContextualTaskKey(rawTk, {
      chatIds: !homeFlag && item.chatId ? [item.chatId] : [],
      repoKeys: itemRks,
      urlKeys: extractCanonicalBusinessUrlKeys(itemLinks)
    })
    if (itemRks.length > 0) {
      recordFinalTaskRepoSet(tk, new Set(itemRks))
    }
    if (tk && !homeFlag) {
      if (!chatTaskKeyByChatId.has(item.chatId)) {
        chatTaskKeyByChatId.set(item.chatId, tk)
      }
    }
    if (item.chatId) {
      knownChatItems.push({
        chatId: item.chatId,
        itemNumber: typeof item.number === 'number' && Number.isFinite(item.number) ? item.number : null,
        uid: item.uid || null,
        taskKey: itemOwnTaskKey
      })
    }
    if (!homeFlag && !itemsByChatId.has(item.chatId)) {
      itemsByChatId.set(item.chatId, {
        uid: item.uid,
        number: item.number,
        title: item.title,
        status: 'needs_you',
        chat: { id: item.chatId },
        updatedAt: item.updatedAt
      })
    }
  }

  for (const ev of allEvents) {
    if (!ev.taskKey) {
      continue
    }
    const toId = ev.toChatId ?? ev.toActor?.chatId ?? null
    if (toId && !isChatHome(toId, undefined, chatLookup) && !chatTaskKeyByChatId.has(toId)) {
      chatTaskKeyByChatId.set(toId, ev.taskKey)
    }
    const fromId = ev.fromChatId ?? ev.fromActor?.chatId ?? null
    if (fromId && !isChatHome(fromId, undefined, chatLookup) && !chatTaskKeyByChatId.has(fromId)) {
      chatTaskKeyByChatId.set(fromId, ev.taskKey)
    }
  }
  const consumedSignalKeys = new Set<string>()
  const workingChatIds = new Set<string>()
  const workingTaskKeys = new Set<string>()
  for (const sig of botHomeSignals) {
    if (sig.chatId && !sig.isHomeChat) {
      workingChatIds.add(sig.chatId)
    }
    if (sig.taskKey) {
      workingTaskKeys.add(sig.taskKey)
    }
  }

  const runningPodTaskKeys = new Set<string>()
  const runningPodChatIds = new Set<string>()
  const runningPodItemUids = new Set<string>()
  const runningPodScopedItems = new Set<string>()
  const runningPodDispatchRefs = new Set<string>()
  for (const rec of podRecords) {
    if (rec.pod.status === 'running') {
      if (rec.taskKey) {
        runningPodTaskKeys.add(rec.taskKey)
      }
      if (rec.parentChatId && !isChatHome(rec.parentChatId, undefined, chatLookup)) {
        runningPodChatIds.add(rec.parentChatId)
      }
      if (rec.agentChatId && !isChatHome(rec.agentChatId, undefined, chatLookup)) {
        runningPodChatIds.add(rec.agentChatId)
      }
      for (const uid of rec.linkedItemUids) {
        runningPodItemUids.add(uid)
      }
      for (const scoped of rec.explicitScopedItemKeys ?? []) {
        runningPodScopedItems.add(scoped)
      }
      if (rec.botId) {
        const recScopeKey = getBotScopeKey(rec.botId, !rec.pod.hostId || rec.pod.hostId === 'local' ? null : rec.pod.hostId)
        for (const num of rec.explicitItemNumbers ?? []) {
          runningPodScopedItems.add(`${recScopeKey}::${num}`)
        }
      }
      const cleanDisp = normalizeDispatchRef(rec.dispatchRef ?? rec.pod.dispatchRef)
      if (cleanDisp) {
        runningPodDispatchRefs.add(cleanDisp)
      }
    }
  }

  const claimedPodIds = new Set<string>()
  const itemCountByBot = new Map<string, number>()
  for (const item of params.needsYouItems) {
    const scopeKey = getBotScopeKey(item.botId, item.server)
    itemCountByBot.set(scopeKey, (itemCountByBot.get(scopeKey) ?? 0) + 1)
  }
  for (const { bot } of openActiveItems) {
    const scopeKey = getBotScopeKey(bot.id, bot.server)
    itemCountByBot.set(scopeKey, (itemCountByBot.get(scopeKey) ?? 0) + 1)
  }

    for (const rec of params.completedDispatches ?? []) {
      if (!rec || rec.linkedToBotItem === true) continue
      const coordCid =
        typeof rec.coordinatorChatId === 'string' && rec.coordinatorChatId.trim()
          ? normalizeChatId(rec.coordinatorChatId)
          : null
      const isCoordHome = isChatHome(coordCid, undefined, chatLookup)
      const coordTitle =
        !isCoordHome && coordCid
          ? chatTitleByChatId.get(coordCid) ??
            (typeof rec.coordinatorTitle === 'string' ? rec.coordinatorTitle.trim() : '')
          : ''
      const rawTitle = typeof rec.taskTitle === 'string' ? rec.taskTitle.trim() : ''
      const rawBranch =
        typeof rec.branch === 'string' && rec.branch.trim()
          ? rec.branch.trim().replace(/^refs\/heads\//, '')
          : ''
      const resMd = typeof rec.resultMarkdown === 'string' ? rec.resultMarkdown : ''
      const links = extractExternalLinks(undefined, [rawTitle, resMd])
      const rks = extractRepoIdentityKeys({
        worktreeId: rec.worktreeId ?? null,
        links,
        texts: [rawTitle, resMd]
      })
      if (!isCoordHome && coordCid) recordChatRepoKeys(coordCid, rks)
      const resolvedTk = resolveContextualTaskKey(
        extractTaskKey(rawTitle, coordTitle) ?? extractBranchTaskKey(rawBranch),
        {
          chatIds: !isCoordHome && coordCid ? [coordCid] : [],
          repoKeys: rks,
          urlKeys: extractCanonicalBusinessUrlKeys(links)
        }
      )
      if (rks.length > 0) recordFinalTaskRepoSet(resolvedTk, new Set(rks))
    }

  const singleRepoChatMap = new Map<string, ReadonlySet<string>>()
  for (const [cid, rSet] of chatRepoKeysByChatId.entries()) {
    if (
      extractRepoDimensionSet(rSet, 'repo-slug:').size <= 1 &&
      extractRepoDimensionSet(rSet, 'repo-full:').size <= 1
    ) {
      singleRepoChatMap.set(cid, rSet)
    }
  }
  const crossRepoConflictedTaskKeys = new Set<string>()
  for (const [tk, sets] of observedRepoSetsByFinalTaskKey.entries()) {
    if (sets.length < 2) continue
    let conflicted = false
    for (let i = 0; i < sets.length && !conflicted; i++) {
      for (let j = i + 1; j < sets.length; j++) {
        if (doRepoIdentitiesConflict(sets[i], sets[j])) {
          conflicted = true
          break
        }
      }
    }
    if (conflicted) {
      crossRepoConflictedTaskKeys.add(tk)
    }
  }
  const disambiguatePipelineKeyForRepo = (
    baseKey: string,
    taskKey: string | null,
    repoKeys: ReadonlySet<string>,
    fallbackSalt?: string | null
  ): string => {
    if (!taskKey || !crossRepoConflictedTaskKeys.has(taskKey) || !baseKey.startsWith('task:')) {
      return baseKey
    }
    const repoTag = pickPrimaryRepoDisambiguator(repoKeys)
    if (repoTag) {
      return `${baseKey}@repo:${repoTag}`
    }
    return fallbackSalt ? `${baseKey}@scope:${fallbackSalt}` : baseKey
  }

  type PreparedRawCandidate = {
    zoneKind: 'needs_you' | 'open' | 'closed'
    inboxItem?: InboxItem
    bot: RawBotSummary
    rawItem: RawBotItem
    uid: string
    number: number | null
    chatId: string | null
    isHome: boolean
    rawChatTitle: string
    rawTitle: string
    description: string
    initialTaskKey: string | null
    taskKey: string | null
    repoKeys: Set<string>
    events: NormalizedDispatchEvent[]
    urlKeys: string[]
    pipelineKey: string
    timestamp: number
  }

  const prepareRawCandidate = (
    pair: { bot: RawBotSummary; rawItem: RawBotItem },
    zoneKind: 'open' | 'closed'
  ): PreparedRawCandidate => {
    const { bot, rawItem } = pair
    const uid = typeof rawItem.uid === 'string' ? rawItem.uid.trim() : ''
    const number =
      typeof rawItem.number === 'number' && Number.isFinite(rawItem.number) ? rawItem.number : null
    const rawChatId = typeof rawItem.chat?.id === 'string' ? rawItem.chat.id : ''
    const chatId = rawChatId ? normalizeChatId(rawChatId) : null
    const isHome = isChatHome(chatId, rawItem.chat?.kind, chatLookup)
    const rawChatTitle =
      (!isHome && typeof rawItem.chat?.title === 'string' ? rawItem.chat.title.trim() : '') ||
      (!isHome && chatId ? chatTitleByChatId.get(chatId) ?? '' : '')
    const rawTitle =
      typeof rawItem.title === 'string' && rawItem.title.trim()
        ? rawItem.title.trim()
        : number !== null
          ? `Item #${number}`
          : '任务'
    const description = typeof rawItem.description === 'string' ? rawItem.description : ''
    const closeNote = typeof rawItem.closeNote === 'string' ? rawItem.closeNote : ''
    const extractedLinks = extractExternalLinks(rawItem.links, [description, closeNote])
    const urlKeys = extractCanonicalBusinessUrlKeys(extractedLinks)
    const directRepoList = extractRepoIdentityKeys({
      links: extractedLinks,
      texts: [rawTitle, description, closeNote]
    })
    const candRepoSet = new Set<string>(directRepoList)
    if (candRepoSet.size === 0 && !isHome && chatId) {
      const chatRks = singleRepoChatMap.get(chatId)
      if (chatRks) {
        for (const rk of chatRks) candRepoSet.add(rk)
      }
    }
    const initialTaskKey = resolveContextualTaskKey(extractTaskKey(rawTitle, rawChatTitle), {
      chatIds: !isHome && chatId ? [chatId] : [],
      repoKeys: Array.from(candRepoSet),
      urlKeys
    })
    const { events, discoveredTaskKey } = collectChainEvents({
      taskKey: initialTaskKey,
      seedRepoKeys: candRepoSet,
      chatId,
      isHomeChat: isHome,
      allEvents,
      chatLookup,
      chatTaskKeyByChatId,
      eventRepoKeys,
      chatRepoKeysByChatId: singleRepoChatMap
    })
    const taskKey = discoveredTaskKey ?? initialTaskKey
    const threadId = events.find((e) => e.threadId)?.threadId ?? null
    const basePipelineKey = extractPipelineKey({
      taskKey,
      threadId,
      botId: getBotScopeKey(bot.id, bot.server),
      chatId,
      fallbackId: uid || (number !== null ? String(number) : null)
    })
    const pipelineKey = disambiguatePipelineKeyForRepo(
      basePipelineKey,
      taskKey,
      candRepoSet,
      chatId ?? (uid || (number !== null ? String(number) : null))
    )
    const timestamp = getItemTimestamp(rawItem)
    return {
      zoneKind,
      bot,
      rawItem,
      uid,
      number,
      chatId,
      isHome,
      rawChatTitle,
      rawTitle,
      description,
      initialTaskKey,
      taskKey,
      repoKeys: candRepoSet,
      events,
      urlKeys,
      pipelineKey,
      timestamp
    }
  }

  const prepareNeedsYouCandidate = (item: InboxItem): PreparedRawCandidate => {
    const itemServer = normalizeBotServer(item.server)
    const itemScopeKey = getBotScopeKey(item.botId, itemServer)
    const bot: RawBotSummary =
      botsByScopeKey.get(itemScopeKey) ??
      (!itemServer ? botsById.get(item.botId) : undefined) ?? {
        id: item.botId,
        name: item.botName,
        ...(itemServer ? { server: itemServer } : {})
      }
    const isHome = isChatHome(item.chatId, undefined, chatLookup)
    const rawChatTitle = !isHome ? chatTitleByChatId.get(item.chatId) ?? '' : ''
    const urlKeys = extractCanonicalBusinessUrlKeys(item.externalLinks ?? [])
    const directRepoList = extractRepoIdentityKeys({
      links: item.externalLinks ?? [],
      texts: [item.title, item.context]
    })
    const candRepoSet = new Set<string>(directRepoList)
    if (candRepoSet.size === 0 && !isHome && item.chatId) {
      const chatRks = singleRepoChatMap.get(item.chatId)
      if (chatRks) {
        for (const rk of chatRks) candRepoSet.add(rk)
      }
    }
    const initialTaskKey = resolveContextualTaskKey(
      item.taskKey ?? extractTaskKey(item.title, rawChatTitle),
      {
        chatIds: !isHome && item.chatId ? [item.chatId] : [],
        repoKeys: Array.from(candRepoSet),
        urlKeys
      }
    )
    const { events, discoveredTaskKey } = collectChainEvents({
      taskKey: initialTaskKey,
      seedRepoKeys: candRepoSet,
      chatId: item.chatId,
      isHomeChat: isHome,
      allEvents,
      chatLookup,
      chatTaskKeyByChatId,
      eventRepoKeys,
      chatRepoKeysByChatId: singleRepoChatMap
    })
    const taskKey = discoveredTaskKey ?? initialTaskKey
    const threadId = events.find((e) => e.threadId)?.threadId ?? null
    const basePipelineKey = extractPipelineKey({
      taskKey,
      threadId,
      botId: getBotScopeKey(item.botId, bot.server),
      chatId: item.chatId,
      fallbackId: item.uid
    })
    const pipelineKey = disambiguatePipelineKeyForRepo(
      basePipelineKey,
      taskKey,
      candRepoSet,
      item.chatId || item.uid
    )
    const syntheticRawItem: RawBotItem = {
      uid: item.uid,
      number: item.number,
      title: item.title,
      description: item.context,
      status: 'needs_you',
      chat: { id: item.chatId, kind: isHome ? 'home' : 'chat', title: rawChatTitle },
      updatedAt: item.updatedAt,
      createdAt: item.askedAt
    }
    return {
      zoneKind: 'needs_you',
      inboxItem: item,
      bot,
      rawItem: syntheticRawItem,
      uid: item.uid,
      number: item.number,
      chatId: item.chatId,
      isHome,
      rawChatTitle,
      rawTitle: item.title,
      description: item.context,
      initialTaskKey,
      taskKey,
      repoKeys: candRepoSet,
      events,
      urlKeys,
      pipelineKey,
      timestamp: item.updatedAt
    }
  }

  const preparedNeeds = params.needsYouItems.map(prepareNeedsYouCandidate)
  const preparedOpen = openActiveItems
    .filter((p) => {
      const uid = typeof p.rawItem.uid === 'string' ? p.rawItem.uid.trim() : ''
      return !(uid && upperItemUids.has(uid))
    })
    .map((p) => prepareRawCandidate(p, 'open'))
  const preparedClosed = closedRawItems
    .filter((p) => {
      const uid = typeof p.rawItem.uid === 'string' ? p.rawItem.uid.trim() : ''
      return !(uid && upperItemUids.has(uid))
    })
    .map((p) => prepareRawCandidate(p, 'closed'))

  // AC-01: Conflict-guarded connected components across Tier 1/2 (taskKey + bidirectional non-home handoff chain)
  // and Tier 3 (unique canonical business ticket URLs across distinct cross-Bot hierarchy levels).
  const allCandidates: PreparedRawCandidate[] = [
    ...preparedNeeds,
    ...preparedOpen,
    ...preparedClosed
  ]
  const parent = allCandidates.map((_, idx) => idx)
  const findRoot = (x: number): number => {
    let curr = x
    while (parent[curr] !== curr) {
      parent[curr] = parent[parent[curr]]
      curr = parent[curr]
    }
    return curr
  }
  const rootTaskKey = new Map<number, string | null>(
    allCandidates.map((c, idx) => [idx, c.taskKey])
  )
  const rootBotIds = new Map<number, Set<string>>(
    allCandidates.map((c, idx) => {
      const botsForCand = new Set<string>()
      if (c.bot.id) {
        botsForCand.add(getBotScopeKey(c.bot.id, c.bot.server))
      }
      for (const ev of c.events) {
        if (ev.fromActor?.botId) {
          botsForCand.add(getBotScopeKey(ev.fromActor.botId, ev.fromActor.server))
        }
        if (ev.toActor?.botId) {
          botsForCand.add(getBotScopeKey(ev.toActor.botId, ev.toActor.server))
        }
      }
      return [idx, botsForCand]
    })
  )
  const rootRepoKeys = new Map<number, Set<string>>(
    allCandidates.map((c, idx) => [idx, new Set(c.repoKeys)])
  )
  const tryUnion = (a: number, b: number): boolean => {
    const ra = findRoot(a)
    const rb = findRoot(b)
    if (ra === rb) {
      return true
    }
    const tkA = rootTaskKey.get(ra) ?? null
    const tkB = rootTaskKey.get(rb) ?? null
    if (tkA !== null && tkB !== null && tkA !== tkB) {
      return false
    }
    const reposA = rootRepoKeys.get(ra)
    const reposB = rootRepoKeys.get(rb)
    if (reposA && reposB && doRepoIdentitiesConflict(reposA, reposB)) {
      return false
    }
    parent[rb] = ra
    rootTaskKey.set(ra, tkA ?? tkB)
    rootTaskKey.delete(rb)
    const mergedRepos = reposA ?? new Set<string>()
    if (reposB) {
      for (const rk of reposB) mergedRepos.add(rk)
      rootRepoKeys.delete(rb)
    }
    rootRepoKeys.set(ra, mergedRepos)
    const botsA = rootBotIds.get(ra) ?? new Set<string>()
    const botsB = rootBotIds.get(rb)
    if (botsB) {
      for (const botId of botsB) {
        botsA.add(botId)
      }
      rootBotIds.delete(rb)
    }
    rootBotIds.set(ra, botsA)
    return true
  }

  // Guard against false merges when the SAME Bot has an older closed item and a newer open item
  // in DIFFERENT chats that happen to share a short code like `US-02` in their titles.
  // Cross-Bot handoffs (distinct bot IDs) and same-chat continuations remain unaffected.
  const isSameBotCrossChatClosedVsOpen = (idxA: number, idxB: number): boolean => {
    const a = allCandidates[idxA]
    const b = allCandidates[idxB]
    if (!a.bot.id || a.bot.id !== b.bot.id) {
      return false
    }
    const aClosed = a.zoneKind === 'closed'
    const bClosed = b.zoneKind === 'closed'
    if (aClosed === bClosed) {
      return false
    }
    if (a.chatId && b.chatId && a.chatId === b.chatId && !a.isHome && !b.isHome) {
      return false
    }
    // If either component already involves another Bot (e.g. Bot A done -> Bot B -> Bot A open),
    // allow merging via the cross-Bot relay chain.
    const botsA = rootBotIds.get(findRoot(idxA))
    const botsB = rootBotIds.get(findRoot(idxB))
    if ((botsA && botsA.size > 1) || (botsB && botsB.size > 1)) {
      return false
    }
    // If both components share an explicit repository identity (e.g. same repo PR/worktree + agile ticket),
    // preserve same-repo multi-round continuation (REQ-64 AC-3).
    const reposA = rootRepoKeys.get(findRoot(idxA))
    const reposB = rootRepoKeys.get(findRoot(idxB))
    if (reposA && reposB && reposA.size > 0 && reposB.size > 0) {
      for (const rk of reposA) {
        if (reposB.has(rk)) {
          return false
        }
      }
    }
    return true
  }

  // Tier 1 & Tier 2 union: same pipelineKey (taskKey / threadId / non-home chatId) or overlapping non-home event chat sets
  const indicesByPipelineKey = new Map<string, number[]>()
  const indicesByNonHomeChatId = new Map<string, number[]>()
  for (let i = 0; i < allCandidates.length; i++) {
    const cand = allCandidates[i]
    const prevListByKey = indicesByPipelineKey.get(cand.pipelineKey)
    if (prevListByKey) {
      for (const prevIdx of prevListByKey) {
        if (isSameBotCrossChatClosedVsOpen(prevIdx, i)) {
          continue
        }
        if (tryUnion(prevIdx, i)) break
      }
      prevListByKey.push(i)
    } else {
      indicesByPipelineKey.set(cand.pipelineKey, [i])
    }
    const chatIdsForCand = new Set<string>()
    if (cand.chatId && !cand.isHome) {
      chatIdsForCand.add(cand.chatId)
    }
    for (const ev of cand.events) {
      const f = ev.fromChatId ?? ev.fromActor?.chatId ?? null
      const t = ev.toChatId ?? ev.toActor?.chatId ?? null
      if (f && !isChatHome(f, undefined, chatLookup)) {
        chatIdsForCand.add(f)
      }
      if (t && !isChatHome(t, undefined, chatLookup)) {
        chatIdsForCand.add(t)
      }
    }
    for (const cid of chatIdsForCand) {
      const prevListByChat = indicesByNonHomeChatId.get(cid)
      if (prevListByChat) {
        for (const prevIdx of prevListByChat) {
          if (tryUnion(prevIdx, i)) break
        }
        prevListByChat.push(i)
      } else {
        indicesByNonHomeChatId.set(cid, [i])
      }
    }
  }

  // Tier 3 union: shared canonical business ticket URL (Notion Backlog page ID, GitHub/GitLab PR/Issue, Jira/Linear)
  // Guarded against:
  // 1) Cross-TaskID shared URLs (spanning >= 2 distinct TaskIDs)
  // 2) Cross-cluster same-Bot collisions (checked against live merged `rootBotIds` on every iteration)
  // 3) Taskless umbrella parent items whose non-shared URLs bridge >= 2 distinct TaskIDs
  // All URL keys are processed in deterministic lexicographical order for strict input-order independence.
  const candIndicesByUrlKey = new Map<string, number[]>()
  for (let i = 0; i < allCandidates.length; i++) {
    for (const uKey of allCandidates[i].urlKeys) {
      const list = candIndicesByUrlKey.get(uKey) ?? []
      list.push(i)
      candIndicesByUrlKey.set(uKey, list)
    }
  }

  const sortedUrlKeys = Array.from(candIndicesByUrlKey.keys()).sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0
  )

  const hasSameBotCollisionAcrossRoots = (roots: readonly number[]): boolean => {
    const seenRootByBot = new Map<string, number>()
    for (const r of roots) {
      const botsForRoot = rootBotIds.get(r)
      if (!botsForRoot) {
        continue
      }
      for (const botId of botsForRoot) {
        const prevRoot = seenRootByBot.get(botId)
        if (prevRoot !== undefined && prevRoot !== r) {
          return true
        }
        seenRootByBot.set(botId, r)
      }
    }
    return false
  }

  // Pre-detect taskless umbrella components before any Tier 3 union so they cannot arbitrarily attach
  // to whichever TaskID happens to be iterated first.
  const tier2Roots = new Set<number>()
  for (let i = 0; i < allCandidates.length; i++) {
    tier2Roots.add(findRoot(i))
  }
  const bridgeNeighborsByRoot = new Map<number, Set<number>>()
  for (const uKey of sortedUrlKeys) {
    const indices = candIndicesByUrlKey.get(uKey)!
    if (indices.length < 2) {
      continue
    }
    const distinctRoots = Array.from(new Set(indices.map((idx) => findRoot(idx))))
    if (distinctRoots.length < 2) {
      continue
    }
    const directTaskKeys = new Set<string>()
    for (const r of distinctRoots) {
      const tk = rootTaskKey.get(r)
      if (tk) {
        directTaskKeys.add(tk)
      }
    }
    if (directTaskKeys.size > 1 || hasSameBotCollisionAcrossRoots(distinctRoots)) {
      continue
    }
    for (const r of distinctRoots) {
      let neighbors = bridgeNeighborsByRoot.get(r)
      if (!neighbors) {
        neighbors = new Set<number>()
        bridgeNeighborsByRoot.set(r, neighbors)
      }
      for (const other of distinctRoots) {
        if (other !== r) {
          neighbors.add(other)
        }
      }
    }
  }

  // Step 1: Identify taskless roots that directly bridge >= 2 distinct TaskIDs via 1-hop URLs
  // so umbrella parents cannot contaminate innocent sibling taskless nodes on the same URL.
  const umbrellaTasklessRoots = new Set<number>()
  for (const r of tier2Roots) {
    if ((rootTaskKey.get(r) ?? null) !== null) {
      continue
    }
    const neighbors = bridgeNeighborsByRoot.get(r)
    if (!neighbors || neighbors.size === 0) {
      continue
    }
    const directReachableTasks = new Set<string>()
    for (const nb of neighbors) {
      const nbTask = rootTaskKey.get(nb)
      if (nbTask) {
        directReachableTasks.add(nbTask)
      }
    }
    if (directReachableTasks.size >= 2) {
      umbrellaTasklessRoots.add(r)
    }
  }

  // Step 2: Among remaining non-umbrella taskless roots, detect multi-hop taskless chains
  // that bridge >= 2 distinct TaskIDs without passing through already-excluded umbrella roots.
  const visitedTaskless = new Set<number>()
  for (const r of tier2Roots) {
    if ((rootTaskKey.get(r) ?? null) !== null || umbrellaTasklessRoots.has(r) || visitedTaskless.has(r)) {
      continue
    }
    const componentTaskless: number[] = []
    const touchedTaskKeys = new Set<string>()
    const queue: number[] = [r]
    visitedTaskless.add(r)
    while (queue.length > 0) {
      const curr = queue.shift()!
      componentTaskless.push(curr)
      const neighbors = bridgeNeighborsByRoot.get(curr)
      if (!neighbors) {
        continue
      }
      for (const nb of neighbors) {
        if (umbrellaTasklessRoots.has(nb)) {
          continue
        }
        const nbTask = rootTaskKey.get(nb) ?? null
        if (nbTask !== null) {
          touchedTaskKeys.add(nbTask)
        } else if (!visitedTaskless.has(nb)) {
          visitedTaskless.add(nb)
          queue.push(nb)
        }
      }
    }
    if (touchedTaskKeys.size >= 2) {
      for (const node of componentTaskless) {
        umbrellaTasklessRoots.add(node)
      }
    }
  }

  for (const uKey of sortedUrlKeys) {
    const indices = candIndicesByUrlKey.get(uKey)!
    if (indices.length < 2) {
      continue
    }
    const distinctRoots = Array.from(new Set(indices.map((idx) => findRoot(idx)))).filter(
      (r) => !umbrellaTasklessRoots.has(r)
    )
    if (distinctRoots.length < 2) {
      continue
    }
    const distinctTaskKeys = new Set<string>()
    for (const r of distinctRoots) {
      const tk = rootTaskKey.get(r)
      if (tk) {
        distinctTaskKeys.add(tk)
      }
    }
    if (distinctTaskKeys.size > 1) {
      continue
    }
    if (hasSameBotCollisionAcrossRoots(distinctRoots)) {
      continue
    }

    const head = distinctRoots[0]
    for (let k = 1; k < distinctRoots.length; k++) {
      tryUnion(head, distinctRoots[k])
    }
  }

  // Finalize unified clusters
  type UnifiedPipelineCluster = {
    root: number
    taskKey: string | null
    repoKeys: Set<string>
    pipelineKey: string
    needsEntries: PreparedRawCandidate[]
    openEntries: PreparedRawCandidate[]
    closedEntries: PreparedRawCandidate[]
    allEntries: PreparedRawCandidate[]
    nonHomeChatIds: Set<string>
    events: NormalizedDispatchEvent[]
    clusterBoundItems: ClusterBoundItem[]
  }

  const rawGroups = new Map<number, PreparedRawCandidate[]>()
  for (let i = 0; i < allCandidates.length; i++) {
    const r = findRoot(i)
    const list = rawGroups.get(r) ?? []
    list.push(allCandidates[i])
    rawGroups.set(r, list)
  }

  const clusters: UnifiedPipelineCluster[] = []
  for (const [r, entries] of rawGroups.entries()) {
    const seedChatIds = new Set<string>()
    const clusterRepoKeys = new Set<string>(rootRepoKeys.get(r) ?? [])
    for (const e of entries) {
      if (e.chatId && !e.isHome) {
        seedChatIds.add(e.chatId)
      }
      for (const rk of e.repoKeys) {
        clusterRepoKeys.add(rk)
      }
    }
    const primarySeed = [...entries].sort((a, b) => {
      const numA = a.number ?? Number.POSITIVE_INFINITY
      const numB = b.number ?? Number.POSITIVE_INFINITY
      if (numA !== numB) {
        return numA - numB
      }
      if (a.uid !== b.uid) {
        return a.uid < b.uid ? -1 : 1
      }
      if (a.bot.id !== b.bot.id) {
        return a.bot.id < b.bot.id ? -1 : 1
      }
      const chatA = a.chatId ?? ''
      const chatB = b.chatId ?? ''
      return chatA < chatB ? -1 : chatA > chatB ? 1 : 0
    })[0]
    const initialTk = rootTaskKey.get(r) ?? entries.find((e) => e.taskKey)?.taskKey ?? null
    const { events, discoveredTaskKey } = collectChainEvents({
      taskKey: initialTk,
      seedChatIds,
      seedRepoKeys: clusterRepoKeys,
      chatId: primarySeed.chatId,
      isHomeChat: primarySeed.isHome,
      allEvents,
      chatLookup,
      chatTaskKeyByChatId,
      eventRepoKeys,
      chatRepoKeysByChatId: singleRepoChatMap
    })
    const taskKey = discoveredTaskKey ?? initialTk
    const nonHomeChatIds = new Set<string>(seedChatIds)
    for (const ev of events) {
      const f = ev.fromChatId ?? ev.fromActor?.chatId ?? null
      const t = ev.toChatId ?? ev.toActor?.chatId ?? null
      if (f && !isChatHome(f, undefined, chatLookup)) {
        nonHomeChatIds.add(f)
      }
      if (t && !isChatHome(t, undefined, chatLookup)) {
        nonHomeChatIds.add(t)
      }
    }
    const threadId = events.find((ev) => ev.threadId)?.threadId ?? null
    const basePipelineKey = extractPipelineKey({
      taskKey,
      threadId,
      botId: getBotScopeKey(primarySeed.bot.id, primarySeed.bot.server),
      chatId: primarySeed.chatId,
      fallbackId: primarySeed.uid || (primarySeed.number !== null ? String(primarySeed.number) : null)
    })
    const pipelineKey = disambiguatePipelineKeyForRepo(
      basePipelineKey,
      taskKey,
      clusterRepoKeys,
      primarySeed.chatId ??
        (primarySeed.uid || (primarySeed.number !== null ? String(primarySeed.number) : null))
    )

    const clusterBoundItems: ClusterBoundItem[] = entries.map((e) => ({
      bot: e.bot,
      rawItem: e.rawItem,
      chatId: e.chatId,
      isHome: e.isHome
    }))

    clusters.push({
      root: r,
      taskKey,
      repoKeys: clusterRepoKeys,
      pipelineKey,
      needsEntries: entries.filter((e) => e.zoneKind === 'needs_you'),
      openEntries: entries.filter((e) => e.zoneKind === 'open'),
      closedEntries: entries.filter((e) => e.zoneKind === 'closed'),
      allEntries: entries,
      nonHomeChatIds,
      events,
      clusterBoundItems
    })
  }

  // Disambiguate colliding `pipelineKey` across distinct clusters (e.g. same-Bot cross-chat
  // closed item `#24` vs open item `#349` sharing a short code like `US-02`) so the closed
  // cluster is preserved in `completedPipelines` instead of being shadowed by `upperPipelineKeys`.
  {
    const clusterPriority = (c: (typeof clusters)[number]): number =>
      c.needsEntries.length > 0 ? 0 : c.openEntries.length > 0 ? 1 : 2
    const orderedClusters = [...clusters].sort((a, b) => clusterPriority(a) - clusterPriority(b))
    const usedClusterKeys = new Set<string>()
    for (const c of orderedClusters) {
      if (!usedClusterKeys.has(c.pipelineKey)) {
        usedClusterKeys.add(c.pipelineKey)
        continue
      }
      const anchorEntry = c.allEntries[0]
      const anchorToken =
        anchorEntry?.number !== null && anchorEntry?.number !== undefined
          ? String(anchorEntry.number)
          : anchorEntry?.uid || anchorEntry?.chatId || String(c.root)
      let candidateKey = `${c.pipelineKey}@item:${anchorToken}`
      let suffix = 2
      while (usedClusterKeys.has(candidateKey)) {
        candidateKey = `${c.pipelineKey}@item:${anchorToken}-${suffix++}`
      }
      c.pipelineKey = candidateKey
      usedClusterKeys.add(candidateKey)
    }
  }

  const upperPipelineKeys = new Set<string>()
  const enrichedByUid = new Map<string, InboxItem>()

  const chatTaskKeysFromOpenClusters = new Map<string, Set<string>>()
  for (const cluster of clusters) {
    if (!cluster.taskKey || (cluster.needsEntries.length === 0 && cluster.openEntries.length === 0)) {
      continue
    }
    for (const cid of cluster.nonHomeChatIds) {
      const set = chatTaskKeysFromOpenClusters.get(cid) ?? new Set<string>()
      set.add(cluster.taskKey)
      chatTaskKeysFromOpenClusters.set(cid, set)
    }
  }

  const collectClusterAttributionSets = (cluster: UnifiedPipelineCluster) => {
    const botScopeKeys = new Set(
      cluster.allEntries.map((e) => getBotScopeKey(e.bot.id, e.bot.server))
    )
    const localItemNumbers = new Set(
      cluster.allEntries
        .filter((e) => !normalizeBotServer(e.bot.server))
        .map((e) => e.number)
        .filter((n): n is number => n !== null)
    )
    const itemUids = new Set(cluster.allEntries.map((e) => e.uid).filter(Boolean))
    const scopedBotItemKeys = new Set<string>()
    const dispatchRefs = new Set<string>()
    const claimedChildTaskKeys = new Set<string>()
    for (const e of cluster.allEntries) {
      if (e.number !== null) {
        scopedBotItemKeys.add(`${getBotScopeKey(e.bot.id, e.bot.server)}::${e.number}`)
      }
      for (const dRef of extractItemDispatchRefs(e.rawItem)) {
        dispatchRefs.add(dRef)
      }
      for (const childTk of extractItemClaimedChildTaskKeys(e.rawItem)) {
        claimedChildTaskKeys.add(childTk)
      }
    }
    return {
      botScopeKeys,
      localItemNumbers,
      itemUids,
      scopedBotItemKeys,
      dispatchRefs,
      claimedChildTaskKeys
    }
  }

  type ChatTaskClaim = {
    taskKey: string | null
    claimedChildTaskKeys: ReadonlySet<string>
  }
  const upperOccupiedChatIds = new Set<string>()
  const upperChatClaimsByChatId = new Map<string, ChatTaskClaim[]>()
  const recordUpperChatClaim = (cid: string, claim: ChatTaskClaim): void => {
    upperOccupiedChatIds.add(cid)
    const list = upperChatClaimsByChatId.get(cid) ?? []
    list.push(claim)
    upperChatClaimsByChatId.set(cid, list)
  }
  const upperOccupiedItemUids = new Set<string>()
  const upperOccupiedScopedItems = new Set<string>()
  const upperOccupiedDispatchRefs = new Set<string>()

  // 1. Enrich Upper Zone (Needs You) clusters
  for (const cluster of clusters) {
    if (cluster.needsEntries.length === 0) {
      continue
    }
    upperPipelineKeys.add(cluster.pipelineKey)

    for (const sig of botHomeSignals) {
      if (
        (sig.chatId && !sig.isHomeChat && cluster.nonHomeChatIds.has(sig.chatId)) ||
        (cluster.taskKey && sig.taskKey === cluster.taskKey)
      ) {
        consumedSignalKeys.add(sig.signalKey)
      }
    }

    const {
      botScopeKeys,
      localItemNumbers,
      itemUids,
      scopedBotItemKeys,
      dispatchRefs,
      claimedChildTaskKeys
    } = collectClusterAttributionSets(cluster)
    const singleBotScopeKey = botScopeKeys.size === 1 ? Array.from(botScopeKeys)[0] : null
    const upperClaim: ChatTaskClaim = {
      taskKey: cluster.taskKey,
      claimedChildTaskKeys
    }

    for (const cid of cluster.nonHomeChatIds) {
      recordUpperChatClaim(cid, upperClaim)
    }
    for (const uid of itemUids) {
      upperOccupiedItemUids.add(uid)
    }
    for (const sk of scopedBotItemKeys) {
      upperOccupiedScopedItems.add(sk)
    }
    for (const dr of dispatchRefs) {
      upperOccupiedDispatchRefs.add(dr)
    }

    const matchedPodRecs = matchPodRecordsForTask({
      botScopeKeys,
      taskKey: cluster.taskKey,
      repoKeys: cluster.repoKeys,
      podRepoKeysByPodId,
      chatIds: cluster.nonHomeChatIds,
      localItemNumbers,
      itemUids,
      scopedBotItemKeys,
      dispatchRefs,
      claimedChildTaskKeys,
      conflictingChatTaskKeys: chatTaskKeysFromOpenClusters,
      singleBotScopeKeyForFallback: singleBotScopeKey,
      botItemCount: singleBotScopeKey ? (itemCountByBot.get(singleBotScopeKey) ?? 1) : 2,
      podRecords,
      claimedPodIds
    })

    const orderedNeedsEntries =
      cluster.needsEntries.length > 1
        ? [...cluster.needsEntries].sort((ca, cb) => {
            const a = ca.inboxItem!
            const b = cb.inboxItem!
            const numA =
              typeof a.number === 'number' && Number.isFinite(a.number)
                ? a.number
                : Number.POSITIVE_INFINITY
            const numB =
              typeof b.number === 'number' && Number.isFinite(b.number)
                ? b.number
                : Number.POSITIVE_INFINITY
            if (numA !== numB) return numA - numB
            if (a.askedAt !== b.askedAt) return a.askedAt - b.askedAt
            return a.uid.localeCompare(b.uid)
          })
        : cluster.needsEntries

    const podRecordsByNeedUid = new Map<string, WorktreePodRecord[]>()
    if (orderedNeedsEntries.length <= 1) {
      if (orderedNeedsEntries.length === 1) {
        podRecordsByNeedUid.set(orderedNeedsEntries[0].inboxItem!.uid, matchedPodRecs)
      }
    } else {
      const entryMetas = orderedNeedsEntries.map((cand) => {
        const it = cand.inboxItem!
        const num = typeof it.number === 'number' && Number.isFinite(it.number) ? it.number : null
        const itemServer = normalizeBotServer(it.server ?? cand.bot.server)
        return {
          uid: it.uid,
          num,
          botId: it.botId,
          botScopeKey: getBotScopeKey(it.botId, itemServer),
          isRemote: Boolean(itemServer),
          chatId: it.chatId,
          ownDispatchRefs: new Set(extractItemDispatchRefs(cand.rawItem))
        }
      })
      for (const m of entryMetas) {
        podRecordsByNeedUid.set(m.uid, [])
      }
      for (const rec of matchedPodRecs) {
        const isLocalPod = !rec.pod.hostId || rec.pod.hostId === 'local'
        const recScopeKey = rec.botId
          ? getBotScopeKey(rec.botId, isLocalPod ? null : rec.pod.hostId)
          : null
        const cleanRecDispatch = normalizeDispatchRef(rec.dispatchRef ?? rec.pod.dispatchRef)
        const explicitNums = rec.explicitItemNumbers ?? []
        const explicitScoped = rec.explicitScopedItemKeys ?? []
        let targetMeta = entryMetas.find(
          (m) =>
            rec.linkedItemUids.includes(m.uid) ||
            (m.num !== null &&
              (explicitScoped.includes(`${m.botScopeKey}::${m.num}`) ||
                ((!isLocalPod || !m.isRemote) &&
                  (!recScopeKey || recScopeKey === m.botScopeKey) &&
                  (explicitNums.includes(m.num) || rec.linkedItemNumbers.includes(m.num))))) ||
            Boolean(cleanRecDispatch && m.ownDispatchRefs.has(cleanRecDispatch))
        )
        if (!targetMeta) {
          targetMeta =
            entryMetas.find(
              (m) =>
                Boolean(m.chatId) &&
                (rec.parentChatId === m.chatId || rec.agentChatId === m.chatId)
            ) ?? entryMetas[0]
        }
        podRecordsByNeedUid.get(targetMeta.uid)!.push(rec)
      }
    }

    const claimedClusterDispatchRefs = new Set<string>()
    for (const needCand of orderedNeedsEntries) {
      const item = needCand.inboxItem!
      let rawItemForCard = needCand.rawItem
      if (
        orderedNeedsEntries.length > 1 &&
        rawItemForCard &&
        Array.isArray(rawItemForCard.links) &&
        rawItemForCard.links.length > 0
      ) {
        const filteredLinks = rawItemForCard.links.filter((lnk) => {
          if (!lnk || typeof lnk !== 'object' || lnk.kind !== 'dispatch') {
            return true
          }
          const cleanRef = normalizeDispatchRef(lnk.ref)
          if (!cleanRef) {
            return true
          }
          if (claimedClusterDispatchRefs.has(cleanRef)) {
            return false
          }
          claimedClusterDispatchRefs.add(cleanRef)
          return true
        })
        if (filteredLinks.length !== rawItemForCard.links.length) {
          rawItemForCard = { ...rawItemForCard, links: filteredLinks }
        }
      }
      const cleanTitle = cleanPipelineTitle(item.title, cluster.taskKey, botsByNameLower)
      const itemServer = normalizeBotServer(item.server ?? needCand.bot.server)
      const relayChain = buildRelayChain({
        currentBot: {
          id: item.botId,
          name: item.botName,
          ...(itemServer ? { server: itemServer } : {})
        },
        currentChatId: item.chatId,
        isWaitingOwner: true,
        askedAt: item.askedAt,
        updatedAt: item.updatedAt,
        events: cluster.events,
        titleCandidates: [needCand.rawChatTitle, item.title],
        botsByNameLower,
        openChatIdsByBotId,
        fetchedChatsBotIds,
        currentSummary: truncateSingleLine(cleanTitle, MAX_HANDOFF_SUMMARY_CHARS),
        currentAssignmentSummary: cleanTitle,
        currentOutputMarkdown: item.context || null,
        chatLookup,
        itemsByChatId,
        itemsByBotTaskKey,
        clusterItems: cluster.clusterBoundItems,
        currentRawItem: rawItemForCard,
        taskKey: cluster.taskKey,
        podRecords: podRecordsByNeedUid.get(item.uid) ?? [],
        workingChatIds,
        chatTriggerOrigins: resolvedChatTriggerOrigins
      })
      for (const node of relayChain) {
        if (node.roleKind === 'bot' && node.chatId && !node.isHomeChat) {
          recordUpperChatClaim(node.chatId, upperClaim)
        }
        if (node.roleKind === 'bot' && node.botId && node.itemNumber != null) {
          upperOccupiedScopedItems.add(`${getBotScopeKey(node.botId, node.server)}::${node.itemNumber}`)
        }
      }
      const allPods = relayChain.flatMap((n) => n.workerPods ?? [])
      const headRole = relayChain[0]?.roleKind
      const itemTriggerKind: PipelineTriggerKind | undefined =
        headRole === 'automation' || headRole === 'system' ? headRole : item.triggerKind
      enrichedByUid.set(item.uid, {
        ...item,
        ...(itemServer ? { server: itemServer } : {}),
        taskKey: cluster.taskKey,
        pipelineKey: cluster.pipelineKey,
        ...(itemTriggerKind ? { triggerKind: itemTriggerKind } : {}),
        relayChain,
        ...(allPods.length > 0 ? { workerPods: allPods } : {})
      })
    }
  }

  const enrichedItems: InboxItem[] = params.needsYouItems.map(
    (it) => enrichedByUid.get(it.uid) ?? it
  )

  // Determine orphan-waiting rollups into Completed Zone
  const rolledUpCompletedKeys = new Set<string>()
  for (const cluster of clusters) {
    if (cluster.needsEntries.length > 0 || cluster.closedEntries.length === 0) {
      continue
    }
    const latestClosed = [...cluster.closedEntries].sort((a, b) => b.timestamp - a.timestamp)[0]
    const tk = cluster.taskKey
    if (tk && (workingTaskKeys.has(tk) || runningPodTaskKeys.has(tk))) {
      continue
    }
    if (cluster.openEntries.length === 0) {
      rolledUpCompletedKeys.add(cluster.pipelineKey)
      continue
    }
    const hasLiveChatOrPod =
      Array.from(cluster.nonHomeChatIds).some(
        (cid) => workingChatIds.has(cid) || runningPodChatIds.has(cid)
      ) ||
      cluster.openEntries.some(
        (o) =>
          (o.uid && runningPodItemUids.has(o.uid)) ||
          (o.number !== null &&
            runningPodScopedItems.has(`${getBotScopeKey(o.bot.id, o.bot.server)}::${o.number}`)) ||
          extractItemDispatchRefs(o.rawItem).some((dr) => runningPodDispatchRefs.has(dr))
      )
    if (hasLiveChatOrPod) {
      continue
    }
    const hasActiveDispatchOnOpen = cluster.openEntries.some((o) =>
      extractDispatchPodsFromItem(o.rawItem, params.nowMs).some((p) => p.status === 'running')
    )
    if (hasActiveDispatchOnOpen) {
      continue
    }
    const hasOpenInProgress = cluster.openEntries.some((o) => o.rawItem.status === 'in_progress')
    if (hasOpenInProgress) {
      continue
    }
    const transferEvents = cluster.events.filter(
      (ev) =>
        ev.type !== 'status' &&
        ev.type !== 'worker_done' &&
        Boolean(ev.fromActor?.botId) &&
        Boolean(ev.toActor?.botId) &&
        getBotScopeKey(ev.fromActor!.botId!, ev.fromActor!.server) !==
          getBotScopeKey(ev.toActor!.botId!, ev.toActor!.server)
    )
    const closedBotScopeKeys = new Set(
      cluster.closedEntries.map((c) => getBotScopeKey(c.bot.id, c.bot.server))
    )
    const canReachClosedBot = (startBotScopeKey: string): boolean => {
      const visited = new Set<string>([startBotScopeKey])
      const queue: string[] = [startBotScopeKey]
      while (queue.length > 0) {
        const curr = queue.shift()!
        for (const ev of transferEvents) {
          const fromScope = ev.fromActor?.botId
            ? getBotScopeKey(ev.fromActor.botId, ev.fromActor.server)
            : ''
          const toScope = ev.toActor?.botId
            ? getBotScopeKey(ev.toActor.botId, ev.toActor.server)
            : ''
          if (fromScope === curr && toScope) {
            if (closedBotScopeKeys.has(toScope)) {
              return true
            }
            if (!visited.has(toScope)) {
              visited.add(toScope)
              queue.push(toScope)
            }
          }
        }
      }
      return false
    }

    const allOpenAreUpstreamOrphanWaiting = cluster.openEntries.every((o) => {
      if (o.rawItem.status !== 'waiting') {
        return false
      }
      const openScopeKey = getBotScopeKey(o.bot.id, o.bot.server)
      let lastOutgoingIdx = -1
      let lastIncomingIdx = -1
      for (let i = 0; i < transferEvents.length; i++) {
        const ev = transferEvents[i]
        const fromScope = ev.fromActor?.botId
          ? getBotScopeKey(ev.fromActor.botId, ev.fromActor.server)
          : ''
        const toScope = ev.toActor?.botId
          ? getBotScopeKey(ev.toActor.botId, ev.toActor.server)
          : ''
        if (fromScope === openScopeKey) {
          lastOutgoingIdx = i
        }
        if (toScope === openScopeKey) {
          lastIncomingIdx = i
        }
      }
      // Downstream recipient (e.g. `latestClosed -> o` dispatch or rework rejection back to `o`)
      // that has not handed off further downstream MUST stay in activePipelines.
      if (lastIncomingIdx > lastOutgoingIdx) {
        return false
      }
      const receivedAfterClose = transferEvents.some(
        (ev) =>
          (ev.toActor?.botId ? getBotScopeKey(ev.toActor.botId, ev.toActor.server) : '') ===
            openScopeKey && ev.timestamp > latestClosed.timestamp
      )
      if (receivedAfterClose) {
        return false
      }
      if (lastOutgoingIdx >= 0) {
        return canReachClosedBot(openScopeKey)
      }
      // Without cross-Bot transfer events, only roll up strictly older upstream waiting items
      // (never a newer downstream item with higher number).
      if (o.number !== null && latestClosed.number !== null) {
        return o.number < latestClosed.number && o.timestamp <= latestClosed.timestamp
      }
      return o.timestamp < latestClosed.timestamp
    })
    if (allOpenAreUpstreamOrphanWaiting) {
      rolledUpCompletedKeys.add(cluster.pipelineKey)
    }
  }

  // 2. Build Middle Zone (Active Pipelines) from active clusters
  const activePipelines: ActivePipelineItem[] = []
  const seenLowerKeys = new Set<string>()
  const activeClusters = clusters
    .filter(
      (c) =>
        c.needsEntries.length === 0 &&
        c.openEntries.length > 0 &&
        !upperPipelineKeys.has(c.pipelineKey) &&
        !rolledUpCompletedKeys.has(c.pipelineKey)
    )
    .sort((a, b) => {
      const maxA = Math.max(...a.openEntries.map((e) => e.timestamp))
      const maxB = Math.max(...b.openEntries.map((e) => e.timestamp))
      if (maxB !== maxA) {
        return maxB - maxA
      }
      return a.pipelineKey.localeCompare(b.pipelineKey)
    })

  const activeIdxByChatId = new Map<string, number>()
  const activeIndicesByChatId = new Map<string, number[]>()
  const activeClaimedChildTaskKeysByIdx = new Map<number, ReadonlySet<string>>()
  const recordActiveChatIdx = (cid: string, pIdx: number): void => {
    if (!activeIdxByChatId.has(cid)) {
      activeIdxByChatId.set(cid, pIdx)
    }
    const list = activeIndicesByChatId.get(cid) ?? []
    if (!list.includes(pIdx)) {
      list.push(pIdx)
      activeIndicesByChatId.set(cid, list)
    }
  }
  const activeIdxByItemUid = new Map<string, number>()
  const activeIdxByScopedItem = new Map<string, number>()
  const activeIdxByDispatchRef = new Map<string, number>()

  for (const cluster of activeClusters) {
    if (seenLowerKeys.has(cluster.pipelineKey)) {
      continue
    }
    seenLowerKeys.add(cluster.pipelineKey)

    const {
      botScopeKeys,
      localItemNumbers,
      itemUids,
      scopedBotItemKeys,
      dispatchRefs,
      claimedChildTaskKeys
    } = collectClusterAttributionSets(cluster)
    const singleBotScopeKey = botScopeKeys.size === 1 ? Array.from(botScopeKeys)[0] : null

    const matchedPodRecs = matchPodRecordsForTask({
      botScopeKeys,
      taskKey: cluster.taskKey,
      repoKeys: cluster.repoKeys,
      podRepoKeysByPodId,
      chatIds: cluster.nonHomeChatIds,
      localItemNumbers,
      itemUids,
      scopedBotItemKeys,
      dispatchRefs,
      claimedChildTaskKeys,
      conflictingChatTaskKeys: chatTaskKeysFromOpenClusters,
      singleBotScopeKeyForFallback: singleBotScopeKey,
      botItemCount: singleBotScopeKey ? (itemCountByBot.get(singleBotScopeKey) ?? 1) : 2,
      podRecords,
      claimedPodIds
    })

    const matchedSignals: BotHomeWorkingSignal[] = []
    for (const sig of botHomeSignals) {
      if (consumedSignalKeys.has(sig.signalKey)) {
        continue
      }
      const sigScopeKey = getBotScopeKey(sig.botId, null)
      const matchByChat = Boolean(
        sig.chatId && !sig.isHomeChat && cluster.nonHomeChatIds.has(sig.chatId)
      )
      const matchByTask = Boolean(cluster.taskKey && sig.taskKey === cluster.taskKey)
      const matchBySingleBot =
        singleBotScopeKey !== null &&
        sigScopeKey === singleBotScopeKey &&
        (itemCountByBot.get(singleBotScopeKey) ?? 0) === 1 &&
        !sig.taskKey &&
        (sig.isHomeChat ||
          !sig.chatId ||
          cluster.nonHomeChatIds.has(sig.chatId) ||
          !chatLookup.has(sig.chatId))
      if (matchByChat || matchByTask || matchBySingleBot) {
        consumedSignalKeys.add(sig.signalKey)
        matchedSignals.push(sig)
      }
    }

    // Preliminary frontline seed before building full relayChain
    const preliminarySeed = [...cluster.openEntries].sort((a, b) => {
      const stageDiff = itemStageOrderRank(b.rawItem.status) - itemStageOrderRank(a.rawItem.status)
      if (stageDiff !== 0) {
        return stageDiff
      }
      if ((b.number ?? 0) !== (a.number ?? 0)) {
        return (b.number ?? 0) - (a.number ?? 0)
      }
      return b.timestamp - a.timestamp
    })[0]

    const seedScopeKey = getBotScopeKey(preliminarySeed.bot.id, preliminarySeed.bot.server)
    const seedIsRemote = Boolean(normalizeBotServer(preliminarySeed.bot.server))
    const workingBotIdsForPipe = new Set(matchedSignals.map((s) => getBotScopeKey(s.botId, null)))
    const hasRunningLivePod = matchedPodRecs.some((r) => r.pod.status === 'running')
    const hasRunningDispatchPod = cluster.openEntries.some((o) =>
      extractDispatchPodsFromItem(o.rawItem, params.nowMs).some((p) => p.status === 'running')
    )
    const seedIsWorking =
      (hasRunningLivePod &&
        matchedPodRecs.some((r) => {
          const isLocalPod = !r.pod.hostId || r.pod.hostId === 'local'
          const rScope = r.botId
            ? getBotScopeKey(r.botId, isLocalPod ? null : r.pod.hostId)
            : null
          return rScope ? rScope === seedScopeKey : !seedIsRemote
        })) ||
      extractDispatchPodsFromItem(preliminarySeed.rawItem, params.nowMs).some((p) => p.status === 'running') ||
      workingBotIdsForPipe.has(seedScopeKey) ||
      Boolean(preliminarySeed.chatId && !preliminarySeed.isHome && workingChatIds.has(preliminarySeed.chatId))

    const updatedAt = Math.max(
      ...cluster.openEntries.map((o) =>
        toEpochMs(o.rawItem.updatedAt, toEpochMs(o.rawItem.lastActivityAt, params.nowMs))
      ),
      ...matchedSignals.map((s) => s.updatedAt)
    )
    const seedCleanTitle = cleanPipelineTitle(
      preliminarySeed.rawTitle,
      cluster.taskKey,
      botsByNameLower
    )
    const seedSignal =
      matchedSignals.find((s) => getBotScopeKey(s.botId, null) === seedScopeKey) ?? null
    const seedWaitNote = !seedIsWorking ? extractRawWaitText(preliminarySeed.rawItem.wait) : null

    const titleCandidates = cluster.openEntries.flatMap((o) => [o.rawChatTitle, o.rawTitle])
    const relayChain = buildRelayChain({
      currentBot: {
        id: preliminarySeed.bot.id,
        name: preliminarySeed.bot.name,
        ...(preliminarySeed.bot.server ? { server: preliminarySeed.bot.server } : {})
      },
      currentChatId: preliminarySeed.chatId,
      isWaitingOwner: false,
      isTailWorking: seedIsWorking,
      updatedAt,
      events: cluster.events,
      titleCandidates,
      botsByNameLower,
      openChatIdsByBotId,
      fetchedChatsBotIds,
      currentSummary:
        matchedPodRecs[0]?.pod.taskSummary ||
        truncateSingleLine(seedCleanTitle, MAX_HANDOFF_SUMMARY_CHARS) ||
        seedSignal?.questionSummary,
      currentAssignmentSummary: seedCleanTitle || seedSignal?.questionSummary,
      currentOutputMarkdown: seedSignal?.latestReply ?? null,
      currentWaitingNote: seedWaitNote,
      chatLookup,
      itemsByChatId,
      itemsByBotTaskKey,
      clusterItems: cluster.clusterBoundItems,
      taskKey: cluster.taskKey,
      podRecords: matchedPodRecs,
      workingChatIds,
      workingBotIds: workingBotIdsForPipe,
      chatTriggerOrigins: resolvedChatTriggerOrigins
    })

    // AC-04: Lock card frontline identity strictly by frontline activity priority on the constructed chain
    const { frontlineNode, frontlineCand } = pickFrontlineNodeAndCandidate(
      relayChain,
      cluster.openEntries
    )
    const allChainPods = relayChain.flatMap((n) => n.workerPods ?? [])
    const anyRunningPod =
      hasRunningLivePod ||
      hasRunningDispatchPod ||
      allChainPods.some((p) => p.status === 'running')
    const anyNodeWorking =
      anyRunningPod || relayChain.some((n) => n.visualState === 'working')
    const hasActiveNode = relayChain.some(
      (n) =>
        n.visualState === 'working' ||
        n.visualState === 'waiting_owner' ||
        n.itemStatus === 'in_progress' ||
        n.itemStatus === 'needs_you'
    )
    const hasOpenInProgress = cluster.openEntries.some(
      (e) => e.rawItem.status === 'in_progress' || e.rawItem.status === 'needs_you'
    )
    const hasWaitingSignal =
      (frontlineNode?.itemStatus ?? frontlineCand.rawItem.status) === 'waiting' ||
      relayChain.some((n) => n.visualState === 'waiting' || n.itemStatus === 'waiting') ||
      cluster.openEntries.some((e) => e.rawItem.status === 'waiting')

    const status: ActivePipelineStatus = anyRunningPod
      ? 'worker_running'
      : anyNodeWorking
        ? 'working'
        : !hasActiveNode && !hasOpenInProgress && hasWaitingSignal
          ? 'waiting'
          : 'in_progress'

    const cleanTitle = cleanPipelineTitle(frontlineCand.rawTitle, cluster.taskKey, botsByNameLower)
    const waitingNote = !anyNodeWorking
      ? (frontlineNode?.waitingNote ?? extractRawWaitText(frontlineCand.rawItem.wait))
      : null

    let externalLinks: InboxExternalLink[] = []
    for (const entry of cluster.allEntries) {
      externalLinks = mergeLinks(
        externalLinks,
        extractExternalLinks(entry.rawItem.links, [entry.description])
      )
    }
    externalLinks = mergeLinks(
      externalLinks,
      relayChain.flatMap((n) => n.links)
    )

    const activeFrontlineServer = normalizeBotServer(
      frontlineNode?.server ?? frontlineCand.bot.server
    )
    const pipeIdx = activePipelines.length
    activePipelines.push({
      pipelineKey: cluster.pipelineKey,
      taskKey: cluster.taskKey,
      title: cleanTitle,
      status,
      currentBotId: frontlineNode?.botId ?? frontlineCand.bot.id,
      currentBotName: frontlineNode?.displayName ?? frontlineCand.bot.name,
      ...(activeFrontlineServer ? { server: activeFrontlineServer } : {}),
      currentChatId: frontlineNode?.chatId ?? frontlineCand.chatId,
      itemNumber: frontlineNode?.itemNumber ?? frontlineCand.number,
      relayChain,
      workerPods: allChainPods,
      waitingNote,
      externalLinks,
      updatedAt
    })

    activeClaimedChildTaskKeysByIdx.set(pipeIdx, claimedChildTaskKeys)
    for (const cid of cluster.nonHomeChatIds) {
      recordActiveChatIdx(cid, pipeIdx)
    }
    for (const uid of itemUids) {
      if (!activeIdxByItemUid.has(uid)) {
        activeIdxByItemUid.set(uid, pipeIdx)
      }
    }
    for (const sk of scopedBotItemKeys) {
      if (!activeIdxByScopedItem.has(sk)) {
        activeIdxByScopedItem.set(sk, pipeIdx)
      }
    }
    for (const dr of dispatchRefs) {
      if (!activeIdxByDispatchRef.has(dr)) {
        activeIdxByDispatchRef.set(dr, pipeIdx)
      }
    }
    for (const node of relayChain) {
      if (node.roleKind === 'bot' && node.chatId && !node.isHomeChat) {
        recordActiveChatIdx(node.chatId, pipeIdx)
      }
      if (node.roleKind === 'bot' && node.botId && node.itemNumber != null) {
        const sk = `${getBotScopeKey(node.botId, node.server)}::${node.itemNumber}`
        if (!activeIdxByScopedItem.has(sk)) {
          activeIdxByScopedItem.set(sk, pipeIdx)
        }
      }
      for (const wp of node.workerPods ?? []) {
        const cleanWpDisp = normalizeDispatchRef(wp.dispatchRef)
        if (cleanWpDisp && !activeIdxByDispatchRef.has(cleanWpDisp)) {
          activeIdxByDispatchRef.set(cleanWpDisp, pipeIdx)
        }
      }
    }
  }

  // 3. Build Middle Zone entries for active WorkerPods without a matching Bot Item
  const isPodTaskCompatibleWithOwner = (
    podTaskKey: string | null,
    ownerTaskKey: string | null,
    claimedChildren?: ReadonlySet<string>
  ): boolean => {
    if (!podTaskKey || !ownerTaskKey || podTaskKey === ownerTaskKey) {
      return true
    }
    return Boolean(claimedChildren?.has(podTaskKey))
  }

  const findCompatibleActiveIdxByChatId = (
    cid: string,
    podTaskKey: string | null
  ): number | null => {
    const indices = activeIndicesByChatId.get(cid)
    if (!indices || indices.length === 0) {
      return null
    }
    for (const idx of indices) {
      const pipe = activePipelines[idx]
      if (
        pipe &&
        isPodTaskCompatibleWithOwner(
          podTaskKey,
          pipe.taskKey,
          activeClaimedChildTaskKeysByIdx.get(idx)
        )
      ) {
        return idx
      }
    }
    return null
  }

  const isChatOccupiedByCompatibleUpper = (
    cid: string,
    podTaskKey: string | null
  ): boolean => {
    const claims = upperChatClaimsByChatId.get(cid)
    if (!claims || claims.length === 0) {
      return false
    }
    return claims.some((claim) =>
      isPodTaskCompatibleWithOwner(podTaskKey, claim.taskKey, claim.claimedChildTaskKeys)
    )
  }

  const findDirectActivePipelineIdxForPod = (rec: WorktreePodRecord): number | null => {
    const cleanDisp = normalizeDispatchRef(rec.dispatchRef ?? rec.pod.dispatchRef)
    if (cleanDisp && activeIdxByDispatchRef.has(cleanDisp)) {
      return activeIdxByDispatchRef.get(cleanDisp)!
    }
    for (const uid of rec.linkedItemUids) {
      if (activeIdxByItemUid.has(uid)) {
        return activeIdxByItemUid.get(uid)!
      }
    }
    for (const sk of rec.explicitScopedItemKeys ?? []) {
      if (activeIdxByScopedItem.has(sk)) {
        return activeIdxByScopedItem.get(sk)!
      }
    }
    if (rec.botId) {
      const recScopeKey = getBotScopeKey(
        rec.botId,
        !rec.pod.hostId || rec.pod.hostId === 'local' ? null : rec.pod.hostId
      )
      for (const num of rec.explicitItemNumbers ?? []) {
        const sk = `${recScopeKey}::${num}`
        if (activeIdxByScopedItem.has(sk)) {
          return activeIdxByScopedItem.get(sk)!
        }
      }
    }
    if (rec.parentChatId && !isChatHome(rec.parentChatId, undefined, chatLookup)) {
      const matchedParentIdx = findCompatibleActiveIdxByChatId(rec.parentChatId, rec.taskKey)
      if (matchedParentIdx !== null) {
        return matchedParentIdx
      }
    }
    if (rec.agentChatId && !isChatHome(rec.agentChatId, undefined, chatLookup)) {
      const matchedAgentIdx = findCompatibleActiveIdxByChatId(rec.agentChatId, rec.taskKey)
      if (matchedAgentIdx !== null) {
        return matchedAgentIdx
      }
    }
    return null
  }

  const isPodDirectlyOccupiedByUpperZone = (rec: WorktreePodRecord): boolean => {
    const cleanDisp = normalizeDispatchRef(rec.dispatchRef ?? rec.pod.dispatchRef)
    if (cleanDisp && upperOccupiedDispatchRefs.has(cleanDisp)) {
      return true
    }
    if (rec.linkedItemUids.some((uid) => upperOccupiedItemUids.has(uid))) {
      return true
    }
    if ((rec.explicitScopedItemKeys ?? []).some((sk) => upperOccupiedScopedItems.has(sk))) {
      return true
    }
    if (
      rec.botId &&
      (rec.explicitItemNumbers ?? []).some((num) =>
        upperOccupiedScopedItems.has(
          `${getBotScopeKey(rec.botId!, !rec.pod.hostId || rec.pod.hostId === 'local' ? null : rec.pod.hostId)}::${num}`
        )
      )
    ) {
      return true
    }
    if (
      rec.parentChatId &&
      !isChatHome(rec.parentChatId, undefined, chatLookup) &&
      isChatOccupiedByCompatibleUpper(rec.parentChatId, rec.taskKey)
    ) {
      return true
    }
    if (
      rec.agentChatId &&
      !isChatHome(rec.agentChatId, undefined, chatLookup) &&
      isChatOccupiedByCompatibleUpper(rec.agentChatId, rec.taskKey)
    ) {
      return true
    }
    return false
  }

  const isRawItemOccupied = (rawItem: RawBotItem, ownerBotId?: string): boolean => {
    if (rawItem.status === 'done' || rawItem.status === 'canceled') {
      return false
    }
    const uid = typeof rawItem.uid === 'string' ? rawItem.uid.trim() : ''
    if (uid && (upperOccupiedItemUids.has(uid) || activeIdxByItemUid.has(uid))) {
      return true
    }
    const num = typeof rawItem.number === 'number' && Number.isFinite(rawItem.number) ? rawItem.number : null
    if (ownerBotId && num !== null) {
      const sk = `${ownerBotId}::${num}`
      if (upperOccupiedScopedItems.has(sk) || activeIdxByScopedItem.has(sk)) {
        return true
      }
    }
    const rawChatId =
      rawItem.chat && typeof rawItem.chat === 'object' && typeof rawItem.chat.id === 'string'
        ? normalizeChatId(rawItem.chat.id)
        : ''
    if (
      rawChatId &&
      !isChatHome(rawChatId, rawItem.chat?.kind, chatLookup) &&
      (upperOccupiedChatIds.has(rawChatId) || activeIdxByChatId.has(rawChatId))
    ) {
      return true
    }
    return false
  }

  const stage3ItemsByChatId = new Map<string, RawBotItem>()
  for (const [cid, item] of itemsByChatId.entries()) {
    const chatHit = chatLookup.get(cid)
    const ownerBotScope = chatHit ? getBotScopeKey(chatHit.botId, chatHit.server) : undefined
    if (!isRawItemOccupied(item, ownerBotScope)) {
      stage3ItemsByChatId.set(cid, item)
    }
  }
  const stage3ItemsByBotTaskKey = new Map<string, RawBotItem>()
  for (const [btKey, item] of itemsByBotTaskKey.entries()) {
    const lastSep = btKey.lastIndexOf('::')
    const ownerBotScope = lastSep > 0 ? btKey.slice(0, lastSep) : undefined
    if (!isRawItemOccupied(item, ownerBotScope)) {
      stage3ItemsByBotTaskKey.set(btKey, item)
    }
  }

  const orphanPodsByGroup = new Map<string, WorktreePodRecord[]>()
  for (const rec of podRecords) {
    if (claimedPodIds.has(rec.pod.podId)) {
      continue
    }
    const directActiveIdx = findDirectActivePipelineIdxForPod(rec)
    if (directActiveIdx !== null) {
      claimedPodIds.add(rec.pod.podId)
      mergeOrphanPodsIntoActivePipeline(activePipelines[directActiveIdx], [rec])
      continue
    }
    if (isPodDirectlyOccupiedByUpperZone(rec)) {
      claimedPodIds.add(rec.pod.podId)
      continue
    }
    const botKey = rec.botId ?? rec.botName ?? 'worker'
    const isParentHome = isChatHome(rec.parentChatId, undefined, chatLookup)
    const nonHomeParentChat = !isParentHome ? rec.parentChatId : null
    const podRks = podRepoKeysByPodId.get(rec.pod.podId) ?? new Set<string>()
    const podRepoSalt =
      rec.taskKey && crossRepoConflictedTaskKeys.has(rec.taskKey)
        ? `@repo:${pickPrimaryRepoDisambiguator(podRks) ?? rec.pod.podId}`
        : ''
    const groupKey = `${botKey}::${rec.taskKey ?? nonHomeParentChat ?? rec.pod.branch ?? rec.pod.podId}${podRepoSalt}`
    const group = orphanPodsByGroup.get(groupKey) ?? []
    group.push(rec)
    orphanPodsByGroup.set(groupKey, group)
  }

  const stage3SharedOrOccupiedChatIds = new Set<string>([
    ...Array.from(itemsByChatId.keys()),
    ...Array.from(upperOccupiedChatIds),
    ...Array.from(activeIdxByChatId.keys())
  ])

  for (const group of orphanPodsByGroup.values()) {
    const head = group[0]
    const groupRepoKeys = new Set<string>()
    for (const g of group) {
      for (const rk of podRepoKeysByPodId.get(g.pod.podId) ?? []) {
        groupRepoKeys.add(rk)
      }
    }
    const matchedHeadBot = head.botId
      ? botsById.get(head.botId) ?? botsByNameLower.get(head.botId.toLowerCase()) ?? null
      : head.botName
        ? botsByNameLower.get(head.botName.toLowerCase()) ?? null
        : null
    const realHeadBotId =
      matchedHeadBot?.id ??
      (botsById.size === 0 && head.botId && head.botId.toLowerCase() !== 'worker'
        ? head.botId
        : null)
    const displayHeadBotName = matchedHeadBot?.name ?? head.botName ?? 'Worker'
    const chatId = head.parentChatId ?? head.agentChatId
    const isHome = isChatHome(chatId, undefined, chatLookup)
    const chatTitle = !isHome && chatId ? chatTitleByChatId.get(chatId) ?? '' : ''
    const { events, discoveredTaskKey } = collectChainEvents({
      taskKey: head.taskKey,
      seedRepoKeys: groupRepoKeys,
      chatId,
      isHomeChat: isHome,
      allEvents,
      chatLookup,
      chatTaskKeyByChatId,
      eventRepoKeys,
      chatRepoKeysByChatId: singleRepoChatMap
    })
    const taskKey = discoveredTaskKey ?? head.taskKey

    // Stage 3 fallback guard (AC-02): if this orphan pod has no distinct unoccupied Bot chat session
    // of its own and its discovered chain/coordinator chat belongs to a task-compatible existing Stage 2/1 card,
    // merge into that Stage 2 card (or skip for Stage 1) instead of creating a duplicate card.
    const hasDistinctUnoccupiedBotChat = Boolean(
      head.parentChatId &&
        !isChatHome(head.parentChatId, undefined, chatLookup) &&
        chatLookup.has(head.parentChatId) &&
        findCompatibleActiveIdxByChatId(head.parentChatId, taskKey) === null &&
        !isChatOccupiedByCompatibleUpper(head.parentChatId, taskKey)
    )
    if (!hasDistinctUnoccupiedBotChat) {
      const candidateEventChats: string[] = []
      if (chatId && !isHome) {
        candidateEventChats.push(chatId)
      }
      for (const ev of events) {
        const f = ev.fromChatId ?? ev.fromActor?.chatId ?? null
        const t = ev.toChatId ?? ev.toActor?.chatId ?? null
        if (t && !isChatHome(t, undefined, chatLookup)) {
          candidateEventChats.push(t)
        }
        if (f && !isChatHome(f, undefined, chatLookup)) {
          candidateEventChats.push(f)
        }
      }
      const groupWorkerSessionIds = new Set<string>()
      for (const rec of group) {
        if (rec.agentChatId && !chatLookup.has(rec.agentChatId)) {
          groupWorkerSessionIds.add(rec.agentChatId)
        }
      }
      if (groupWorkerSessionIds.size > 0) {
        for (const ev of allEvents) {
          const f = ev.fromChatId ?? ev.fromActor?.chatId ?? null
          const t = ev.toChatId ?? ev.toActor?.chatId ?? null
          if (f && groupWorkerSessionIds.has(f) && t && !isChatHome(t, undefined, chatLookup)) {
            candidateEventChats.push(t)
          } else if (t && groupWorkerSessionIds.has(t) && f && !isChatHome(f, undefined, chatLookup)) {
            candidateEventChats.push(f)
          }
        }
      }
      let matchedExistingActiveIdx: number | null = null
      let matchedUpperOccupied = false
      for (const cid of candidateEventChats) {
        const compatActiveIdx = findCompatibleActiveIdxByChatId(cid, taskKey)
        if (compatActiveIdx !== null) {
          matchedExistingActiveIdx = compatActiveIdx
          break
        }
        if (isChatOccupiedByCompatibleUpper(cid, taskKey)) {
          matchedUpperOccupied = true
        }
      }
      if (matchedExistingActiveIdx !== null) {
        mergeOrphanPodsIntoActivePipeline(activePipelines[matchedExistingActiveIdx], group)
        continue
      }
      if (matchedUpperOccupied) {
        continue
      }
    }

    const threadId = events.find((e) => e.threadId)?.threadId ?? null
    const baseStage3Key = extractPipelineKey({
      taskKey,
      threadId,
      botId: realHeadBotId ?? 'standalone',
      chatId: !isHome ? chatId : null,
      fallbackId: head.pod.podId
    })
    const pipelineKey = disambiguatePipelineKeyForRepo(
      baseStage3Key,
      taskKey,
      groupRepoKeys,
      !isHome && chatId ? chatId : head.pod.podId
    )

    if (upperPipelineKeys.has(pipelineKey) || seenLowerKeys.has(pipelineKey)) {
      continue
    }
    seenLowerKeys.add(pipelineKey)
    rolledUpCompletedKeys.delete(pipelineKey)

    const updatedAt = Math.max(...group.map((g) => g.pod.startedAt))
    const rawTitle = head.pod.taskSummary || chatTitle || '正在执行任务'
    const title = cleanPipelineTitle(rawTitle, taskKey, botsByNameLower)
    const hasRunningPod = group.some((g) => g.pod.status === 'running')

    const relayChain = buildRelayChain({
      currentBot: { id: realHeadBotId, name: displayHeadBotName },
      currentChatId: chatId,
      isWaitingOwner: false,
      isTailWorking: hasRunningPod,
      updatedAt,
      events,
      titleCandidates: [chatTitle, head.pod.taskSummary],
      botsByNameLower,
      openChatIdsByBotId,
      fetchedChatsBotIds,
      currentSummary: head.pod.taskSummary,
      currentAssignmentSummary: title,
      chatLookup,
      itemsByChatId: stage3ItemsByChatId,
      itemsByBotTaskKey: stage3ItemsByBotTaskKey,
      sharedOrOccupiedChatIds: stage3SharedOrOccupiedChatIds,
      taskKey,
      podRecords: group,
      workingChatIds,
      chatTriggerOrigins: resolvedChatTriggerOrigins
    })
    const externalLinks = relayChain.flatMap((n) => n.links)
    const pipeIdx = activePipelines.length
    activePipelines.push({
      pipelineKey,
      taskKey,
      title,
      status: hasRunningPod ? 'worker_running' : 'waiting',
      currentBotId: realHeadBotId ?? '',
      currentBotName: displayHeadBotName,
      currentChatId: chatId,
      itemNumber: null,
      relayChain,
      workerPods: group.map((g) => g.pod),
      waitingNote: null,
      externalLinks,
      updatedAt,
      ...(relayChain[0]?.roleKind === 'automation' || relayChain[0]?.roleKind === 'system'
        ? { triggerKind: relayChain[0].roleKind }
        : {})
    })
    if (chatId && !isHome) {
      recordActiveChatIdx(chatId, pipeIdx)
    }
  }

  // 4. Build Middle Zone entries for standalone active `botHome` conversations (Bug 2 / AC-04)
  for (const sig of botHomeSignals) {
    if (consumedSignalKeys.has(sig.signalKey)) {
      continue
    }
    const { events, discoveredTaskKey } = collectChainEvents({
      taskKey: sig.taskKey,
      chatId: sig.chatId,
      isHomeChat: sig.isHomeChat,
      allEvents,
      chatLookup,
      chatTaskKeyByChatId
    })
    const taskKey = discoveredTaskKey ?? sig.taskKey
    const threadId = events.find((e) => e.threadId)?.threadId ?? null
    const pipelineKey = extractPipelineKey({
      taskKey,
      threadId,
      botId: sig.botId,
      chatId: sig.chatId,
      fallbackId: sig.signalKey
    })
    if (upperPipelineKeys.has(pipelineKey) || seenLowerKeys.has(pipelineKey)) {
      continue
    }
    seenLowerKeys.add(pipelineKey)
    rolledUpCompletedKeys.delete(pipelineKey)

    const chatTitle = !sig.isHomeChat && sig.chatId ? chatTitleByChatId.get(sig.chatId) ?? '' : ''
    const rawTitle = chatTitle || sig.questionSummary || `与 ${sig.botName} 对话中`
    const title = cleanPipelineTitle(rawTitle, taskKey, botsByNameLower)

    const relayChain = buildRelayChain({
      currentBot: { id: sig.botId, name: sig.botName },
      currentChatId: sig.chatId,
      isWaitingOwner: false,
      isTailWorking: true,
      updatedAt: sig.updatedAt,
      events,
      titleCandidates: [chatTitle],
      botsByNameLower,
      openChatIdsByBotId,
      fetchedChatsBotIds,
      currentSummary: sig.questionSummary,
      currentAssignmentSummary: sig.questionSummary,
      currentOutputMarkdown: sig.latestReply,
      chatLookup,
      itemsByChatId,
      itemsByBotTaskKey,
      taskKey,
      podRecords: [],
      workingChatIds,
      workingBotIds: new Set([sig.botId]),
      chatTriggerOrigins: resolvedChatTriggerOrigins
    })
    if (relayChain.length >= 2 && relayChain[0].roleKind === 'owner' && !relayChain[0].handoffSummary) {
      relayChain[0] = {
        ...relayChain[0],
        handedOffAt: sig.startedAt,
        handoffSummary: sig.questionSummary,
        assignmentSummary: '发起对话提问',
        outputMarkdown: sig.questionSummary
      }
    }

    activePipelines.push({
      pipelineKey,
      taskKey,
      title,
      status: 'working',
      currentBotId: sig.botId,
      currentBotName: sig.botName,
      currentChatId: sig.chatId,
      itemNumber: null,
      relayChain,
      workerPods: [],
      waitingNote: null,
      externalLinks: relayChain.flatMap((n) => n.links),
      updatedAt: sig.updatedAt
    })
  }

  activePipelines.sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt
    }
    return a.pipelineKey.localeCompare(b.pipelineKey)
  })

  // 5. Build Bottom Zone (`🟢 已完成` completedPipelines): recent done/canceled within 7 days, max 20, DESC
  const completedPipelines: CompletedPipelineItem[] = []
  const seenCompletedKeys = new Set<string>()
  const completedClusters = clusters
    .filter(
      (c) =>
        c.needsEntries.length === 0 &&
        c.closedEntries.length > 0 &&
        !upperPipelineKeys.has(c.pipelineKey) &&
        !seenLowerKeys.has(c.pipelineKey)
    )
    .sort((a, b) => {
      const maxA = Math.max(...a.closedEntries.map((e) => e.timestamp))
      const maxB = Math.max(...b.closedEntries.map((e) => e.timestamp))
      if (maxB !== maxA) {
        return maxB - maxA
      }
      return a.pipelineKey.localeCompare(b.pipelineKey)
    })

  for (const cluster of completedClusters) {
    if (seenCompletedKeys.has(cluster.pipelineKey)) {
      continue
    }
    seenCompletedKeys.add(cluster.pipelineKey)

    const cand = [...cluster.closedEntries].sort((a, b) => {
      if (b.timestamp !== a.timestamp) {
        return b.timestamp - a.timestamp
      }
      return (b.number ?? 0) - (a.number ?? 0)
    })[0]

    const completedAt = toEpochMs(
      cand.rawItem.closedAt,
      toEpochMs(cand.rawItem.updatedAt, toEpochMs(cand.rawItem.lastActivityAt, 0))
    )
    if (completedAt <= 0 || params.nowMs - completedAt > COMPLETED_RETENTION_MS) {
      continue
    }

    const status: CompletedPipelineStatus =
      cand.rawItem.status === 'canceled' ? 'canceled' : 'done'
    const closeNote =
      typeof cand.rawItem.closeNote === 'string' && cand.rawItem.closeNote.trim()
        ? cand.rawItem.closeNote.trim()
        : null
    const cleanTitle = cleanPipelineTitle(cand.rawTitle, cluster.taskKey, botsByNameLower)

    const relayChain = buildRelayChain({
      currentBot: {
        id: cand.bot.id,
        name: cand.bot.name,
        ...(cand.bot.server ? { server: cand.bot.server } : {})
      },
      currentChatId: cand.chatId,
      isWaitingOwner: false,
      isTailWorking: false,
      terminalStatus: status,
      updatedAt: completedAt,
      events: cluster.events,
      titleCandidates: cluster.closedEntries.flatMap((c) => [c.rawChatTitle, c.rawTitle]),
      botsByNameLower,
      openChatIdsByBotId,
      fetchedChatsBotIds,
      currentSummary: closeNote
        ? truncateSingleLine(closeNote, MAX_HANDOFF_SUMMARY_CHARS)
        : truncateSingleLine(cleanTitle, MAX_HANDOFF_SUMMARY_CHARS),
      currentAssignmentSummary: cleanTitle,
      currentOutputMarkdown: closeNote,
      chatLookup,
      itemsByChatId,
      itemsByBotTaskKey,
      clusterItems: cluster.clusterBoundItems,
      taskKey: cluster.taskKey,
      podRecords: [],
      chatTriggerOrigins: resolvedChatTriggerOrigins
    })

    let externalLinks: InboxExternalLink[] = []
    for (const entry of cluster.allEntries) {
      const entryClose = typeof entry.rawItem.closeNote === 'string' ? entry.rawItem.closeNote : ''
      externalLinks = mergeLinks(
        externalLinks,
        extractExternalLinks(entry.rawItem.links, [entryClose, entry.description])
      )
    }
    externalLinks = mergeLinks(
      externalLinks,
      relayChain.flatMap((n) => n.links)
    )

    const completedServer = normalizeBotServer(cand.bot.server)
    completedPipelines.push({
      pipelineKey: cluster.pipelineKey,
      taskKey: cluster.taskKey,
      title: cleanTitle,
      status,
      currentBotId: cand.bot.id,
      currentBotName: cand.bot.name,
      ...(completedServer ? { server: completedServer } : {}),
      currentChatId: cand.chatId,
      itemNumber: cand.number,
      relayChain,
      closeNote,
      externalLinks,
      completedAt,
      updatedAt: completedAt
    })
  }

  // 5b. Supplement `completedPipelines` with settled standalone workers / fast-track tasks without any Bot Item (REQ-56)
  {
    const allItemPipelineKeys = new Set<string>(clusters.map((c) => c.pipelineKey))
    const allItemTaskKeys = new Set<string>()
    const claimedRepoSetsByTaskKey = new Map<string, Array<ReadonlySet<string>>>()
    const recordClaimedTaskRepoSet = (
      tk: string | null | undefined,
      rks: ReadonlySet<string>
    ): void => {
      if (!tk) return
      const list = claimedRepoSetsByTaskKey.get(tk) ?? []
      list.push(rks)
      claimedRepoSetsByTaskKey.set(tk, list)
    }
    const isTaskKeyClaimedForRepos = (
      tk: string | null | undefined,
      seedRepos: ReadonlySet<string>,
      keySet: ReadonlySet<string>
    ): boolean => {
      if (!tk || !keySet.has(tk)) return false
      const claimedSets = claimedRepoSetsByTaskKey.get(tk)
      if (!claimedSets || claimedSets.length === 0 || seedRepos.size === 0) {
        return true
      }
      return claimedSets.some((cSet) => !doRepoIdentitiesConflict(cSet, seedRepos))
    }
    const allItemDispatchRefs = new Set<string>()
    const allItemChatClaimsByChatId = new Map<string, ChatTaskClaim[]>()
    for (const cluster of clusters) {
      if (cluster.taskKey) {
        allItemTaskKeys.add(cluster.taskKey)
        recordClaimedTaskRepoSet(cluster.taskKey, cluster.repoKeys)
      }
      const { dispatchRefs, claimedChildTaskKeys } = collectClusterAttributionSets(cluster)
      for (const dr of dispatchRefs) {
        allItemDispatchRefs.add(dr)
      }
      for (const childTk of claimedChildTaskKeys) {
        allItemTaskKeys.add(childTk)
        recordClaimedTaskRepoSet(childTk, cluster.repoKeys)
      }
      const claim: ChatTaskClaim = {
        taskKey: cluster.taskKey,
        claimedChildTaskKeys
      }
      for (const cid of cluster.nonHomeChatIds) {
        const list = allItemChatClaimsByChatId.get(cid) ?? []
        list.push(claim)
        allItemChatClaimsByChatId.set(cid, list)
      }
    }
    for (const extra of params.extraKnownChatItems ?? []) {
      if (extra.taskKey) {
        allItemTaskKeys.add(extra.taskKey)
      }
      const rawExtraChat = typeof extra.chatId === 'string' ? extra.chatId.trim() : ''
      const cleanExtraChat = rawExtraChat ? normalizeChatId(rawExtraChat) : ''
      if (cleanExtraChat && !isChatHome(cleanExtraChat, undefined, chatLookup)) {
        const list = allItemChatClaimsByChatId.get(cleanExtraChat) ?? []
        list.push({
          taskKey: extra.taskKey ?? null,
          claimedChildTaskKeys: new Set<string>()
        })
        allItemChatClaimsByChatId.set(cleanExtraChat, list)
      }
    }

    const activeOrUpperTaskKeys = new Set<string>()
    const activeOrUpperDispatchRefs = new Set<string>(upperOccupiedDispatchRefs)
    const activeWorktreeIds = new Set<string>()
    const activeSessionIds = new Set<string>()
    for (const dispKey of activeIdxByDispatchRef.keys()) {
      activeOrUpperDispatchRefs.add(dispKey)
    }
    for (const item of enrichedItems) {
      const itemRepos = new Set<string>(
        extractRepoIdentityKeys({
          links: item.externalLinks ?? [],
          texts: [item.title, item.context]
        })
      )
      for (const wp of item.workerPods ?? []) {
        for (const rk of extractRepoIdentityKeys({ worktreeId: wp.worktreeId })) {
          itemRepos.add(rk)
        }
      }
      if (item.taskKey) {
        activeOrUpperTaskKeys.add(item.taskKey)
        recordClaimedTaskRepoSet(item.taskKey, itemRepos)
      }
      for (const wp of item.workerPods ?? []) {
        const dr = normalizeDispatchRef(wp.dispatchRef)
        if (dr) activeOrUpperDispatchRefs.add(dr)
        if (wp.worktreeId) activeWorktreeIds.add(wp.worktreeId)
        if (wp.sessionId) activeSessionIds.add(wp.sessionId)
      }
      for (const n of item.relayChain ?? []) {
        for (const wp of n.workerPods ?? []) {
          const dr = normalizeDispatchRef(wp.dispatchRef)
          if (dr) activeOrUpperDispatchRefs.add(dr)
          if (wp.worktreeId) activeWorktreeIds.add(wp.worktreeId)
          if (wp.sessionId) activeSessionIds.add(wp.sessionId)
        }
      }
    }
    for (const pipe of activePipelines) {
      const pipeRepos = new Set<string>(
        extractRepoIdentityKeys({ links: pipe.externalLinks ?? [], texts: [pipe.title] })
      )
      for (const wp of pipe.workerPods ?? []) {
        for (const rk of extractRepoIdentityKeys({ worktreeId: wp.worktreeId })) {
          pipeRepos.add(rk)
        }
      }
      if (pipe.taskKey) {
        activeOrUpperTaskKeys.add(pipe.taskKey)
        recordClaimedTaskRepoSet(pipe.taskKey, pipeRepos)
      }
      for (const wp of pipe.workerPods ?? []) {
        const dr = normalizeDispatchRef(wp.dispatchRef)
        if (dr) activeOrUpperDispatchRefs.add(dr)
        if (wp.worktreeId) activeWorktreeIds.add(wp.worktreeId)
        if (wp.sessionId) activeSessionIds.add(wp.sessionId)
      }
      for (const n of pipe.relayChain ?? []) {
        for (const wp of n.workerPods ?? []) {
          const dr = normalizeDispatchRef(wp.dispatchRef)
          if (dr) activeOrUpperDispatchRefs.add(dr)
          if (wp.worktreeId) activeWorktreeIds.add(wp.worktreeId)
          if (wp.sessionId) activeSessionIds.add(wp.sessionId)
        }
      }
    }
    for (const rec of podRecords) {
      if (rec.taskKey) {
        activeOrUpperTaskKeys.add(rec.taskKey)
        recordClaimedTaskRepoSet(
          rec.taskKey,
          podRepoKeysByPodId.get(rec.pod.podId) ?? new Set<string>()
        )
      }
      const dr = normalizeDispatchRef(rec.dispatchRef ?? rec.pod.dispatchRef)
      if (dr) activeOrUpperDispatchRefs.add(dr)
      if (rec.pod.worktreeId) activeWorktreeIds.add(rec.pod.worktreeId)
      if (rec.agentChatId) activeSessionIds.add(rec.agentChatId)
    }
    for (const sig of botHomeSignals) {
      if (sig.taskKey) activeOrUpperTaskKeys.add(sig.taskKey)
    }

    const worktreeBotBySessionId = new Map<string, RawBotSummary>()
    const sharedOrMainWorktreeIds = new Set<string>()
    for (const entry of params.worktrees) {
      if (!entry || typeof entry !== 'object') continue
      const cleanEntryWtId =
        typeof entry.worktreeId === 'string' && entry.worktreeId.trim()
          ? entry.worktreeId.trim()
          : null
      if (
        cleanEntryWtId &&
        (entry.isMainWorktree === true ||
          entry.botHome === true ||
          normalizeWorkspaceKind(entry.workspaceKind) === 'folder-workspace' ||
          cleanEntryWtId.startsWith('folder:'))
      ) {
        sharedOrMainWorktreeIds.add(cleanEntryWtId)
      }
      const rawBot = typeof entry.bot === 'string' ? entry.bot.trim() : ''
      const matchedBot = rawBot
        ? botsById.get(rawBot) ?? botsByNameLower.get(rawBot.toLowerCase()) ?? null
        : null
      const agents = Array.isArray(entry.agents) ? entry.agents : []
      let hasLiveAgent = false
      for (const a of agents) {
        if (!a || typeof a !== 'object') continue
        const sid =
          typeof a.orcaSessionId === 'string' && a.orcaSessionId.trim()
            ? normalizeChatId(a.orcaSessionId)
            : extractChatIdFromPaneKey(a.paneKey)
        const parentSid = extractChatIdFromPaneKey(a.parentPaneKey)
        if (mapAgentStateToPodStatus(a.state) !== null) {
          hasLiveAgent = true
          if (sid) activeSessionIds.add(sid)
          const liveDispMeta = extractAgentDispatchMeta(a)
          if (liveDispMeta.dispatchRef) {
            activeOrUpperDispatchRefs.add(liveDispMeta.dispatchRef)
          }
          const liveTaskTitle = typeof a.taskTitle === 'string' ? a.taskTitle.trim() : ''
          const liveTk = extractTaskKey(liveTaskTitle)
          if (liveTk) {
            activeOrUpperTaskKeys.add(liveTk)
          }
        }
        if (matchedBot) {
          if (sid && !worktreeBotBySessionId.has(sid)) {
            worktreeBotBySessionId.set(sid, matchedBot)
          }
          if (parentSid && !worktreeBotBySessionId.has(parentSid)) {
            worktreeBotBySessionId.set(parentSid, matchedBot)
          }
        }
      }
      if (hasLiveAgent && cleanEntryWtId) {
        activeWorktreeIds.add(cleanEntryWtId)
      }
      if (cleanEntryWtId && agents.length > 1) {
        const entryAgentTaskKeys = new Set<string>()
        const entryNonHomeCoordChats = new Set<string>()
        const agentIdentities: Array<{ sid: string | null; coordSid: string | null }> = []
        for (const a of agents) {
          if (!a || typeof a !== 'object') continue
          const sid =
            typeof a.orcaSessionId === 'string' && a.orcaSessionId.trim()
              ? normalizeChatId(a.orcaSessionId)
              : extractChatIdFromPaneKey(a.paneKey)
          const dispMeta = extractAgentDispatchMeta(a)
          const coordSid =
            extractChatIdFromPaneKey(a.parentPaneKey) ??
            (dispMeta.coordinatorChatId && dispMeta.coordinatorChatId !== sid
              ? dispMeta.coordinatorChatId
              : null)
          const tk = extractTaskKey(
            typeof a.taskTitle === 'string' ? a.taskTitle : '',
            typeof a.conversationName === 'string' ? a.conversationName : ''
          )
          if (tk) entryAgentTaskKeys.add(tk)
          if (coordSid && !isChatHome(coordSid, undefined, chatLookup)) {
            entryNonHomeCoordChats.add(coordSid)
          }
          agentIdentities.push({ sid, coordSid })
        }
        let hasUnanchoredOrHomeAgent = false
        for (const item of agentIdentities) {
          if (item.coordSid && !isChatHome(item.coordSid, undefined, chatLookup)) {
            continue
          }
          // Parent coordinator session itself (`sid` is referenced as `coordSid` by child workers in the same worktree)
          if (item.sid && entryNonHomeCoordChats.has(item.sid)) {
            continue
          }
          hasUnanchoredOrHomeAgent = true
        }
        const isSingleTaskMultiRoundChild =
          entryAgentTaskKeys.size <= 1 &&
          !hasUnanchoredOrHomeAgent &&
          entryNonHomeCoordChats.size === 1
        if (!isSingleTaskMultiRoundChild && entryAgentTaskKeys.size !== 1) {
          sharedOrMainWorktreeIds.add(cleanEntryWtId)
        } else if (entryAgentTaskKeys.size > 1) {
          sharedOrMainWorktreeIds.add(cleanEntryWtId)
        }
      }
    }

    type StandaloneSeed = {
      source: 'sqlite' | 'worktree' | 'inbox'
      dispatchRef: string | null
      followUpOfDispatchRef: string | null
      taskId: string | null
      runId: string | null
      taskKey: string | null
      status: CompletedPipelineStatus
      titleCandidate: string
      summaryCandidate: string
      closeNote: string | null
      botId: string | null
      botName: string | null
      coordinatorChatId: string | null
      coordinatorTitle: string
      assigneeSessionId: string | null
      agentName: string
      branch: string | null
      worktreeId: string | null
      worktreeCleaned?: boolean
      workspaceKind: WorkerWorkspaceKind
      startedAt: number
      completedAt: number
      externalLinks: InboxExternalLink[]
      repoKeys: Set<string>
      triggerKind?: 'owner' | 'automation' | 'system' | null
    }

    const resolveSeedBot = (
      rawBotId: string | null | undefined,
      rawBotName: string | null | undefined,
      coordChatId: string | null
    ): { botId: string | null; botName: string | null } => {
      const cleanRawId = typeof rawBotId === 'string' && rawBotId.trim() ? rawBotId.trim() : null
      const cleanRawName =
        typeof rawBotName === 'string' && rawBotName.trim() ? rawBotName.trim() : null
      if (cleanRawId) {
        const b = botsById.get(cleanRawId) ?? botsByNameLower.get(cleanRawId.toLowerCase())
        if (b) return { botId: b.id, botName: b.name }
      }
      if (cleanRawName) {
        const b = botsByNameLower.get(cleanRawName.toLowerCase())
        if (b) return { botId: b.id, botName: b.name }
      }
      if (coordChatId) {
        const chatEntry = chatLookup.get(coordChatId)
        if (chatEntry) return { botId: chatEntry.botId, botName: chatEntry.botName }
        const wtBot = worktreeBotBySessionId.get(coordChatId)
        if (wtBot) return { botId: wtBot.id, botName: wtBot.name }
      }
      const fallbackRealBotId =
        botsById.size === 0 && cleanRawId && cleanRawId.toLowerCase() !== 'worker'
          ? cleanRawId
          : null
      return {
        botId: fallbackRealBotId,
        botName: cleanRawName ?? cleanRawId ?? null
      }
    }

    const seeds: StandaloneSeed[] = []

    // Source A: SQLite completed dispatches (`orchestration.db`)
    for (const rec of params.completedDispatches ?? []) {
      if (!rec || rec.linkedToBotItem === true) continue
      const dispatchRef = normalizeDispatchRef(rec.dispatchId)
      if (!dispatchRef) continue
      const rawStatus = typeof rec.status === 'string' ? rec.status.trim().toLowerCase() : 'done'
      if (
        rawStatus !== 'done' &&
        rawStatus !== 'completed' &&
        rawStatus !== 'succeeded' &&
        rawStatus !== 'canceled' &&
        rawStatus !== 'cancelled'
      ) {
        continue
      }
      const status: CompletedPipelineStatus =
        rawStatus === 'canceled' || rawStatus === 'cancelled' ? 'canceled' : 'done'
      const completedAt = toEpochMs(rec.completedAt, 0)
      if (completedAt <= 0 || params.nowMs - completedAt > COMPLETED_RETENTION_MS) {
        continue
      }
      const startedAt = toEpochMs(rec.dispatchedAt, completedAt)
      const coordinatorChatId =
        typeof rec.coordinatorChatId === 'string' && rec.coordinatorChatId.trim()
          ? normalizeChatId(rec.coordinatorChatId)
          : null
      const assigneeSessionId =
        typeof rec.assigneeSessionId === 'string' && rec.assigneeSessionId.trim()
          ? normalizeChatId(rec.assigneeSessionId)
          : null
      const isCoordHome = isChatHome(coordinatorChatId, undefined, chatLookup)
      const coordinatorTitle =
        !isCoordHome && coordinatorChatId
          ? chatTitleByChatId.get(coordinatorChatId) ??
            (typeof rec.coordinatorTitle === 'string' ? rec.coordinatorTitle.trim() : '')
          : ''
      const rawTaskTitle = typeof rec.taskTitle === 'string' ? rec.taskTitle.trim() : ''
      const rawBranch =
        typeof rec.branch === 'string' && rec.branch.trim()
          ? rec.branch.trim().replace(/^refs\/heads\//, '')
          : ''
      const closeNote =
        typeof rec.resultMarkdown === 'string' && rec.resultMarkdown.trim()
          ? rec.resultMarkdown.trim()
          : null
      const seedLinks = extractExternalLinks(undefined, [rawTaskTitle, closeNote ?? ''])
      const cleanSeedWtId =
        typeof rec.worktreeId === 'string' && rec.worktreeId.trim() ? rec.worktreeId.trim() : null
      const seedRepoList = extractRepoIdentityKeys({
        worktreeId: cleanSeedWtId,
        links: seedLinks,
        texts: [rawTaskTitle, closeNote ?? '']
      })
      const seedRepoSet = new Set<string>(seedRepoList)
      if (seedRepoSet.size === 0 && !isCoordHome && coordinatorChatId) {
        for (const rk of singleRepoChatMap.get(coordinatorChatId) ?? []) seedRepoSet.add(rk)
      }
      const taskKey = resolveContextualTaskKey(
        extractTaskKey(rawTaskTitle, coordinatorTitle) ?? extractBranchTaskKey(rawBranch),
        {
          chatIds: !isCoordHome && coordinatorChatId ? [coordinatorChatId] : [],
          repoKeys: Array.from(seedRepoSet),
          urlKeys: extractCanonicalBusinessUrlKeys(seedLinks)
        }
      )
      const resolvedBot = resolveSeedBot(rec.botId, rec.botName, coordinatorChatId)
      const summaryCandidate =
        (typeof rec.summary === 'string' && rec.summary.trim()) ||
        (closeNote ? truncateSingleLine(closeNote, MAX_WORKER_TASK_SUMMARY_CHARS) : '') ||
        rawTaskTitle ||
        coordinatorTitle ||
        '独立任务已完成'
      const seedWorkspaceKind = rec.workspaceKind ?? 'worktree'
      if (
        cleanSeedWtId &&
        (seedWorkspaceKind === 'folder-workspace' || cleanSeedWtId.startsWith('folder:'))
      ) {
        sharedOrMainWorktreeIds.add(cleanSeedWtId)
      }
      seeds.push({
        source: 'sqlite',
        dispatchRef,
        followUpOfDispatchRef: normalizeDispatchRef(rec.followUpOfDispatchId),
        taskId: typeof rec.taskId === 'string' && rec.taskId.trim() ? rec.taskId.trim() : null,
        runId: typeof rec.runId === 'string' && rec.runId.trim() ? rec.runId.trim() : null,
        taskKey,
        status,
        titleCandidate: rawTaskTitle || coordinatorTitle || summaryCandidate,
        summaryCandidate: truncateSingleLine(summaryCandidate, MAX_WORKER_TASK_SUMMARY_CHARS),
        closeNote,
        botId: resolvedBot.botId,
        botName: resolvedBot.botName,
        coordinatorChatId,
        coordinatorTitle,
        assigneeSessionId,
        agentName: truncateSingleLine(
          (typeof rec.agentName === 'string' && rec.agentName.trim()) || 'worker',
          MAX_DISPLAY_NAME_CHARS
        ),
        branch: rawBranch ? truncateSingleLine(rawBranch, MAX_BRANCH_CHARS) : null,
        worktreeId: cleanSeedWtId,
        ...(rec.worktreeCleaned ? { worktreeCleaned: true } : {}),
        workspaceKind: seedWorkspaceKind,
        startedAt,
        completedAt,
        externalLinks: seedLinks,
        repoKeys: seedRepoSet,
        ...(rec.triggerKind ? { triggerKind: rec.triggerKind } : {})
      })
    }

    // Source B: Settled standalone task/worker entries in `worktree ps` (excluding idle/interrupted chats)
    for (let wIdx = 0; wIdx < params.worktrees.length; wIdx++) {
      const entry = params.worktrees[wIdx]
      if (!entry || typeof entry !== 'object') continue
      const hostId =
        typeof entry.hostId === 'string' && entry.hostId.trim() ? entry.hostId.trim() : 'local'
      if (hostId !== 'local' || entry.isArchived === true || entry.botHome === true) {
        continue
      }
      const worktreeId =
        typeof entry.worktreeId === 'string' && entry.worktreeId.trim()
          ? entry.worktreeId.trim()
          : null
      if (worktreeId && activeWorktreeIds.has(worktreeId)) {
        continue
      }
      const agents = Array.isArray(entry.agents) ? entry.agents : []
      if (agents.length === 0) continue
      if (agents.some((a) => a && typeof a === 'object' && mapAgentStateToPodStatus(a.state) !== null)) {
        continue
      }
      const linked = extractLinkedItems(entry, botsById, botsByNameLower)
      if (
        linked.uids.length > 0 ||
        linked.explicitNumbers.length > 0 ||
        linked.explicitScopedKeys.length > 0
      ) {
        continue
      }

      const rawBot = typeof entry.bot === 'string' ? entry.bot.trim() : ''
      const matchedBot = rawBot
        ? botsById.get(rawBot) ?? botsByNameLower.get(rawBot.toLowerCase()) ?? null
        : null
      const rawBranch =
        typeof entry.branch === 'string' && entry.branch.trim()
          ? entry.branch.trim().replace(/^refs\/heads\//, '')
          : ''
      const branch = rawBranch ? truncateSingleLine(rawBranch, MAX_BRANCH_CHARS) : null
      const entryDisplayName =
        typeof entry.displayName === 'string' ? entry.displayName.trim() : ''
      const workspaceKind = normalizeWorkspaceKind(entry.workspaceKind)
      const isMainWt = entry.isMainWorktree === true
      const entryStatus =
        typeof entry.status === 'string' ? entry.status.trim().toLowerCase() : ''
      const liveTerminalCount =
        typeof entry.liveTerminalCount === 'number' && Number.isFinite(entry.liveTerminalCount)
          ? entry.liveTerminalCount
          : 0
      const isUserActiveWorkspace =
        entryStatus === 'active' ||
        entryStatus === 'working' ||
        liveTerminalCount > 0 ||
        entry.hasAttachedPty === true ||
        workspaceKind === 'folder-workspace'
      const settledParentCoordIdsInEntry = new Set<string>()
      for (const a of agents) {
        if (!a || typeof a !== 'object') continue
        const aSid =
          typeof a.orcaSessionId === 'string' && a.orcaSessionId.trim()
            ? normalizeChatId(a.orcaSessionId)
            : extractChatIdFromPaneKey(a.paneKey)
        const aMeta = extractAgentDispatchMeta(a)
        const pSid =
          extractChatIdFromPaneKey(a.parentPaneKey) ??
          (aMeta.coordinatorChatId && aMeta.coordinatorChatId !== aSid
            ? aMeta.coordinatorChatId
            : null)
        if (pSid) {
          settledParentCoordIdsInEntry.add(pSid)
        }
      }

      for (let aIdx = 0; aIdx < agents.length; aIdx++) {
        const agent = agents[aIdx]
        if (!agent || typeof agent !== 'object') continue
        const checkSid =
          typeof agent.orcaSessionId === 'string' && agent.orcaSessionId.trim()
            ? normalizeChatId(agent.orcaSessionId)
            : extractChatIdFromPaneKey(agent.paneKey)
        const checkMeta = extractAgentDispatchMeta(agent)
        const checkParent =
          extractChatIdFromPaneKey(agent.parentPaneKey) ??
          (checkMeta.coordinatorChatId && checkMeta.coordinatorChatId !== checkSid
            ? checkMeta.coordinatorChatId
            : null)
        if (
          !checkParent &&
          !checkMeta.dispatchRef &&
          checkSid &&
          settledParentCoordIdsInEntry.has(checkSid)
        ) {
          continue
        }
        const rawState = typeof agent.state === 'string' ? agent.state.trim().toLowerCase() : ''
        const mainObj =
          agent.mainAgent && typeof agent.mainAgent === 'object'
            ? (agent.mainAgent as Record<string, unknown>)
            : null
        if (agent.interrupted === true || mainObj?.interrupted === true) {
          continue
        }
        const mainState =
          typeof mainObj?.state === 'string' ? mainObj.state.trim().toLowerCase() : ''
        const isExplicitlyDone =
          rawState === 'done' ||
          rawState === 'completed' ||
          mainState === 'done' ||
          mainState === 'completed'
        if (!isExplicitlyDone) continue

        const mainOutcome =
          typeof mainObj?.outcome === 'string' ? mainObj.outcome.trim().toLowerCase() : ''
        const agentOutcome =
          typeof agent.outcome === 'string' ? agent.outcome.trim().toLowerCase() : ''
        const effectiveOutcome = mainOutcome || agentOutcome
        if (
          effectiveOutcome === 'failed' ||
          effectiveOutcome === 'failure' ||
          effectiveOutcome === 'error' ||
          effectiveOutcome === 'abandoned' ||
          effectiveOutcome === 'stopped' ||
          effectiveOutcome === 'interrupted'
        ) {
          continue
        }
        const status: CompletedPipelineStatus =
          effectiveOutcome === 'canceled' || effectiveOutcome === 'cancelled'
            ? 'canceled'
            : 'done'

        const dispatchMeta = extractAgentDispatchMeta(agent)
        const agentChatId =
          typeof agent.orcaSessionId === 'string' && agent.orcaSessionId.trim()
            ? normalizeChatId(agent.orcaSessionId)
            : extractChatIdFromPaneKey(agent.paneKey)
        const parentChatId =
          extractChatIdFromPaneKey(agent.parentPaneKey) ??
          (dispatchMeta.coordinatorChatId && dispatchMeta.coordinatorChatId !== agentChatId
            ? dispatchMeta.coordinatorChatId
            : null)
        const promptText = typeof agent.prompt === 'string' ? agent.prompt : ''
        const hasStructuredTaskPreamble =
          promptText.includes('=== TASK ===') ||
          /Your coordinator's Orca session ID is:/i.test(promptText)
        const isStructuredSupervised = agent.structuredHostOwned === true
        const hasDispatchCredential = Boolean(
          dispatchMeta.dispatchRef ||
            dispatchMeta.coordinatorChatId ||
            parentChatId ||
            hasStructuredTaskPreamble ||
            isStructuredSupervised
        )

        const rawTaskTitle = typeof agent.taskTitle === 'string' ? agent.taskTitle.trim() : ''
        // AC-3: without explicit dispatch credentials, reject main/folder/user-active workspaces
        // and reject plain manual interactive chats that only happen to sit on a named feature branch or PR.
        if (!hasDispatchCredential && (isMainWt || isUserActiveWorkspace || !rawTaskTitle)) {
          continue
        }
        const conversationName =
          typeof agent.conversationName === 'string' ? agent.conversationName.trim() : ''
        const coordinatorChatId = parentChatId
        const isCoordHome = isChatHome(coordinatorChatId, undefined, chatLookup)
        const coordinatorTitle =
          !isCoordHome && coordinatorChatId ? chatTitleByChatId.get(coordinatorChatId) ?? '' : ''
        const coordTaskKey = coordinatorTitle ? extractTaskKey(coordinatorTitle) : null
        const safeCoordTitleForKey =
          coordTaskKey && !hasForeignTaskReferenceOnly(rawTaskTitle, coordTaskKey)
            ? coordinatorTitle
            : ''
        const rawWtSeedTaskKey =
          extractTaskKey(
            rawTaskTitle,
            hasDispatchCredential ? conversationName : '',
            hasDispatchCredential ? entryDisplayName : '',
            hasDispatchCredential ? safeCoordTitleForKey : ''
          ) ?? (hasDispatchCredential || rawTaskTitle ? extractBranchTaskKey(rawBranch) : null)
        const wtSeedRepoList = extractRepoIdentityKeys({
          worktreeId,
          isMainWorktree: isMainWt,
          links: linked.externalLinks
        })
        const wtSeedRepoSet = new Set<string>(wtSeedRepoList)
        if (wtSeedRepoSet.size === 0 && !isCoordHome && coordinatorChatId) {
          for (const rk of singleRepoChatMap.get(coordinatorChatId) ?? []) wtSeedRepoSet.add(rk)
        }
        const taskKey = resolveContextualTaskKey(rawWtSeedTaskKey, {
          chatIds: [!isCoordHome && coordinatorChatId ? coordinatorChatId : null, agentChatId],
          repoKeys: Array.from(wtSeedRepoSet),
          urlKeys: extractCanonicalBusinessUrlKeys(linked.externalLinks)
        })

        const completedAt = toEpochMs(
          agent.updatedAt,
          toEpochMs(
            mainObj?.stateStartedAt,
            toEpochMs(entry.lastActivityAt, toEpochMs(agent.stateStartedAt, 0))
          )
        )
        if (completedAt <= 0 || params.nowMs - completedAt > COMPLETED_RETENTION_MS) {
          continue
        }
        const startedAt = toEpochMs(agent.stateStartedAt, completedAt)
        const resolvedBot = resolveSeedBot(
          matchedBot?.id ?? (rawBot || null),
          matchedBot?.name ?? (rawBot || null),
          coordinatorChatId
        )
        const promptSummary = hasDispatchCredential ? extractAgentPromptSummary(agent.prompt) : ''
        const titleCandidate =
          rawTaskTitle ||
          coordinatorTitle ||
          (hasDispatchCredential ? conversationName : '') ||
          promptSummary ||
          entryDisplayName ||
          (branch ? `分支 ${branch}` : '独立任务已完成')
        const lastSaid =
          typeof agent.lastAssistantMessage === 'string' && agent.lastAssistantMessage.trim()
            ? agent.lastAssistantMessage.trim()
            : null
        seeds.push({
          source: 'worktree',
          dispatchRef: dispatchMeta.dispatchRef,
          followUpOfDispatchRef: null,
          taskId: null,
          runId: null,
          taskKey,
          status,
          titleCandidate,
          summaryCandidate: truncateSingleLine(titleCandidate, MAX_WORKER_TASK_SUMMARY_CHARS),
          closeNote: lastSaid,
          botId: resolvedBot.botId,
          botName: resolvedBot.botName,
          coordinatorChatId,
          coordinatorTitle,
          assigneeSessionId: agentChatId,
          agentName: truncateSingleLine(
            (typeof agent.agentType === 'string' && agent.agentType.trim()) ||
              (typeof agent.displayName === 'string' && agent.displayName.trim()) ||
              'worker',
            MAX_DISPLAY_NAME_CHARS
          ),
          branch,
          worktreeId: worktreeId ?? `wt:${wIdx}:${aIdx}`,
          ...(entry.worktreeCleaned === true ? { worktreeCleaned: true } : {}),
          workspaceKind,
          startedAt,
          completedAt,
          externalLinks: linked.externalLinks,
          repoKeys: wtSeedRepoSet
        })
      }
    }

    // Source C: `worker_done` messages in `orchestration inbox` (enriches matching seeds or stands alone)
    const runCoordinatorHintByRunId = new Map<
      string,
      { botId: string | null; botName: string | null; chatId: string | null }
    >()
    for (let i = 0; i < params.messages.length; i++) {
      const msg = params.messages[i]
      if (!msg || typeof msg !== 'object') continue
      const rId =
        typeof (msg.run_id ?? msg.runId) === 'string' && String(msg.run_id ?? msg.runId).trim()
          ? String(msg.run_id ?? msg.runId).trim()
          : null
      if (!rId || msg.type === 'worker_done') continue
      const ev = allEvents[i]
      if (!ev) continue
      const actor = ev.fromActor?.roleKind === 'bot' ? ev.fromActor : ev.toActor?.roleKind === 'bot' ? ev.toActor : null
      const cid = ev.fromChatId ?? ev.toChatId ?? actor?.chatId ?? null
      if (actor || cid) {
        runCoordinatorHintByRunId.set(rId, {
          botId: actor?.botId ?? null,
          botName: actor?.displayName ?? null,
          chatId: cid
        })
      }
    }

    for (const msg of params.messages) {
      if (!msg || typeof msg !== 'object' || msg.type !== 'worker_done') {
        continue
      }
      const payloadObj = normalizeMessagePayload(msg.payload)
      const rawOutcome =
        typeof payloadObj?.outcome === 'string' ? payloadObj.outcome.trim().toLowerCase() : ''
      if (
        rawOutcome === 'failed' ||
        rawOutcome === 'failure' ||
        rawOutcome === 'stopped' ||
        rawOutcome === 'abandoned' ||
        rawOutcome === 'interrupted' ||
        rawOutcome === 'error'
      ) {
        continue
      }
      const status: CompletedPipelineStatus =
        rawOutcome === 'canceled' || rawOutcome === 'cancelled' ? 'canceled' : 'done'
      const completedAt = toEpochMs(
        msg.created_at ?? msg.timestamp ?? msg.createdAt ?? msg.delivered_at,
        0
      )
      if (completedAt <= 0 || params.nowMs - completedAt > COMPLETED_RETENTION_MS) {
        continue
      }
      const dispatchRef = normalizeDispatchRef(payloadObj?.dispatchId)
      const taskId =
        typeof payloadObj?.taskId === 'string' && payloadObj.taskId.trim()
          ? payloadObj.taskId.trim()
          : null
      const runId =
        typeof (msg.run_id ?? msg.runId) === 'string' && String(msg.run_id ?? msg.runId).trim()
          ? String(msg.run_id ?? msg.runId).trim()
          : null
      const rawSubject = typeof msg.subject === 'string' ? msg.subject.trim() : ''
      const rawBody = typeof msg.body === 'string' ? msg.body.trim() : ''
      const msgLinks = extractExternalLinks(undefined, [rawSubject, rawBody])
      const explicitChatId =
        typeof msg.chatId === 'string' && msg.chatId.trim() ? normalizeChatId(msg.chatId) : null
      const toChatId = extractChatIdFromHandle(msg.to_handle ?? msg.to, explicitChatId, chatLookup)
      const fromChatId = extractChatIdFromHandle(msg.from_handle ?? msg.from, null, chatLookup)
      const runHint = runId ? runCoordinatorHintByRunId.get(runId) ?? null : null
      const coordinatorChatId = toChatId ?? runHint?.chatId ?? null
      const isCoordHome = isChatHome(coordinatorChatId, undefined, chatLookup)
      const coordinatorTitle =
        !isCoordHome && coordinatorChatId ? chatTitleByChatId.get(coordinatorChatId) ?? '' : ''
      const msgRepoList = extractRepoIdentityKeys({ links: msgLinks, texts: [rawSubject, rawBody] })
      const msgRepoSet = new Set<string>(msgRepoList)
      if (msgRepoSet.size === 0 && !isCoordHome && coordinatorChatId) {
        for (const rk of singleRepoChatMap.get(coordinatorChatId) ?? []) msgRepoSet.add(rk)
      }
      const taskKey = resolveContextualTaskKey(
        extractTaskKey(rawSubject) ?? extractTaskKey(coordinatorTitle),
        {
          chatIds: !isCoordHome && coordinatorChatId ? [coordinatorChatId] : [],
          repoKeys: Array.from(msgRepoSet),
          urlKeys: extractCanonicalBusinessUrlKeys(msgLinks)
        }
      )

      // Try enriching existing Source A/B seed first (never across conflicting taskKey/taskId/runId/repo)
      const matchedExisting = seeds.filter((s) => {
        if (taskKey && s.taskKey && s.taskKey !== taskKey) return false
        if (doRepoIdentitiesConflict(s.repoKeys, msgRepoSet)) return false
        if (taskId && s.taskId && s.taskId !== taskId) return false
        if (runId && s.runId && s.runId !== runId && (!taskKey || s.taskKey !== taskKey)) {
          return false
        }
        return Boolean(
          (dispatchRef && s.dispatchRef === dispatchRef) ||
            (taskId && s.taskId === taskId) ||
            (taskKey && s.taskKey === taskKey)
        )
      })
      if (matchedExisting.length > 0) {
        for (const s of matchedExisting) {
          if (!s.taskKey && taskKey) s.taskKey = taskKey
          if (!s.taskId && taskId) s.taskId = taskId
          if (!s.runId && runId) s.runId = runId
          if (rawBody && !s.closeNote) s.closeNote = rawBody
          if (rawSubject && (!s.titleCandidate || s.titleCandidate === '独立任务已完成')) {
            s.titleCandidate = rawSubject
          }
          if (completedAt > s.completedAt) {
            s.completedAt = completedAt
          }
          if (msgLinks.length > 0) {
            s.externalLinks = mergeLinks(s.externalLinks, msgLinks)
          }
        }
        continue
      }

      const resolvedBot = resolveSeedBot(
        runHint?.botId ?? null,
        runHint?.botName ?? null,
        coordinatorChatId
      )
      if (!dispatchRef && !taskId && !taskKey && !coordinatorChatId && !resolvedBot.botId) {
        continue
      }
      const titleCandidate = rawSubject || coordinatorTitle || rawBody || '独立任务已完成'
      seeds.push({
        source: 'inbox',
        dispatchRef,
        followUpOfDispatchRef: null,
        taskId,
        runId,
        taskKey,
        status,
        titleCandidate,
        summaryCandidate: truncateSingleLine(rawBody || titleCandidate, MAX_WORKER_TASK_SUMMARY_CHARS),
        closeNote: rawBody || null,
        botId: resolvedBot.botId,
        botName: resolvedBot.botName,
        coordinatorChatId,
        coordinatorTitle,
        assigneeSessionId: fromChatId && fromChatId !== coordinatorChatId ? fromChatId : null,
        agentName: 'worker',
        branch: null,
        worktreeId: null,
        workspaceKind: 'worktree',
        startedAt: completedAt,
        completedAt,
        externalLinks: msgLinks,
        repoKeys: msgRepoSet
      })
    }

    // Track distinct explicit taskKeys observed per non-home coordinatorChatId across all 3 zones and settled seeds
    const distinctTaskKeysByCoordChat = new Map<string, Set<string>>()
    const recordCoordTaskKey = (cid: string | null | undefined, tk: string | null | undefined): void => {
      if (!cid || !tk || isChatHome(cid, undefined, chatLookup)) return
      let set = distinctTaskKeysByCoordChat.get(cid)
      if (!set) {
        set = new Set<string>()
        distinctTaskKeysByCoordChat.set(cid, set)
      }
      set.add(tk)
    }
    for (const it of enrichedItems) {
      recordCoordTaskKey(it.chatId, it.taskKey)
      for (const n of it.relayChain ?? []) {
        if (n.roleKind === 'bot') recordCoordTaskKey(n.chatId, it.taskKey)
      }
    }
    for (const pipe of activePipelines) {
      recordCoordTaskKey(pipe.currentChatId, pipe.taskKey)
      for (const n of pipe.relayChain) {
        if (n.roleKind === 'bot') recordCoordTaskKey(n.chatId, pipe.taskKey)
      }
    }
    for (const pipe of completedPipelines) {
      recordCoordTaskKey(pipe.currentChatId, pipe.taskKey)
      for (const n of pipe.relayChain) {
        if (n.roleKind === 'bot') recordCoordTaskKey(n.chatId, pipe.taskKey)
      }
    }
    for (const s of seeds) {
      if (s.source !== 'inbox') {
        recordCoordTaskKey(s.coordinatorChatId, s.taskKey)
      }
    }

    const appendSettledSeedToRelayChainNode = (
      chain: RelayNode[],
      coordChatId: string,
      podToAdd: WorkerPod,
      seedLinks: readonly InboxExternalLink[]
    ): boolean => {
      let targetNodeIdx = -1
      for (let i = chain.length - 1; i >= 0; i--) {
        if (chain[i].roleKind === 'bot' && chain[i].chatId === coordChatId && !chain[i].reusedSession) {
          targetNodeIdx = i
          break
        }
      }
      if (targetNodeIdx < 0) {
        for (let i = chain.length - 1; i >= 0; i--) {
          if (chain[i].roleKind === 'bot' && chain[i].chatId === coordChatId) {
            targetNodeIdx = i
            break
          }
        }
      }
      if (targetNodeIdx < 0) {
        return false
      }
      const node = chain[targetNodeIdx]
      const existingPods = node.workerPods ?? []
      const cleanAddDisp = normalizeDispatchRef(podToAdd.dispatchRef)
      const duplicateIdx = existingPods.findIndex((ep) => {
        const epDisp = normalizeDispatchRef(ep.dispatchRef)
        if (cleanAddDisp && epDisp) {
          return cleanAddDisp === epDisp
        }
        if (podToAdd.sessionId && ep.sessionId && !cleanAddDisp && !epDisp) {
          return podToAdd.sessionId === ep.sessionId
        }
        return ep.podId === podToAdd.podId
      })
      if (duplicateIdx >= 0) {
        const ep = existingPods[duplicateIdx]
        existingPods[duplicateIdx] = {
          ...ep,
          branch: ep.branch ?? podToAdd.branch,
          worktreeId: ep.worktreeId ?? podToAdd.worktreeId,
          ...(ep.sessionId || podToAdd.sessionId ? { sessionId: ep.sessionId ?? podToAdd.sessionId } : {})
        }
        node.workerPods = sortWorkerPodsChronologically([...existingPods])
      } else {
        node.workerPods = sortWorkerPodsChronologically([...existingPods, podToAdd])
      }
      if (seedLinks.length > 0) {
        node.links = mergeLinks(node.links ?? [], seedLinks)
      }
      return true
    }

    // Merge prior completed rounds into any existing pipeline (Active standalone or Bot Item, Needs You item,
    // or Completed Bot Item) sharing the same non-home coordinatorChatId without conflicting taskKey
    const consumedIntoActiveSeedIdxs = new Set<number>()
    for (let sIdx = 0; sIdx < seeds.length; sIdx++) {
      const s = seeds[sIdx]
      if (s.source === 'inbox') continue
      if (s.dispatchRef && activeOrUpperDispatchRefs.has(s.dispatchRef)) {
        continue
      }
      if (s.assigneeSessionId && activeSessionIds.has(s.assigneeSessionId)) {
        continue
      }
      if (!s.coordinatorChatId || isChatHome(s.coordinatorChatId, undefined, chatLookup)) {
        continue
      }
      const cleanWt =
        s.worktreeId && !s.worktreeId.startsWith('wt:') && !sharedOrMainWorktreeIds.has(s.worktreeId)
          ? s.worktreeId
          : null
      const isMultiTaskCoord = (distinctTaskKeysByCoordChat.get(s.coordinatorChatId)?.size ?? 0) > 1
      const canAttachToCard = (
        cardTaskKey: string | null | undefined,
        cardCoordMatch: boolean,
        cardPods: readonly WorkerPod[]
      ): boolean => {
        if (!cardCoordMatch) return false
        if (s.taskKey && cardTaskKey && s.taskKey !== cardTaskKey) return false
        if (s.taskKey && cardTaskKey && s.taskKey === cardTaskKey) return true
        if (cleanWt && cardPods.some((wp) => wp.worktreeId === cleanWt)) return true
        return !isMultiTaskCoord
      }

      const podId =
        (s.dispatchRef ? `dispatch:${s.dispatchRef}` : null) ??
        (s.assigneeSessionId ? `session:${s.assigneeSessionId}` : null) ??
        (cleanWt ? `wt:${cleanWt}:${s.completedAt}` : `seed:${s.completedAt}:${sIdx}`)
      const settledPod: WorkerPod = {
        podId,
        status: s.status === 'canceled' ? 'stopped' : 'completed',
        agentName: s.agentName,
        branch: s.branch,
        taskSummary: s.summaryCandidate || s.titleCandidate,
        startedAt: s.startedAt,
        settledAt: s.completedAt,
        ...(s.dispatchRef ? { dispatchRef: s.dispatchRef } : {}),
        ...(s.assigneeSessionId ? { sessionId: s.assigneeSessionId } : {}),
        terminalHandle: null,
        worktreeId: cleanWt,
        ...(s.worktreeCleaned ? { worktreeCleaned: true } : {}),
        workspaceKind: s.workspaceKind,
        hostId: 'local'
      }

      // 1) Try matching Active Zone card (both item-less standalone and Bot-Item-bound active pipelines)
      const targetActivePipe = activePipelines.find((pipe) => {
        const hasCoord =
          pipe.currentChatId === s.coordinatorChatId ||
          pipe.relayChain.some((n) => n.roleKind === 'bot' && n.chatId === s.coordinatorChatId)
        return canAttachToCard(pipe.taskKey, hasCoord, pipe.workerPods)
      })
      if (targetActivePipe) {
        if (
          appendSettledSeedToRelayChainNode(
            targetActivePipe.relayChain,
            s.coordinatorChatId,
            settledPod,
            s.externalLinks
          )
        ) {
          targetActivePipe.workerPods = targetActivePipe.relayChain.flatMap((n) => n.workerPods ?? [])
          targetActivePipe.externalLinks = mergeLinks(targetActivePipe.externalLinks, s.externalLinks)
          consumedIntoActiveSeedIdxs.add(sIdx)
          continue
        }
      }

      // 2) Try matching Needs You Zone item
      const targetNeedIdx = enrichedItems.findIndex((it) => {
        const chain = it.relayChain ?? []
        const hasCoord =
          it.chatId === s.coordinatorChatId ||
          chain.some((n) => n.roleKind === 'bot' && n.chatId === s.coordinatorChatId)
        return canAttachToCard(it.taskKey, hasCoord, it.workerPods ?? [])
      })
      if (targetNeedIdx >= 0) {
        const targetNeed = enrichedItems[targetNeedIdx]
        const nextChain = (targetNeed.relayChain ?? []).map((n) => ({
          ...n,
          ...(n.workerPods ? { workerPods: [...n.workerPods] } : {})
        }))
        if (appendSettledSeedToRelayChainNode(nextChain, s.coordinatorChatId, settledPod, s.externalLinks)) {
          const allPods = nextChain.flatMap((n) => n.workerPods ?? [])
          enrichedItems[targetNeedIdx] = {
            ...targetNeed,
            relayChain: nextChain,
            workerPods: allPods,
            externalLinks: mergeLinks(targetNeed.externalLinks, s.externalLinks)
          }
          consumedIntoActiveSeedIdxs.add(sIdx)
          continue
        }
      }

      // 3) Try matching Completed Bot-Item pipeline
      const targetCompletedPipe = completedPipelines.find((pipe) => {
        const hasCoord =
          pipe.currentChatId === s.coordinatorChatId ||
          pipe.relayChain.some((n) => n.roleKind === 'bot' && n.chatId === s.coordinatorChatId)
        const allPods = pipe.relayChain.flatMap((n) => n.workerPods ?? [])
        return canAttachToCard(pipe.taskKey, hasCoord, allPods)
      })
      if (targetCompletedPipe) {
        if (
          appendSettledSeedToRelayChainNode(
            targetCompletedPipe.relayChain,
            s.coordinatorChatId,
            settledPod,
            s.externalLinks
          )
        ) {
          targetCompletedPipe.externalLinks = mergeLinks(
            targetCompletedPipe.externalLinks,
            s.externalLinks
          )
          consumedIntoActiveSeedIdxs.add(sIdx)
          continue
        }
      }
    }

    // Pre-filter seeds bound to any Bot Item or still active in Needs You / Active zones
    const eligibleSeeds = seeds.filter((s, sIdx) => {
      if (consumedIntoActiveSeedIdxs.has(sIdx)) {
        return false
      }
      if (
        s.dispatchRef &&
        (allItemDispatchRefs.has(s.dispatchRef) || activeOrUpperDispatchRefs.has(s.dispatchRef))
      ) {
        return false
      }
      if (
        s.followUpOfDispatchRef &&
        (allItemDispatchRefs.has(s.followUpOfDispatchRef) ||
          activeOrUpperDispatchRefs.has(s.followUpOfDispatchRef))
      ) {
        return false
      }
      if (
        s.taskKey &&
        (isTaskKeyClaimedForRepos(s.taskKey, s.repoKeys, allItemTaskKeys) ||
          isTaskKeyClaimedForRepos(s.taskKey, s.repoKeys, activeOrUpperTaskKeys))
      ) {
        return false
      }
      if (s.assigneeSessionId && activeSessionIds.has(s.assigneeSessionId)) {
        return false
      }
      const hasExplicitSettledDispatch = Boolean(
        s.source !== 'worktree' && (s.dispatchRef || s.taskId || s.assigneeSessionId)
      )
      if (!hasExplicitSettledDispatch && s.worktreeId && activeWorktreeIds.has(s.worktreeId)) {
        return false
      }
      return true
    })

    if (eligibleSeeds.length > 0) {
      // Detect shared worktrees referenced by multiple distinct tasks/dispatches
      const wtIdentities = new Map<
        string,
        {
          taskKeys: Set<string>
          taskIds: Set<string>
          runIds: Set<string>
          dispatchRefs: Set<string>
          followUpRefs: Set<string>
          nonHomeCoordChats: Set<string>
          hasHomeOrMissingCoord: boolean
        }
      >()
      for (const s of eligibleSeeds) {
        if (!s.worktreeId || s.worktreeId.startsWith('wt:')) continue
        let info = wtIdentities.get(s.worktreeId)
        if (!info) {
          info = {
            taskKeys: new Set(),
            taskIds: new Set(),
            runIds: new Set(),
            dispatchRefs: new Set(),
            followUpRefs: new Set(),
            nonHomeCoordChats: new Set(),
            hasHomeOrMissingCoord: false
          }
          wtIdentities.set(s.worktreeId, info)
        }
        if (s.taskKey) info.taskKeys.add(s.taskKey)
        if (s.taskId) info.taskIds.add(s.taskId)
        if (s.runId) info.runIds.add(s.runId)
        if (s.dispatchRef) info.dispatchRefs.add(s.dispatchRef)
        if (s.followUpOfDispatchRef) info.followUpRefs.add(s.followUpOfDispatchRef)
        if (s.coordinatorChatId && !isChatHome(s.coordinatorChatId, undefined, chatLookup)) {
          info.nonHomeCoordChats.add(s.coordinatorChatId)
        } else {
          info.hasHomeOrMissingCoord = true
        }
      }
      for (const [wtId, info] of wtIdentities.entries()) {
        if (info.taskKeys.size > 1) {
          sharedOrMainWorktreeIds.add(wtId)
          continue
        }
        const isSingleNonHomeCoord =
          !info.hasHomeOrMissingCoord && info.nonHomeCoordChats.size === 1
        if (isSingleNonHomeCoord || info.taskKeys.size === 1) {
          continue
        }
        if (info.taskIds.size > 1 || info.runIds.size > 1) {
          sharedOrMainWorktreeIds.add(wtId)
          continue
        }
        if (info.dispatchRefs.size > 1 && info.taskKeys.size === 0 && info.taskIds.size === 0) {
          const allLinkedByFollowUp = Array.from(info.dispatchRefs).every(
            (dr, idx) =>
              idx === 0 ||
              info.followUpRefs.has(dr) ||
              eligibleSeeds.some(
                (es) =>
                  es.worktreeId === wtId &&
                  es.dispatchRef === dr &&
                  Boolean(es.followUpOfDispatchRef && info.dispatchRefs.has(es.followUpOfDispatchRef))
              )
          )
          if (!allLinkedByFollowUp) {
            sharedOrMainWorktreeIds.add(wtId)
          }
        }
      }

      const parentIdx = eligibleSeeds.map((_, i) => i)
      const findSeedRoot = (x: number): number => {
        let cur = x
        while (parentIdx[cur] !== cur) {
          parentIdx[cur] = parentIdx[parentIdx[cur]]
          cur = parentIdx[cur]
        }
        return cur
      }
      const collectRootSeeds = (root: number): StandaloneSeed[] => {
        const out: StandaloneSeed[] = []
        for (let i = 0; i < eligibleSeeds.length; i++) {
          if (findSeedRoot(i) === root) out.push(eligibleSeeds[i])
        }
        return out
      }
      const getSingleNonHomeCoord = (grp: readonly StandaloneSeed[]): string | null => {
        let found: string | null = null
        for (const s of grp) {
          if (!s.coordinatorChatId || isChatHome(s.coordinatorChatId, undefined, chatLookup)) {
            return null
          }
          if (found === null) {
            found = s.coordinatorChatId
          } else if (found !== s.coordinatorChatId) {
            return null
          }
        }
        return found
      }
      const hasSharedDedicatedWorktree = (
        grpA: readonly StandaloneSeed[],
        grpB: readonly StandaloneSeed[]
      ): boolean => {
        const wtsA = new Set(
          grpA
            .map((s) => s.worktreeId)
            .filter(
              (w): w is string =>
                Boolean(w && !w.startsWith('wt:') && !sharedOrMainWorktreeIds.has(w))
            )
        )
        if (wtsA.size === 0) return false
        return grpB.some(
          (s) =>
            Boolean(
              s.worktreeId &&
                !s.worktreeId.startsWith('wt:') &&
                !sharedOrMainWorktreeIds.has(s.worktreeId) &&
                wtsA.has(s.worktreeId)
            )
        )
      }
      const hasConflictingIdentity = (
        a: number,
        b: number,
        mode: 'strong' | 'worktree' | 'coord'
      ): boolean => {
        const ra = findSeedRoot(a)
        const rb = findSeedRoot(b)
        if (ra === rb) return false
        const groupA = collectRootSeeds(ra)
        const groupB = collectRootSeeds(rb)
        const reposA = new Set<string>()
        const reposB = new Set<string>()
        for (const s of groupA) {
          for (const rk of s.repoKeys) reposA.add(rk)
        }
        for (const s of groupB) {
          for (const rk of s.repoKeys) reposB.add(rk)
        }
        if (doRepoIdentitiesConflict(reposA, reposB)) {
          return true
        }
        const tksA = new Set(groupA.map((s) => s.taskKey).filter((v): v is string => Boolean(v)))
        const tksB = new Set(groupB.map((s) => s.taskKey).filter((v): v is string => Boolean(v)))
        if (tksA.size > 0 && tksB.size > 0) {
          const hasCommonTk = Array.from(tksA).some((tk) => tksB.has(tk))
          if (!hasCommonTk) return true
        }
        const shareCommonTk =
          tksA.size > 0 && tksB.size > 0 && Array.from(tksA).some((tk) => tksB.has(tk))
        const coordA = getSingleNonHomeCoord(groupA)
        const coordB = getSingleNonHomeCoord(groupB)
        const shareSameNonHomeCoord = Boolean(
          coordA &&
            coordB &&
            coordA === coordB &&
            (mode === 'coord' ||
              mode === 'worktree' ||
              hasSharedDedicatedWorktree(groupA, groupB) ||
              (distinctTaskKeysByCoordChat.get(coordA)?.size ?? 0) <= 1)
        )
        if (!shareCommonTk && !shareSameNonHomeCoord) {
          const tidsA = new Set(groupA.map((s) => s.taskId).filter((v): v is string => Boolean(v)))
          const tidsB = new Set(groupB.map((s) => s.taskId).filter((v): v is string => Boolean(v)))
          if (tidsA.size > 0 && tidsB.size > 0) {
            const hasCommonTid = Array.from(tidsA).some((tid) => tidsB.has(tid))
            if (!hasCommonTid) return true
          }
          if (mode === 'worktree') {
            const ridsA = new Set(groupA.map((s) => s.runId).filter((v): v is string => Boolean(v)))
            const ridsB = new Set(groupB.map((s) => s.runId).filter((v): v is string => Boolean(v)))
            if (ridsA.size > 0 && ridsB.size > 0) {
              const hasCommonRid = Array.from(ridsA).some((rid) => ridsB.has(rid))
              if (!hasCommonRid) return true
            }
            const dispsA = new Set(
              groupA.map((s) => s.dispatchRef).filter((v): v is string => Boolean(v))
            )
            const dispsB = new Set(
              groupB.map((s) => s.dispatchRef).filter((v): v is string => Boolean(v))
            )
            if (dispsA.size > 0 && dispsB.size > 0) {
              const shareDispOrFollow =
                Array.from(dispsA).some((d) => dispsB.has(d)) ||
                groupA.some(
                  (s) => Boolean(s.followUpOfDispatchRef && dispsB.has(s.followUpOfDispatchRef))
                ) ||
                groupB.some(
                  (s) => Boolean(s.followUpOfDispatchRef && dispsA.has(s.followUpOfDispatchRef))
                )
              if (!shareDispOrFollow) return true
            }
          }
        }
        return false
      }
      const unionSeeds = (
        a: number,
        b: number,
        mode: 'strong' | 'worktree' | 'coord' = 'strong'
      ): void => {
        const ra = findSeedRoot(a)
        const rb = findSeedRoot(b)
        if (ra !== rb && !hasConflictingIdentity(ra, rb, mode)) {
          parentIdx[rb] = ra
        }
      }

      const byDispatch = new Map<string, number>()
      const byTaskId = new Map<string, number>()
      const byTaskKey = new Map<string, number[]>()
      const byAssigneeSession = new Map<string, number>()
      const byWorktree = new Map<string, number>()
      const byNonHomeCoord = new Map<string, number>()
      for (let i = 0; i < eligibleSeeds.length; i++) {
        const s = eligibleSeeds[i]
        if (s.dispatchRef) {
          if (byDispatch.has(s.dispatchRef)) unionSeeds(byDispatch.get(s.dispatchRef)!, i)
          else byDispatch.set(s.dispatchRef, i)
        }
        if (s.taskId) {
          if (byTaskId.has(s.taskId)) unionSeeds(byTaskId.get(s.taskId)!, i)
          else byTaskId.set(s.taskId, i)
        }
        if (s.taskKey) {
          const prevTkList = byTaskKey.get(s.taskKey)
          if (prevTkList) {
            for (const prevIdx of prevTkList) {
              unionSeeds(prevIdx, i)
            }
            prevTkList.push(i)
          } else {
            byTaskKey.set(s.taskKey, [i])
          }
        }
        if (s.assigneeSessionId) {
          if (byAssigneeSession.has(s.assigneeSessionId)) {
            unionSeeds(byAssigneeSession.get(s.assigneeSessionId)!, i)
          } else {
            byAssigneeSession.set(s.assigneeSessionId, i)
          }
        }
      }
      for (let i = 0; i < eligibleSeeds.length; i++) {
        const followRef = eligibleSeeds[i].followUpOfDispatchRef
        if (followRef && byDispatch.has(followRef)) {
          unionSeeds(byDispatch.get(followRef)!, i)
        }
      }
      for (let i = 0; i < eligibleSeeds.length; i++) {
        const s = eligibleSeeds[i]
        if (
          s.worktreeId &&
          !s.worktreeId.startsWith('wt:') &&
          !sharedOrMainWorktreeIds.has(s.worktreeId)
        ) {
          if (byWorktree.has(s.worktreeId)) {
            unionSeeds(byWorktree.get(s.worktreeId)!, i, 'worktree')
          } else {
            byWorktree.set(s.worktreeId, i)
          }
        }
      }
      for (let i = 0; i < eligibleSeeds.length; i++) {
        const s = eligibleSeeds[i]
        if (
          s.coordinatorChatId &&
          !isChatHome(s.coordinatorChatId, undefined, chatLookup) &&
          (distinctTaskKeysByCoordChat.get(s.coordinatorChatId)?.size ?? 0) <= 1
        ) {
          if (byNonHomeCoord.has(s.coordinatorChatId)) {
            unionSeeds(byNonHomeCoord.get(s.coordinatorChatId)!, i, 'coord')
          } else {
            byNonHomeCoord.set(s.coordinatorChatId, i)
          }
        }
      }

      const seedGroups = new Map<number, StandaloneSeed[]>()
      for (let i = 0; i < eligibleSeeds.length; i++) {
        const r = findSeedRoot(i)
        const list = seedGroups.get(r) ?? []
        list.push(eligibleSeeds[i])
        seedGroups.set(r, list)
      }
      const coordChatGroupCounts = new Map<string, number>()
      for (const group of seedGroups.values()) {
        const coordChat = group.find((s) => s.coordinatorChatId)?.coordinatorChatId ?? null
        if (coordChat && !isChatHome(coordChat, undefined, chatLookup)) {
          coordChatGroupCounts.set(coordChat, (coordChatGroupCounts.get(coordChat) ?? 0) + 1)
        }
      }

      for (const group of seedGroups.values()) {
        const sortedGroup = [...group].sort((a, b) => b.completedAt - a.completedAt)
        const latest = sortedGroup[0]
        const groupCompletedAt = Math.max(...sortedGroup.map((s) => s.completedAt))
        if (groupCompletedAt <= 0 || params.nowMs - groupCompletedAt > COMPLETED_RETENTION_MS) {
          continue
        }
        const earliestStartedAt = Math.min(
          ...sortedGroup.map((s) => (s.startedAt > 0 ? s.startedAt : groupCompletedAt))
        )
        const groupRepoKeys = new Set<string>()
        for (const s of sortedGroup) {
          for (const rk of s.repoKeys) groupRepoKeys.add(rk)
          recordFinalTaskRepoSet(s.taskKey, s.repoKeys)
        }
        const initialTaskKey = sortedGroup.find((s) => s.taskKey)?.taskKey ?? null
        const coordinatorChatId =
          sortedGroup.find((s) => s.coordinatorChatId)?.coordinatorChatId ?? null
        const isCoordHome = isChatHome(coordinatorChatId, undefined, chatLookup)

        const { events, discoveredTaskKey } = collectChainEvents({
          taskKey: initialTaskKey,
          seedRepoKeys: groupRepoKeys,
          chatId: coordinatorChatId,
          isHomeChat: isCoordHome,
          allEvents,
          chatLookup,
          chatTaskKeyByChatId,
          eventRepoKeys,
          chatRepoKeysByChatId: singleRepoChatMap
        })
        const groupTaskKey = discoveredTaskKey ?? initialTaskKey
        if (
          groupTaskKey &&
          (isTaskKeyClaimedForRepos(groupTaskKey, groupRepoKeys, allItemTaskKeys) ||
            isTaskKeyClaimedForRepos(groupTaskKey, groupRepoKeys, activeOrUpperTaskKeys))
        ) {
          continue
        }

        if (coordinatorChatId && !isCoordHome) {
          if (
            findCompatibleActiveIdxByChatId(coordinatorChatId, groupTaskKey) !== null ||
            isChatOccupiedByCompatibleUpper(coordinatorChatId, groupTaskKey)
          ) {
            continue
          }
          const itemClaims = allItemChatClaimsByChatId.get(coordinatorChatId)
          if (
            itemClaims &&
            itemClaims.some((claim) =>
              isPodTaskCompatibleWithOwner(groupTaskKey, claim.taskKey, claim.claimedChildTaskKeys)
            )
          ) {
            continue
          }
        }

        const botSeed = sortedGroup.find((s) => s.botId) ?? latest
        const matchedRealBot = botSeed.botId
          ? botsById.get(botSeed.botId) ?? botsByNameLower.get(botSeed.botId.toLowerCase()) ?? null
          : botSeed.botName
            ? botsByNameLower.get(botSeed.botName.toLowerCase()) ?? null
            : null
        const realBotId =
          matchedRealBot?.id ??
          (botsById.size === 0 && botSeed.botId && botSeed.botId.toLowerCase() !== 'worker'
            ? botSeed.botId
            : null)
        const displayBotName =
          matchedRealBot?.name ??
          botSeed.botName ??
          (latest.agentName && latest.agentName !== 'worker' ? latest.agentName : 'Worker')

        const threadId = events.find((e) => e.threadId)?.threadId ?? null
        const fallbackAnchor =
          sortedGroup.find((s) => s.dispatchRef)?.dispatchRef ??
          sortedGroup.find((s) => s.taskId)?.taskId ??
          sortedGroup.find((s) => s.worktreeId)?.worktreeId ??
          sortedGroup.find((s) => s.assigneeSessionId)?.assigneeSessionId ??
          `standalone:${groupCompletedAt}`
        const isSharedCoordChatAcrossStandalone = Boolean(
          !isCoordHome &&
            coordinatorChatId &&
            (coordChatGroupCounts.get(coordinatorChatId) ?? 0) > 1
        )
        const baseCompletedKey = extractPipelineKey({
          taskKey: groupTaskKey,
          threadId,
          botId: realBotId ?? 'standalone',
          chatId: !isCoordHome && !isSharedCoordChatAcrossStandalone ? coordinatorChatId : null,
          fallbackId:
            isSharedCoordChatAcrossStandalone && coordinatorChatId
              ? `${coordinatorChatId}:${fallbackAnchor}`
              : fallbackAnchor
        })
        const pipelineKey = disambiguatePipelineKeyForRepo(
          baseCompletedKey,
          groupTaskKey,
          groupRepoKeys,
          !isCoordHome && coordinatorChatId ? coordinatorChatId : fallbackAnchor
        )
        if (
          upperPipelineKeys.has(pipelineKey) ||
          seenLowerKeys.has(pipelineKey) ||
          seenCompletedKeys.has(pipelineKey) ||
          allItemPipelineKeys.has(pipelineKey)
        ) {
          continue
        }
        seenCompletedKeys.add(pipelineKey)

        const groupStatus: CompletedPipelineStatus = sortedGroup.every(
          (s) => s.status === 'canceled'
        )
          ? 'canceled'
          : 'done'
        const chronologicalGroup = [...sortedGroup].sort((a, b) => {
          if (a.startedAt !== b.startedAt) return a.startedAt - b.startedAt
          return a.completedAt - b.completedAt
        })
        const coordPreferredTitle =
          sortedGroup.length > 1
            ? sortedGroup.find((s) => s.coordinatorTitle && s.coordinatorTitle.trim())
                ?.coordinatorTitle
            : null
        const rawTitle =
          coordPreferredTitle ||
          chronologicalGroup.find(
            (s) => s.titleCandidate && s.titleCandidate !== '独立任务已完成'
          )?.titleCandidate ||
          latest.titleCandidate
        const cleanTitle = cleanPipelineTitle(rawTitle, groupTaskKey, botsByNameLower)
        const closeNote = sortedGroup.find((s) => s.closeNote)?.closeNote ?? null

        // Deduplicate worker pods within the standalone task group in chronological order
        const dispatchByAssigneeInGroup = new Map<string, string>()
        for (const s of sortedGroup) {
          if (s.assigneeSessionId && s.dispatchRef && !dispatchByAssigneeInGroup.has(s.assigneeSessionId)) {
            dispatchByAssigneeInGroup.set(s.assigneeSessionId, s.dispatchRef)
          }
        }
        const podRecByKey = new Map<string, WorktreePodRecord>()
        for (const s of chronologicalGroup) {
          const canonicalDisp =
            s.dispatchRef ??
            (s.assigneeSessionId ? dispatchByAssigneeInGroup.get(s.assigneeSessionId) ?? null : null)
          const podDedupKey =
            (canonicalDisp ? `disp:${canonicalDisp}` : null) ??
            (s.assigneeSessionId ? `sess:${s.assigneeSessionId}` : null) ??
            (s.worktreeId ? `wt:${s.worktreeId}` : null) ??
            `seed:${s.completedAt}:${s.titleCandidate}`
          const podStatus: WorkerPodStatus =
            groupStatus === 'canceled' ? 'stopped' : 'completed'
          const podId =
            (canonicalDisp ? `dispatch:${canonicalDisp}` : null) ??
            (s.assigneeSessionId ? `session:${s.assigneeSessionId}` : null) ??
            (s.worktreeId ? `wt:${s.worktreeId}` : podDedupKey)
          const existing = podRecByKey.get(podDedupKey)
          const cleanWorktreeId =
            s.worktreeId && !s.worktreeId.startsWith('wt:') ? s.worktreeId : existing?.pod.worktreeId ?? null
          podRecByKey.set(podDedupKey, {
            pod: {
              podId: existing?.pod.podId ?? podId,
              status: podStatus,
              agentName: s.agentName !== 'worker' ? s.agentName : existing?.pod.agentName ?? s.agentName,
              branch: s.branch ?? existing?.pod.branch ?? null,
              taskSummary: s.summaryCandidate || existing?.pod.taskSummary || cleanTitle,
              startedAt: Math.min(existing?.pod.startedAt ?? s.startedAt, s.startedAt),
              settledAt: Math.max(existing?.pod.settledAt ?? s.completedAt, s.completedAt),
              ...(canonicalDisp || existing?.dispatchRef
                ? { dispatchRef: canonicalDisp ?? existing?.dispatchRef ?? null }
                : {}),
              ...(s.assigneeSessionId || existing?.agentChatId
                ? { sessionId: s.assigneeSessionId ?? existing?.agentChatId ?? null }
                : {}),
              terminalHandle: null,
              worktreeId: cleanWorktreeId,
              ...(s.worktreeCleaned || existing?.pod.worktreeCleaned
                ? { worktreeCleaned: true }
                : {}),
              workspaceKind: s.workspaceKind,
              hostId: 'local'
            },
            botId: realBotId,
            botName: displayBotName,
            taskKey: groupTaskKey,
            parentChatId: coordinatorChatId,
            agentChatId: s.assigneeSessionId ?? existing?.agentChatId ?? null,
            linkedItemNumbers: [],
            linkedItemUids: [],
            explicitItemNumbers: [],
            explicitScopedItemKeys: [],
            externalLinks: mergeLinks(existing?.externalLinks ?? [], s.externalLinks),
            dispatchRef: canonicalDisp ?? existing?.dispatchRef ?? null
          })
        }
        const groupPodRecords = Array.from(podRecByKey.values())

        const groupSeedTriggerKind =
          sortedGroup.find((s) => s.triggerKind)?.triggerKind ?? null
        const relayChain = buildRelayChain({
          currentBot: { id: realBotId, name: displayBotName },
          currentChatId: coordinatorChatId,
          isWaitingOwner: false,
          isTailWorking: false,
          terminalStatus: groupStatus,
          updatedAt: earliestStartedAt,
          events,
          titleCandidates: sortedGroup.flatMap((s) => [s.coordinatorTitle, s.titleCandidate]),
          botsByNameLower,
          openChatIdsByBotId,
          fetchedChatsBotIds,
          currentSummary: closeNote
            ? truncateSingleLine(closeNote, MAX_HANDOFF_SUMMARY_CHARS)
            : truncateSingleLine(cleanTitle, MAX_HANDOFF_SUMMARY_CHARS),
          currentAssignmentSummary: cleanTitle,
          currentOutputMarkdown: closeNote,
          chatLookup,
          taskKey: groupTaskKey,
          podRecords: groupPodRecords,
          chatTriggerOrigins: resolvedChatTriggerOrigins,
          seedTriggerKind: groupSeedTriggerKind
        })

        let externalLinks: InboxExternalLink[] = []
        for (const s of sortedGroup) {
          externalLinks = mergeLinks(externalLinks, s.externalLinks)
        }
        externalLinks = mergeLinks(
          externalLinks,
          relayChain.flatMap((n) => n.links)
        )

        completedPipelines.push({
          pipelineKey,
          taskKey: groupTaskKey,
          title: cleanTitle,
          status: groupStatus,
          currentBotId: realBotId ?? '',
          currentBotName: displayBotName,
          currentChatId: coordinatorChatId,
          itemNumber: null,
          relayChain,
          closeNote,
          externalLinks,
          completedAt: groupCompletedAt,
          updatedAt: groupCompletedAt,
          ...(relayChain[0]?.roleKind === 'automation' || relayChain[0]?.roleKind === 'system'
            ? { triggerKind: relayChain[0].roleKind }
            : {})
        })
      }
    }
  }

  completedPipelines.sort((a, b) => {
    if (b.completedAt !== a.completedAt) {
      return b.completedAt - a.completedAt
    }
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt
    }
    return a.pipelineKey.localeCompare(b.pipelineKey)
  })

  const finalItems = sortInboxItems(enrichedItems)
  const finalCompleted = completedPipelines.slice(0, MAX_COMPLETED_PIPELINES)

  annotateSharedSessionsAcrossPipelines({
    items: finalItems,
    activePipelines,
    completedPipelines: finalCompleted,
    chatTitleByChatId,
    knownChatItems
  })

  const resolveCoordAvailability = (
    botId: string | null,
    chatId: string | null,
    explicitIsHome?: boolean,
    explicitAvailable?: boolean
  ): {
    coordBotId: string | null
    coordChatId: string | null
    unavailableReason?: 'home_chat' | 'chat_closed' | 'no_coordinator'
  } => {
    const cleanBotId = botId && botId.toLowerCase() !== 'worker' ? botId : null
    const cleanChatId = cleanBotId && chatId ? chatId : null
    if (!cleanBotId || !cleanChatId) {
      return { coordBotId: null, coordChatId: null, unavailableReason: 'no_coordinator' }
    }
    const isHome = explicitIsHome === true || isChatHome(cleanChatId, undefined, chatLookup)
    if (isHome) {
      return { coordBotId: null, coordChatId: null, unavailableReason: 'home_chat' }
    }
    const isAvailable =
      explicitAvailable !== undefined
        ? explicitAvailable
        : fetchedChatsBotIds.has(cleanBotId)
          ? (openChatIdsByBotId.get(cleanBotId)?.has(cleanChatId) ?? false)
          : true
    if (!isAvailable) {
      return { coordBotId: null, coordChatId: null, unavailableReason: 'chat_closed' }
    }
    return { coordBotId: cleanBotId, coordChatId: cleanChatId }
  }

  const decorateWorkerPod = (
    pod: WorkerPod,
    fallbackBotId: string | null,
    fallbackChatId: string | null,
    explicitIsHome?: boolean,
    explicitAvailable?: boolean
  ): WorkerPod => {
    const hasExplicitPodCoord =
      pod.coordinatorBotId !== undefined || pod.coordinatorChatId !== undefined
    const resolved = hasExplicitPodCoord
      ? resolveCoordAvailability(
          pod.coordinatorBotId ?? null,
          pod.coordinatorChatId ?? null,
          pod.coordinatorChatId === fallbackChatId ? explicitIsHome : undefined,
          pod.coordinatorChatId === fallbackChatId ? explicitAvailable : undefined
        )
      : resolveCoordAvailability(
          fallbackBotId,
          fallbackChatId,
          explicitIsHome,
          explicitAvailable
        )
    const nextReason = pod.coordinatorUnavailableReason ?? resolved.unavailableReason
    const nextCleaned =
      pod.worktreeCleaned === true ||
      Boolean(
        (!pod.hostId || pod.hostId === 'local') &&
          pod.worktreeId &&
          pod.workspaceKind === 'worktree' &&
          params.isWorktreeCleaned?.(pod.worktreeId)
      )
    return {
      ...pod,
      coordinatorBotId: resolved.coordBotId,
      coordinatorChatId: resolved.coordChatId,
      ...(nextReason && !resolved.coordChatId ? { coordinatorUnavailableReason: nextReason } : {}),
      ...(nextCleaned ? { worktreeCleaned: true } : {})
    }
  }

  const decorateRelayChainPods = (
    chain: readonly RelayNode[] | undefined,
    cardBotId: string | null,
    cardChatId: string | null,
    cardIsHome?: boolean
  ): { chain: RelayNode[] | undefined; byPodId: Map<string, WorkerPod> } => {
    const byPodId = new Map<string, WorkerPod>()
    if (!chain) {
      return { chain: undefined, byPodId }
    }
    const nextChain = chain.map((node) => {
      if (!node.workerPods || node.workerPods.length === 0) {
        return node
      }
      const useNodeCoord = node.roleKind === 'bot' && Boolean(node.botId || node.chatId)
      const nodeBotId =
        useNodeCoord && node.botId && node.botId.toLowerCase() !== 'worker'
          ? node.botId
          : cardBotId
      const nodeChatId = useNodeCoord && node.chatId ? node.chatId : cardChatId
      const nodeIsHome =
        useNodeCoord && node.chatId ? node.isHomeChat === true : cardIsHome
      const nodeAvailable =
        useNodeCoord && node.chatId ? node.chatAvailable : undefined
      const nextPods = node.workerPods.map((p) => {
        const decorated = decorateWorkerPod(
          p,
          nodeBotId,
          nodeChatId,
          nodeIsHome,
          nodeAvailable
        )
        byPodId.set(decorated.podId, decorated)
        return decorated
      })
      return { ...node, workerPods: nextPods }
    })
    return { chain: nextChain, byPodId }
  }

  for (let i = 0; i < finalItems.length; i++) {
    const it = finalItems[i]
    const fallbackBot = it.botId && it.botId.toLowerCase() !== 'worker' ? it.botId : null
    const { chain, byPodId } = decorateRelayChainPods(
      it.relayChain,
      fallbackBot,
      it.chatId || null,
      it.isHomeChat
    )
    const nextTopPods = it.workerPods
      ? it.workerPods.map(
          (p) =>
            byPodId.get(p.podId) ??
            decorateWorkerPod(p, fallbackBot, it.chatId || null, it.isHomeChat)
        )
      : it.workerPods
    finalItems[i] = {
      ...it,
      ...(chain !== undefined ? { relayChain: chain } : {}),
      ...(nextTopPods !== undefined ? { workerPods: nextTopPods } : {})
    }
  }
  for (let i = 0; i < activePipelines.length; i++) {
    const pipe = activePipelines[i]
    const fallbackBot =
      pipe.currentBotId && pipe.currentBotId.toLowerCase() !== 'worker'
        ? pipe.currentBotId
        : null
    const { chain, byPodId } = decorateRelayChainPods(
      pipe.relayChain,
      fallbackBot,
      pipe.currentChatId
    )
    activePipelines[i] = {
      ...pipe,
      relayChain: chain ?? pipe.relayChain,
      workerPods: pipe.workerPods.map(
        (p) => byPodId.get(p.podId) ?? decorateWorkerPod(p, fallbackBot, pipe.currentChatId)
      )
    }
  }
  for (let i = 0; i < finalCompleted.length; i++) {
    const pipe = finalCompleted[i]
    const fallbackBot =
      pipe.currentBotId && pipe.currentBotId.toLowerCase() !== 'worker'
        ? pipe.currentBotId
        : null
    const { chain } = decorateRelayChainPods(
      pipe.relayChain,
      fallbackBot,
      pipe.currentChatId
    )
    finalCompleted[i] = {
      ...pipe,
      relayChain: chain ?? pipe.relayChain
    }
  }

  const runningPipelines: ActivePipelineItem[] = []
  const waitingPipelines: ActivePipelineItem[] = []
  for (const pipe of activePipelines) {
    if (isStaticWaitingPipeline(pipe)) {
      waitingPipelines.push(pipe)
    } else {
      runningPipelines.push(pipe)
    }
  }

  return {
    items: finalItems,
    activePipelines: runningPipelines,
    waitingPipelines,
    completedPipelines: finalCompleted
  }
}

export function annotateSharedSessionsAcrossPipelines(params: {
  items: InboxItem[]
  activePipelines: ActivePipelineItem[]
  waitingPipelines?: ActivePipelineItem[]
  completedPipelines: CompletedPipelineItem[]
  chatTitleByChatId?: ReadonlyMap<string, string>
  knownChatItems?: ReadonlyArray<{
    chatId: string | null | undefined
    itemNumber?: number | null
    uid?: string | null
    taskKey?: string | null
  }>
}): void {
  const stripSharedNodeFlags = (chain: readonly RelayNode[]): RelayNode[] =>
    chain.map((node) => {
      if (
        node.sharedSession === undefined &&
        node.reusedSession === undefined &&
        node.reusedItemLinksClaimed === undefined &&
        node.postCloseOpenWindowCandidate === undefined &&
        node.primaryPipelineKey === undefined &&
        node.primaryTaskKey === undefined
      ) {
        return node
      }
      const cleanNode: RelayNode = { ...node }
      delete cleanNode.sharedSession
      delete cleanNode.reusedSession
      delete cleanNode.reusedItemLinksClaimed
      delete cleanNode.postCloseOpenWindowCandidate
      delete cleanNode.primaryPipelineKey
      delete cleanNode.primaryTaskKey
      return cleanNode
    })

  // Step 1: Idempotent reset of previous shared/reused node annotations & disambiguated item pipelineKey suffixes
  for (let i = 0; i < params.items.length; i++) {
    const it = params.items[i]
    const suffix = `:item:${it.uid}`
    const basePk =
      typeof it.pipelineKey === 'string' && it.pipelineKey.endsWith(suffix)
        ? it.pipelineKey.slice(0, -suffix.length)
        : it.pipelineKey
    const cleanChain = it.relayChain ? stripSharedNodeFlags(it.relayChain) : it.relayChain
    if (basePk !== it.pipelineKey || cleanChain !== it.relayChain) {
      params.items[i] = {
        ...it,
        ...(basePk !== undefined ? { pipelineKey: basePk } : {}),
        ...(cleanChain !== undefined ? { relayChain: cleanChain } : {})
      }
    }
  }
  for (let i = 0; i < params.activePipelines.length; i++) {
    const p = params.activePipelines[i]
    const cleanChain = stripSharedNodeFlags(p.relayChain)
    if (cleanChain !== p.relayChain) {
      params.activePipelines[i] = { ...p, relayChain: cleanChain }
    }
  }
  const waitingList = params.waitingPipelines ?? []
  for (let i = 0; i < waitingList.length; i++) {
    const p = waitingList[i]
    const cleanChain = stripSharedNodeFlags(p.relayChain)
    if (cleanChain !== p.relayChain) {
      waitingList[i] = { ...p, relayChain: cleanChain }
    }
  }
  for (let i = 0; i < params.completedPipelines.length; i++) {
    const p = params.completedPipelines[i]
    const cleanChain = stripSharedNodeFlags(p.relayChain)
    if (cleanChain !== p.relayChain) {
      params.completedPipelines[i] = { ...p, relayChain: cleanChain }
    }
  }

  // Step 2: Disambiguate duplicate `pipelineKey` across multiple `Needs You` items (or cross-zone collisions)
  // so `worker.ts` & `panel` never overwrite distinct per-card Token badges under the same key.
  const reservedLowerKeys = new Set<string>()
  for (const p of params.activePipelines) {
    reservedLowerKeys.add(p.pipelineKey)
  }
  for (const p of waitingList) {
    reservedLowerKeys.add(p.pipelineKey)
  }
  for (const p of params.completedPipelines) {
    reservedLowerKeys.add(p.pipelineKey)
  }
  const itemIndicesByPk = new Map<string, number[]>()
  for (let i = 0; i < params.items.length; i++) {
    const pk = params.items[i].pipelineKey ?? `needs:${params.items[i].uid}`
    const list = itemIndicesByPk.get(pk) ?? []
    list.push(i)
    itemIndicesByPk.set(pk, list)
  }
  for (const [pk, idxs] of itemIndicesByPk.entries()) {
    if (idxs.length <= 1 && !reservedLowerKeys.has(pk)) {
      continue
    }
    const sortedIdxs = [...idxs].sort((ia, ib) => {
      const a = params.items[ia]
      const b = params.items[ib]
      const numA = typeof a.number === 'number' && Number.isFinite(a.number) ? a.number : Number.POSITIVE_INFINITY
      const numB = typeof b.number === 'number' && Number.isFinite(b.number) ? b.number : Number.POSITIVE_INFINITY
      if (numA !== numB) return numA - numB
      if (a.askedAt !== b.askedAt) return a.askedAt - b.askedAt
      return a.uid.localeCompare(b.uid)
    })
    const startDisambiguateAt = reservedLowerKeys.has(pk) ? 0 : 1
    for (let k = startDisambiguateAt; k < sortedIdxs.length; k++) {
      const targetIdx = sortedIdxs[k]
      const it = params.items[targetIdx]
      params.items[targetIdx] = {
        ...it,
        pipelineKey: `${pk}:item:${it.uid}`
      }
    }
  }

  type CardEntry = {
    cardKey: string
    zone: 'needs' | 'active' | 'waiting' | 'completed'
    idx: number
    pipelineKey: string
    taskKey: string | null
    ownItemTitleTaskKey: string | null
    cardItemNumber: number | null
    updatedAt: number
    getChain: () => RelayNode[]
    setChain: (next: RelayNode[]) => void
    getLinks: () => InboxExternalLink[]
    setLinks: (next: InboxExternalLink[]) => void
  }

  const cards: CardEntry[] = []
  for (let i = 0; i < params.items.length; i++) {
    const it = params.items[i]
    if (!it.relayChain || it.relayChain.length === 0) {
      continue
    }
    cards.push({
      cardKey: `needs:${it.uid}`,
      zone: 'needs',
      idx: i,
      pipelineKey: it.pipelineKey ?? `needs:${it.uid}`,
      taskKey: it.taskKey ?? null,
      ownItemTitleTaskKey: extractItemOwnTaskKey(it.title),
      cardItemNumber: typeof it.number === 'number' && Number.isFinite(it.number) ? it.number : null,
      updatedAt: it.updatedAt,
      getChain: () => params.items[i].relayChain ?? [],
      setChain: (next) => {
        params.items[i] = { ...params.items[i], relayChain: next }
      },
      getLinks: () => params.items[i].externalLinks ?? [],
      setLinks: (next) => {
        params.items[i] = { ...params.items[i], externalLinks: next }
      }
    })
  }
  for (let i = 0; i < params.activePipelines.length; i++) {
    const p = params.activePipelines[i]
    if (!p.relayChain || p.relayChain.length === 0) {
      continue
    }
    cards.push({
      cardKey: `active:${p.pipelineKey}`,
      zone: 'active',
      idx: i,
      pipelineKey: p.pipelineKey,
      taskKey: p.taskKey,
      ownItemTitleTaskKey: extractItemOwnTaskKey(p.title),
      cardItemNumber:
        typeof p.itemNumber === 'number' && Number.isFinite(p.itemNumber) ? p.itemNumber : null,
      updatedAt: p.updatedAt,
      getChain: () => params.activePipelines[i].relayChain,
      setChain: (next) => {
        params.activePipelines[i] = { ...params.activePipelines[i], relayChain: next }
      },
      getLinks: () => params.activePipelines[i].externalLinks,
      setLinks: (next) => {
        params.activePipelines[i] = { ...params.activePipelines[i], externalLinks: next }
      }
    })
  }
  for (let i = 0; i < waitingList.length; i++) {
    const p = waitingList[i]
    if (!p.relayChain || p.relayChain.length === 0) {
      continue
    }
    cards.push({
      cardKey: `waiting:${p.pipelineKey}`,
      zone: 'waiting',
      idx: i,
      pipelineKey: p.pipelineKey,
      taskKey: p.taskKey,
      ownItemTitleTaskKey: extractItemOwnTaskKey(p.title),
      cardItemNumber:
        typeof p.itemNumber === 'number' && Number.isFinite(p.itemNumber) ? p.itemNumber : null,
      updatedAt: p.updatedAt,
      getChain: () => waitingList[i].relayChain,
      setChain: (next) => {
        waitingList[i] = { ...waitingList[i], relayChain: next }
      },
      getLinks: () => waitingList[i].externalLinks,
      setLinks: (next) => {
        waitingList[i] = { ...waitingList[i], externalLinks: next }
      }
    })
  }
  for (let i = 0; i < params.completedPipelines.length; i++) {
    const p = params.completedPipelines[i]
    if (!p.relayChain || p.relayChain.length === 0) {
      continue
    }
    cards.push({
      cardKey: `completed:${p.pipelineKey}`,
      zone: 'completed',
      idx: i,
      pipelineKey: p.pipelineKey,
      taskKey: p.taskKey,
      ownItemTitleTaskKey: extractItemOwnTaskKey(p.title),
      cardItemNumber:
        typeof p.itemNumber === 'number' && Number.isFinite(p.itemNumber) ? p.itemNumber : null,
      updatedAt: p.updatedAt,
      getChain: () => params.completedPipelines[i].relayChain,
      setChain: (next) => {
        params.completedPipelines[i] = { ...params.completedPipelines[i], relayChain: next }
      },
      getLinks: () => params.completedPipelines[i].externalLinks,
      setLinks: (next) => {
        params.completedPipelines[i] = { ...params.completedPipelines[i], externalLinks: next }
      }
    })
  }

  type SessionCardOccurrence = {
    cardIdx: number
    nodeIndices: number[]
    anyHomeNode: boolean
    nodeItemNumbers: number[]
    hasOpenBoundItem: boolean
    minNodeItemNumber: number
    minTimestamp: number
  }
  // Keyed strictly by unique `cardIdx` (NOT `pipelineKey`) so multi-card Needs You clusters never collide.
  const occurrencesBySession = new Map<string, Map<number, SessionCardOccurrence>>()

  for (let cIdx = 0; cIdx < cards.length; cIdx++) {
    const card = cards[cIdx]
    const chain = card.getChain()
    for (let nIdx = 0; nIdx < chain.length; nIdx++) {
      const node = chain[nIdx]
      if (node.roleKind !== 'bot' || typeof node.chatId !== 'string' || !node.chatId.trim()) {
        continue
      }
      const sessionKey = normalizeChatId(node.chatId.replace(/^(?:chat:|orca_session_id:)/i, ''))
      if (!sessionKey) {
        continue
      }
      let byCard = occurrencesBySession.get(sessionKey)
      if (!byCard) {
        byCard = new Map<number, SessionCardOccurrence>()
        occurrencesBySession.set(sessionKey, byCard)
      }
      const nodeNum =
        typeof node.itemNumber === 'number' && Number.isFinite(node.itemNumber)
          ? node.itemNumber
          : null
      const isNodeOpenBound =
        nodeNum !== null &&
        card.zone !== 'completed' &&
        node.itemStatus !== 'done' &&
        node.itemStatus !== 'canceled'
      const nodeTs =
        typeof node.handedOffAt === 'number' && Number.isFinite(node.handedOffAt) && node.handedOffAt > 0
          ? node.handedOffAt
          : card.updatedAt > 0
            ? card.updatedAt
            : Number.MAX_SAFE_INTEGER

      const existing = byCard.get(cIdx)
      if (!existing) {
        byCard.set(cIdx, {
          cardIdx: cIdx,
          nodeIndices: [nIdx],
          anyHomeNode: Boolean(node.isHomeChat),
          nodeItemNumbers: nodeNum !== null ? [nodeNum] : [],
          hasOpenBoundItem: isNodeOpenBound,
          minNodeItemNumber: nodeNum !== null ? nodeNum : Number.POSITIVE_INFINITY,
          minTimestamp: nodeTs
        })
      } else {
        existing.nodeIndices.push(nIdx)
        if (node.isHomeChat) {
          existing.anyHomeNode = true
        }
        if (isNodeOpenBound) {
          existing.hasOpenBoundItem = true
        }
        if (nodeNum !== null) {
          if (!existing.nodeItemNumbers.includes(nodeNum)) {
            existing.nodeItemNumbers.push(nodeNum)
          }
          if (nodeNum < existing.minNodeItemNumber) {
            existing.minNodeItemNumber = nodeNum
          }
        }
        if (nodeTs < existing.minTimestamp) {
          existing.minTimestamp = nodeTs
        }
      }
    }
  }

  type NodeSharedPatch = {
    sharedSession: true
    reusedSession?: true
    reusedItemLinksClaimed?: true
    postCloseOpenWindowCandidate?: true
    primaryPipelineKey?: string
    primaryTaskKey?: string | null
    foreignUrlsToScrub?: ReadonlySet<string>
  }
  const patchesByCardAndNode = new Map<number, Map<number, NodeSharedPatch>>()
  const setNodePatch = (cIdx: number, nIdx: number, patch: NodeSharedPatch): void => {
    let nodeMap = patchesByCardAndNode.get(cIdx)
    if (!nodeMap) {
      nodeMap = new Map<number, NodeSharedPatch>()
      patchesByCardAndNode.set(cIdx, nodeMap)
    }
    nodeMap.set(nIdx, patch)
  }

  const knownNumsBySession = new Map<string, Set<number>>()
  const knownRawItemsBySession = new Map<
    string,
    Array<{ num: number | null; uid: string | null | undefined; ownTk: string | null }>
  >()
  const knownItemTaskKeyBySessionAndNum = new Map<string, Map<number, string | null>>()
  for (const ki of params.knownChatItems ?? []) {
    if (typeof ki.chatId !== 'string' || !ki.chatId.trim()) {
      continue
    }
    const sk = normalizeChatId(ki.chatId.replace(/^(?:chat:|orca_session_id:)/i, ''))
    if (!sk) {
      continue
    }
    const num =
      typeof ki.itemNumber === 'number' && Number.isFinite(ki.itemNumber) ? ki.itemNumber : null
    const ownTk = typeof ki.taskKey === 'string' && ki.taskKey.trim() ? ki.taskKey.trim() : null
    if (num !== null) {
      let numSet = knownNumsBySession.get(sk)
      if (!numSet) {
        numSet = new Set<number>()
        knownNumsBySession.set(sk, numSet)
      }
      numSet.add(num)
      let numTaskMap = knownItemTaskKeyBySessionAndNum.get(sk)
      if (!numTaskMap) {
        numTaskMap = new Map<number, string | null>()
        knownItemTaskKeyBySessionAndNum.set(sk, numTaskMap)
      }
      if (!numTaskMap.has(num) || ownTk !== null) {
        numTaskMap.set(num, ownTk)
      }
    }
    const list = knownRawItemsBySession.get(sk) ?? []
    list.push({ num, uid: ki.uid, ownTk })
    knownRawItemsBySession.set(sk, list)
  }

  for (const [sessionKey, byCard] of occurrencesBySession.entries()) {
    if (byCard.size < 2) {
      continue
    }
    const entries = Array.from(byCard.values())
    const isHomeSession = entries.some((e) => e.anyHomeNode)
    const chatTitle = params.chatTitleByChatId?.get(sessionKey) ?? ''
    const chatTitleTaskKey = extractTaskKey(chatTitle)
    const sessionItemTaskMap = knownItemTaskKeyBySessionAndNum.get(sessionKey)
    const sessionObservedTaskKeys: string[] = []
    if (!isHomeSession) {
      for (const ki of knownRawItemsBySession.get(sessionKey) ?? []) {
        if (ki.ownTk) sessionObservedTaskKeys.push(ki.ownTk)
      }
      for (const e of entries) {
        const cTk = cards[e.cardIdx].taskKey
        if (cTk) sessionObservedTaskKeys.push(cTk)
      }
    }
    const canonicalizeSessionSliceTaskKey = (rawTk: string | null): string | null => {
      if (!rawTk || isHomeSession) return rawTk
      return pickUniqueLongestCompatibleTaskKey(rawTk, sessionObservedTaskKeys) ?? rawTk
    }
    const resolveBoundItemSliceTaskKey = (card: CardEntry, num: number): string | null => {
      if (sessionItemTaskMap && sessionItemTaskMap.has(num)) {
        return canonicalizeSessionSliceTaskKey(sessionItemTaskMap.get(num) ?? null)
      }
      if (card.zone === 'needs') {
        return canonicalizeSessionSliceTaskKey(card.ownItemTitleTaskKey)
      }
      const rawResolved =
        card.ownItemTitleTaskKey ??
        (chatTitleTaskKey && areTaskKeysSuffixCompatible(card.taskKey, chatTitleTaskKey)
          ? null
          : card.taskKey)
      return canonicalizeSessionSliceTaskKey(rawResolved)
    }

    const distinctBoundItemNums = new Set<number>(knownNumsBySession.get(sessionKey) ?? [])
    const distinctSliceKeys = new Set<string>()
    for (const ki of knownRawItemsBySession.get(sessionKey) ?? []) {
      const sk = buildItemSliceKey({
        itemOwnTaskKey: canonicalizeSessionSliceTaskKey(ki.ownTk),
        itemNumber: ki.num,
        uid: ki.uid
      })
      if (sk) distinctSliceKeys.add(sk)
    }
    for (const e of entries) {
      const card = cards[e.cardIdx]
      for (const num of e.nodeItemNumbers) {
        distinctBoundItemNums.add(num)
        const sk = buildItemSliceKey({
          itemOwnTaskKey: resolveBoundItemSliceTaskKey(card, num),
          itemNumber: num
        })
        if (sk) {
          distinctSliceKeys.add(sk)
        }
      }
    }

    // If every card is a Home Chat card with its own distinct Bot Item number, `token-diagnostics`
    // already slices non-overlapping item windows without any reuse overlap.
    const visibleBoundNums = new Set<number>()
    for (const e of entries) {
      for (const num of e.nodeItemNumbers) {
        visibleBoundNums.add(num)
      }
    }
    if (
      isHomeSession &&
      entries.every((e) => e.anyHomeNode && e.nodeItemNumbers.length > 0) &&
      visibleBoundNums.size === entries.reduce((acc, e) => acc + e.nodeItemNumbers.length, 0)
    ) {
      continue
    }

    entries.sort((a, b) => {
      const cardA = cards[a.cardIdx]
      const cardB = cards[b.cardIdx]
      const hasBoundNodeItemA = Number.isFinite(a.minNodeItemNumber) ? 1 : 0
      const hasBoundNodeItemB = Number.isFinite(b.minNodeItemNumber) ? 1 : 0
      if (hasBoundNodeItemB !== hasBoundNodeItemA) {
        return hasBoundNodeItemB - hasBoundNodeItemA
      }
      const matchChatTitleA = Boolean(chatTitleTaskKey && cardA.taskKey === chatTitleTaskKey) ? 1 : 0
      const matchChatTitleB = Boolean(chatTitleTaskKey && cardB.taskKey === chatTitleTaskKey) ? 1 : 0
      if (matchChatTitleB !== matchChatTitleA) {
        return matchChatTitleB - matchChatTitleA
      }
      const hasCardItemA = cardA.cardItemNumber !== null ? 1 : 0
      const hasCardItemB = cardB.cardItemNumber !== null ? 1 : 0
      if (hasCardItemB !== hasCardItemA) {
        return hasCardItemB - hasCardItemA
      }
      if (a.minNodeItemNumber !== b.minNodeItemNumber) {
        return a.minNodeItemNumber - b.minNodeItemNumber
      }
      if (a.minTimestamp !== b.minTimestamp) {
        return a.minTimestamp - b.minTimestamp
      }
      return cardA.cardKey.localeCompare(cardB.cardKey)
    })

    // Non-Home sessions that host >=2 distinct Bot Item numbers across >=2 distinct slice keys
    // (distinct TaskIDs or distinct untagged items, mirroring `token-diagnostics` `rowTaskKey ?? uid`)
    // trigger `isSharedHomeByDb = true` time-window slicing in `token-diagnostics`, so each distinct
    // bound item slice owns its own time window and `item_links` dispatches without evaporating to 0.
    const canSliceDistinctBoundItems =
      isHomeSession || (distinctBoundItemNums.size >= 2 && distinctSliceKeys.size >= 2)

    const primaryOcc = entries[0]
    const claimedItemNums = new Set<number>()
    let hasPrimaryCounted = false
    let hasActiveOpenWindowOwner = false
    let hasPostCloseFallbackCandidate = false
    let activeOpenWindowOwnerOcc: SessionCardOccurrence | null = null

    for (const occ of entries) {
      const card = cards[occ.cardIdx]
      let shouldCountOwnWindow = false

      if (occ.nodeItemNumbers.length > 0) {
        const allUnclaimed = occ.nodeItemNumbers.every((n) => !claimedItemNums.has(n))
        if (!hasPrimaryCounted || (canSliceDistinctBoundItems && allUnclaimed)) {
          shouldCountOwnWindow = true
          hasPrimaryCounted = true
          for (const n of occ.nodeItemNumbers) {
            claimedItemNums.add(n)
          }
          if (occ.hasOpenBoundItem) {
            hasActiveOpenWindowOwner = true
            activeOpenWindowOwnerOcc = activeOpenWindowOwnerOcc ?? occ
          }
        }
      } else if (!hasPrimaryCounted) {
        shouldCountOwnWindow = true
        hasPrimaryCounted = true
        if (card.zone !== 'completed') {
          hasActiveOpenWindowOwner = true
          activeOpenWindowOwnerOcc = occ
        }
      } else if (
        (isHomeSession || canSliceDistinctBoundItems) &&
        !hasActiveOpenWindowOwner &&
        card.zone !== 'completed'
      ) {
        // Reused Home / multi-item sliced session after all prior bound items closed: allow the first
        // active item-less card to own the post-close open time window (`leftFenceMs` in token-diagnostics).
        shouldCountOwnWindow = true
        hasActiveOpenWindowOwner = true
        activeOpenWindowOwnerOcc = occ
      }

      if (shouldCountOwnWindow) {
        for (const nIdx of occ.nodeIndices) {
          setNodePatch(occ.cardIdx, nIdx, {
            sharedSession: true
          })
        }
        continue
      }

      let isPostCloseCandidate = false
      if (
        occ.nodeItemNumbers.length === 0 &&
        !hasActiveOpenWindowOwner &&
        !hasPostCloseFallbackCandidate &&
        card.zone !== 'completed'
      ) {
        isPostCloseCandidate = true
        hasPostCloseFallbackCandidate = true
      }

      const ownerOcc = activeOpenWindowOwnerOcc ?? primaryOcc
      const ownerCard = cards[ownerOcc.cardIdx]
      const ownerDisplayTaskKey =
        ownerCard.taskKey ??
        (ownerCard.cardItemNumber !== null ? `#${ownerCard.cardItemNumber}` : null)

      const foreignUrls = new Set<string>()
      for (const otherOcc of entries) {
        if (otherOcc.cardIdx === occ.cardIdx) {
          continue
        }
        const otherCard = cards[otherOcc.cardIdx]
        if (card.taskKey && otherCard.taskKey && card.taskKey === otherCard.taskKey) {
          continue
        }
        for (const l of otherCard.getLinks()) {
          foreignUrls.add(l.url)
        }
        const otherChain = otherCard.getChain()
        for (const oIdx of otherOcc.nodeIndices) {
          for (const l of otherChain[oIdx]?.links ?? []) {
            foreignUrls.add(l.url)
          }
        }
      }

      const occChain = card.getChain()
      for (const nIdx of occ.nodeIndices) {
        const rawNodeNum = occChain[nIdx]?.itemNumber
        const nodeNum =
          typeof rawNodeNum === 'number' && Number.isFinite(rawNodeNum) ? rawNodeNum : null
        let alreadyClaimedItem = false
        if (nodeNum !== null) {
          if (claimedItemNums.has(nodeNum)) {
            alreadyClaimedItem = true
          } else {
            claimedItemNums.add(nodeNum)
          }
        }
        setNodePatch(occ.cardIdx, nIdx, {
          sharedSession: true,
          reusedSession: true,
          ...(alreadyClaimedItem ? { reusedItemLinksClaimed: true } : {}),
          ...(isPostCloseCandidate ? { postCloseOpenWindowCandidate: true } : {}),
          primaryPipelineKey: ownerCard.pipelineKey,
          primaryTaskKey: ownerDisplayTaskKey,
          foreignUrlsToScrub: foreignUrls
        })
      }
    }
  }

  for (const [cIdx, nodeMap] of patchesByCardAndNode.entries()) {
    const card = cards[cIdx]
    const chain = card.getChain()
    const ownNonReusedUrls = new Set<string>()
    for (let i = 0; i < chain.length; i++) {
      const patch = nodeMap.get(i)
      if (!patch?.reusedSession) {
        for (const l of chain[i].links ?? []) {
          ownNonReusedUrls.add(l.url)
        }
      }
    }

    const scrubbedUrls = new Set<string>()
    const nextChain = chain.map((node, i) => {
      const patch = nodeMap.get(i)
      if (!patch) {
        return node
      }
      if (!patch.reusedSession) {
        return {
          ...node,
          sharedSession: true
        }
      }
      let nextNodeLinks = node.links
      if (patch.foreignUrlsToScrub && patch.foreignUrlsToScrub.size > 0 && nextNodeLinks.length > 0) {
        nextNodeLinks = nextNodeLinks.filter((l) => {
          if (patch.foreignUrlsToScrub!.has(l.url) && !ownNonReusedUrls.has(l.url)) {
            scrubbedUrls.add(l.url)
            return false
          }
          return true
        })
      }
      return {
        ...node,
        links: nextNodeLinks,
        sharedSession: true,
        reusedSession: true,
        ...(patch.reusedItemLinksClaimed ? { reusedItemLinksClaimed: true } : {}),
        ...(patch.postCloseOpenWindowCandidate ? { postCloseOpenWindowCandidate: true } : {}),
        primaryPipelineKey: patch.primaryPipelineKey ?? null,
        primaryTaskKey: patch.primaryTaskKey ?? null
      }
    })
    card.setChain(nextChain)

    if (scrubbedUrls.size > 0) {
      const remainingNodeUrls = new Set<string>()
      for (const n of nextChain) {
        for (const l of n.links ?? []) {
          remainingNodeUrls.add(l.url)
        }
      }
      const filteredCardLinks = card
        .getLinks()
        .filter((l) => !scrubbedUrls.has(l.url) || remainingNodeUrls.has(l.url))
      card.setLinks(filteredCardLinks)
    }
  }
}

export const aggregateThreeZoneState = aggregateDualZoneState
