export const PANEL_ID = 'needs-you-inbox'
export const STATUS_BAR_ITEM_ID = 'needs-you-count'
export const COMMAND_OPEN_INBOX = 'needsYouInbox.open'
export const COMMAND_REFRESH_INBOX = 'needsYouInbox.refresh'

export const STORAGE_KEY_NOTIFIED = 'inbox.notifiedKeys.v1'
export const STORAGE_KEY_REPLIED = 'inbox.repliedSnapshots.v1'
export const STORAGE_KEY_CACHED = 'inbox.cachedSnapshot.v1'

export const PENDING_ACK_TTL_MS = 120_000
export const MAX_NOTIFIED_KEYS = 500
export const MAX_REPLIED_SNAPSHOTS = 100
export const MAX_COMPLETED_SUBMISSIONS = 100
export const MAX_CACHED_CONTEXT_CHARS = 4096

export const DEFAULT_POLL_INTERVAL_SECONDS = 15
export const VALID_POLL_INTERVALS = [10, 15, 30, 60] as const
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

export type InboxItem = {
  uid: string
  number: number
  botId: string
  botName: string
  chatId: string
  title: string
  context: string
  questions: InboxQuestion[]
  externalLinks: InboxExternalLink[]
  version: number
  askEventId: string
  askedAt: number
  updatedAt: number
  staleReplyWarning?: string | null
}

export type InboxSnapshot = {
  items: InboxItem[]
  lastSyncedAt: number | null
  pollError: string | null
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
}

export type OpenChatResult = {
  ok: true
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
  }
  interface PluginPanelEvents {
    'inbox.updated': InboxSnapshot
  }
}
