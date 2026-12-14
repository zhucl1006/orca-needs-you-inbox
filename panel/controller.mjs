// @ts-check

import {
  escapeHtml,
  renderSafeMarkdown,
  sanitizeAvatarDataUri,
  sanitizeExternalUrl
} from './markdown.mjs'

/**
 * @typedef {import('../src/protocol.ts').InboxSnapshot} InboxSnapshot
 * @typedef {import('../src/protocol.ts').InboxItem} InboxItem
 * @typedef {import('../src/protocol.ts').InboxQuestion} InboxQuestion
 * @typedef {import('../src/protocol.ts').ActivePipelineItem} ActivePipelineItem
 * @typedef {import('../src/protocol.ts').CompletedPipelineItem} CompletedPipelineItem
 * @typedef {import('../src/protocol.ts').RelayNode} RelayNode
 * @typedef {import('../src/protocol.ts').WorkerPod} WorkerPod
 * @typedef {import('../src/protocol.ts').SubmitAnswer} SubmitAnswer
 * @typedef {import('../src/protocol.ts').FocusWorkerInput} FocusWorkerInput
 */

/**
 * @typedef {{
 *   plugin: {
 *     request: (name: any, input?: any) => Promise<any>
 *     on: (event: any, handler: (payload: any) => void) => { dispose: () => void }
 *   }
 *   storage?: {
 *     get: (key: string) => Promise<any>
 *     set: (key: string, value: any) => Promise<void>
 *   }
 *   settings?: {
 *     set: (key: string, value: any) => Promise<void>
 *   }
 *   shell?: {
 *     openExternal: (url: string) => Promise<{ opened: boolean; reason?: 'cancelled' | 'consent-unavailable' }>
 *   }
 * }} PanelBridgeLike
 */

/**
 * @typedef {{
 *   code: string
 *   message: string
 * }} PanelError
 */

/**
 * @typedef {{
 *   tone: 'success' | 'warning' | 'neutral'
 *   message: string
 * }} PanelNotice
 */

const STORAGE_KEY_COLLAPSED_ZONES = 'inbox.collapsedZones.v1'
const POLL_INTERVAL_OPTIONS = [5, 10, 15, 30, 60]
const AVATAR_HUES = [212, 162, 265, 28, 338, 190, 95, 45]

/**
 * @param {unknown} raw
 * @returns {{ active?: boolean; completed?: boolean } | null}
 */
function parseCollapsedZonesPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null
  }
  const obj = /** @type {Record<string, unknown>} */ (raw)
  /** @type {{ active?: boolean; completed?: boolean }} */
  const out = {}
  if (typeof obj.active === 'boolean') {
    out.active = obj.active
  }
  if (typeof obj.completed === 'boolean') {
    out.completed = obj.completed
  }
  return out
}

/**
 * @returns {Storage | null}
 */
function getBrowserLocalStorage() {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return null
  }
  try {
    return window.localStorage ?? null
  } catch {
    return null
  }
}

/**
 * @returns {{ active?: boolean; completed?: boolean } | null}
 */
function readLocalCollapsedZones() {
  try {
    const ls = getBrowserLocalStorage()
    if (!ls) {
      return null
    }
    const raw = ls.getItem(STORAGE_KEY_COLLAPSED_ZONES)
    if (!raw) {
      return null
    }
    return parseCollapsedZonesPayload(JSON.parse(raw))
  } catch {
    return null
  }
}

/**
 * @param {{ active: boolean; completed: boolean }} zones
 */
function writeLocalCollapsedZones(zones) {
  try {
    const ls = getBrowserLocalStorage()
    if (!ls) {
      return
    }
    ls.setItem(STORAGE_KEY_COLLAPSED_ZONES, JSON.stringify(zones))
  } catch {
    // Sandboxed frames without allow-same-origin may throw SecurityError; safely ignore.
  }
}

/**
 * @param {string} seed
 * @returns {number}
 */
function pickAvatarHue(seed) {
  let hash = 0
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0
  }
  return AVATAR_HUES[hash % AVATAR_HUES.length]
}

/**
 * @param {string} displayName
 * @returns {string}
 */
function extractAvatarInitial(displayName) {
  const trimmed = (displayName || '').trim()
  if (!trimmed) {
    return 'B'
  }
  const chars = Array.from(trimmed)
  return (chars[0] || 'B').toUpperCase()
}

/**
 * @param {number | null | undefined} atMs
 * @param {number} nowMs
 * @returns {string}
 */
export function formatRelativeTime(atMs, nowMs) {
  if (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs <= 0) {
    return '--'
  }
  const diffSec = Math.max(0, Math.floor((nowMs - atMs) / 1000))
  if (diffSec < 15) {
    return '刚刚'
  }
  if (diffSec < 60) {
    return `${diffSec}s`
  }
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) {
    return `${diffMin}m`
  }
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) {
    return `${diffHr}h`
  }
  const diffDay = Math.floor(diffHr / 24)
  return `${diffDay}d`
}

/**
 * @param {unknown} err
 * @returns {PanelError}
 */
function toPanelError(err) {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const hostErr = /** @type {{ code?: unknown; message?: unknown }} */ (err)
    const code = typeof hostErr.code === 'string' && hostErr.code ? hostErr.code : 'action_failed'
    const message =
      typeof hostErr.message === 'string' && hostErr.message ? hostErr.message : code
    return { code, message }
  }
  if (err instanceof Error) {
    return { code: 'action_failed', message: err.message }
  }
  return { code: 'action_failed', message: '操作失败，请稍后重试。' }
}

/**
 * @param {PanelError | null} err
 * @param {string | null} pollError
 * @returns {boolean}
 */
function isPermissionOrUnavailable(err, pollError) {
  if (err) {
    if (
      err.code === 'capability_denied' ||
      err.code === 'consent_required' ||
      err.code === 'not_permitted' ||
      err.code === 'unavailable'
    ) {
      return true
    }
  }
  if (pollError) {
    return /capability_denied|consent_required|not_permitted|权限未就绪|未检测到本机 orca CLI/.test(
      pollError
    )
  }
  return false
}

/**
 * @returns {string}
 */
function makeSubmissionId() {
  const cryptoObj = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : undefined
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID()
  }
  return `sub_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

/**
 * @param {string} rawTitle
 * @param {string | null | undefined} taskKey
 * @returns {string}
 */
function cleanDisplayTitle(rawTitle, taskKey) {
  let clean = (rawTitle || '').trim()
  if (taskKey) {
    const tag = `[${taskKey}]`
    if (clean.startsWith(tag)) {
      const stripped = clean.slice(tag.length).trim()
      if (stripped) {
        clean = stripped
      }
    }
  }
  return clean || rawTitle || '未命名事项'
}

/**
 * @param {readonly InboxItem[]} items
 * @returns {InboxItem[]}
 */
function sortItemsDesc(items) {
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

/**
 * @param {InboxItem} item
 * @returns {RelayNode[]}
 */
function ensureNeedsYouChain(item) {
  if (Array.isArray(item.relayChain) && item.relayChain.length > 0) {
    return item.relayChain
  }
  return [
    {
      nodeId: 'origin:0',
      roleKind: 'owner',
      botId: null,
      displayName: '你',
      visualState: 'completed',
      round: 1,
      chatId: null,
      chatAvailable: false,
      handedOffAt: item.askedAt,
      handoffSummary: '发起需求',
      assignmentSummary: '发起需求',
      outputMarkdown: null,
      links: []
    },
    {
      nodeId: `${item.botId}:1`,
      roleKind: 'bot',
      botId: item.botId,
      displayName: item.botName,
      visualState: 'waiting_owner',
      round: 1,
      chatId: item.chatId,
      chatAvailable: true,
      handedOffAt: item.askedAt,
      handoffSummary: item.title,
      assignmentSummary: cleanDisplayTitle(item.title, item.taskKey),
      outputMarkdown: item.context || null,
      links: item.externalLinks ?? [],
      workerPods: item.workerPods ?? []
    }
  ]
}

/**
 * Normalizes legacy cached `visualState: "active"` (from v0.2.0) to `"working"`.
 * @param {RelayNode['visualState'] | 'active'} visualState
 * @returns {RelayNode['visualState']}
 */
function normalizeVisualState(visualState) {
  return visualState === 'active' ? 'working' : visualState
}

/**
 * Counts running vs settled child workers on a RelayNode.
 * @param {readonly WorkerPod[] | undefined} pods
 * @returns {{ runningCount: number; settledCount: number }}
 */
function countWorkerPods(pods) {
  let runningCount = 0
  let settledCount = 0
  for (const pod of pods ?? []) {
    if (pod.status === 'running') {
      runningCount++
    } else if (
      pod.status === 'completed' ||
      pod.status === 'failed' ||
      pod.status === 'stopped'
    ) {
      settledCount++
    }
  }
  return { runningCount, settledCount }
}

/**
 * Checks whether a RelayNode represents the card's own Needs You approvalItem.
 * Prefers exact `itemNumber` matching; falls back to `botId` + `chatId` for legacy v0.4.0 caches.
 * @param {RelayNode | null | undefined} node
 * @param {InboxItem | null | undefined} approvalItem
 * @returns {boolean}
 */
function doesNodeMatchApprovalItem(node, approvalItem) {
  if (!node || !approvalItem || node.roleKind !== 'bot') {
    return false
  }
  if (typeof node.itemNumber === 'number' && Number.isFinite(node.itemNumber)) {
    return node.itemNumber === approvalItem.number
  }
  if (node.botId !== approvalItem.botId) {
    return false
  }
  if (node.chatId && approvalItem.chatId && node.chatId !== approvalItem.chatId) {
    return false
  }
  return true
}

/**
 * AC-04 Frontline Focus Priority:
 * For `needs` cards: card's own approvalItem node first; otherwise
 * waiting_owner (needs_you) > working / active child Worker > in_progress > most downstream waiting > tail
 * @param {'needs' | 'active' | 'completed'} zone
 * @param {readonly RelayNode[]} chain
 * @param {InboxItem | null} [approvalItem]
 * @returns {string | null}
 */
function pickDefaultNodeId(zone, chain, approvalItem) {
  if (!chain || chain.length === 0) {
    return null
  }
  if (zone === 'completed') {
    return chain[chain.length - 1].nodeId
  }

  if (zone === 'needs' && approvalItem) {
    for (let i = chain.length - 1; i >= 0; i--) {
      const n = chain[i]
      if (
        (normalizeVisualState(n.visualState) === 'waiting_owner' || n.itemStatus === 'needs_you') &&
        doesNodeMatchApprovalItem(n, approvalItem)
      ) {
        return n.nodeId
      }
    }
    for (let i = chain.length - 1; i >= 0; i--) {
      if (doesNodeMatchApprovalItem(chain[i], approvalItem)) {
        return chain[i].nodeId
      }
    }
  }

  /** @type {Array<(n: RelayNode) => boolean>} */
  const priorityTiers = [
    (n) => normalizeVisualState(n.visualState) === 'waiting_owner' || n.itemStatus === 'needs_you',
    (n) =>
      normalizeVisualState(n.visualState) === 'working' ||
      (n.workerPods ?? []).some((p) => p.status === 'running'),
    (n) => n.itemStatus === 'in_progress',
    (n) => normalizeVisualState(n.visualState) === 'waiting' || n.itemStatus === 'waiting'
  ]

  for (const matchesTier of priorityTiers) {
    for (let i = chain.length - 1; i >= 0; i--) {
      if (matchesTier(chain[i])) {
        return chain[i].nodeId
      }
    }
  }

  return chain[chain.length - 1].nodeId
}

/**
 * @param {RelayNode} node
 * @param {{ hasDownstreamDelegation?: boolean; fallbackPods?: readonly WorkerPod[] }} [ctx]
 * @returns {{ badgeHtml: string; workerBadgeHtml: string; stateLabel: string; nodeClass: string }}
 */
function describeNodeState(node, ctx) {
  const pods = node.workerPods !== undefined ? node.workerPods : (ctx?.fallbackPods ?? [])
  const { runningCount, settledCount } = countWorkerPods(pods)
  switch (normalizeVisualState(node.visualState)) {
    case 'working':
      if (runningCount > 0) {
        return {
          badgeHtml: '<span class="node-status-icon spin-ring" aria-label="等待旗下 Worker 执行"></span>',
          workerBadgeHtml: `<span class="node-worker-badge" aria-label="${runningCount} 个子 Worker 运行中">⚙️ ${runningCount}</span>`,
          stateLabel: `等待旗下 Worker 回报（${runningCount} 运行中 / ${settledCount} 已完成）`,
          nodeClass: 'is-working has-workers'
        }
      }
      return {
        badgeHtml: '<span class="node-status-icon spin-ring" aria-label="运行中"></span>',
        workerBadgeHtml: '',
        stateLabel: '正在执行',
        nodeClass: 'is-working'
      }
    case 'waiting_owner':
      return {
        badgeHtml: '<span class="node-status-text is-amber" aria-label="待你拍板">●</span>',
        workerBadgeHtml: '',
        stateLabel: '待你拍板',
        nodeClass: 'is-waiting-owner'
      }
    case 'waiting':
      return {
        badgeHtml: '<span class="node-status-text is-static-wait" aria-label="等待中">⏳</span>',
        workerBadgeHtml: '',
        stateLabel: ctx?.hasDownstreamDelegation ? '挂起督办 (Waiting)' : '静态等待',
        nodeClass: 'is-waiting'
      }
    case 'canceled':
      return {
        badgeHtml: '<span class="node-status-text is-canceled" aria-label="已取消">✕</span>',
        workerBadgeHtml: '',
        stateLabel: '已取消',
        nodeClass: 'is-canceled'
      }
    case 'completed':
    default:
      return {
        badgeHtml: '<span class="node-status-text is-done" aria-label="已完成">✓</span>',
        workerBadgeHtml: '',
        stateLabel: '已完成',
        nodeClass: 'is-completed'
      }
  }
}

/**
 * @param {RelayNode} node
 * @param {Record<string, string>} avatarsByBotId
 * @param {'sm' | 'md'} size
 * @returns {string}
 */
function renderAvatarHtml(node, avatarsByBotId, size) {
  const sizeClass = size === 'md' ? 'avatar-md' : 'avatar-sm'
  if (node.roleKind === 'owner') {
    return `<span class="avatar-fallback avatar-owner ${sizeClass}" aria-hidden="true">👤</span>`
  }
  const rawDataUri = node.botId ? avatarsByBotId[node.botId] : undefined
  const safeUri = sanitizeAvatarDataUri(rawDataUri)
  if (safeUri) {
    return `<img class="avatar-img ${sizeClass}" src="${escapeHtml(safeUri)}" alt="" />`
  }
  const hue = pickAvatarHue(node.botId || node.displayName || 'bot')
  const initial = extractAvatarInitial(node.displayName)
  return `<span class="avatar-fallback ${sizeClass}" style="--avatar-hue:${hue}" aria-hidden="true">${escapeHtml(initial)}</span>`
}

/**
 * Creates an isolated, deterministic controller for the sandboxed HTML panel.
 * @param {{
 *   orcaApi: PanelBridgeLike
 *   onRender?: (html: string) => void
 *   onScrollToZone?: (zone: 'needs' | 'active' | 'completed', info: { empty: boolean }) => void
 *   now?: () => number
 * }} options
 */
export function createPanelController(options) {
  const { orcaApi } = options
  const now = options.now ?? (() => Date.now())
  const onRender = options.onRender ?? (() => {})
  const onScrollToZone = options.onScrollToZone ?? (() => {})

  /** @type {InboxSnapshot | null} */
  let snapshot = null
  /** @type {PanelError | null} */
  let loadError = null
  let isRefreshing = false
  /** @type {PanelNotice | null} */
  let actionNotice = null
  let isIntervalMenuOpen = false

  const initialLocalZones = readLocalCollapsedZones()
  /** @type {{ active: boolean; completed: boolean }} */
  const collapsedZones = {
    active: initialLocalZones?.active ?? false,
    completed: initialLocalZones?.completed ?? false
  }
  /** @type {Set<'active' | 'completed'>} */
  const userTouchedZones = new Set()

  function persistCollapsedZones() {
    const payload = {
      active: Boolean(collapsedZones.active),
      completed: Boolean(collapsedZones.completed)
    }
    writeLocalCollapsedZones(payload)
    if (orcaApi.storage?.set) {
      try {
        void Promise.resolve(orcaApi.storage.set(STORAGE_KEY_COLLAPSED_ZONES, payload)).catch(
          () => {}
        )
      } catch {
        // Ignore host storage write errors to avoid disrupting panel UI.
      }
    }
  }

  /** @type {Record<string, string>} */
  const avatarsByBotId = {}
  /** @type {Set<string>} */
  const knownAvatarBotIds = new Set()
  /** @type {Set<string>} */
  const inFlightAvatarBotIds = new Set()

  // undefined -> use zone default; null -> explicitly collapsed by user; string -> selected nodeId
  /** @type {Record<string, string | null | undefined>} */
  const selectedNodeByCardKey = {}

  /** @type {Record<string, string>} */
  const draftsByUid = {}
  /** @type {Record<string, Record<number, string[]>>} */
  const selectionsByUid = {}
  /** @type {Record<string, boolean>} */
  const submittingByUid = {}
  /** @type {Record<string, string>} */
  const submitErrorsByUid = {}
  /** @type {Set<string>} */
  const inFlightSubmitUids = new Set()

  /** @type {Array<{ dispose: () => void }>} */
  const subscriptions = []
  let disposed = false

  function notifyRender() {
    if (disposed) {
      return
    }
    onRender(renderHtml())
  }

  /**
   * @param {InboxSnapshot} snap
   * @returns {string[]}
   */
  function collectBotIdsFromSnapshot(snap) {
    /** @type {Set<string>} */
    const ids = new Set()
    for (const item of snap.items ?? []) {
      if (item.botId) ids.add(item.botId)
      for (const n of item.relayChain ?? []) {
        if (n.botId) ids.add(n.botId)
      }
    }
    for (const pipe of snap.activePipelines ?? []) {
      if (pipe.currentBotId) ids.add(pipe.currentBotId)
      for (const n of pipe.relayChain ?? []) {
        if (n.botId) ids.add(n.botId)
      }
    }
    for (const pipe of snap.completedPipelines ?? []) {
      if (pipe.currentBotId) ids.add(pipe.currentBotId)
      for (const n of pipe.relayChain ?? []) {
        if (n.botId) ids.add(n.botId)
      }
    }
    return Array.from(ids)
  }

  /**
   * Lazily fetches unknown Bot avatars at most once per `botId`.
   * @param {InboxSnapshot} snap
   */
  function ensureAvatarsForSnapshot(snap) {
    const allIds = collectBotIdsFromSnapshot(snap)
    const unknownIds = allIds.filter(
      (id) => !knownAvatarBotIds.has(id) && !inFlightAvatarBotIds.has(id)
    )
    if (unknownIds.length === 0) {
      return
    }
    for (const id of unknownIds) {
      inFlightAvatarBotIds.add(id)
    }

    void orcaApi.plugin
      .request('inbox.getBotAvatars', { botIds: unknownIds })
      .then((res) => {
        if (disposed) {
          return
        }
        let added = false
        for (const id of unknownIds) {
          inFlightAvatarBotIds.delete(id)
          knownAvatarBotIds.add(id)
        }
        const incoming = res && typeof res === 'object' && res.avatars && typeof res.avatars === 'object'
          ? /** @type {Record<string, unknown>} */ (res.avatars)
          : {}
        for (const [botId, rawUri] of Object.entries(incoming)) {
          const safe = sanitizeAvatarDataUri(rawUri)
          if (safe && avatarsByBotId[botId] !== safe) {
            avatarsByBotId[botId] = safe
            added = true
          }
        }
        if (added) {
          notifyRender()
        }
      })
      .catch(() => {
        for (const id of unknownIds) {
          inFlightAvatarBotIds.delete(id)
          knownAvatarBotIds.add(id)
        }
      })
  }

  /**
   * @param {InboxSnapshot} next
   */
  function applySnapshot(next) {
    snapshot = next
    loadError = null
    ensureAvatarsForSnapshot(next)
    notifyRender()
  }

  /**
   * @param {'needs' | 'active' | 'completed'} zone
   * @param {string} cardKey
   * @param {readonly RelayNode[]} chain
   * @param {InboxItem | null} [approvalItem]
   * @returns {{ selectedNode: RelayNode | null; selectedIdx: number }}
   */
  function resolveSelectedNode(zone, cardKey, chain, approvalItem) {
    const recorded = selectedNodeByCardKey[cardKey]
    if (recorded === null) {
      return { selectedNode: null, selectedIdx: -1 }
    }
    if (typeof recorded === 'string') {
      const idx = chain.findIndex((n) => n.nodeId === recorded)
      if (idx >= 0) {
        return { selectedNode: chain[idx], selectedIdx: idx }
      }
    }
    const defaultId = pickDefaultNodeId(zone, chain, approvalItem)
    if (!defaultId) {
      return { selectedNode: null, selectedIdx: -1 }
    }
    const idx = chain.findIndex((n) => n.nodeId === defaultId)
    return idx >= 0 ? { selectedNode: chain[idx], selectedIdx: idx } : { selectedNode: null, selectedIdx: -1 }
  }

  /**
   * @param {InboxItem} item
   * @returns {boolean}
   */
  function hasAnySelectedOption(item) {
    const byQ = selectionsByUid[item.uid]
    if (!byQ) {
      return false
    }
    return item.questions.some((_, idx) => (byQ[idx]?.length ?? 0) > 0)
  }

  /**
   * @param {InboxItem} item
   * @returns {SubmitAnswer[]}
   */
  function buildAnswersFromSelections(item) {
    const byQ = selectionsByUid[item.uid] ?? {}
    return item.questions.map((q, idx) => ({
      prompt: q.prompt,
      selectedLabels: byQ[idx] ?? []
    }))
  }

  /**
   * @param {string} uid
   */
  function clearCardDraftState(uid) {
    delete draftsByUid[uid]
    delete selectionsByUid[uid]
    delete submitErrorsByUid[uid]
  }

  /**
   * @param {number} pendingCount
   * @param {number} activeCount
   * @param {number} completedCount
   * @param {number} pollIntervalSeconds
   * @param {boolean} disableControls
   * @returns {string}
   */
  function renderTelemetryBar(
    pendingCount,
    activeCount,
    completedCount,
    pollIntervalSeconds,
    disableControls
  ) {
    const currentSec = POLL_INTERVAL_OPTIONS.includes(pollIntervalSeconds)
      ? pollIntervalSeconds
      : 15
    const menuHtml =
      isIntervalMenuOpen && !disableControls
        ? `
          <div class="interval-menu" role="listbox" aria-label="选择自动刷新间隔">
            ${POLL_INTERVAL_OPTIONS.map((sec) => {
              const isSelected = sec === currentSec
              const label = sec === 15 ? '15s (默认)' : `${sec}s`
              return `<button
                type="button"
                role="option"
                class="interval-option ${isSelected ? 'is-selected' : ''}"
                aria-selected="${isSelected ? 'true' : 'false'}"
                data-action="set-poll-interval"
                data-seconds="${sec}"
              ><span>${label}</span><span class="interval-check" aria-hidden="true">${isSelected ? '✓' : ''}</span></button>`
            }).join('')}
          </div>
        `
        : ''

    return `
      <header class="telemetry-bar">
        <div class="telemetry-counts" role="navigation" aria-label="分区状态直达导航">
          <button
            type="button"
            class="telemetry-pill ${pendingCount > 0 ? 'tone-amber' : 'tone-muted'}"
            data-action="jump-zone"
            data-zone="needs"
            title="定位到待你拍板分组"
          >🟠 ${pendingCount} 待拍板</button>
          <span class="telemetry-dot" aria-hidden="true">·</span>
          <button
            type="button"
            class="telemetry-pill ${activeCount > 0 ? 'tone-blue' : 'tone-muted'}"
            data-action="jump-zone"
            data-zone="active"
            title="展开并定位到正在执行分组"
          >🔵 ${activeCount} 正在执行</button>
          <span class="telemetry-dot" aria-hidden="true">·</span>
          <button
            type="button"
            class="telemetry-pill ${completedCount > 0 ? 'tone-green' : 'tone-muted'}"
            data-action="jump-zone"
            data-zone="completed"
            title="展开并定位到已完成分组"
          >🟢 ${completedCount} 已完成</button>
        </div>
        <div class="telemetry-actions">
          <div class="interval-control">
            <button
              type="button"
              class="interval-btn ${isIntervalMenuOpen ? 'is-open' : ''}"
              data-action="toggle-interval-menu"
              aria-haspopup="listbox"
              aria-expanded="${isIntervalMenuOpen ? 'true' : 'false'}"
              aria-label="自动刷新间隔 ${currentSec} 秒"
              title="调整后台自动刷新间隔（当前 ${currentSec}s）"
              ${disableControls ? 'disabled' : ''}
            >⏱ ${currentSec}s <span class="interval-caret" aria-hidden="true">▾</span></button>
            ${menuHtml}
          </div>
          <button
            type="button"
            class="icon-btn ${isRefreshing ? 'is-spinning' : ''}"
            data-action="refresh"
            title="立即刷新收件箱"
            aria-label="手动刷新"
            ${disableControls || isRefreshing ? 'disabled' : ''}
          >↻</button>
        </div>
      </header>
    `
  }

  /**
   * @param {string} cardKey
   * @param {readonly RelayNode[]} chain
   * @param {string | null} selectedNodeId
   * @returns {string}
   */
  function renderRelayChainHtml(cardKey, chain, selectedNodeId) {
    if (!chain || chain.length === 0) {
      return ''
    }
    const parts = chain.map((node, idx) => {
      const arrow = idx > 0 ? '<span class="relay-arrow" aria-hidden="true">➔</span>' : ''
      const hasDownstream = Boolean(node.delegatedTo || idx < chain.length - 1)
      const { badgeHtml, workerBadgeHtml, nodeClass } = describeNodeState(node, {
        hasDownstreamDelegation: hasDownstream
      })
      const isSelected = selectedNodeId === node.nodeId
      const itemNumBadge =
        node.roleKind === 'bot' && typeof node.itemNumber === 'number' && Number.isFinite(node.itemNumber)
          ? `<span class="node-item-num">#${node.itemNumber}</span>`
          : ''
      const roundBadge =
        node.round > 1 ? `<span class="node-round">R${node.round}</span>` : ''
      const avatarHtml = renderAvatarHtml(node, avatarsByBotId, 'sm')

      return `${arrow}<button
        type="button"
        class="relay-node ${nodeClass} ${isSelected ? 'is-selected' : ''}"
        data-action="select-node"
        data-card-key="${escapeHtml(cardKey)}"
        data-node-id="${escapeHtml(node.nodeId)}"
        aria-pressed="${isSelected ? 'true' : 'false'}"
        title="点击查看第 ${idx + 1} 棒（${escapeHtml(node.displayName)}${typeof node.itemNumber === 'number' ? ` #${node.itemNumber}` : ''}）详情"
      >${avatarHtml}<span class="node-name">${escapeHtml(node.displayName)}</span>${itemNumBadge}${roundBadge}${workerBadgeHtml}${badgeHtml}</button>`
    })
    return `<div class="relay-chain" role="list">${parts.join('')}</div>`
  }

  /**
   * @param {readonly WorkerPod[]} pods
   * @param {number} nowMs
   * @returns {string}
   */
  function renderWorkerPodsHtml(pods, nowMs) {
    if (!pods || pods.length === 0) {
      return ''
    }
    const items = pods.map((pod, idx) => {
      const treeBranch = idx === pods.length - 1 ? '└─' : '├─'
      const isRunning = pod.status === 'running'
      const isPaused = pod.status === 'blocked' || pod.status === 'waiting'
      const isSettled = !isRunning && !isPaused

      let statusDot = ''
      let statePillHtml = ''
      let podStateClass = ''
      if (isRunning) {
        statusDot = '<span class="pod-spinner spin-ring" aria-label="运行中"></span>'
        podStateClass = 'is-running'
      } else if (isPaused) {
        statusDot = '<span class="pod-static-icon" aria-label="等待中">⏳</span>'
        podStateClass = 'is-paused'
      } else if (pod.status === 'failed') {
        statusDot = '<span class="pod-status-mark is-failed" aria-label="执行失败">✕</span>'
        statePillHtml = '<span class="pod-state-pill is-failed">失败</span>'
        podStateClass = 'is-settled'
      } else if (pod.status === 'stopped') {
        statusDot = '<span class="pod-status-mark is-stopped" aria-label="已停止">■</span>'
        statePillHtml = '<span class="pod-state-pill is-stopped">已停止</span>'
        podStateClass = 'is-settled'
      } else {
        statusDot = '<span class="pod-status-mark is-done" aria-label="已完成">✓</span>'
        statePillHtml = '<span class="pod-state-pill is-done">已完成</span>'
        podStateClass = 'is-settled'
      }

      const branchHtml = pod.branch
        ? `<span class="mono-badge">${escapeHtml(pod.branch)}</span>`
        : ''
      const timeStampMs = isSettled && pod.settledAt ? pod.settledAt : pod.startedAt
      const canFocus = !isSettled || Boolean(pod.terminalHandle || pod.worktreeId)
      const focusBtnHtml = canFocus
        ? `<button
                type="button"
                class="btn btn-xs btn-outline"
                data-action="focus-worker"
                data-terminal-handle="${escapeHtml(pod.terminalHandle ?? '')}"
                data-worktree-id="${escapeHtml(pod.worktreeId ?? '')}"
                data-workspace-kind="${escapeHtml(pod.workspaceKind)}"
              >聚焦</button>`
        : ''

      return `
        <div class="worker-pod-row">
          <span class="worker-tree-branch" aria-hidden="true">${treeBranch}</span>
          <div class="worker-pod ${podStateClass}">
            <div class="worker-pod-top">
              <div class="worker-pod-title">
                ${statusDot}
                <span class="pod-agent">Worker · ${escapeHtml(pod.agentName)}</span>
                ${statePillHtml}
                ${branchHtml}
              </div>
              <div class="worker-pod-actions">
                <span class="meta-time">${escapeHtml(formatRelativeTime(timeStampMs, nowMs))}</span>
                ${focusBtnHtml}
              </div>
            </div>
            <div class="worker-pod-summary">${escapeHtml(pod.taskSummary)}</div>
          </div>
        </div>
      `
    })
    return `<div class="inspector-pods" role="list" aria-label="旗下子 Worker 列表">${items.join('')}</div>`
  }

  /**
   * @param {readonly { label: string; url: string }[]} rawLinks
   * @returns {string}
   */
  function renderSafeLinksHtml(rawLinks) {
    if (!rawLinks || rawLinks.length === 0) {
      return ''
    }
    /** @type {string[]} */
    const pills = []
    const seen = new Set()
    for (const link of rawLinks) {
      const safeUrl = sanitizeExternalUrl(link?.url)
      if (!safeUrl || seen.has(safeUrl)) {
        continue
      }
      seen.add(safeUrl)
      pills.push(
        `<button
          type="button"
          class="link-pill"
          data-action="open-external"
          data-url="${escapeHtml(safeUrl)}"
          title="${escapeHtml(safeUrl)}"
        >↗ ${escapeHtml(link.label || '外部链接')}</button>`
      )
    }
    return pills.length > 0 ? `<div class="inspector-links">${pills.join('')}</div>` : ''
  }

  /**
   * @param {InboxItem} item
   * @returns {string}
   */
  function renderApprovalFormHtml(item) {
    const submitting = Boolean(submittingByUid[item.uid]) || inFlightSubmitUids.has(item.uid)
    const draft = draftsByUid[item.uid] ?? ''
    const submitError = submitErrorsByUid[item.uid]
    const hasSelection = hasAnySelectedOption(item)
    const isSingleQuickSelect = item.questions.length === 1 && !item.questions[0].multi

    const staleBanner = item.staleReplyWarning
      ? `<div class="callout tone-warning">${escapeHtml(item.staleReplyWarning)}</div>`
      : ''

    let questionsHtml = ''
    if (item.questions.length > 0) {
      if (isSingleQuickSelect) {
        const q = item.questions[0]
        const optsHtml = q.options
          .map((opt, optIdx) => {
            const isRec = q.recommended === optIdx
            const detailHtml = opt.detail
              ? `<div class="opt-detail">${escapeHtml(opt.detail)}</div>`
              : ''
            return `
              <div class="quick-opt-item">
                <button
                  type="button"
                  class="btn btn-sm ${isRec ? 'btn-primary' : 'btn-outline'} btn-block"
                  data-action="quick-reply"
                  data-uid="${escapeHtml(item.uid)}"
                  data-opt-idx="${optIdx}"
                  ${submitting ? 'disabled' : ''}
                >${isRec ? '★ 推荐 · ' : ''}${escapeHtml(opt.label)}</button>
                ${detailHtml}
              </div>
            `
          })
          .join('')
        questionsHtml = `
          <div class="approval-questions">
            <div class="question-prompt">${escapeHtml(q.prompt)}</div>
            <div class="quick-opt-list">${optsHtml}</div>
          </div>
        `
      } else {
        const isComposite = item.questions.length > 1
        const qBlocks = item.questions
          .map((q, qIdx) => {
            const chosen = selectionsByUid[item.uid]?.[qIdx] ?? []
            const controls = q.multi
              ? q.options
                  .map((opt, optIdx) => {
                    const isRec = q.recommended === optIdx
                    const checked = chosen.includes(opt.label)
                    const detailHtml = opt.detail
                      ? `<span class="chk-detail">${escapeHtml(opt.detail)}</span>`
                      : ''
                    return `
                      <label class="chk-row ${checked ? 'is-checked' : ''}">
                        <input
                          type="checkbox"
                          data-action="toggle-multi"
                          data-uid="${escapeHtml(item.uid)}"
                          data-q-idx="${qIdx}"
                          data-opt-idx="${optIdx}"
                          ${checked ? 'checked' : ''}
                          ${submitting ? 'disabled' : ''}
                        />
                        <span class="chk-text">
                          <span class="chk-label">${escapeHtml(opt.label)}${isRec ? ' (★ 推荐)' : ''}</span>
                          ${detailHtml}
                        </span>
                      </label>
                    `
                  })
                  .join('')
              : q.options
                  .map((opt, optIdx) => {
                    const isRec = q.recommended === optIdx
                    const isSelected = chosen[0] === opt.label
                    const detailHtml = opt.detail
                      ? `<div class="opt-detail">${escapeHtml(opt.detail)}</div>`
                      : ''
                    return `
                      <div class="quick-opt-item">
                        <button
                          type="button"
                          class="btn btn-sm ${isSelected ? 'btn-primary' : 'btn-outline'} btn-block"
                          data-action="select-single"
                          data-uid="${escapeHtml(item.uid)}"
                          data-q-idx="${qIdx}"
                          data-opt-idx="${optIdx}"
                          ${submitting ? 'disabled' : ''}
                        >${isRec ? '★ 推荐 · ' : ''}${escapeHtml(opt.label)}</button>
                        ${detailHtml}
                      </div>
                    `
                  })
                  .join('')

            return `
              <div class="question-group">
                <div class="question-prompt">${isComposite ? `Q${qIdx + 1}. ` : ''}${escapeHtml(q.prompt)}</div>
                <div class="question-controls">${controls}</div>
              </div>
            `
          })
          .join('')

        questionsHtml = `
          <div class="approval-questions">
            ${qBlocks}
            <button
              type="button"
              class="btn btn-sm btn-primary"
              data-action="submit-reply"
              data-uid="${escapeHtml(item.uid)}"
              data-submit-btn-uid="${escapeHtml(item.uid)}"
              ${submitting || (!hasSelection && !draft.trim()) ? 'disabled' : ''}
            >提交已选</button>
          </div>
        `
      }
    }

    const errorHtml = submitError
      ? `<div class="callout tone-danger">${escapeHtml(submitError)}</div>`
      : ''

    return `
      <div class="approval-box">
        ${staleBanner}
        ${questionsHtml}
        <div class="draft-box">
          <textarea
            class="draft-textarea"
            rows="2"
            placeholder="输入自定义批复或补充说明（Cmd+Enter 发送）"
            aria-label="自定义批复或补充说明"
            data-draft-uid="${escapeHtml(item.uid)}"
            ${submitting ? 'disabled' : ''}
          >${escapeHtml(draft)}</textarea>
          <div class="draft-actions">
            <button
              type="button"
              class="btn btn-sm btn-outline"
              data-action="submit-reply"
              data-uid="${escapeHtml(item.uid)}"
              data-submit-btn-uid="${escapeHtml(item.uid)}"
              ${submitting || (!hasSelection && !draft.trim()) ? 'disabled' : ''}
            >${submitting ? '正在提交…' : '发送批复'}</button>
            <span class="draft-hint">⌘/Ctrl + Enter</span>
          </div>
        </div>
        ${errorHtml}
      </div>
    `
  }

  /**
   * @param {{
   *   node: RelayNode
   *   chain: readonly RelayNode[]
   *   hopIndex: number
   *   totalHops: number
   *   nowMs: number
   *   approvalItem?: InboxItem | null
   *   fallbackLinks?: readonly { label: string; url: string }[]
   *   fallbackPods?: readonly WorkerPod[]
   * }} params
   * @returns {string}
   */
  function renderNodeInspectorHtml(params) {
    const { node, chain, hopIndex, nowMs, approvalItem } = params
    const isApprovalNode = Boolean(
      approvalItem &&
      normalizeVisualState(node.visualState) === 'waiting_owner' &&
      doesNodeMatchApprovalItem(node, approvalItem)
    )
    const fromName =
      node.delegatedFrom !== undefined
        ? node.delegatedFrom
        : hopIndex > 0
          ? (chain[hopIndex - 1]?.displayName ?? null)
          : null
    const toName =
      node.delegatedTo !== undefined
        ? node.delegatedTo
        : hopIndex >= 0 && hopIndex < chain.length - 1
          ? (chain[hopIndex + 1]?.displayName ?? null)
          : null

    const { stateLabel } = describeNodeState(node, {
      hasDownstreamDelegation: Boolean(toName),
      fallbackPods: isApprovalNode ? params.fallbackPods : undefined
    })
    const avatarHtml = renderAvatarHtml(node, avatarsByBotId, 'md')
    const roundText = node.round > 1 ? ` · R${node.round}` : ''
    const itemNumHtml =
      node.roleKind === 'bot' && typeof node.itemNumber === 'number' && Number.isFinite(node.itemNumber)
        ? ` <span class="inspector-item-num">#${node.itemNumber}</span>`
        : ''
    const timeText = formatRelativeTime(node.handedOffAt, nowMs)

    let openChatBtnHtml = ''
    if (node.roleKind === 'bot') {
      const hasChat = Boolean(node.botId && node.chatId)
      const closedHint = hasChat && !node.chatAvailable ? '（历史已关闭会话，点击尝试唤起）' : ''
      openChatBtnHtml = `
        <button
          type="button"
          class="btn btn-xs btn-ghost open-chat-btn"
          data-action="open-chat"
          data-bot-id="${escapeHtml(node.botId ?? '')}"
          data-chat-id="${escapeHtml(node.chatId ?? '')}"
          title="${hasChat ? `打开该棒具体会话${closedHint}` : '该节点暂无可跳转的具体子会话 ID'}"
          ${hasChat ? '' : 'disabled'}
        >↗ 打开该会话</button>
      `
    }

    const assignmentHtml = node.assignmentSummary
      ? `<div class="inspector-assignment"><span class="inspector-label">承接事项</span><span class="inspector-assignment-text">${escapeHtml(node.assignmentSummary)}</span></div>`
      : ''

    let delegationHtml = ''
    if (node.roleKind === 'bot' && toName) {
      const lineageText = fromName
        ? `承接自 ${escapeHtml(fromName)} ➔ 已委派给下游 ${escapeHtml(toName)}`
        : `已委派给下游 ${escapeHtml(toName)}`
      delegationHtml = `<div class="inspector-delegation"><span class="inspector-label">上下级委派关系</span><span class="inspector-delegation-text">${lineageText}</span></div>`
    }

    const waitingHtml = node.waitingNote
      ? `<div class="inspector-waiting"><span class="inspector-wait-label">⏳ Waits on:</span> <span>${escapeHtml(node.waitingNote)}</span></div>`
      : ''

    const markdownSource = node.outputMarkdown ?? ''
    const renderedMd = renderSafeMarkdown(markdownSource)
    const outputHtml = renderedMd
      ? `<div class="inspector-output md-body">${renderedMd}</div>`
      : !isApprovalNode
        ? `<div class="inspector-empty-output">暂无该棒文字产出记录</div>`
        : ''

    const pods =
      node.workerPods !== undefined
        ? node.workerPods
        : isApprovalNode
          ? (params.fallbackPods ?? [])
          : []
    const podsHtml = renderWorkerPodsHtml(pods, nowMs)

    const links =
      node.links && node.links.length > 0
        ? node.links
        : isApprovalNode
          ? (params.fallbackLinks ?? [])
          : []
    const linksHtml = renderSafeLinksHtml(links)

    const approvalHtml =
      isApprovalNode && approvalItem ? renderApprovalFormHtml(approvalItem) : ''

    return `
      <div class="node-inspector">
        <div class="inspector-header">
          <div class="inspector-identity">
            ${avatarHtml}
            <div class="inspector-meta">
              <div class="inspector-name">${escapeHtml(node.displayName)}${escapeHtml(roundText)}${itemNumHtml}</div>
              <div class="inspector-sub">第 ${hopIndex + 1} 棒 · ${escapeHtml(stateLabel)} · ${escapeHtml(timeText)}</div>
            </div>
          </div>
          ${openChatBtnHtml}
        </div>
        ${assignmentHtml}
        ${delegationHtml}
        ${waitingHtml}
        ${outputHtml}
        ${approvalHtml}
        ${podsHtml}
        ${linksHtml}
      </div>
    `
  }

  /**
   * @param {InboxItem} item
   * @param {number} nowMs
   * @returns {string}
   */
  function renderNeedsYouCardHtml(item, nowMs) {
    const cardKey = `needs:${item.uid}`
    const chain = ensureNeedsYouChain(item)
    const { selectedNode, selectedIdx } = resolveSelectedNode('needs', cardKey, chain, item)
    const cleanTitle = cleanDisplayTitle(item.title, item.taskKey)
    const taskBadge = item.taskKey
      ? `<span class="task-badge tone-amber">${escapeHtml(item.taskKey)}</span>`
      : ''

    return `
      <article class="inbox-card card-needs" data-card-key="${escapeHtml(cardKey)}">
        <div class="card-header">
          <div class="card-header-top">
            <div class="card-badges">
              ${taskBadge}
              <span class="item-num">#${item.number}</span>
            </div>
            <span class="card-status-meta tone-amber">待拍板 · ${escapeHtml(formatRelativeTime(item.askedAt, nowMs))}</span>
          </div>
          <h3 class="card-title">${escapeHtml(cleanTitle)}</h3>
        </div>
        ${renderRelayChainHtml(cardKey, chain, selectedNode?.nodeId ?? null)}
        ${
          selectedNode
            ? renderNodeInspectorHtml({
                node: selectedNode,
                chain,
                hopIndex: selectedIdx,
                totalHops: chain.length,
                nowMs,
                approvalItem: item,
                fallbackLinks: item.externalLinks,
                fallbackPods: item.workerPods
              })
            : ''
        }
      </article>
    `
  }

  /**
   * @param {ActivePipelineItem} pipe
   * @param {number} nowMs
   * @returns {string}
   */
  function renderActiveCardHtml(pipe, nowMs) {
    const cardKey = `active:${pipe.pipelineKey}`
    const chain = pipe.relayChain ?? []
    const { selectedNode, selectedIdx } = resolveSelectedNode('active', cardKey, chain)
    const cleanTitle = cleanDisplayTitle(pipe.title, pipe.taskKey)
    const taskBadge = pipe.taskKey
      ? `<span class="task-badge tone-blue">${escapeHtml(pipe.taskKey)}</span>`
      : ''
    const numHtml =
      pipe.itemNumber !== null ? `<span class="item-num">#${pipe.itemNumber}</span>` : ''

    const isTrulyRunning =
      pipe.status === 'working' ||
      pipe.status === 'worker_running' ||
      chain.some((n) => normalizeVisualState(n.visualState) === 'working')
    const statusText = isTrulyRunning ? '执行中' : '等待中'
    const statusTone = isTrulyRunning ? 'tone-blue' : 'tone-muted'

    return `
      <article class="inbox-card card-active" data-card-key="${escapeHtml(cardKey)}">
        <div class="card-header">
          <div class="card-header-top">
            <div class="card-badges">
              ${taskBadge}
              ${numHtml}
            </div>
            <span class="card-status-meta ${statusTone}">${statusText} · ${escapeHtml(formatRelativeTime(pipe.updatedAt, nowMs))}</span>
          </div>
          <h3 class="card-title">${escapeHtml(cleanTitle)}</h3>
        </div>
        ${renderRelayChainHtml(cardKey, chain, selectedNode?.nodeId ?? null)}
        ${
          selectedNode
            ? renderNodeInspectorHtml({
                node: selectedNode,
                chain,
                hopIndex: selectedIdx,
                totalHops: chain.length,
                nowMs
              })
            : ''
        }
      </article>
    `
  }

  /**
   * @param {CompletedPipelineItem} pipe
   * @param {number} nowMs
   * @returns {string}
   */
  function renderCompletedCardHtml(pipe, nowMs) {
    const cardKey = `completed:${pipe.pipelineKey}`
    const chain = pipe.relayChain ?? []
    const { selectedNode, selectedIdx } = resolveSelectedNode('completed', cardKey, chain)
    const cleanTitle = cleanDisplayTitle(pipe.title, pipe.taskKey)
    const taskBadge = pipe.taskKey
      ? `<span class="task-badge tone-green">${escapeHtml(pipe.taskKey)}</span>`
      : ''
    const numHtml =
      pipe.itemNumber !== null ? `<span class="item-num">#${pipe.itemNumber}</span>` : ''
    const statusText = pipe.status === 'canceled' ? '已取消' : '已完成'
    const statusTone = pipe.status === 'canceled' ? 'tone-muted' : 'tone-green'

    return `
      <article class="inbox-card card-completed" data-card-key="${escapeHtml(cardKey)}">
        <div class="card-header">
          <div class="card-header-top">
            <div class="card-badges">
              ${taskBadge}
              ${numHtml}
            </div>
            <span class="card-status-meta ${statusTone}">${statusText} · ${escapeHtml(formatRelativeTime(pipe.completedAt, nowMs))}</span>
          </div>
          <h3 class="card-title">${escapeHtml(cleanTitle)}</h3>
        </div>
        ${renderRelayChainHtml(cardKey, chain, selectedNode?.nodeId ?? null)}
        ${
          selectedNode
            ? renderNodeInspectorHtml({
                node: selectedNode,
                chain,
                hopIndex: selectedIdx,
                totalHops: chain.length,
                nowMs
              })
            : ''
        }
      </article>
    `
  }

  /**
   * Renders the complete HTML string for the current panel state.
   * @returns {string}
   */
  function renderHtml() {
    const nowMs = now()
    const isInitialUnsynced =
      snapshot !== null &&
      snapshot.lastSyncedAt === null &&
      snapshot.pollError === null &&
      snapshot.items.length === 0 &&
      (snapshot.activePipelines?.length ?? 0) === 0 &&
      (snapshot.completedPipelines?.length ?? 0) === 0

    const currentSec = snapshot?.pollIntervalSeconds ?? 15

    if ((snapshot === null && loadError === null) || (isInitialUnsynced && loadError === null)) {
      return `
        <div class="panel-container">
          ${renderTelemetryBar(0, 0, 0, currentSec, true)}
          <div class="skeleton-card"><div class="sk-line sk-w60"></div><div class="sk-line sk-w90"></div><div class="sk-line sk-w75"></div></div>
          <div class="skeleton-card"><div class="sk-line sk-w50"></div><div class="sk-line sk-w85"></div></div>
        </div>
      `
    }

    if (isPermissionOrUnavailable(loadError, snapshot?.pollError ?? null)) {
      const detail = loadError?.message ?? snapshot?.pollError ?? ''
      return `
        <div class="panel-container">
          ${renderTelemetryBar(0, 0, 0, currentSec, false)}
          <div class="callout tone-danger">
            <div class="callout-title">权限未就绪或环境受限</div>
            <div class="callout-body">请在 Settings → Plugins 中确认已启用 Needs You Inbox 并授权所需权限，同时确保本机 orca CLI 可用。${detail ? `（${escapeHtml(detail)}）` : ''}</div>
            <button type="button" class="btn btn-xs btn-outline" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>重试</button>
          </div>
        </div>
      `
    }

    if (snapshot === null && loadError !== null) {
      return `
        <div class="panel-container">
          ${renderTelemetryBar(0, 0, 0, currentSec, false)}
          <div class="callout tone-danger">
            <div class="callout-title">收件箱加载失败</div>
            <div class="callout-body">${escapeHtml(loadError.message)}</div>
            <button type="button" class="btn btn-xs btn-outline" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>重试</button>
          </div>
        </div>
      `
    }

    const snap = /** @type {InboxSnapshot} */ (snapshot)
    const items = sortItemsDesc(snap.items ?? [])
    const activePipelines = [...(snap.activePipelines ?? [])].sort((a, b) => {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return a.pipelineKey.localeCompare(b.pipelineKey)
    })
    const completedPipelines = [...(snap.completedPipelines ?? [])].sort((a, b) => {
      if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
      return a.pipelineKey.localeCompare(b.pipelineKey)
    })
    const partialWarnings = snap.partialWarnings ?? []

    const pollErrorBanner = snap.pollError
      ? `
        <div class="callout tone-warning">
          <div class="callout-title">轮询异常</div>
          <div class="callout-body">${escapeHtml(snap.pollError)}</div>
          <button type="button" class="btn btn-xs btn-outline" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>重试</button>
        </div>
      `
      : ''

    const partialBanner =
      partialWarnings.length > 0
        ? `
          <div class="callout tone-warning">
            <div class="callout-title">局部数据源降级</div>
            <div class="callout-body">${partialWarnings.map((w) => `<div>${escapeHtml(w)}</div>`).join('')}</div>
          </div>
        `
        : ''

    const noticeToneClass =
      actionNotice?.tone === 'success'
        ? 'tone-success'
        : actionNotice?.tone === 'neutral'
          ? 'tone-neutral'
          : 'tone-warning'
    const noticeBanner = actionNotice
      ? `<div class="callout ${noticeToneClass}" role="status">${escapeHtml(actionNotice.message)}</div>`
      : ''

    const allZero =
      items.length === 0 && activePipelines.length === 0 && completedPipelines.length === 0
    const emptyHtml =
      allZero && !snap.pollError
        ? `
          <div class="empty-state">
            <div class="empty-icon">🤖</div>
            <div class="empty-title">全员待命</div>
            <div class="empty-desc">暂无待拍板、正在执行或近 7 天已完成的任务链路。后台每 ${snap.pollIntervalSeconds} 秒自动巡检。</div>
            <button type="button" class="btn btn-xs btn-outline" data-action="refresh" ${isRefreshing ? 'disabled' : ''}>手动刷新</button>
          </div>
        `
        : ''

    const needsSection =
      items.length > 0
        ? `
          <section class="zone-section" id="zone-needs" data-zone-section="needs">
            <h2 class="zone-heading"><span class="zone-heading-static">🟠 待你拍板 (${items.length})</span></h2>
            <div class="zone-cards" id="zone-cards-needs">${items.map((it) => renderNeedsYouCardHtml(it, nowMs)).join('')}</div>
          </section>
        `
        : ''

    const isActiveCollapsed = Boolean(collapsedZones.active)
    const activeSection =
      activePipelines.length > 0
        ? `
          <section class="zone-section ${isActiveCollapsed ? 'is-collapsed' : ''}" id="zone-active" data-zone-section="active">
            <h2 class="zone-heading">
              <button
                type="button"
                class="zone-toggle-btn"
                data-action="toggle-zone"
                data-zone="active"
                aria-expanded="${isActiveCollapsed ? 'false' : 'true'}"
                aria-controls="zone-cards-active"
              >
                <span class="zone-chevron" aria-hidden="true">${isActiveCollapsed ? '▸' : '▾'}</span>
                <span>🔵 正在执行 (${activePipelines.length})</span>
              </button>
            </h2>
            ${
              isActiveCollapsed
                ? ''
                : `<div class="zone-cards" id="zone-cards-active">${activePipelines.map((p) => renderActiveCardHtml(p, nowMs)).join('')}</div>`
            }
          </section>
        `
        : ''

    const isCompletedCollapsed = Boolean(collapsedZones.completed)
    const completedSection =
      completedPipelines.length > 0
        ? `
          <section class="zone-section ${isCompletedCollapsed ? 'is-collapsed' : ''}" id="zone-completed" data-zone-section="completed">
            <h2 class="zone-heading">
              <button
                type="button"
                class="zone-toggle-btn"
                data-action="toggle-zone"
                data-zone="completed"
                aria-expanded="${isCompletedCollapsed ? 'false' : 'true'}"
                aria-controls="zone-cards-completed"
              >
                <span class="zone-chevron" aria-hidden="true">${isCompletedCollapsed ? '▸' : '▾'}</span>
                <span>🟢 已完成 (${completedPipelines.length})</span>
              </button>
            </h2>
            ${
              isCompletedCollapsed
                ? ''
                : `<div class="zone-cards" id="zone-cards-completed">${completedPipelines.map((p) => renderCompletedCardHtml(p, nowMs)).join('')}</div>`
            }
          </section>
        `
        : ''

    return `
      <div class="panel-container">
        ${renderTelemetryBar(
          items.length,
          activePipelines.length,
          completedPipelines.length,
          snap.pollIntervalSeconds,
          false
        )}
        ${pollErrorBanner}
        ${partialBanner}
        ${noticeBanner}
        ${emptyHtml}
        ${needsSection}
        ${activeSection}
        ${completedSection}
      </div>
    `
  }

  /**
   * @param {{ silent?: boolean }} [opts]
   */
  async function refresh(opts = {}) {
    if (isRefreshing || disposed) {
      return
    }
    isRefreshing = true
    if (!opts.silent) {
      actionNotice = null
    }
    notifyRender()
    try {
      const next = await orcaApi.plugin.request('inbox.refresh')
      if (disposed) return
      isRefreshing = false
      applySnapshot(next)
    } catch (err) {
      if (disposed) return
      isRefreshing = false
      if (!opts.silent) {
        const parsed = toPanelError(err)
        if (snapshot === null) {
          loadError = parsed
        } else {
          actionNotice = { tone: 'warning', message: parsed.message }
        }
      }
      notifyRender()
    }
  }

  /**
   * @param {InboxItem} item
   * @param {SubmitAnswer[]} answers
   * @param {string} rawCustomText
   */
  async function submitCard(item, answers, rawCustomText) {
    if (inFlightSubmitUids.has(item.uid) || submittingByUid[item.uid]) {
      return
    }
    const customText = (rawCustomText || '').trim()
    const hasAnswer = answers.some((ans) => ans.selectedLabels.length > 0)
    if (!hasAnswer && !customText) {
      submitErrorsByUid[item.uid] = '请选择至少一个选项或填写自定义批复内容。'
      notifyRender()
      return
    }

    // Establish synchronous re-entrancy lock BEFORE first await!
    inFlightSubmitUids.add(item.uid)
    submittingByUid[item.uid] = true
    delete submitErrorsByUid[item.uid]
    const submissionId = makeSubmissionId()
    notifyRender()

    try {
      const res = await orcaApi.plugin.request('inbox.submitReply', {
        uid: item.uid,
        itemNumber: item.number,
        botId: item.botId,
        chatId: item.chatId,
        expectedVersion: item.version,
        expectedAskEventId: item.askEventId,
        submissionId,
        answers,
        ...(customText ? { customText } : {})
      })
      if (disposed) return
      clearCardDraftState(item.uid)
      actionNotice = res?.notice ? { tone: 'success', message: res.notice } : null
      if (res?.snapshot) {
        applySnapshot(res.snapshot)
      } else {
        notifyRender()
      }
    } catch (err) {
      if (disposed) return
      const parsed = toPanelError(err)
      submitErrorsByUid[item.uid] = parsed.message
      notifyRender()
      void refresh({ silent: true })
    } finally {
      inFlightSubmitUids.delete(item.uid)
      delete submittingByUid[item.uid]
      if (!disposed) {
        notifyRender()
      }
    }
  }

  return {
    async init() {
      notifyRender()
      subscriptions.push(
        orcaApi.plugin.on('inbox.updated', (next) => {
          if (disposed) return
          applySnapshot(next)
        })
      )
      if (orcaApi.storage?.get) {
        try {
          const storedZones = parseCollapsedZonesPayload(
            await orcaApi.storage.get(STORAGE_KEY_COLLAPSED_ZONES)
          )
          if (!disposed && storedZones) {
            let changed = false
            if (!userTouchedZones.has('active') && typeof storedZones.active === 'boolean') {
              collapsedZones.active = storedZones.active
              changed = true
            }
            if (!userTouchedZones.has('completed') && typeof storedZones.completed === 'boolean') {
              collapsedZones.completed = storedZones.completed
              changed = true
            }
            if (changed) {
              writeLocalCollapsedZones(collapsedZones)
              notifyRender()
            }
          }
        } catch {
          // Ignore optional storage hydration errors.
        }
      }
      try {
        const initial = await orcaApi.plugin.request('inbox.getState')
        if (disposed) return
        applySnapshot(initial)
      } catch (err) {
        if (disposed) return
        loadError = toPanelError(err)
        notifyRender()
      }
    },

    renderHtml,
    refresh,

    /**
     * @param {'active' | 'completed'} zone
     */
    toggleZone(zone) {
      if (zone !== 'active' && zone !== 'completed') {
        return
      }
      userTouchedZones.add(zone)
      collapsedZones[zone] = !collapsedZones[zone]
      persistCollapsedZones()
      notifyRender()
    },

    /**
     * @param {'needs' | 'active' | 'completed'} zone
     */
    jumpToZone(zone) {
      isIntervalMenuOpen = false
      const count =
        zone === 'needs'
          ? (snapshot?.items?.length ?? 0)
          : zone === 'active'
            ? (snapshot?.activePipelines?.length ?? 0)
            : (snapshot?.completedPipelines?.length ?? 0)

      if (count <= 0) {
        const label =
          zone === 'needs' ? '待你拍板' : zone === 'active' ? '正在执行' : '已完成'
        actionNotice = {
          tone: 'neutral',
          message: `当前暂无「${label}」事项`
        }
        notifyRender()
        onScrollToZone(zone, { empty: true })
        return
      }

      if (actionNotice?.tone === 'neutral') {
        actionNotice = null
      }
      if ((zone === 'active' || zone === 'completed') && collapsedZones[zone]) {
        userTouchedZones.add(zone)
        collapsedZones[zone] = false
        persistCollapsedZones()
      }
      notifyRender()
      onScrollToZone(zone, { empty: false })
    },

    /**
     * @param {boolean} [forceOpen]
     */
    toggleIntervalMenu(forceOpen) {
      const next = typeof forceOpen === 'boolean' ? forceOpen : !isIntervalMenuOpen
      if (isIntervalMenuOpen === next) {
        return
      }
      isIntervalMenuOpen = next
      notifyRender()
    },

    /**
     * @param {number} seconds
     */
    async setPollInterval(seconds) {
      if (!POLL_INTERVAL_OPTIONS.includes(seconds)) {
        actionNotice = {
          tone: 'warning',
          message: `不支持的刷新间隔：${seconds}s`
        }
        notifyRender()
        return
      }
      isIntervalMenuOpen = false
      const prevSec = snapshot?.pollIntervalSeconds ?? 15
      if (snapshot && prevSec === seconds) {
        notifyRender()
        return
      }
      if (snapshot) {
        snapshot = { ...snapshot, pollIntervalSeconds: seconds }
      }
      if (actionNotice?.tone === 'neutral') {
        actionNotice = null
      }
      notifyRender()

      try {
        const res = await orcaApi.plugin.request('inbox.setPollInterval', {
          pollIntervalSeconds: seconds
        })
        if (disposed) return
        if (res?.snapshot) {
          applySnapshot(res.snapshot)
        }
      } catch (err) {
        if (disposed) return
        const parsed = toPanelError(err)
        if (parsed.code === 'unknown_method' && orcaApi.settings?.set) {
          try {
            await orcaApi.settings.set('pollIntervalSeconds', seconds)
            return
          } catch (setErr) {
            if (disposed) return
            if (snapshot) {
              snapshot = { ...snapshot, pollIntervalSeconds: prevSec }
            }
            actionNotice = { tone: 'warning', message: toPanelError(setErr).message }
            notifyRender()
            return
          }
        }
        if (snapshot) {
          snapshot = { ...snapshot, pollIntervalSeconds: prevSec }
        }
        actionNotice = { tone: 'warning', message: parsed.message }
        notifyRender()
      }
    },

    /**
     * @param {string} cardKey
     * @param {string} nodeId
     */
    selectNode(cardKey, nodeId) {
      if (!snapshot) {
        return
      }
      /** @type {'needs' | 'active' | 'completed'} */
      let zone = 'active'
      /** @type {readonly RelayNode[]} */
      let chain = []
      /** @type {InboxItem | null} */
      let approvalItem = null
      if (cardKey.startsWith('needs:')) {
        zone = 'needs'
        const uid = cardKey.slice('needs:'.length)
        const item = snapshot.items.find((it) => it.uid === uid) ?? null
        approvalItem = item
        chain = item ? ensureNeedsYouChain(item) : []
      } else if (cardKey.startsWith('active:')) {
        zone = 'active'
        const pKey = cardKey.slice('active:'.length)
        chain = snapshot.activePipelines.find((p) => p.pipelineKey === pKey)?.relayChain ?? []
      } else if (cardKey.startsWith('completed:')) {
        zone = 'completed'
        const pKey = cardKey.slice('completed:'.length)
        chain = (snapshot.completedPipelines ?? []).find((p) => p.pipelineKey === pKey)?.relayChain ?? []
      }

      const { selectedNode } = resolveSelectedNode(zone, cardKey, chain, approvalItem)
      if (selectedNode && selectedNode.nodeId === nodeId) {
        selectedNodeByCardKey[cardKey] = null
      } else {
        selectedNodeByCardKey[cardKey] = nodeId
      }
      notifyRender()
    },

    /**
     * Updates draft text in state without forcing a full DOM replacement on every keystroke
     * when `silentDom` is true.
     * @param {string} uid
     * @param {string} value
     * @param {{ silentDom?: boolean }} [opts]
     */
    setDraft(uid, value, opts) {
      draftsByUid[uid] = value
      if (!opts?.silentDom) {
        notifyRender()
      }
    },

    /**
     * @param {string} uid
     * @returns {boolean}
     */
    canSubmitUid(uid) {
      if (inFlightSubmitUids.has(uid) || submittingByUid[uid]) {
        return false
      }
      const item = snapshot?.items.find((it) => it.uid === uid)
      if (!item) {
        return false
      }
      const draft = (draftsByUid[uid] ?? '').trim()
      return hasAnySelectedOption(item) || draft.length > 0
    },

    /**
     * @param {string} uid
     * @param {number} qIdx
     * @param {string} label
     * @param {boolean} checked
     */
    toggleMultiOption(uid, qIdx, label, checked) {
      const itemSel = { ...(selectionsByUid[uid] ?? {}) }
      const current = itemSel[qIdx] ?? []
      itemSel[qIdx] = checked
        ? current.includes(label)
          ? current
          : [...current, label]
        : current.filter((l) => l !== label)
      selectionsByUid[uid] = itemSel
      notifyRender()
    },

    /**
     * @param {string} uid
     * @param {number} qIdx
     * @param {number} optIdx
     * @param {boolean} checked
     */
    toggleMultiOptionByIndex(uid, qIdx, optIdx, checked) {
      const item = snapshot?.items.find((it) => it.uid === uid)
      const label = item?.questions[qIdx]?.options[optIdx]?.label
      if (label) {
        this.toggleMultiOption(uid, qIdx, label, checked)
      }
    },

    /**
     * @param {string} uid
     * @param {number} qIdx
     * @param {number} optIdx
     */
    selectSingleOptionByIndex(uid, qIdx, optIdx) {
      const item = snapshot?.items.find((it) => it.uid === uid)
      const label = item?.questions[qIdx]?.options[optIdx]?.label
      if (!label) return
      const itemSel = { ...(selectionsByUid[uid] ?? {}) }
      const current = itemSel[qIdx] ?? []
      itemSel[qIdx] = current[0] === label ? [] : [label]
      selectionsByUid[uid] = itemSel
      notifyRender()
    },

    /**
     * @param {string} uid
     * @param {number} optIdx
     */
    async quickReplyByIndex(uid, optIdx) {
      const item = snapshot?.items.find((it) => it.uid === uid)
      const q = item?.questions[0]
      const opt = q?.options[optIdx]
      if (!item || !q || !opt) {
        return
      }
      await submitCard(
        item,
        [{ prompt: q.prompt, selectedLabels: [opt.label] }],
        draftsByUid[uid] ?? ''
      )
    },

    /**
     * @param {string} uid
     * @param {string} [overrideDraft]
     */
    async submitSelectedOrDraft(uid, overrideDraft) {
      const item = snapshot?.items.find((it) => it.uid === uid)
      if (!item) {
        return
      }
      if (overrideDraft !== undefined) {
        draftsByUid[uid] = overrideDraft
      }
      const answers = buildAnswersFromSelections(item)
      await submitCard(item, answers, draftsByUid[uid] ?? '')
    },

    /**
     * @param {string} botId
     * @param {string} chatId
     */
    async openChat(botId, chatId) {
      actionNotice = null
      try {
        await orcaApi.plugin.request('inbox.openChat', { botId, chatId })
      } catch (err) {
        actionNotice = { tone: 'warning', message: toPanelError(err).message }
        notifyRender()
      }
    },

    /**
     * @param {FocusWorkerInput} input
     */
    async focusWorker(input) {
      actionNotice = null
      try {
        await orcaApi.plugin.request('inbox.focusWorker', input)
      } catch (err) {
        actionNotice = { tone: 'warning', message: toPanelError(err).message }
        notifyRender()
      }
    },

    /**
     * @param {string} rawUrl
     */
    async openExternal(rawUrl) {
      const safeUrl = sanitizeExternalUrl(rawUrl)
      if (!safeUrl) {
        actionNotice = {
          tone: 'warning',
          message: '已拦截不安全的外部链接协议，仅允许 http/https 链接。'
        }
        notifyRender()
        return
      }
      actionNotice = null
      try {
        if (!orcaApi.shell?.openExternal) {
          throw new Error('当前宿主环境不支持打开外部浏览器链接。')
        }
        const res = await orcaApi.shell.openExternal(safeUrl)
        if (!res.opened && res.reason === 'consent-unavailable') {
          actionNotice = {
            tone: 'warning',
            message: '当前窗口无法确认外链授权，请在桌面窗口激活后重试。'
          }
          notifyRender()
        }
      } catch (err) {
        actionNotice = { tone: 'warning', message: toPanelError(err).message }
        notifyRender()
      }
    },

    getState() {
      return {
        snapshot,
        loadError,
        isRefreshing,
        actionNotice,
        isIntervalMenuOpen,
        collapsedZones: { ...collapsedZones },
        avatarsByBotId: { ...avatarsByBotId },
        draftsByUid: { ...draftsByUid },
        selectionsByUid: { ...selectionsByUid },
        selectedNodeByCardKey: { ...selectedNodeByCardKey }
      }
    },

    dispose() {
      disposed = true
      while (subscriptions.length > 0) {
        const sub = subscriptions.pop()
        try {
          sub?.dispose()
        } catch {
          // ignore
        }
      }
    }
  }
}
