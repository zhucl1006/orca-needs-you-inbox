import type { Disposable, HostCallError, JsonValue, OrcaWorkerApi } from 'orca/worker'
import { createNodeCliRunner, mapWithConcurrency, runOrcaJson, type CliRunner } from './cli.ts'
import {
  buildOwnerReplyMessage,
  computeStatusBarState,
  findLatestAskEvent,
  formatReplySummary,
  mapRawItemToInboxItem,
  normalizeChatId,
  parseSettings,
  reconcileRepliedSnapshots,
  selectItemsToNotify,
  sortInboxItems,
  truncateSnapshotForCache,
  type PluginSettingsValues,
  type RawBotItem,
  type RawBotSummary,
  type RawItemShowResult
} from './domain.ts'
import {
  COMMAND_OPEN_INBOX,
  COMMAND_REFRESH_INBOX,
  DEFAULT_NOTIFICATIONS_ENABLED,
  DEFAULT_POLL_INTERVAL_SECONDS,
  InboxRpcError,
  PANEL_ID,
  STORAGE_KEY_CACHED,
  STORAGE_KEY_NOTIFIED,
  STORAGE_KEY_REPLIED,
  type InboxItem,
  type InboxSnapshot,
  type NotifiedKeysMap,
  type RepliedSnapshotsMap,
  type SubmitReplyInput
} from './protocol.ts'

const POLL_CONCURRENCY = 4
const POLL_CLI_TIMEOUT_MS = 10_000
const SEND_CLI_TIMEOUT_MS = 15_000
const MAX_ITEM_LIST_PAGES = 5
const MAX_SHOW_CACHE_ENTRIES = 200

type BotListResult = {
  bots?: RawBotSummary[]
}

type BotItemListResult = {
  items?: RawBotItem[]
  nextCursor?: string | null
}

type PluginListResult = {
  plugins?: Array<{
    pluginKey?: unknown
    panels?: Array<{ id?: unknown }>
  }>
}

export type WorkerDeps = {
  cliRunner?: CliRunner
  now?: () => number
  isCheckMode?: boolean
}

const activeTeardowns = new Set<() => void>()
let testDepsOverride: WorkerDeps | undefined

export function setWorkerTestDeps(deps?: WorkerDeps): void {
  testDepsOverride = deps
}

function detectPluginCheckRuntime(): boolean {
  if (process.env.ORCA_PLUGIN_CHECK === '1') {
    return true
  }
  return process.argv.includes('check') && process.argv.includes('plugin')
}

function isHostError(err: unknown): err is HostCallError {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'string'
  )
}

function isPermissionErrorCode(code: string): boolean {
  return code === 'capability_denied' || code === 'consent_required' || code === 'not_permitted'
}

function makeDefaultSnapshot(settings: PluginSettingsValues): InboxSnapshot {
  return {
    items: [],
    lastSyncedAt: null,
    pollError: null,
    pollIntervalSeconds: settings.pollIntervalSeconds,
    notificationsEnabled: settings.notificationsEnabled
  }
}

function parseStoredRecord<T>(raw: JsonValue | null): Record<string, T> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {}
  }
  return raw as Record<string, T>
}

function parseStoredSnapshot(
  raw: JsonValue | null,
  settings: PluginSettingsValues
): InboxSnapshot | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const obj = raw as Record<string, unknown>
  if (!Array.isArray(obj.items)) {
    return null
  }
  return {
    items: obj.items as InboxItem[],
    lastSyncedAt: typeof obj.lastSyncedAt === 'number' ? obj.lastSyncedAt : null,
    pollError: typeof obj.pollError === 'string' ? obj.pollError : null,
    pollIntervalSeconds:
      typeof obj.pollIntervalSeconds === 'number'
        ? obj.pollIntervalSeconds
        : settings.pollIntervalSeconds,
    notificationsEnabled:
      typeof obj.notificationsEnabled === 'boolean'
        ? obj.notificationsEnabled
        : settings.notificationsEnabled
  }
}

function shortErrorForLog(err: unknown): string {
  if (err instanceof InboxRpcError) {
    return err.code
  }
  if (isHostError(err)) {
    return err.code
  }
  if (err instanceof Error) {
    return err.name
  }
  return 'unknown_error'
}

function toUserErrorMessage(err: unknown): string {
  if (err instanceof InboxRpcError) {
    return err.message
  }
  if (isHostError(err)) {
    if (isPermissionErrorCode(err.code)) {
      return `${err.code}: 插件权限未就绪，请在 Settings → Plugins 确认启用并授权。`
    }
    return err.message || err.code
  }
  if (err instanceof Error) {
    return err.message
  }
  return '未知错误'
}

export function createInboxWorker(orca: OrcaWorkerApi, deps: WorkerDeps = {}): () => void {
  const cliRunner = deps.cliRunner ?? createNodeCliRunner()
  const now = deps.now ?? (() => Date.now())
  const isCheckMode = deps.isCheckMode ?? detectPluginCheckRuntime()

  let disposed = false
  let initialized = false
  let pollTimer: ReturnType<typeof setTimeout> | null = null
  let activePollController: AbortController | null = null
  let inFlightPoll: Promise<InboxSnapshot> | null = null
  let cachedPluginKey: string | null = null

  let currentSettings: PluginSettingsValues = {
    pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
    notificationsEnabled: DEFAULT_NOTIFICATIONS_ENABLED
  }
  let currentSnapshot: InboxSnapshot = makeDefaultSnapshot(currentSettings)

  const showCache = new Map<string, RawItemShowResult>()
  const disposables: Disposable[] = []

  const setShowCache = (key: string, value: RawItemShowResult): void => {
    if (showCache.has(key)) {
      showCache.delete(key)
    }
    showCache.set(key, value)
    if (showCache.size > MAX_SHOW_CACHE_ENTRIES) {
      const oldestKey = showCache.keys().next().value
      if (oldestKey !== undefined) {
        showCache.delete(oldestKey)
      }
    }
  }

  const safeUpdateStatusBar = async (snapshot: InboxSnapshot): Promise<void> => {
    if (disposed || !orca.host.has('statusBar.update')) {
      return
    }
    try {
      await orca.host.call('statusBar.update', computeStatusBarState(snapshot))
    } catch (err) {
      orca.log(`needs-you-inbox: statusBar.update failed (${shortErrorForLog(err)})`)
    }
  }

  const safeStorageGet = async (key: string): Promise<JsonValue | null> => {
    try {
      return await orca.storage.get(key)
    } catch (err) {
      if (isHostError(err) && isPermissionErrorCode(err.code)) {
        throw err
      }
      orca.log(`needs-you-inbox: storage.get(${key}) failed (${shortErrorForLog(err)})`)
      return null
    }
  }

  const safeStorageSet = async (key: string, value: JsonValue): Promise<void> => {
    try {
      await orca.storage.set(key, value)
    } catch (err) {
      if (isHostError(err) && isPermissionErrorCode(err.code)) {
        throw err
      }
      orca.log(`needs-you-inbox: storage.set(${key}) failed (${shortErrorForLog(err)})`)
    }
  }

  const loadSettings = async (): Promise<PluginSettingsValues> => {
    try {
      const raw = await orca.settings.get()
      currentSettings = parseSettings(raw)
    } catch (err) {
      if (isHostError(err) && isPermissionErrorCode(err.code)) {
        throw err
      }
      orca.log(`needs-you-inbox: settings.get failed (${shortErrorForLog(err)})`)
    }
    return currentSettings
  }

  const initializeState = async (): Promise<void> => {
    if (initialized) {
      return
    }
    initialized = true
    try {
      await loadSettings()
      const cached = parseStoredSnapshot(
        await safeStorageGet(STORAGE_KEY_CACHED),
        currentSettings
      )
      if (cached) {
        currentSnapshot = {
          ...cached,
          pollIntervalSeconds: currentSettings.pollIntervalSeconds,
          notificationsEnabled: currentSettings.notificationsEnabled
        }
      } else {
        currentSnapshot = makeDefaultSnapshot(currentSettings)
      }
    } catch (err) {
      currentSnapshot = {
        ...makeDefaultSnapshot(currentSettings),
        pollError: toUserErrorMessage(err)
      }
    }
    await safeUpdateStatusBar(currentSnapshot)
  }

  const clearPollTimer = (): void => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
  }

  const scheduleNextPoll = (): void => {
    clearPollTimer()
    if (disposed || isCheckMode) {
      return
    }
    const delayMs = currentSettings.pollIntervalSeconds * 1000
    pollTimer = setTimeout(() => {
      pollTimer = null
      if (!disposed) {
        void pollOnce()
      }
    }, delayMs)
  }

  const fetchBotNeedsYouItems = async (
    bot: RawBotSummary,
    signal: AbortSignal
  ): Promise<RawBotItem[]> => {
    const items: RawBotItem[] = []
    let cursor: string | null = null

    for (let page = 0; page < MAX_ITEM_LIST_PAGES; page++) {
      const args = ['bot', 'item', 'list', '--bot', bot.id, '--status', 'needs-you', '--limit', '100']
      if (cursor) {
        args.push('--cursor', cursor)
      }
      args.push('--json')

      const env = await runOrcaJson<BotItemListResult>(cliRunner, args, {
        timeoutMs: POLL_CLI_TIMEOUT_MS,
        signal
      })
      if (!env.ok) {
        throw new InboxRpcError('action_failed', env.error.message || env.error.code || 'item list failed')
      }
      const pageItems = env.result?.items ?? []
      for (const item of pageItems) {
        if (item && item.status === 'needs_you') {
          items.push(item)
        }
      }
      const nextCursor = env.result?.nextCursor
      if (typeof nextCursor === 'string' && nextCursor.trim()) {
        cursor = nextCursor
      } else {
        break
      }
    }
    return items
  }

  const fetchShowDetails = async (
    rawItem: RawBotItem,
    signal: AbortSignal
  ): Promise<RawItemShowResult | null> => {
    const uid = typeof rawItem.uid === 'string' ? rawItem.uid.trim() : ''
    const number = typeof rawItem.number === 'number' ? rawItem.number : NaN
    if (!uid || !Number.isFinite(number)) {
      return null
    }
    const version = typeof rawItem.version === 'number' ? rawItem.version : 1
    const qEventId =
      typeof rawItem.question?.eventId === 'string' ? rawItem.question.eventId.trim() : ''
    const cacheKey = `${uid}:${qEventId || `v${version}`}`

    const cached = showCache.get(cacheKey)
    if (cached) {
      return cached
    }

    try {
      const env = await runOrcaJson<RawItemShowResult>(
        cliRunner,
        ['bot', 'item', 'show', String(number), '--json'],
        { timeoutMs: POLL_CLI_TIMEOUT_MS, signal }
      )
      if (env.ok && env.result) {
        setShowCache(cacheKey, env.result)
        return env.result
      }
    } catch (err) {
      if (signal.aborted) {
        throw err
      }
      orca.log(`needs-you-inbox: item show #${number} skipped (${shortErrorForLog(err)})`)
    }
    return null
  }

  const runPoll = async (): Promise<InboxSnapshot> => {
    await initializeState()
    if (disposed || isCheckMode) {
      return currentSnapshot
    }

    const controller = new AbortController()
    activePollController = controller
    const signal = controller.signal

    try {
      await loadSettings()
      const botListEnv = await runOrcaJson<BotListResult>(
        cliRunner,
        ['bot', 'list', '--json'],
        { timeoutMs: POLL_CLI_TIMEOUT_MS, signal }
      )
      if (!botListEnv.ok) {
        throw new InboxRpcError(
          'action_failed',
          botListEnv.error.message || botListEnv.error.code || 'bot list failed'
        )
      }

      const bots = (botListEnv.result?.bots ?? []).filter(
        (b): b is RawBotSummary =>
          Boolean(b && typeof b.id === 'string' && typeof b.name === 'string')
      )

      const botErrors: string[] = []
      const botRawPairs: Array<{ bot: RawBotSummary; rawItem: RawBotItem }> = []

      await mapWithConcurrency(bots, POLL_CONCURRENCY, async (bot) => {
        if (signal.aborted) {
          return
        }
        try {
          const items = await fetchBotNeedsYouItems(bot, signal)
          for (const rawItem of items) {
            botRawPairs.push({ bot, rawItem })
          }
        } catch (err) {
          if (signal.aborted) {
            throw err
          }
          const code = shortErrorForLog(err)
          orca.log(`needs-you-inbox: poll bot ${bot.name} failed (${code})`)
          botErrors.push(`${bot.name}: ${toUserErrorMessage(err)}`)
        }
      })

      if (signal.aborted || disposed) {
        return currentSnapshot
      }

      const mappedMaybe = await mapWithConcurrency(
        botRawPairs,
        POLL_CONCURRENCY,
        async ({ bot, rawItem }) => {
          const showResult = await fetchShowDetails(rawItem, signal)
          return mapRawItemToInboxItem(rawItem, bot, showResult, now())
        }
      )

      if (signal.aborted || disposed) {
        return currentSnapshot
      }

      const rawMappedItems = mappedMaybe.filter((item): item is InboxItem => item !== null)
      const nowMs = now()

      const storedReplied = parseStoredRecord<RepliedSnapshotsMap[string]>(
        await safeStorageGet(STORAGE_KEY_REPLIED)
      )
      const { visibleItems, nextReplied, changed: repliedChanged } = reconcileRepliedSnapshots(
        rawMappedItems,
        storedReplied,
        nowMs
      )
      if (repliedChanged) {
        await safeStorageSet(STORAGE_KEY_REPLIED, nextReplied as unknown as JsonValue)
      }

      const allBotsFailed = bots.length > 0 && botErrors.length === bots.length
      const nextItems = allBotsFailed ? currentSnapshot.items : visibleItems
      const pollError = allBotsFailed
        ? `全部 Bot 轮询失败（${botErrors.join('；')}）`
        : botErrors.length > 0
          ? `部分 Bot 轮询失败：${botErrors.join('；')}`
          : null

      const nextSnapshot: InboxSnapshot = {
        items: sortInboxItems(nextItems),
        lastSyncedAt: allBotsFailed ? currentSnapshot.lastSyncedAt : nowMs,
        pollError,
        pollIntervalSeconds: currentSettings.pollIntervalSeconds,
        notificationsEnabled: currentSettings.notificationsEnabled
      }

      if (!allBotsFailed) {
        const storedNotified = parseStoredRecord<number>(
          await safeStorageGet(STORAGE_KEY_NOTIFIED)
        ) as NotifiedKeysMap
        const { toNotify, nextNotified, changed: notifiedChanged } = selectItemsToNotify(
          nextSnapshot.items,
          storedNotified,
          currentSettings.notificationsEnabled,
          nowMs
        )
        if (notifiedChanged) {
          await safeStorageSet(STORAGE_KEY_NOTIFIED, nextNotified as unknown as JsonValue)
        }
        for (const item of toNotify) {
          if (disposed) {
            break
          }
          const summary = item.title
          try {
            await orca.host.call('notifications.show', {
              title: `[${item.botName}] 需要你确认 · #${item.number}`,
              body: summary
            })
          } catch (err) {
            orca.log(`needs-you-inbox: notifications.show failed (${shortErrorForLog(err)})`)
          }
        }
      }

      currentSnapshot = nextSnapshot
      await safeStorageSet(
        STORAGE_KEY_CACHED,
        truncateSnapshotForCache(nextSnapshot) as unknown as JsonValue
      )
      await safeUpdateStatusBar(nextSnapshot)
      if (!disposed) {
        orca.panels.post('inbox.updated', nextSnapshot)
      }
      return nextSnapshot
    } catch (err) {
      if (signal.aborted || disposed) {
        return currentSnapshot
      }
      const errCode = shortErrorForLog(err)
      orca.log(`needs-you-inbox: poll failed (${errCode})`)
      const nextSnapshot: InboxSnapshot = {
        ...currentSnapshot,
        pollError: toUserErrorMessage(err),
        pollIntervalSeconds: currentSettings.pollIntervalSeconds,
        notificationsEnabled: currentSettings.notificationsEnabled
      }
      currentSnapshot = nextSnapshot
      try {
        await safeStorageSet(
          STORAGE_KEY_CACHED,
          truncateSnapshotForCache(nextSnapshot) as unknown as JsonValue
        )
      } catch {
        // Permission error already captured in pollError
      }
      await safeUpdateStatusBar(nextSnapshot)
      if (!disposed) {
        orca.panels.post('inbox.updated', nextSnapshot)
      }
      return nextSnapshot
    } finally {
      if (activePollController === controller) {
        activePollController = null
      }
    }
  }

  const pollOnce = (): Promise<InboxSnapshot> => {
    if (isCheckMode) {
      return initializeState().then(() => currentSnapshot)
    }
    if (inFlightPoll) {
      return inFlightPoll
    }
    inFlightPoll = runPoll().finally(() => {
      inFlightPoll = null
      scheduleNextPoll()
    })
    return inFlightPoll
  }

  const submitReply = async (input: SubmitReplyInput, signal: AbortSignal) => {
    await initializeState()
    if (
      !input ||
      typeof input.uid !== 'string' ||
      !input.uid.trim() ||
      typeof input.itemNumber !== 'number' ||
      !Number.isFinite(input.itemNumber) ||
      typeof input.botId !== 'string' ||
      !input.botId.trim() ||
      typeof input.chatId !== 'string' ||
      !input.chatId.trim() ||
      typeof input.submissionId !== 'string' ||
      !input.submissionId.trim() ||
      !Array.isArray(input.answers)
    ) {
      throw new InboxRpcError('invalid_params', '批复请求参数不完整。')
    }

    // Validate non-empty answers or customText before touching CLI.
    const summary = formatReplySummary(input)

    // Step 1: Optimistic lock check via live `orca bot item show`.
    const showEnv = await runOrcaJson<RawItemShowResult>(
      cliRunner,
      ['bot', 'item', 'show', String(input.itemNumber), '--json'],
      { timeoutMs: POLL_CLI_TIMEOUT_MS, signal }
    )
    if (!showEnv.ok || !showEnv.result?.item) {
      const code = showEnv.ok ? 'action_failed' : showEnv.error.code || 'action_failed'
      if (code === 'not_found') {
        void pollOnce()
        throw new InboxRpcError('conflict', '该事项已不存在或已被移除，已刷新收件箱。')
      }
      throw new InboxRpcError('unavailable', '无法确认事项最新状态，草稿已保留，请稍后重试。')
    }

    const liveItem = showEnv.result.item
    if (liveItem.status !== 'needs_you') {
      orca.log(`needs-you-inbox: submitReply #${input.itemNumber} status conflict (${String(liveItem.status)})`)
      void pollOnce()
      throw new InboxRpcError(
        'conflict',
        `该事项已在其他会话中处理或关闭（当前状态：${String(liveItem.status)}），请查看最新状态。`
      )
    }

    const liveVersion = typeof liveItem.version === 'number' ? liveItem.version : 1
    const liveQEventId =
      typeof liveItem.question?.eventId === 'string' ? liveItem.question.eventId.trim() : ''
    const liveAskEv = findLatestAskEvent(showEnv.result.events, liveQEventId || undefined)
    const liveAskEventId =
      liveQEventId ||
      (typeof liveAskEv?.id === 'string' ? liveAskEv.id.trim() : '') ||
      (typeof liveItem.lastEventId === 'string' ? liveItem.lastEventId.trim() : '') ||
      `v${liveVersion}`

    if (liveVersion !== input.expectedVersion || liveAskEventId !== input.expectedAskEventId) {
      orca.log(
        `needs-you-inbox: submitReply #${input.itemNumber} version conflict (expected v${input.expectedVersion}, live v${liveVersion})`
      )
      void pollOnce()
      throw new InboxRpcError(
        'conflict',
        '该事项已更新为新一轮提问，请查看最新问题后再批复。'
      )
    }

    // Step 2: Send structured Owner decision message with retry-request idempotency key.
    const liveTitle =
      typeof liveItem.title === 'string' && liveItem.title.trim()
        ? liveItem.title.trim()
        : `Item #${input.itemNumber}`
    const message = buildOwnerReplyMessage(
      { number: input.itemNumber, version: liveVersion, title: liveTitle },
      input
    )
    const normalizedChatId = normalizeChatId(input.chatId)
    const sessionTarget = `orca_session_id:${normalizedChatId}`
    const sendArgs = [
      'agent',
      'send',
      sessionTarget,
      message,
      '--retry-request',
      input.submissionId,
      '--json'
    ]

    let sendEnv = await runOrcaJson<unknown>(cliRunner, sendArgs, {
      timeoutMs: SEND_CLI_TIMEOUT_MS,
      signal
    })

    if (!sendEnv.ok && sendEnv.error.code === 'agent_unknown') {
      orca.log(`needs-you-inbox: agent_unknown for #${input.itemNumber}, reopening chat`)
      const openEnv = await runOrcaJson<unknown>(
        cliRunner,
        ['bot', 'chats', 'open', normalizedChatId, '--bot', input.botId, '--json'],
        { timeoutMs: POLL_CLI_TIMEOUT_MS, signal }
      )
      if (!openEnv.ok) {
        throw new InboxRpcError(
          'unavailable',
          '原会话未加载且自动唤起失败，草稿已保留，请点击「打开原会话」核查。'
        )
      }
      sendEnv = await runOrcaJson<unknown>(cliRunner, sendArgs, {
        timeoutMs: SEND_CLI_TIMEOUT_MS,
        signal
      })
      if (!sendEnv.ok) {
        throw new InboxRpcError(
          'unavailable',
          '原会话重连后仍无法投递批复，草稿已保留，请稍后重试。'
        )
      }
    } else if (!sendEnv.ok) {
      const code = sendEnv.error.code === 'timeout' ? 'timeout' : 'unavailable'
      throw new InboxRpcError(code, sendEnv.error.message || '批复投递失败，草稿已保留。')
    }

    // Step 3: Optimistic removal & Pending-Ack snapshot persistence.
    const storedReplied = parseStoredRecord<RepliedSnapshotsMap[string]>(
      await safeStorageGet(STORAGE_KEY_REPLIED)
    )
    const nextReplied: RepliedSnapshotsMap = {
      ...storedReplied,
      [input.uid]: {
        version: liveVersion,
        askEventId: liveAskEventId,
        repliedAt: now(),
        summary
      }
    }
    await safeStorageSet(STORAGE_KEY_REPLIED, nextReplied as unknown as JsonValue)

    const nextSnapshot: InboxSnapshot = {
      ...currentSnapshot,
      items: currentSnapshot.items.filter((item) => item.uid !== input.uid)
    }
    currentSnapshot = nextSnapshot
    await safeStorageSet(
      STORAGE_KEY_CACHED,
      truncateSnapshotForCache(nextSnapshot) as unknown as JsonValue
    )
    await safeUpdateStatusBar(nextSnapshot)
    if (!disposed) {
      orca.panels.post('inbox.updated', nextSnapshot)
    }
    orca.log(`needs-you-inbox: submitReply #${input.itemNumber} (v${liveVersion}) accepted`)
    return { ok: true as const, snapshot: nextSnapshot }
  }

  const openChat = async (botId: string, chatId: string, signal: AbortSignal) => {
    const cleanBotId = botId.trim()
    const cleanChatId = normalizeChatId(chatId)
    if (!cleanBotId || !cleanChatId) {
      throw new InboxRpcError('invalid_params', '会话参数无效。')
    }
    const env = await runOrcaJson<unknown>(
      cliRunner,
      ['bot', 'chats', 'open', cleanChatId, '--bot', cleanBotId, '--focus', '--json'],
      { timeoutMs: POLL_CLI_TIMEOUT_MS, signal }
    )
    if (!env.ok) {
      throw new InboxRpcError('unavailable', env.error.message || '无法打开原会话。')
    }
    return { ok: true as const }
  }

  const openInboxPanel = async (signal: AbortSignal): Promise<void> => {
    if (isCheckMode) {
      return
    }
    try {
      if (!cachedPluginKey) {
        const listEnv = await runOrcaJson<PluginListResult>(
          cliRunner,
          ['plugin', 'list', '--json'],
          { timeoutMs: POLL_CLI_TIMEOUT_MS, signal }
        )
        if (listEnv.ok) {
          const match = (listEnv.result?.plugins ?? []).find((p) =>
            p.panels?.some((panel) => panel?.id === PANEL_ID)
          )
          if (typeof match?.pluginKey === 'string' && match.pluginKey.trim()) {
            cachedPluginKey = match.pluginKey.trim()
          }
        }
      }
      if (cachedPluginKey) {
        const openEnv = await runOrcaJson<unknown>(
          cliRunner,
          ['plugin', 'open', cachedPluginKey, '--panel', PANEL_ID, '--json'],
          { timeoutMs: POLL_CLI_TIMEOUT_MS, signal }
        )
        if (!openEnv.ok && openEnv.error.code !== 'no_workspace') {
          orca.log(`needs-you-inbox: plugin open failed (${openEnv.error.code ?? 'unknown'})`)
        }
      }
    } catch (err) {
      orca.log(`needs-you-inbox: plugin open error (${shortErrorForLog(err)})`)
    } finally {
      if (!disposed) {
        void pollOnce()
      }
    }
  }

  // Register panel RPC handlers.
  disposables.push(
    orca.panels.handle('inbox.getState', async () => {
      await initializeState()
      return currentSnapshot
    })
  )

  disposables.push(
    orca.panels.handle('inbox.refresh', async () => {
      return pollOnce()
    })
  )

  disposables.push(
    orca.panels.handle('inbox.submitReply', async (input, context) => {
      return submitReply(input, context.signal)
    })
  )

  disposables.push(
    orca.panels.handle('inbox.openChat', async (input, context) => {
      return openChat(input.botId, input.chatId, context.signal)
    })
  )

  // Register global commands.
  disposables.push(
    orca.commands.register(COMMAND_OPEN_INBOX, async (_args, context) => {
      await openInboxPanel(context.signal)
      return { ok: true }
    })
  )

  disposables.push(
    orca.commands.register(COMMAND_REFRESH_INBOX, async () => {
      return pollOnce()
    })
  )

  // Listen to settings changes for hot reload without restart.
  disposables.push(
    orca.settings.onDidChange(() => {
      if (disposed) {
        return
      }
      void (async () => {
        try {
          const nextSettings = await loadSettings()
          currentSnapshot = {
            ...currentSnapshot,
            pollIntervalSeconds: nextSettings.pollIntervalSeconds,
            notificationsEnabled: nextSettings.notificationsEnabled
          }
          await safeStorageSet(
            STORAGE_KEY_CACHED,
            truncateSnapshotForCache(currentSnapshot) as unknown as JsonValue
          )
          if (!disposed) {
            orca.panels.post('inbox.updated', currentSnapshot)
          }
          scheduleNextPoll()
        } catch (err) {
          orca.log(`needs-you-inbox: settings reload failed (${shortErrorForLog(err)})`)
        }
      })()
    })
  )

  const teardown = (): void => {
    disposed = true
    clearPollTimer()
    if (activePollController) {
      activePollController.abort()
      activePollController = null
    }
    while (disposables.length > 0) {
      const d = disposables.pop()
      try {
        d?.dispose()
      } catch {
        // Ignore disposal errors during shutdown.
      }
    }
    activeTeardowns.delete(teardown)
  }

  activeTeardowns.add(teardown)

  // Kick off initial state hydration and first poll asynchronously.
  if (isCheckMode) {
    void initializeState()
  } else {
    void pollOnce()
  }

  return teardown
}

export default function activate(orca: OrcaWorkerApi): void {
  createInboxWorker(orca, testDepsOverride)
}

export function deactivate(): void {
  for (const teardown of Array.from(activeTeardowns)) {
    teardown()
  }
}
