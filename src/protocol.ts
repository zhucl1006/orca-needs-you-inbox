export const PANEL_ID = 'needs-you-inbox'
export const STATUS_BAR_ITEM_ID = 'needs-you-count'
export const COMMAND_OPEN_INBOX = 'needsYouInbox.open'
export const COMMAND_REFRESH_INBOX = 'needsYouInbox.refresh'

export const STORAGE_KEY_NOTIFIED = 'inbox.notifiedKeys.v1'
export const STORAGE_KEY_REPLIED = 'inbox.repliedSnapshots.v1'
export const STORAGE_KEY_CACHED = 'inbox.cachedSnapshot.v1'
export const STORAGE_KEY_COLLAPSED_ZONES = 'inbox.collapsedZones.v1'
export const STORAGE_KEY_TOKEN_CACHE = 'inbox.tokenSummaryCache.v1'
export const MAX_TOKEN_CACHE_SESSIONS = 300

export const PENDING_ACK_TTL_MS = 120_000
export const MAX_NOTIFIED_KEYS = 500
export const MAX_REPLIED_SNAPSHOTS = 100
export const MAX_COMPLETED_SUBMISSIONS = 100
export const MAX_CACHED_CONTEXT_CHARS = 4096
export const MAX_CACHED_PIPELINES = 50
export const MAX_COMPLETED_PIPELINES = 20
export const COMPLETED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_NODE_MARKDOWN_CHARS = 3000
export const MAX_HANDOFF_SUMMARY_CHARS = 160
export const MAX_WORKER_TASK_SUMMARY_CHARS = 120
export const MAX_BRANCH_CHARS = 80
export const MAX_DISPLAY_NAME_CHARS = 32

export const DEFAULT_POLL_INTERVAL_SECONDS = 15
export const VALID_POLL_INTERVALS = [5, 10, 15, 30, 60] as const
export type PollIntervalSeconds = (typeof VALID_POLL_INTERVALS)[number]
export const DEFAULT_NOTIFICATIONS_ENABLED = true

export type InboxOption = {
  label: string
  detail?: string
}

export type InboxQuestion = {
  prompt: string
  options: InboxOption[]
  recommended?: number
  multi?: boolean
}

export type InboxExternalLinkKind = 'pr' | 'issue' | 'notion' | 'url'

export type InboxExternalLink = {
  label: string
  url: string
  kind: InboxExternalLinkKind
}

export type RelayNodeRoleKind = 'owner' | 'bot' | 'automation' | 'system'
export type PipelineTriggerKind = 'owner' | 'automation' | 'system'
export type RelayNodeVisualState =
  | 'completed'
  | 'working'
  | 'waiting'
  | 'waiting_owner'
  | 'canceled'

export type RelayNodeItemStatus =
  | 'needs_you'
  | 'in_progress'
  | 'waiting'
  | 'done'
  | 'canceled'

export type BotServerInfo = {
  name: string
  on: string
}

export type RelayNode = {
  nodeId: string
  roleKind: RelayNodeRoleKind
  botId: string | null
  displayName: string
  server?: BotServerInfo
  visualState: RelayNodeVisualState
  round: number
  chatId: string | null
  isHomeChat?: boolean
  chatAvailable: boolean
  handedOffAt: number | null
  handoffSummary: string | null
  links: InboxExternalLink[]
  assignmentSummary?: string | null
  outputMarkdown?: string | null
  waitingNote?: string | null
  workerPods?: WorkerPod[]
  itemNumber?: number | null
  itemStatus?: RelayNodeItemStatus | null
  delegatedFrom?: string | null
  delegatedTo?: string | null
  sharedSession?: boolean
  reusedSession?: boolean
  reusedItemLinksClaimed?: boolean
  postCloseOpenWindowCandidate?: boolean
  primaryPipelineKey?: string | null
  primaryTaskKey?: string | null
}

export type WorkerPodStatus =
  | 'running'
  | 'blocked'
  | 'waiting'
  | 'completed'
  | 'failed'
  | 'stopped'
export type WorkerWorkspaceKind = 'worktree' | 'folder-workspace'

export type WorkerPod = {
  podId: string
  status: WorkerPodStatus
  agentName: string
  branch: string | null
  taskSummary: string
  startedAt: number
  settledAt?: number | null
  dispatchRef?: string | null
  sessionId?: string | null
  terminalHandle: string | null
  worktreeId: string | null
  worktreeCleaned?: boolean
  coordinatorBotId?: string | null
  coordinatorChatId?: string | null
  coordinatorServer?: BotServerInfo
  coordinatorUnavailableReason?: 'home_chat' | 'chat_closed' | 'no_coordinator'
  workspaceKind: WorkerWorkspaceKind
  hostId: string
}

export type TokenHealthTone = 'healthy' | 'warning' | 'danger' | 'estimated' | 'unavailable'
export type TokenAlertCode = 'over_200k' | 'high_calls' | 'low_cache' | 'context_spike'
export type ModelTier = 'light' | 'standard' | 'heavy' | 'unknown'
export type TokenBillQuality = 'exact' | 'estimated' | 'unavailable'

export type PipelineTokenBadgeSummary = {
  pipelineKey: string
  tone: TokenHealthTone
  llmCalls: number
  totalInputTokens: number
  totalOutputTokens: number
  totalCacheReadTokens?: number | null
  peakContextTokens: number
  over200kCalls: number
  cacheHitRate: number | null
  spikeCount: number
  isEstimated: boolean
  alerts: TokenAlertCode[]
  peakNodeCalls?: number
  peakNodeLabel?: string | null
  callAlertTone?: 'healthy' | 'warning' | 'danger'
  warmLlmCalls?: number
  overallCacheHitRate?: number | null
  ttlCacheDropCount?: number
  hotCacheBreakCount?: number
  nodeSummaries?: TokenRelayNodeSummary[]
  reusedSessionCount?: number
  reusedPrimaryTaskKeys?: string[]
}

export type TokenCacheBreakCategory = 'ttl_expired' | 'hot_prefix_break'

export type TokenCacheBreakpoint = {
  nodeLabel: string
  stepLabel: string
  prevHitRatePct: number
  currHitRatePct: number
  coldInputTokens: number
  pauseSeconds: number | null
  reason: string
  category?: TokenCacheBreakCategory
  deltaMs?: number | null
}

export type TokenNodeOver200kSummary = {
  nodeLabel: string
  over200kCalls: number
  peakContextTokens: number
  isOver200k: boolean
  isEstimated: boolean
}

export type TokenContextSpike = {
  nodeLabel: string
  toolName: string
  argsSummary: string
  deltaTokens: number
  stepTokens: number
  timestampMs: number | null
}

export type TokenNodeModelSummary = {
  nodeLabel: string
  provider: string
  model: string
  tier: ModelTier
  llmCalls: number
  totalInputTokens: number
  totalOutputTokens: number
  cacheReadTokens?: number | null
  cacheHitRate?: number | null
  totalTokens?: number
  thinkingTokens: number | null
  thinkingRatioPct: number | null
  quality: TokenBillQuality
  sourceHint: string | null
  tierHint: string | null
  botKey?: string
  botDisplayName?: string
  nodeIds?: string[]
  rounds?: number[]
}

export type TokenRelayNodeSummary = {
  nodeId: string
  botId: string | null
  displayName: string
  round: number
  llmCalls: number
  totalInputTokens: number
  totalOutputTokens: number
  cacheReadTokens: number | null
  cacheHitRate: number | null
  totalTokens: number
  peakContextTokens: number
  over200kCalls: number
  quality: TokenBillQuality
  models: string[]
}

export type TokenBotModelBreakdown = {
  model: string
  provider: string
  tier: ModelTier
  scopeLabels?: string[]
  llmCalls: number
  totalInputTokens: number
  totalOutputTokens: number
  cacheReadTokens: number | null
  cacheHitRate: number | null
  totalTokens: number
  thinkingTokens: number | null
  thinkingRatioPct: number | null
  quality: TokenBillQuality
}

export type TokenBotSummary = {
  botKey: string
  botId: string | null
  displayName: string
  rounds: number[]
  nodeIds: string[]
  llmCalls: number
  totalInputTokens: number
  totalOutputTokens: number
  cacheReadTokens: number | null
  cacheHitRate: number | null
  totalTokens: number
  quality: TokenBillQuality
  models: TokenBotModelBreakdown[]
}

export type PipelineTokenDiagnosisDetail = {
  pipelineKey: string
  taskKey: string | null
  title: string
  badge: PipelineTokenBadgeSummary
  sources: string[]
  cacheHitCount: number
  totalSessionsCount: number
  degradedNodes: string[]
  nodeOver200kBreakdown?: TokenNodeOver200kSummary[]
  nodeCallsBreakdown: Array<{
    nodeLabel: string
    llmCalls: number
    peakSessionCalls?: number
    baselineLimit?: number
    isExperiential?: boolean
    tone?: 'healthy' | 'warning' | 'danger'
  }>
  cacheBreakpoints: TokenCacheBreakpoint[]
  spikes: TokenContextSpike[]
  nodeModels: TokenNodeModelSummary[]
  botSummaries?: TokenBotSummary[]
  relayNodeSummaries?: TokenRelayNodeSummary[]
  optimizationPrompt: string
  diagnosticRules?: AgentsMdGuardrailRule[]
}

export type AgentsMdRuleSource = 'diagnostic_alert'

export type AgentsMdGuardrailRule = {
  id: string
  title: string
  line: string
  reason: string
  source: AgentsMdRuleSource
  alertCode: TokenAlertCode | null
  evidenceTag?: string | null
}

export type RegisteredRepoOption = {
  repoId: string
  displayName: string
  repoPath: string
}

export type GetAgentsMdContextInput = {
  pipelineKey?: string | null
}

export type GetAgentsMdContextResult = {
  repos: RegisteredRepoOption[]
  inferredRepoId: string | null
  diagnosticRules: AgentsMdGuardrailRule[]
}

export type CopyAgentsMdRulesInput = {
  repoId: string | null
  rules: AgentsMdGuardrailRule[]
  format?: 'markdown_rules' | 'merge_prompt'
}

export type CopyAgentsMdRulesResult = {
  ok: true
  copiedText: string
}

export type LaunchAgentsMdChatInput = {
  repoId: string
  rules: AgentsMdGuardrailRule[]
  pipelineKey?: string | null
}

export type LaunchAgentsMdChatResult = {
  ok: true
  agentId: string
  repoPath: string
  targetAgentsMdPath: string
  worktreeSelector: string | null
}

export type AgentsMdWriteRulePreviewItem = {
  id: string
  title: string
  line: string
  status: 'to_add' | 'skipped_duplicate'
  matchedExistingLine: string | null
}

export type AgentsMdGitDirtyStatus = {
  isGitRepo: boolean
  repoDirty: boolean
  agentsMdDirty: boolean
  dirtyFilesCount: number
  agentsMdStatusCode: string | null
  warningMessage: string | null
}

export type AgentsMdWriteBlockReason =
  | 'missing_section_4'
  | 'exceeds_max_guardrails'
  | 'exceeds_max_lines'
  | 'no_new_rules'

export type PreviewAgentsMdWriteInput = {
  repoId: string
  rules: AgentsMdGuardrailRule[]
}

export type PreviewAgentsMdWriteResult = {
  repoId: string
  displayName: string
  repoPath: string
  targetAgentsMdPath: string
  fileExists: boolean
  mode: 'initialize_skeleton' | 'insert_section_4' | 'blocked' | 'noop_all_duplicates'
  canDirectWrite: boolean
  blockReason: AgentsMdWriteBlockReason | null
  blockMessage: string | null
  baseSha256: string | null
  beforeLineCount: number
  afterLineCount: number
  maxLinesLimit: number
  beforeGuardrailCount: number
  afterGuardrailCount: number
  maxGuardrailsLimit: number
  dirtyStatus: AgentsMdGitDirtyStatus
  items: AgentsMdWriteRulePreviewItem[]
  diffPreview: string
  proposedContent: string
}

export type ApplyAgentsMdWriteInput = {
  repoId: string
  rules: AgentsMdGuardrailRule[]
  expectedBaseSha256: string | null
  acknowledgeDirty: boolean
}

export type ApplyAgentsMdWriteResult = {
  ok: true
  targetAgentsMdPath: string
  addedCount: number
  skippedDuplicateCount: number
  afterLineCount: number
  afterGuardrailCount: number
  mode: 'initialize_skeleton' | 'insert_section_4'
}

export type ActivePipelineStatus = 'working' | 'worker_running' | 'in_progress' | 'waiting'

export type ActivePipelineItem = {
  pipelineKey: string
  taskKey: string | null
  title: string
  status: ActivePipelineStatus
  currentBotId: string
  currentBotName: string
  server?: BotServerInfo
  currentChatId: string | null
  itemNumber: number | null
  relayChain: RelayNode[]
  workerPods: WorkerPod[]
  waitingNote: string | null
  externalLinks: InboxExternalLink[]
  updatedAt: number
  triggerKind?: PipelineTriggerKind
  tokenBadge?: PipelineTokenBadgeSummary | null
}

export type CompletedPipelineStatus = 'done' | 'canceled'

export type CompletedPipelineItem = {
  pipelineKey: string
  taskKey: string | null
  title: string
  status: CompletedPipelineStatus
  currentBotId: string
  currentBotName: string
  server?: BotServerInfo
  currentChatId: string | null
  itemNumber: number | null
  relayChain: RelayNode[]
  closeNote: string | null
  externalLinks: InboxExternalLink[]
  completedAt: number
  updatedAt: number
  triggerKind?: PipelineTriggerKind
  tokenBadge?: PipelineTokenBadgeSummary | null
}

export type InboxItem = {
  uid: string
  number: number
  botId: string
  botName: string
  server?: BotServerInfo
  chatId: string
  isHomeChat?: boolean
  title: string
  context: string
  questions: InboxQuestion[]
  externalLinks: InboxExternalLink[]
  version: number
  askEventId: string
  askedAt: number
  updatedAt: number
  staleReplyWarning?: string | null
  taskKey?: string | null
  pipelineKey?: string | null
  triggerKind?: PipelineTriggerKind
  relayChain?: RelayNode[]
  workerPods?: WorkerPod[]
  tokenBadge?: PipelineTokenBadgeSummary | null
}

export type InboxSnapshot = {
  items: InboxItem[]
  activePipelines: ActivePipelineItem[]
  completedPipelines?: CompletedPipelineItem[]
  lastSyncedAt: number | null
  pollError: string | null
  partialWarnings: string[]
  pollIntervalSeconds: number
  notificationsEnabled: boolean
}

export type SubmitAnswer = {
  prompt: string
  selectedLabels: string[]
}

export type SubmitReplyInput = {
  uid: string
  itemNumber: number
  botId: string
  chatId: string
  environment?: string | null
  expectedVersion: number
  expectedAskEventId: string
  submissionId: string
  answers: SubmitAnswer[]
  customText?: string
}

export type SubmitReplyResult = {
  ok: true
  snapshot: InboxSnapshot
  reconciled?: boolean
  notice?: string
}

export type OpenChatInput = {
  botId: string
  chatId: string
  environment?: string | null
}

export type OpenChatResult = {
  ok: true
}

export type FocusWorkerInput = {
  podId?: string | null
  agentName?: string | null
  terminalHandle?: string | null
  worktreeId?: string | null
  workspaceKind?: WorkerWorkspaceKind
}

export type FocusWorkerResult = {
  ok: true
  method: 'terminal' | 'worktree'
}

export type GetBotAvatarsInput = {
  botIds?: string[]
}

export type GetBotAvatarsResult = {
  avatars: Record<string, string>
}

export type SetPollIntervalInput = {
  pollIntervalSeconds: number
}

export type SetPollIntervalResult = {
  ok: true
  pollIntervalSeconds: number
  snapshot: InboxSnapshot
}

export type GetTokenDiagnosisInput = {
  pipelineKey: string
}

export type CopyDiagnosticPromptInput = {
  pipelineKey: string
  text?: string
}

export type CopyDiagnosticPromptResult = {
  ok: true
}

export type LaunchOptimizationChatInput = {
  pipelineKey: string
}

export type LaunchOptimizationChatResult = {
  ok: true
  agentId: string
  worktreeSelector: string | null
}

export type InboxErrorCode =
  | 'conflict'
  | 'invalid_params'
  | 'timeout'
  | 'unavailable'
  | 'action_failed'

export type RepliedSnapshot = {
  version: number
  askEventId: string
  repliedAt: number
  summary: string
}

export type NotifiedKeysMap = Record<string, number>
export type RepliedSnapshotsMap = Record<string, RepliedSnapshot>

export type StatusBarState = {
  id: string
  text: string
  icon: 'bell' | 'warning'
  tone: 'neutral' | 'warning' | 'danger'
  tooltip: string
}

export class InboxRpcError extends Error {
  readonly code: InboxErrorCode

  constructor(code: InboxErrorCode, message: string) {
    super(message)
    this.name = 'InboxRpcError'
    this.code = code
  }
}

declare module 'orca' {
  interface PluginRequests {
    'inbox.getState': { output: InboxSnapshot }
    'inbox.refresh': { output: InboxSnapshot }
    'inbox.submitReply': { input: SubmitReplyInput; output: SubmitReplyResult }
    'inbox.openChat': { input: OpenChatInput; output: OpenChatResult }
    'inbox.focusWorker': { input: FocusWorkerInput; output: FocusWorkerResult }
    'inbox.getBotAvatars': { input: GetBotAvatarsInput | undefined; output: GetBotAvatarsResult }
    'inbox.setPollInterval': { input: SetPollIntervalInput; output: SetPollIntervalResult }
    'inbox.getTokenDiagnosis': { input: GetTokenDiagnosisInput; output: PipelineTokenDiagnosisDetail }
    'inbox.copyDiagnosticPrompt': {
      input: CopyDiagnosticPromptInput
      output: CopyDiagnosticPromptResult
    }
    'inbox.launchOptimizationChat': {
      input: LaunchOptimizationChatInput
      output: LaunchOptimizationChatResult
    }
    'inbox.getAgentsMdContext': {
      input: GetAgentsMdContextInput | undefined
      output: GetAgentsMdContextResult
    }
    'inbox.copyAgentsMdRules': {
      input: CopyAgentsMdRulesInput
      output: CopyAgentsMdRulesResult
    }
    'inbox.launchAgentsMdChat': {
      input: LaunchAgentsMdChatInput
      output: LaunchAgentsMdChatResult
    }
    'inbox.previewAgentsMdWrite': {
      input: PreviewAgentsMdWriteInput
      output: PreviewAgentsMdWriteResult
    }
    'inbox.applyAgentsMdWrite': {
      input: ApplyAgentsMdWriteInput
      output: ApplyAgentsMdWriteResult
    }
  }
  interface PluginPanelEvents {
    'inbox.updated': InboxSnapshot
  }
}
