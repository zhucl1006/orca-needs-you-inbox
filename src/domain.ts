import {
  DEFAULT_NOTIFICATIONS_ENABLED,
  DEFAULT_POLL_INTERVAL_SECONDS,
  InboxRpcError,
  MAX_CACHED_CONTEXT_CHARS,
  MAX_NOTIFIED_KEYS,
  MAX_REPLIED_SNAPSHOTS,
  PENDING_ACK_TTL_MS,
  STATUS_BAR_ITEM_ID,
  VALID_POLL_INTERVALS,
  type InboxExternalLink,
  type InboxExternalLinkKind,
  type InboxItem,
  type InboxOption,
  type InboxQuestion,
  type InboxSnapshot,
  type NotifiedKeysMap,
  type RepliedSnapshotsMap,
  type StatusBarState,
  type SubmitReplyInput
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
    return {
      id: STATUS_BAR_ITEM_ID,
      text: 'Needs You: 0',
      icon: 'bell',
      tone: 'neutral',
      tooltip: 'Needs You Inbox — No pending approvals'
    }
  }
  const botNames = Array.from(new Set(snapshot.items.map((item) => item.botName)))
  return {
    id: STATUS_BAR_ITEM_ID,
    text: `Needs You: ${count}`,
    icon: 'bell',
    tone: count >= 5 ? 'danger' : 'warning',
    tooltip: `Pending (${count}): ${botNames.join(', ')}`
  }
}

export function truncateSnapshotForCache(snapshot: InboxSnapshot): InboxSnapshot {
  return {
    ...snapshot,
    items: snapshot.items.map((item) => ({
      ...item,
      context:
        item.context.length > MAX_CACHED_CONTEXT_CHARS
          ? `${item.context.slice(0, MAX_CACHED_CONTEXT_CHARS - 3)}...`
          : item.context
    }))
  }
}
