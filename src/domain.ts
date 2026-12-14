import {
  DEFAULT_NOTIFICATIONS_ENABLED,
  DEFAULT_POLL_INTERVAL_SECONDS,
  InboxRpcError,
  MAX_BRANCH_CHARS,
  MAX_CACHED_CONTEXT_CHARS,
  MAX_CACHED_PIPELINES,
  MAX_DISPLAY_NAME_CHARS,
  MAX_HANDOFF_SUMMARY_CHARS,
  MAX_NOTIFIED_KEYS,
  MAX_REPLIED_SNAPSHOTS,
  MAX_WORKER_TASK_SUMMARY_CHARS,
  PENDING_ACK_TTL_MS,
  STATUS_BAR_ITEM_ID,
  VALID_POLL_INTERVALS,
  type ActivePipelineItem,
  type ActivePipelineStatus,
  type InboxExternalLink,
  type InboxExternalLinkKind,
  type InboxItem,
  type InboxOption,
  type InboxQuestion,
  type InboxSnapshot,
  type NotifiedKeysMap,
  type RelayNode,
  type RepliedSnapshotsMap,
  type StatusBarState,
  type SubmitReplyInput,
  type WorkerPod,
  type WorkerPodStatus,
  type WorkerWorkspaceKind
} from './protocol.ts'

export type RawBotSummary = {
  id: string
  name: string
  paused?: boolean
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
  chat?: {
    id?: unknown
    kind?: unknown
    title?: unknown
  } | null
  question?: {
    eventId?: unknown
    gist?: unknown
    text?: unknown
    decisions?: RawDecision[]
  } | null
  links?: RawItemLink[]
  version?: unknown
  lastEventId?: unknown
  lastActivityAt?: unknown
  createdAt?: unknown
  updatedAt?: unknown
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
  title?: unknown
  lastActivityAt?: unknown
  lastAsked?: unknown
  lastSaid?: unknown
  home?: unknown
  self?: unknown
  closed?: unknown
  threadId?: unknown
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
  state?: unknown
  agentType?: unknown
  prompt?: unknown
  taskTitle?: unknown
  conversationName?: unknown
  lastAsked?: unknown
  displayName?: unknown
  preview?: unknown
  stateStartedAt?: unknown
}

export type RawWorktreeEntry = {
  workspaceKind?: unknown
  worktreeId?: unknown
  hostId?: unknown
  bot?: unknown
  botHome?: unknown
  branch?: unknown
  displayName?: unknown
  isArchived?: unknown
  status?: unknown
  preview?: unknown
  lastActivityAt?: unknown
  createdAt?: unknown
  linkedItems?: unknown
  linkedIssue?: unknown
  linkedPR?: unknown
  agents?: RawWorktreeAgent[]
}

export type RawTerminalEntry = {
  handle?: unknown
  ptyId?: unknown
  orphaned?: unknown
  recordedPaneKey?: unknown
  worktreeId?: unknown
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

export function parseSettings(raw: Record<string, unknown> | null | undefined): PluginSettingsValues {
  const rawInterval = raw?.pollIntervalSeconds
  const pollIntervalSeconds =
    typeof rawInterval === 'number' &&
    (VALID_POLL_INTERVALS as readonly number[]).includes(rawInterval)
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
    if (host === 'notion.so' || host.endsWith('.notion.so') || host.endsWith('.notion.site')) {
      return 'notion'
    }
    if (/\/pull\/\d+/.test(path) || /\/merge_requests\/\d+/.test(path)) {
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
      return showOpt?.detail && showOpt.label === opt.label ? { ...opt, detail: showOpt.detail } : opt
    })
    return {
      ...q,
      options: mergedOptions,
      recommended: q.recommended ?? showQ.recommended,
      multi: Boolean(q.multi || showQ.multi)
    }
  })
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
    const text = raw?.trim()
    if (!text || seen.has(text)) {
      return
    }
    seen.add(text)
    chunks.push(text)
  }

  pushUnique(parts.askContext)
  if (parts.questionText && parts.questionText.trim() !== parts.firstPrompt?.trim()) {
    pushUnique(parts.questionText)
  }
  if (chunks.length === 0) {
    pushUnique(parts.description)
  }
  return chunks.join('\n\n')
}

export function mapRawItemToInboxItem(
  rawItem: RawBotItem,
  bot: { id: string; name: string },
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

  return {
    uid,
    number,
    botId: bot.id,
    botName: bot.name,
    chatId,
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

export function computeStatusBarState(snapshot: InboxSnapshot): StatusBarState {
  const count = snapshot.items.length
  const activeCount = snapshot.activePipelines?.length ?? 0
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
    if (activeCount > 0) {
      return {
        id: STATUS_BAR_ITEM_ID,
        text: `Needs You: 0 · ${activeCount} 运行中`,
        icon: 'bell',
        tone: 'neutral',
        tooltip: `Needs You: 0 · 正在执行 ${activeCount} 条跨 Bot 链路`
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
  const botNames = Array.from(new Set(snapshot.items.map((item) => item.botName)))
  const activeSuffix = activeCount > 0 ? ` · Active Pipelines: ${activeCount}` : ''
  return {
    id: STATUS_BAR_ITEM_ID,
    text: `Needs You: ${count}`,
    icon: 'bell',
    tone: count >= 5 ? 'danger' : 'warning',
    tooltip: `Pending (${count}): ${botNames.join(', ')}${activeSuffix}`
  }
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
        : node.handoffSummary ?? null
  }))
}

export function truncateSnapshotForCache(snapshot: InboxSnapshot): InboxSnapshot {
  const pipelines = (snapshot.activePipelines ?? []).slice(0, MAX_CACHED_PIPELINES).map((pipe) => ({
    ...pipe,
    relayChain: truncateRelayChainForCache(pipe.relayChain) ?? []
  }))
  return {
    ...snapshot,
    items: snapshot.items.map((item) => ({
      ...item,
      context:
        item.context.length > MAX_CACHED_CONTEXT_CHARS
          ? `${item.context.slice(0, MAX_CACHED_CONTEXT_CHARS - 3)}...`
          : item.context,
      ...(item.relayChain ? { relayChain: truncateRelayChainForCache(item.relayChain) } : {})
    })),
    activePipelines: pipelines,
    partialWarnings: [...(snapshot.partialWarnings ?? [])]
  }
}

const TASK_KEY_RE = /\[([A-Z][A-Z0-9_-]{1,39}-\d+)\]/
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

export function extractTaskKey(...texts: ReadonlyArray<string | null | undefined>): string | null {
  for (const text of texts) {
    if (typeof text !== 'string' || !text) {
      continue
    }
    const match = TASK_KEY_RE.exec(text)
    if (match?.[1]) {
      return match[1]
    }
  }
  return null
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
  roleKind: 'owner' | 'bot'
  botId: string | null
  displayName: string
  chatId: string | null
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
  summary: string | null
  links: InboxExternalLink[]
}

export type ChatLookupEntry = {
  botId: string
  botName: string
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
      return {
        roleKind: 'bot',
        botId: chatHit.botId,
        displayName: truncateSingleLine(chatHit.botName, MAX_DISPLAY_NAME_CHARS),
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
      return {
        roleKind: 'bot',
        botId: matched.id,
        displayName: truncateSingleLine(matched.name, MAX_DISPLAY_NAME_CHARS),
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
    return {
      roleKind: 'bot',
      botId: directBot.id,
      displayName: truncateSingleLine(directBot.name, MAX_DISPLAY_NAME_CHARS),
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
      return {
        roleKind: 'bot',
        botId: hintedBot.id,
        displayName: truncateSingleLine(hintedBot.name, MAX_DISPLAY_NAME_CHARS),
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
  const botsById = new Map(bots.map((b) => [b.id, b]))
  const botsByNameLower = new Map(bots.map((b) => [b.name.trim().toLowerCase(), b]))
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

    const taskKey = extractTaskKey(subject, body)
    const cleanSubject = subject
      .replace(/^\[[A-Z][A-Z0-9_-]{1,39}-\d+\]\s*/, '')
      .trim()
    const summaryText = truncateSingleLine(body || cleanSubject || subject, MAX_HANDOFF_SUMMARY_CHARS)
    const links = extractExternalLinks(undefined, [subject, body])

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

function extractLinkedItems(rawEntry: RawWorktreeEntry): { numbers: number[]; uids: string[] } {
  const numbers: number[] = []
  const uids: string[] = []
  const addFromObj = (val: unknown): void => {
    if (typeof val === 'number' && Number.isFinite(val)) {
      numbers.push(val)
      return
    }
    if (typeof val === 'string' && val.trim()) {
      const n = Number(val.trim())
      if (Number.isFinite(n)) {
        numbers.push(n)
      } else {
        uids.push(val.trim())
      }
      return
    }
    if (val && typeof val === 'object') {
      const obj = val as Record<string, unknown>
      if (typeof obj.number === 'number' && Number.isFinite(obj.number)) {
        numbers.push(obj.number)
      }
      if (typeof obj.uid === 'string' && obj.uid.trim()) {
        uids.push(obj.uid.trim())
      }
    }
  }

  if (Array.isArray(rawEntry.linkedItems)) {
    for (const item of rawEntry.linkedItems) {
      addFromObj(item)
    }
  }
  addFromObj(rawEntry.linkedIssue)
  return { numbers, uids }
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
    const isOrphaned = raw.orphaned === true
    const entry: NormalizedTerminalEntry = {
      handle,
      recordedPaneKey,
      worktreeId,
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
  const botsById = new Map(bots.map((b) => [b.id, b]))
  const botsByNameLower = new Map(bots.map((b) => [b.name.trim().toLowerCase(), b]))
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
    workspaceKind: WorkerWorkspaceKind
    hostId: string
    botId: string | null
    botName: string | null
    taskKey: string | null
    parentChatId: string | null
    agentChatId: string | null
    linkedItemNumbers: number[]
    linkedItemUids: string[]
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
    const linked = extractLinkedItems(entry)
    const entryDisplayName =
      typeof entry.displayName === 'string' ? entry.displayName.trim() : ''
    const entryPreview = typeof entry.preview === 'string' ? entry.preview.trim() : ''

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

      const taskKey = extractTaskKey(
        typeof agent.taskTitle === 'string' ? agent.taskTitle : '',
        conversationName,
        typeof agent.prompt === 'string' ? agent.prompt : '',
        entryDisplayName,
        rawBranch
      )
      const parentChatId = extractChatIdFromPaneKey(agent.parentPaneKey)
      const agentChatId =
        typeof agent.orcaSessionId === 'string' && agent.orcaSessionId.trim()
          ? normalizeChatId(agent.orcaSessionId)
          : extractChatIdFromPaneKey(agent.paneKey)

      drafts.push({
        wIdx,
        aIdx,
        paneKey,
        terminalHandle: null,
        status: podStatus,
        agentName,
        branch,
        taskSummary,
        startedAt,
        worktreeId,
        workspaceKind,
        hostId,
        botId,
        botName,
        taskKey,
        parentChatId,
        agentChatId,
        linkedItemNumbers: linked.numbers,
        linkedItemUids: linked.uids
      })
    }
  }

  // Pass 1: Bind terminal handles by exact recordedPaneKey === agent.paneKey
  for (const draft of drafts) {
    if (!draft.paneKey) {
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
        terminalHandle: draft.terminalHandle,
        worktreeId: draft.worktreeId,
        workspaceKind: draft.workspaceKind,
        hostId: draft.hostId
      },
      botId: draft.botId,
      botName: draft.botName,
      taskKey: draft.taskKey,
      parentChatId: draft.parentChatId,
      agentChatId: draft.agentChatId,
      linkedItemNumbers: draft.linkedItemNumbers,
      linkedItemUids: draft.linkedItemUids
    }
  })
}

type HopDraft = {
  roleKind: 'owner' | 'bot'
  botId: string | null
  displayName: string
  round: number
  chatId: string | null
  handedOffAt: number | null
  handoffSummary: string | null
  links: InboxExternalLink[]
}

function sameActor(a: HopDraft | ActorRef, b: ActorRef): boolean {
  if (a.roleKind !== b.roleKind) {
    return false
  }
  if (a.roleKind === 'owner') {
    return true
  }
  return (a.botId ?? a.displayName) === (b.botId ?? b.displayName)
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

export function buildRelayChain(params: {
  currentBot: { id: string; name: string }
  currentChatId: string | null
  isWaitingOwner: boolean
  askedAt?: number | null
  updatedAt: number
  events: readonly NormalizedDispatchEvent[]
  titleCandidates: readonly string[]
  botsByNameLower: ReadonlyMap<string, RawBotSummary>
  openChatIdsByBotId: ReadonlyMap<string, ReadonlySet<string>>
  fetchedChatsBotIds: ReadonlySet<string>
  currentSummary?: string | null
}): RelayNode[] {
  const hops: HopDraft[] = []
  const roundsByActor = new Map<string, number>()

  const pushOrRefreshHop = (
    actor: ActorRef,
    meta: {
      handedOffAt?: number | null
      handoffSummary?: string | null
      links?: readonly InboxExternalLink[]
    } = {}
  ): HopDraft => {
    const tail = hops[hops.length - 1]
    if (tail && sameActor(tail, actor)) {
      if (!tail.chatId && actor.chatId) {
        tail.chatId = actor.chatId
      }
      if (meta.handedOffAt !== undefined && meta.handedOffAt !== null) {
        tail.handedOffAt = meta.handedOffAt
      }
      if (meta.handoffSummary) {
        tail.handoffSummary = meta.handoffSummary
      }
      if (meta.links && meta.links.length > 0) {
        tail.links = mergeLinks(tail.links, meta.links)
      }
      return tail
    }
    const actorKey =
      actor.roleKind === 'owner' ? 'owner' : `bot:${actor.botId ?? actor.displayName}`
    const round = (roundsByActor.get(actorKey) ?? 0) + 1
    roundsByActor.set(actorKey, round)
    const next: HopDraft = {
      roleKind: actor.roleKind,
      botId: actor.botId,
      displayName: truncateSingleLine(actor.displayName, MAX_DISPLAY_NAME_CHARS) || 'Bot',
      round,
      chatId: actor.chatId,
      handedOffAt: meta.handedOffAt ?? null,
      handoffSummary: meta.handoffSummary ?? null,
      links: meta.links ? [...meta.links] : []
    }
    hops.push(next)
    return next
  }

  const currentActor: ActorRef = {
    roleKind: 'bot',
    botId: params.currentBot.id,
    displayName: params.currentBot.name,
    chatId: params.currentChatId
  }

  for (const ev of params.events) {
    const isExplicitDispatch = ev.type === 'handoff' || ev.type === 'question'
    const isCrossActorDispatch =
      ev.fromActor !== null && ev.toActor !== null && !sameActor(ev.fromActor, ev.toActor)

    if ((isExplicitDispatch || isCrossActorDispatch) && ev.fromActor && ev.toActor) {
      pushOrRefreshHop(ev.fromActor, {
        handedOffAt: ev.timestamp,
        handoffSummary: ev.summary,
        links: ev.links
      })
      pushOrRefreshHop(ev.toActor, {
        handedOffAt: ev.timestamp
      })
      continue
    }

    if (isExplicitDispatch && ev.fromActor && !ev.toActor) {
      if (hops.length > 0 || !sameActor(ev.fromActor, currentActor)) {
        pushOrRefreshHop(ev.fromActor, {
          handedOffAt: ev.timestamp,
          handoffSummary: ev.summary,
          links: ev.links
        })
      }
      continue
    }

    if (ev.fromActor) {
      const tail = hops[hops.length - 1]
      if (tail && sameActor(tail, ev.fromActor)) {
        pushOrRefreshHop(ev.fromActor, {
          handedOffAt: ev.timestamp,
          handoffSummary: ev.summary,
          links: ev.links
        })
      }
    }
  }

  if (hops.length === 0) {
    let originBot: RawBotSummary | null = null
    for (const candidate of params.titleCandidates) {
      if (!candidate) {
        continue
      }
      const parsed = parseTitleBotPrefix(candidate, params.botsByNameLower)
      if (parsed.bot && parsed.bot.id !== params.currentBot.id) {
        originBot = parsed.bot
        break
      }
    }
    if (originBot) {
      pushOrRefreshHop({
        roleKind: 'bot',
        botId: originBot.id,
        displayName: originBot.name,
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
  }

  pushOrRefreshHop(currentActor, {
    handedOffAt: params.updatedAt,
    handoffSummary: params.currentSummary ?? null
  })

  const nodes: RelayNode[] = hops.map((hop, idx) => {
    const isLastBot = idx === hops.length - 1
    let chatAvailable = false
    if (hop.roleKind === 'bot' && hop.chatId) {
      if (hop.botId && params.fetchedChatsBotIds.has(hop.botId)) {
        chatAvailable = params.openChatIdsByBotId.get(hop.botId)?.has(hop.chatId) ?? false
      } else {
        chatAvailable = Boolean(params.currentChatId && hop.chatId === params.currentChatId)
      }
    }
    return {
      nodeId: `${hop.botId ?? 'origin'}:${idx}`,
      roleKind: hop.roleKind,
      botId: hop.botId,
      displayName: hop.displayName,
      visualState: isLastBot ? 'active' : 'completed',
      round: hop.round,
      chatId: hop.chatId,
      chatAvailable,
      handedOffAt: hop.handedOffAt,
      handoffSummary: hop.handoffSummary,
      links: hop.links
    }
  })

  if (params.isWaitingOwner) {
    nodes.push({
      nodeId: `wait:${nodes.length}`,
      roleKind: 'owner',
      botId: null,
      displayName: '等你拍板',
      visualState: 'waiting_owner',
      round: 1,
      chatId: null,
      chatAvailable: false,
      handedOffAt: params.askedAt ?? params.updatedAt,
      handoffSummary: null,
      links: []
    })
  }

  return nodes
}

function collectChainEvents(params: {
  taskKey: string | null
  chatId: string | null
  allEvents: readonly NormalizedDispatchEvent[]
  chatLookup: ReadonlyMap<string, ChatLookupEntry>
}): { events: NormalizedDispatchEvent[]; discoveredTaskKey: string | null } {
  let resolvedTaskKey = params.taskKey
  let resolvedThreadId: string | null = null
  const ancestorChatIds = new Set<string>()
  if (params.chatId) {
    ancestorChatIds.add(params.chatId)
  }

  // Walk strictly backward from target chatId across non-home chats to discover
  // taskKey/threadId without cross-contaminating sibling tasks dispatched from a shared home chat.
  for (let pass = 0; pass < 4; pass++) {
    let grew = false
    for (const ev of params.allEvents) {
      if (resolvedTaskKey && ev.taskKey && ev.taskKey !== resolvedTaskKey) {
        continue
      }
      const evToChatId = ev.toChatId ?? ev.toActor?.chatId ?? null
      const evFromChatId = ev.fromChatId ?? ev.fromActor?.chatId ?? null
      const matchesTask = Boolean(resolvedTaskKey && ev.taskKey === resolvedTaskKey)
      const matchesThread = Boolean(resolvedThreadId && ev.threadId === resolvedThreadId)
      const matchesTargetChat = Boolean(evToChatId && ancestorChatIds.has(evToChatId))
      if (!matchesTask && !matchesThread && !matchesTargetChat) {
        continue
      }
      if (!resolvedTaskKey && ev.taskKey) {
        resolvedTaskKey = ev.taskKey
        grew = true
      }
      if (!resolvedThreadId && ev.threadId) {
        resolvedThreadId = ev.threadId
        grew = true
      }
      if (evFromChatId && !ancestorChatIds.has(evFromChatId)) {
        const isHome = params.chatLookup.get(evFromChatId)?.chat.home === true
        if (!isHome) {
          ancestorChatIds.add(evFromChatId)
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
    if (resolvedTaskKey) {
      if (ev.taskKey) {
        return ev.taskKey === resolvedTaskKey
      }
      if (resolvedThreadId && ev.threadId === resolvedThreadId) {
        return true
      }
      return Boolean(
        (evToChatId && ancestorChatIds.has(evToChatId)) ||
          (params.chatId && evFromChatId === params.chatId)
      )
    }
    if (resolvedThreadId) {
      return !ev.taskKey && ev.threadId === resolvedThreadId
    }
    if (!params.chatId) {
      return false
    }
    if (ev.taskKey) {
      return false
    }
    return Boolean(
      (evToChatId && ancestorChatIds.has(evToChatId)) ||
        evFromChatId === params.chatId
    )
  })

  return { events: matched, discoveredTaskKey: resolvedTaskKey }
}

function matchPodsForTask(params: {
  botId: string
  taskKey: string | null
  chatId: string | null
  itemNumber: number | null
  itemUid: string | null
  botItemCount: number
  podRecords: readonly WorktreePodRecord[]
  claimedPodIds: Set<string>
}): WorkerPod[] {
  const matched: WorkerPod[] = []
  for (const rec of params.podRecords) {
    if (params.claimedPodIds.has(rec.pod.podId)) {
      continue
    }
    const byItemNum = params.itemNumber !== null && rec.linkedItemNumbers.includes(params.itemNumber)
    const byItemUid = params.itemUid !== null && rec.linkedItemUids.includes(params.itemUid)
    const byChat =
      params.chatId !== null &&
      (rec.parentChatId === params.chatId || rec.agentChatId === params.chatId)
    const byTaskKey = params.taskKey !== null && rec.taskKey === params.taskKey
    const bySingleBotTask =
      rec.botId === params.botId && params.botItemCount === 1 && !rec.taskKey

    if (byItemNum || byItemUid || byChat || byTaskKey || bySingleBotTask) {
      params.claimedPodIds.add(rec.pod.podId)
      matched.push(rec.pod)
    }
  }
  return matched
}

export function aggregateDualZoneState(params: {
  bots: readonly RawBotSummary[]
  needsYouItems: readonly InboxItem[]
  activeItems: readonly { bot: RawBotSummary; rawItem: RawBotItem }[]
  messages: readonly RawOrchestrationMessage[]
  worktrees: readonly RawWorktreeEntry[]
  terminals?: readonly RawTerminalEntry[]
  chatsByBotId: ReadonlyMap<string, readonly RawBotChat[]>
  nowMs: number
}): { items: InboxItem[]; activePipelines: ActivePipelineItem[] } {
  const botsById = new Map(params.bots.map((b) => [b.id, b]))
  const botsByNameLower = new Map(params.bots.map((b) => [b.name.trim().toLowerCase(), b]))

  const chatLookup = new Map<string, ChatLookupEntry>()
  const openChatIdsByBotId = new Map<string, Set<string>>()
  const fetchedChatsBotIds = new Set<string>()
  const chatTitleByChatId = new Map<string, string>()

  for (const [botId, chats] of params.chatsByBotId.entries()) {
    fetchedChatsBotIds.add(botId)
    const botName = botsById.get(botId)?.name ?? botId
    const openSet = new Set<string>()
    for (const chat of chats) {
      if (!chat || typeof chat.id !== 'string' || !chat.id.trim()) {
        continue
      }
      const cleanId = normalizeChatId(chat.id)
      chatLookup.set(cleanId, { botId, botName, chat })
      if (typeof chat.title === 'string' && chat.title.trim()) {
        chatTitleByChatId.set(cleanId, chat.title.trim())
      }
      if (chat.closed !== true) {
        openSet.add(cleanId)
      }
    }
    openChatIdsByBotId.set(botId, openSet)
  }

  const allEvents = extractOrchestrationRecords(params.messages, params.bots, chatLookup, params.nowMs)
  const podRecords = normalizeLocalWorktrees(
    params.worktrees,
    params.bots,
    params.nowMs,
    params.terminals ?? []
  )
  const claimedPodIds = new Set<string>()

  const upperItemUids = new Set<string>()
  const upperPipelineKeys = new Set<string>()

  // Count total items per bot so single-task fallback pod binding stays deterministic
  const itemCountByBot = new Map<string, number>()
  for (const item of params.needsYouItems) {
    itemCountByBot.set(item.botId, (itemCountByBot.get(item.botId) ?? 0) + 1)
  }
  const openActiveItems = params.activeItems.filter(
    ({ rawItem }) => rawItem && (rawItem.status === 'in_progress' || rawItem.status === 'waiting')
  )
  for (const { bot } of openActiveItems) {
    itemCountByBot.set(bot.id, (itemCountByBot.get(bot.id) ?? 0) + 1)
  }

  // 1. Enrich Upper Zone (Needs You) items
  const enrichedItems: InboxItem[] = params.needsYouItems.map((item) => {
    upperItemUids.add(item.uid)
    const chatTitle = chatTitleByChatId.get(item.chatId) ?? ''
    const initialTaskKey = item.taskKey ?? extractTaskKey(item.title, chatTitle, item.context)
    const { events, discoveredTaskKey } = collectChainEvents({
      taskKey: initialTaskKey,
      chatId: item.chatId,
      allEvents,
      chatLookup
    })
    const taskKey = discoveredTaskKey ?? initialTaskKey
    const threadId = events.find((e) => e.threadId)?.threadId ?? null
    const pipelineKey = extractPipelineKey({
      taskKey,
      threadId,
      botId: item.botId,
      chatId: item.chatId,
      fallbackId: item.uid
    })
    upperPipelineKeys.add(pipelineKey)

    const workerPods = matchPodsForTask({
      botId: item.botId,
      taskKey,
      chatId: item.chatId,
      itemNumber: item.number,
      itemUid: item.uid,
      botItemCount: itemCountByBot.get(item.botId) ?? 1,
      podRecords,
      claimedPodIds
    })

    const relayChain = buildRelayChain({
      currentBot: { id: item.botId, name: item.botName },
      currentChatId: item.chatId,
      isWaitingOwner: true,
      askedAt: item.askedAt,
      updatedAt: item.updatedAt,
      events,
      titleCandidates: [chatTitle, item.title],
      botsByNameLower,
      openChatIdsByBotId,
      fetchedChatsBotIds,
      currentSummary: truncateSingleLine(item.title, MAX_HANDOFF_SUMMARY_CHARS)
    })

    return {
      ...item,
      taskKey,
      relayChain,
      ...(workerPods.length > 0 ? { workerPods } : {})
    }
  })

  // 2. Build Lower Zone (Active Pipelines) from in_progress / waiting items
  // Sort descending by updatedAt before pipelineKey deduplication so shared multi-bot tasks retain the latest active stage
  const activePipelines: ActivePipelineItem[] = []
  const seenLowerKeys = new Set<string>()
  const getRawActiveSortTimestamp = (rawItem: RawBotItem): number =>
    toEpochMs(
      rawItem.updatedAt,
      toEpochMs(rawItem.lastActivityAt, toEpochMs(rawItem.createdAt, 0))
    )
  const sortedOpenActiveItems = [...openActiveItems].sort((a, b) => {
    const timeDiff = getRawActiveSortTimestamp(b.rawItem) - getRawActiveSortTimestamp(a.rawItem)
    if (timeDiff !== 0) {
      return timeDiff
    }
    const uidA = typeof a.rawItem.uid === 'string' ? a.rawItem.uid : ''
    const uidB = typeof b.rawItem.uid === 'string' ? b.rawItem.uid : ''
    if (uidA !== uidB) {
      return uidA.localeCompare(uidB)
    }
    return a.bot.id.localeCompare(b.bot.id)
  })

  for (const { bot, rawItem } of sortedOpenActiveItems) {
    const uid = typeof rawItem.uid === 'string' ? rawItem.uid.trim() : ''
    if (uid && upperItemUids.has(uid)) {
      continue
    }
    const number = typeof rawItem.number === 'number' && Number.isFinite(rawItem.number) ? rawItem.number : null
    const rawChatId = typeof rawItem.chat?.id === 'string' ? rawItem.chat.id : ''
    const chatId = rawChatId ? normalizeChatId(rawChatId) : null
    const rawChatTitle =
      (typeof rawItem.chat?.title === 'string' ? rawItem.chat.title.trim() : '') ||
      (chatId ? chatTitleByChatId.get(chatId) ?? '' : '')
    const rawTitle =
      typeof rawItem.title === 'string' && rawItem.title.trim()
        ? rawItem.title.trim()
        : number !== null
          ? `Item #${number}`
          : '进行中任务'
    const description = typeof rawItem.description === 'string' ? rawItem.description : ''

    const initialTaskKey = extractTaskKey(rawTitle, rawChatTitle, description)
    const { events, discoveredTaskKey } = collectChainEvents({
      taskKey: initialTaskKey,
      chatId,
      allEvents,
      chatLookup
    })
    const taskKey = discoveredTaskKey ?? initialTaskKey
    const threadId = events.find((e) => e.threadId)?.threadId ?? null
    const pipelineKey = extractPipelineKey({
      taskKey,
      threadId,
      botId: bot.id,
      chatId,
      fallbackId: uid || (number !== null ? String(number) : null)
    })

    if (upperPipelineKeys.has(pipelineKey) || seenLowerKeys.has(pipelineKey)) {
      continue
    }
    seenLowerKeys.add(pipelineKey)

    const updatedAt = toEpochMs(rawItem.updatedAt, toEpochMs(rawItem.lastActivityAt, params.nowMs))
    const workerPods = matchPodsForTask({
      botId: bot.id,
      taskKey,
      chatId,
      itemNumber: number,
      itemUid: uid || null,
      botItemCount: itemCountByBot.get(bot.id) ?? 1,
      podRecords,
      claimedPodIds
    })

    const status: ActivePipelineStatus =
      workerPods.length > 0
        ? 'worker_running'
        : rawItem.status === 'waiting'
          ? 'waiting'
          : 'in_progress'

    const cleanTitle = cleanPipelineTitle(rawTitle, taskKey, botsByNameLower)
    const relayChain = buildRelayChain({
      currentBot: { id: bot.id, name: bot.name },
      currentChatId: chatId,
      isWaitingOwner: false,
      updatedAt,
      events,
      titleCandidates: [rawChatTitle, rawTitle],
      botsByNameLower,
      openChatIdsByBotId,
      fetchedChatsBotIds,
      currentSummary:
        workerPods[0]?.taskSummary || truncateSingleLine(cleanTitle, MAX_HANDOFF_SUMMARY_CHARS)
    })

    const itemLinks = extractExternalLinks(rawItem.links, [description])
    const chainLinks = relayChain.flatMap((n) => n.links)
    const externalLinks = mergeLinks(itemLinks, chainLinks)
    const waitingNote =
      status === 'waiting'
        ? truncateSingleLine(description || '等待外部事件或依赖完成', MAX_HANDOFF_SUMMARY_CHARS)
        : null

    activePipelines.push({
      pipelineKey,
      taskKey,
      title: cleanTitle,
      status,
      currentBotId: bot.id,
      currentBotName: bot.name,
      currentChatId: chatId,
      itemNumber: number,
      relayChain,
      workerPods,
      waitingNote,
      externalLinks,
      updatedAt
    })
  }

  // 3. Build Lower Zone entries for active WorkerPods without a matching Bot Item
  const orphanPodsByGroup = new Map<string, WorktreePodRecord[]>()
  for (const rec of podRecords) {
    if (claimedPodIds.has(rec.pod.podId)) {
      continue
    }
    const botKey = rec.botId ?? rec.botName ?? 'worker'
    const groupKey = `${botKey}::${rec.taskKey ?? rec.parentChatId ?? rec.pod.branch ?? rec.pod.podId}`
    const group = orphanPodsByGroup.get(groupKey) ?? []
    group.push(rec)
    orphanPodsByGroup.set(groupKey, group)
  }

  for (const group of orphanPodsByGroup.values()) {
    const head = group[0]
    const bot = head.botId
      ? botsById.get(head.botId) ?? { id: head.botId, name: head.botName ?? head.botId }
      : { id: head.botName ?? 'worker', name: head.botName ?? 'Worker' }
    const chatId = head.parentChatId ?? head.agentChatId
    const chatTitle = chatId ? chatTitleByChatId.get(chatId) ?? '' : ''
    const { events, discoveredTaskKey } = collectChainEvents({
      taskKey: head.taskKey,
      chatId,
      allEvents,
      chatLookup
    })
    const taskKey = discoveredTaskKey ?? head.taskKey
    const threadId = events.find((e) => e.threadId)?.threadId ?? null
    const pipelineKey = extractPipelineKey({
      taskKey,
      threadId,
      botId: bot.id,
      chatId,
      fallbackId: head.pod.podId
    })

    if (upperPipelineKeys.has(pipelineKey) || seenLowerKeys.has(pipelineKey)) {
      continue
    }
    seenLowerKeys.add(pipelineKey)

    const updatedAt = Math.max(...group.map((g) => g.pod.startedAt))
    const rawTitle = head.pod.taskSummary || chatTitle || '正在执行任务'
    const title = cleanPipelineTitle(rawTitle, taskKey, botsByNameLower)
    const relayChain = buildRelayChain({
      currentBot: { id: bot.id, name: bot.name },
      currentChatId: chatId,
      isWaitingOwner: false,
      updatedAt,
      events,
      titleCandidates: [chatTitle, head.pod.taskSummary],
      botsByNameLower,
      openChatIdsByBotId,
      fetchedChatsBotIds,
      currentSummary: head.pod.taskSummary
    })
    const externalLinks = relayChain.flatMap((n) => n.links)

    activePipelines.push({
      pipelineKey,
      taskKey,
      title,
      status: 'working',
      currentBotId: bot.id,
      currentBotName: bot.name,
      currentChatId: chatId,
      itemNumber: null,
      relayChain,
      workerPods: group.map((g) => g.pod),
      waitingNote: null,
      externalLinks,
      updatedAt
    })
  }

  activePipelines.sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt
    }
    return a.pipelineKey.localeCompare(b.pipelineKey)
  })

  return {
    items: sortInboxItems(enrichedItems),
    activePipelines
  }
}
