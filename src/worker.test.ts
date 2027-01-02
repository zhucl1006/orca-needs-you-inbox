import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { OrcaWorkerApi } from 'orca/worker'
import { afterEach, assert, beforeEach, describe, mockHost, mountWorker, test } from 'orca/testing'
import * as cliModule from './cli.ts'
import { createNodeCliRunner, runOrcaJson, type CliRunner } from './cli.ts'
import {
  aggregateDualZoneState,
  aggregateThreeZoneState,
  annotateSharedSessionsAcrossPipelines,
  areTaskKeysSuffixCompatible,
  buildItemContext,
  buildRelayChain,
  classifyLinkKind,
  computeStatusBarState,
  doRepoIdentitiesConflict,
  ensureSafeInboxSnapshot,
  extractBranchTaskKey,
  extractCanonicalBusinessUrlKey,
  extractCanonicalBusinessUrlKeys,
  extractExternalLinks,
  extractFullTaskKeyNamespaceSlug,
  extractOrchestrationRecords,
  extractRepoIdentityKeys,
  extractTaskKey,
  hasForeignTaskReferenceOnly,
  isPreservedPipelineSupersededByUpperNeeds,
  isStaticWaitingPipeline,
  mapAskEventQuestions,
  mapDecisionsToQuestions,
  mapRawItemToInboxItem,
  mergeQuestionDetails,
  normalizeBotServer,
  normalizeEnvironmentSelector,
  normalizeLocalWorktrees,
  parsePipelineKeyDisambiguator,
  parseSettings,
  parseTitleBotPrefix,
  pickCanonicalTaskKey,
  pruneNotifiedKeys,
  sanitizeExternalUrl,
  sanitizeJsonValue,
  truncateSnapshotForCache,
  withEnvironmentArgs,
  getBotScopeKey,
  type RawBotChat,
  type RawBotSummary,
  type RawWorktreeEntry
} from './domain.ts'
import {
  COMMAND_OPEN_INBOX,
  COMMAND_REFRESH_INBOX,
  COMPLETED_RETENTION_MS,
  InboxRpcError,
  MAX_COMPLETED_PIPELINES,
  PENDING_ACK_TTL_MS,
  STORAGE_KEY_CACHED,
  STORAGE_KEY_NOTIFIED,
  STORAGE_KEY_REPLIED,
  STORAGE_KEY_TOKEN_CACHE,
  type ActivePipelineItem,
  type InboxItem,
  type InboxSnapshot,
  type NotifiedKeysMap,
  type SubmitReplyInput
} from './protocol.ts'
import {
  classifyModelTier,
  createTokenDiagnosticsEngine,
  normalizeSessionModelField,
  parseAntigravityGenMetadataBlob,
  parseAntigravityMetadataBlob,
  parseAntigravityTranscriptJsonl,
  parseClaudeJsonlContent,
  parseCodexJsonlContent,
  sanitizeToolArgsForPrompt,
  type TokenSummaryCacheEntry
} from './token-diagnostics.ts'
import * as workerModule from './worker.ts'

type RecordedExec = {
  args: readonly string[]
  timeoutMs: number
}

function createFakeRunner(
  handler: (args: readonly string[], options: { timeoutMs: number; signal?: AbortSignal }) => Promise<string> | string
): { runner: CliRunner; calls: RecordedExec[] } {
  const calls: RecordedExec[] = []
  return {
    calls,
    runner: {
      async exec(args, options) {
        calls.push({ args, timeoutMs: options.timeoutMs })
        const stdout = await handler(args, options)
        return { stdout, stderr: '' }
      }
    }
  }
}

function okJson(result: unknown): string {
  return JSON.stringify({ ok: true, result })
}

function errJson(code: string, message: string): string {
  return JSON.stringify({ ok: false, error: { code, message } })
}

function makeRawItem(overrides: Record<string, unknown> = {}) {
  const uid = (overrides.uid as string) ?? 'uid-1'
  const number = (overrides.number as number) ?? 10
  return {
    uid,
    number,
    title: `Demo task #${number}`,
    description: 'Fallback description',
    status: 'needs_you',
    chat: { id: `00000000-0000-4000-8000-0000000000${number}`, kind: 'home', title: 'Home' },
    question: {
      eventId: 'ev-1',
      gist: 'Need approval',
      text: 'Choose next action',
      decisions: [
        {
          question: 'Deploy target?',
          multi: false,
          replies: [
            { label: 'Staging', detail: 'Safe preview', recommended: true },
            { label: 'Hold', detail: 'Wait for review', recommended: false }
          ]
        }
      ]
    },
    links: [{ kind: 'pr', ref: 'example/repo#7', pr: { number: 7, url: 'https://github.com/example/repo/pull/7', title: 'Demo PR' } }],
    version: 1,
    lastEventId: 'ev-1',
    lastActivityAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides
  }
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}

async function waitForInitialSync(
  worker: { request: (method: string, params?: unknown) => Promise<unknown> },
  timeoutMs = 2_000
): Promise<InboxSnapshot> {
  const deadline = Date.now() + timeoutMs
  let snap = (await worker.request('inbox.getState')) as InboxSnapshot
  while (snap.lastSyncedAt === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15))
    snap = (await worker.request('inbox.getState')) as InboxSnapshot
  }
  return snap
}

describe('worker & domain behavior', () => {
  afterEach(() => {
    workerModule.deactivate()
    workerModule.setWorkerTestDeps(undefined)
  })

  beforeEach(() => {
    workerModule.setWorkerTestDeps(undefined)
  })

  test('domain sanitization and question mapping distinguish boolean vs 0-based recommended', () => {
    assert.equal(sanitizeExternalUrl('https://github.com/example/repo/pull/1'), 'https://github.com/example/repo/pull/1')
    assert.equal(sanitizeExternalUrl('http://localhost:3000/docs'), 'http://localhost:3000/docs')
    assert.equal(sanitizeExternalUrl('javascript:alert(1)'), null)
    assert.equal(sanitizeExternalUrl('file:///etc/passwd'), null)
    assert.equal(sanitizeExternalUrl('data:text/html,<script>1</script>'), null)

    assert.equal(classifyLinkKind('https://www.notion.so/team/doc-123'), 'notion')
    assert.equal(classifyLinkKind('https://github.com/org/repo/pull/9'), 'pr')
    assert.equal(classifyLinkKind('https://github.com/org/repo/issues/4'), 'issue')

    const fromDecisions = mapDecisionsToQuestions([
      {
        question: 'Q1',
        replies: [
          { label: 'Opt A', recommended: false },
          { label: 'Opt B', recommended: true }
        ]
      }
    ])
    assert.equal(fromDecisions[0].recommended, 1)

    const fromShow = mapAskEventQuestions([
      {
        prompt: 'Q2',
        recommended: 0,
        options: [{ label: 'First' }, { label: 'Second' }]
      }
    ])
    assert.equal(fromShow[0].recommended, 0)

    // Skipped empty/whitespace labels must not shift recommendedIndex
    const withEmptyReplies = mapDecisionsToQuestions([
      {
        question: 'Choose target',
        replies: [
          { label: '' },
          { label: '   ' },
          { label: 'Canary', recommended: true },
          { label: 'Full rollout', recommended: false }
        ]
      }
    ])
    assert.deepEqual(
      withEmptyReplies[0].options.map((o) => o.label),
      ['Canary', 'Full rollout']
    )
    assert.equal(withEmptyReplies[0].recommended, 0)

    // mergeQuestionDetails preserves multi: true from showQ when item list omits multi
    const mergedMulti = mergeQuestionDetails(
      mapDecisionsToQuestions([
        {
          question: 'Select checks',
          replies: [{ label: 'Lint' }, { label: 'Unit' }]
        }
      ]),
      mapAskEventQuestions([
        {
          prompt: 'Select checks',
          multi: true,
          options: [
            { label: 'Lint', detail: 'Run linter' },
            { label: 'Unit', detail: 'Run tests' }
          ]
        }
      ])
    )
    assert.equal(mergedMulti[0].multi, true)
    assert.equal(mergedMulti[0].options[0].detail, 'Run linter')

    const mappedItemWithShowMulti = mapRawItemToInboxItem(
      makeRawItem({
        question: {
          eventId: 'ev-m',
          text: 'Pick',
          decisions: [{ question: 'Gates', replies: [{ label: 'A' }, { label: 'B' }] }]
        }
      }),
      { id: 'bot-1', name: 'qa-bot' },
      {
        item: null,
        events: [
          {
            id: 'ev-m',
            kind: 'commented',
            data: {
              ask: {
                questions: [{ prompt: 'Gates', multi: true, options: [{ label: 'A' }, { label: 'B' }] }]
              }
            }
          }
        ]
      }
    )
    assert.equal(mappedItemWithShowMulti?.questions[0].multi, true)

    // extractExternalLinks strips trailing full-width CJK punctuation & backticks while enforcing http/https
    const extracted = extractExternalLinks(undefined, [
      '请核查（https://github.com/example/repo/pull/18）。详见 `https://github.com/example/repo/issues/9`、' +
        '【https://www.notion.so/team/spec-1】，《https://example.com/guide》；' +
        '备选：https://example.com/a？以及 https://example.com/b！还有 https://example.com/c：javascript:alert(1)'
    ])
    assert.deepEqual(
      extracted.map((l) => l.url),
      [
        'https://github.com/example/repo/pull/18',
        'https://github.com/example/repo/issues/9',
        'https://www.notion.so/team/spec-1',
        'https://example.com/guide',
        'https://example.com/a',
        'https://example.com/b',
        'https://example.com/c'
      ]
    )
  })

  test('AC-01: aggregates across bots including paused, paginates, caches item show, and updates statusBar tones', async () => {
    let currentItemsBot1 = [
      makeRawItem({ uid: 'u1', number: 1, updatedAt: 1000 }),
      makeRawItem({ uid: 'u2', number: 2, updatedAt: 3000 })
    ]
    let currentItemsBot2 = [makeRawItem({ uid: 'u3', number: 3, updatedAt: 2000 })]

    const { runner, calls } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({
          bots: [
            { id: 'bot-1', name: 'builder-bot', paused: false },
            { id: 'bot-2', name: 'paused-bot', paused: true }
          ]
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botId = args[args.indexOf('--bot') + 1]
        const cursorIdx = args.indexOf('--cursor')
        const cursor = cursorIdx >= 0 ? args[cursorIdx + 1] : null
        if (botId === 'bot-1') {
          if (!cursor) {
            return okJson({
              items: currentItemsBot1.slice(0, 1),
              nextCursor: currentItemsBot1.length > 1 ? 'page-2' : null
            })
          }
          return okJson({ items: currentItemsBot1.slice(1), nextCursor: null })
        }
        return okJson({ items: currentItemsBot2, nextCursor: null })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const num = Number(args[3])
        const found = [...currentItemsBot1, ...currentItemsBot2].find((i) => i.number === num)
        return okJson({
          item: found,
          events: [
            {
              id: 'ev-1',
              kind: 'commented',
              at: 1_700_000_000_000,
              data: { ask: { context: `Context for #${num}`, questions: [] } }
            }
          ]
        })
      }
      throw new Error(`Unexpected CLI args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => 1_700_000_010_000 })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    await flushAsync()

    // Verify `--status needs-you,in-progress,waiting,done,canceled` CLI flag and paused bot inclusion
    assert.ok(
      calls.some(
        (c) =>
          c.args.includes('--bot') &&
          c.args.includes('bot-2') &&
          c.args.includes('needs-you,in-progress,waiting,done,canceled')
      )
    )

    const state = await worker.request('inbox.getState')
    assert.equal(state.items.length, 3)
    // Sorted updatedAt DESC: u2 (3000), u3 (2000), u1 (1000)
    assert.deepEqual(
      state.items.map((i) => i.uid),
      ['u2', 'u3', 'u1']
    )
    assert.equal(state.items[0].context, 'Context for #2\n\nChoose next action')

    const statusCalls1 = host.callsOf('statusBar.update') as Array<{
      text: string
      tone: string
      tooltip: string
    }>
    const lastStatus1 = statusCalls1[statusCalls1.length - 1]
    assert.equal(lastStatus1.text, 'Needs You: 3')
    assert.equal(lastStatus1.tone, 'warning')
    assert.match(lastStatus1.tooltip, /builder-bot/)
    assert.match(lastStatus1.tooltip, /paused-bot/)

    // Second poll: steady state must perform 0 `bot item show` calls
    const showCountBefore = calls.filter((c) => c.args[2] === 'show').length
    await worker.request('inbox.refresh')
    const showCountAfter = calls.filter((c) => c.args[2] === 'show').length
    assert.equal(showCountAfter, showCountBefore)

    // >= 5 items -> danger tone
    currentItemsBot1 = [
      makeRawItem({ uid: 'u1', number: 1, updatedAt: 1000 }),
      makeRawItem({ uid: 'u2', number: 2, updatedAt: 2000 }),
      makeRawItem({ uid: 'u4', number: 4, updatedAt: 4000 }),
      makeRawItem({ uid: 'u5', number: 5, updatedAt: 5000 })
    ]
    await worker.request('inbox.refresh')
    const statusCalls5 = host.callsOf('statusBar.update') as Array<{ text: string; tone: string }>
    assert.equal(statusCalls5[statusCalls5.length - 1].text, 'Needs You: 5')
    assert.equal(statusCalls5[statusCalls5.length - 1].tone, 'danger')

    // 0 items -> neutral "Needs You: 0"
    currentItemsBot1 = []
    currentItemsBot2 = []
    await worker.request('inbox.refresh')
    const statusCalls0 = host.callsOf('statusBar.update') as Array<{ text: string; tone: string }>
    assert.equal(statusCalls0[statusCalls0.length - 1].text, 'Needs You: 0')
    assert.equal(statusCalls0[statusCalls0.length - 1].tone, 'neutral')

    assert.deepEqual(worker.refusals, [])
    await worker.deactivate()
  })

  test('AC-01: partial bot failure retains healthy bot items and marks pollError + statusBar (!)', async () => {
    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({
          bots: [
            { id: 'bot-ok', name: 'ok-bot', paused: false },
            { id: 'bot-bad', name: 'bad-bot', paused: false }
          ]
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botId = args[args.indexOf('--bot') + 1]
        if (botId === 'bot-bad') {
          throw new InboxRpcError('timeout', '调用 orca CLI 超时或已取消。')
        }
        return okJson({ items: [makeRawItem({ uid: 'u-ok', number: 11 })], nextCursor: null })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        return okJson({ item: makeRawItem({ uid: 'u-ok', number: 11 }), events: [] })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => 1_700_000_020_000 })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    await flushAsync()

    const state = await worker.request('inbox.getState')
    assert.equal(state.items.length, 1)
    assert.equal(state.items[0].uid, 'u-ok')
    assert.ok(state.pollError)
    assert.match(state.pollError, /bad-bot/)

    const statusCalls = host.callsOf('statusBar.update') as Array<{ text: string; tone: string; icon: string }>
    const last = statusCalls[statusCalls.length - 1]
    assert.equal(last.text, 'Needs You: 1 (!)')
    assert.equal(last.tone, 'danger')
    assert.equal(last.icon, 'warning')

    await worker.deactivate()
  })

  test('AC-02: notifications deduplicate across polls & restarts, re-notify on new askEventId, and respect settings', async () => {
    let currentAskEvent = 'ev-1'
    let currentVersion = 1
    let currentItems = [makeRawItem({ uid: 'u-n1', number: 21, version: currentVersion })]

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [{ id: 'bot-a', name: 'alpha-bot', paused: false }] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return okJson({
          items: currentItems.map((i) => ({
            ...i,
            version: currentVersion,
            question: { ...i.question, eventId: currentAskEvent }
          })),
          nextCursor: null
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        return okJson({
          item: currentItems[0],
          events: [{ id: currentAskEvent, kind: 'commented', at: 1_700_000_000_000, data: { ask: {} } }]
        })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => 1_700_000_030_000 })
    const host1 = mockHost({ settings: { pollIntervalSeconds: 15, notificationsEnabled: true } })
    const worker1 = await mountWorker(workerModule, { host: host1 })
    await flushAsync()

    assert.equal(host1.callsOf('notifications.show').length, 1)

    // Same askEventId on refresh -> no duplicate notification
    await worker1.request('inbox.refresh')
    assert.equal(host1.callsOf('notifications.show').length, 1)

    const savedStorage = host1.data().storage as Record<string, never>
    await worker1.deactivate()

    // Restart worker with persisted storage -> no duplicate notification
    const host2 = mockHost({
      storage: savedStorage,
      settings: { pollIntervalSeconds: 15, notificationsEnabled: true }
    })
    const worker2 = await mountWorker(workerModule, { host: host2 })
    await flushAsync()
    assert.equal(host2.callsOf('notifications.show').length, 0)

    // New askEventId on same uid -> triggers new notification
    currentAskEvent = 'ev-2'
    currentVersion = 2
    await worker2.request('inbox.refresh')
    assert.equal(host2.callsOf('notifications.show').length, 1)

    // Toggle notificationsEnabled = false -> new item must NOT notify
    await host2.respond('settings.get', { settings: { pollIntervalSeconds: 30, notificationsEnabled: false } })
    currentItems = [
      ...currentItems,
      makeRawItem({ uid: 'u-n2', number: 22, question: { eventId: 'ev-99', text: 'New', decisions: [] } })
    ]
    await worker2.request('inbox.refresh')
    assert.equal(host2.callsOf('notifications.show').length, 1)

    // LRU cap test on pruneNotifiedKeys
    const oversized: NotifiedKeysMap = {}
    for (let i = 0; i < 550; i++) {
      oversized[`uid-${i}:ev`] = i
    }
    const pruned = pruneNotifiedKeys(oversized)
    assert.equal(Object.keys(pruned).length, 500)
    assert.equal(pruned['uid-549:ev'], 549)
    assert.equal(pruned['uid-0:ev'], undefined)

    await worker2.deactivate()
  })

  test('AC-04: submits Owner message via agent send, handles Pending-Ack & 120s timeout, and self-heals agent_unknown', async () => {
    let nowMs = 1_700_000_100_000
    let itemInNeedsYou = true
    let itemVersion = 3
    let itemEventId = 'ev-3'
    let failFirstSendWithAgentUnknown = true
    const knownReceipts = new Set<string>()
    const sentMessages: Array<{ target: string; message: string; retryId: string | null }> = []
    const openedChats: string[] = []

    const { runner, calls } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [{ id: 'bot-1', name: 'release-bot', paused: false }] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return okJson({
          items: itemInNeedsYou
            ? [
                makeRawItem({
                  uid: 'u-ack',
                  number: 42,
                  version: itemVersion,
                  question: { eventId: itemEventId, text: 'Secret prompt should not log', decisions: [] }
                })
              ]
            : [],
          nextCursor: null
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        return okJson({
          item: makeRawItem({
            uid: 'u-ack',
            number: 42,
            status: itemInNeedsYou ? 'needs_you' : 'in_progress',
            version: itemVersion,
            question: { eventId: itemEventId, text: 'Secret prompt should not log', decisions: [] }
          }),
          events: [{ id: itemEventId, kind: 'commented', at: 1_700_000_000_000, data: { ask: {} } }]
        })
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const target = args[2]
        const message = args[3]
        const retryFlagIdx = args.indexOf('--retry-request')
        const retryId = retryFlagIdx >= 0 ? args[retryFlagIdx + 1] : null
        if (retryId !== null && !knownReceipts.has(retryId)) {
          return JSON.stringify({
            id: 'rpc-no-receipt',
            ok: false,
            error: {
              code: 'retry_not_replayable',
              message: `Mutation request ${retryId} has no receipt to replay; it may already have taken effect, so it was not run again.`,
              data: {
                requestId: retryId,
                reason: 'receipt_absent',
                effectsApplied: false
              }
            }
          })
        }
        if (failFirstSendWithAgentUnknown) {
          failFirstSendWithAgentUnknown = false
          return errJson('agent_unknown', 'Session is not loaded')
        }
        const requestId = retryId ?? `host-req-${sentMessages.length + 1}`
        knownReceipts.add(requestId)
        sentMessages.push({ target, message, retryId })
        return okJson({ accepted: true, requestId })
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        openedChats.push(args[3])
        return okJson({ opened: true })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => nowMs })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    await flushAsync()

    const submitInput: SubmitReplyInput = {
      uid: 'u-ack',
      itemNumber: 42,
      botId: 'bot-1',
      chatId: '00000000-0000-4000-8000-000000000042',
      expectedVersion: 3,
      expectedAskEventId: 'ev-3',
      submissionId: 'sub-fixed-123',
      answers: [{ prompt: 'Deploy?', selectedLabels: ['Staging'] }],
      customText: 'CONFIDENTIAL_CUSTOM_NOTE'
    }

    const res = await worker.request('inbox.submitReply', submitInput)
    assert.equal(res.ok, true)
    assert.equal(res.snapshot.items.length, 0)

    // Self-healed agent_unknown: chats open called, fresh send omits --retry-request
    assert.equal(openedChats.length, 1)
    assert.equal(sentMessages.length, 1)
    assert.equal(sentMessages[0].target, 'orca_session_id:00000000-0000-4000-8000-000000000042')
    assert.equal(sentMessages[0].retryId, null)
    assert.match(sentMessages[0].message, /\[Needs You Inbox — Owner 批复 \| Item #42 \(v3\)\]/)
    assert.match(sentMessages[0].message, /Staging/)
    assert.match(sentMessages[0].message, /CONFIDENTIAL_CUSTOM_NOTE/)

    // Verify no `bot item comment` or `bot item set` was ever executed
    assert.equal(
      calls.some((c) => c.args[0] === 'bot' && c.args[1] === 'item' && (c.args[2] === 'comment' || c.args[2] === 'set')),
      false
    )

    // Privacy: logs must not leak customText or question prompt
    for (const logLine of worker.logs) {
      assert.equal(logLine.includes('CONFIDENTIAL_CUSTOM_NOTE'), false)
      assert.equal(logLine.includes('Secret prompt should not log'), false)
    }

    // Pending-Ack < 120s: item remains hidden even though CLI still returns needs_you
    nowMs += 60_000
    const midPoll = await worker.request('inbox.refresh')
    assert.equal(midPoll.items.length, 0)

    // Pending-Ack >= 120s: item resurfaces with staleReplyWarning
    nowMs += PENDING_ACK_TTL_MS
    const stalePoll = await worker.request('inbox.refresh')
    assert.equal(stalePoll.items.length, 1)
    assert.ok(stalePoll.items[0].staleReplyWarning)
    assert.match(stalePoll.items[0].staleReplyWarning, /2 分钟前/)

    // When item changes version/askEventId, suppression & stale warning clear immediately
    itemVersion = 4
    itemEventId = 'ev-4'
    const newRound = await worker.request('inbox.refresh')
    assert.equal(newRound.items.length, 1)
    assert.equal(newRound.items[0].staleReplyWarning, null)

    // When item leaves needs_you, repliedSnapshots cleans up
    await worker.request('inbox.submitReply', {
      ...submitInput,
      expectedVersion: 4,
      expectedAskEventId: 'ev-4',
      submissionId: 'sub-fixed-456'
    })
    itemInNeedsYou = false
    await worker.request('inbox.refresh')
    const storageAfterClose = host.data().storage as Record<string, Record<string, unknown>>
    assert.deepEqual(storageAfterClose[STORAGE_KEY_REPLIED], {})

    await worker.deactivate()
  })

  test('AC-05: rejects empty input with invalid_params and rejects stale version/status with conflict without sending', async () => {
    let liveStatus = 'needs_you'
    let liveVersion = 2
    let sendCalls = 0

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [{ id: 'bot-1', name: 'release-bot', paused: false }] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return okJson({
          items: liveStatus === 'needs_you' ? [makeRawItem({ uid: 'u-c', number: 55, version: liveVersion })] : [],
          nextCursor: null
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        return okJson({
          item: makeRawItem({ uid: 'u-c', number: 55, status: liveStatus, version: liveVersion }),
          events: []
        })
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        sendCalls++
        return okJson({ accepted: true })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    await flushAsync()

    // Empty reply -> invalid_params
    await assert.rejects(
      () =>
        worker.request('inbox.submitReply', {
          uid: 'u-c',
          itemNumber: 55,
          botId: 'bot-1',
          chatId: '00000000-0000-4000-8000-000000000055',
          expectedVersion: 2,
          expectedAskEventId: 'ev-1',
          submissionId: 'sub-empty',
          answers: [{ prompt: 'Q1', selectedLabels: [] }],
          customText: '   '
        }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_params'
    )

    // Version changed -> conflict, 0 agent send calls
    liveVersion = 3
    await assert.rejects(
      () =>
        worker.request('inbox.submitReply', {
          uid: 'u-c',
          itemNumber: 55,
          botId: 'bot-1',
          chatId: '00000000-0000-4000-8000-000000000055',
          expectedVersion: 2,
          expectedAskEventId: 'ev-1',
          submissionId: 'sub-ver',
          answers: [{ prompt: 'Q1', selectedLabels: ['Staging'] }]
        }),
      (err: unknown) => (err as { code?: string }).code === 'conflict'
    )
    assert.equal(sendCalls, 0)

    // Status changed away from needs_you -> conflict, 0 agent send calls
    liveStatus = 'done'
    await assert.rejects(
      () =>
        worker.request('inbox.submitReply', {
          uid: 'u-c',
          itemNumber: 55,
          botId: 'bot-1',
          chatId: '00000000-0000-4000-8000-000000000055',
          expectedVersion: 3,
          expectedAskEventId: 'ev-1',
          submissionId: 'sub-done',
          answers: [{ prompt: 'Q1', selectedLabels: ['Staging'] }]
        }),
      (err: unknown) => (err as { code?: string }).code === 'conflict'
    )
    assert.equal(sendCalls, 0)

    await worker.deactivate()
  })

  test('AC-06 & commands: hot reloads settings via onDidChange and handles open/refresh/openChat commands gracefully', async () => {
    const openedPanels: string[] = []
    const openedChats: string[] = []

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [] })
      }
      if (args[0] === 'plugin' && args[1] === 'list') {
        return okJson({
          plugins: [
            {
              pluginKey: 'local.needs-you-inbox',
              panels: [{ id: 'needs-you-inbox' }]
            }
          ]
        })
      }
      if (args[0] === 'plugin' && args[1] === 'open') {
        openedPanels.push(args[2])
        return errJson('no_workspace', 'No workspace is active')
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        openedChats.push(args[3])
        return okJson({ opened: true })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    let capturedOrca: OrcaWorkerApi | null = null
    const origDefault = workerModule.default
    workerModule.setWorkerTestDeps({ cliRunner: runner })
    const host = mockHost({
      settings: { pollIntervalSeconds: 15, notificationsEnabled: true }
    })
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          capturedOrca = orca
          return origDefault(orca)
        },
        deactivate: workerModule.deactivate
      },
      { host }
    )
    await flushAsync()

    // Trigger settings change via worker's SettingsApi -> fires settings.onDidChange
    const orcaApi = capturedOrca as OrcaWorkerApi | null
    assert.ok(orcaApi)
    await orcaApi.settings.set('pollIntervalSeconds', 60)
    await orcaApi.settings.set('notificationsEnabled', false)
    await flushAsync()

    const updatedState = await worker.request('inbox.getState')
    assert.equal(updatedState.pollIntervalSeconds, 60)
    assert.equal(updatedState.notificationsEnabled, false)
    assert.ok(
      worker.posts.some(
        (p) =>
          p.event === 'inbox.updated' &&
          (p.payload as { pollIntervalSeconds?: number }).pollIntervalSeconds === 60
      )
    )

    // Commands: open (handles no_workspace gracefully) and refresh
    await worker.command(COMMAND_OPEN_INBOX)
    assert.deepEqual(openedPanels, ['local.needs-you-inbox'])
    await worker.command(COMMAND_REFRESH_INBOX)

    // Open chat RPC
    const chatRes = await worker.request('inbox.openChat', {
      botId: 'bot-1',
      chatId: 'chat:00000000-0000-4000-8000-000000000099'
    })
    assert.deepEqual(chatRes, { ok: true })
    assert.deepEqual(openedChats, ['00000000-0000-4000-8000-000000000099'])

    // Verify cached snapshot exists in storage
    assert.ok(host.data().storage[STORAGE_KEY_CACHED])
    assert.equal(host.data().storage[STORAGE_KEY_NOTIFIED], undefined)

    await worker.deactivate()
  })

  test('unavailable CLI on bot list preserves cached items and sets statusBar (!); failed agent_unknown retry throws unavailable without hiding item', async () => {
    const cachedItem = makeRawItem({ uid: 'u-prev', number: 66 })
    let failMode: 'bot_list_enoent' | 'healthy_then_send_fail' = 'bot_list_enoent'

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        if (failMode === 'bot_list_enoent') {
          throw new InboxRpcError('unavailable', '未检测到本机 orca CLI，请在 Settings → Plugins 确认环境与授权后重试。')
        }
        return okJson({ bots: [{ id: 'bot-1', name: 'release-bot', paused: false }] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return okJson({ items: [cachedItem], nextCursor: null })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        return okJson({ item: cachedItem, events: [] })
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return errJson('agent_unknown', 'Session is not loaded')
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        return okJson({ opened: true })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner })
    const host = mockHost({
      storage: {
        [STORAGE_KEY_CACHED]: {
          items: [
            {
              uid: 'u-prev',
              number: 66,
              botId: 'bot-1',
              botName: 'release-bot',
              chatId: '00000000-0000-4000-8000-000000000066',
              title: 'Cached item',
              context: '',
              questions: [],
              externalLinks: [],
              version: 1,
              askEventId: 'ev-1',
              askedAt: 1000,
              updatedAt: 1000,
              staleReplyWarning: null
            }
          ],
          lastSyncedAt: 1000,
          pollError: null,
          pollIntervalSeconds: 15,
          notificationsEnabled: true
        }
      }
    })
    const worker = await mountWorker(workerModule, { host })
    await flushAsync()

    const stateOnEnoent = await worker.request('inbox.getState')
    assert.equal(stateOnEnoent.items.length, 1)
    assert.match(stateOnEnoent.pollError ?? '', /orca CLI/)
    const statusCalls = host.callsOf('statusBar.update') as Array<{ text: string; tone: string }>
    assert.equal(statusCalls[statusCalls.length - 1].text, 'Needs You: 1 (!)')
    assert.equal(statusCalls[statusCalls.length - 1].tone, 'danger')

    // Switch to healthy poll, then test failed retry after agent_unknown
    failMode = 'healthy_then_send_fail'
    await worker.request('inbox.refresh')
    await assert.rejects(
      () =>
        worker.request('inbox.submitReply', {
          uid: 'u-prev',
          itemNumber: 66,
          botId: 'bot-1',
          chatId: '00000000-0000-4000-8000-000000000066',
          expectedVersion: 1,
          expectedAskEventId: 'ev-1',
          submissionId: 'sub-fail-retry',
          answers: [],
          customText: 'Retry failure check'
        }),
      (err: unknown) => (err as { code?: string }).code === 'unavailable'
    )

    const afterFail = await worker.request('inbox.getState')
    assert.equal(afterFail.items.length, 1)
    assert.equal(host.data().storage[STORAGE_KEY_REPLIED], undefined)

    await worker.deactivate()
  })

  test('AC-01 (P1-1): enforces per-poll total budget across multi-wave bots, aborts in-flight CLI, preserves healthy bots, and sets degraded statusBar', async () => {
    assert.equal(workerModule.POLL_CONCURRENCY, 10)
    assert.equal(workerModule.POLL_TOTAL_BUDGET_MS, 60_000)
    const bots = Array.from({ length: 12 }, (_, idx) => ({
      id: `bot-${idx + 1}`,
      name: `worker-bot-${idx + 1}`,
      paused: false
    }))
    let sawAborted = false

    const { runner } = createFakeRunner((args, options) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botId = args[args.indexOf('--bot') + 1]
        const botNum = Number(botId.replace('bot-', ''))
        return new Promise<string>((resolve, reject) => {
          const onAbort = () => {
            sawAborted = true
            clearTimeout(timer)
            reject(new InboxRpcError('timeout', '调用 orca CLI 超时或已取消。'))
          }
          if (options.signal?.aborted) {
            onAbort()
            return
          }
          options.signal?.addEventListener('abort', onAbort, { once: true })
          const timer = setTimeout(() => {
            options.signal?.removeEventListener('abort', onAbort)
            resolve(
              okJson({
                items: [makeRawItem({ uid: `u-b${botNum}`, number: 200 + botNum, updatedAt: 1000 + botNum })],
                nextCursor: null
              })
            )
          }, 100)
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const num = Number(args[3])
        return okJson({
          item: makeRawItem({ uid: `u-b${num - 200}`, number: num }),
          events: []
        })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      pollConcurrency: 4,
      pollTotalBudgetMs: 260,
      pollCliTimeoutMs: 1000
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const startMs = Date.now()
    const worker = await mountWorker(workerModule, { host })
    try {
      await new Promise((r) => setTimeout(r, 320))
      const state = await worker.request('inbox.getState')
      const elapsedMs = Date.now() - startMs

      assert.equal(sawAborted, true, 'in-flight wave 3 CLI calls should be aborted when budget expires')
      assert.ok(elapsedMs < 500, `poll should stop near budget, took ${elapsedMs}ms`)
      assert.equal(state.items.length, 8, 'healthy bots from waves 1 and 2 must be preserved')
      assert.ok(state.pollError, 'pollError must be non-null on total budget exceedance')

      const statusCalls = host.callsOf('statusBar.update') as Array<{
        text: string
        icon: string
        tone: string
        tooltip: string
      }>
      const lastStatus = statusCalls[statusCalls.length - 1]
      assert.equal(lastStatus.text, 'Needs You: 8 (!)')
      assert.equal(lastStatus.icon, 'warning')
      assert.equal(lastStatus.tone, 'danger')
      assert.match(lastStatus.tooltip, /Poll failed:/)
    } finally {
      await worker.deactivate()
    }
  })

  test('AC-01 (P1-1): zero-item budget timeout sets Needs You: ! and deactivate() during in-flight poll exits cleanly without spurious error or leaked timer', async () => {
    let sawZeroItemAbort = false
    const { runner: slowFirstWaveRunner } = createFakeRunner((args, options) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [{ id: 'bot-slow', name: 'slow-bot', paused: false }] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return new Promise<string>((_resolve, reject) => {
          const onAbort = () => {
            sawZeroItemAbort = true
            reject(new InboxRpcError('timeout', '调用 orca CLI 超时或已取消。'))
          }
          if (options.signal?.aborted) {
            onAbort()
            return
          }
          options.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({
      cliRunner: slowFirstWaveRunner,
      pollTotalBudgetMs: 45,
      pollCliTimeoutMs: 500
    })
    const hostZero = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const workerZero = await mountWorker(workerModule, { host: hostZero })
    try {
      await new Promise((r) => setTimeout(r, 70))
      const stateZero = await workerZero.request('inbox.getState')
      assert.equal(sawZeroItemAbort, true)
      assert.equal(stateZero.items.length, 0)
      assert.ok(stateZero.pollError)
      const statusCalls = hostZero.callsOf('statusBar.update') as Array<{
        text: string
        icon: string
        tone: string
      }>
      const last = statusCalls[statusCalls.length - 1]
      assert.equal(last.text, 'Needs You: !')
      assert.equal(last.icon, 'warning')
      assert.equal(last.tone, 'danger')
    } finally {
      await workerZero.deactivate()
    }

    // Now verify deactivate() during in-flight poll aborts cleanly without degraded error or leaked budget timer
    let sawDeactivateAbort = false
    const { runner: deactivateRunner } = createFakeRunner((args, options) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [{ id: 'bot-1', name: 'active-bot', paused: false }] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return new Promise<string>((_resolve, reject) => {
          const onAbort = () => {
            sawDeactivateAbort = true
            reject(new InboxRpcError('timeout', '调用 orca CLI 超时或已取消。'))
          }
          if (options.signal?.aborted) {
            onAbort()
            return
          }
          options.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({
      cliRunner: deactivateRunner,
      pollTotalBudgetMs: 60,
      pollCliTimeoutMs: 500
    })
    const hostDeact = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const workerDeact = await mountWorker(workerModule, { host: hostDeact })
    await new Promise((r) => setTimeout(r, 15))
    await workerDeact.deactivate()
    assert.equal(sawDeactivateAbort, true)

    // Wait past pollTotalBudgetMs (60ms) to prove budgetTimer was cleared and no spurious updates fire
    await new Promise((r) => setTimeout(r, 75))
    const deactStatusCalls = hostDeact.callsOf('statusBar.update') as Array<{
      text: string
      icon: string
    }>
    assert.equal(
      deactStatusCalls.some((s) => s.icon === 'warning' || s.text.includes('!')),
      false,
      'deactivate() must not trigger degraded statusBar warning'
    )
    assert.equal(
      workerDeact.posts.some(
        (p) => p.event === 'inbox.updated' && Boolean((p.payload as { pollError?: unknown })?.pollError)
      ),
      false,
      'deactivate() must not broadcast spurious pollError'
    )
  })

  test('AC-04 (P1-2): concurrent submitReply while runPoll is suspended in notifications.show never resurrects replied item and skips notifying already-replied items', async () => {
    let notifyEnteredResolve!: () => void
    const notifyEntered = new Promise<void>((resolve) => {
      notifyEnteredResolve = resolve
    })
    let releaseNotification!: () => void
    const notificationGate = new Promise<void>((resolve) => {
      releaseNotification = resolve
    })

    const rawItem1 = makeRawItem({
      uid: 'u-race-1',
      number: 301,
      version: 1,
      updatedAt: 2000,
      question: { eventId: 'ev-301', text: 'Approve #1?', decisions: [] }
    })
    const rawItem2 = makeRawItem({
      uid: 'u-race-2',
      number: 302,
      version: 1,
      updatedAt: 1000,
      question: { eventId: 'ev-302', text: 'Approve #2?', decisions: [] }
    })
    let returnItems = false

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [{ id: 'bot-1', name: 'release-bot', paused: false }] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return okJson({ items: returnItems ? [rawItem1, rawItem2] : [], nextCursor: null })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const num = Number(args[3])
        const target = num === 301 ? rawItem1 : rawItem2
        const evId = num === 301 ? 'ev-301' : 'ev-302'
        return okJson({
          item: target,
          events: [{ id: evId, kind: 'commented', at: 1_700_000_000_000, data: { ask: {} } }]
        })
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return okJson({ accepted: true })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => 1_700_000_500_000 })
    const host = mockHost({
      settings: { pollIntervalSeconds: 60, notificationsEnabled: true }
    })

    let notifyCallCount = 0
    const origDefault = workerModule.default
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          const wrappedHost: OrcaWorkerApi['host'] = {
            ...orca.host,
            call: (async (method: string, params?: unknown) => {
              if (method === 'notifications.show') {
                notifyCallCount++
                if (notifyCallCount === 1) {
                  notifyEnteredResolve()
                  await notificationGate
                }
              }
              return (orca.host.call as (m: string, p?: unknown) => Promise<unknown>)(method, params)
            }) as OrcaWorkerApi['host']['call']
          }
          return origDefault({ ...orca, host: wrappedHost })
        },
        deactivate: workerModule.deactivate
      },
      { host }
    )
    try {
      await flushAsync()
      returnItems = true
      const refreshPromise = worker.request('inbox.refresh')
      await notifyEntered

      // While runPoll is paused in notifications.show for #301, user replies to BOTH #301 and #302!
      const submitRes1 = await worker.request('inbox.submitReply', {
        uid: 'u-race-1',
        itemNumber: 301,
        botId: 'bot-1',
        chatId: '00000000-0000-4000-8000-000000000301',
        expectedVersion: 1,
        expectedAskEventId: 'ev-301',
        submissionId: 'sub-race-301',
        answers: [],
        customText: 'Approved 301'
      })
      assert.equal(submitRes1.snapshot.items.length, 0)

      const submitRes2 = await worker.request('inbox.submitReply', {
        uid: 'u-race-2',
        itemNumber: 302,
        botId: 'bot-1',
        chatId: '00000000-0000-4000-8000-000000000302',
        expectedVersion: 1,
        expectedAskEventId: 'ev-302',
        submissionId: 'sub-race-302',
        answers: [],
        customText: 'Approved 302'
      })
      assert.equal(submitRes2.snapshot.items.length, 0)
      const postsAfterSubmit = worker.posts.length

      // Release notifications.show: #302 notification must be skipped and neither item may resurrect!
      releaseNotification()
      await refreshPromise

      assert.equal(notifyCallCount, 1, 'already-replied #302 should not trigger notifications.show')
      const finalState = await worker.request('inbox.getState')
      assert.equal(finalState.items.length, 0, 'replied items must NOT resurrect after in-flight poll finishes')

      const statusCalls = host.callsOf('statusBar.update') as Array<{ text: string }>
      assert.equal(statusCalls[statusCalls.length - 1].text, 'Needs You: 0')

      const laterPosts = worker.posts.slice(postsAfterSubmit).filter((p) => p.event === 'inbox.updated')
      for (const post of laterPosts) {
        const snap = post.payload as { items: unknown[] }
        assert.equal(snap.items.length, 0, 'inbox.updated must never broadcast resurrected items')
      }
    } finally {
      releaseNotification()
      await worker.deactivate()
    }
  })

  test('AC-04 (P1-2): concurrent submitReply racing with runPoll STORAGE_KEY_REPLIED cleanup write preserves new Pending-Ack entry', async () => {
    let cleanupSetEnteredResolve!: () => void
    const cleanupSetEntered = new Promise<void>((resolve) => {
      cleanupSetEnteredResolve = resolve
    })
    let releaseCleanupSet!: () => void
    const cleanupSetGate = new Promise<void>((resolve) => {
      releaseCleanupSet = resolve
    })

    const liveItemA = makeRawItem({
      uid: 'u-live-a',
      number: 401,
      version: 2,
      question: { eventId: 'ev-401', text: 'Approve A?', decisions: [] }
    })
    const liveItemB = makeRawItem({
      uid: 'u-live-b',
      number: 402,
      version: 1,
      question: { eventId: 'ev-402', text: 'Approve B?', decisions: [] }
    })

    let showEnteredResolve!: () => void
    const showEntered = new Promise<void>((resolve) => {
      showEnteredResolve = resolve
    })
    let releaseShow!: () => void
    const showGate = new Promise<void>((resolve) => {
      releaseShow = resolve
    })
    let gateShowOnce = false
    let gateRepliedCleanupWriteOnce = false

    const { runner } = createFakeRunner(async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [{ id: 'bot-1', name: 'release-bot', paused: false }] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        // Note: 'u-obsolete' from initial STORAGE_KEY_REPLIED is absent -> repliedChanged = true!
        return okJson({ items: [liveItemA, liveItemB], nextCursor: null })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const num = Number(args[3])
        if (gateShowOnce && num === 401) {
          gateShowOnce = false
          showEnteredResolve()
          await showGate
        }
        const target = num === 401 ? liveItemA : liveItemB
        const evId = target.question?.eventId ?? (num === 401 ? 'ev-401' : 'ev-402')
        return okJson({
          item: target,
          events: [{ id: evId, kind: 'commented', at: 1_700_000_000_000, data: { ask: {} } }]
        })
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        return okJson({ accepted: true })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    const nowMs = 1_700_000_600_000
    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => nowMs })
    const host = mockHost({
      settings: { pollIntervalSeconds: 60, notificationsEnabled: false },
      storage: {
        [STORAGE_KEY_REPLIED]: {
          'u-obsolete-1': {
            version: 1,
            askEventId: 'ev-old-1',
            repliedAt: nowMs - 10_000,
            summary: 'Old 1'
          }
        }
      }
    })

    const origDefault = workerModule.default
    const worker = await mountWorker(
      {
        default(orca: OrcaWorkerApi) {
          const wrappedStorage: OrcaWorkerApi['storage'] = {
            ...orca.storage,
            async set(key, value) {
              if (key === STORAGE_KEY_REPLIED && gateRepliedCleanupWriteOnce) {
                gateRepliedCleanupWriteOnce = false
                cleanupSetEnteredResolve()
                await cleanupSetGate
              }
              return orca.storage.set(key, value)
            }
          }
          return origDefault({ ...orca, storage: wrappedStorage })
        },
        deactivate: workerModule.deactivate
      },
      { host }
    )

    try {
      await flushAsync()
      // Seed another obsolete entry to force repliedChanged === true on refresh,
      // and test BOTH race windows in one poll:
      // 1) submitReply(u-live-a) commits while runPoll is in item show (before cleanup)
      // 2) submitReply(u-live-b) is invoked while runPoll is mid-write in storage.set(STORAGE_KEY_REPLIED)
      await host.data()
      showCacheResetViaVersionBump()

      function showCacheResetViaVersionBump() {
        liveItemA.version = 3
        liveItemA.question = {
          eventId: 'ev-401-v3',
          gist: 'Need approval',
          text: 'Approve A v3?',
          decisions: []
        }
      }

      // Put an obsolete entry in storage by submitting on a temporary item or pre-existing state:
      // Actually u-obsolete-1 was already cleaned on initial poll; let's reply to u-live-b first, then remove u-live-b from list!
      await worker.request('inbox.submitReply', {
        uid: 'u-live-b',
        itemNumber: 402,
        botId: 'bot-1',
        chatId: '00000000-0000-4000-8000-000000000402',
        expectedVersion: 1,
        expectedAskEventId: 'ev-402',
        submissionId: 'sub-prep-402',
        answers: [],
        customText: 'Prep'
      })
      // Now advance u-live-b to v2 so runPoll sees version mismatch on u-live-b -> repliedChanged === true!
      liveItemB.version = 2
      liveItemB.question = {
        eventId: 'ev-402-v2',
        gist: 'Need approval',
        text: 'Approve B v2?',
        decisions: []
      }

      gateShowOnce = true

      const refreshPromise = worker.request('inbox.refresh')
      await showEntered

      // Race 1: submitReply for u-live-a (v3) while runPoll is suspended in item show
      await worker.request('inbox.submitReply', {
        uid: 'u-live-a',
        itemNumber: 401,
        botId: 'bot-1',
        chatId: '00000000-0000-4000-8000-000000000401',
        expectedVersion: 3,
        expectedAskEventId: 'ev-401-v3',
        submissionId: 'sub-race-401',
        answers: [],
        customText: 'Reply A during show'
      })

      gateRepliedCleanupWriteOnce = true
      releaseShow()
      await cleanupSetEntered

      // Race 2: submitReply for u-live-b (v2) while runPoll is suspended inside storage.set(STORAGE_KEY_REPLIED)!
      const concurrentSubmitB = worker.request('inbox.submitReply', {
        uid: 'u-live-b',
        itemNumber: 402,
        botId: 'bot-1',
        chatId: '00000000-0000-4000-8000-000000000402',
        expectedVersion: 2,
        expectedAskEventId: 'ev-402-v2',
        submissionId: 'sub-race-402',
        answers: [],
        customText: 'Reply B during cleanup write'
      })

      // Give submitReply(B) time to finish its CLI calls and queue on the state mutex
      await flushAsync()
      releaseCleanupSet()

      await Promise.all([refreshPromise, concurrentSubmitB])

      const storedReplied = host.data().storage[STORAGE_KEY_REPLIED] as Record<
        string,
        { version: number; askEventId: string }
      >
      assert.ok(storedReplied['u-live-a'], 'Pending-Ack for u-live-a must be preserved')
      assert.equal(storedReplied['u-live-a'].version, 3)
      assert.ok(storedReplied['u-live-b'], 'Pending-Ack for u-live-b must be preserved and not clobbered')
      assert.equal(storedReplied['u-live-b'].version, 2)

      const finalState = await worker.request('inbox.getState')
      assert.equal(finalState.items.length, 0, 'both replied items must remain suppressed')
    } finally {
      releaseShow()
      releaseCleanupSet()
      await worker.deactivate()
    }
  })

  test('createNodeCliRunner: parses non-zero error envelope, enforces timeout, honors AbortSignal, and maps ENOENT (offline/hermetic)', async () => {
    const nodeRunner = createNodeCliRunner({ command: process.execPath })

    // 1. Non-zero exit with structured JSON error envelope on stdout -> resolved & parsed cleanly
    const errEnv = await runOrcaJson(
      nodeRunner,
      [
        '-e',
        'process.stdout.write(JSON.stringify({ ok: false, error: { code: "agent_unknown", message: "session offline" } })); process.exit(1)'
      ],
      { timeoutMs: 3000 }
    )
    assert.equal(errEnv.ok, false)
    if (!errEnv.ok) {
      assert.equal(errEnv.error.code, 'agent_unknown')
      assert.equal(errEnv.error.message, 'session offline')
    }

    // 2. Non-zero exit without JSON envelope -> rejects with action_failed
    await assert.rejects(
      () =>
        nodeRunner.exec(['-e', 'process.stderr.write("plain failure"); process.exit(2)'], {
          timeoutMs: 3000
        }),
      (err: unknown) =>
        err instanceof InboxRpcError &&
        err.code === 'action_failed' &&
        err.message.includes('plain failure')
    )

    // 3. Timeout handling -> rejects with timeout
    await assert.rejects(
      () => nodeRunner.exec(['-e', 'setTimeout(() => {}, 5000)'], { timeoutMs: 45 }),
      (err: unknown) => err instanceof InboxRpcError && err.code === 'timeout'
    )

    // 4. AbortSignal cancellation -> kills child process and rejects with timeout
    const controller = new AbortController()
    const abortTimer = setTimeout(() => controller.abort(), 25)
    try {
      await assert.rejects(
        () =>
          nodeRunner.exec(['-e', 'setTimeout(() => {}, 5000)'], {
            timeoutMs: 5000,
            signal: controller.signal
          }),
        (err: unknown) => err instanceof InboxRpcError && err.code === 'timeout'
      )
    } finally {
      clearTimeout(abortTimer)
    }

    // 5. Missing binary ENOENT -> rejects with unavailable
    const missingRunner = createNodeCliRunner({
      command: '/nonexistent-hermetic-orca-binary-check'
    })
    await assert.rejects(
      () => missingRunner.exec(['bot', 'list', '--json'], { timeoutMs: 1000 }),
      (err: unknown) => err instanceof InboxRpcError && err.code === 'unavailable'
    )
  })

  test('submission idempotency: omits --retry-request on initial send, replays host requestId on runtime_timeout, and blocks concurrent duplicate mutations', async () => {
    let sendGateRelease!: () => void
    const sendGate = new Promise<void>((resolve) => {
      sendGateRelease = resolve
    })
    let sendEnteredResolve!: () => void
    const sendEntered = new Promise<void>((resolve) => {
      sendEnteredResolve = resolve
    })

    let mode: 'timeout_then_replay_ok' | 'slow_send' = 'timeout_then_replay_ok'
    let sendAttemptCount = 0
    const recordedSendArgs: Array<readonly string[]> = []

    const item1 = makeRawItem({ uid: 'u-idem-1', number: 501, version: 1 })
    const item2 = makeRawItem({ uid: 'u-idem-2', number: 502, version: 1 })

    const { runner } = createFakeRunner(async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [{ id: 'bot-1', name: 'release-bot', paused: false }] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return okJson({ items: [item1, item2], nextCursor: null })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const num = Number(args[3])
        return okJson({
          item: num === 501 ? item1 : item2,
          events: [{ id: 'ev-1', kind: 'commented', at: 1_700_000_000_000, data: { ask: {} } }]
        })
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        sendAttemptCount++
        recordedSendArgs.push(args)
        if (mode === 'timeout_then_replay_ok') {
          const retryIdx = args.indexOf('--retry-request')
          if (retryIdx === -1) {
            return JSON.stringify({
              id: 'host-req-501',
              ok: false,
              error: {
                code: 'runtime_timeout',
                message: 'Timed out waiting for runtime receipt',
                data: { requestId: 'host-req-501' }
              }
            })
          }
          const replayId = args[retryIdx + 1]
          assert.equal(replayId, 'host-req-501')
          return okJson({ accepted: true, requestId: replayId })
        }
        sendEnteredResolve()
        await sendGate
        return okJson({ accepted: true, requestId: 'host-req-502' })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => 1_700_000_700_000 })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    try {
      await flushAsync()

      // 1. Initial send omits --retry-request; on runtime_timeout with host requestId, replays exact host requestId
      const res1 = await worker.request('inbox.submitReply', {
        uid: 'u-idem-1',
        itemNumber: 501,
        botId: 'bot-1',
        chatId: '00000000-0000-4000-8000-000000000501',
        expectedVersion: 1,
        expectedAskEventId: 'ev-1',
        submissionId: 'sub-idem-501',
        answers: [{ prompt: 'Deploy target?', selectedLabels: ['Staging'] }]
      })
      assert.equal(res1.ok, true)
      assert.equal(recordedSendArgs.length, 2)
      assert.equal(recordedSendArgs[0].includes('--retry-request'), false)
      assert.equal(recordedSendArgs[1].includes('--retry-request'), true)
      assert.equal(recordedSendArgs[1][recordedSendArgs[1].indexOf('--retry-request') + 1], 'host-req-501')

      // Replaying an already-completed submissionId returns ok without invoking CLI again
      const callsBeforeCompletedReplay = sendAttemptCount
      const duplicateCompleted = await worker.request('inbox.submitReply', {
        uid: 'u-idem-1',
        itemNumber: 501,
        botId: 'bot-1',
        chatId: '00000000-0000-4000-8000-000000000501',
        expectedVersion: 1,
        expectedAskEventId: 'ev-1',
        submissionId: 'sub-idem-501',
        answers: [{ prompt: 'Deploy target?', selectedLabels: ['Staging'] }]
      })
      assert.equal(duplicateCompleted.ok, true)
      assert.equal(sendAttemptCount, callsBeforeCompletedReplay)

      // 2. Concurrent submissions for the same uid: same submissionId joins in-flight; different submissionId rejects with conflict
      mode = 'slow_send'
      const base502: SubmitReplyInput = {
        uid: 'u-idem-2',
        itemNumber: 502,
        botId: 'bot-1',
        chatId: '00000000-0000-4000-8000-000000000502',
        expectedVersion: 1,
        expectedAskEventId: 'ev-1',
        submissionId: 'sub-idem-502-a',
        answers: [{ prompt: 'Deploy target?', selectedLabels: ['Staging'] }]
      }
      const inFlightA1 = worker.request('inbox.submitReply', base502)
      const inFlightA2 = worker.request('inbox.submitReply', base502)
      await sendEntered

      await assert.rejects(
        () =>
          worker.request('inbox.submitReply', {
            ...base502,
            submissionId: 'sub-idem-502-b'
          }),
        (err: unknown) => (err as { code?: string }).code === 'conflict'
      )

      sendGateRelease()
      const [settledA1, settledA2] = await Promise.all([inFlightA1, inFlightA2])
      assert.equal(settledA1.ok, true)
      assert.equal(settledA2.ok, true)
      // Only 1 CLI agent send was executed for item #502 across all 3 concurrent RPC calls!
      assert.equal(sendAttemptCount - callsBeforeCompletedReplay, 1)
    } finally {
      sendGateRelease()
      await worker.deactivate()
    }
  })

  test('uncertain submission reconciliation: reconciles retry_not_replayable and timeout across applied (status/comment/chat) and not-applied retry paths', async () => {
    let scenario:
      | 'applied_status_changed'
      | 'applied_comment_and_version'
      | 'applied_chat_transcript'
      | 'not_applied_then_retry_ok' = 'applied_status_changed'

    let item601Status = 'needs_you'
    let item602Version = 2
    let item602Events = [
      { id: 'ev-602', kind: 'commented', at: 1_700_000_000_000, data: { ask: {} } }
    ]
    const chat603Entries: Array<{ kind: string; role: string; text: string }> = []
    let item604FailOnce = true
    const item604SendArgs: Array<readonly string[]> = []

    const makeScenarioItem = (num: number, status = 'needs_you', version = 2, evId = `ev-${num}`) =>
      makeRawItem({
        uid: `u-rec-${num}`,
        number: num,
        status,
        version,
        lastEventId: evId,
        question: { eventId: `ev-${num}`, text: `Approve #${num}?`, decisions: [] }
      })

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [{ id: 'bot-1', name: 'release-bot', paused: false }] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const list = []
        if (item601Status === 'needs_you') list.push(makeScenarioItem(601, item601Status, 2))
        list.push(makeScenarioItem(602, 'needs_you', item602Version, item602Events[item602Events.length - 1].id))
        list.push(makeScenarioItem(603, 'needs_you', 2))
        list.push(makeScenarioItem(604, 'needs_you', 2))
        return okJson({ items: list, nextCursor: null })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const num = Number(args[3])
        if (num === 601) {
          return okJson({
            item: makeScenarioItem(601, item601Status, item601Status === 'needs_you' ? 2 : 3),
            events: [{ id: 'ev-601', kind: 'commented', at: 1_700_000_000_000, data: { ask: {} } }]
          })
        }
        if (num === 602) {
          return okJson({
            item: makeScenarioItem(602, 'needs_you', item602Version, item602Events[item602Events.length - 1].id),
            events: item602Events
          })
        }
        if (num === 603) {
          return okJson({
            item: makeScenarioItem(603, 'needs_you', 2),
            events: [{ id: 'ev-603', kind: 'commented', at: 1_700_000_000_000, data: { ask: {} } }]
          })
        }
        return okJson({
          item: makeScenarioItem(604, 'needs_you', 2),
          events: [{ id: 'ev-604', kind: 'commented', at: 1_700_000_000_000, data: { ask: {} } }]
        })
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        const target = args[2]
        if (target.endsWith('0603')) {
          return okJson({ entries: chat603Entries })
        }
        return okJson({ entries: [] })
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        const message = args[3]
        if (scenario === 'applied_status_changed') {
          // Simulate effect already applied on server (status moved to in_progress), then CLI returned no receipt to replay
          item601Status = 'in_progress'
          return errJson(
            'retry_not_replayable',
            'Mutation request 11111111-1111-4111-8111-111111111111 has no receipt to replay; it may already have taken effect, so it was not run again.'
          )
        }
        if (scenario === 'applied_comment_and_version') {
          // Simulate comment written & version bumped while local CLI timed out
          item602Version = 3
          item602Events = [
            ...item602Events,
            { id: 'ev-602-comment', kind: 'commented', at: 1_700_000_010_000, data: { ask: null as unknown as Record<string, never> } }
          ]
          throw new InboxRpcError('timeout', '调用 orca CLI 超时或已取消。')
        }
        if (scenario === 'applied_chat_transcript') {
          // Simulate message delivered to chat transcript before Bot turn updates item, then CLI timed out
          chat603Entries.push({ kind: 'message', role: 'user', text: message })
          throw new InboxRpcError('timeout', '调用 orca CLI 超时或已取消。')
        }
        // scenario === 'not_applied_then_retry_ok'
        item604SendArgs.push(args)
        if (item604FailOnce) {
          item604FailOnce = false
          return errJson(
            'retry_not_replayable',
            'Mutation request 22222222-2222-4222-8222-222222222222 has no receipt to replay; it may already have taken effect, so it was not run again.'
          )
        }
        return okJson({ accepted: true, requestId: 'host-req-604-fresh' })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => 1_700_000_800_000 })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    await flushAsync()

    // Case 1: retry_not_replayable + item status moved out of needs_you -> reconciled success & removed
    scenario = 'applied_status_changed'
    const res601 = await worker.request('inbox.submitReply', {
      uid: 'u-rec-601',
      itemNumber: 601,
      botId: 'bot-1',
      chatId: '00000000-0000-4000-8000-000000000601',
      expectedVersion: 2,
      expectedAskEventId: 'ev-601',
      submissionId: 'sub-rec-601',
      answers: [{ prompt: 'Deploy target?', selectedLabels: ['Staging'] }]
    })
    assert.equal(res601.ok, true)
    assert.equal(res601.reconciled, true)
    assert.match(res601.notice ?? '', /已生效/)
    assert.equal(res601.snapshot.items.some((i) => i.uid === 'u-rec-601'), false)

    // Case 2: CLI timeout + item version & comment event updated -> reconciled success & hidden via Pending-Ack
    scenario = 'applied_comment_and_version'
    const res602 = await worker.request('inbox.submitReply', {
      uid: 'u-rec-602',
      itemNumber: 602,
      botId: 'bot-1',
      chatId: '00000000-0000-4000-8000-000000000602',
      expectedVersion: 2,
      expectedAskEventId: 'ev-602',
      submissionId: 'sub-rec-602',
      answers: [{ prompt: 'Deploy target?', selectedLabels: ['Staging'] }]
    })
    assert.equal(res602.ok, true)
    assert.equal(res602.reconciled, true)
    assert.match(res602.notice ?? '', /已生效/)
    assert.equal(res602.snapshot.items.some((i) => i.uid === 'u-rec-602'), false)

    // Case 3: CLI timeout + message present in chat transcript -> reconciled success & hidden via Pending-Ack
    scenario = 'applied_chat_transcript'
    const res603 = await worker.request('inbox.submitReply', {
      uid: 'u-rec-603',
      itemNumber: 603,
      botId: 'bot-1',
      chatId: '00000000-0000-4000-8000-000000000603',
      expectedVersion: 2,
      expectedAskEventId: 'ev-603',
      submissionId: 'sub-rec-603',
      answers: [{ prompt: 'Deploy target?', selectedLabels: ['Staging'] }]
    })
    assert.equal(res603.ok, true)
    assert.equal(res603.reconciled, true)
    assert.ok(res603.notice)
    assert.equal(res603.snapshot.items.some((i) => i.uid === 'u-rec-603'), false)

    // Case 4: retry_not_replayable + NOT applied -> clear diagnostic error, item stays in inbox, retry with new submissionId succeeds
    scenario = 'not_applied_then_retry_ok'
    await assert.rejects(
      () =>
        worker.request('inbox.submitReply', {
          uid: 'u-rec-604',
          itemNumber: 604,
          botId: 'bot-1',
          chatId: '00000000-0000-4000-8000-000000000604',
          expectedVersion: 2,
          expectedAskEventId: 'ev-604',
          submissionId: 'sub-rec-604-try1',
          answers: [{ prompt: 'Deploy target?', selectedLabels: ['Staging'] }]
        }),
      (err: unknown) => {
        const msg = (err as { message?: string }).message ?? ''
        return /尚未生效/.test(msg) && !msg.includes('has no receipt to replay')
      }
    )

    const midState = await worker.request('inbox.getState')
    assert.equal(midState.items.some((i) => i.uid === 'u-rec-604'), true)

    const retryRes604 = await worker.request('inbox.submitReply', {
      uid: 'u-rec-604',
      itemNumber: 604,
      botId: 'bot-1',
      chatId: '00000000-0000-4000-8000-000000000604',
      expectedVersion: 2,
      expectedAskEventId: 'ev-604',
      submissionId: 'sub-rec-604-try2',
      answers: [{ prompt: 'Deploy target?', selectedLabels: ['Staging'] }]
    })
    assert.equal(retryRes604.ok, true)
    assert.equal(retryRes604.snapshot.items.some((i) => i.uid === 'u-rec-604'), false)
    assert.equal(item604SendArgs.length, 2)
    assert.equal(item604SendArgs[1].includes('--retry-request'), false)

    await worker.deactivate()
  })

  test('AC-02 & AC-03 & AC-06 (domain): merges 5-hop relay chain, handles R2 rework, title prefix & owner fallback, filters idle/done/remote worktrees, and truncates cache', () => {
    const bots = [
      { id: 'bot-issue', name: 'issue-bot', paused: false },
      { id: 'bot-pm', name: 'pm-bot', paused: false },
      { id: 'bot-dev', name: 'dev-bot', paused: false },
      { id: 'bot-qa', name: 'qa-bot', paused: false },
      { id: 'bot-idle', name: 'idle-bot', paused: false }
    ]

    // 1. Task key extraction & title prefix parsing
    assert.equal(extractTaskKey('[PROJ-42] 修复并发锁'), 'PROJ-42')
    assert.equal(extractTaskKey('无任务号标题'), null)

    const botsMap = new Map(bots.map((b) => [b.name.toLowerCase(), b]))
    const prefixParsed = parseTitleBotPrefix('pm-bot: 修复登录超时', botsMap)
    assert.equal(prefixParsed.bot?.id, 'bot-pm')
    assert.equal(prefixParsed.cleanTitle, '修复登录超时')

    // 2. 5-hop chain + R2 rework + heartbeat deduplication + unsafe link filtering
    const chatsByBotId = new Map([
      ['bot-issue', [{ id: 'chat-issue-1', title: '[PROJ-12] 需求接入', closed: false }]],
      ['bot-pm', [{ id: 'chat-pm-1', title: '[PROJ-12] 任务拆解', closed: false }]],
      ['bot-dev', [{ id: 'chat-dev-1', title: '[PROJ-12] 编码实现', closed: false }]],
      ['bot-qa', [{ id: 'chat-qa-1', title: '[PROJ-12] 回归验证', closed: true }]]
    ])

    const messages = [
      {
        id: 'm1',
        type: 'handoff',
        from_handle: 'owner',
        to_handle: 'orca_session_id:chat-issue-1',
        subject: '[PROJ-12] 提交需求',
        body: '请评估 https://github.com/example/repo/issues/12 javascript:alert(1)',
        created_at: '2026-12-14T10:00:00Z'
      },
      {
        id: 'm2',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-issue-1',
        to_handle: 'orca_session_id:chat-pm-1',
        subject: '[PROJ-12] 派发 PM',
        body: '已整理需求并转交 pm-bot',
        created_at: '2026-12-14T10:05:00Z'
      },
      {
        id: 'm3',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-pm-1',
        to_handle: 'orca_session_id:chat-dev-1',
        subject: '[PROJ-12] 派发开发',
        body: '拆解子任务给 dev-bot',
        created_at: '2026-12-14T10:10:00Z'
      },
      {
        id: 'm4',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-dev-1',
        to_handle: 'orca_session_id:chat-qa-1',
        subject: '[PROJ-12] 提交提测',
        body: 'PR https://github.com/example/repo/pull/88',
        created_at: '2026-12-14T10:20:00Z'
      },
      {
        id: 'm5',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-qa-1',
        to_handle: 'orca_session_id:chat-dev-1',
        subject: '[PROJ-12] 打回返修',
        body: '边界空指针需返修',
        created_at: '2026-12-14T10:30:00Z'
      },
      {
        id: 'm6',
        type: 'status',
        from_handle: 'orca_session_id:chat-dev-1',
        to_handle: 'run:run_1',
        subject: '[PROJ-12] 心跳同步',
        body: '正在补充单测',
        created_at: '2026-12-14T10:35:00Z'
      }
    ]

    const activeWorktrees = [
      {
        workspaceKind: 'git',
        worktreeId: 'id:repo::/wt/proj-12',
        hostId: 'local',
        bot: 'dev-bot',
        botHome: false,
        branch: 'refs/heads/feat/proj-12',
        isArchived: false,
        agents: [
          {
            paneKey: 'pane-1',
            state: 'working',
            agentType: 'codex',
            taskTitle: '[PROJ-12] 修复空指针',
            stateStartedAt: 1_700_000_050_000
          }
        ]
      },
      // Bot Home workspace with active working agent -> must be ignored!
      {
        workspaceKind: 'folder-workspace',
        worktreeId: 'folder:dev-bot-home',
        hostId: 'local',
        bot: 'dev-bot',
        botHome: true,
        branch: '',
        isArchived: false,
        agents: [
          {
            paneKey: 'structured-agent-session-dev-home:pane',
            state: 'working',
            agentType: 'antigravity',
            conversationName: 'Home',
            stateStartedAt: 1_700_000_055_000
          }
        ]
      },
      // Done agent in folder-workspace -> must be ignored!
      {
        workspaceKind: 'folder-workspace',
        worktreeId: 'folder:done-1',
        hostId: 'local',
        bot: 'idle-bot',
        branch: '',
        isArchived: false,
        agents: [{ paneKey: 'pane-done', state: 'done', agentType: 'codex', stateStartedAt: 1_700_000_000_000 }]
      },
      // Remote worktree -> must be ignored!
      {
        workspaceKind: 'git',
        worktreeId: 'id:repo::/wt/remote',
        hostId: 'remote-paired',
        bot: 'idle-bot',
        branch: 'refs/heads/feat/remote',
        isArchived: false,
        agents: [{ paneKey: 'pane-remote', state: 'working', agentType: 'codex', stateStartedAt: 1_700_000_000_000 }]
      }
    ]

    const activeTerminals = [
      {
        handle: 'term_12',
        recordedPaneKey: 'pane-1',
        worktreeId: 'id:repo::/wt/proj-12',
        executionHostId: 'local',
        connected: true,
        orphaned: false
      }
    ]

    const aggregated = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        {
          bot: bots[2],
          rawItem: makeRawItem({
            uid: 'uid-p12',
            number: 12,
            status: 'in_progress',
            title: '[PROJ-12] 修复空指针边界',
            chat: { id: 'chat-dev-1', kind: 'chat', title: '[PROJ-12] 编码实现' },
            updatedAt: 1_700_000_060_000
          })
        },
        // Closed/done item must be hidden
        {
          bot: bots[4],
          rawItem: makeRawItem({
            uid: 'uid-done',
            number: 99,
            status: 'done',
            title: '已完成历史任务'
          })
        },
        // Title prefix fallback (no orchestration messages)
        {
          bot: bots[3],
          rawItem: makeRawItem({
            uid: 'uid-prefix',
            number: 15,
            status: 'waiting',
            title: '回归检查',
            chat: { id: 'chat-qa-wait', kind: 'chat', title: 'pm-bot: 修复登录超时' },
            updatedAt: 1_700_000_040_000
          })
        },
        // Owner fallback (no prefix, no messages)
        {
          bot: bots[1],
          rawItem: makeRawItem({
            uid: 'uid-owner',
            number: 16,
            status: 'in_progress',
            title: '临时调研',
            chat: { id: 'chat-pm-solo', kind: 'chat', title: '临时调研' },
            updatedAt: 1_700_000_030_000
          })
        }
      ],
      messages,
      worktrees: activeWorktrees,
      terminals: activeTerminals,
      chatsByBotId,
      nowMs: 1_700_000_100_000
    })

    // idle-bot & done item must not appear; static waiting item #15 splits into waitingPipelines
    assert.equal(aggregated.activePipelines.length, 2)
    assert.equal(aggregated.waitingPipelines.length, 1)
    const p12 = aggregated.activePipelines.find((p) => p.taskKey === 'PROJ-12')!
    assert.ok(p12)
    // Chain: 你 -> issue-bot -> pm-bot -> dev-bot -> qa-bot -> dev-bot (R2) = 6 nodes, no folding, no duplicate heartbeat node
    assert.deepEqual(
      p12.relayChain.map((n) => `${n.displayName}:R${n.round}:${n.visualState}`),
      [
        '你:R1:completed',
        'issue-bot:R1:completed',
        'pm-bot:R1:completed',
        'dev-bot:R1:completed',
        'qa-bot:R1:completed',
        'dev-bot:R2:working'
      ]
    )
    assert.equal(p12.relayChain[4].chatAvailable, false, 'closed qa chat marks chatAvailable=false')
    assert.equal(p12.relayChain[0].links.length, 1, 'unsafe javascript: link filtered out')
    assert.equal(p12.workerPods.length, 1)
    assert.equal(p12.workerPods[0].terminalHandle, 'term_12')
    assert.equal(p12.workerPods[0].branch, 'feat/proj-12')
    assert.equal(p12.workerPods[0].workspaceKind, 'worktree')

    const prefixPipe = aggregated.waitingPipelines.find((p) => p.itemNumber === 15)!
    assert.deepEqual(
      prefixPipe.relayChain.map((n) => n.displayName),
      ['pm-bot', 'qa-bot']
    )

    const ownerPipe = aggregated.activePipelines.find((p) => p.itemNumber === 16)!
    assert.deepEqual(
      ownerPipe.relayChain.map((n) => `${n.roleKind}:${n.displayName}`),
      ['owner:你', 'bot:pm-bot']
    )

    // Multi-task isolation: two tasks dispatched from the same Home Chat must NOT leak events into each other
    const homeIsolation = aggregateDualZoneState({
      bots: [
        { id: 'bot-pm', name: 'pm-bot', paused: false },
        { id: 'bot-dev', name: 'dev-bot', paused: false },
        { id: 'bot-qa', name: 'qa-bot', paused: false }
      ],
      needsYouItems: [],
      activeItems: [
        {
          bot: { id: 'bot-dev', name: 'dev-bot', paused: false },
          rawItem: makeRawItem({
            uid: 'uid-iso-1',
            number: 201,
            status: 'in_progress',
            title: 'Task Alpha',
            chat: { id: 'chat-alpha', kind: 'chat', title: 'Task Alpha' },
            updatedAt: 2000
          })
        }
      ],
      messages: [
        {
          id: 'iso-1',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-pm-home',
          to_handle: 'orca_session_id:chat-alpha',
          subject: 'Alpha dispatch',
          body: 'Alpha work',
          created_at: '2026-12-14T10:00:00Z'
        },
        {
          id: 'iso-2',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-pm-home',
          to_handle: 'orca_session_id:chat-beta',
          subject: 'Beta dispatch',
          body: 'Beta work should not leak into Alpha',
          created_at: '2026-12-14T10:01:00Z'
        }
      ],
      worktrees: [],
      chatsByBotId: new Map([
        ['bot-pm', [{ id: 'chat-pm-home', title: 'Home', home: true, closed: false }]],
        ['bot-dev', [{ id: 'chat-alpha', title: 'Task Alpha', home: false, closed: false }]],
        ['bot-qa', [{ id: 'chat-beta', title: 'Task Beta', home: false, closed: false }]]
      ]),
      nowMs: 1_700_000_100_000
    })
    assert.equal(homeIsolation.activePipelines.length, 1)
    assert.deepEqual(
      homeIsolation.activePipelines[0].relayChain.map((n) => n.displayName),
      ['pm-bot', 'dev-bot']
    )

    // Status bar & cache truncation checks
    const sbActiveOnly = computeStatusBarState({
      items: [],
      activePipelines: [p12, prefixPipe],
      lastSyncedAt: 1_700_000_100_000,
      pollError: null,
      partialWarnings: [],
      pollIntervalSeconds: 15,
      notificationsEnabled: true
    })
    assert.equal(sbActiveOnly.text, 'Needs You: 0 · 2 运行中')
    assert.equal(sbActiveOnly.tone, 'neutral')

    const manyPipelines = Array.from({ length: 65 }, (_, i) => ({
      ...p12,
      pipelineKey: `task:P-${i}`,
      relayChain: p12.relayChain.map((n) => ({ ...n, handoffSummary: 'x'.repeat(240) }))
    }))
    const cached = truncateSnapshotForCache({
      items: [],
      activePipelines: manyPipelines,
      lastSyncedAt: 1_700_000_100_000,
      pollError: null,
      partialWarnings: [],
      pollIntervalSeconds: 15,
      notificationsEnabled: true
    })
    assert.equal(cached.activePipelines.length, 50)
    assert.ok((cached.activePipelines[0].relayChain[0].handoffSummary?.length ?? 0) <= 160)
  })

  test('AC-04 & AC-05 & AC-06 & AC-07 (worker): dual-zone transitions, selective bot chats, partial degradation, openChat & focusWorker', async () => {
    let itemStatus: 'in_progress' | 'needs_you' | 'done' = 'in_progress'
    let failWorktreePs = false
    let failInboxMsgs = false
    let failTerminalList = false
    let terminalSwitchOk = true
    let worktreeActivateCalls: string[] = []
    let terminalSwitchCalls: string[] = []
    let openChatReturnNotFound = false

    const { runner, calls } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({
          bots: [
            { id: 'bot-dev', name: 'dev-bot', paused: false },
            { id: 'bot-qa', name: 'qa-bot', paused: false },
            { id: 'bot-idle', name: 'idle-bot', paused: false }
          ]
        })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        if (failInboxMsgs) {
          throw new InboxRpcError('timeout', '调用 orca CLI 超时或已取消。')
        }
        return okJson({
          messages: [
            {
              id: 'm-1',
              type: 'handoff',
              from_handle: 'owner',
              to_handle: 'orca_session_id:chat-qa-10',
              thread_id: null,
              payload: JSON.stringify({
                botRequest: {
                  from: 'owner',
                  for: 'your owner',
                  kind: 'handoff: the job is yours now',
                  answer: 'orca orchestration reply --id m-1',
                  answerAppears: 'chat'
                }
              }),
              subject: '[PROJ-77] 发起测试',
              body: '请排查回归用例',
              created_at: '2026-12-14T11:00:00Z'
            },
            {
              id: 'm-2',
              type: 'handoff',
              from_handle: 'orca_session_id:chat-qa-10',
              to_handle: 'orca_session_id:chat-dev-77',
              thread_id: null,
              payload: JSON.stringify({
                botRequest: {
                  from: 'qa-bot',
                  for: 'your owner',
                  kind: 'handoff: the job is yours now',
                  answer: 'orca orchestration reply --id m-2',
                  answerAppears: 'chat'
                }
              }),
              subject: '[PROJ-77] 派发开发修复',
              body: '转交 dev-bot 处理',
              created_at: '2026-12-14T11:05:00Z'
            }
          ]
        })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        if (failWorktreePs) {
          return errJson('timeout', 'worktree ps timed out')
        }
        return okJson({
          worktrees:
            itemStatus === 'done'
              ? []
              : [
                  {
                    workspaceKind: 'git',
                    worktreeId: 'id:repo::/wt/77',
                    hostId: 'local',
                    bot: 'dev-bot',
                    botHome: false,
                    branch: 'refs/heads/fix/proj-77',
                    isArchived: false,
                    agents: [
                      {
                        paneKey: 'structured-agent-session-worker-77:pane',
                        parentPaneKey: 'structured-agent-session-chat-dev-77:pane',
                        state: 'working',
                        agentType: 'codex',
                        taskTitle: null,
                        displayName: null,
                        conversationName: '[PROJ-77] 修复边界条件',
                        prompt: 'You are working inside Orca...\n=== TASK ===\n# [PROJ-77] 修复边界条件',
                        stateStartedAt: 1_700_000_050_000
                      }
                    ]
                  }
                ]
        })
      }
      if (args[0] === 'terminal' && args[1] === 'list') {
        if (failTerminalList) {
          return errJson('timeout', 'terminal list timed out')
        }
        return okJson({
          terminals: [
            {
              handle: 'term_77',
              recordedPaneKey: 'structured-agent-session-worker-77:pane',
              worktreeId: 'id:repo::/wt/77',
              branch: 'fix/proj-77',
              connected: true,
              orphaned: false,
              executionHostId: 'local'
            }
          ]
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botId = args[args.indexOf('--bot') + 1]
        if (botId === 'bot-dev' && itemStatus !== 'done') {
          return okJson({
            items: [
              makeRawItem({
                uid: 'uid-77',
                number: 77,
                status: itemStatus,
                title: '[PROJ-77] 修复并发回归',
                chat: { id: 'chat-dev-77', kind: 'chat', title: 'qa-bot: [PROJ-77] 派发开发修复' },
                version: 1,
                updatedAt: 1_700_000_080_000
              })
            ],
            nextCursor: null
          })
        }
        return okJson({ items: [], nextCursor: null })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        return okJson({
          item: makeRawItem({
            uid: 'uid-77',
            number: 77,
            status: itemStatus,
            title: '[PROJ-77] 修复并发回归',
            chat: { id: 'chat-dev-77', kind: 'chat', title: 'qa-bot: [PROJ-77] 派发开发修复' },
            version: 1
          }),
          events: [{ id: 'ev-1', kind: 'commented', at: 1_700_000_080_000, data: { ask: {} } }]
        })
      }
      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        if (openChatReturnNotFound) {
          return errJson('not_found', 'Chat not found')
        }
        return okJson({ opened: true })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        const botId = args[args.indexOf('--bot') + 1]
        const includeAll = args.includes('--all')
        if (botId === 'bot-dev') {
          return okJson({ chats: [{ id: 'chat-dev-77', title: '[PROJ-77] 修复并发回归', closed: false }] })
        }
        if (botId === 'bot-qa') {
          return okJson({
            chats: includeAll ? [{ id: 'chat-qa-10', title: '[PROJ-77] 发起测试', closed: true }] : []
          })
        }
        return okJson({ chats: [] })
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        itemStatus = 'in_progress'
        return okJson({ accepted: true })
      }
      if (args[0] === 'terminal' && args[1] === 'switch') {
        const handle = args[args.indexOf('--terminal') + 1]
        terminalSwitchCalls.push(handle)
        return terminalSwitchOk ? okJson({ switched: true }) : errJson('not_found', 'Terminal closed')
      }
      if (args[0] === 'worktree' && args[1] === 'activate') {
        const wt = args[args.indexOf('--worktree') + 1]
        worktreeActivateCalls.push(wt)
        return okJson({ activated: true })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => 1_700_000_100_000 })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: true } })
    const worker = await mountWorker(workerModule, { host })
    await flushAsync()

    // 1. Initial state: PROJ-77 is in Lower Zone (activePipelines), idle-bot never gets `bot chats` polled
    const s1 = await worker.request('inbox.getState')
    assert.equal(s1.items.length, 0)
    assert.equal(s1.activePipelines.length, 1)
    assert.equal(s1.activePipelines[0].taskKey, 'PROJ-77')
    assert.equal(s1.activePipelines[0].workerPods.length, 1)
    assert.equal(s1.activePipelines[0].workerPods[0].terminalHandle, 'term_77')
    assert.equal(s1.activePipelines[0].workerPods[0].taskSummary, '[PROJ-77] 修复边界条件')
    assert.equal(
      calls.some((c) => c.args[0] === 'bot' && c.args[1] === 'chats' && !c.args.includes('--all')),
      false,
      'every bot chats call must pass --all'
    )
    assert.equal(
      calls.some((c) => c.args[0] === 'bot' && c.args[1] === 'chats' && c.args.includes('bot-idle')),
      false,
      'idle bot must NOT have bot chats polled'
    )

    // 2. AC-04: transition in_progress -> needs_you floats card to Upper Zone & triggers notification
    itemStatus = 'needs_you'
    const s2 = await worker.request('inbox.refresh')
    assert.equal(s2.items.length, 1)
    assert.equal(s2.activePipelines.length, 0)
    assert.equal(s2.items[0].relayChain?.some((n) => n.visualState === 'waiting_owner'), true)
    assert.equal(host.callsOf('notifications.show').length, 1)

    // 3. AC-04: submitReply removes from Upper Zone, next refresh shows in Lower Zone as in_progress
    const replyRes = await worker.request('inbox.submitReply', {
      uid: 'uid-77',
      itemNumber: 77,
      botId: 'bot-dev',
      chatId: 'chat-dev-77',
      expectedVersion: 1,
      expectedAskEventId: 'ev-1',
      submissionId: 'sub-77-1',
      answers: [],
      customText: 'Go ahead'
    })
    assert.equal(replyRes.snapshot.items.length, 0)
    const s3 = await worker.request('inbox.refresh')
    assert.equal(s3.items.length, 0)
    assert.equal(s3.activePipelines.length, 1)

    // 4. AC-07: partial degradation (worktree ps + orchestration inbox fail) preserves active item & zero pollError
    failWorktreePs = true
    failInboxMsgs = true
    const s4 = await worker.request('inbox.refresh')
    assert.equal(s4.pollError, null)
    assert.equal(s4.partialWarnings.length, 2)
    assert.equal(s4.activePipelines.length, 1)
    assert.equal(s4.activePipelines[0].workerPods.length, 0)

    // 4b. AC-07: terminal list failure degrades gracefully to null terminalHandle & records partialWarnings without blocking pods
    failWorktreePs = false
    failInboxMsgs = false
    failTerminalList = true
    const s4b = await worker.request('inbox.refresh')
    assert.equal(s4b.pollError, null)
    assert.equal(
      s4b.partialWarnings.some((w) => w.includes('terminal list')),
      true,
      'terminal list failure must be recorded in partialWarnings'
    )
    assert.equal(s4b.activePipelines.length, 1)
    assert.equal(s4b.activePipelines[0].workerPods.length, 1)
    assert.equal(s4b.activePipelines[0].workerPods[0].terminalHandle, null)
    failTerminalList = false

    // 5. AC-05: openChat rejects empty chatId & unavailable chatId without Home fallback
    await assert.rejects(
      () => worker.request('inbox.openChat', { botId: 'bot-dev', chatId: '' }),
      (err: unknown) => (err as { code?: string }).code === 'invalid_params'
    )
    openChatReturnNotFound = true
    await assert.rejects(
      () => worker.request('inbox.openChat', { botId: 'bot-dev', chatId: 'chat-dev-77' }),
      (err: unknown) => (err as { code?: string }).code === 'unavailable'
    )

    // 6. AC-05: focusWorker (terminal switch -> worktree activate fallback -> folder-workspace rejection)
    const f1 = await worker.request('inbox.focusWorker', {
      terminalHandle: 'term_77',
      worktreeId: 'id:repo::/wt/77',
      workspaceKind: 'worktree'
    })
    assert.deepEqual(f1, { ok: true, method: 'terminal' })
    assert.deepEqual(terminalSwitchCalls, ['term_77'])

    terminalSwitchOk = false
    const f2 = await worker.request('inbox.focusWorker', {
      terminalHandle: 'term_77',
      worktreeId: 'id:repo::/wt/77',
      workspaceKind: 'worktree'
    })
    assert.deepEqual(f2, { ok: true, method: 'worktree' })
    assert.deepEqual(worktreeActivateCalls, ['id:repo::/wt/77'])

    await assert.rejects(
      () =>
        worker.request('inbox.focusWorker', {
          terminalHandle: null,
          worktreeId: 'folder:123',
          workspaceKind: 'folder-workspace'
        }),
      (err: unknown) => (err as { code?: string }).code === 'unavailable'
    )

    // 7. AC-06: done item + no active worktree -> 0+0 empty (and terminal list is NOT called when no active local agents)
    failWorktreePs = false
    failInboxMsgs = false
    itemStatus = 'done'
    const termListCallsBeforeIdle = calls.filter((c) => c.args[0] === 'terminal' && c.args[1] === 'list').length
    const s5 = await worker.request('inbox.refresh')
    assert.equal(s5.items.length, 0)
    assert.equal(s5.activePipelines.length, 0)
    const termListCallsAfterIdle = calls.filter((c) => c.args[0] === 'terminal' && c.args[1] === 'list').length
    assert.equal(termListCallsAfterIdle, termListCallsBeforeIdle, 'terminal list must not run when no active worktrees exist')

    await worker.deactivate()
  })

  test('regression (Blocking-1): 3-hop taskless chain with real CLI botRequest.for==="your owner", partial bot chats degradation, and Phase 2 chatId-only discovery', async () => {
    let failDevChats = false
    let failQaChats = false

    const realCliMessages = [
      {
        id: 'msg-hop-1',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-pm-closed',
        to_handle: 'orca_session_id:chat-dev-closed',
        thread_id: null,
        subject: '整理验收范围并交接开发',
        body: '请完成表单校验逻辑并在完成后转交测试',
        payload: JSON.stringify({
          botRequest: {
            from: 'pm-bot',
            for: 'your owner',
            kind: 'handoff: the job is yours now',
            answer: 'orca orchestration reply --id msg-hop-1',
            answerAppears: 'chat'
          }
        }),
        sequence: 1,
        created_at: '2026-12-14T08:00:00Z'
      },
      {
        id: 'msg-hop-1-ack',
        type: 'status',
        from_handle: 'orca_session_id:chat-dev-closed',
        to_handle: 'run:run-pm-1',
        thread_id: null,
        subject: '已接收开发任务',
        body: '开始实现表单校验逻辑',
        payload: JSON.stringify({
          botAnswer: {
            from: 'dev-bot',
            answers: ['accepted'],
            next: 'implementing'
          }
        }),
        sequence: 2,
        created_at: '2026-12-14T08:05:00Z'
      },
      {
        id: 'msg-hop-2',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-dev-closed',
        to_handle: 'orca_session_id:chat-qa-open',
        thread_id: null,
        subject: '提交实现并交接 QA 回归',
        body: '代码已推送至分支，请执行回归验收 https://github.com/example/repo/pull/55',
        payload: JSON.stringify({
          botRequest: {
            from: 'dev-bot',
            for: 'your owner',
            kind: 'handoff: the job is yours now',
            answer: 'orca orchestration reply --id msg-hop-2',
            answerAppears: 'chat'
          }
        }),
        sequence: 3,
        created_at: '2026-12-14T08:15:00Z'
      },
      // Unrelated old task from idle-bot to dev-bot on a different closed chat -> must NOT leak or trigger idle-bot polling
      {
        id: 'msg-unrelated',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-idle-old',
        to_handle: 'orca_session_id:chat-dev-other',
        thread_id: null,
        subject: '历史已完结巡检',
        body: '与当前链路无关',
        payload: JSON.stringify({
          botRequest: {
            from: 'idle-bot',
            for: 'your owner',
            kind: 'handoff: the job is yours now',
            answer: 'orca orchestration reply --id msg-unrelated',
            answerAppears: 'chat'
          }
        }),
        sequence: 0,
        created_at: '2026-12-13T08:00:00Z'
      }
    ]

    const botsList = [
      { id: 'bot-pm', name: 'pm-bot', paused: false },
      { id: 'bot-dev', name: 'dev-bot', paused: false },
      { id: 'bot-qa', name: 'qa-bot', paused: false },
      { id: 'bot-idle', name: 'idle-bot', paused: false }
    ]

    // Scenario C (unit verification on Phase 2 parsedPreview): empty chatLookup yields toActor === null
    // while preserving exact fromChatId / toChatId and rejecting "your owner" / "my owner" placeholders.
    const previewEvents = extractOrchestrationRecords(
      [
        ...realCliMessages,
        {
          id: 'msg-placeholder-defense',
          type: 'handoff',
          from_handle: 'dispatch:orca_session_id:chat-dispatch-1',
          to_handle: 'bot:  YOUR OWNER  ',
          payload: JSON.stringify({
            botRequest: {
              from: '  My Owner  ',
              for: 'your owner',
              kind: 'handoff: the job is yours now'
            }
          }),
          sequence: 9,
          created_at: '2026-12-14T08:20:00Z'
        }
      ],
      botsList,
      new Map(),
      1_700_000_100_000
    )
    const hop1Preview = previewEvents.find((e) => e.id === 'msg-hop-1')!
    assert.equal(hop1Preview.fromChatId, 'chat-pm-closed')
    assert.equal(hop1Preview.toChatId, 'chat-dev-closed')
    assert.equal(hop1Preview.fromActor?.botId, 'bot-pm')
    assert.equal(hop1Preview.toActor, null, 'toActor must be null when chatLookup is empty and botRequest.for is "your owner"')

    const ackPreview = previewEvents.find((e) => e.id === 'msg-hop-1-ack')!
    assert.equal(ackPreview.fromChatId, 'chat-dev-closed')
    assert.equal(ackPreview.toChatId, null, 'run:* handle must not produce a chatId')
    assert.equal(ackPreview.toActor, null)

    const defensePreview = previewEvents.find((e) => e.id === 'msg-placeholder-defense')!
    assert.equal(defensePreview.fromChatId, 'chat-dispatch-1')
    assert.equal(defensePreview.fromActor, null, '"My Owner" placeholder must neither create a ghost bot nor insert owner "你"')
    assert.equal(defensePreview.toActor, null, '"bot: YOUR OWNER" placeholder must be filtered out')

    const { runner, calls } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: botsList })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return okJson({ messages: realCliMessages })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return okJson({ worktrees: [] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botId = args[args.indexOf('--bot') + 1]
        if (botId === 'bot-qa') {
          return okJson({
            items: [
              makeRawItem({
                uid: 'uid-qa-chain',
                number: 301,
                status: 'in_progress',
                title: '执行表单校验回归验收',
                description: '正在核对边界用例',
                chat: { id: 'chat-qa-open', kind: 'chat', title: '执行表单校验回归验收' },
                updatedAt: 1_700_000_090_000
              })
            ],
            nextCursor: null
          })
        }
        return okJson({ items: [], nextCursor: null })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        const botId = args[args.indexOf('--bot') + 1]
        const includeAll = args.includes('--all')
        if (botId === 'bot-pm') {
          return okJson({
            chats: [
              { id: 'chat-pm-home', title: 'Home', home: true, closed: false },
              ...(includeAll
                ? [{ id: 'chat-pm-closed', title: null, home: false, closed: true, reason: 'finished' }]
                : [])
            ]
          })
        }
        if (botId === 'bot-dev') {
          if (failDevChats) {
            return errJson('timeout', 'bot chats dev-bot timed out')
          }
          return okJson({
            chats: [
              { id: 'chat-dev-home', title: 'Home', home: true, closed: false },
              ...(includeAll
                ? [{ id: 'chat-dev-closed', title: null, home: false, closed: true, reason: 'finished' }]
                : [])
            ]
          })
        }
        if (botId === 'bot-qa') {
          if (failQaChats) {
            return errJson('timeout', 'bot chats qa-bot timed out')
          }
          return okJson({
            chats: [
              { id: 'chat-qa-home', title: 'Home', home: true, closed: false },
              { id: 'chat-qa-open', title: '执行表单校验回归验收', home: false, closed: false }
            ]
          })
        }
        return okJson({ chats: [] })
      }
      throw new Error(`Unexpected args: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => 1_700_000_100_000 })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      await flushAsync()
      // Scenario A & Scenario C (integration): Phase 2 discovers bot-dev and bot-pm via toChatId/fromChatId
      // even though toActor === null in parsedPreview, and renders all 3 hops with zero "your owner" nodes.
      const stateA = await worker.request('inbox.getState')
      assert.equal(stateA.activePipelines.length, 1)
      const pipeA = stateA.activePipelines[0]
      assert.deepEqual(
        pipeA.relayChain.map((n) => `${n.displayName}:${n.visualState}:${n.chatAvailable}`),
        [
          'pm-bot:completed:false',
          'dev-bot:completed:false',
          'qa-bot:waiting:true'
        ]
      )
      assert.deepEqual(
        pipeA.relayChain.map((n) => n.chatId),
        ['chat-pm-closed', 'chat-dev-closed', 'chat-qa-open']
      )
      assert.equal(
        pipeA.relayChain.some(
          (n) =>
            n.displayName.toLowerCase().includes('owner') ||
            (n.botId ?? '').toLowerCase().includes('owner') ||
            n.roleKind === 'owner'
        ),
        false,
        'relayChain must never contain "your owner" or false "你" nodes'
      )
      const polledChatBots = calls
        .filter((c) => c.args[0] === 'bot' && c.args[1] === 'chats')
        .map((c) => {
          assert.equal(c.args.includes('--all'), true, 'bot chats must include --all')
          return c.args[c.args.indexOf('--bot') + 1]
        })
        .sort()
      assert.deepEqual(polledChatBots, ['bot-dev', 'bot-pm', 'bot-qa'])

      // Scenario B: dev-bot `bot chats` partial degradation (timeout/error) ->
      // zero "your owner" ghost capsule, zero false "你", partialWarnings recorded, resolvable hops intact!
      failDevChats = true
      const stateB = await worker.request('inbox.refresh')
      assert.equal(stateB.pollError, null)
      assert.equal(
        stateB.partialWarnings.some((w) => w.includes('dev-bot')),
        true,
        'dev-bot bot chats failure must be recorded in partialWarnings'
      )
      assert.equal(stateB.activePipelines.length, 1)
      const pipeB = stateB.activePipelines[0]
      assert.equal(
        pipeB.relayChain.some(
          (n) =>
            n.displayName.toLowerCase().includes('owner') ||
            (n.botId ?? '').toLowerCase().includes('owner') ||
            n.roleKind === 'owner'
        ),
        false,
        'degraded bot chats must never inject "your owner" or "你"'
      )
      assert.deepEqual(
        pipeB.relayChain.map((n) => `${n.displayName}:${n.visualState}:${n.chatAvailable}`),
        [
          'pm-bot:completed:false',
          'dev-bot:completed:false',
          'qa-bot:waiting:true'
        ]
      )

      // Scenario B2: both dev-bot and qa-bot `bot chats` degrade -> still zero "your owner" and zero "你"
      failQaChats = true
      const stateB2 = await worker.request('inbox.refresh')
      const pipeB2 = stateB2.activePipelines[0]
      assert.equal(
        pipeB2.relayChain.some(
          (n) =>
            n.displayName.toLowerCase().includes('owner') ||
            (n.botId ?? '').toLowerCase().includes('owner') ||
            n.roleKind === 'owner'
        ),
        false
      )
      assert.deepEqual(
        pipeB2.relayChain.map((n) => n.displayName),
        ['pm-bot', 'dev-bot', 'qa-bot']
      )
    } finally {
      await worker.deactivate()
    }
  })

  test('regression (Blocking-2 & Non-Blocking-1 & Non-Blocking-2): terminal binding priority, botHome filtering, summary fallbacks, and updatedAt descending pipelineKey dedupe', () => {
    const bots = [
      { id: 'bot-dev', name: 'dev-bot', paused: false },
      { id: 'bot-qa', name: 'qa-bot', paused: false }
    ]

    // 1. Terminal binding priority (recordedPaneKey > exact worktreeId > null) + botHome filtering + conversationName/prompt summary fallbacks
    const pods = normalizeLocalWorktrees(
      [
        // Filtered out: botHome === true even when agent is working
        {
          workspaceKind: 'folder-workspace',
          worktreeId: 'folder:bot-dev-home',
          hostId: 'local',
          bot: 'dev-bot',
          botHome: true,
          isArchived: false,
          agents: [
            {
              paneKey: 'structured-agent-session-home:1',
              state: 'working',
              agentType: 'antigravity',
              conversationName: 'Bot Home Session',
              prompt: 'Home prompt'
            }
          ]
        },
        // Worktree A: matches terminal by exact recordedPaneKey === agent.paneKey, uses conversationName fallback
        {
          workspaceKind: 'git',
          worktreeId: 'id:repo::/wt/alpha',
          hostId: 'local',
          bot: 'dev-bot',
          botHome: false,
          branch: 'refs/heads/feat/alpha',
          isArchived: false,
          agents: [
            {
              paneKey: 'pane-alpha-exact',
              state: 'working',
              agentType: 'codex',
              taskTitle: null,
              displayName: null,
              conversationName: '[PROJ-201] 实现终端精准关联',
              prompt: 'raw prompt ignored when conversationName exists'
            }
          ]
        },
        // Worktree B: structured session paneKey doesn't match PTY paneKey -> falls back to exact worktreeId; uses prompt fallback after === TASK === for summary and branch for taskKey
        {
          workspaceKind: 'git',
          worktreeId: 'id:repo::/wt/beta',
          hostId: 'local',
          bot: 'dev-bot',
          botHome: false,
          branch: 'refs/heads/feat/PROJ-202-prompt-fallback',
          isArchived: false,
          agents: [
            {
              paneKey: 'structured-agent-session-beta:pane',
              state: 'working',
              agentType: 'antigravity',
              taskTitle: null,
              displayName: null,
              conversationName: '',
              prompt:
                'You are working inside Orca, a multi-agent IDE.\n=== TASK ===\n# 任务：[PROJ-202] 验证提示词摘要回退\n详细步骤说明'
            }
          ]
        },
        // Worktree C: pure structured session with no terminal in that worktree -> terminalHandle stays null (never cross-binds unrelated worktree terminal)
        {
          workspaceKind: 'git',
          worktreeId: 'id:repo::/wt/gamma',
          hostId: 'local',
          bot: 'qa-bot',
          botHome: false,
          branch: 'refs/heads/feat/gamma',
          isArchived: false,
          agents: [
            {
              paneKey: 'structured-agent-session-gamma:pane',
              state: 'working',
              agentType: 'antigravity',
              conversationName: '[PROJ-203] 纯结构化会话验收'
            }
          ]
        }
      ],
      bots,
      1_700_000_000_000,
      [
        // Unclaimed terminal in another worktree -> must NOT cross-bind to gamma
        {
          handle: 'term_unrelated_wt',
          recordedPaneKey: 'pty-unrelated',
          worktreeId: 'id:repo::/wt/unrelated',
          connected: true,
          orphaned: false,
          executionHostId: 'local'
        },
        // Worktree alpha has two terminals: one orphaned worktree match and one exact recordedPaneKey match -> exact paneKey wins
        {
          handle: 'term_alpha_other_pane',
          recordedPaneKey: 'pty-other',
          worktreeId: 'id:repo::/wt/alpha',
          connected: true,
          orphaned: false,
          executionHostId: 'local'
        },
        {
          handle: 'term_alpha_exact',
          recordedPaneKey: 'pane-alpha-exact',
          worktreeId: 'id:repo::/wt/alpha',
          connected: true,
          orphaned: false,
          executionHostId: 'local'
        },
        // Worktree beta fallback terminal
        {
          handle: 'term_beta_wt',
          recordedPaneKey: 'pty-beta-shell',
          worktreeId: 'id:repo::/wt/beta',
          connected: true,
          orphaned: true,
          executionHostId: 'local'
        }
      ]
    )

    assert.equal(pods.length, 3, 'botHome===true must be excluded')
    const podAlpha = pods.find((p) => p.taskKey === 'PROJ-201')!
    assert.equal(podAlpha.pod.terminalHandle, 'term_alpha_exact')
    assert.equal(podAlpha.pod.taskSummary, '[PROJ-201] 实现终端精准关联')

    const podBeta = pods.find((p) => p.taskKey === 'PROJ-202')!
    assert.equal(podBeta.pod.terminalHandle, 'term_beta_wt')
    assert.equal(podBeta.pod.taskSummary, '任务：[PROJ-202] 验证提示词摘要回退')

    const podGamma = pods.find((p) => p.taskKey === 'PROJ-203')!
    assert.equal(podGamma.pod.terminalHandle, null)

    // 1b. Pass 2 uniqueness constraint:
    // - Same worktreeId with 2 structured Agents + 1 unrelated pty-shell-1 terminal -> both keep terminalHandle: null
    // - Same worktreeId with 1 structured Agent + 2 unclaimed terminals -> keeps terminalHandle: null
    const ambiguousPods = normalizeLocalWorktrees(
      [
        {
          workspaceKind: 'git',
          worktreeId: 'id:repo::/wt/two-agents-one-pty',
          hostId: 'local',
          bot: 'dev-bot',
          botHome: false,
          branch: 'refs/heads/feat/multi-agent',
          isArchived: false,
          agents: [
            {
              paneKey: 'structured-agent-session-a1:pane',
              state: 'working',
              agentType: 'antigravity',
              conversationName: '[PROJ-204] 结构化代理 1'
            },
            {
              paneKey: 'structured-agent-session-a2:pane',
              state: 'working',
              agentType: 'codex',
              conversationName: '[PROJ-205] 结构化代理 2'
            }
          ]
        },
        {
          workspaceKind: 'git',
          worktreeId: 'id:repo::/wt/one-agent-two-ptys',
          hostId: 'local',
          bot: 'qa-bot',
          botHome: false,
          branch: 'refs/heads/feat/multi-pty',
          isArchived: false,
          agents: [
            {
              paneKey: 'structured-agent-session-b1:pane',
              state: 'working',
              agentType: 'antigravity',
              conversationName: '[PROJ-206] 单代理双终端工作区'
            }
          ]
        }
      ],
      bots,
      1_700_000_000_000,
      [
        {
          handle: 'term_unrelated_shell',
          recordedPaneKey: 'pty-shell-1',
          worktreeId: 'id:repo::/wt/two-agents-one-pty',
          connected: true,
          orphaned: false,
          executionHostId: 'local'
        },
        {
          handle: 'term_multi_1',
          recordedPaneKey: 'pty-shell-a',
          worktreeId: 'id:repo::/wt/one-agent-two-ptys',
          connected: true,
          orphaned: false,
          executionHostId: 'local'
        },
        {
          handle: 'term_multi_2',
          recordedPaneKey: 'pty-shell-b',
          worktreeId: 'id:repo::/wt/one-agent-two-ptys',
          connected: true,
          orphaned: false,
          executionHostId: 'local'
        }
      ]
    )
    assert.equal(ambiguousPods.length, 3)
    assert.equal(
      ambiguousPods.find((p) => p.taskKey === 'PROJ-204')!.pod.terminalHandle,
      null,
      '2 unbound agents + 1 pty-shell-1 terminal must not bind unrelated shell to agent 1'
    )
    assert.equal(
      ambiguousPods.find((p) => p.taskKey === 'PROJ-205')!.pod.terminalHandle,
      null,
      '2 unbound agents + 1 pty-shell-1 terminal must not bind unrelated shell to agent 2'
    )
    assert.equal(
      ambiguousPods.find((p) => p.taskKey === 'PROJ-206')!.pod.terminalHandle,
      null,
      '1 unbound agent + 2 unclaimed terminals must stay null and fall back to worktree activate'
    )

    // 2. Non-Blocking-2: Multi-bot items sharing the same pipelineKey keep the highest updatedAt regardless of input order
    const deduped = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        // Older dev-bot item placed FIRST in input array
        {
          bot: bots[0],
          rawItem: makeRawItem({
            uid: 'uid-shared-old',
            number: 801,
            status: 'waiting',
            title: '[PROJ-888] 联调支付回调',
            chat: { id: 'chat-dev-888', kind: 'chat', title: '[PROJ-888] 联调支付回调' },
            updatedAt: 1_000
          })
        },
        // Newer qa-bot item placed SECOND in input array
        {
          bot: bots[1],
          rawItem: makeRawItem({
            uid: 'uid-shared-new',
            number: 802,
            status: 'in_progress',
            title: '[PROJ-888] 验收支付回调',
            chat: { id: 'chat-qa-888', kind: 'chat', title: '[PROJ-888] 验收支付回调' },
            updatedAt: 9_000
          })
        }
      ],
      messages: [],
      worktrees: [],
      terminals: [],
      chatsByBotId: new Map(),
      nowMs: 10_000
    })

    assert.equal(deduped.activePipelines.length, 1)
    assert.equal(deduped.activePipelines[0].pipelineKey, 'task:PROJ-888')
    assert.equal(deduped.activePipelines[0].currentBotId, 'bot-qa')
    assert.equal(deduped.activePipelines[0].itemNumber, 802)
    assert.equal(deduped.activePipelines[0].updatedAt, 9_000)
  })

  test('REQ-13 (Bug 1, Bug 2, Bug 3 & Three-Zone Node Inspector): blocks body taskKey & cross-team bleed, captures working botHome signals, distinguishes static waiting vs true working, and rolls up orphan waiting items into completedPipelines', () => {
    const nowMs = 1_700_100_000_000
    const bots = [
      { id: 'bot-lead', name: 'lead-bot', paused: false },
      { id: 'bot-pm', name: 'pm-bot', paused: false },
      { id: 'bot-dev', name: 'dev-bot', paused: false },
      { id: 'bot-qa', name: 'qa-bot', paused: false },
      { id: 'bot-ext', name: 'ext-bot', paused: false }
    ]

    // Bug 1a: orchestration message body mentions `[TEAMB-4289]` as an example while subject has no taskKey or has `[ORCA-REQ-13]`
    const records = extractOrchestrationRecords(
      [
        {
          id: 'm-body-example',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-pm-req13',
          to_handle: 'orca_session_id:chat-dev-req13',
          subject: '拆解沙盒面板升级方案',
          body: '请参考之前立项说明里的举例词（如 [TEAMB-4289]），严禁把正文举例当成本单 taskKey。',
          payload: JSON.stringify({ botRequest: { from: 'pm-bot', for: 'your owner' } }),
          sequence: 1,
          created_at: '2026-12-14T10:00:00Z'
        }
      ],
      bots,
      new Map(),
      nowMs
    )
    assert.equal(
      records[0].taskKey,
      null,
      'Bug 1a: extractOrchestrationRecords must NOT extract [TEAMB-4289] from message.body'
    )

    // Bug 1b + Bug 2 + Bug 3 + AC-01/03/04/05/06 combined domain aggregation check:
    const chatsByBotId = new Map([
      [
        'bot-lead',
        [
          {
            id: 'chat-lead-home',
            title: 'Home',
            home: true,
            closed: false,
            lastAsked: '帮我评估一下 v0.3.0 架构方案',
            lastSaid: '### 评估结论\n- 采用沙盒 HTML 面板\n- 保持最小权限不变',
            lastActivityAt: nowMs - 10_000
          }
        ]
      ],
      [
        'bot-pm',
        [
          {
            id: 'chat-pm-home',
            title: 'Home',
            home: true,
            closed: false
          },
          {
            id: 'chat-pm-done-12',
            title: '[ORCA-REQ-12] 立项归口',
            home: false,
            closed: true,
            lastSaid: '已完成需求立项并派发 dev-bot。'
          }
        ]
      ],
      [
        'bot-dev',
        [
          {
            id: 'chat-dev-wait-static',
            title: '[ORCA-REQ-20] 等待外部审批窗口',
            home: false,
            closed: false,
            lastSaid: '代码已准备就绪，等待窗口开启。'
          },
          {
            id: 'chat-dev-done-12',
            title: '[ORCA-REQ-12] 实现修复',
            home: false,
            closed: true,
            lastSaid: '已提交 PR #50 并转交 qa-bot。'
          }
        ]
      ],
      [
        'bot-qa',
        [
          {
            id: 'chat-qa-done-12',
            title: '[ORCA-REQ-12] 终审通过',
            home: false,
            closed: true,
            lastSaid: '### 验收通过\n全部 7 条 AC 均已核验通过。'
          }
        ]
      ],
      [
        'bot-ext',
        [
          {
            id: 'chat-ext-4289',
            title: '[TEAMB-4289] 外部团队独立单据',
            home: false,
            closed: false
          }
        ]
      ]
    ])

    const state = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        // 1) Item whose description mentions `[TEAMB-4289]` in body, with static `waiting` status and structured `wait: { text, at }`
        {
          bot: bots[2], // dev-bot
          rawItem: makeRawItem({
            uid: 'uid-static-wait',
            number: 20,
            status: 'waiting',
            title: '跟进灰度窗口开启',
            description: '## 背景说明\n注意不要像 [TEAMB-4289] 那样把 Markdown 源码截断成乱码。',
            wait: { text: '等待运维开启灰度流量开关', at: nowMs - 30_000 },
            chat: { id: 'chat-dev-wait-static', kind: 'chat', title: '[ORCA-REQ-20] 等待外部审批窗口' },
            updatedAt: nowMs - 30_000
          })
        },
        // 2) Upstream orphan `waiting` item on `[ORCA-REQ-12]` whose downstream `qa-bot` item is already `done`!
        {
          bot: bots[1], // pm-bot
          rawItem: makeRawItem({
            uid: 'uid-orphan-wait-12',
            number: 120,
            status: 'waiting',
            title: '[ORCA-REQ-12] 等待研发与测试回传',
            description: '这是上游忘记关闭的孤儿 waiting 单',
            wait: null,
            chat: { id: 'chat-pm-done-12', kind: 'chat', title: '[ORCA-REQ-12] 立项归口' },
            updatedAt: nowMs - 500_000
          })
        },
        // 3) Downstream `done` items on `[ORCA-REQ-12]`
        {
          bot: bots[2], // dev-bot
          rawItem: makeRawItem({
            uid: 'uid-dev-done-12',
            number: 121,
            status: 'done',
            title: '[ORCA-REQ-12] 完成核心实现',
            closeNote: '核心实现与单测已完成',
            chat: { id: 'chat-dev-done-12', kind: 'chat', title: '[ORCA-REQ-12] 实现修复' },
            updatedAt: nowMs - 300_000,
            closedAt: nowMs - 300_000
          })
        },
        {
          bot: bots[3], // qa-bot
          rawItem: makeRawItem({
            uid: 'uid-qa-done-12',
            number: 122,
            status: 'done',
            title: '[ORCA-REQ-12] 终审验收结案',
            closeNote: 'QA 终审通过，准予合入。',
            chat: { id: 'chat-qa-done-12', kind: 'chat', title: '[ORCA-REQ-12] 终审通过' },
            updatedAt: nowMs - 120_000,
            closedAt: nowMs - 120_000
          })
        }
      ],
      messages: [
        // Cross-team upstream contamination attempt: chat-ext-4289 ([TEAMB-4289]) sent a taskless message to chat-dev-wait-static ([ORCA-REQ-20])
        {
          id: 'm-cross-team-bleed',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-ext-4289',
          to_handle: 'orca_session_id:chat-dev-wait-static',
          subject: '顺手同步一条参考信息',
          body: '来自外部团队会话的消息',
          payload: JSON.stringify({ botRequest: { from: 'ext-bot', for: 'your owner' } }),
          sequence: 1,
          created_at: '2026-12-14T09:00:00Z'
        },
        // Valid chain for ORCA-REQ-12: pm-bot -> dev-bot -> qa-bot
        {
          id: 'm-12-1',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-pm-done-12',
          to_handle: 'orca_session_id:chat-dev-done-12',
          subject: '[ORCA-REQ-12] 派发研发实现',
          body: '请按规格完成编码',
          payload: JSON.stringify({ botRequest: { from: 'pm-bot', for: 'your owner' } }),
          sequence: 2,
          created_at: '2026-12-14T09:10:00Z'
        },
        {
          id: 'm-12-2',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-dev-done-12',
          to_handle: 'orca_session_id:chat-qa-done-12',
          subject: '[ORCA-REQ-12] 提请 QA 验收',
          body: 'PR 已就绪请验收',
          payload: JSON.stringify({ botRequest: { from: 'dev-bot', for: 'your owner' } }),
          sequence: 3,
          created_at: '2026-12-14T09:30:00Z'
        }
      ],
      worktrees: [
        // Bug 2: Owner is actively chatting directly with `lead-bot` (`botHome === true`, `agent.state === 'working'`), with NO Bot Item and NO external worktree!
        {
          workspaceKind: 'folder-workspace',
          worktreeId: 'folder:lead-bot-home',
          hostId: 'local',
          bot: 'lead-bot',
          botHome: true,
          isArchived: false,
          lastActivityAt: nowMs - 10_000,
          agents: [
            {
              paneKey: 'structured-agent-session-chat-lead-home:1',
              orcaSessionId: 'chat-lead-home',
              state: 'working',
              agentType: 'antigravity',
              prompt: '帮我评估一下 v0.3.0 架构方案',
              stateStartedAt: nowMs - 15_000
            }
          ]
        }
      ],
      terminals: [],
      chatsByBotId,
      nowMs
    })

    // Verify Bug 2 fix (AC-04): `lead-bot` active botHome chat appears in `activePipelines` as `[你] ➔ [lead-bot (working)]` with 0 child WorkerPods!
    const leadPipe = state.activePipelines.find((p) => p.currentBotId === 'bot-lead')
    assert.ok(leadPipe, 'Bug 2: working botHome session must appear in activePipelines')
    assert.equal(leadPipe.status, 'working')
    assert.equal(leadPipe.workerPods.length, 0, 'botHome must NOT attach as a child WorkerPod')
    assert.deepEqual(
      leadPipe.relayChain.map((n) => `${n.displayName}:${n.visualState}`),
      ['你:completed', 'lead-bot:working']
    )
    assert.match(leadPipe.relayChain[1].outputMarkdown ?? '', /采用沙盒 HTML 面板/)

    // Verify Bug 1b + Bug 3a fix (AC-05 & AC-06):
    // `ORCA-REQ-20` did NOT pick up `TEAMB-4289` from description AND truncated upstream `ext-bot` (`TEAMB-4289`),
    // AND static `waiting` node is routed to `waitingPipelines` with `visualState === 'waiting'` (NOT spinning) and `waitingNote` from `rawItem.wait.text` (NOT `description`)!
    const waitPipe = state.waitingPipelines.find((p) => p.taskKey === 'ORCA-REQ-20')
    assert.ok(waitPipe, 'ORCA-REQ-20 static waiting pipeline must exist in waitingPipelines')
    assert.equal(
      state.activePipelines.some((p) => p.taskKey === 'ORCA-REQ-20'),
      false,
      'static waiting ORCA-REQ-20 must not remain in activePipelines'
    )
    assert.equal(waitPipe.waitingNote, '等待运维开启灰度流量开关')
    assert.equal(
      waitPipe.relayChain.some((n) => n.botId === 'bot-ext'),
      false,
      'Bug 1b: upstream chat with different taskKey [TEAMB-4289] must be strictly truncated'
    )
    const lastWaitNode = waitPipe.relayChain[waitPipe.relayChain.length - 1]
    assert.equal(lastWaitNode.visualState, 'waiting', 'Bug 3a: static waiting must NOT have working/active spinner state')
    assert.equal(lastWaitNode.waitingNote, '等待运维开启灰度流量开关')

    // Verify Bug 3b fix (AC-01 & AC-05):
    // `ORCA-REQ-12` orphan upstream `waiting` item (#120) is NOT in `activePipelines` — rolled up into `completedPipelines`!
    assert.equal(
      state.activePipelines.some((p) => p.taskKey === 'ORCA-REQ-12'),
      false,
      'Bug 3b: orphan waiting item on completed taskKey must NOT linger in activePipelines'
    )
    const completedList = (state as { completedPipelines?: Array<{ taskKey: string | null; currentBotId: string; relayChain: Array<{ displayName: string; visualState: string; outputMarkdown?: string | null }> }> }).completedPipelines ?? []
    assert.equal(completedList.length, 1, 'AC-01: completedPipelines must include recent done chain')
    assert.equal(completedList[0].taskKey, 'ORCA-REQ-12')
    assert.equal(completedList[0].currentBotId, 'bot-qa')
    assert.deepEqual(
      completedList[0].relayChain.map((n) => `${n.displayName}:${n.visualState}`),
      ['pm-bot:completed', 'dev-bot:completed', 'qa-bot:completed']
    )
    assert.match(completedList[0].relayChain[2].outputMarkdown ?? '', /全部 7 条 AC 均已核验通过/)

    // Multi-round same-chatId guard: if a coordinator bot reuses the same non-home chatId across R1 -> R2 while working,
    // ONLY the latest round (R2) may light up as `working`; R1 must stay `completed`!
    const multiRoundChain = buildRelayChain({
      currentBot: { id: 'bot-lead', name: 'lead-bot' },
      currentChatId: 'chat-lead-shared',
      isWaitingOwner: false,
      isTailWorking: true,
      updatedAt: nowMs,
      events: [
        {
          id: 'mr-1',
          type: 'handoff',
          sequence: 1,
          timestamp: nowMs - 200_000,
          threadId: null,
          taskKey: 'ORCA-REQ-99',
          fromChatId: 'chat-lead-shared',
          toChatId: 'chat-dev-99',
          fromActor: { roleKind: 'bot', botId: 'bot-lead', displayName: 'lead-bot', chatId: 'chat-lead-shared' },
          toActor: { roleKind: 'bot', botId: 'bot-dev', displayName: 'dev-bot', chatId: 'chat-dev-99' },
          subject: '派发实现',
          bodyMarkdown: '请实现',
          summary: '请实现',
          links: []
        },
        {
          id: 'mr-2',
          type: 'handoff',
          sequence: 2,
          timestamp: nowMs - 100_000,
          threadId: null,
          taskKey: 'ORCA-REQ-99',
          fromChatId: 'chat-dev-99',
          toChatId: 'chat-lead-shared',
          fromActor: { roleKind: 'bot', botId: 'bot-dev', displayName: 'dev-bot', chatId: 'chat-dev-99' },
          toActor: { roleKind: 'bot', botId: 'bot-lead', displayName: 'lead-bot', chatId: 'chat-lead-shared' },
          subject: '回传结果',
          bodyMarkdown: '已完成',
          summary: '已完成',
          links: []
        }
      ],
      titleCandidates: [],
      botsByNameLower: new Map(),
      openChatIdsByBotId: new Map(),
      fetchedChatsBotIds: new Set(),
      workingChatIds: new Set(['chat-lead-shared'])
    })
    assert.deepEqual(
      multiRoundChain.map((n) => `${n.displayName}:R${n.round}:${n.visualState}`),
      ['lead-bot:R1:completed', 'dev-bot:R1:completed', 'lead-bot:R2:working']
    )
  })

  test('REQ-13 (Worker Avatars RPC & Three-Zone Poll): caches avatars by mtimeMs, supports botIds filter & missing avatar fallback, never puts Base64 into snapshot/storage, and polls three zones end-to-end', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-inbox-avatars-test-'))
    // Minimal valid 1x1 PNG bytes (67 bytes)
    const png1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
    const png2 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )

    try {
      const devDir = path.join(tmpDir, 'developer')
      const qaDir = path.join(tmpDir, 'qa')
      const noAvatarDir = path.join(tmpDir, 'pm-without-avatar')
      await fs.mkdir(devDir, { recursive: true })
      await fs.mkdir(qaDir, { recursive: true })
      await fs.mkdir(noAvatarDir, { recursive: true })

      await fs.writeFile(path.join(devDir, 'bot.json'), JSON.stringify({ id: 'bot-dev', name: 'dev-bot' }))
      await fs.writeFile(path.join(devDir, 'avatar.png'), png1)
      await fs.writeFile(path.join(qaDir, 'bot.json'), JSON.stringify({ id: 'bot-qa', name: 'qa-bot' }))
      await fs.writeFile(path.join(qaDir, 'avatar.png'), png1)
      await fs.writeFile(path.join(noAvatarDir, 'bot.json'), JSON.stringify({ id: 'bot-pm', name: 'pm-bot' }))

      const nowMs = 1_700_200_000_000
      const { runner, calls } = createFakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return okJson({
            bots: [
              { id: 'bot-dev', name: 'dev-bot', paused: false },
              { id: 'bot-qa', name: 'qa-bot', paused: false },
              { id: 'bot-pm', name: 'pm-bot', paused: false },
              { id: 'bot-idle', name: 'idle-bot', paused: false }
            ]
          })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return okJson({ messages: [] })
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return okJson({
            worktrees: [
              {
                workspaceKind: 'folder-workspace',
                worktreeId: 'folder:pm-home',
                hostId: 'local',
                bot: 'pm-bot',
                botHome: true,
                isArchived: false,
                agents: [
                  {
                    paneKey: 'structured-agent-session-chat-pm-live:1',
                    orcaSessionId: 'chat-pm-live',
                    state: 'working',
                    agentType: 'antigravity',
                    prompt: '规划下一轮迭代切片',
                    stateStartedAt: nowMs - 5_000
                  }
                ]
              }
            ]
          })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          const botId = args[args.indexOf('--bot') + 1]
          if (botId === 'bot-qa') {
            return okJson({
              items: [
                makeRawItem({
                  uid: 'uid-done-recent',
                  number: 501,
                  status: 'done',
                  title: '[ORCA-REQ-11] 完成发布归档',
                  closeNote: '已自动打标发布 v0.2.0',
                  chat: { id: 'chat-qa-501', kind: 'chat', title: '[ORCA-REQ-11] 完成发布归档' },
                  updatedAt: nowMs - 60_000,
                  closedAt: nowMs - 60_000
                })
              ],
              nextCursor: null
            })
          }
          return okJson({ items: [], nextCursor: null })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          const botId = args[args.indexOf('--bot') + 1]
          if (botId === 'bot-pm') {
            return okJson({
              chats: [
                {
                  id: 'chat-pm-live',
                  title: 'Home',
                  home: true,
                  closed: false,
                  lastAsked: '规划下一轮迭代切片',
                  lastSaid: '正在梳理优先级清单...'
                }
              ]
            })
          }
          if (botId === 'bot-qa') {
            return okJson({
              chats: [
                {
                  id: 'chat-qa-501',
                  title: '[ORCA-REQ-11] 完成发布归档',
                  home: false,
                  closed: true,
                  lastSaid: '### 归档完成\nTag 与 Release 均已验证。'
                }
              ]
            })
          }
          return okJson({ chats: [] })
        }
        throw new Error(`Unexpected CLI args: ${args.join(' ')}`)
      })

      workerModule.setWorkerTestDeps({
        cliRunner: runner,
        now: () => nowMs,
        botsRootDir: tmpDir
      } as Parameters<typeof workerModule.setWorkerTestDeps>[0])

      const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
      const worker = await mountWorker(workerModule, { host })
      try {
        await flushAsync()

        const state = await worker.request('inbox.getState')
        assert.equal(state.items.length, 0)
        assert.equal(state.activePipelines.length, 1, 'working botHome pm-bot must appear in activePipelines')
        assert.equal(state.activePipelines[0].currentBotId, 'bot-pm')
        assert.equal(state.completedPipelines?.length, 1, 'recent done item must appear in completedPipelines')
        assert.equal(state.completedPipelines?.[0].taskKey, 'ORCA-REQ-11')

        // Idle bot must still have 0 `bot chats` calls
        assert.equal(
          calls.some((c) => c.args[0] === 'bot' && c.args[1] === 'chats' && c.args.includes('bot-idle')),
          false,
          'pure idle bot must not have bot chats polled'
        )

        // Filter by botIds
        const filtered = await worker.request('inbox.getBotAvatars', { botIds: ['bot-dev', 'bot-pm'] })
        assert.deepEqual(Object.keys(filtered.avatars), ['bot-dev'])
        assert.equal(filtered.avatars['bot-dev'], `data:image/png;base64,${png1.toString('base64')}`)

        // Full fetch
        const allAvatars = await worker.request('inbox.getBotAvatars', {})
        assert.deepEqual(Object.keys(allAvatars.avatars).sort(), ['bot-dev', 'bot-qa'])

        // Modify avatar.png with a newer mtime -> cache invalidates and returns updated PNG
        await fs.writeFile(path.join(devDir, 'avatar.png'), png2)
        const futureTime = new Date(Date.now() + 10_000)
        await fs.utimes(path.join(devDir, 'avatar.png'), futureTime, futureTime)

        const refreshedAvatars = await worker.request('inbox.getBotAvatars', { botIds: ['bot-dev'] })
        assert.equal(
          refreshedAvatars.avatars['bot-dev'],
          `data:image/png;base64,${png2.toString('base64')}`,
          'changed mtimeMs must invalidate memory cache and return new avatar'
        )

        // Hard red line: neither InboxSnapshot broadcasts nor STORAGE_KEY_CACHED may ever contain Base64 avatar data!
        const cachedRaw = JSON.stringify(host.data().storage[STORAGE_KEY_CACHED] ?? null)
        assert.equal(cachedRaw.includes('data:image/'), false, 'STORAGE_KEY_CACHED must never contain Base64 avatars')
        for (const post of worker.posts) {
          assert.equal(
            JSON.stringify(post.payload ?? null).includes('data:image/'),
            false,
            'inbox.updated broadcasts must never contain Base64 avatars'
          )
        }
      } finally {
        await worker.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('REQ-14 AC-04: deduplicates askContext prefix inside question.text across exact, newline, punctuation, and token boundaries', () => {
    // 1. Exact duplicate (with outer/CRLF differences)
    assert.equal(
      buildItemContext({
        askContext: '### 预检结论\n- CI 全部通过',
        questionText: '  ### 预检结论\r\n- CI 全部通过  ',
        firstPrompt: '是否立即发布？'
      }),
      '### 预检结论\n- CI 全部通过'
    )

    // 2. Prefix + newline + extra paragraph -> prefix kept once, suffix preserved
    assert.equal(
      buildItemContext({
        askContext: '### 预检结论  \n- CI 全部通过',
        questionText: '### 预检结论\n- CI 全部通过\n\n注意：预发集群当前有 2 个灰度实例。',
        firstPrompt: '是否立即发布？'
      }),
      '### 预检结论\n- CI 全部通过\n\n注意：预发集群当前有 2 个灰度实例。'
    )

    // 3. Prefix + newline + firstPrompt -> neither askContext nor firstPrompt duplicated
    assert.equal(
      buildItemContext({
        askContext: '### 预检结论\n- CI 全部通过',
        questionText: '### 预检结论\n- CI 全部通过\n\n是否立即发布？',
        firstPrompt: '是否立即发布？'
      }),
      '### 预检结论\n- CI 全部通过'
    )

    // 4. Chinese sentence-ending punctuation boundary without whitespace
    assert.equal(
      buildItemContext({
        askContext: '数据库迁移脚本已通过干跑验证。',
        questionText: '数据库迁移脚本已通过干跑验证。请确认执行窗口。',
        firstPrompt: '选择窗口'
      }),
      '数据库迁移脚本已通过干跑验证。\n\n请确认执行窗口。'
    )

    // 5. Mid-token overlap ("v1" vs "v10") -> MUST NOT strip or corrupt questionText
    assert.equal(
      buildItemContext({
        askContext: 'Release v1',
        questionText: 'Release v10 migration checklist',
        firstPrompt: 'Approve?'
      }),
      'Release v1\n\nRelease v10 migration checklist'
    )

    // 6. Disjoint askContext and questionText -> both preserved
    assert.equal(
      buildItemContext({
        askContext: '网关压测 P99 稳定在 42ms',
        questionText: '需要确认是否开启全量流量切换',
        firstPrompt: '请选择切流比例'
      }),
      '网关压测 P99 稳定在 42ms\n\n需要确认是否开启全量流量切换'
    )
  })

  test('REQ-14 AC-02 & AC-04: supports 5s pollIntervalSeconds, syncs inbox.setPollInterval to host settings, and normalizes legacy cached visualState=active', async () => {
    assert.equal(parseSettings({ pollIntervalSeconds: 5 }).pollIntervalSeconds, 5)
    assert.equal(parseSettings({ pollIntervalSeconds: 10 }).pollIntervalSeconds, 10)
    assert.equal(parseSettings({ pollIntervalSeconds: 15 }).pollIntervalSeconds, 15)
    assert.equal(parseSettings({ pollIntervalSeconds: 30 }).pollIntervalSeconds, 30)
    assert.equal(parseSettings({ pollIntervalSeconds: 60 }).pollIntervalSeconds, 60)
    assert.equal(parseSettings({ pollIntervalSeconds: 7 }).pollIntervalSeconds, 15)

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [] })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return okJson({ messages: [] })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return okJson({ worktrees: [] })
      }
      throw new Error(`Unexpected CLI: ${args.join(' ')}`)
    })

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      now: () => 1_700_500_000_000,
      isCheckMode: true
    })

    const host = mockHost({
      settings: { pollIntervalSeconds: 15, notificationsEnabled: true },
      storage: {
        [STORAGE_KEY_CACHED]: {
          items: [],
          activePipelines: [
            {
              pipelineKey: 'task:WEB-REQ-18',
              taskKey: 'WEB-REQ-18',
              title: '旧版缓存链路',
              status: 'working',
              currentBotId: 'bot-dev',
              currentBotName: 'Developer',
              currentChatId: 'chat-dev-18',
              itemNumber: 18,
              relayChain: [
                {
                  nodeId: 'bot-dev:0',
                  roleKind: 'bot',
                  botId: 'bot-dev',
                  displayName: 'Developer',
                  visualState: 'active',
                  round: 1,
                  chatId: 'chat-dev-18',
                  chatAvailable: true,
                  handedOffAt: 1_700_499_000_000,
                  handoffSummary: '执行中',
                  links: []
                }
              ],
              workerPods: [],
              waitingNote: null,
              externalLinks: [],
              updatedAt: 1_700_499_000_000
            }
          ],
          completedPipelines: [],
          lastSyncedAt: 1_700_499_000_000,
          pollError: null,
          partialWarnings: [],
          pollIntervalSeconds: 15,
          notificationsEnabled: true
        }
      }
    })

    const worker = await mountWorker(workerModule, { host })
    try {
      await flushAsync()

      const hydrated = await worker.request('inbox.getState')
      assert.equal(
        hydrated.activePipelines[0].relayChain[0].visualState,
        'working',
        'legacy cached visualState="active" must normalize to "working"'
      )

      // Update poll interval from panel via inbox.setPollInterval -> persists to settings and broadcasts
      const updated = await (worker as unknown as {
        request: (name: string, input: unknown) => Promise<{ ok: boolean; pollIntervalSeconds: number; snapshot: { pollIntervalSeconds: number } }>
      }).request('inbox.setPollInterval', { pollIntervalSeconds: 5 })

      assert.equal(updated.ok, true)
      assert.equal(updated.pollIntervalSeconds, 5)
      assert.equal(updated.snapshot.pollIntervalSeconds, 5)
      assert.equal(host.data().settings.pollIntervalSeconds, 5)

      const latestState = await worker.request('inbox.getState')
      assert.equal(latestState.pollIntervalSeconds, 5)

      // Reject unsupported interval
      await assert.rejects(
        () =>
          (worker as unknown as {
            request: (name: string, input: unknown) => Promise<unknown>
          }).request('inbox.setPollInterval', { pollIntervalSeconds: 7 }),
        /invalid_params|不支持的刷新间隔/
      )
      assert.deepEqual(worker.refusals, [])
    } finally {
      await worker.deactivate()
    }
  })

  test('REQ-15 AC-01 & AC-02 & AC-04: normalizes canonical business URLs safely, merges multi-level items (#158/#159/#160) via URL or handoff, binds per-node items & deduplicated live+settled WorkerPods, locks frontline focus, and blocks fake R2 on upstream supplements', () => {
    const nowMs = 1_700_600_000_000

    // 1. Canonical business URL classification & normalization boundaries
    assert.equal(
      classifyLinkKind('https://app.notion.com/p/fedcba9876543210fedcba9876543210'),
      'notion',
      'app.notion.com links must classify as notion'
    )
    assert.equal(
      extractCanonicalBusinessUrlKey('https://app.notion.com/p/fedcba9876543210fedcba9876543210'),
      'url:notion:fedcba9876543210fedcba9876543210'
    )
    assert.equal(
      extractCanonicalBusinessUrlKey(
        'https://www.notion.so/team/Upgrade-Inbox-fedcba9876543210fedcba9876543210?pvs=4'
      ),
      'url:notion:fedcba9876543210fedcba9876543210'
    )
    assert.equal(
      extractCanonicalBusinessUrlKey(
        'https://notion.so/fedcba98-7654-3210-fedc-ba9876543210'
      ),
      'url:notion:fedcba9876543210fedcba9876543210'
    )
    assert.equal(
      extractCanonicalBusinessUrlKey(
        'https://www.notion.so/team/11111111222233334444555566667777?v=aaaabbbbccccddddeeeeffff00001111&p=fedcba9876543210fedcba9876543210'
      ),
      'url:notion:fedcba9876543210fedcba9876543210',
      'Notion DB modal URL with ?v= & ?p= must extract the page ID p, not DB ID'
    )
    assert.equal(
      extractCanonicalBusinessUrlKey('https://github.com/Example/Repo/pull/88/files'),
      'url:pr:github.com/example/repo#88'
    )
    assert.equal(
      extractCanonicalBusinessUrlKey('https://gitlab.example.com/group/sub/proj/-/merge_requests/19'),
      'url:pr:gitlab.example.com/group/sub/proj#19'
    )
    assert.equal(
      extractCanonicalBusinessUrlKey('https://github.com/Example/Repo/issues/42'),
      'url:issue:github.com/example/repo#42'
    )
    assert.equal(
      extractCanonicalBusinessUrlKey('https://jira.example.com/browse/proj-15'),
      'url:issue:jira.example.com/PROJ-15'
    )
    assert.equal(
      extractCanonicalBusinessUrlKey('https://linear.app/team/issue/PROJ-15/multi-level-inbox'),
      'url:issue:linear.app/PROJ-15'
    )
    // Negative boundaries: generic roots, repo files, Notion DB views without ?p=, non-http URLs MUST return null
    assert.deepEqual(
      extractCanonicalBusinessUrlKeys([
        { url: '' },
        { url: 'javascript:alert(1)' },
        { url: 'https://example.com/' },
        { url: 'https://www.notion.so/team' },
        { url: 'https://www.notion.so/team/11111111222233334444555566667777?v=aaaabbbbccccddddeeeeffff00001111' },
        { url: 'https://github.com/example/repo' },
        { url: 'https://github.com/example/repo/blob/main/AGENTS.md' },
        { url: 'https://github.com/example/repo/releases/tag/v0.4.0' }
      ]),
      []
    )

    const bots = [
      { id: 'bot-lead', name: '研发总管', paused: false },
      { id: 'bot-pm', name: '项目经理', paused: false },
      { id: 'bot-dev', name: 'Developer', paused: false },
      { id: 'bot-qa', name: 'QA', paused: false },
      { id: 'bot-other', name: '独立团队', paused: false }
    ]

    const chatsByBotId = new Map([
      [
        'bot-lead',
        [
          {
            id: 'chat-lead-158',
            title: '升级多智能体收件箱多级合流',
            home: false,
            closed: false,
            lastSaid: '已立项并补充 sticky 门禁要求。'
          }
        ]
      ],
      [
        'bot-pm',
        [
          {
            id: 'chat-pm-159',
            title: '[PROJ-15] 拆解多级合流规格与排期',
            home: false,
            closed: false,
            lastSaid: '已产出可执行规格书并委派 Developer。'
          }
        ]
      ],
      [
        'bot-dev',
        [
          {
            id: 'chat-dev-160',
            title: '[PROJ-15] 实现 v0.5.0 多级单据合流',
            home: false,
            closed: false,
            lastSaid: '已启动子 Worker 执行 TDD 开发。'
          }
        ]
      ],
      [
        'bot-qa',
        [
          {
            id: 'chat-qa-161',
            title: '[PROJ-15] 验收 v0.5.0',
            home: false,
            closed: false,
            lastSaid: '发现一处边界需返修。'
          }
        ]
      ],
      [
        'bot-other',
        [
          {
            id: 'chat-other-199',
            title: '[PROJ-99] 修复文档拼写',
            home: false,
            closed: false
          }
        ]
      ]
    ])

    const notionAppUrl = 'https://app.notion.com/p/fedcba9876543210fedcba9876543210'
    const notionSlugUrl =
      'https://www.notion.so/team/Upgrade-Needs-You-Inbox-fedcba9876543210fedcba9876543210?pvs=4'
    const sharedGenericRepoBlobUrl = 'https://github.com/example/repo/blob/main/AGENTS.md'
    const sharedNotionDbViewUrl =
      'https://www.notion.so/team/11111111222233334444555566667777?v=aaaabbbbccccddddeeeeffff00001111'

    const item158Lead = {
      bot: bots[0],
      rawItem: makeRawItem({
        uid: 'uid-158',
        number: 158,
        status: 'waiting',
        // Upstream item created BEFORE TaskID existed -> NO [PROJ-15] in title!
        title: '升级多智能体收件箱多级合流',
        description: '立项督办单，跟进下游研发与测试闭环。',
        wait: { text: '等待项目经理与研发完成 PR 交付', at: nowMs - 5_000 },
        chat: { id: 'chat-lead-158', kind: 'chat', title: '升级多智能体收件箱多级合流' },
        links: [
          { kind: 'url', ref: notionAppUrl },
          { kind: 'url', ref: sharedGenericRepoBlobUrl },
          { kind: 'url', ref: sharedNotionDbViewUrl }
        ],
        // Newer updatedAt than #160 (because lead-bot sent a supplementary note!)
        updatedAt: nowMs - 5_000
      })
    }

    const item159Pm = {
      bot: bots[1],
      rawItem: makeRawItem({
        uid: 'uid-159',
        number: 159,
        status: 'waiting',
        title: '[PROJ-15] 拆解多级合流规格与排期',
        description: `需求规格详见 ${notionSlugUrl}`,
        wait: { text: '等待 Developer 完成编码与自测', at: nowMs - 20_000 },
        chat: { id: 'chat-pm-159', kind: 'chat', title: '[PROJ-15] 拆解多级合流规格与排期' },
        links: [],
        updatedAt: nowMs - 20_000
      })
    }

    const item160Dev = {
      bot: bots[2],
      rawItem: makeRawItem({
        uid: 'uid-160',
        number: 160,
        status: 'in_progress',
        title: '[PROJ-15] 实现 v0.5.0 多级单据合流',
        description: `Backlog: ${notionAppUrl}`,
        wait: null,
        chat: { id: 'chat-dev-160', kind: 'chat', title: '[PROJ-15] 实现 v0.5.0 多级单据合流' },
        links: [
          {
            kind: 'dispatch',
            ref: 'ctx_done_1',
            state: 'completed',
            agent: 'codex',
            title: '完成协议预检与基线核验',
            startedAt: nowMs - 90_000,
            settledAt: nowMs - 50_000,
            latest: null,
            reason: null,
            report: { subject: '基线核验通过', body: '全部类型契约已确认' }
          } as unknown as Record<string, never>,
          {
            kind: 'dispatch',
            ref: 'ctx_run_1',
            state: 'working',
            agent: 'antigravity',
            title: '实现连通分量归并与面板四态微章',
            startedAt: nowMs - 40_000,
            settledAt: null,
            latest: null,
            reason: null,
            report: null
          } as unknown as Record<string, never>
        ],
        // Older updatedAt than #158 and #159!
        updatedAt: nowMs - 40_000
      })
    }

    const item199Unrelated = {
      bot: bots[4],
      rawItem: makeRawItem({
        uid: 'uid-199',
        number: 199,
        status: 'in_progress',
        title: '[PROJ-99] 修复文档拼写',
        description: `参考规范 ${sharedGenericRepoBlobUrl} 与看板 ${sharedNotionDbViewUrl}`,
        chat: { id: 'chat-other-199', kind: 'chat', title: '[PROJ-99] 修复文档拼写' },
        links: [
          { kind: 'url', ref: sharedGenericRepoBlobUrl },
          { kind: 'url', ref: sharedNotionDbViewUrl }
        ],
        updatedAt: nowMs - 10_000
      })
    }

    const worktrees = [
      {
        workspaceKind: 'git',
        worktreeId: 'id:repo::/wt/proj-15',
        hostId: 'local',
        bot: 'Developer',
        botHome: false,
        branch: 'refs/heads/feat/proj-15',
        isArchived: false,
        agents: [
          {
            paneKey: 'structured-agent-session-worker-160:pane',
            parentPaneKey: 'structured-agent-session-chat-dev-160:pane',
            state: 'working',
            agentType: 'antigravity',
            conversationName: '[PROJ-15] 实现连通分量归并与面板四态微章',
            stateStartedAt: nowMs - 40_000
          }
        ]
      }
    ]

    const terminals = [
      {
        handle: 'term_160',
        recordedPaneKey: 'structured-agent-session-worker-160:pane',
        worktreeId: 'id:repo::/wt/proj-15',
        connected: true,
        orphaned: false,
        executionHostId: 'local'
      }
    ]

    const baseMessages = [
      {
        id: 'm-158-init',
        type: 'handoff',
        from_handle: 'owner',
        to_handle: 'orca_session_id:chat-lead-158',
        subject: '发起多级合流升级',
        body: '请统筹推进 v0.5.0 多级单据合流',
        sequence: 1,
        created_at: new Date(nowMs - 120_000).toISOString()
      },
      {
        id: 'm-158-to-159',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-lead-158',
        to_handle: 'orca_session_id:chat-pm-159',
        // Notice: NO [PROJ-15] in initial handoff subject!
        subject: '请立项并拆解研发任务',
        body: '完成规格书后派发 Developer',
        sequence: 2,
        created_at: new Date(nowMs - 100_000).toISOString()
      },
      {
        id: 'm-159-to-160',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-pm-159',
        to_handle: 'orca_session_id:chat-dev-160',
        subject: '[PROJ-15] 派发开发实施',
        body: '请按 AC-01~AC-05 实现',
        sequence: 3,
        created_at: new Date(nowMs - 80_000).toISOString()
      },
      // AC-04: Upstream lead-bot sends a supplementary gate note to ALREADY-EXISTING downstream pm-bot session!
      {
        id: 'm-158-supplement',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-lead-158',
        to_handle: 'orca_session_id:chat-pm-159',
        subject: '补充门禁说明：确保 sticky 顶栏零回归',
        body: '补充说明：请提醒研发严守 overflow-x: clip 护栏。',
        sequence: 4,
        created_at: new Date(nowMs - 5_000).toISOString()
      },
      // AC-04: Downstream dev-bot sends a passive `status` update back to pm-bot -> must NOT trigger PM R2!
      {
        id: 'm-160-status',
        type: 'status',
        from_handle: 'orca_session_id:chat-dev-160',
        to_handle: 'orca_session_id:chat-pm-159',
        subject: '[PROJ-15] 进度同步：单测编写中',
        body: '已完成连通分量设计，正在跑 TDD',
        sequence: 5,
        created_at: new Date(nowMs - 4_000).toISOString()
      }
    ]

    // Case A: Full pipeline (both handoff edge AND shared Notion page URL present)
    const mergedA = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [item158Lead, item159Pm, item160Dev, item199Unrelated],
      messages: baseMessages,
      worktrees,
      terminals,
      chatsByBotId,
      nowMs
    })

    // #158 + #159 + #160 converged into 1 PROJ-15 card; #199 (sharing generic AGENTS.md & Notion DB view URL) stayed separate!
    assert.equal(mergedA.activePipelines.length, 2, 'must merge #158/#159/#160 into 1 card while keeping unrelated #199 separate')
    const proj15 = mergedA.activePipelines.find((p) => p.taskKey === 'PROJ-15')!
    assert.ok(proj15, 'merged pipeline must inherit downstream taskKey PROJ-15')

    // AC-04 Frontline Focus Lock: frontline is Developer (#160, worker_running), NOT upstream #158 despite #158 having newer updatedAt!
    assert.equal(proj15.currentBotId, 'bot-dev')
    assert.equal(proj15.itemNumber, 160)
    assert.equal(proj15.status, 'worker_running')
    assert.equal(proj15.updatedAt, nowMs - 5_000, 'card updatedAt reflects freshest activity across merged cluster')

    // AC-04 Anti-Fake-R2: NO fake `研发总管 R2 ➔ 项目经理 R2 ➔ Developer R2` appended!
    // AC-02 & AC-03: Upstream waiting items #158 and #159 stay `waiting` (NOT falsely marked `completed`)!
    assert.deepEqual(
      proj15.relayChain.map((n) => `${n.displayName}:R${n.round}:${n.visualState}`),
      [
        '你:R1:completed',
        '研发总管:R1:waiting',
        '项目经理:R1:waiting',
        'Developer:R1:working'
      ]
    )

    // AC-02 Per-node independent Item metadata, delegation links, and WorkerPods[] (1 running + 1 completed, zero duplicate of running worker!)
    const nodeLead = proj15.relayChain[1] as unknown as Record<string, unknown>
    assert.equal(nodeLead.itemNumber, 158)
    assert.equal(nodeLead.itemStatus, 'waiting')
    assert.equal(nodeLead.waitingNote, '等待项目经理与研发完成 PR 交付')
    assert.equal(nodeLead.delegatedFrom, '你')
    assert.equal(nodeLead.delegatedTo, '项目经理')
    assert.deepEqual(nodeLead.workerPods, [])

    const nodePm = proj15.relayChain[2] as unknown as Record<string, unknown>
    assert.equal(nodePm.itemNumber, 159)
    assert.equal(nodePm.itemStatus, 'waiting')
    assert.equal(nodePm.waitingNote, '等待 Developer 完成编码与自测')
    assert.equal(nodePm.delegatedFrom, '研发总管')
    assert.equal(nodePm.delegatedTo, 'Developer')
    assert.deepEqual(nodePm.workerPods, [])

    const nodeDev = proj15.relayChain[3]
    assert.equal((nodeDev as unknown as Record<string, unknown>).itemNumber, 160)
    assert.equal((nodeDev as unknown as Record<string, unknown>).itemStatus, 'in_progress')
    assert.equal(
      nodeDev.workerPods?.length,
      2,
      'live worktree ps pod and working dispatch link must deduplicate 1:1 (1 running + 1 completed = 2 pods total)'
    )
    const runningPods = (nodeDev.workerPods ?? []).filter((p) => p.status === 'running')
    const completedPods = (nodeDev.workerPods ?? []).filter((p) => (p.status as string) === 'completed')
    assert.equal(runningPods.length, 1)
    assert.equal(runningPods[0].terminalHandle, 'term_160')
    assert.equal(runningPods[0].branch, 'feat/proj-15')
    assert.equal(completedPods.length, 1)
    assert.equal(completedPods[0].agentName, 'codex')
    assert.match(completedPods[0].taskSummary, /基线核验通过|完成协议预检与基线核验/)

    // Case B: Pure shared Notion Backlog URL convergence even when handoff messages aged out (`messages: []`)!
    const mergedByUrlOnly = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [item158Lead, item159Pm, item160Dev, item199Unrelated],
      messages: [],
      worktrees,
      terminals,
      chatsByBotId,
      nowMs
    })
    assert.equal(
      mergedByUrlOnly.activePipelines.length,
      2,
      'shared canonical Notion page ID alone must merge #158/#159/#160 into 1 card even when orchestration messages aged out'
    )
    const urlOnlyProj15 = mergedByUrlOnly.activePipelines.find((p) => p.taskKey === 'PROJ-15')!
    assert.ok(urlOnlyProj15)
    assert.equal(urlOnlyProj15.itemNumber, 160)
    assert.deepEqual(
      urlOnlyProj15.relayChain
        .filter((n) => n.roleKind === 'bot')
        .map((n) => `${n.displayName}:#${(n as unknown as { itemNumber?: number }).itemNumber}:${n.visualState}`),
      ['研发总管:#158:waiting', '项目经理:#159:waiting', 'Developer:#160:working']
    )

    // Case C: Pure `fromChatId -> toChatId` handoff derivation even when #158 has NO shared URL and NO [TaskID]!
    const item158NoUrl = {
      bot: bots[0],
      rawItem: makeRawItem({
        ...item158Lead.rawItem,
        links: [],
        description: '纯会话派生立项单（无外链、无单号）'
      })
    }
    const mergedByHandoffOnly = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [item158NoUrl, item159Pm, item160Dev],
      messages: baseMessages.slice(0, 3),
      worktrees,
      terminals,
      chatsByBotId,
      nowMs
    })
    assert.equal(
      mergedByHandoffOnly.activePipelines.length,
      1,
      'direct fromChatId -> toChatId handoff chain must merge taskless upstream #158 with downstream #159/#160'
    )
    assert.equal(mergedByHandoffOnly.activePipelines[0].taskKey, 'PROJ-15')

    // Case D: Real downstream QA rejection (`QA -> Developer`) MUST still increment round to `Developer R2`!
    const withQaReject = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [item158Lead, item159Pm, item160Dev],
      messages: [
        ...baseMessages,
        {
          id: 'm-160-to-161',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-dev-160',
          to_handle: 'orca_session_id:chat-qa-161',
          subject: '[PROJ-15] 提请 QA 验收',
          body: 'Draft PR 已就绪',
          sequence: 6,
          created_at: new Date(nowMs - 3_000).toISOString()
        },
        {
          id: 'm-161-reject-160',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-qa-161',
          to_handle: 'orca_session_id:chat-dev-160',
          subject: '[PROJ-15] QA Reject: 修复边界情况',
          body: '请补充空链接单测',
          sequence: 7,
          created_at: new Date(nowMs - 2_000).toISOString()
        }
      ],
      worktrees,
      terminals,
      chatsByBotId,
      nowMs
    })
    const reworked = withQaReject.activePipelines[0]
    assert.deepEqual(
      reworked.relayChain.map((n) => `${n.displayName}:R${n.round}:${n.visualState}`),
      [
        '你:R1:completed',
        '研发总管:R1:waiting',
        '项目经理:R1:waiting',
        'Developer:R1:completed',
        'QA:R1:completed',
        'Developer:R2:working'
      ]
    )

    // Case E: Upper Zone (`needs_you`) downstream item #159 absorbs taskless upstream waiting item #158 (no duplicate card in activePipelines!)
    const mappedNeeds159 = mapRawItemToInboxItem(
      makeRawItem({
        uid: 'uid-159-needs',
        number: 159,
        status: 'needs_you',
        title: '[PROJ-15] 请确认架构方案选项',
        description: `Backlog: ${notionSlugUrl}`,
        chat: { id: 'chat-pm-159', kind: 'chat', title: '[PROJ-15] 请确认架构方案选项' },
        links: [],
        updatedAt: nowMs - 10_000
      }),
      bots[1],
      null,
      nowMs
    )!
    const upperMerged = aggregateDualZoneState({
      bots,
      needsYouItems: [mappedNeeds159],
      activeItems: [item158Lead],
      messages: [],
      worktrees: [],
      terminals: [],
      chatsByBotId,
      nowMs
    })
    assert.equal(upperMerged.items.length, 1)
    assert.equal(
      upperMerged.activePipelines.length,
      0,
      'taskless upstream #158 must be absorbed into Upper Zone #159 card without duplicating in activePipelines'
    )
    assert.deepEqual(
      (upperMerged.items[0].relayChain ?? [])
        .filter((n) => n.roleKind === 'bot')
        .map((n) => `${n.displayName}:#${n.itemNumber}:${n.visualState}`),
      ['研发总管:#158:waiting', '项目经理:#159:waiting_owner']
    )
  })

  test('REQ-15 QA-Round-1 Regression (BLOCKER-02 & BLOCKER-04): Tier 3 URL union syncs merged Bot sets order-independently, isolates taskless multi-TaskID umbrella parents without contaminating siblings, and never rolls up downstream waiting items when upstream closes first', () => {
    const nowMs = 1_700_650_000_000
    const bots = [
      { id: 'bot-lead', name: '研发总管', paused: false },
      { id: 'bot-pm', name: '项目经理', paused: false },
      { id: 'bot-dev', name: 'Developer', paused: false },
      { id: 'bot-qa', name: 'QA', paused: false }
    ]

    // BLOCKER-02 Case 1: Transitive multi-URL chain where the non-colliding URL sorts BEFORE
    // the same-Bot colliding URL (`url:issue:...#1` < `url:pr:...#42`), forcing tryUnion first
    // and verifying live merged rootBotIds blocks the subsequent same-Bot collision in both input orders.
    const bridgeIssueUrl = 'https://github.com/example/repo/issues/1'
    const collidingPrUrl = 'https://github.com/example/repo/pull/42'
    const syntheticNotionUrl = 'https://app.notion.com/p/fedcba9876543210fedcba9876543210'

    const makeCollisionCase = (linkA: string, linkB: string) => {
      const lead158 = {
        bot: bots[0],
        rawItem: makeRawItem({
          uid: 'u-b2-158',
          number: 158,
          status: 'waiting',
          title: '无单号立项督办单',
          chat: { id: 'chat-b2-lead-158', kind: 'chat', title: '无单号立项督办单' },
          links: [{ kind: 'url', ref: linkA }],
          updatedAt: nowMs - 10_000
        })
      }
      const dev160 = {
        bot: bots[2],
        rawItem: makeRawItem({
          uid: 'u-b2-160',
          number: 160,
          status: 'in_progress',
          title: '[PROJ-15] 核心功能实现',
          chat: { id: 'chat-b2-dev-160', kind: 'chat', title: '[PROJ-15] 核心功能实现' },
          links: [
            { kind: 'url', ref: linkA },
            { kind: 'url', ref: linkB }
          ],
          updatedAt: nowMs - 20_000
        })
      }
      const dev200Solo = {
        bot: bots[2],
        rawItem: makeRawItem({
          uid: 'u-b2-200',
          number: 200,
          status: 'in_progress',
          title: 'Developer 另一独立会话排查',
          chat: { id: 'chat-b2-dev-200', kind: 'chat', title: 'Developer 另一独立会话排查' },
          links: [{ kind: 'url', ref: linkB }],
          updatedAt: nowMs - 15_000
        })
      }
      const forward = aggregateDualZoneState({
        bots,
        needsYouItems: [],
        activeItems: [lead158, dev160, dev200Solo],
        messages: [],
        worktrees: [],
        terminals: [],
        chatsByBotId: new Map(),
        nowMs
      })
      const reverse = aggregateDualZoneState({
        bots,
        needsYouItems: [],
        activeItems: [dev200Solo, dev160, lead158],
        messages: [],
        worktrees: [],
        terminals: [],
        chatsByBotId: new Map(),
        nowMs
      })
      const summarize = (res: ReturnType<typeof aggregateDualZoneState>) =>
        res.activePipelines.map((p) => ({
          key: p.pipelineKey,
          num: p.itemNumber,
          bots: p.relayChain
            .filter((n) => n.roleKind === 'bot')
            .map((n) => `${n.displayName}#${n.itemNumber}`)
        }))
      assert.deepEqual(
        summarize(forward),
        summarize(reverse),
        'forward and reverse input orders MUST produce identical clustering'
      )
      assert.equal(forward.activePipelines.length, 2, 'independent same-Bot item #200 must NOT be swallowed')
      assert.deepEqual(summarize(forward), [
        { key: 'task:PROJ-15', num: 160, bots: ['研发总管#158', 'Developer#160'] },
        { key: 'chat:bot-dev:chat-b2-dev-200', num: 200, bots: ['Developer#200'] }
      ])
    }

    // Both URL lexicographical orders: bridge < colliding AND colliding < bridge
    makeCollisionCase(bridgeIssueUrl, collidingPrUrl)
    makeCollisionCase(syntheticNotionUrl, bridgeIssueUrl)

    // BLOCKER-02 Case 2: Taskless umbrella parent linking to PROJ-1 PR#1 and PROJ-2 PR#2
    // stays isolated in all input orders, while innocent single-TaskID taskless sibling #103 still joins PROJ-1.
    const pr1 = 'https://github.com/example/repo/pull/1'
    const pr2 = 'https://github.com/example/repo/pull/2'
    const umbrella100 = {
      bot: bots[0],
      rawItem: makeRawItem({
        uid: 'u-umb-100',
        number: 100,
        status: 'waiting',
        title: '双线迭代总览督办',
        chat: { id: 'chat-umb-100', kind: 'chat', title: '双线迭代总览督办' },
        links: [
          { kind: 'url', ref: pr1 },
          { kind: 'url', ref: pr2 }
        ],
        updatedAt: nowMs - 5_000
      })
    }
    const proj1Item101 = {
      bot: bots[1],
      rawItem: makeRawItem({
        uid: 'u-umb-101',
        number: 101,
        status: 'in_progress',
        title: '[PROJ-1] 子任务一',
        chat: { id: 'chat-umb-101', kind: 'chat', title: '[PROJ-1] 子任务一' },
        links: [{ kind: 'url', ref: pr1 }],
        updatedAt: nowMs - 10_000
      })
    }
    const proj2Item102 = {
      bot: bots[2],
      rawItem: makeRawItem({
        uid: 'u-umb-102',
        number: 102,
        status: 'in_progress',
        title: '[PROJ-2] 子任务二',
        chat: { id: 'chat-umb-102', kind: 'chat', title: '[PROJ-2] 子任务二' },
        links: [{ kind: 'url', ref: pr2 }],
        updatedAt: nowMs - 15_000
      })
    }
    const innocentSibling103 = {
      bot: bots[3],
      rawItem: makeRawItem({
        uid: 'u-umb-103',
        number: 103,
        status: 'waiting',
        title: '无单号子任务一跟进',
        chat: { id: 'chat-umb-103', kind: 'chat', title: '无单号子任务一跟进' },
        links: [{ kind: 'url', ref: pr1 }],
        updatedAt: nowMs - 12_000
      })
    }

    const umbForward = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [proj1Item101, proj2Item102, umbrella100, innocentSibling103],
      messages: [],
      worktrees: [],
      terminals: [],
      chatsByBotId: new Map(),
      nowMs
    })
    const umbReverse = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [proj2Item102, innocentSibling103, umbrella100, proj1Item101],
      messages: [],
      worktrees: [],
      terminals: [],
      chatsByBotId: new Map(),
      nowMs
    })
    const summarizeUmb = (res: ReturnType<typeof aggregateDualZoneState>) =>
      [...res.waitingPipelines, ...res.activePipelines].map((p) => ({
        key: p.pipelineKey,
        bots: p.relayChain
          .filter((n) => n.roleKind === 'bot')
          .map((n) => `${n.displayName}#${n.itemNumber}`)
      }))
    assert.deepEqual(
      summarizeUmb(umbForward),
      summarizeUmb(umbReverse),
      'umbrella parent isolation must be strictly independent of input order'
    )
    assert.deepEqual(summarizeUmb(umbForward), [
      { key: 'chat:bot-lead:chat-umb-100', bots: ['研发总管#100'] },
      { key: 'task:PROJ-1', bots: ['QA#103', '项目经理#101'] },
      { key: 'task:PROJ-2', bots: ['Developer#102'] }
    ])

    // BLOCKER-04 Case A: Upstream PM #159 closes (`done`) at t-10s AFTER handing off to
    // downstream Developer #160 who entered `waiting` (e.g. waiting on CI) at t-20s.
    // Downstream #160 MUST remain in activePipelines and MUST NOT be rolled up into completedPipelines!
    const pmClosed159 = {
      bot: bots[1],
      rawItem: makeRawItem({
        uid: 'u-b4-159',
        number: 159,
        status: 'done',
        title: '[PROJ-15] 拆解需求规格',
        closeNote: '规格已移交研发，PM 单结案。',
        chat: { id: 'chat-b4-pm-159', kind: 'chat', title: '[PROJ-15] 拆解需求规格' },
        closedAt: nowMs - 10_000,
        updatedAt: nowMs - 10_000
      })
    }
    const devWaiting160 = {
      bot: bots[2],
      rawItem: makeRawItem({
        uid: 'u-b4-160',
        number: 160,
        status: 'waiting',
        title: '[PROJ-15] 实现代码并等待 CI',
        wait: { text: '等待 CI 流水线检查完成', at: nowMs - 20_000 },
        chat: { id: 'chat-b4-dev-160', kind: 'chat', title: '[PROJ-15] 实现代码并等待 CI' },
        updatedAt: nowMs - 20_000
      })
    }
    const pmToDevMessages = [
      {
        id: 'm-b4-1',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-b4-pm-159',
        to_handle: 'orca_session_id:chat-b4-dev-160',
        subject: '[PROJ-15] 派发开发',
        body: '请按规格实现',
        sequence: 1,
        created_at: new Date(nowMs - 60_000).toISOString()
      }
    ]

    const downstreamWaitingWithEdge = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [devWaiting160],
      closedItems: [pmClosed159],
      messages: pmToDevMessages,
      worktrees: [],
      terminals: [],
      chatsByBotId: new Map(),
      nowMs
    })
    assert.equal(downstreamWaitingWithEdge.waitingPipelines.length, 1, 'downstream static waiting #160 must route to waitingPipelines')
    assert.equal(downstreamWaitingWithEdge.activePipelines.length, 0)
    assert.equal(downstreamWaitingWithEdge.completedPipelines.length, 0, 'must NOT fake-complete downstream waiting #160')
    assert.equal(downstreamWaitingWithEdge.waitingPipelines[0].itemNumber, 160)
    assert.equal(downstreamWaitingWithEdge.waitingPipelines[0].status, 'waiting')

    // BLOCKER-04 Case B: Same scenario WITHOUT handoff messages (merged via [PROJ-15]):
    // newer downstream number #160 > #159 must STILL stay in waitingPipelines (not fake-completed)!
    const downstreamWaitingNoEdge = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [devWaiting160],
      closedItems: [pmClosed159],
      messages: [],
      worktrees: [],
      terminals: [],
      chatsByBotId: new Map(),
      nowMs
    })
    assert.equal(downstreamWaitingNoEdge.waitingPipelines.length, 1)
    assert.equal(downstreamWaitingNoEdge.activePipelines.length, 0)
    assert.equal(downstreamWaitingNoEdge.completedPipelines.length, 0)

    // BLOCKER-04 Case C: Rework rejection back to Dev #160 (`QA #161 done -> Dev #160 waiting`)
    // where Dev has NOT handed off downstream again MUST stay active!
    const qaClosed161 = {
      bot: bots[3],
      rawItem: makeRawItem({
        uid: 'u-b4-161',
        number: 161,
        status: 'done',
        title: '[PROJ-15] QA 轮次结束打回修复',
        closeNote: 'QA Reject 已打回研发修复',
        chat: { id: 'chat-b4-qa-161', kind: 'chat', title: '[PROJ-15] QA 轮次结束打回修复' },
        closedAt: nowMs - 10_000,
        updatedAt: nowMs - 10_000
      })
    }
    const reworkBackToWaiting = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [devWaiting160],
      closedItems: [pmClosed159, qaClosed161],
      messages: [
        ...pmToDevMessages,
        {
          id: 'm-b4-2',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-b4-dev-160',
          to_handle: 'orca_session_id:chat-b4-qa-161',
          subject: '[PROJ-15] 提测',
          body: '请验收',
          sequence: 2,
          created_at: new Date(nowMs - 40_000).toISOString()
        },
        {
          id: 'm-b4-3',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-b4-qa-161',
          to_handle: 'orca_session_id:chat-b4-dev-160',
          subject: '[PROJ-15] QA Reject 打回修复',
          body: '请修复边界缺陷',
          sequence: 3,
          created_at: new Date(nowMs - 25_000).toISOString()
        }
      ],
      worktrees: [],
      terminals: [],
      chatsByBotId: new Map(),
      nowMs
    })
    assert.equal(reworkBackToWaiting.waitingPipelines.length, 1, 'rework-rejected static waiting Dev must stay in waitingPipelines')
    assert.equal(reworkBackToWaiting.activePipelines.length, 0)
    assert.equal(reworkBackToWaiting.completedPipelines.length, 0)

    // BLOCKER-04 Case D (Control): Upstream PM #159 orphan waiting + downstream Dev #160 done
    // MUST still roll up into completedPipelines!
    const pmOrphanWaiting159 = {
      bot: bots[1],
      rawItem: makeRawItem({
        uid: 'u-b4-pm-wait',
        number: 159,
        status: 'waiting',
        title: '[PROJ-15] 等待研发交付',
        wait: { text: '等待研发结案', at: nowMs - 50_000 },
        chat: { id: 'chat-b4-pm-159', kind: 'chat', title: '[PROJ-15] 等待研发交付' },
        updatedAt: nowMs - 50_000
      })
    }
    const devClosed160 = {
      bot: bots[2],
      rawItem: makeRawItem({
        uid: 'u-b4-dev-done',
        number: 160,
        status: 'done',
        title: '[PROJ-15] 交付结案',
        closeNote: '全部交付完成',
        chat: { id: 'chat-b4-dev-160', kind: 'chat', title: '[PROJ-15] 交付结案' },
        closedAt: nowMs - 10_000,
        updatedAt: nowMs - 10_000
      })
    }
    const upstreamOrphanRollup = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [pmOrphanWaiting159],
      closedItems: [devClosed160],
      messages: pmToDevMessages,
      worktrees: [],
      terminals: [],
      chatsByBotId: new Map(),
      nowMs
    })
    assert.equal(upstreamOrphanRollup.activePipelines.length, 0)
    assert.equal(upstreamOrphanRollup.completedPipelines.length, 1)
    assert.equal(upstreamOrphanRollup.completedPipelines[0].itemNumber, 160)
  })
})

function encodeProtoVarint(value: number | bigint): number[] {
  let v = BigInt(value)
  const out: number[] = []
  while (v >= 0x80n) {
    out.push(Number(v & 0x7fn) | 0x80)
    v >>= 7n
  }
  out.push(Number(v))
  return out
}

function encodeProtoLengthDelimited(fieldNum: number, bytes: Uint8Array | number[]): number[] {
  const tag = (fieldNum << 3) | 2
  return [...encodeProtoVarint(tag), ...encodeProtoVarint(bytes.length), ...bytes]
}

function encodeProtoVarintField(fieldNum: number, value: number | bigint): number[] {
  const tag = (fieldNum << 3) | 0
  return [...encodeProtoVarint(tag), ...encodeProtoVarint(value)]
}

function makeAgyStepBlob(opts: {
  tsMs?: number
  uncached?: number
  totalOutput?: number
  cacheWrite?: number
  cacheRead?: number
  thinking?: number
  visible?: number
}): Uint8Array {
  const parts: number[] = []
  if (typeof opts.tsMs === 'number') {
    const sec = Math.floor(opts.tsMs / 1000)
    const nanos = (opts.tsMs % 1000) * 1_000_000
    const tsPayload = [
      ...encodeProtoVarintField(1, sec),
      ...(nanos > 0 ? encodeProtoVarintField(2, nanos) : [])
    ]
    parts.push(...encodeProtoLengthDelimited(1, tsPayload))
  }
  const usagePayload: number[] = [
    ...(opts.uncached ? encodeProtoVarintField(2, opts.uncached) : []),
    ...(opts.totalOutput ? encodeProtoVarintField(3, opts.totalOutput) : []),
    ...(opts.cacheWrite ? encodeProtoVarintField(4, opts.cacheWrite) : []),
    ...(opts.cacheRead ? encodeProtoVarintField(5, opts.cacheRead) : []),
    ...(opts.thinking ? encodeProtoVarintField(9, opts.thinking) : []),
    ...(opts.visible ? encodeProtoVarintField(10, opts.visible) : [])
  ]
  if (usagePayload.length > 0) {
    parts.push(...encodeProtoLengthDelimited(9, usagePayload))
  }
  return Uint8Array.from(parts)
}

async function createSyntheticOrcaEnv() {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ny-inbox-tok-'))
  const orcaDataDir = path.join(rootDir, 'orca-data')
  const claudeProjectsDir = path.join(rootDir, 'claude-projects')
  const codexSessionsDir = path.join(rootDir, 'codex-sessions')
  const agyAccountHome = path.join(orcaDataDir, 'agy-sessions', 'acc-1')
  const workspaceDir = path.join(rootDir, 'workspace-demo')

  await fs.mkdir(path.join(agyAccountHome, 'conversations'), { recursive: true })
  await fs.mkdir(path.join(claudeProjectsDir, 'proj-demo'), { recursive: true })
  await fs.mkdir(path.join(codexSessionsDir, '2026', '12', '22'), { recursive: true })
  await fs.mkdir(workspaceDir, { recursive: true })

  const botItemsDbPath = path.join(orcaDataDir, 'bot-items.sqlite')
  const orchDbPath = path.join(orcaDataDir, 'orchestration.db')
  const sessDbPath = path.join(orcaDataDir, 'agent-session-domain.db')

  const botDb = new DatabaseSync(botItemsDbPath)
  botDb.exec(`
    CREATE TABLE items (
      uid TEXT PRIMARY KEY,
      number INTEGER NOT NULL UNIQUE,
      owner_bot_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER
    );
    CREATE TABLE item_links (
      item_uid TEXT NOT NULL,
      kind TEXT NOT NULL,
      ref TEXT NOT NULL,
      PRIMARY KEY (item_uid, kind, ref)
    );
  `)
  botDb.close()

  const orchDb = new DatabaseSync(orchDbPath)
  orchDb.exec(`
    CREATE TABLE dispatch_contexts (
      id TEXT PRIMARY KEY,
      assignee_orca_session_id TEXT,
      dispatched_at TEXT,
      created_at TEXT,
      completed_at TEXT,
      follow_up_of_dispatch_id TEXT
    );
  `)
  orchDb.close()

  const sessDb = new DatabaseSync(sessDbPath)
  sessDb.exec(`
    CREATE TABLE agent_session_records (
      session_id TEXT PRIMARY KEY,
      record_json TEXT NOT NULL
    );
    CREATE TABLE journal_items (
      session_id TEXT NOT NULL,
      epoch TEXT NOT NULL,
      item_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      kind TEXT NOT NULL,
      turn_completed_at INTEGER,
      payload_json TEXT,
      output_blob BLOB
    );
  `)
  sessDb.close()

  return {
    rootDir,
    orcaDataDir,
    claudeProjectsDir,
    codexSessionsDir,
    agyAccountHome,
    workspaceDir,
    botItemsDbPath,
    orchDbPath,
    sessDbPath,
    cleanup: () => fs.rm(rootDir, { recursive: true, force: true })
  }
}

describe('v0.6.0 token diagnostics engine & worker RPCs', () => {
  afterEach(() => {
    workerModule.deactivate()
    workerModule.setWorkerTestDeps(undefined)
  })

  test('AC-01: parses Antigravity protobuf with self-check fallback, Claude message.id dedup, Codex cached subtraction, and tolerates missing files', async () => {
    // 1. Antigravity protobuf self-check valid vs mismatch
    const validBlob = makeAgyStepBlob({
      tsMs: 1_700_000_000_000,
      uncached: 12_000,
      cacheRead: 28_000,
      cacheWrite: 0,
      totalOutput: 500,
      thinking: 300,
      visible: 200
    })
    const parsedValid = parseAntigravityMetadataBlob(validBlob)
    assert.equal(parsedValid.kind, 'step')
    if (parsedValid.kind !== 'step') {
      assert.fail('expected valid step parse result')
    }
    assert.equal(parsedValid.timestampMs, 1_700_000_000_000)
    assert.equal(parsedValid.uncachedInputTokens, 12_000)
    assert.equal(parsedValid.cacheReadInputTokens, 28_000)
    assert.equal(parsedValid.totalOutputTokens, 500)
    assert.equal(parsedValid.thinkingTokens, 300)
    assert.equal(parsedValid.visibleOutputTokens, 200)

    // 2. Claude Code streaming chunk deduplication by message.id (keeps LAST chunk) + trailing incomplete line
    const claudeJsonl = [
      JSON.stringify({
        timestamp: '2026-12-22T10:00:01.000Z',
        message: {
          id: 'msg_01',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 1000, cache_creation_input_tokens: 500, cache_read_input_tokens: 2000, output_tokens: 10 }
        }
      }),
      JSON.stringify({
        timestamp: '2026-12-22T10:00:02.000Z',
        message: {
          id: 'msg_01',
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 1000,
            cache_creation_input_tokens: 500,
            cache_read_input_tokens: 2000,
            output_tokens: 350,
            output_tokens_details: { thinking_tokens: 150 }
          }
        }
      }),
      '{"timestamp":"2026-12-22T10:00:03.000Z","message":{"id":"msg_partial'
    ].join('\n')
    const claudeParsed = parseClaudeJsonlContent(claudeJsonl)
    assert.equal(claudeParsed.steps.length, 1, 'streaming chunks with same message.id must dedup to 1')
    assert.equal(claudeParsed.steps[0].totalOutputTokens, 350)
    assert.equal(claudeParsed.steps[0].thinkingTokens, 150)
    assert.equal(claudeParsed.steps[0].totalInputTokens, 3500)
    assert.equal(claudeParsed.logModel, 'claude-sonnet-4-6')

    // 3. Codex monotonically increasing total_tokens dedup & cached_input_tokens subtraction
    const codexJsonl = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-thread-1' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-22T10:01:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 10_500 },
            last_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 4_000,
              cache_write_input_tokens: 1_000,
              output_tokens: 500,
              reasoning_output_tokens: 200
            }
          }
        }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-12-22T10:01:01.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: 10_500 },
            last_token_usage: {
              input_tokens: 10_000,
              cached_input_tokens: 4_000,
              cache_write_input_tokens: 1_000,
              output_tokens: 500,
              reasoning_output_tokens: 200
            }
          }
        }
      })
    ].join('\n')
    const codexParsed = parseCodexJsonlContent(codexJsonl)
    assert.equal(codexParsed.steps.length, 1)
    assert.equal(codexParsed.steps[0].uncachedInputTokens, 5_000, 'uncached = input - cached - cache_write')
    assert.equal(codexParsed.steps[0].cacheReadInputTokens, 4_000)
    assert.equal(codexParsed.steps[0].cacheWriteInputTokens, 1_000)
    assert.equal(codexParsed.steps[0].totalInputTokens, 10_000)
    assert.equal(codexParsed.steps[0].thinkingTokens, 200)

    // 4. End-to-end self-check failure fallback to journal_items contextUsage + read-only zero-lock + missing files
    const env = await createSyntheticOrcaEnv()
    try {
      const agyBadId = '11111111-1111-4111-8111-111111111111'
      const agyBadDbPath = path.join(env.agyAccountHome, 'conversations', `${agyBadId}.db`)
      const agyDb = new DatabaseSync(agyBadDbPath)
      agyDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      // Deliberate mismatch: thinking (100) + visible (50) !== totalOutput (500)
      agyDb
        .prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')
        .run(
          0,
          makeAgyStepBlob({
            tsMs: 1_700_000_001_000,
            uncached: 10_000,
            totalOutput: 500,
            thinking: 100,
            visible: 50
          })
        )
      agyDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-agy-bad',
          JSON.stringify({
            provider: 'antigravity',
            accountHome: env.agyAccountHome,
            options: { model: 'gemini-4-hydrogen' },
            providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: agyBadId } }],
            lastTurn: { state: 'settled' }
          })
        )
      sessDb
        .prepare(
          'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, kind, turn_completed_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'sess-agy-bad',
          'e1',
          'turn-1',
          1,
          'turn',
          1_700_000_005_000,
          JSON.stringify({
            observedAt: 1_700_000_005_000,
            body: {
              kind: 'turn',
              contextUsage: {
                used: {
                  kind: 'estimate',
                  usage: {
                    inputTokens: 20_000,
                    cacheReadInputTokens: 5_000,
                    cacheCreationInputTokens: 0,
                    outputTokens: 600
                  }
                }
              }
            }
          })
        )
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })

      const detail = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-22',
        taskKey: 'PROJ-22',
        title: '自校验降级测试',
        isCompleted: false,
        relayChain: [
          {
            nodeId: 'dev:1',
            roleKind: 'bot',
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'working',
            round: 1,
            chatId: 'sess-agy-bad',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'qa:2',
            roleKind: 'bot',
            botId: 'bot-qa',
            displayName: 'qa-bot',
            visualState: 'waiting',
            round: 1,
            chatId: 'sess-missing-file',
            chatAvailable: true,
            handedOffAt: 1_700_000_010_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_010_000
      })

      assert.equal(detail.badge.isEstimated, true)
      assert.equal(detail.badge.tone, 'estimated')
      assert.equal(detail.badge.llmCalls, 1)
      assert.equal(detail.badge.totalInputTokens, 25_000)
      assert.equal(detail.nodeModels[0].thinkingTokens, null, 'estimated source must keep thinkingTokens null')
      assert.equal(detail.nodeModels[0].thinkingRatioPct, null)
      assert.ok(detail.degradedNodes.length >= 1)

      // Confirm zero WAL/SHM sidecar files created by readOnly SQLite access
      const agyFiles = await fs.readdir(path.join(env.agyAccountHome, 'conversations'))
      assert.equal(agyFiles.some((f) => f.endsWith('-wal') || f.endsWith('-shm')), false)
    } finally {
      await env.cleanup()
    }
  })

  test('AC-02: deduplicates session_id across follow_ups, slices reused Home Chat strictly by time window, and resolves 3-tier model fallback', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const claudeSessionId = '22222222-2222-4222-8222-222222222222'
      const claudeJsonlPath = path.join(env.claudeProjectsDir, 'proj-demo', `${claudeSessionId}.jsonl`)

      // Window for PROJ-22 in Home Chat is [10_000..20_000].
      // Step at 5_000 belongs to an older unrelated task; step at 15_000 belongs to PROJ-22; step at 35_000 belongs to a newer task.
      await fs.writeFile(
        claudeJsonlPath,
        [
          JSON.stringify({
            timestamp: new Date(5_000).toISOString(),
            message: { id: 'm-old', model: 'claude-opus-4-6', usage: { input_tokens: 99_000, output_tokens: 1_000 } }
          }),
          JSON.stringify({
            timestamp: new Date(15_000).toISOString(),
            message: { id: 'm-cur', model: 'claude-sonnet-4-6', usage: { input_tokens: 8_000, cache_read_input_tokens: 12_000, output_tokens: 400 } }
          }),
          JSON.stringify({
            timestamp: new Date(35_000).toISOString(),
            message: { id: 'm-new', model: 'claude-opus-4-6', usage: { input_tokens: 88_000, output_tokens: 900 } }
          })
        ].join('\n'),
        'utf8'
      )

      const botDb = new DatabaseSync(env.botItemsDbPath)
      botDb
        .prepare('INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('uid-home-22', 22, 'bot-pm', 'sess-home-shared', '[PROJ-22] 本次任务', 'done', 10_000, 20_000, 20_000)
      botDb
        .prepare('INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run('uid-home-99', 99, 'bot-pm', 'sess-home-shared', '[PROJ-99] 其他任务', 'done', 30_000, 40_000, 40_000)
      botDb
        .prepare('INSERT INTO item_links (item_uid, kind, ref) VALUES (?, ?, ?)')
        .run('uid-home-22', 'dispatch', 'ctx_disp_1')
      botDb.close()

      const codexId = '33333333-3333-4333-8333-333333333333'
      const codexPath = path.join(env.codexSessionsDir, '2026', '12', '22', `rollout-${codexId}.jsonl`)
      await fs.writeFile(
        codexPath,
        [
          JSON.stringify({ type: 'session_meta', payload: { id: codexId } }),
          JSON.stringify({
            type: 'event_msg',
            timestamp: new Date(16_000).toISOString(),
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: { total_tokens: 15_300 },
                last_token_usage: {
                  input_tokens: 15_000,
                  cached_input_tokens: 12_000,
                  output_tokens: 300,
                  reasoning_output_tokens: 90
                }
              }
            }
          })
        ].join('\n'),
        'utf8'
      )

      // Two follow_up dispatch contexts sharing the exact SAME assignee_orca_session_id -> must NOT double-count!
      const orchDb = new DatabaseSync(env.orchDbPath)
      orchDb
        .prepare('INSERT INTO dispatch_contexts (id, assignee_orca_session_id, dispatched_at, created_at, completed_at, follow_up_of_dispatch_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run('ctx_disp_1', 'sess-worker-shared', new Date(12_000).toISOString(), new Date(12_000).toISOString(), new Date(18_000).toISOString(), null)
      orchDb
        .prepare('INSERT INTO dispatch_contexts (id, assignee_orca_session_id, dispatched_at, created_at, completed_at, follow_up_of_dispatch_id) VALUES (?, ?, ?, ?, ?, ?)')
        .run('ctx_disp_2', 'sess-worker-shared', new Date(18_000).toISOString(), new Date(18_000).toISOString(), new Date(19_500).toISOString(), 'ctx_disp_1')
      orchDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      // Tier 1 model priority: resumeCursor.model overrides options.model and log model
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-home-shared',
          JSON.stringify({
            provider: 'claude',
            options: { model: 'claude-haiku-4-5' },
            resumeCursor: { model: 'claude-opus-4-6' },
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: claudeSessionId } }],
            lastTurn: { state: 'settled' }
          })
        )
      // Tier 3 fallback: no resumeCursor.model, no options.model -> falls back to log model or Unknown
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-worker-shared',
          JSON.stringify({
            provider: 'codex',
            providerHandleChain: [{ handle: { provider: 'codex', threadId: codexId } }],
            lastTurn: { state: 'settled' }
          })
        )
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })

      const detail = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-22',
        taskKey: 'PROJ-22',
        title: 'Home 切片与 session 去重',
        isCompleted: true,
        homeChatIds: new Set(['sess-home-shared']),
        relayChain: [
          {
            nodeId: 'pm:1',
            roleKind: 'bot',
            botId: 'bot-pm',
            displayName: 'pm-bot',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-home-shared',
            chatAvailable: true,
            handedOffAt: 10_000,
            handoffSummary: null,
            itemNumber: 22,
            links: [],
            workerPods: [
              {
                podId: 'p1',
                status: 'completed',
                agentName: 'codex',
                branch: null,
                taskSummary: 'round 1',
                startedAt: 12_000,
                settledAt: 18_000,
                dispatchRef: 'dispatch:ctx_disp_1',
                terminalHandle: null,
                worktreeId: null,
                workspaceKind: 'worktree',
                hostId: 'local'
              },
              {
                podId: 'p2',
                status: 'completed',
                agentName: 'codex',
                branch: null,
                taskSummary: 'follow_up',
                startedAt: 18_000,
                settledAt: 19_500,
                dispatchRef: 'dispatch:ctx_disp_2',
                terminalHandle: null,
                worktreeId: null,
                workspaceKind: 'worktree',
                hostId: 'local'
              }
            ]
          }
        ],
        workerPods: [],
        updatedAt: 20_000
      })

      // Total calls = 1 (Home Chat slice at 15_000) + 1 (deduped worker) = 2 (NOT 3 from outside window, NOT 3 from follow_up duplicate!)
      assert.equal(detail.badge.llmCalls, 2)
      assert.equal(detail.badge.totalInputTokens, 35_000)
      assert.equal(detail.badge.totalOutputTokens, 700)
      assert.equal(detail.nodeModels[0].model, 'claude-opus-4-6', 'resumeCursor.model wins Tier 1')
      assert.equal(detail.nodeModels[0].tier, 'heavy')
      assert.equal(detail.nodeModels[1].model, 'Unknown', 'Codex log without model falls back to Unknown')
      assert.equal(classifyModelTier('gemini-flash', null), 'light')
      assert.equal(classifyModelTier('gpt-6-standard', 'high'), 'heavy')
    } finally {
      await env.cleanup()
    }
  })

  test('AC-03 & AC-07: persists mtime+size cache for zero repeat I/O, skips journal tool-call during poll, sanitizes prompt args, and launches isolated optimization chat', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const agyId = '44444444-4444-4444-8444-444444444444'
      const agyDbPath = path.join(env.agyAccountHome, 'conversations', `${agyId}.db`)
      const agyDb = new DatabaseSync(agyDbPath)
      agyDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      const insertStep = agyDb.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')
      // Step 0: 25k input; Step 1: +55k jump (spike >= 40k -> danger) + cache drop; Step 2: 205k (>200k call!)
      insertStep.run(0, makeAgyStepBlob({ tsMs: 1_700_000_000_000, uncached: 25_000, cacheRead: 0, totalOutput: 300, thinking: 100, visible: 200 }))
      insertStep.run(1, makeAgyStepBlob({ tsMs: 1_700_000_400_000, uncached: 80_000, cacheRead: 0, totalOutput: 400, thinking: 200, visible: 200 }))
      insertStep.run(2, makeAgyStepBlob({ tsMs: 1_700_000_405_000, uncached: 125_000, cacheRead: 80_000, totalOutput: 500, thinking: 300, visible: 200 }))
      agyDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-dev-done-1',
          JSON.stringify({
            provider: 'antigravity',
            accountHome: env.agyAccountHome,
            options: { model: 'gemini-4-hydrogen' },
            location: { workspaceId: `repo-1::${env.workspaceDir}`, workspaceKind: 'git-worktree' },
            providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: agyId } }],
            lastTurn: { state: 'settled' }
          })
        )
      // Large tool-call stored in journal_items (must NOT be scanned during regular polling!)
      const hugePayload = 'X'.repeat(60_000)
      sessDb
        .prepare(
          'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, kind, turn_completed_at, payload_json, output_blob) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'sess-dev-done-1',
          'e1',
          'tc-1',
          2,
          'tool-call',
          1_700_000_400_000,
          JSON.stringify({
            observedAt: 1_700_000_400_000,
            body: {
              kind: 'tool-call',
              name: 'read_file',
              input: {
                file_path: path.join(os.homedir(), 'secret-proj', 'dist', 'bundle.json'),
                auth: 'Bearer top_secret_token_abc123456',
                extra: 'line1\nline2\t'.repeat(20)
              }
            }
          }),
          Buffer.from(hugePayload, 'utf8')
        )
      sessDb.close()

      // Verify sanitizeToolArgsForPrompt redacts secrets, replaces homedir, collapses newlines, <=120 chars
      const sanitized = sanitizeToolArgsForPrompt({
        file_path: path.join(os.homedir(), 'demo', 'file.ts'),
        token: 'Bearer my_secret_value_999',
        api_key: 'sk-1234567890',
        long: 'a'.repeat(200)
      })
      assert.equal(sanitized.includes('my_secret_value_999'), false)
      assert.equal(sanitized.includes('sk-1234567890'), false)
      assert.equal(sanitized.includes(os.homedir()), false)
      assert.equal(sanitized.includes('[REDACTED]'), true)
      assert.equal(sanitized.length <= 120, true)

      const { runner, calls } = createFakeRunner(async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return okJson({ bots: [{ id: 'bot-dev', name: 'dev-bot', paused: false }] })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return okJson({
            items: [
              {
                uid: 'u-done-22',
                number: 22,
                title: '[PROJ-22] 性能优化验证',
                status: 'done',
                chat: { id: 'sess-dev-done-1', kind: 'chat', title: '[PROJ-22] 性能优化验证' },
                closedAt: Date.now() - 60_000,
                updatedAt: Date.now() - 60_000
              }
            ]
          })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return okJson({ messages: [] })
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return okJson({ worktrees: [] })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          return okJson({ chats: [{ id: 'sess-dev-done-1', open: true }] })
        }
        if (args[0] === 'agent' && args[1] === 'installed') {
          return okJson({
            agents: [
              { id: 'codex', name: 'Codex', default: false },
              { id: 'antigravity', name: 'Antigravity', default: true }
            ]
          })
        }
        if (args[0] === 'agent' && args[1] === 'launch') {
          return okJson({ outcome: { kind: 'chat' } })
        }
        throw new Error(`unexpected cli: ${args.join(' ')}`)
      })

      const clipboardWritten: string[] = []
      workerModule.setWorkerTestDeps({
        cliRunner: runner,
        isCheckMode: false,
        orcaDataDir: env.orcaDataDir,
        claudeProjectsDir: env.claudeProjectsDir,
        codexSessionsDir: env.codexSessionsDir,
        clipboardWriter: async (text) => {
          clipboardWritten.push(text)
        }
      })

      const host = mockHost()
      const worker = await mountWorker(workerModule, { host })
      try {
        // First poll populates completedPipelines[0].tokenBadge and persists STORAGE_KEY_TOKEN_CACHE
        const snap1 = await worker.request('inbox.refresh')
        const pipe1 = snap1.completedPipelines?.[0]
        assert.ok(pipe1?.tokenBadge)
        assert.equal(pipe1.tokenBadge.tone, 'danger')
        assert.equal(pipe1.tokenBadge.over200kCalls, 1)
        assert.equal(pipe1.tokenBadge.peakContextTokens, 205_000)
        assert.equal(pipe1.tokenBadge.spikeCount >= 1, true)

        const persistedCache = host.data().storage[STORAGE_KEY_TOKEN_CACHE] as Record<string, unknown>
        assert.ok(persistedCache && Object.keys(persistedCache).length >= 1, 'persisted mtime+size cache must be saved')

        // Second poll with unchanged file fingerprint -> zero bill parsing I/O
        const mBefore = await worker.request('inbox.refresh')
        assert.ok(mBefore.completedPipelines?.[0]?.tokenBadge)
        // Verify engine stats: no journal tool-call scan occurred during polls
        const stats = workerModule.getLastWorkerDiagnosticsMetrics?.()
        if (stats) {
          assert.equal(stats.journalToolCallQueries, 0, 'polling must NEVER query journal_items tool-call')
          assert.equal(stats.cacheHits >= 1, true, 'second poll must hit mtime+size cache')
        }

        // Lazy detail RPC loads journal_items tool-call spikes & breakpoints
        const detail = await worker.request('inbox.getTokenDiagnosis', {
          pipelineKey: pipe1.pipelineKey
        })
        assert.ok(detail.spikes.length >= 1)
        assert.equal(detail.spikes[0].toolName, 'read_file')
        assert.equal(detail.spikes[0].argsSummary.includes('top_secret_token_abc123456'), false)
        assert.equal(detail.spikes[0].argsSummary.length <= 120, true)
        assert.equal(detail.optimizationPrompt.length <= 6000, true)
        assert.equal(/[$¥]|\b(?:USD|RMB)\b/.test(detail.optimizationPrompt), false, 'zero currency symbols')

        // Action 1: copyDiagnosticPrompt
        const copyRes = await worker.request('inbox.copyDiagnosticPrompt', {
          pipelineKey: pipe1.pipelineKey
        })
        assert.deepEqual(copyRes, { ok: true })
        assert.equal(clipboardWritten.length, 1)
        assert.equal(clipboardWritten[0].includes('PROJ-22'), true)

        // Action 2: launchOptimizationChat uses `orca agent launch --surface chat --focus` and NEVER agent send
        const launchRes = await worker.request('inbox.launchOptimizationChat', {
          pipelineKey: pipe1.pipelineKey
        })
        assert.equal(launchRes.ok, true)
        assert.equal(launchRes.agentId, 'antigravity')
        assert.equal(launchRes.worktreeSelector, `path:${env.workspaceDir}`)

        const launchCall = calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'launch')
        assert.ok(launchCall)
        assert.equal(launchCall.args.includes('--surface'), true)
        assert.equal(launchCall.args.includes('chat'), true)
        assert.equal(launchCall.args.includes('--focus'), true)
        assert.equal(launchCall.args.includes('--prompt'), true)
        assert.equal(calls.some((c) => c.args[0] === 'agent' && c.args[1] === 'send'), false)
        assert.equal(calls.some((c) => c.args[0] === 'orchestration' && c.args[1] === 'send'), false)
      } finally {
        await worker.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await env.cleanup()
    }
  })

  test('v0.6.0 edge guards: Home Chat without step timestamps degrades safely, cleaned workspace omits --worktree, and v0.5.0 cached snapshot hydrates cleanly', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const claudeNoTsId = '55555555-5555-4555-8555-555555555555'
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${claudeNoTsId}.jsonl`),
        JSON.stringify({
          message: {
            id: 'msg-no-ts',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 15_000, output_tokens: 200 }
          }
        }),
        'utf8'
      )

      const agyId = '66666666-6666-4666-8666-666666666666'
      const agyDb = new DatabaseSync(path.join(env.agyAccountHome, 'conversations', `${agyId}.db`))
      agyDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      agyDb
        .prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')
        .run(0, makeAgyStepBlob({ tsMs: 1_700_000_000_000, uncached: 12_000, totalOutput: 300, thinking: 100, visible: 200 }))
      agyDb.close()

      const deletedWorkspace = path.join(env.rootDir, 'deleted-worktree-dir')
      const sessDb = new DatabaseSync(env.sessDbPath)
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-home-nots',
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: claudeNoTsId } }]
          })
        )
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-cleaned-wt',
          JSON.stringify({
            provider: 'antigravity',
            accountHome: env.agyAccountHome,
            options: { model: 'gemini-4-hydrogen' },
            location: { workspaceId: `repo-1::${deletedWorkspace}`, workspaceKind: 'git-worktree' },
            providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: agyId } }]
          })
        )
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })

      // 1. Reused Home Chat missing timestamps -> degrades to unavailable to prevent cross-task bleed
      const homeDiag = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-30',
        taskKey: 'PROJ-30',
        title: 'Home 无时间戳防串台',
        isCompleted: false,
        homeChatIds: new Set(['sess-home-nots']),
        relayChain: [
          {
            nodeId: 'pm:1',
            roleKind: 'bot',
            botId: 'bot-pm',
            displayName: 'pm-bot',
            visualState: 'working',
            round: 1,
            chatId: 'sess-home-nots',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_010_000
      })
      assert.equal(homeDiag.badge.tone, 'unavailable')
      assert.equal(homeDiag.badge.llmCalls, 0)

      // 2. Cleaned workspace omits --worktree on launchOptimizationChat
      const { runner, calls } = createFakeRunner(async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return okJson({ bots: [{ id: 'bot-dev', name: 'dev-bot', paused: false }] })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return okJson({
            items: [
              {
                uid: 'u-wt-31',
                number: 31,
                title: '[PROJ-31] 已清理工作区兜底',
                status: 'in_progress',
                chat: { id: 'sess-cleaned-wt', kind: 'chat', title: '[PROJ-31] 已清理工作区兜底' },
                updatedAt: Date.now() - 5_000
              }
            ]
          })
        }
        if (args[0] === 'orchestration') return okJson({ messages: [] })
        if (args[0] === 'worktree') return okJson({ worktrees: [] })
        if (args[0] === 'bot' && args[1] === 'chats') return okJson({ chats: [] })
        if (args[0] === 'agent' && args[1] === 'installed') {
          return okJson({ agents: [{ id: 'antigravity', default: true }] })
        }
        if (args[0] === 'agent' && args[1] === 'launch') {
          return okJson({ outcome: { kind: 'chat' } })
        }
        throw new Error(`unexpected: ${args.join(' ')}`)
      })

      workerModule.setWorkerTestDeps({
        cliRunner: runner,
        isCheckMode: false,
        orcaDataDir: env.orcaDataDir,
        claudeProjectsDir: env.claudeProjectsDir,
        codexSessionsDir: env.codexSessionsDir
      })

      // 3. Seed legacy v0.5.0 snapshot (without tokenBadge or pipelineKey) into storage before mounting
      const legacyHost = mockHost({
        storage: {
          [STORAGE_KEY_CACHED]: {
            items: [
              {
                uid: 'legacy-u-1',
                number: 1,
                botId: 'bot-dev',
                botName: 'dev-bot',
                chatId: 'c1',
                title: 'Legacy item',
                context: 'ctx',
                questions: [],
                externalLinks: [],
                version: 1,
                askEventId: 'e1',
                askedAt: 1000,
                updatedAt: 1000
              }
            ],
            activePipelines: [],
            completedPipelines: [],
            lastSyncedAt: 1000,
            pollError: null,
            partialWarnings: [],
            pollIntervalSeconds: 15,
            notificationsEnabled: true
          }
        }
      })

      const worker = await mountWorker(workerModule, { host: legacyHost })
      try {
        const snap = await worker.request('inbox.refresh')
        const pipe = snap.activePipelines[0]
        assert.ok(pipe?.tokenBadge)
        const launchRes = await worker.request('inbox.launchOptimizationChat', {
          pipelineKey: pipe.pipelineKey
        })
        assert.equal(launchRes.worktreeSelector, null)
        const launchCall = calls.find((c) => c.args[0] === 'agent' && c.args[1] === 'launch')
        assert.ok(launchCall)
        assert.equal(launchCall.args.includes('--worktree'), false, 'must omit --worktree when path deleted')
      } finally {
        await worker.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-22 QA-Round-1 Regression (P1-1): active reused Home Chat keeps stable cache key without dynamic nowMs, zero repeat billReads or storage writes across polls, and re-reads on file append', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const homeNativeId = '77777777-7777-4777-8777-777777777777'
      const homeJsonlPath = path.join(env.claudeProjectsDir, 'proj-demo', `${homeNativeId}.jsonl`)
      const baseTime = 1_700_000_100_000

      const makeClaudeLine = (id: string, tsMs: number, input: number, output: number) =>
        JSON.stringify({
          timestamp: new Date(tsMs).toISOString(),
          message: {
            id,
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: input,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 4_000,
              output_tokens: output
            }
          }
        })

      await fs.writeFile(
        homeJsonlPath,
        [
          makeClaudeLine('m-home-1', baseTime + 1_000, 6_000, 120),
          makeClaudeLine('m-home-2', baseTime + 2_000, 8_000, 180)
        ].join('\n'),
        'utf8'
      )

      const settledNativeId = '88888888-8888-4888-8888-888888888888'
      const settledJsonlPath = path.join(env.claudeProjectsDir, 'proj-demo', `${settledNativeId}.jsonl`)
      await fs.writeFile(
        settledJsonlPath,
        makeClaudeLine('m-settled-1', baseTime + 500, 5_000, 100),
        'utf8'
      )

      const sessDb = new DatabaseSync(env.sessDbPath)
      // Note: lastTurn.state is 'settled' (e.g. reused Home Chat between turns while item/node is still active),
      // which previously triggered per-poll persisted storage key bloat when endMs=nowMs drifted.
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-active-home',
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: homeNativeId } }],
            lastTurn: { state: 'settled' }
          })
        )
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-settled-task',
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: settledNativeId } }],
            lastTurn: { state: 'settled' }
          })
        )
      sessDb.close()

      let clock = baseTime + 10_000
      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => clock
      })

      const pollTargets = [
        {
          pipelineKey: 'task:PROJ-SETTLED',
          taskKey: 'PROJ-SETTLED',
          title: '已完结任务',
          isCompleted: true,
          relayChain: [
            {
              nodeId: 'dev:1',
              roleKind: 'bot' as const,
              botId: 'bot-dev',
              displayName: 'dev-bot',
              visualState: 'completed' as const,
              round: 1,
              chatId: 'sess-settled-task',
              chatAvailable: true,
              handedOffAt: baseTime,
              handoffSummary: null,
              links: []
            }
          ],
          workerPods: [],
          updatedAt: baseTime + 5_000
        },
        {
          pipelineKey: 'task:PROJ-ACTIVE-HOME',
          taskKey: 'PROJ-ACTIVE-HOME',
          title: '活跃复用 Home Chat 任务',
          isCompleted: false,
          homeChatIds: new Set(['sess-active-home']),
          relayChain: [
            {
              nodeId: 'pm:1',
              roleKind: 'bot' as const,
              botId: 'bot-pm',
              displayName: 'pm-bot',
              visualState: 'working' as const,
              round: 1,
              chatId: 'sess-active-home',
              chatAvailable: true,
              handedOffAt: baseTime,
              handoffSummary: null,
              links: []
            }
          ],
          workerPods: [],
          updatedAt: baseTime + 5_000
        }
      ]

      let persisted: Record<string, TokenSummaryCacheEntry> = {}
      let storageWriteCount = 0

      // Poll 1: initial parse of both files (billReads === 2), only settled non-open session persisted (1 key)
      const m0 = engine.getMetrics()
      const p1 = await engine.collectPipelineBadges(pollTargets, persisted)
      const m1 = engine.getMetrics()
      if (p1.cacheChanged) {
        persisted = p1.nextPersistedCache
        storageWriteCount++
      }
      assert.equal(m1.billReads - m0.billReads, 2, 'first poll parses settled + active Home once')
      assert.equal(storageWriteCount, 1)
      const initialPersistedKeyCount = Object.keys(persisted).length
      assert.equal(initialPersistedKeyCount, 1, 'open-ended active Home window must not pollute persisted cache')
      assert.equal(p1.badgesByPipelineKey.get('task:PROJ-ACTIVE-HOME')?.llmCalls, 2)

      // Polls 2..4: clock advances +5s each poll, bill file mtime+size unchanged -> 0 billReads, 0 storage writes, 0 persistedKeys growth
      for (let pollIdx = 2; pollIdx <= 4; pollIdx++) {
        clock += 5_000
        const before = engine.getMetrics()
        const res = await engine.collectPipelineBadges(pollTargets, persisted)
        const after = engine.getMetrics()
        if (res.cacheChanged) {
          persisted = res.nextPersistedCache
          storageWriteCount++
        }
        assert.equal(after.billReads - before.billReads, 0, `poll #${pollIdx} must perform zero bill file reads`)
        assert.equal(after.cacheHits - before.cacheHits, 2, `poll #${pollIdx} must hit cache for both pipelines`)
        assert.equal(res.cacheChanged, false, `poll #${pollIdx} must not flag cacheChanged`)
        assert.equal(storageWriteCount, 1, `poll #${pollIdx} must not write storage again`)
        assert.equal(Object.keys(res.nextPersistedCache).length, initialPersistedKeyCount)
      }

      // Append new step to active Home Chat JSONL -> size/mtime changes -> Poll 5 re-reads incrementally
      clock += 5_000
      await fs.appendFile(
        homeJsonlPath,
        '\n' + makeClaudeLine('m-home-3', clock - 1_000, 10_000, 220),
        'utf8'
      )
      const beforeAppendPoll = engine.getMetrics()
      const p5 = await engine.collectPipelineBadges(pollTargets, persisted)
      const afterAppendPoll = engine.getMetrics()
      assert.equal(afterAppendPoll.billReads - beforeAppendPoll.billReads, 1, 'changed Home file must trigger incremental re-read')
      assert.equal(p5.badgesByPipelineKey.get('task:PROJ-ACTIVE-HOME')?.llmCalls, 3)
      assert.equal(p5.cacheChanged, false, 'still-active open Home window remains memory-cached without writing persisted storage')
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-22 QA-Round-1 Regression (P1-2): distinguishes empty vs corrupt Antigravity protobuf steps and degrades whole session to estimated on corrupt middle blob', async () => {
    // 1. Direct protobuf classification: step vs empty vs corrupt
    const step1 = makeAgyStepBlob({
      tsMs: 1_700_000_000_000,
      uncached: 20_000,
      totalOutput: 100,
      thinking: 40,
      visible: 60
    })
    assert.equal(parseAntigravityMetadataBlob(step1).kind, 'step')
    assert.equal(parseAntigravityMetadataBlob(new Uint8Array()).kind, 'empty')

    // Valid protobuf with only field 1 timestamp (no field 9 usage) -> 'empty'
    const noField9 = Uint8Array.from([0x0a, 0x02, 0x08, 0x01])
    assert.equal(parseAntigravityMetadataBlob(noField9).kind, 'empty')

    // Truncated protobuf -> 'corrupt'
    const truncated = step1.subarray(0, step1.length - 3)
    assert.equal(parseAntigravityMetadataBlob(truncated).kind, 'corrupt')

    // Illegal wire type (field 1, wire type 3 start-group) -> 'corrupt'
    const badWireType = Uint8Array.from([0x0b, ...step1])
    assert.equal(parseAntigravityMetadataBlob(badWireType).kind, 'corrupt')

    // Varint > 64-bit overflow -> 'corrupt'
    const varintOverflow = Uint8Array.from([0x48, ...Array(11).fill(0xff), 0x01])
    assert.equal(parseAntigravityMetadataBlob(varintOverflow).kind, 'corrupt')

    // Self-check mismatch (thinking + visible !== totalOutput) -> 'corrupt'
    const mismatchBlob = makeAgyStepBlob({
      tsMs: 1_700_000_000_000,
      uncached: 5_000,
      totalOutput: 100,
      thinking: 30,
      visible: 30
    })
    assert.equal(parseAntigravityMetadataBlob(mismatchBlob).kind, 'corrupt')

    // 2. End-to-end 3-step session: steps 0 & 2 valid with field 9, step 1 truncated corrupt blob -> MUST degrade to 'estimated'
    const env = await createSyntheticOrcaEnv()
    try {
      const corruptConvId = '99999999-9999-4999-8999-999999999999'
      const agyDb = new DatabaseSync(
        path.join(env.agyAccountHome, 'conversations', `${corruptConvId}.db`)
      )
      agyDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      const middleFull = makeAgyStepBlob({
        tsMs: 1_700_000_002_000,
        uncached: 99_999,
        cacheRead: 20_000,
        totalOutput: 200,
        thinking: 80,
        visible: 120
      })
      const insert = agyDb.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')
      insert.run(0, step1)
      insert.run(1, middleFull.subarray(0, middleFull.length - 3))
      insert.run(
        2,
        makeAgyStepBlob({
          tsMs: 1_700_000_004_000,
          uncached: 500,
          cacheRead: 20_000,
          totalOutput: 100,
          thinking: 40,
          visible: 60
        })
      )
      agyDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-agy-corrupt-mid',
          JSON.stringify({
            provider: 'antigravity',
            accountHome: env.agyAccountHome,
            options: { model: 'gemini-3-pro' },
            providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: corruptConvId } }],
            lastTurn: { state: 'settled' }
          })
        )
      sessDb
        .prepare(
          'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, kind, turn_completed_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'sess-agy-corrupt-mid',
          'e1',
          'turn-est-1',
          1,
          'turn',
          1_700_000_005_000,
          JSON.stringify({
            observedAt: 1_700_000_005_000,
            body: {
              kind: 'turn',
              contextUsage: {
                used: {
                  kind: 'estimate',
                  usage: {
                    inputTokens: 120_500,
                    cacheReadInputTokens: 40_000,
                    cacheCreationInputTokens: 0,
                    outputTokens: 400
                  }
                }
              }
            }
          })
        )
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })

      const detail = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-CORRUPT',
        taskKey: 'PROJ-CORRUPT',
        title: '中间坏帧降级测试',
        isCompleted: true,
        relayChain: [
          {
            nodeId: 'dev:1',
            roleKind: 'bot',
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-agy-corrupt-mid',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_006_000
      })

      assert.notEqual(detail.nodeModels[0].quality, 'exact', 'must never mark session with corrupt step as exact')
      assert.equal(detail.nodeModels[0].quality, 'estimated')
      assert.equal(detail.badge.isEstimated, true)
      assert.equal(detail.badge.totalInputTokens, 160_500, 'must fall back to journal_items contextUsage')
      assert.equal(detail.nodeModels[0].tier, 'heavy', 'gemini-3-pro must classify as heavy')
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-22 QA-Round-1 Regression (P2-1 & P2-2): tokenized classifyModelTier word boundaries and comprehensive sanitizeToolArgsForPrompt redaction', () => {
    // P2-1: Model tier word-boundary matching (gemini-3-pro must NOT match mini -> light)
    assert.equal(classifyModelTier('gemini-3-pro', null), 'heavy')
    assert.equal(classifyModelTier('gemini-2.5-pro', null), 'heavy')
    assert.equal(classifyModelTier('gemini-2.5-flash', null), 'light')
    assert.equal(classifyModelTier('gemini-2.5-flash-lite', null), 'light')
    assert.equal(classifyModelTier('gpt-4o-mini', null), 'light')
    assert.equal(classifyModelTier('claude-3-5-haiku', null), 'light')
    assert.equal(classifyModelTier('claude-opus-4-6', null), 'heavy')
    assert.equal(classifyModelTier('gemini-4-carbon', 'medium'), 'standard')
    assert.equal(classifyModelTier('gemini-4-carbon', 'high'), 'heavy')

    // P2-2: Comprehensive credential, token prefix, email, and cross-user home directory sanitization
    const fakeHome = ['', 'Users', 'owner-box'].join('/')
    const otherMacHome = ['', 'Users', 'alice', 'secret', 'id_rsa'].join('/')
    const otherLinuxHome = ['', 'home', 'bob', '.config', 'creds.json'].join('/')
    const otherWinHome = 'C:\\Users\\charlie\\secrets.txt'
    const fakeGhp = `${'ghp'}_${'a1B2'.repeat(9)}`
    const fakePat = `${'github_pat'}_${'c3D4'.repeat(7)}`
    const fakeSk = `${'sk'}-${'e5F6'.repeat(6)}`
    const fakeAkia = `${'AKIA'}${'0123456789ABCDEF'}`
    const fakeAsia = `${'ASIA'}${'FEDCBA9876543210'}`
    const fakeSlack = `${'xoxb'}-123456789012-abcdefABCDEF`
    const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'sigXYZ123'].join('.')
    const basicCred = 'dXNlcjpwYXNz'

    const sBasic = sanitizeToolArgsForPrompt(
      `curl -H "Authorization: Basic ${basicCred}" https://api.example.com`,
      fakeHome
    )
    assert.equal(sBasic.includes(basicCred), false, 'Basic auth base64 credential must be redacted')
    assert.ok(sBasic.includes('[REDACTED]'))

    const sCliAndEmail = sanitizeToolArgsForPrompt(
      'cli --password hunter2 --api-key="topsecret99" --user alice.dev@example.org',
      fakeHome
    )
    assert.equal(sCliAndEmail.includes('hunter2'), false)
    assert.equal(sCliAndEmail.includes('topsecret99'), false)
    assert.equal(sCliAndEmail.includes('alice.dev@example.org'), false)

    const sQuotedPass = sanitizeToolArgsForPrompt('password: "p@ss w0rd" secret=ab', fakeHome)
    assert.equal(sQuotedPass.includes('p@ss'), false)
    assert.equal(sQuotedPass.includes('w0rd'), false)
    assert.equal(sQuotedPass.includes('=ab'), false)

    const sUrlCred = sanitizeToolArgsForPrompt(
      'git clone https://deploy:s3cr3tPass@github.com/example/repo.git',
      fakeHome
    )
    assert.equal(sUrlCred.includes('s3cr3tPass'), false)
    assert.ok(sUrlCred.includes('https://[REDACTED]@github.com'))

    for (const tok of [fakeGhp, fakePat, fakeSk, fakeAkia, fakeAsia, fakeSlack, fakeJwt]) {
      const out = sanitizeToolArgsForPrompt(`run_with ${tok}`, fakeHome)
      assert.equal(out.includes(tok), false, `token ${tok.slice(0, 6)}... must be redacted`)
      assert.ok(out.includes('[REDACTED]'))
    }

    const sPaths = sanitizeToolArgsForPrompt(
      `cat ${otherMacHome} ${otherLinuxHome} ${otherWinHome}`,
      fakeHome
    )
    assert.equal(sPaths.includes('alice'), false)
    assert.equal(sPaths.includes('bob'), false)
    assert.equal(sPaths.includes('charlie'), false)
    assert.ok(sPaths.includes('~/secret/id_rsa'))
    assert.ok(sPaths.includes('~/.config/creds.json'))
    assert.ok(sPaths.includes('~\\secrets.txt'))

    // Same-prefix different-user paths must respect directory boundary (never turn C:\Users\dev-admin into ~-admin)
    const winHome = 'C:\\Users\\dev'
    const sWinSamePrefixRaw = sanitizeToolArgsForPrompt(
      'type C:\\Users\\dev\\a.txt C:\\Users\\dev-admin\\secret.txt',
      winHome
    )
    assert.equal(sWinSamePrefixRaw.includes('dev-admin'), false)
    assert.equal(sWinSamePrefixRaw.includes('~-admin'), false)
    assert.ok(sWinSamePrefixRaw.includes('~\\a.txt'))
    assert.ok(sWinSamePrefixRaw.includes('~\\secret.txt'))

    const sWinSamePrefixJson = sanitizeToolArgsForPrompt(
      { own: 'C:\\Users\\dev\\a.txt', other: 'C:\\Users\\dev-admin\\secret.txt' },
      winHome
    )
    assert.equal(sWinSamePrefixJson.includes('dev-admin'), false)
    assert.equal(sWinSamePrefixJson.includes('~-admin'), false)
    assert.ok(sWinSamePrefixJson.includes('"own":"~\\\\a.txt"'))
    assert.ok(sWinSamePrefixJson.includes('"other":"~\\\\secret.txt"'))

    const sPosixSamePrefix = sanitizeToolArgsForPrompt(
      'cat /Users/dev/a.txt /Users/dev-admin/secret.txt',
      '/Users/dev'
    )
    assert.equal(sPosixSamePrefix.includes('dev-admin'), false)
    assert.equal(sPosixSamePrefix.includes('~-admin'), false)
    assert.ok(sPosixSamePrefix.includes('~/a.txt'))
    assert.ok(sPosixSamePrefix.includes('~/secret.txt'))
  })

  test('REQ-22 QA-Round-1 Regression (P2-3): launchOptimizationChat prefers path:<dir> selector, retries once without --worktree on selector_not_found, and surfaces error when both fail', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const agyId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
      const agyDb = new DatabaseSync(path.join(env.agyAccountHome, 'conversations', `${agyId}.db`))
      agyDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      agyDb
        .prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')
        .run(
          0,
          makeAgyStepBlob({
            tsMs: 1_700_000_000_000,
            uncached: 15_000,
            totalOutput: 200,
            thinking: 80,
            visible: 120
          })
        )
      agyDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-wt-retry',
          JSON.stringify({
            provider: 'antigravity',
            accountHome: env.agyAccountHome,
            options: { model: 'gemini-3-pro' },
            location: {
              workspaceId: `stale-repo-id::${env.workspaceDir}`,
              workspaceKind: 'git-worktree'
            },
            providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: agyId } }],
            lastTurn: { state: 'settled' }
          })
        )
      sessDb.close()

      let launchMode: 'succeed_first' | 'fail_with_worktree_succeed_without' | 'fail_both' =
        'succeed_first'
      const launchCallsArgs: string[][] = []

      const { runner } = createFakeRunner(async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return okJson({ bots: [{ id: 'bot-dev', name: 'dev-bot', paused: false }] })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return okJson({
            items: [
              {
                uid: 'u-wt-retry-1',
                number: 42,
                title: '[PROJ-42] Worktree 选择器兼容与重试验证',
                status: 'in_progress',
                chat: { id: 'sess-wt-retry', kind: 'chat', title: '[PROJ-42] Worktree 选择器' },
                updatedAt: Date.now() - 5_000
              }
            ]
          })
        }
        if (args[0] === 'orchestration') return okJson({ messages: [] })
        if (args[0] === 'worktree') return okJson({ worktrees: [] })
        if (args[0] === 'bot' && args[1] === 'chats') return okJson({ chats: [] })
        if (args[0] === 'agent' && args[1] === 'installed') {
          return okJson({ agents: [{ id: 'antigravity', default: true }] })
        }
        if (args[0] === 'agent' && args[1] === 'launch') {
          launchCallsArgs.push([...args])
          const hasWorktree = args.includes('--worktree')
          if (launchMode === 'succeed_first') {
            return okJson({ outcome: { kind: 'chat' } })
          }
          if (launchMode === 'fail_with_worktree_succeed_without') {
            if (hasWorktree) {
              return errJson('selector_not_found', 'Worktree selector could not be resolved')
            }
            return okJson({ outcome: { kind: 'chat' } })
          }
          return errJson('action_failed', 'Agent runtime unavailable')
        }
        throw new Error(`unexpected: ${args.join(' ')}`)
      })

      workerModule.setWorkerTestDeps({
        cliRunner: runner,
        isCheckMode: false,
        orcaDataDir: env.orcaDataDir,
        claudeProjectsDir: env.claudeProjectsDir,
        codexSessionsDir: env.codexSessionsDir
      })

      const host = mockHost()
      const worker = await mountWorker(workerModule, { host })
      try {
        const snap = await worker.request('inbox.refresh')
        const pipeKey = snap.activePipelines[0].pipelineKey

        // 1. Prefers stable `path:<dir>` selector rather than raw `stale-repo-id::<dir>`
        launchCallsArgs.length = 0
        launchMode = 'succeed_first'
        const res1 = await worker.request('inbox.launchOptimizationChat', { pipelineKey: pipeKey })
        assert.equal(res1.ok, true)
        assert.equal(res1.worktreeSelector, `path:${env.workspaceDir}`)
        assert.equal(launchCallsArgs.length, 1)
        const wtFlagIdx = launchCallsArgs[0].indexOf('--worktree')
        assert.notEqual(wtFlagIdx, -1)
        assert.equal(launchCallsArgs[0][wtFlagIdx + 1], `path:${env.workspaceDir}`)

        // 2. First attempt with `--worktree` fails (`selector_not_found`) -> automatically retries once without `--worktree` and succeeds
        launchCallsArgs.length = 0
        launchMode = 'fail_with_worktree_succeed_without'
        const res2 = await worker.request('inbox.launchOptimizationChat', { pipelineKey: pipeKey })
        assert.equal(res2.ok, true)
        assert.equal(res2.worktreeSelector, null)
        assert.equal(launchCallsArgs.length, 2)
        assert.equal(launchCallsArgs[0].includes('--worktree'), true)
        assert.equal(launchCallsArgs[1].includes('--worktree'), false)

        // 3. Both attempts fail -> throws action_failed so panel renders amber copy-prompt fallback banner
        launchCallsArgs.length = 0
        launchMode = 'fail_both'
        await assert.rejects(
          () => worker.request('inbox.launchOptimizationChat', { pipelineKey: pipeKey }),
          (err: unknown) => (err as { code?: string }).code === 'action_failed'
        )
        assert.equal(launchCallsArgs.length, 2)
      } finally {
        await worker.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await env.cleanup()
    }
  })

  test('BUG-23 AC-01, AC-03 & AC-05: skips first-step and estimated spikes, returns null cacheHitRate for single-turn or zero-cache estimated sessions, parses array options.model, and invalidates v1 fingerprint cache', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const claudeColdId = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb'
      const claudeColdPath = path.join(env.claudeProjectsDir, 'proj-demo', `${claudeColdId}.jsonl`)
      await fs.writeFile(
        claudeColdPath,
        JSON.stringify({
          timestamp: '2026-12-23T01:00:00.000Z',
          message: {
            id: 'msg-cold-1',
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: 48_000,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              output_tokens: 600
            }
          }
        }),
        'utf8'
      )

      const sessDb = new DatabaseSync(env.sessDbPath)
      // 1. Single-turn 46.9k dsh estimated session with array options.model ["deepseek-official", "deepseek-flash"]
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-dsh-single',
          JSON.stringify({
            provider: 'dsh',
            options: { model: ['deepseek-official', 'deepseek-flash'] },
            lastTurn: { state: 'settled' }
          })
        )
      sessDb
        .prepare(
          'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, kind, turn_completed_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'sess-dsh-single',
          'e1',
          'turn-dsh-1',
          1,
          'turn',
          1_700_000_010_000,
          JSON.stringify({
            observedAt: 1_700_000_010_000,
            body: {
              kind: 'turn',
              contextUsage: {
                used: {
                  kind: 'estimate',
                  usage: {
                    inputTokens: 46_900,
                    cacheReadInputTokens: 0,
                    cacheCreationInputTokens: 0,
                    outputTokens: 850
                  }
                }
              }
            }
          })
        )

      // 2. Multi-turn dsh estimated session with +25k jump and 0 cacheRead -> must still have spikeCount = 0 and cacheHitRate = null
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-dsh-multi',
          JSON.stringify({
            provider: 'dsh',
            options: { model: ['deepseek-official', '  ', 'deepseek-chat'] },
            lastTurn: { state: 'settled' }
          })
        )
      const insertJournal = sessDb.prepare(
        'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, kind, turn_completed_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      for (const [ord, inp] of [
        [1, 20_000],
        [2, 45_000],
        [3, 72_000]
      ] as const) {
        insertJournal.run(
          'sess-dsh-multi',
          'e1',
          `turn-dsh-m${ord}`,
          ord,
          'turn',
          1_700_000_010_000 + ord * 1_000,
          JSON.stringify({
            observedAt: 1_700_000_010_000 + ord * 1_000,
            body: {
              kind: 'turn',
              contextUsage: {
                used: {
                  kind: 'estimate',
                  usage: {
                    inputTokens: inp,
                    cacheReadInputTokens: 0,
                    cacheCreationInputTokens: 0,
                    outputTokens: 400
                  }
                }
              }
            }
          })
        )
      }

      // 3. Single-turn exact cold-start session (48k input >= 40k, array options.model)
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-claude-cold',
          JSON.stringify({
            provider: 'claude',
            options: { model: ['anthropic-official', 'claude-haiku-4-5'] },
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: claudeColdId } }],
            lastTurn: { state: 'settled' }
          })
        )
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })

      // Case A: Single-turn 46.9k dsh estimated session
      const dshSingleDiag = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-DSH-1',
        taskKey: 'PROJ-DSH-1',
        title: '单轮 46.9k dsh 估算会话',
        isCompleted: true,
        relayChain: [
          {
            nodeId: 'dev:1',
            roleKind: 'bot',
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-dsh-single',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_015_000
      })

      assert.equal(dshSingleDiag.badge.spikeCount, 0, 'single-turn 46.9k estimated session must NOT count as spike')
      assert.equal(dshSingleDiag.badge.tone, 'estimated', 'must NOT turn danger from first-step >=40k')
      assert.equal(dshSingleDiag.badge.alerts.includes('context_spike'), false)
      assert.equal(dshSingleDiag.badge.cacheHitRate, null, 'single-turn / zero-cache estimated session must have null cacheHitRate')
      assert.equal(dshSingleDiag.nodeModels.length, 1)
      assert.equal(dshSingleDiag.nodeModels[0].model, 'deepseek-flash', 'array options.model must resolve clean model name')
      assert.equal(dshSingleDiag.nodeModels[0].tier, 'light')
      assert.ok(dshSingleDiag.optimizationPrompt.includes('Prompt Cache 命中率: N/A'))
      assert.ok(dshSingleDiag.optimizationPrompt.includes('单步上下文突刺 (>=10k): 0 处'))

      // Case B: Multi-turn dsh estimated session with 0 cacheRead
      const dshMultiDiag = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-DSH-3',
        taskKey: 'PROJ-DSH-3',
        title: '多轮 dsh 估算无缓存会话',
        isCompleted: true,
        relayChain: [
          {
            nodeId: 'dev:1',
            roleKind: 'bot',
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-dsh-multi',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_020_000
      })
      assert.equal(dshMultiDiag.badge.llmCalls, 3)
      assert.equal(dshMultiDiag.badge.spikeCount, 0, 'estimated steps must be excluded from step spikes')
      assert.equal(dshMultiDiag.badge.cacheHitRate, null, 'multi-turn estimated session with 0 cacheRead must have null cacheHitRate')
      assert.equal(dshMultiDiag.badge.alerts.includes('low_cache'), false)
      assert.equal(dshMultiDiag.nodeModels[0].model, 'deepseek-chat')

      // Case C: Single-turn exact 48k cold-start session + stale v0.6.0 fingerprint cache invalidation
      const st = await fs.stat(claudeColdPath)
      const legacyPersisted: Record<string, TokenSummaryCacheEntry> = {
        'sess-claude-cold': {
          cacheKey: 'sess-claude-cold',
          fingerprint: `${claudeColdPath}|${st.mtimeMs}|${st.size}`,
          billFilePath: claudeColdPath,
          provider: 'claude',
          model: 'Unknown',
          tier: 'unknown',
          quality: 'exact',
          sourceHint: null,
          llmCalls: 1,
          totalInputTokens: 48_000,
          totalOutputTokens: 600,
          totalCacheReadTokens: 0,
          thinkingTokens: 0,
          peakContextTokens: 48_000,
          over200kCalls: 0,
          spikeCount: 1,
          maxSpikeDelta: 48_000,
          hasContinuousCalls: false,
          lastAccessedAt: 1_700_000_000_000
        }
      }

      const coldTarget = {
        pipelineKey: 'task:PROJ-COLD-1',
        taskKey: 'PROJ-COLD-1',
        title: '单轮精确冷启动',
        isCompleted: true,
        relayChain: [
          {
            nodeId: 'dev:1',
            roleKind: 'bot' as const,
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed' as const,
            round: 1,
            chatId: 'sess-claude-cold',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_020_000
      }

      const pollRes = await engine.collectPipelineBadges([coldTarget], legacyPersisted)
      const coldBadge = pollRes.badgesByPipelineKey.get('task:PROJ-COLD-1')
      assert.ok(coldBadge)
      assert.equal(coldBadge.spikeCount, 0, 'legacy v0.6.0 cached first-step spike must be invalidated and recomputed to 0')
      assert.equal(coldBadge.tone, 'healthy')
      assert.equal(coldBadge.cacheHitRate, null, 'single-turn exact session must have null cacheHitRate')
      assert.equal(pollRes.nextPersistedCache['sess-claude-cold']?.model, 'claude-haiku-4-5')

      // Case D: Mixed multi-session (1 exact zero-cache turn + 1 estimated zero-cache turn -> llmCalls=2, isEstimated=true, totalCacheReadTokens=0) -> cacheHitRate must still be null
      const mixedZeroCacheDiag = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-MIXED-ZERO',
        taskKey: 'PROJ-MIXED-ZERO',
        title: '混合精确+估算零缓存双会话',
        isCompleted: true,
        relayChain: [
          {
            nodeId: 'pm:1',
            roleKind: 'bot',
            botId: 'bot-pm',
            displayName: 'pm-bot',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-claude-cold',
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'dev:2',
            roleKind: 'bot',
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-dsh-single',
            chatAvailable: true,
            handedOffAt: 1_700_000_005_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_020_000
      })
      assert.equal(mixedZeroCacheDiag.badge.llmCalls, 2)
      assert.equal(mixedZeroCacheDiag.badge.isEstimated, true)
      assert.equal(mixedZeroCacheDiag.badge.cacheHitRate, null, 'mixed exact+estimated with 0 cacheRead must return null instead of ≈ 0%')

      // Case E: normalizeSessionModelField edge cases
      assert.equal(normalizeSessionModelField(['deepseek-official', 'deepseek-flash']), 'deepseek-flash')
      assert.equal(normalizeSessionModelField(['anthropic', '  ', '']), 'anthropic')
      assert.equal(normalizeSessionModelField(['', '   ']), null)
      assert.equal(normalizeSessionModelField([]), null)
      assert.equal(normalizeSessionModelField(null), null)
      assert.equal(normalizeSessionModelField(123), null)
      assert.equal(normalizeSessionModelField('  gemini-2.5-pro  '), 'gemini-2.5-pro')
    } finally {
      await env.cleanup()
    }
  })

  test('BUG-23 AC-02 & AC-04: aligns optimization prompt when real context spike lacks large tool-call, filters recycled dispatch unavailable shells, and aggregates multi-session node models', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      // 4-Bot relayChain: pm-bot, arch-bot, dev-bot (2 valid sessions + 1 recycled shell), qa-bot
      // Plus 3 more recycled dispatch shells on pm-bot, arch-bot, qa-bot (total 4 recycled shells with unavailable/0 output)
      const makeAgySessionDb = (convId: string, steps: Array<{ tsMs: number; uncached: number; cacheRead?: number; totalOutput: number; thinking: number }>) => {
        const p = path.join(env.agyAccountHome, 'conversations', `${convId}.db`)
        const db = new DatabaseSync(p)
        db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
        const ins = db.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')
        steps.forEach((s, idx) => {
          ins.run(
            idx,
            makeAgyStepBlob({
              tsMs: s.tsMs,
              uncached: s.uncached,
              cacheRead: s.cacheRead ?? 0,
              totalOutput: s.totalOutput,
              thinking: s.thinking,
              visible: s.totalOutput - s.thinking
            })
          )
        })
        db.close()
      }

      const pmAgyId = 'cccccccc-1111-4111-8111-cccccccccccc'
      const archAgyId = 'dddddddd-1111-4111-8111-dddddddddddd'
      const devAgyId1 = 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee'
      const devAgyId2 = 'eeeeeeee-2222-4222-8222-eeeeeeeeeeee'
      const qaAgyId = 'ffffffff-1111-4111-8111-ffffffffffff'

      // pm-bot: 2 steps with +18k jump (12k -> 30k), NO large tool-call in journal_items -> triggers AC-02 prompt alignment!
      makeAgySessionDb(pmAgyId, [
        { tsMs: 1_700_000_001_000, uncached: 12_000, totalOutput: 300, thinking: 60 },
        { tsMs: 1_700_000_002_000, uncached: 20_000, cacheRead: 10_000, totalOutput: 500, thinking: 140 }
      ])
      makeAgySessionDb(archAgyId, [
        { tsMs: 1_700_000_003_000, uncached: 15_000, totalOutput: 400, thinking: 100 }
      ])
      // dev-bot valid session 1: 3 calls, 30k input, 1000 output, 200 thinking (20%)
      makeAgySessionDb(devAgyId1, [
        { tsMs: 1_700_000_004_000, uncached: 10_000, totalOutput: 300, thinking: 60 },
        { tsMs: 1_700_000_005_000, uncached: 2_000, cacheRead: 8_000, totalOutput: 300, thinking: 60 },
        { tsMs: 1_700_000_006_000, uncached: 2_000, cacheRead: 8_000, totalOutput: 400, thinking: 80 }
      ])
      // dev-bot valid session 2 (dispatched worker under same nodeLabel 'dev-bot' via item_links): 2 calls, 20k input, 3000 output, 2200 thinking
      // Combined dev-bot: 5 calls, 50k input, 4000 output, 2400 thinking -> thinkingRatioPct = 60%
      makeAgySessionDb(devAgyId2, [
        { tsMs: 1_700_000_007_000, uncached: 10_000, totalOutput: 1_500, thinking: 1_100 },
        { tsMs: 1_700_000_008_000, uncached: 2_000, cacheRead: 8_000, totalOutput: 1_500, thinking: 1_100 }
      ])
      makeAgySessionDb(qaAgyId, [
        { tsMs: 1_700_000_009_000, uncached: 14_000, totalOutput: 500, thinking: 100 }
      ])

      const botDb = new DatabaseSync(env.botItemsDbPath)
      const insItem = botDb.prepare(
        'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      const insLink = botDb.prepare('INSERT INTO item_links (item_uid, kind, ref) VALUES (?, ?, ?)')
      insItem.run('uid-b23-pm', 101, 'bot-pm', 'sess-b23-pm', '[PROJ-23] 链路诊断', 'done', 1_700_000_000_000, 1_700_000_010_000, 1_700_000_010_000)
      insItem.run('uid-b23-arch', 102, 'bot-arch', 'sess-b23-arch', '[PROJ-23] 链路诊断', 'done', 1_700_000_000_000, 1_700_000_010_000, 1_700_000_010_000)
      insItem.run('uid-b23-dev', 103, 'bot-dev', 'sess-b23-dev-1', '[PROJ-23] 链路诊断', 'done', 1_700_000_000_000, 1_700_000_010_000, 1_700_000_010_000)
      insItem.run('uid-b23-qa', 104, 'bot-qa', 'sess-b23-qa', '[PROJ-23] 链路诊断', 'done', 1_700_000_000_000, 1_700_000_010_000, 1_700_000_010_000)

      // Attach 4 recycled shell dispatches + 1 active/valid sub-session dispatch on dev-bot
      insLink.run('uid-b23-pm', 'dispatch', 'ctx_recycled_pm')
      insLink.run('uid-b23-arch', 'dispatch', 'ctx_recycled_arch')
      insLink.run('uid-b23-dev', 'dispatch', 'ctx_recycled_dev')
      insLink.run('uid-b23-dev', 'dispatch', 'ctx_valid_dev_2')
      insLink.run('uid-b23-qa', 'dispatch', 'ctx_recycled_qa')
      botDb.close()

      const orchDb = new DatabaseSync(env.orchDbPath)
      const insDisp = orchDb.prepare(
        'INSERT INTO dispatch_contexts (id, assignee_orca_session_id, dispatched_at, created_at, completed_at, follow_up_of_dispatch_id) VALUES (?, ?, ?, ?, ?, ?)'
      )
      insDisp.run('ctx_recycled_pm', 'sess-dead-pm', '2026-12-23T00:01:00Z', '2026-12-23T00:01:00Z', '2026-12-23T00:02:00Z', null)
      insDisp.run('ctx_recycled_arch', 'sess-dead-arch', '2026-12-23T00:02:00Z', '2026-12-23T00:02:00Z', '2026-12-23T00:03:00Z', null)
      insDisp.run('ctx_recycled_dev', 'sess-dead-dev', '2026-12-23T00:03:00Z', '2026-12-23T00:03:00Z', '2026-12-23T00:04:00Z', null)
      insDisp.run('ctx_valid_dev_2', 'sess-b23-dev-2', '2026-12-23T00:04:00Z', '2026-12-23T00:04:00Z', '2026-12-23T00:05:00Z', null)
      insDisp.run('ctx_recycled_qa', 'sess-dead-qa', '2026-12-23T00:05:00Z', '2026-12-23T00:05:00Z', '2026-12-23T00:06:00Z', null)
      orchDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      const insSess = sessDb.prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
      insSess.run('sess-b23-pm', JSON.stringify({
        provider: 'antigravity',
        accountHome: env.agyAccountHome,
        options: { model: 'gemini-2.5-flash' },
        providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: pmAgyId } }],
        lastTurn: { state: 'settled' }
      }))
      insSess.run('sess-b23-arch', JSON.stringify({
        provider: 'antigravity',
        accountHome: env.agyAccountHome,
        options: { model: 'gemini-3-pro' },
        providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: archAgyId } }],
        lastTurn: { state: 'settled' }
      }))
      insSess.run('sess-b23-dev-1', JSON.stringify({
        provider: 'antigravity',
        accountHome: env.agyAccountHome,
        options: { model: 'gemini-3-pro' },
        providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: devAgyId1 } }],
        lastTurn: { state: 'settled' }
      }))
      insSess.run('sess-b23-dev-2', JSON.stringify({
        provider: 'antigravity',
        accountHome: env.agyAccountHome,
        options: { model: 'gemini-3-pro' },
        providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: devAgyId2 } }],
        lastTurn: { state: 'settled' }
      }))
      insSess.run('sess-b23-qa', JSON.stringify({
        provider: 'antigravity',
        accountHome: env.agyAccountHome,
        options: { model: 'gemini-2.5-flash' },
        providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: qaAgyId } }],
        lastTurn: { state: 'settled' }
      }))
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })

      const detail = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-23',
        taskKey: 'PROJ-23',
        title: '4-Bot 接力与子会话聚合验证',
        isCompleted: true,
        relayChain: [
          {
            nodeId: 'pm:1',
            roleKind: 'bot',
            botId: 'bot-pm',
            displayName: 'pm-bot',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-b23-pm',
            chatAvailable: true,
            handedOffAt: 1_700_000_001_000,
            handoffSummary: null,
            itemNumber: 101,
            links: []
          },
          {
            nodeId: 'arch:2',
            roleKind: 'bot',
            botId: 'bot-arch',
            displayName: 'arch-bot',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-b23-arch',
            chatAvailable: true,
            handedOffAt: 1_700_000_003_000,
            handoffSummary: null,
            itemNumber: 102,
            links: []
          },
          {
            nodeId: 'dev:3',
            roleKind: 'bot',
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-b23-dev-1',
            chatAvailable: true,
            handedOffAt: 1_700_000_004_000,
            handoffSummary: null,
            itemNumber: 103,
            links: []
          },
          {
            nodeId: 'qa:4',
            roleKind: 'bot',
            botId: 'bot-qa',
            displayName: 'qa-bot',
            visualState: 'completed',
            round: 1,
            chatId: 'sess-b23-qa',
            chatAvailable: true,
            handedOffAt: 1_700_000_009_000,
            handoffSummary: null,
            itemNumber: 104,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: 1_700_000_010_000
      })

      // AC-02: 1 step spike (+18k on pm-bot) with 0 large tool-calls -> prompt must NOT claim "无 >=10k 单步上下文突刺"
      assert.equal(detail.badge.spikeCount, 1)
      assert.equal(detail.spikes.length, 0)
      assert.ok(
        detail.optimizationPrompt.includes('检测到上下文跃升，未定位到大体积工具调用记录'),
        'prompt must align with drawer copy when spikeCount > 0 and spikes.length === 0'
      )
      assert.equal(detail.optimizationPrompt.includes('无 >=10k 单步上下文突刺'), false)

      // AC-04: All 4 recycled unavailable shells filtered out; dev-bot's 2 valid sessions merged into 1 card!
      assert.equal(detail.nodeModels.length, 4, 'must render exactly 4 merged valid node cards without Unknown/0 shells')
      assert.equal(
        detail.nodeModels.some((m) => m.quality === 'unavailable' || m.llmCalls <= 0 || m.model === 'Unknown'),
        false
      )
      assert.ok(detail.degradedNodes.length >= 1, 'degradedNodes must remain populated for troubleshooting')

      const devCard = detail.nodeModels.find((m) => m.nodeLabel === 'dev-bot')
      assert.ok(devCard)
      assert.equal(devCard.model, 'gemini-3-pro')
      assert.equal(devCard.llmCalls, 5, 'must sum llmCalls (3 + 2)')
      assert.equal(devCard.totalInputTokens, 50_000, 'must sum totalInputTokens (30k + 20k)')
      assert.equal(devCard.totalOutputTokens, 4_000, 'must sum totalOutputTokens (1000 + 3000)')
      assert.equal(devCard.thinkingTokens, 2_400, 'must sum thinkingTokens (200 + 2200)')
      assert.equal(devCard.thinkingRatioPct, 60, 'must recompute thinkingRatioPct after aggregation (2400 / 4000 = 60%)')

      assert.equal(detail.nodeCallsBreakdown.length, 4)
      assert.equal(detail.nodeCallsBreakdown.some((n) => n.llmCalls <= 0), false)
      assert.deepEqual(detail.nodeCallsBreakdown[0], {
        nodeLabel: 'dev-bot',
        llmCalls: 5,
        peakSessionCalls: 3,
        baselineLimit: 25,
        isExperiential: false,
        tone: 'healthy'
      })
    } finally {
      await env.cleanup()
    }
  })

  test('BUG-24 AC-01 & AC-02: unifies badge and detail attribution across Home Chat pre-create calls, frozen updatedAt In progress, post-close final reply, adjacent Home task isolation, standalone branch Chat, and SQLite WAL writes', async () => {
    const env = await createSyntheticOrcaEnv()
    let walWriterDb: DatabaseSync | null = null
    try {
      const baseMs = 1_710_000_000_000
      const homeAgyId = '24242424-1111-4111-8111-111111111111'
      const branchAgyId = '24242424-2222-4222-8222-222222222222'

      // 1. Shared Home Chat Antigravity DB using WAL mode (keeps an open writer connection so Step #5 stays in .db-wal!)
      const homeDbPath = path.join(env.agyAccountHome, 'conversations', `${homeAgyId}.db`)
      walWriterDb = new DatabaseSync(homeDbPath)
      walWriterDb.exec('PRAGMA journal_mode = WAL;')
      walWriterDb.exec('PRAGMA wal_autocheckpoint = 0;')
      walWriterDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      const insertHomeStep = walWriterDb.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')

      // Turn 0 (base + 100s..120s): unrelated earlier casual chat in Home Chat (NO Bot Item) -> must NEVER bleed into #41 or #42
      insertHomeStep.run(
        1,
        makeAgyStepBlob({
          tsMs: baseMs + 110_000,
          uncached: 95_000,
          cacheRead: 0,
          totalOutput: 800,
          thinking: 400,
          visible: 400
        })
      )

      // Task A (#41, Done): Turn 1 spans [base + 200s .. base + 275s]
      // - 2 pre-create calls at +205s and +218s (before item.created_at = +230s!)
      // - 1 in-progress call at +250s
      // - item closed at +260s (closed_at = updated_at = +260s)
      // - 1 post-close final summary call at +270s (10s after closed_at, inside the same Turn 1!)
      insertHomeStep.run(
        2,
        makeAgyStepBlob({
          tsMs: baseMs + 205_000,
          uncached: 5_000,
          cacheRead: 15_000,
          totalOutput: 300,
          thinking: 100,
          visible: 200
        })
      )
      insertHomeStep.run(
        3,
        makeAgyStepBlob({
          tsMs: baseMs + 218_000,
          uncached: 2_000,
          cacheRead: 18_000,
          totalOutput: 250,
          thinking: 100,
          visible: 150
        })
      )
      insertHomeStep.run(
        4,
        makeAgyStepBlob({
          tsMs: baseMs + 250_000,
          uncached: 2_000,
          cacheRead: 18_000,
          totalOutput: 350,
          thinking: 150,
          visible: 200
        })
      )
      insertHomeStep.run(
        5,
        makeAgyStepBlob({
          tsMs: baseMs + 270_000,
          uncached: 1_000,
          cacheRead: 19_000,
          totalOutput: 300,
          thinking: 50,
          visible: 250
        })
      )

      // Task B (#42, In progress · 1m): Turn 2 starts at base + 300s (completedAt = null, still running!)
      // - 4 pre-create reasoning/tool steps at +304s, +312s, +320s, +328s (all >7s before item.created_at = +335s!)
      //   Total input = 100_000, cacheRead = 87_000 -> 87% cache hit rate!
      insertHomeStep.run(
        6,
        makeAgyStepBlob({
          tsMs: baseMs + 304_000,
          uncached: 7_000,
          cacheRead: 18_000,
          totalOutput: 400,
          thinking: 200,
          visible: 200
        })
      )
      insertHomeStep.run(
        7,
        makeAgyStepBlob({
          tsMs: baseMs + 312_000,
          uncached: 2_000,
          cacheRead: 23_000,
          totalOutput: 300,
          thinking: 100,
          visible: 200
        })
      )
      insertHomeStep.run(
        8,
        makeAgyStepBlob({
          tsMs: baseMs + 320_000,
          uncached: 2_000,
          cacheRead: 23_000,
          totalOutput: 300,
          thinking: 100,
          visible: 200
        })
      )
      insertHomeStep.run(
        9,
        makeAgyStepBlob({
          tsMs: baseMs + 328_000,
          uncached: 2_000,
          cacheRead: 23_000,
          totalOutput: 500,
          thinking: 250,
          visible: 250
        })
      )
      // Force initial checkpoint so steps 1..9 reside in main .db, while future step 10 stays exclusively in .db-wal
      walWriterDb.exec('PRAGMA wal_checkpoint(FULL);')

      // 2. Standalone branch Chat (non-Home) with pre-create and post-update calls
      const branchDbPath = path.join(env.agyAccountHome, 'conversations', `${branchAgyId}.db`)
      const branchDb = new DatabaseSync(branchDbPath)
      branchDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      branchDb
        .prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')
        .run(
          1,
          makeAgyStepBlob({
            tsMs: baseMs + 50_000,
            uncached: 4_000,
            cacheRead: 16_000,
            totalOutput: 200,
            thinking: 50,
            visible: 150
          })
        )
      branchDb
        .prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')
        .run(
          2,
          makeAgyStepBlob({
            tsMs: baseMs + 380_000,
            uncached: 2_000,
            cacheRead: 18_000,
            totalOutput: 300,
            thinking: 100,
            visible: 200
          })
        )
      branchDb.close()

      // 3. Populate bot-items.sqlite
      const botDb = new DatabaseSync(env.botItemsDbPath)
      botDb
        .prepare(
          'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'uid-b24-41',
          41,
          'bot-dev',
          'sess-home-b24',
          '[PROJ-41] 已完成前序任务',
          'done',
          baseMs + 230_000,
          baseMs + 260_000,
          baseMs + 260_000
        )
      botDb
        .prepare(
          'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'uid-b24-42',
          42,
          'bot-dev',
          'sess-home-b24',
          '[PROJ-42] 当前执行中任务',
          'in_progress',
          baseMs + 335_000,
          baseMs + 335_000,
          null
        )
      botDb
        .prepare(
          'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'uid-b24-43',
          43,
          'bot-qa',
          'sess-branch-b24',
          '[PROJ-43] 独立支线会话任务',
          'in_progress',
          baseMs + 300_000,
          baseMs + 305_000,
          null
        )
      botDb.close()

      // 4. Populate agent-session-domain.db (session records + journal_items turns)
      const sessDb = new DatabaseSync(env.sessDbPath)
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-home-b24',
          JSON.stringify({
            provider: 'antigravity',
            accountHome: env.agyAccountHome,
            options: { model: 'gemini-3-pro' },
            providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: homeAgyId } }],
            lastTurn: { state: 'working' }
          })
        )
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-branch-b24',
          JSON.stringify({
            provider: 'antigravity',
            accountHome: env.agyAccountHome,
            options: { model: 'gemini-3-flash' },
            providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: branchAgyId } }],
            lastTurn: { state: 'working' }
          })
        )

      const insertTurn = sessDb.prepare(
        'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, kind, turn_completed_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      // Turn 0: unrelated casual chat [100s..120s]
      insertTurn.run(
        'sess-home-b24',
        'e1',
        'turn-0',
        1,
        'turn',
        baseMs + 120_000,
        JSON.stringify({
          body: { kind: 'turn', startedAt: baseMs + 100_000, completedAt: baseMs + 120_000 }
        })
      )
      // Turn 1: Task A (#41) [200s..275s]
      insertTurn.run(
        'sess-home-b24',
        'e1',
        'turn-1',
        2,
        'turn',
        baseMs + 275_000,
        JSON.stringify({
          body: { kind: 'turn', startedAt: baseMs + 200_000, completedAt: baseMs + 275_000 }
        })
      )
      // Turn 2: Task B (#42) [300s..null] (still actively running!)
      insertTurn.run(
        'sess-home-b24',
        'e1',
        'turn-2',
        3,
        'turn',
        null,
        JSON.stringify({
          body: { kind: 'turn', startedAt: baseMs + 300_000, completedAt: null }
        })
      )
      sessDb.close()

      let clock = baseMs + 395_000 // 1m after #42 creation
      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => clock
      })

      const homeSet = new Set(['sess-home-b24'])
      const targetTaskA = {
        pipelineKey: 'task:PROJ-41',
        taskKey: 'PROJ-41',
        title: '已完成前序任务',
        isCompleted: true,
        homeChatIds: homeSet,
        relayChain: [
          {
            nodeId: 'origin:0',
            roleKind: 'owner' as const,
            botId: null,
            displayName: '你',
            visualState: 'completed' as const,
            round: 1,
            chatId: null,
            chatAvailable: false,
            handedOffAt: baseMs + 230_000,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'bot-dev:1',
            roleKind: 'bot' as const,
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed' as const,
            itemStatus: 'done' as const,
            itemNumber: 41,
            round: 1,
            chatId: 'orca_session_id:sess-home-b24',
            isHomeChat: true,
            chatAvailable: true,
            handedOffAt: baseMs + 230_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: baseMs + 260_000
      }

      // Notice visualState is 'completed' (e.g. non-tail hop while DB item #42 is still in_progress!) to also verify DB status authority
      const targetTaskB = {
        pipelineKey: 'task:PROJ-42',
        taskKey: 'PROJ-42',
        title: '当前执行中任务',
        isCompleted: false,
        homeChatIds: homeSet,
        relayChain: [
          {
            nodeId: 'origin:0',
            roleKind: 'owner' as const,
            botId: null,
            displayName: '你',
            visualState: 'completed' as const,
            round: 1,
            chatId: null,
            chatAvailable: false,
            handedOffAt: baseMs + 335_000,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'bot-dev:1',
            roleKind: 'bot' as const,
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed' as const,
            itemStatus: 'in_progress' as const,
            itemNumber: 42,
            round: 1,
            chatId: 'orca_session_id:sess-home-b24',
            isHomeChat: true,
            chatAvailable: true,
            handedOffAt: baseMs + 335_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: baseMs + 335_000
      }

      const targetTaskC = {
        pipelineKey: 'task:PROJ-43',
        taskKey: 'PROJ-43',
        title: '独立支线会话任务',
        isCompleted: false,
        homeChatIds: homeSet,
        relayChain: [
          {
            nodeId: 'bot-qa:1',
            roleKind: 'bot' as const,
            botId: 'bot-qa',
            displayName: 'qa-bot',
            visualState: 'working' as const,
            itemStatus: 'in_progress' as const,
            itemNumber: 43,
            round: 1,
            chatId: 'orca_session_id:sess-branch-b24',
            isHomeChat: false,
            chatAvailable: true,
            handedOffAt: baseMs + 300_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: baseMs + 305_000
      }

      const poll1 = await engine.collectPipelineBadges(
        [targetTaskA, targetTaskB, targetTaskC],
        {}
      )
      const badgeA = poll1.badgesByPipelineKey.get('task:PROJ-41')
      const badgeB = poll1.badgesByPipelineKey.get('task:PROJ-42')
      const badgeC = poll1.badgesByPipelineKey.get('task:PROJ-43')

      const detailA = await engine.diagnosePipeline(targetTaskA)
      const detailB = await engine.diagnosePipeline(targetTaskB)
      const detailC = await engine.diagnosePipeline(targetTaskC)

      // Task B (In progress · 1m): 4 pre-create calls, 92% warm-turn cache hit rate (87% overall raw), ZERO mismatch between badge and detail!
      assert.ok(badgeB)
      assert.equal(badgeB.llmCalls, 4, 'Task B badge must include 4 pre-create same-turn calls')
      assert.equal(badgeB.overallCacheHitRate, 87)
      assert.equal(badgeB.cacheHitRate, 92)
      assert.deepEqual(detailB.badge, badgeB, 'Task B detail.badge must strictly equal card badge')
      assert.equal(detailB.degradedNodes.length, 0, 'Task B must NOT report 该 Home 时间窗内无匹配的模型调用步骤')
      assert.deepEqual(detailB.nodeCallsBreakdown, [
        {
          nodeLabel: 'dev-bot',
          llmCalls: 4,
          peakSessionCalls: 4,
          baselineLimit: 25,
          isExperiential: false,
          tone: 'healthy'
        }
      ])

      // Task A (Completed): 2 pre-create + 1 mid + 1 post-close final reply = 4 calls, isolated from Turn 0 (95k) and Task B
      assert.ok(badgeA)
      assert.equal(badgeA.llmCalls, 4, 'Task A must capture pre-create + mid + post-close calls without bleeding')
      assert.equal(badgeA.totalInputTokens, 80_000)
      assert.deepEqual(detailA.badge, badgeA, 'Task A detail.badge must strictly equal card badge')

      // Task C (Standalone branch Chat): includes all 2 calls regardless of item.created_at
      assert.ok(badgeC)
      assert.equal(badgeC.llmCalls, 2)
      assert.deepEqual(detailC.badge, badgeC, 'Task C detail.badge must strictly equal card badge')

      // Now advance clock to +440s while Task B item.updated_at stays FROZEN at +335s,
      // and write Step #10 (+420s) ONLY into SQLite .db-wal (no checkpoint on main .db)!
      clock = baseMs + 440_000
      const mainDbSizeBefore = (await fs.stat(homeDbPath)).size
      insertHomeStep.run(
        10,
        makeAgyStepBlob({
          tsMs: baseMs + 420_000,
          uncached: 2_000,
          cacheRead: 23_000,
          totalOutput: 400,
          thinking: 200,
          visible: 200
        })
      )
      const mainDbSizeAfter = (await fs.stat(homeDbPath)).size
      assert.equal(mainDbSizeAfter, mainDbSizeBefore, 'uncheckpointed WAL write keeps main .db size unchanged')

      const poll2 = await engine.collectPipelineBadges(
        [targetTaskA, targetTaskB, targetTaskC],
        poll1.nextPersistedCache
      )
      const badgeB2 = poll2.badgesByPipelineKey.get('task:PROJ-42')
      const detailB2 = await engine.diagnosePipeline(targetTaskB)

      assert.ok(badgeB2)
      assert.equal(
        badgeB2.llmCalls,
        5,
        'badge must detect .db-wal growth and capture ongoing In progress calls despite frozen updatedAt'
      )
      assert.deepEqual(detailB2.badge, badgeB2, 'badge and detail must stay strictly identical after WAL append')
      // Task A remained settled at 4 calls without absorbing Task B's new call
      assert.equal(poll2.badgesByPipelineKey.get('task:PROJ-41')?.llmCalls, 4)

      // Blast-radius invariant: two items (#61, #62) created back-to-back inside ONE shared long Turn must partition without overlap or crushing #61!
      const sharedTurnAgyId = '24242424-6162-4111-8111-111111111111'
      const sharedTurnDb = new DatabaseSync(
        path.join(env.agyAccountHome, 'conversations', `${sharedTurnAgyId}.db`)
      )
      sharedTurnDb.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB);')
      const insShared = sharedTurnDb.prepare('INSERT INTO steps (idx, metadata) VALUES (?, ?)')
      // Single long Turn [500s..600s]: step@505s (pre #61), step@530s (during #61 [510s..550s]), step@555s (pre #62), step@580s (during #62 [560s..595s])
      for (const [idx, off] of [
        [1, 505_000],
        [2, 530_000],
        [3, 555_000],
        [4, 580_000]
      ] as const) {
        insShared.run(
          idx,
          makeAgyStepBlob({
            tsMs: baseMs + off,
            uncached: 4_000,
            cacheRead: 16_000,
            totalOutput: 200,
            thinking: 100,
            visible: 100
          })
        )
      }
      sharedTurnDb.close()

      const botDb2 = new DatabaseSync(env.botItemsDbPath)
      botDb2
        .prepare(
          'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'uid-b24-61',
          61,
          'bot-dev',
          'sess-home-longturn',
          '[PROJ-61] 同轮第一单',
          'done',
          baseMs + 510_000,
          baseMs + 550_000,
          baseMs + 550_000
        )
      botDb2
        .prepare(
          'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'uid-b24-62',
          62,
          'bot-dev',
          'sess-home-longturn',
          '[PROJ-62] 同轮第二单',
          'done',
          baseMs + 560_000,
          baseMs + 595_000,
          baseMs + 595_000
        )
      botDb2.close()

      const sessDb2 = new DatabaseSync(env.sessDbPath)
      sessDb2
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-home-longturn',
          JSON.stringify({
            provider: 'antigravity',
            accountHome: env.agyAccountHome,
            options: { model: 'gemini-3-pro' },
            providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: sharedTurnAgyId } }],
            lastTurn: { state: 'settled' }
          })
        )
      sessDb2
        .prepare(
          'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, kind, turn_completed_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'sess-home-longturn',
          'e1',
          'turn-long',
          1,
          'turn',
          baseMs + 600_000,
          JSON.stringify({
            body: { kind: 'turn', startedAt: baseMs + 500_000, completedAt: baseMs + 600_000 }
          })
        )
      sessDb2.close()

      const t61 = {
        pipelineKey: 'task:PROJ-61',
        taskKey: 'PROJ-61',
        title: '同轮第一单',
        isCompleted: true,
        homeChatIds: new Set(['sess-home-longturn']),
        relayChain: [
          {
            nodeId: 'bot-dev:0',
            roleKind: 'bot' as const,
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed' as const,
            itemStatus: 'done' as const,
            itemNumber: 61,
            round: 1,
            chatId: 'sess-home-longturn',
            isHomeChat: true,
            chatAvailable: true,
            handedOffAt: baseMs + 510_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: baseMs + 550_000
      }
      const t62 = {
        ...t61,
        pipelineKey: 'task:PROJ-62',
        taskKey: 'PROJ-62',
        title: '同轮第二单',
        relayChain: [{ ...t61.relayChain[0], itemNumber: 62, handedOffAt: baseMs + 560_000 }],
        updatedAt: baseMs + 595_000
      }
      const sharedPoll = await engine.collectPipelineBadges([t61, t62], {})
      const d61 = await engine.diagnosePipeline(t61)
      const d62 = await engine.diagnosePipeline(t62)
      assert.equal(d61.badge.llmCalls, 2, '#61 keeps its pre-create (505s) + active (530s) calls')
      assert.equal(d62.badge.llmCalls, 2, '#62 keeps its pre-create (555s) + active (580s) calls')
      assert.deepEqual(sharedPoll.badgesByPipelineKey.get('task:PROJ-61'), d61.badge)
      assert.deepEqual(sharedPoll.badgesByPipelineKey.get('task:PROJ-62'), d62.badge)
    } finally {
      if (walWriterDb) {
        try {
          walWriterDb.close()
        } catch {
          // ignore
        }
      }
      await env.cleanup()
    }
  })

  test('BUG-24 AC-01 Worker RPC consistency: cold-start cached Home snapshot fallback and live poll invalidation of diagnosedDetailByKey', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const baseMs = 1_715_000_000_000
      const homeClaudeId = '24242424-3333-4333-8333-333333333333'
      const claudeJsonlPath = path.join(env.claudeProjectsDir, 'proj-demo', `${homeClaudeId}.jsonl`)

      // Old step outside window (+10s) and 2 valid steps for item #52 (+110s, +120s)
      await fs.writeFile(
        claudeJsonlPath,
        [
          JSON.stringify({
            timestamp: new Date(baseMs + 10_000).toISOString(),
            message: { id: 'm-old', model: 'claude-sonnet-4-6', usage: { input_tokens: 90_000, output_tokens: 900 } }
          }),
          JSON.stringify({
            timestamp: new Date(baseMs + 110_000).toISOString(),
            message: { id: 'm-1', model: 'claude-sonnet-4-6', usage: { input_tokens: 3_000, cache_read_input_tokens: 17_000, output_tokens: 200 } }
          }),
          JSON.stringify({
            timestamp: new Date(baseMs + 120_000).toISOString(),
            message: { id: 'm-2', model: 'claude-sonnet-4-6', usage: { input_tokens: 2_000, cache_read_input_tokens: 18_000, output_tokens: 300 } }
          })
        ].join('\n'),
        'utf8'
      )

      const botDb = new DatabaseSync(env.botItemsDbPath)
      // Single item in this Home Chat (so isSharedHomeByDb === false! Relying on Home Chat flag!)
      botDb
        .prepare(
          'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'uid-b24-52',
          52,
          'bot-dev',
          'sess-single-home',
          '[PROJ-52] 单条 Home 会话测试',
          'in_progress',
          baseMs + 105_000,
          baseMs + 105_000,
          null
        )
      botDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-single-home',
          JSON.stringify({
            provider: 'claude',
            options: { model: 'claude-sonnet-4-6' },
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: homeClaudeId } }],
            lastTurn: { state: 'working' }
          })
        )
      sessDb.close()

      const clipboardWritten: string[] = []
      let releaseFirstPoll!: () => void
      const blockPollPromise = new Promise<void>((resolve) => {
        releaseFirstPoll = resolve
      })
      let shouldDelayFirstPoll = true

      const { runner } = createFakeRunner(async (args) => {
        if (shouldDelayFirstPoll && args[0] === 'bot' && args[1] === 'list') {
          shouldDelayFirstPoll = false
          await blockPollPromise
        }
        if (args[0] === 'bot' && args[1] === 'list') {
          return okJson({ bots: [{ id: 'bot-dev', name: 'dev-bot', paused: false }] })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return okJson({
            items: [
              {
                uid: 'uid-b24-52',
                number: 52,
                title: '[PROJ-52] 单条 Home 会话测试',
                status: 'in_progress',
                version: 1,
                createdAt: new Date(baseMs + 105_000).toISOString(),
                updatedAt: new Date(baseMs + 105_000).toISOString(),
                chat: { id: 'sess-single-home', kind: 'home', title: 'Home' }
              }
            ]
          })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          return okJson({
            chats: [{ id: 'sess-single-home', title: 'Home', home: true, closed: false }]
          })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return okJson({ messages: [] })
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return okJson({ worktrees: [] })
        }
        return okJson({})
      })

      workerModule.setWorkerTestDeps({
        cliRunner: runner,
        now: () => baseMs + 150_000,
        isCheckMode: false,
        orcaDataDir: env.orcaDataDir,
        claudeProjectsDir: env.claudeProjectsDir,
        codexSessionsDir: env.codexSessionsDir,
        clipboardWriter: async (text) => {
          clipboardWritten.push(text)
        }
      })

      // Seed STORAGE_KEY_CACHED with a hydrated Home Chat activePipeline BEFORE first poll finishes!
      const cachedSnap = {
        items: [],
        activePipelines: [
          {
            pipelineKey: 'task:PROJ-52',
            taskKey: 'PROJ-52',
            title: '单条 Home 会话测试',
            status: 'in_progress',
            currentBotId: 'bot-dev',
            currentBotName: 'dev-bot',
            currentChatId: 'sess-single-home',
            itemNumber: 52,
            relayChain: [
              {
                nodeId: 'bot-dev:0',
                roleKind: 'bot',
                botId: 'bot-dev',
                displayName: 'dev-bot',
                visualState: 'waiting',
                itemStatus: 'in_progress',
                itemNumber: 52,
                round: 1,
                chatId: 'sess-single-home',
                isHomeChat: true,
                chatAvailable: true,
                handedOffAt: baseMs + 105_000,
                handoffSummary: null,
                links: []
              }
            ],
            workerPods: [],
            waitingNote: null,
            externalLinks: [],
            updatedAt: baseMs + 105_000
          }
        ],
        completedPipelines: [],
        lastSyncedAt: baseMs + 105_000,
        pollError: null,
        partialWarnings: [],
        pollIntervalSeconds: 15,
        notificationsEnabled: true
      }

      const host = mockHost({
        storage: {
          [STORAGE_KEY_CACHED]: cachedSnap
        }
      })
      const worker = await mountWorker(workerModule, { host })
      try {
        // Call getTokenDiagnosis while first poll is still blocked -> fallback target MUST still treat sess-single-home as Home Chat (2 calls, NOT 3!)
        const coldDetail = await worker.request('inbox.getTokenDiagnosis', {
          pipelineKey: 'task:PROJ-52'
        })
        assert.equal(
          coldDetail.badge.llmCalls,
          2,
          'cold-start fallback target must honor isHomeChat and exclude m-old (90k)'
        )

        // Append 3rd call and unblock poll -> refresh updates badge to 3 calls and MUST invalidate cached diagnosedDetailByKey (was 2 calls)!
        await fs.appendFile(
          claudeJsonlPath,
          '\n' +
            JSON.stringify({
              timestamp: new Date(baseMs + 135_000).toISOString(),
              message: { id: 'm-3', model: 'claude-sonnet-4-6', usage: { input_tokens: 2_000, cache_read_input_tokens: 18_000, output_tokens: 250 } }
            }),
          'utf8'
        )
        releaseFirstPoll()
        const refreshedSnap = await worker.request('inbox.refresh')
        const refreshedPipe = refreshedSnap.activePipelines[0]
        assert.equal(refreshedPipe?.tokenBadge?.llmCalls, 3)

        await worker.request('inbox.copyDiagnosticPrompt', { pipelineKey: 'task:PROJ-52' })
        assert.equal(clipboardWritten.length, 1)
        assert.equal(
          clipboardWritten[0].includes('2. LLM 呼叫次数: 3 次'),
          true,
          'copyDiagnosticPrompt must not reuse stale 2-call diagnosedDetailByKey after badge refreshed to 3 calls'
        )
      } finally {
        releaseFirstPoll()
        await worker.deactivate()
      }
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-25 AC-01: evaluates per-node dynamic call baselines (regular <=25/40, experiential <=40/60) without false high_calls on multi-node low-call chains', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const sessDb = new DatabaseSync(env.sessDbPath)
      const insertSess = sessDb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )

      const writeClaudeCalls = async (id: string, count: number) => {
        const lines: string[] = []
        for (let i = 0; i < count; i++) {
          lines.push(
            JSON.stringify({
              timestamp: new Date(1_710_000_000_000 + i * 10_000).toISOString(),
              message: {
                id: `msg-${id}-${i}`,
                model: 'claude-sonnet-4-6',
                usage: {
                  input_tokens: i === 0 ? 15_000 : 2_000,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: i === 0 ? 0 : 15_000,
                  output_tokens: 300
                }
              }
            })
          )
        }
        await fs.writeFile(
          path.join(env.claudeProjectsDir, 'proj-demo', `${id}.jsonl`),
          lines.join('\n'),
          'utf8'
        )
      }

      // 1) 4 regular nodes × 8 calls = 32 calls total, peak single node = 8 -> healthy, NO high_calls
      for (let n = 1; n <= 4; n++) {
        const cid = `cccccccc-2501-4000-8000-00000000000${n}`
        await writeClaudeCalls(cid, 8)
        insertSess.run(
          `sess-r25-4x8-${n}`,
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { nativeId: cid } }],
            lastTurn: { state: 'settled' }
          })
        )
      }

      // 2) Experiential node (体验官) with 35 calls (<=40) + regular node with 20 calls (<=25) -> healthy, NO high_calls
      const expHealthyId = 'cccccccc-2501-4000-8000-000000000011'
      const regHealthyId = 'cccccccc-2501-4000-8000-000000000012'
      await writeClaudeCalls(expHealthyId, 35)
      await writeClaudeCalls(regHealthyId, 20)
      insertSess.run(
        'sess-r25-exp-35',
        JSON.stringify({
          provider: 'claude',
          providerHandleChain: [{ handle: { nativeId: expHealthyId } }],
          lastTurn: { state: 'settled' }
        })
      )
      insertSess.run(
        'sess-r25-reg-20',
        JSON.stringify({
          provider: 'claude',
          providerHandleChain: [{ handle: { nativeId: regHealthyId } }],
          lastTurn: { state: 'settled' }
        })
      )

      // 3) Mixed chain: Experiential node 35 calls (<=40 healthy) + Regular node 30 calls (26..40 warning) -> MUST NOT mask regular node warning!
      const regWarnId = 'cccccccc-2501-4000-8000-000000000013'
      await writeClaudeCalls(regWarnId, 30)
      insertSess.run(
        'sess-r25-reg-30',
        JSON.stringify({
          provider: 'claude',
          providerHandleChain: [{ handle: { nativeId: regWarnId } }],
          lastTurn: { state: 'settled' }
        })
      )

      // 4) Regular node > 40 calls (42 calls) -> danger; Experiential node > 40 calls (45 calls, <=60) -> warning
      const regDangerId = 'cccccccc-2501-4000-8000-000000000014'
      const expWarnId = 'cccccccc-2501-4000-8000-000000000015'
      await writeClaudeCalls(regDangerId, 42)
      await writeClaudeCalls(expWarnId, 45)
      insertSess.run(
        'sess-r25-reg-42',
        JSON.stringify({
          provider: 'claude',
          providerHandleChain: [{ handle: { nativeId: regDangerId } }],
          lastTurn: { state: 'settled' }
        })
      )
      insertSess.run(
        'sess-r25-exp-45',
        JSON.stringify({
          provider: 'claude',
          providerHandleChain: [{ handle: { nativeId: expWarnId } }],
          lastTurn: { state: 'settled' }
        })
      )
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })

      const makeBotNode = (idx: number, name: string, chatId: string) => ({
        nodeId: `node-${idx}`,
        roleKind: 'bot' as const,
        botId: `bot-${idx}`,
        displayName: name,
        visualState: 'completed' as const,
        chatId,
        chatAvailable: true,
        isCurrent: idx === 1,
        round: idx,
        itemNumber: null,
        itemStatus: 'done' as const,
        waitingOnText: null,
        workerPods: [],
        markdownBody: null,
        links: [],
        handedOffAt: null,
        handoffSummary: null
      })

      // Case 1: 4 × 8 = 32 calls
      const diag4x8 = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-4X8',
        taskKey: 'PROJ-25-4X8',
        title: '四节点低步数接力链',
        isCompleted: true,
        relayChain: [
          makeBotNode(1, 'pm-bot', 'sess-r25-4x8-1'),
          makeBotNode(2, 'dev-bot', 'sess-r25-4x8-2'),
          makeBotNode(3, 'qa-bot', 'sess-r25-4x8-3'),
          makeBotNode(4, 'release-bot', 'sess-r25-4x8-4')
        ],
        workerPods: [],
        updatedAt: 1_710_000_500_000
      })
      assert.equal(diag4x8.badge.llmCalls, 32)
      assert.equal(diag4x8.badge.peakNodeCalls, 8)
      assert.equal(diag4x8.badge.alerts.includes('high_calls'), false, '4×8=32 calls must not false-alarm high_calls')
      assert.equal(diag4x8.badge.tone, 'healthy')
      assert.ok(diag4x8.optimizationPrompt.includes('单节点峰值 8 次'))
      assert.ok(diag4x8.optimizationPrompt.includes('<=25'))
      assert.ok(diag4x8.optimizationPrompt.includes('<=40'))

      // Case 2: Experiential 35 + Regular 20 -> healthy
      const diagExpOk = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-EXP-OK',
        taskKey: 'PROJ-25-EXP-OK',
        title: '体验官实测放宽基线验证',
        isCompleted: true,
        relayChain: [
          makeBotNode(1, 'dev-bot', 'sess-r25-reg-20'),
          makeBotNode(2, '体验官', 'sess-r25-exp-35')
        ],
        workerPods: [],
        updatedAt: 1_710_000_500_000
      })
      assert.equal(diagExpOk.badge.llmCalls, 55)
      assert.equal(diagExpOk.badge.peakNodeCalls, 35)
      assert.equal(diagExpOk.badge.peakNodeLabel, '体验官')
      assert.equal(diagExpOk.badge.alerts.includes('high_calls'), false, 'experiential 35 calls <= 40 must be healthy')
      assert.equal(diagExpOk.badge.tone, 'healthy')

      // Case 3: Mixed Experiential 35 (ok) + Regular 30 (warning >25) -> warning, high_calls triggered!
      const diagMixed = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-MIXED',
        taskKey: 'PROJ-25-MIXED',
        title: '混合链常规节点超限不被实测掩盖',
        isCompleted: true,
        relayChain: [
          makeBotNode(1, 'dev-bot', 'sess-r25-reg-30'),
          makeBotNode(2, '体验官', 'sess-r25-exp-35')
        ],
        workerPods: [],
        updatedAt: 1_710_000_500_000
      })
      assert.equal(diagMixed.badge.alerts.includes('high_calls'), true, 'regular 30 calls (>25) must trigger high_calls even alongside experiential 35')
      assert.equal(diagMixed.badge.tone, 'warning')

      // Case 4: Regular 42 (>40) -> danger; Experiential 45 (>40) -> warning
      const diagRegDanger = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-REG-DANGER',
        taskKey: 'PROJ-25-REG-DANGER',
        title: '常规节点超 40 告警',
        isCompleted: true,
        relayChain: [makeBotNode(1, 'dev-bot', 'sess-r25-reg-42')],
        workerPods: [],
        updatedAt: 1_710_000_500_000
      })
      assert.equal(diagRegDanger.badge.alerts.includes('high_calls'), true)
      assert.equal(diagRegDanger.badge.tone, 'danger')

      const diagExpWarn = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-EXP-WARN',
        taskKey: 'PROJ-25-EXP-WARN',
        title: '实测节点超 40 关注',
        isCompleted: true,
        relayChain: [makeBotNode(1, 'UI 实测专员', 'sess-r25-exp-45')],
        workerPods: [],
        updatedAt: 1_710_000_500_000
      })
      assert.equal(diagExpWarn.badge.alerts.includes('high_calls'), true)
      assert.equal(diagExpWarn.badge.tone, 'warning')
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-25 AC-02: computes warm-turn cache hit rate excluding per-session cold start, guards all-single-call chains, and splits >5m TTL drops vs <=5m hot prefix breaks', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const sessDb = new DatabaseSync(env.sessDbPath)
      const insertSess = sessDb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )

      const writeClaudeSteps = async (
        id: string,
        steps: Array<{ tsMs: number; inp: number; cacheRead: number }>
      ) => {
        const lines = steps.map((s, idx) =>
          JSON.stringify({
            timestamp: new Date(s.tsMs).toISOString(),
            message: {
              id: `msg-${id}-${idx}`,
              model: 'claude-sonnet-4-6',
              usage: {
                input_tokens: s.inp,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: s.cacheRead,
                output_tokens: 250
              }
            }
          })
        )
        await fs.writeFile(
          path.join(env.claudeProjectsDir, 'proj-demo', `${id}.jsonl`),
          lines.join('\n'),
          'utf8'
        )
      }

      const T0 = 1_710_100_000_000

      // 1) Multi-session cold-start exclusion: 2 sessions, each has Step 1 (25k uncached, 0 cache) + Step 2 (3k uncached, 22k cacheRead)
      // Raw total: 44k / 100k = 44% (<70%!), Warm-turn total: 44k / 50k = 88% (>=70% healthy!)
      const multiWarm1 = 'cccccccc-2502-4000-8000-000000000001'
      const multiWarm2 = 'cccccccc-2502-4000-8000-000000000002'
      await writeClaudeSteps(multiWarm1, [
        { tsMs: T0, inp: 25_000, cacheRead: 0 },
        { tsMs: T0 + 15_000, inp: 3_000, cacheRead: 22_000 }
      ])
      await writeClaudeSteps(multiWarm2, [
        { tsMs: T0 + 30_000, inp: 25_000, cacheRead: 0 },
        { tsMs: T0 + 45_000, inp: 3_000, cacheRead: 22_000 }
      ])
      insertSess.run(
        'sess-r25-warm-1',
        JSON.stringify({ provider: 'claude', providerHandleChain: [{ handle: { nativeId: multiWarm1 } }], lastTurn: { state: 'settled' } })
      )
      insertSess.run(
        'sess-r25-warm-2',
        JSON.stringify({ provider: 'claude', providerHandleChain: [{ handle: { nativeId: multiWarm2 } }], lastTurn: { state: 'settled' } })
      )

      // 2) Multi-node all-single-call chain (3 nodes × 1 call each = 3 total calls, 0 warm turns) -> NO low_cache false alarm!
      for (let i = 1; i <= 3; i++) {
        const sid = `cccccccc-2502-4000-8000-00000000001${i}`
        await writeClaudeSteps(sid, [{ tsMs: T0 + i * 5_000, inp: 20_000, cacheRead: 0 }])
        insertSess.run(
          `sess-r25-single-${i}`,
          JSON.stringify({ provider: 'claude', providerHandleChain: [{ handle: { nativeId: sid } }], lastTurn: { state: 'settled' } })
        )
      }

      // 3) TTL natural expiry (Δt = 6 min = 360_000 ms > 300_000 ms) -> ttlCacheDropCount = 1, hotCacheBreakCount = 0, NO low_cache alarm!
      const ttlId = 'cccccccc-2502-4000-8000-000000000021'
      await writeClaudeSteps(ttlId, [
        { tsMs: T0, inp: 20_000, cacheRead: 0 },
        { tsMs: T0 + 20_000, inp: 2_000, cacheRead: 20_000 },
        { tsMs: T0 + 20_000 + 360_000, inp: 22_000, cacheRead: 0 } // Δt = 6m (>5m) TTL expiry
      ])
      insertSess.run(
        'sess-r25-ttl',
        JSON.stringify({ provider: 'claude', providerHandleChain: [{ handle: { nativeId: ttlId } }], lastTurn: { state: 'settled' } })
      )

      // 4) Hot prefix break (Δt = 40s <= 300_000 ms, relative cache_read drop > 70%: 30k -> 6k = 80% drop, overall warm hit rate still >70%) -> hotCacheBreakCount = 1, triggers low_cache warning!
      const hotBreakId = 'cccccccc-2502-4000-8000-000000000022'
      await writeClaudeSteps(hotBreakId, [
        { tsMs: T0, inp: 30_000, cacheRead: 0 },
        { tsMs: T0 + 15_000, inp: 2_000, cacheRead: 30_000 },
        { tsMs: T0 + 30_000, inp: 2_000, cacheRead: 32_000 },
        { tsMs: T0 + 70_000, inp: 28_000, cacheRead: 6_000 }, // Δt = 40s <= 5m, 32k -> 6k (>70% relative drop!)
        { tsMs: T0 + 90_000, inp: 2_000, cacheRead: 34_000 }
      ])
      insertSess.run(
        'sess-r25-hot-break',
        JSON.stringify({ provider: 'claude', providerHandleChain: [{ handle: { nativeId: hotBreakId } }], lastTurn: { state: 'settled' } })
      )
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })

      const makeNode = (idx: number, name: string, chatId: string) => ({
        nodeId: `n-${idx}`,
        roleKind: 'bot' as const,
        botId: `b-${idx}`,
        displayName: name,
        visualState: 'completed' as const,
        chatId,
        chatAvailable: true,
        isCurrent: idx === 1,
        round: idx,
        itemNumber: null,
        itemStatus: 'done' as const,
        waitingOnText: null,
        workerPods: [],
        markdownBody: null,
        links: [],
        handedOffAt: null,
        handoffSummary: null
      })

      // Assert Case 1: Warm-turn hit rate 88%, raw 44%, healthy
      const diagWarm = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-WARM',
        taskKey: 'PROJ-25-WARM',
        title: '多会话首呼剔除热轮次验证',
        isCompleted: true,
        relayChain: [makeNode(1, 'pm-bot', 'sess-r25-warm-1'), makeNode(2, 'dev-bot', 'sess-r25-warm-2')],
        workerPods: [],
        updatedAt: T0 + 100_000
      })
      assert.equal(diagWarm.badge.cacheHitRate, 88)
      assert.equal(diagWarm.badge.overallCacheHitRate, 44)
      assert.equal(diagWarm.badge.alerts.includes('low_cache'), false)
      assert.equal(diagWarm.badge.tone, 'healthy')
      assert.ok(diagWarm.optimizationPrompt.includes('88%'))
      assert.ok(diagWarm.optimizationPrompt.includes('44%'))

      // Assert Case 2: 3 nodes × 1 call -> warmLlmCalls = 0, cacheHitRate = null, NO low_cache
      const diagAllSingle = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-ALL-SINGLE',
        taskKey: 'PROJ-25-ALL-SINGLE',
        title: '多节点全单呼无热轮次',
        isCompleted: true,
        relayChain: [
          makeNode(1, 'pm-bot', 'sess-r25-single-1'),
          makeNode(2, 'dev-bot', 'sess-r25-single-2'),
          makeNode(3, 'qa-bot', 'sess-r25-single-3')
        ],
        workerPods: [],
        updatedAt: T0 + 100_000
      })
      assert.equal(diagAllSingle.badge.llmCalls, 3)
      assert.equal(diagAllSingle.badge.warmLlmCalls, 0)
      assert.equal(diagAllSingle.badge.cacheHitRate, null)
      assert.equal(diagAllSingle.badge.alerts.includes('low_cache'), false)
      assert.equal(diagAllSingle.badge.tone, 'healthy')
      assert.ok(diagAllSingle.optimizationPrompt.includes('首轮冷启动（无热轮次）'))

      // Assert Case 3: Δt > 5m -> TTL natural expiry 1, hot break 0, NO low_cache alarm
      const diagTtl = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-TTL',
        taskKey: 'PROJ-25-TTL',
        title: '超过 5 分钟 TTL 自然过期',
        isCompleted: true,
        relayChain: [makeNode(1, 'dev-bot', 'sess-r25-ttl')],
        workerPods: [],
        updatedAt: T0 + 500_000
      })
      assert.equal(diagTtl.badge.ttlCacheDropCount, 1)
      assert.equal(diagTtl.badge.hotCacheBreakCount, 0)
      assert.equal(diagTtl.cacheBreakpoints[0]?.category, 'ttl_expired')
      assert.equal(diagTtl.badge.alerts.includes('low_cache'), false, 'Δt > 5m TTL natural expiry must NOT trigger low_cache alarm')
      assert.equal(diagTtl.badge.tone, 'healthy')
      assert.ok(diagTtl.optimizationPrompt.includes('TTL 自然过期 1 次'))
      assert.ok(diagTtl.optimizationPrompt.includes('热执行前缀击穿 0 次'))

      // Assert Case 4: Δt <= 5m -> Hot prefix break 1, triggers low_cache warning!
      const diagHot = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-HOT',
        taskKey: 'PROJ-25-HOT',
        title: '5 分钟内热执行前缀击穿',
        isCompleted: true,
        relayChain: [makeNode(1, 'dev-bot', 'sess-r25-hot-break')],
        workerPods: [],
        updatedAt: T0 + 500_000
      })
      assert.equal(diagHot.badge.ttlCacheDropCount, 0)
      assert.equal(diagHot.badge.hotCacheBreakCount, 1)
      assert.equal(diagHot.cacheBreakpoints[0]?.category, 'hot_prefix_break')
      assert.equal(diagHot.badge.alerts.includes('low_cache'), true, 'Δt <= 5m hot prefix break MUST trigger low_cache alarm')
      assert.equal(diagHot.badge.tone, 'warning')
      assert.ok(diagHot.optimizationPrompt.includes('TTL 自然过期 0 次'))
      assert.ok(diagHot.optimizationPrompt.includes('热执行前缀击穿 1 次'))

      // Blast-radius exact boundary proof: Δt === 300_000 ms (<=5m) -> hot_prefix_break (warning), Δt === 300_001 ms (>5m) -> ttl_expired (healthy)
      const exact300kId = 'cccccccc-2502-4000-8000-000000000031'
      const exact300kPlus1Id = 'cccccccc-2502-4000-8000-000000000032'
      await writeClaudeSteps(exact300kId, [
        { tsMs: T0, inp: 20_000, cacheRead: 0 },
        { tsMs: T0 + 300_000, inp: 20_000, cacheRead: 0 }
      ])
      await writeClaudeSteps(exact300kPlus1Id, [
        { tsMs: T0, inp: 20_000, cacheRead: 0 },
        { tsMs: T0 + 300_001, inp: 20_000, cacheRead: 0 }
      ])
      const boundaryDb = new DatabaseSync(env.sessDbPath)
      boundaryDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run('sess-r25-300k', JSON.stringify({ provider: 'claude', providerHandleChain: [{ handle: { nativeId: exact300kId } }], lastTurn: { state: 'settled' } }))
      boundaryDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run('sess-r25-300k1', JSON.stringify({ provider: 'claude', providerHandleChain: [{ handle: { nativeId: exact300kPlus1Id } }], lastTurn: { state: 'settled' } }))
      boundaryDb.close()

      const diagBoundaryHot = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-B300K',
        taskKey: 'PROJ-25-B300K',
        title: '5m 精确右闭边界',
        isCompleted: true,
        relayChain: [makeNode(1, 'dev-bot', 'sess-r25-300k')],
        workerPods: [],
        updatedAt: T0 + 400_000
      })
      assert.equal(diagBoundaryHot.badge.hotCacheBreakCount, 1)
      assert.equal(diagBoundaryHot.badge.alerts.includes('low_cache'), true)

      const diagBoundaryTtl = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-B300K1',
        taskKey: 'PROJ-25-B300K1',
        title: '5m+1ms 精确开边界',
        isCompleted: true,
        relayChain: [makeNode(1, 'dev-bot', 'sess-r25-300k1')],
        workerPods: [],
        updatedAt: T0 + 400_000
      })
      assert.equal(diagBoundaryTtl.badge.ttlCacheDropCount, 1)
      assert.equal(diagBoundaryTtl.badge.hotCacheBreakCount, 0)
      assert.equal(diagBoundaryTtl.badge.alerts.includes('low_cache'), false)
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-25 AC-03 & AC-04: reconciles Antigravity transcript.jsonl PLANNER_RESPONSE, filters >100KB gen_metadata snapshot blobs without ~244k false positives, and outputs per-node >200k breakdown', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      // Case A: Running Antigravity Worker with transcript.jsonl PLANNER_RESPONSE + .db with trailing >200KB gen_metadata snapshot blob + polluted 244k journal_items estimate
      const agyLiveId = 'dddddddd-2503-4000-8000-000000000001'
      const agyLiveDbPath = path.join(env.agyAccountHome, 'conversations', `${agyLiveId}.db`)
      const agyLiveTrDir = path.join(
        env.agyAccountHome,
        'brain',
        agyLiveId,
        '.system_generated',
        'logs'
      )
      await fs.mkdir(agyLiveTrDir, { recursive: true })
      const agyLiveTrPath = path.join(agyLiveTrDir, 'transcript.jsonl')

      await fs.writeFile(
        agyLiveTrPath,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-12-23T02:00:00Z',
            content: 'Execute task'
          }),
          JSON.stringify({
            step_index: 1,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-23T02:00:10Z',
            model: 'gemini-4-carbon-medium',
            input_tokens: 25_000,
            cache_read_tokens: 0,
            output_tokens: 800
          }),
          JSON.stringify({
            step_index: 5,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-23T02:00:25Z',
            model: 'gemini-4-carbon-medium',
            input_tokens: 6_200,
            cache_read_tokens: 25_000,
            output_tokens: 650
          }),
          JSON.stringify({
            step_index: 9,
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-12-23T02:00:40Z',
            model: 'gemini-4-carbon-medium',
            input_tokens: 5_800,
            cache_read_tokens: 31_200,
            output_tokens: 720
          })
        ].join('\n'),
        'utf8'
      )

      // Direct unit check on parseAntigravityTranscriptJsonl
      const parsedTr = parseAntigravityTranscriptJsonl(await fs.readFile(agyLiveTrPath, 'utf8'))
      assert.equal(parsedTr.steps.length, 3)
      assert.equal(parsedTr.steps[2].totalInputTokens, 37_000)
      assert.equal(parsedTr.logModel, 'gemini-4-carbon-medium')

      // .db has steps + gen_metadata with trailing 260KB non-usage state snapshot blob
      const bigSnapshotBlob = new Uint8Array(260_000)
      bigSnapshotBlob.fill(0x5a)
      assert.equal(
        parseAntigravityGenMetadataBlob(bigSnapshotBlob).kind,
        'empty',
        '>100KB snapshot blob without exact usage must be skipped as empty'
      )

      const makeGenUsageRow = (opts: { uncached: number; cacheRead: number; out: number }) => {
        const f4 = [
          ...encodeProtoVarintField(2, opts.uncached),
          ...encodeProtoVarintField(3, opts.out),
          ...(opts.cacheRead > 0 ? encodeProtoVarintField(5, opts.cacheRead) : []),
          ...encodeProtoVarintField(9, Math.floor(opts.out / 2)),
          ...encodeProtoVarintField(10, opts.out - Math.floor(opts.out / 2))
        ]
        const f1 = encodeProtoLengthDelimited(4, f4)
        return Uint8Array.from(encodeProtoLengthDelimited(1, f1))
      }

      const liveDb = new DatabaseSync(agyLiveDbPath)
      liveDb.exec(
        'CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);'
      )
      liveDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, makeGenUsageRow({ uncached: 25_000, cacheRead: 0, out: 800 }), 0)
      liveDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, bigSnapshotBlob, bigSnapshotBlob.byteLength)
      liveDb.close()

      // Case B: Antigravity DB WITHOUT transcript.jsonl, only gen_metadata (2 exact rows + trailing 240KB snapshot blob without exact usage)
      const agyDbOnlyId = 'dddddddd-2503-4000-8000-000000000002'
      const agyDbOnlyPath = path.join(env.agyAccountHome, 'conversations', `${agyDbOnlyId}.db`)
      const onlyDb = new DatabaseSync(agyDbOnlyPath)
      onlyDb.exec(
        'CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);'
      )
      onlyDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(0, makeGenUsageRow({ uncached: 22_000, cacheRead: 0, out: 500 }), 0)
      onlyDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(1, makeGenUsageRow({ uncached: 6_000, cacheRead: 22_000, out: 600 }), 0)
      const trailing240k = new Uint8Array(245_760)
      trailing240k.fill(0x7b)
      onlyDb.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)').run(2, trailing240k, trailing240k.byteLength)
      onlyDb.close()

      // Case C (for AC-04): Truly >200k sub-worker node (2 calls >200k, peak 218.4k) alongside healthy Developer (51.0k) and PM (35.3k)
      const workerOver200kId = 'dddddddd-2504-4000-8000-000000000003'
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${workerOver200kId}.jsonl`),
        [
          JSON.stringify({
            timestamp: '2026-12-23T02:01:00Z',
            message: { id: 'mw-1', model: 'claude-sonnet-4-6', usage: { input_tokens: 198_000, cache_read_input_tokens: 0, output_tokens: 900 } }
          }),
          JSON.stringify({
            timestamp: '2026-12-23T02:01:20Z',
            message: { id: 'mw-2', model: 'claude-sonnet-4-6', usage: { input_tokens: 7_000, cache_read_input_tokens: 198_000, output_tokens: 800 } }
          }),
          JSON.stringify({
            timestamp: '2026-12-23T02:01:40Z',
            message: { id: 'mw-3', model: 'claude-sonnet-4-6', usage: { input_tokens: 13_400, cache_read_input_tokens: 205_000, output_tokens: 850 } }
          })
        ].join('\n'),
        'utf8'
      )

      const sessDb = new DatabaseSync(env.sessDbPath)
      // Notice object-shaped accountHome { variable, path } as observed in real Orca records
      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-agy-live-tr',
          JSON.stringify({
            provider: 'antigravity',
            accountHome: { variable: 'ORCA_DATA', path: path.relative(env.orcaDataDir, env.agyAccountHome) },
            providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: agyLiveId } }],
            lastTurn: { state: 'running' }
          })
        )
      // Polluted 244k estimate in journal_items that MUST NOT be used!
      sessDb
        .prepare(
          'INSERT INTO journal_items (session_id, epoch, item_id, ordinal, kind, turn_completed_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'sess-agy-live-tr',
          'e1',
          'turn-polluted',
          1,
          'turn',
          1_766_455_250_000,
          JSON.stringify({
            observedAt: 1_766_455_250_000,
            body: {
              kind: 'turn',
              contextUsage: {
                used: {
                  kind: 'estimate',
                  usage: { inputTokens: 244_200, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, outputTokens: 0 }
                }
              }
            }
          })
        )

      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-agy-gen-only',
          JSON.stringify({
            provider: 'antigravity',
            accountHome: env.agyAccountHome,
            providerHandleChain: [{ handle: { agent: 'antigravity', nativeId: agyDbOnlyId } }],
            lastTurn: { state: 'running' }
          })
        )

      sessDb
        .prepare('INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)')
        .run(
          'sess-worker-over200k',
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { nativeId: workerOver200kId } }],
            lastTurn: { state: 'settled' }
          })
        )
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })

      const makeBot = (idx: number, name: string, chatId: string) => ({
        nodeId: `nb-${idx}`,
        roleKind: 'bot' as const,
        botId: `bb-${idx}`,
        displayName: name,
        visualState: 'working' as const,
        chatId,
        chatAvailable: true,
        isCurrent: idx === 1,
        round: idx,
        itemNumber: null,
        itemStatus: 'in_progress' as const,
        waitingOnText: null,
        workerPods: [],
        markdownBody: null,
        links: [],
        handedOffAt: null,
        handoffSummary: null
      })

      // Verify AC-03: No ~244k false positive or fake spike on either transcript-backed or gen_metadata-backed running worker
      const diagAgy = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-AGY',
        taskKey: 'PROJ-25-AGY',
        title: 'Antigravity 运行中对账与快照过滤',
        isCompleted: false,
        relayChain: [
          makeBot(1, '项目经理', 'sess-agy-live-tr'),
          makeBot(2, 'Developer', 'sess-agy-gen-only')
        ],
        workerPods: [],
        updatedAt: 1_766_455_300_000
      })
      assert.equal(diagAgy.badge.isEstimated, false, 'must use exact usage rather than ~244k estimate')
      assert.equal(diagAgy.badge.over200kCalls, 0, 'must have zero >200k false positives')
      assert.equal(diagAgy.badge.spikeCount, 0, 'must have zero fake spikes from snapshot blob')
      assert.equal(diagAgy.badge.llmCalls, 5, '3 from transcript.jsonl + 2 from gen_metadata without double-counting')
      assert.equal(diagAgy.badge.peakContextTokens, 37_000)

      // Verify AC-04: Per-node >200k breakdown sorted by over200k desc & peak desc, carried into optimizationPrompt
      const diagOver200k = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-OVER200K',
        taskKey: 'PROJ-25-OVER200K',
        title: '模块 1 按节点归因验证',
        isCompleted: true,
        relayChain: [
          makeBot(1, '项目经理', 'sess-agy-gen-only'), // peak 28.0k (0 over200k)
          makeBot(2, 'Developer', 'sess-agy-live-tr'), // peak 37.0k (0 over200k)
          makeBot(3, 'Developer · Worker', 'sess-worker-over200k') // 2 calls >200k, peak 218.4k
        ],
        workerPods: [],
        updatedAt: 1_766_455_300_000
      })
      assert.equal(diagOver200k.badge.over200kCalls, 2)
      assert.ok(Array.isArray(diagOver200k.nodeOver200kBreakdown))
      assert.equal(diagOver200k.nodeOver200kBreakdown?.length, 3)
      assert.deepEqual(diagOver200k.nodeOver200kBreakdown?.[0], {
        nodeLabel: 'Developer · Worker',
        over200kCalls: 2,
        peakContextTokens: 218_400,
        isOver200k: true,
        isEstimated: false
      })
      assert.deepEqual(diagOver200k.nodeOver200kBreakdown?.[1], {
        nodeLabel: 'Developer',
        over200kCalls: 0,
        peakContextTokens: 37_000,
        isOver200k: false,
        isEstimated: false
      })
      assert.deepEqual(diagOver200k.nodeOver200kBreakdown?.[2], {
        nodeLabel: '项目经理',
        over200kCalls: 0,
        peakContextTokens: 28_000,
        isOver200k: false,
        isEstimated: false
      })
      assert.ok(diagOver200k.optimizationPrompt.includes('Developer · Worker'))
      assert.ok(diagOver200k.optimizationPrompt.includes('218.4k'))
      assert.ok(diagOver200k.optimizationPrompt.includes('Developer'))
      assert.ok(diagOver200k.optimizationPrompt.includes('37.0k'))
      assert.ok(diagOver200k.optimizationPrompt.includes('项目经理'))
      assert.ok(diagOver200k.optimizationPrompt.includes('28.0k'))

      // Blast-radius companion fingerprint proof: when an active .db-only Antigravity session later writes transcript.jsonl,
      // collectPipelineBadges MUST detect the companion transcript fingerprint change and switch to transcript.jsonl without stale cache freeze
      const targetGenToTr = {
        pipelineKey: 'task:PROJ-25-GEN-TO-TR',
        taskKey: 'PROJ-25-GEN-TO-TR',
        title: '伴生 transcript.jsonl 动态出现缓存自动失效',
        isCompleted: false,
        relayChain: [makeBot(1, 'Developer', 'sess-agy-gen-only')],
        workerPods: [],
        updatedAt: 1_766_455_300_000
      }
      const pollBeforeTr = await engine.collectPipelineBadges([targetGenToTr], {})
      assert.equal(pollBeforeTr.badgesByPipelineKey.get('task:PROJ-25-GEN-TO-TR')?.llmCalls, 2)

      const newTrDir = path.join(
        env.agyAccountHome,
        'brain',
        agyDbOnlyId,
        '.system_generated',
        'logs'
      )
      await fs.mkdir(newTrDir, { recursive: true })
      await fs.writeFile(
        path.join(newTrDir, 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-23T02:10:00Z', model: 'gemini-4-carbon-medium', input_tokens: 22_000, cache_read_tokens: 0, output_tokens: 500 }),
          JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', created_at: '2026-12-23T02:10:15Z', model: 'gemini-4-carbon-medium', input_tokens: 6_000, cache_read_tokens: 22_000, output_tokens: 600 }),
          JSON.stringify({ step_index: 8, type: 'PLANNER_RESPONSE', created_at: '2026-12-23T02:10:30Z', model: 'gemini-4-carbon-medium', input_tokens: 5_000, cache_read_tokens: 28_000, output_tokens: 450 })
        ].join('\n'),
        'utf8'
      )

      const pollAfterTr = await engine.collectPipelineBadges(
        [targetGenToTr],
        pollBeforeTr.nextPersistedCache
      )
      assert.equal(
        pollAfterTr.badgesByPipelineKey.get('task:PROJ-25-GEN-TO-TR')?.llmCalls,
        3,
        'companion transcript.jsonl creation must invalidate cached .db fingerprint immediately'
      )
      assert.equal(
        pollAfterTr.badgesByPipelineKey.get('task:PROJ-25-GEN-TO-TR')?.peakContextTokens,
        33_000
      )
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-25 Round 1 (B-01, S-01, S-03, N-01): populates per-node peakSessionCalls/tone across R1+R2 & item_links, retains >100KB Layout B compact exact usage, guards >64MB transcript.jsonl, blocks path-traversal IDs, and sorts ties deterministically', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      // 1. S-01: >100KB gen_metadata record carrying compact field 1.4 (<=1024B) exact usage MUST return step, while >100KB without field 1.4 stays empty
      const bigPadding = new Uint8Array(120_000)
      bigPadding.fill(0x41)
      const compactF4 = [
        ...encodeProtoVarintField(2, 14_000),
        ...encodeProtoVarintField(3, 600),
        ...encodeProtoVarintField(5, 26_000),
        ...encodeProtoVarintField(9, 250),
        ...encodeProtoVarintField(10, 350)
      ]
      const f1WithLargeTextAndCompactF4 = [
        ...encodeProtoLengthDelimited(2, Array.from(bigPadding)),
        ...encodeProtoLengthDelimited(4, compactF4)
      ]
      const layoutBOversizedWithExactUsage = Uint8Array.from(
        encodeProtoLengthDelimited(1, f1WithLargeTextAndCompactF4)
      )
      assert.ok(layoutBOversizedWithExactUsage.byteLength > 102_400)
      const parsedLayoutBExact = parseAntigravityGenMetadataBlob(layoutBOversizedWithExactUsage)
      assert.equal(
        parsedLayoutBExact.kind,
        'step',
        'S-01: >100KB Layout B record with compact field 1.4 exact usage must NOT be discarded'
      )
      if (parsedLayoutBExact.kind === 'step') {
        assert.equal(parsedLayoutBExact.totalInputTokens, 40_000)
        assert.equal(parsedLayoutBExact.cacheReadInputTokens, 26_000)
        assert.equal(parsedLayoutBExact.totalOutputTokens, 600)
        assert.equal(parsedLayoutBExact.thinkingTokens, 250)
      }

      const f1OversizedWithoutF4 = encodeProtoLengthDelimited(2, Array.from(bigPadding))
      const layoutBOversizedSnapshotOnly = Uint8Array.from(
        encodeProtoLengthDelimited(1, f1OversizedWithoutF4)
      )
      assert.ok(layoutBOversizedSnapshotOnly.byteLength > 102_400)
      assert.equal(
        parseAntigravityGenMetadataBlob(layoutBOversizedSnapshotOnly).kind,
        'empty',
        'S-01: >100KB Layout B snapshot blob without compact field 1.4 usage must still be filtered out'
      )

      // 2. B-01 & N-01 tie-break sorting: R1(15) + R2(15) Developer + 体验官(35) + tie-breaking sibling nodes
      await fs.mkdir(path.join(env.claudeProjectsDir, 'proj-r1'), { recursive: true })
      const writeClaudeCalls = async (cid: string, count: number) => {
        const lines = Array.from({ length: count }, (_, idx) =>
          JSON.stringify({
            timestamp: new Date(1_766_460_000_000 + idx * 5_000).toISOString(),
            message: {
              id: `msg-${cid}-${idx}`,
              model: 'claude-sonnet-4-6',
              usage: {
                input_tokens: idx === 0 ? 20_000 : 2_000,
                cache_read_input_tokens: idx === 0 ? 0 : 20_000,
                output_tokens: 120
              }
            }
          })
        )
        await fs.writeFile(
          path.join(env.claudeProjectsDir, 'proj-r1', `${cid}.jsonl`),
          lines.join('\n'),
          'utf8'
        )
      }

      const cidDevR1 = 'eeeeeeee-2501-4000-8000-000000000001'
      const cidDevR2 = 'eeeeeeee-2501-4000-8000-000000000002'
      const cidExp = 'eeeeeeee-2501-4000-8000-000000000003'
      const cidZebra = 'eeeeeeee-2501-4000-8000-000000000004'
      const cidAlpha = 'eeeeeeee-2501-4000-8000-000000000005'
      await writeClaudeCalls(cidDevR1, 15)
      await writeClaudeCalls(cidDevR2, 15)
      await writeClaudeCalls(cidExp, 35)
      await writeClaudeCalls(cidZebra, 10)
      await writeClaudeCalls(cidAlpha, 10)

      // 3. S-03: >64MB sparse transcript.jsonl safely skipped via statSync and falls back to .db exact usage
      const agyHugeTrId = 'eeeeeeee-2503-4000-8000-000000000006'
      const hugeTrDir = path.join(
        env.agyAccountHome,
        'brain',
        agyHugeTrId,
        '.system_generated',
        'logs'
      )
      await fs.mkdir(hugeTrDir, { recursive: true })
      const hugeTrPath = path.join(hugeTrDir, 'transcript.jsonl')
      await fs.writeFile(
        hugeTrPath,
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-23T03:00:00Z',
          model: 'gemini-4-carbon-medium',
          input_tokens: 199_000,
          cache_read_tokens: 0,
          output_tokens: 500
        }) + '\n',
        'utf8'
      )
      // Expand sparse file size to 65MB (> 64MB limit) without physical 65MB memory allocation
      await fs.truncate(hugeTrPath, 65 * 1024 * 1024)

      const hugeFallbackDbPath = path.join(
        env.agyAccountHome,
        'conversations',
        `${agyHugeTrId}.db`
      )
      const fallbackDb = new DatabaseSync(hugeFallbackDbPath)
      fallbackDb.exec(
        'CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB); CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);'
      )
      const dbStepF4 = [
        ...encodeProtoVarintField(2, 18_000),
        ...encodeProtoVarintField(3, 400),
        ...encodeProtoVarintField(9, 100),
        ...encodeProtoVarintField(10, 300)
      ]
      fallbackDb
        .prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, ?)')
        .run(
          0,
          Uint8Array.from(encodeProtoLengthDelimited(1, encodeProtoLengthDelimited(4, dbStepF4))),
          0
        )
      fallbackDb.close()

      // 4. N-01: Path traversal adoptedNativeId ("../traversal-victim") MUST be rejected even if target file exists in parent dir
      await fs.writeFile(
        path.join(env.agyAccountHome, 'traversal-victim.db'),
        await fs.readFile(hugeFallbackDbPath)
      )

      const sessDb = new DatabaseSync(env.sessDbPath)
      const insRec = sessDb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      for (const [sid, cid] of [
        ['sess-r1-dev1', cidDevR1],
        ['sess-r1-dev2', cidDevR2],
        ['sess-r1-exp', cidExp],
        ['sess-r1-zebra', cidZebra],
        ['sess-r1-alpha', cidAlpha]
      ] as const) {
        insRec.run(
          sid,
          JSON.stringify({
            provider: 'claude',
            adoptedNativeId: cid,
            lastTurn: { state: 'settled' }
          })
        )
      }
      insRec.run(
        'sess-r1-huge-tr',
        JSON.stringify({
          provider: 'antigravity',
          adoptedNativeId: agyHugeTrId,
          accountHome: env.agyAccountHome,
          lastTurn: { state: 'settled' }
        })
      )
      insRec.run(
        'sess-r1-traversal',
        JSON.stringify({
          provider: 'antigravity',
          adoptedNativeId: '../traversal-victim',
          accountHome: env.agyAccountHome,
          lastTurn: { state: 'settled' }
        })
      )
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })

      const makeNode = (
        idx: number,
        name: string,
        chatId: string,
        round = 1
      ): import('./protocol.ts').RelayNode => ({
        nodeId: `n-${idx}`,
        roleKind: 'bot',
        botId: `bot-${idx}`,
        displayName: name,
        visualState: 'completed',
        round,
        chatId,
        chatAvailable: true,
        handedOffAt: 1_766_460_100_000 + idx * 1000,
        handoffSummary: null,
        links: []
      })

      const diagMerged = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-R1-B01',
        taskKey: 'PROJ-25-R1-B01',
        title: '同名节点多轮合并与同分次级排序',
        isCompleted: true,
        // Intentionally pass Zebra before Alpha to verify localeCompare deterministic tie-breaker
        relayChain: [
          makeNode(1, 'Developer', 'sess-r1-dev1', 1),
          makeNode(2, '体验官', 'sess-r1-exp', 1),
          makeNode(3, 'Developer', 'sess-r1-dev2', 2),
          makeNode(4, 'Zebra-Bot', 'sess-r1-zebra', 1),
          makeNode(5, 'Alpha-Bot', 'sess-r1-alpha', 1)
        ],
        workerPods: [],
        updatedAt: 1_766_460_200_000
      })

      assert.equal(diagMerged.badge.alerts.includes('high_calls'), false)
      assert.equal(diagMerged.badge.callAlertTone, 'healthy')
      assert.deepEqual(diagMerged.nodeCallsBreakdown, [
        {
          nodeLabel: '体验官',
          llmCalls: 35,
          peakSessionCalls: 35,
          baselineLimit: 40,
          isExperiential: true,
          tone: 'healthy'
        },
        {
          nodeLabel: 'Developer',
          llmCalls: 30,
          peakSessionCalls: 15,
          baselineLimit: 25,
          isExperiential: false,
          tone: 'healthy'
        },
        {
          nodeLabel: 'Alpha-Bot',
          llmCalls: 10,
          peakSessionCalls: 10,
          baselineLimit: 25,
          isExperiential: false,
          tone: 'healthy'
        },
        {
          nodeLabel: 'Zebra-Bot',
          llmCalls: 10,
          peakSessionCalls: 10,
          baselineLimit: 25,
          isExperiential: false,
          tone: 'healthy'
        }
      ])
      const over200kLabels = diagMerged.nodeOver200kBreakdown?.map((n) => n.nodeLabel) ?? []
      assert.deepEqual(
        over200kLabels,
        [...over200kLabels].sort((a, b) => a.localeCompare(b)),
        'N-01: tied peakContextTokens in nodeOver200kBreakdown must sort deterministically by nodeLabel.localeCompare'
      )
      assert.ok(over200kLabels.indexOf('Alpha-Bot') < over200kLabels.indexOf('Zebra-Bot'))

      // Verify S-03 (>64MB transcript skipped -> .db 18k step used instead of 199k transcript line)
      const diagHugeTr = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-R1-S03',
        taskKey: 'PROJ-25-R1-S03',
        title: '超大 transcript.jsonl 安全回退 .db',
        isCompleted: true,
        relayChain: [makeNode(1, 'Developer', 'sess-r1-huge-tr')],
        workerPods: [],
        updatedAt: 1_766_460_200_000
      })
      assert.equal(diagHugeTr.badge.llmCalls, 1)
      assert.equal(
        diagHugeTr.badge.peakContextTokens,
        18_000,
        'S-03: >64MB transcript.jsonl must be skipped before readFile and cleanly fall back to .db'
      )

      // Verify N-01 (path traversal adoptedNativeId "../traversal-victim" rejected)
      const diagTraversal = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-R1-N01',
        taskKey: 'PROJ-25-R1-N01',
        title: '路径穿越 ID 拦截',
        isCompleted: true,
        relayChain: [makeNode(1, 'Developer', 'sess-r1-traversal')],
        workerPods: [],
        updatedAt: 1_766_460_200_000
      })
      assert.equal(
        diagTraversal.badge.llmCalls,
        0,
        'N-01: adoptedNativeId containing ../ must never resolve to ../traversal-victim.db'
      )
    } finally {
      await env.cleanup()
    }
  })

  test('ORCA-26 AC-01 & AC-02: inbox.getState strictly strips undefined properties and non-JSON values across advanced structured-clone IPC, cold-start hydration, and dirty cache payloads', async () => {
    const cloneAsAdvancedIpc = <T>(payload: T): T => structuredClone(payload)

    const findStrictJsonViolation = (val: unknown, currentPath = '$'): string | null => {
      if (val === null || typeof val === 'string' || typeof val === 'boolean') {
        return null
      }
      if (typeof val === 'number') {
        return Number.isFinite(val) ? null : `${currentPath}: non-finite number (${String(val)})`
      }
      if (Array.isArray(val)) {
        for (let i = 0; i < val.length; i++) {
          const hit = findStrictJsonViolation(val[i], `${currentPath}[${i}]`)
          if (hit) return hit
        }
        return null
      }
      if (typeof val === 'object') {
        const proto = Object.getPrototypeOf(val)
        if (proto !== Object.prototype) {
          return `${currentPath}: non-plain object prototype`
        }
        for (const key of Object.keys(val as Record<string, unknown>)) {
          const propVal = (val as Record<string, unknown>)[key]
          const hit = findStrictJsonViolation(propVal, `${currentPath}.${key}`)
          if (hit) return hit
        }
        return null
      }
      return `${currentPath}: non-JSON primitive (${typeof val})`
    }

    let releaseFirstPoll!: () => void
    const firstPollGate = new Promise<void>((resolve) => {
      releaseFirstPoll = resolve
    })
    let gatedOnce = false

    const { runner } = createFakeRunner(async (args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        if (!gatedOnce) {
          gatedOnce = true
          await firstPollGate
        }
        return okJson({ bots: [{ id: 'bot-dev', name: 'dev-bot' }] })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return okJson({ messages: [] })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return okJson({ worktrees: [] })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return okJson({ chats: [] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return okJson({
          items: [
            makeRawItem({
              uid: 'uid-no-rec',
              number: 42,
              title: '[PROJ-26] Confirm schema migration',
              question: {
                eventId: 'ev-42',
                gist: 'Migration check',
                text: 'Approve migration?',
                decisions: [
                  {
                    question: 'Run migration now?',
                    multi: false,
                    // Intentionally NO recommended option on any reply
                    replies: [{ label: 'Run now' }, { label: 'Defer' }]
                  }
                ]
              }
            })
          ]
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        return okJson({
          item: { uid: 'uid-no-rec', number: 42, status: 'needs_you', version: 1 },
          events: [
            {
              id: 'ev-42',
              kind: 'ask',
              at: 1_700_000_000_000,
              data: {
                ask: {
                  context: 'Ready to migrate.',
                  questions: [
                    {
                      prompt: 'Run migration now?',
                      multi: false,
                      // Also NO recommended field in show event
                      options: [
                        { label: 'Run now', detail: 'Execute immediately' },
                        { label: 'Defer', detail: 'Schedule for maintenance window' }
                      ]
                    }
                  ]
                }
              }
            }
          ]
        })
      }
      return okJson({})
    })

    // Seed dirty cached snapshot containing undefined own properties, NaN, Infinity, BigInt, Date, Set, and custom prototype
    class CustomBox {
      extra = 'boxed'
      ignoredUndefined = undefined
    }
    const sharedTag = { tag: 'shared-dag-ref', emptyOpt: undefined }
    const circularObj: Record<string, unknown> = { ok: true }
    circularObj.self = circularObj

    const dirtyInMemorySnapshot = {
      items: [
        {
          ...makeItemForDirtyCache(),
          staleReplyWarning: undefined,
          updatedAt: Number.NaN,
          askedAt: 1_700_000_000_000n,
          questions: [
            {
              prompt: 'Cached question',
              recommended: undefined,
              multi: false,
              options: [{ label: 'OK', detail: undefined }]
            }
          ]
        }
      ],
      activePipelines: [],
      completedPipelines: undefined,
      lastSyncedAt: Number.POSITIVE_INFINITY,
      pollError: null,
      partialWarnings: ['ok-warning', undefined],
      pollIntervalSeconds: 15,
      notificationsEnabled: true
    }

    // Unit check: sanitizeJsonValue & ensureSafeInboxSnapshot handle BigInt, NaN, Infinity, Date, Set, Map, custom classes, DAG refs & cycles
    const cleanedComplex = sanitizeJsonValue({
      box: new CustomBox(),
      bigSafe: 42n,
      bigHuge: 99_999_999_999_999_999_999n,
      nanVal: Number.NaN,
      infVal: Number.NEGATIVE_INFINITY,
      when: new Date(1_700_000_000_000),
      setVal: new Set(['a', undefined]),
      mapVal: new Map<string, unknown>([
        ['kept', 1],
        ['dropped', undefined]
      ]),
      refA: sharedTag,
      refB: sharedTag,
      cycle: circularObj
    })
    assert.equal(findStrictJsonViolation(cloneAsAdvancedIpc(cleanedComplex)), null)
    assert.deepEqual((cleanedComplex as Record<string, unknown>).refA, { tag: 'shared-dag-ref' })
    assert.deepEqual((cleanedComplex as Record<string, unknown>).refB, { tag: 'shared-dag-ref' })
    assert.equal((cleanedComplex as Record<string, unknown>).bigSafe, 42)
    assert.equal((cleanedComplex as Record<string, unknown>).bigHuge, '99999999999999999999')

    const cleanedDirtySnap = ensureSafeInboxSnapshot(dirtyInMemorySnapshot)
    assert.equal(findStrictJsonViolation(cloneAsAdvancedIpc(cleanedDirtySnap)), null)
    assert.equal(cleanedDirtySnap.items.length, 1)
    assert.equal(cleanedDirtySnap.items[0].askedAt, 1_700_000_000_000)
    assert.equal(cleanedDirtySnap.items[0].updatedAt, 0)
    assert.equal(cleanedDirtySnap.lastSyncedAt, null)
    assert.deepEqual(cleanedDirtySnap.partialWarnings, ['ok-warning'])

    // JSON-stored cached snapshot for mockHost cold-start hydration test
    const coldCachedSnapshot = {
      items: [makeItemForDirtyCache()],
      activePipelines: [],
      lastSyncedAt: null,
      pollError: null,
      partialWarnings: ['ok-warning'],
      pollIntervalSeconds: 15,
      notificationsEnabled: true
    }

    function makeItemForDirtyCache() {
      return {
        uid: 'cached-dirty-1',
        number: 7,
        botId: 'bot-dev',
        botName: 'dev-bot',
        chatId: '00000000-0000-4000-8000-000000000007',
        title: '[PROJ-7] Cached item during cold start',
        context: 'Cached context',
        questions: [],
        externalLinks: [],
        version: 1,
        askEventId: 'ev-7',
        askedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000
      }
    }

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => 1_700_000_050_000 })
    const host = mockHost({
      storage: {
        [STORAGE_KEY_CACHED]: coldCachedSnapshot as unknown as import('orca/worker').JsonValue
      }
    })
    const worker = await mountWorker(workerModule, { host })
    try {
      // 1. Cold-start getState while first poll is still in flight
      const coldState = await worker.request('inbox.getState')
      const coldOverAdvancedIpc = cloneAsAdvancedIpc(coldState)
      assert.equal(
        findStrictJsonViolation(coldOverAdvancedIpc),
        null,
        'Cold-start inbox.getState must return a 100% strict JSON InboxSnapshot'
      )
      assert.equal(coldState.items.length, 1)
      assert.equal(coldState.lastSyncedAt, null)

      // 2. Release live poll with unrecommended question (decisions + show events merge)
      releaseFirstPoll()
      await flushAsync()

      const liveState = await worker.request('inbox.getState')
      const liveOverAdvancedIpc = cloneAsAdvancedIpc(liveState)
      assert.equal(
        findStrictJsonViolation(liveOverAdvancedIpc),
        null,
        'Live inbox.getState after mergeQuestionDetails without recommended must contain zero undefined properties'
      )
      assert.equal(liveState.items.length, 1)
      assert.equal(liveState.items[0].uid, 'uid-no-rec')
      assert.equal('recommended' in liveState.items[0].questions[0], false)
      assert.equal(liveState.items[0].questions[0].options[0].detail, 'Execute immediately')

      // Also verify broadcasted `inbox.updated` payloads are 100% strict JSON
      for (const post of worker.posts) {
        if (post.event === 'inbox.updated') {
          assert.equal(
            findStrictJsonViolation(cloneAsAdvancedIpc(post.payload)),
            null,
            'Broadcasted inbox.updated payload must also be 100% strict JSON'
          )
        }
      }
    } finally {
      await worker.deactivate()
    }

    // 3. Direct custom OrcaWorkerApi test where storage.get returns raw unserialized BigInt/NaN/undefined in-memory object
    const handlerHolder: { getState: (() => Promise<unknown>) | null } = { getState: null }
    const rawOrcaStub = {
      host: { has: () => false, call: async () => ({}) },
      storage: {
        get: async () => dirtyInMemorySnapshot as unknown as import('orca/worker').JsonValue,
        set: async () => {}
      },
      settings: {
        get: async () => ({ pollIntervalSeconds: 15, notificationsEnabled: true }),
        set: async () => {},
        onDidChange: () => ({ dispose() {} })
      },
      panels: {
        handle: (name: string, fn: () => Promise<unknown>) => {
          if (name === 'inbox.getState') {
            handlerHolder.getState = fn
          }
          return { dispose() {} }
        },
        post: () => {}
      },
      commands: {
        register: () => ({ dispose() {} })
      },
      log: () => {}
    } as unknown as OrcaWorkerApi

    const teardownRaw = workerModule.createInboxWorker(rawOrcaStub, {
      isCheckMode: true,
      now: () => 1_700_000_060_000
    })
    assert.ok(handlerHolder.getState)
    const rawHydrated = await handlerHolder.getState()
    assert.equal(
      findStrictJsonViolation(cloneAsAdvancedIpc(rawHydrated)),
      null,
      'Direct in-memory dirty storage hydration via inbox.getState must yield strict JSON'
    )
    // Even if invoked right as teardown/deactivate runs, handler still returns valid strict JSON snapshot
    teardownRaw()
    const afterTeardown = await handlerHolder.getState()
    assert.equal(findStrictJsonViolation(cloneAsAdvancedIpc(afterTeardown)), null)
  })
})

describe('ORCA-27 AGENTS.md rule crystallization & safe write Worker RPCs', () => {
  test('AC-01..AC-04 & AC-06: getAgentsMdContext infers target repo, copyAgentsMdRules, launchAgentsMdChat, previewAgentsMdWrite & applyAgentsMdWrite work end-to-end with strict JSON payloads', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orca27-worker-rpc-'))
    try {
      const repoAlphaDir = path.join(tmpRoot, 'alpha-app')
      const repoBetaDir = path.join(tmpRoot, 'beta-core')
      await fs.mkdir(repoAlphaDir, { recursive: true })
      await fs.mkdir(repoBetaDir, { recursive: true })

      await fs.writeFile(
        path.join(repoBetaDir, 'AGENTS.md'),
        '# AGENTS.md — beta-core\n\n## 1. Context Router\n- src/\n\n## 4. Anti-Patterns & Guardrails\n- [防复发] 既有安全基线规则。\n',
        'utf8'
      )

      const findStrictJsonViolation = (val: unknown, currentPath = '$'): string | null => {
        if (val === null || typeof val === 'string' || typeof val === 'boolean') return null
        if (typeof val === 'number') {
          return Number.isFinite(val) ? null : `${currentPath}: non-finite number`
        }
        if (Array.isArray(val)) {
          for (let i = 0; i < val.length; i++) {
            const hit = findStrictJsonViolation(val[i], `${currentPath}[${i}]`)
            if (hit) return hit
          }
          return null
        }
        if (typeof val === 'object') {
          if (Object.getPrototypeOf(val) !== Object.prototype) {
            return `${currentPath}: non-plain object`
          }
          for (const key of Object.keys(val as Record<string, unknown>)) {
            const hit = findStrictJsonViolation(
              (val as Record<string, unknown>)[key],
              `${currentPath}.${key}`
            )
            if (hit) return hit
          }
          return null
        }
        return `${currentPath}: non-JSON value (${typeof val})`
      }

      const copiedTexts: string[] = []
      const launchedCalls: string[][] = []
      let failWorktreeLaunchOnce = false

      const { runner } = createFakeRunner(async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return okJson({ bots: [{ id: 'bot-dev', name: 'dev-bot' }] })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return okJson({ messages: [] })
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return okJson({
            worktrees: [
              {
                workspaceKind: 'worktree',
                worktreeId: `repo-beta-id::${repoBetaDir}`,
                bot: 'bot-dev',
                branch: 'feat/PROJ-27-rules',
                status: 'running',
                lastActivityAt: 1_700_000_005_000,
                agents: [
                  {
                    agentId: 'codex',
                    state: 'working',
                    preview: 'Implementing PROJ-27',
                    updatedAt: 1_700_000_005_000
                  }
                ]
              }
            ]
          })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return okJson({
            items: [
              makeRawItem({
                uid: 'uid-proj-27',
                number: 27,
                title: '[PROJ-27] 优化 Token 诊断护栏',
                links: [
                  {
                    kind: 'pr',
                    ref: 'example-org/beta-core#27',
                    pr: {
                      number: 27,
                      url: 'https://github.com/example-org/beta-core/pull/27',
                      title: 'PR #27'
                    }
                  }
                ]
              })
            ],
            nextCursor: null
          })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
          return okJson({
            item: makeRawItem({ uid: 'uid-proj-27', number: 27 }),
            events: []
          })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          return okJson({ chats: [] })
        }
        if (args[0] === 'repo' && args[1] === 'list') {
          return okJson({
            repos: [
              { id: 'repo-alpha-id', displayName: 'alpha-app', path: repoAlphaDir },
              { id: 'repo-beta-id', displayName: 'beta-core', path: repoBetaDir }
            ]
          })
        }
        if (args[0] === 'worktree' && args[1] === 'list') {
          return okJson({
            worktrees: [
              {
                id: `repo-beta-id::${repoBetaDir}`,
                repoId: 'repo-beta-id',
                path: repoBetaDir
              }
            ]
          })
        }
        if (args[0] === 'agent' && args[1] === 'installed') {
          return okJson({
            agents: [{ id: 'codex', default: true }]
          })
        }
        if (args[0] === 'agent' && args[1] === 'launch') {
          launchedCalls.push([...args])
          if (failWorktreeLaunchOnce && args.includes('--worktree')) {
            failWorktreeLaunchOnce = false
            return errJson('worktree_not_found', 'Worktree selector rejected')
          }
          return okJson({ sessionId: 'launched-agents-md-chat' })
        }
        return okJson({})
      })

      workerModule.setWorkerTestDeps({
        cliRunner: runner,
        now: () => 1_700_000_010_000,
        clipboardWriter: async (text) => {
          copiedTexts.push(text)
        }
      })

      const host = mockHost()
      const worker = await mountWorker(workerModule, { host })
      try {
        const snap = await worker.request('inbox.refresh')
        assert.equal(snap.items.length, 1)
        const pKey = snap.items[0].pipelineKey ?? `needs:${snap.items[0].uid}`

        // 1. getAgentsMdContext infers beta-core for PROJ-27, omits static bestPracticeRules, and returns strict JSON
        const ctx = await worker.request('inbox.getAgentsMdContext', { pipelineKey: pKey })
        assert.equal(findStrictJsonViolation(structuredClone(ctx)), null)
        assert.equal(ctx.repos.length, 2)
        assert.equal(ctx.inferredRepoId, 'repo-beta-id')
        assert.equal(
          'bestPracticeRules' in (ctx as Record<string, unknown>),
          false,
          'Static bestPracticeRules field must be removed from GetAgentsMdContextResult'
        )
        assert.equal(ctx.diagnosticRules.length, 0)

        const dynamicFixtureRules = [
          {
            id: 'diag_context_spike',
            title: '大文件 rg -n 符号定位与 <=120 行切片读取',
            line: '- [防复发] 禁止对 >250 行源码或大 JSON 执行全量读取 → 必须先用 rg -n / jq 定位行号再按 <=120 行窗口精准切片读取（根因：dev-bot 触发 +42.0k 读取突刺）。',
            reason: '消除单步读取突刺。',
            source: 'diagnostic_alert' as const,
            alertCode: 'context_spike' as const,
            evidenceTag: 'dev-bot · +42.0k'
          },
          {
            id: 'diag_over_200k',
            title: '25 步 / 100k 水位拆棒熔断',
            line: '- [防复发] 禁止单会话突破 25 步或 100k tokens 硬水位继续长跑 → 触达水位必须写交接卡收口拆棒并仅回传 <=15 行结论卡（根因：dev-bot 峰值 230.0k）。',
            reason: '消除 >200k 高水位调用。',
            source: 'diagnostic_alert' as const,
            alertCode: 'over_200k' as const,
            evidenceTag: 'dev-bot · 230.0k'
          },
          {
            id: 'diag_high_calls',
            title: '首轮只读探查与硬门禁 1-Call 聚合落盘',
            line: '- [防复发] 禁止将只读探查与多项硬门禁拆成多轮串行调用 → 必须分别合并为 1-Call 聚合命令并将完整日志落盘，stdout 仅输出 <=15 行汇总表（根因：dev-bot 36 呼 > 25 呼基线）。',
            reason: '压缩单会话往返呼叫轮次。',
            source: 'diagnostic_alert' as const,
            alertCode: 'high_calls' as const,
            evidenceTag: 'dev-bot · 36 呼 > 25 呼'
          }
        ]

        // 2. copyAgentsMdRules supports both raw markdown rules and AI merge prompt
        const copyMdRes = await worker.request('inbox.copyAgentsMdRules', {
          repoId: 'repo-beta-id',
          rules: [dynamicFixtureRules[0]],
          format: 'markdown_rules'
        })
        assert.equal(findStrictJsonViolation(structuredClone(copyMdRes)), null)
        assert.equal(copyMdRes.ok, true)
        assert.ok(copiedTexts.at(-1)?.includes('- [防复发]'))

        const copyPromptRes = await worker.request('inbox.copyAgentsMdRules', {
          repoId: 'repo-beta-id',
          rules: [dynamicFixtureRules[0]],
          format: 'merge_prompt'
        })
        assert.equal(copyPromptRes.ok, true)
        assert.ok(copiedTexts.at(-1)?.includes('AGENTS.md'))
        assert.ok(copiedTexts.at(-1)?.includes('docs/harness/lessons.md'))

        // 3. launchAgentsMdChat launches independent chat with target AGENTS.md path & retries without --worktree on failure
        const realBetaRoot = await fs.realpath(repoBetaDir)
        const launchRes = await worker.request('inbox.launchAgentsMdChat', {
          repoId: 'repo-beta-id',
          rules: [dynamicFixtureRules[0], dynamicFixtureRules[1]],
          pipelineKey: pKey
        })
        assert.equal(findStrictJsonViolation(structuredClone(launchRes)), null)
        assert.equal(launchRes.ok, true)
        assert.equal(launchRes.agentId, 'codex')
        assert.equal(launchRes.worktreeSelector, `path:${realBetaRoot}`)
        assert.equal(launchRes.targetAgentsMdPath, path.join(realBetaRoot, 'AGENTS.md'))
        const promptArgIdx = launchedCalls[0].indexOf('--prompt')
        assert.ok(promptArgIdx > 0)
        const sentPrompt = launchedCalls[0][promptArgIdx + 1]
        assert.ok(sentPrompt.includes(path.join(realBetaRoot, 'AGENTS.md')))
        assert.ok(sentPrompt.includes('<=120'))
        assert.ok(sentPrompt.includes('<=15'))

        // Fallback when --worktree is rejected once
        failWorktreeLaunchOnce = true
        const fallbackLaunchRes = await worker.request('inbox.launchAgentsMdChat', {
          repoId: 'repo-alpha-id',
          rules: [dynamicFixtureRules[0]]
        })
        assert.equal(fallbackLaunchRes.ok, true)
        assert.equal(fallbackLaunchRes.worktreeSelector, null)

        // 4. previewAgentsMdWrite + applyAgentsMdWrite on beta-core
        const previewRes = await worker.request('inbox.previewAgentsMdWrite', {
          repoId: 'repo-beta-id',
          rules: [dynamicFixtureRules[0], dynamicFixtureRules[2]]
        })
        assert.equal(findStrictJsonViolation(structuredClone(previewRes)), null)
        assert.equal(previewRes.canDirectWrite, true)
        assert.equal(previewRes.mode, 'insert_section_4')
        assert.equal(previewRes.beforeGuardrailCount, 1)
        assert.equal(previewRes.afterGuardrailCount, 3)

        const applyRes = await worker.request('inbox.applyAgentsMdWrite', {
          repoId: 'repo-beta-id',
          rules: [dynamicFixtureRules[0], dynamicFixtureRules[2]],
          expectedBaseSha256: previewRes.baseSha256,
          acknowledgeDirty: false
        })
        assert.equal(findStrictJsonViolation(structuredClone(applyRes)), null)
        assert.equal(applyRes.ok, true)
        assert.equal(applyRes.addedCount, 2)

        const updatedAgentsMd = await fs.readFile(path.join(repoBetaDir, 'AGENTS.md'), 'utf8')
        assert.ok(updatedAgentsMd.includes('rg -n'))
        assert.ok(updatedAgentsMd.includes('1-Call'))
      } finally {
        await worker.deactivate()
        workerModule.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('REQ-28 AC-01 & AC-03: macOS pbcopy injects UTF-8 env, falls back on ENOENT, verifies non-empty pbpaste read-back, and getAgentsMdContext returns [] without pipelineKey', async () => {
    // 1) buildUtf8ClipboardEnv strips non-UTF-8 LC_ALL (preventing POSIX LC_ALL > LC_CTYPE > LANG override), upgrades C / missing LANG to en_US.UTF-8 + LC_CTYPE=UTF-8, and preserves case-insensitive UTF-8 LANG / LC_ALL
    const upgradedFromC = workerModule.buildUtf8ClipboardEnv({
      PATH: '/usr/bin',
      LANG: 'C',
      LC_ALL: 'C'
    })
    assert.equal(upgradedFromC.LC_ALL, undefined)
    assert.equal('LC_ALL' in upgradedFromC, false)
    assert.equal(upgradedFromC.LANG, 'en_US.UTF-8')
    assert.equal(upgradedFromC.LC_CTYPE, 'UTF-8')

    const lowercaseUtf8WithPosixLcAll = workerModule.buildUtf8ClipboardEnv({
      LANG: 'en_US.utf8',
      LC_ALL: 'POSIX'
    })
    assert.equal(lowercaseUtf8WithPosixLcAll.LC_ALL, undefined)
    assert.equal('LC_ALL' in lowercaseUtf8WithPosixLcAll, false)
    assert.equal(lowercaseUtf8WithPosixLcAll.LANG, 'en_US.utf8')
    assert.equal(lowercaseUtf8WithPosixLcAll.LC_CTYPE, 'UTF-8')

    const preservedUtf8LcAll = workerModule.buildUtf8ClipboardEnv({
      LC_ALL: 'zh_CN.UTF-8'
    })
    assert.equal(preservedUtf8LcAll.LC_ALL, 'zh_CN.UTF-8')
    assert.equal(preservedUtf8LcAll.LANG, 'en_US.UTF-8')
    assert.equal(preservedUtf8LcAll.LC_CTYPE, 'UTF-8')

    const preservedZh = workerModule.buildUtf8ClipboardEnv({ LANG: 'zh_CN.UTF-8' })
    assert.equal(preservedZh.LANG, 'zh_CN.UTF-8')
    assert.equal(preservedZh.LC_CTYPE, 'UTF-8')

    // 2) Fake spawn simulating /usr/bin/pbcopy + /usr/bin/pbpaste UTF-8 round-trip, ENOENT fallback, and empty readback rejection
    type EnvMap = Record<string, string | undefined>
    const spawnCalls: Array<{ cmd: string; env: EnvMap | undefined; stdinText: string }> = []
    let clipboardBuffer = ''
    let forceEmptyPbpaste = false
    let simulateUsrBinMissing = false

    const fakeSpawn = ((command: string, _args: readonly string[], options?: { env?: EnvMap }) => {
      const errorListeners: Array<(err: Error) => void> = []
      const closeListeners: Array<(code: number | null, signal: string | null) => void> = []
      const stdoutDataListeners: Array<(chunk: NodeBuffer | string) => void> = []
      const chunks: Uint8Array[] = []

      const proc = {
        stdin: {
          write(chunk: string | Uint8Array) {
            chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
            return true
          },
          end() {
            const written = Buffer.concat(chunks).toString('utf8')
            spawnCalls.push({ cmd: command, env: options?.env, stdinText: written })
            if (simulateUsrBinMissing && command.startsWith('/usr/bin/')) {
              const enoent = Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' })
              queueMicrotask(() => errorListeners.forEach((cb) => cb(enoent)))
              return
            }
            // Simulate real POSIX setlocale(3) precedence (LC_ALL > LC_CTYPE > LANG): drop non-ASCII when effective locale is not UTF-8
            const effectiveCtype =
              (options?.env?.LC_ALL && options.env.LC_ALL.length > 0
                ? options.env.LC_ALL
                : options?.env?.LC_CTYPE || options?.env?.LANG) ?? 'C'
            if (!/utf-?8/i.test(effectiveCtype) || !/utf-?8/i.test(options?.env?.LANG ?? '')) {
              clipboardBuffer = written.replace(/[^\x00-\x7F]/g, '')
            } else {
              clipboardBuffer = written
            }
            queueMicrotask(() => closeListeners.forEach((cb) => cb(0, null)))
          },
          on() {}
        },
        stdout: {
          on(_event: 'data', cb: (chunk: NodeBuffer | string) => void) {
            stdoutDataListeners.push(cb)
          }
        },
        on(event: 'error' | 'close', cb: ((err: Error) => void) | ((code: number | null, signal: string | null) => void)) {
          if (event === 'error') {
            errorListeners.push(cb as (err: Error) => void)
          } else {
            closeListeners.push(cb as (code: number | null, signal: string | null) => void)
          }
          return proc
        },
        kill: () => true
      }

      if (command.endsWith('pbpaste')) {
        queueMicrotask(() => {
          spawnCalls.push({ cmd: command, env: options?.env, stdinText: '' })
          if (simulateUsrBinMissing && command.startsWith('/usr/bin/')) {
            const enoent = Object.assign(new Error(`spawn ${command} ENOENT`), { code: 'ENOENT' })
            errorListeners.forEach((cb) => cb(enoent))
            return
          }
          const outText = forceEmptyPbpaste ? '' : clipboardBuffer
          if (outText) {
            const buf = Buffer.from(outText, 'utf8')
            stdoutDataListeners.forEach((cb) => cb(buf))
          }
          closeListeners.forEach((cb) => cb(0, null))
        })
      }

      return proc
    }) as unknown as workerModule.ClipboardSpawnFn

    const writer = workerModule.createSystemClipboardWriter({
      platform: 'darwin',
      baseEnv: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
      spawnFn: fakeSpawn
    })

    const chineseRule = '- [防复发] 禁止对 >250 行大文件执行全量通读 → 必须先 rg -n 切片读取。'
    await writer(chineseRule)
    assert.equal(clipboardBuffer, chineseRule)
    assert.equal(spawnCalls[0].cmd, '/usr/bin/pbcopy')
    assert.equal(spawnCalls[0].env?.LC_ALL, undefined)
    assert.equal(spawnCalls[0].env?.LANG, 'en_US.UTF-8')
    assert.equal(spawnCalls[0].env?.LC_CTYPE, 'UTF-8')
    assert.equal(spawnCalls[1].cmd, '/usr/bin/pbpaste')

    // Fallback to bare pbcopy / pbpaste when /usr/bin/* throws ENOENT
    spawnCalls.length = 0
    simulateUsrBinMissing = true
    await writer('中文回退路径校验')
    assert.equal(clipboardBuffer, '中文回退路径校验')
    assert.ok(spawnCalls.some((c) => c.cmd === 'pbcopy'))
    assert.ok(spawnCalls.some((c) => c.cmd === 'pbpaste'))

    // Empty pbpaste read-back MUST reject with InboxRpcError so neither rules copy nor prompt copy reports false success
    simulateUsrBinMissing = false
    forceEmptyPbpaste = true
    await assert.rejects(
      () => writer(chineseRule),
      (err: unknown) => err instanceof Error && /剪贴板|回读为空/.test(err.message)
    )

    // Global getAgentsMdContext(undefined) must return diagnosticRules: [] (strict JSON) without leaking fake pipeline rules
    const { runner } = createFakeRunner(async (args) => {
      if (args[0] === 'repo' && args[1] === 'list') {
        return okJson({ repos: [] })
      }
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [] })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return okJson({ messages: [] })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return okJson({ worktrees: [] })
      }
      return okJson({})
    })
    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      clipboardWriter: writer
    })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    try {
      const globalCtx = await worker.request('inbox.getAgentsMdContext', undefined)
      assert.equal(Object.values(globalCtx).some((v) => v === undefined), false)
      assert.deepEqual(globalCtx.diagnosticRules, [])
      assert.equal(
        'bestPracticeRules' in (globalCtx as Record<string, unknown>),
        false,
        'Static bestPracticeRules must not exist on GetAgentsMdContextResult'
      )

      // Both copyAgentsMdRules and copyDiagnosticPrompt reject when pbpaste read-back is empty
      await assert.rejects(() =>
        worker.request('inbox.copyAgentsMdRules', {
          repoId: null,
          rules: [
            {
              id: 'diag_context_spike',
              title: '大文件切片读取',
              line: '- [防复发] 禁止全量通读大文件 → 必须先用 rg -n 定位再按 <=120 行窗口读取。',
              reason: '消除突刺',
              source: 'diagnostic_alert',
              alertCode: 'context_spike',
              evidenceTag: 'dev-bot · +40.0k'
            }
          ]
        })
      )
      await assert.rejects(() =>
        worker.request('inbox.copyDiagnosticPrompt', {
          pipelineKey: 'task:PROJ-88',
          text: '# 优化提示词中文测试'
        })
      )
    } finally {
      await worker.deactivate()
      workerModule.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('BUG-30 AC-01: resolves Windows Orca CLI without hitting Electron desktop orca.exe, strips ELECTRON_RUN_AS_NODE, sets windowsHide: true, and preserves macOS/Linux behavior', async () => {
    const resolveBinary = (
      cliModule as unknown as {
        resolveOrcaCliBinary?: (opts?: Record<string, unknown>) => string
      }
    ).resolveOrcaCliBinary
    const buildChildEnv = (
      cliModule as unknown as {
        buildCliChildEnv?: (
          baseEnv?: Record<string, string | undefined>
        ) => Record<string, string | undefined>
      }
    ).buildCliChildEnv

    assert.equal(typeof resolveBinary, 'function', 'resolveOrcaCliBinary must be exported')
    assert.equal(typeof buildChildEnv, 'function', 'buildCliChildEnv must be exported')

    // 1. Issue #19 exact Windows scenario: cwd & execPath in Orca install root with desktop orca.exe
    const winRoot = 'C:\\Users\\dev\\AppData\\Local\\Programs\\orca'
    const winDesktopExe = `${winRoot}\\orca.exe`
    const winCliExe = `${winRoot}\\resources\\bin\\orca.exe`
    const winExisting1 = new Set([
      winDesktopExe.toLowerCase(),
      `${winRoot}\\resources\\app.asar`.toLowerCase(),
      winCliExe.toLowerCase()
    ])
    assert.equal(
      resolveBinary!({
        platform: 'win32',
        execPath: winDesktopExe,
        cwd: winRoot,
        env: {},
        fileExists: (p: string) => winExisting1.has(p.toLowerCase())
      }),
      winCliExe,
      'win32 must resolve resources\\bin\\orca.exe instead of bare orca / desktop orca.exe'
    )

    // 2. ORCA_CLI_COMMAND priority & anti-desktop guard if ORCA_CLI_COMMAND accidentally points to desktop root orca.exe
    const customCliExe = 'D:\\OrcaCustom\\cli\\orca.exe'
    assert.equal(
      resolveBinary!({
        platform: 'win32',
        execPath: winDesktopExe,
        cwd: winRoot,
        env: { ORCA_CLI_COMMAND: customCliExe },
        fileExists: (p: string) =>
          p.toLowerCase() === customCliExe.toLowerCase() || winExisting1.has(p.toLowerCase())
      }),
      customCliExe,
      'ORCA_CLI_COMMAND must take top priority when pointing to a valid CLI binary'
    )
    assert.equal(
      resolveBinary!({
        platform: 'win32',
        execPath: winDesktopExe,
        cwd: winRoot,
        env: { ORCA_CLI_COMMAND: winDesktopExe },
        fileExists: (p: string) => winExisting1.has(p.toLowerCase())
      }),
      winCliExe,
      'ORCA_CLI_COMMAND pointing to Electron desktop root orca.exe must redirect to resources\\bin\\orca.exe'
    )

    // 3. LOCALAPPDATA / PROGRAMFILES inference when execPath & cwd are unrelated
    assert.equal(
      resolveBinary!({
        platform: 'win32',
        execPath: 'C:\\Program Files\\nodejs\\node.exe',
        cwd: 'C:\\Workspace\\demo',
        env: { LOCALAPPDATA: 'C:\\Users\\dev\\AppData\\Local' },
        fileExists: (p: string) => p.toLowerCase() === winCliExe.toLowerCase()
      }),
      winCliExe,
      'win32 must infer %LOCALAPPDATA%\\Programs\\orca\\resources\\bin\\orca.exe'
    )

    // 4. PATH same-name desktop collision avoidance & broken-install desktop GUI launch prevention
    const desktopOnPath = 'D:\\Apps\\OrcaDesktop'
    const realCliOnPath = 'D:\\Tools\\orca-cli\\orca.exe'
    const pathSet = new Set([
      `${desktopOnPath}\\orca.exe`.toLowerCase(),
      `${desktopOnPath}\\resources\\electron.asar`.toLowerCase(),
      realCliOnPath.toLowerCase()
    ])
    assert.equal(
      resolveBinary!({
        platform: 'win32',
        execPath: 'C:\\Windows\\System32\\node.exe',
        cwd: desktopOnPath,
        env: { Path: `"${desktopOnPath}";D:\\Tools\\orca-cli` },
        fileExists: (p: string) => pathSet.has(p.toLowerCase())
      }),
      realCliOnPath,
      'win32 PATH scan must skip Electron desktop orca.exe and resolve real CLI orca.exe'
    )

    const brokenDesktopOnly = new Set([
      winDesktopExe.toLowerCase(),
      `${winRoot}\\resources\\app.asar`.toLowerCase()
    ])
    assert.equal(
      resolveBinary!({
        platform: 'win32',
        execPath: winDesktopExe,
        cwd: winRoot,
        env: { PATH: 'C:\\Windows\\System32' },
        fileExists: (p: string) => brokenDesktopOnly.has(p.toLowerCase())
      }),
      winCliExe,
      'when desktop orca.exe is in cwd/execPath and no CLI exists anywhere, must not return bare orca.exe that would spawn desktop GUI'
    )

    // 5. macOS / Linux zero regression
    assert.equal(
      resolveBinary!({
        platform: 'darwin',
        command: '  /opt/custom/orca-bin  ',
        env: { ORCA_CLI_COMMAND: '/Applications/Orca.app/Contents/Resources/bin/orca' },
        fileExists: () => true
      }),
      '/opt/custom/orca-bin'
    )
    assert.equal(
      resolveBinary!({
        platform: 'darwin',
        env: { ORCA_CLI_COMMAND: '/Applications/Orca.app/Contents/Resources/bin/orca' },
        fileExists: (p: string) => p === '/Applications/Orca.app/Contents/Resources/bin/orca'
      }),
      '/Applications/Orca.app/Contents/Resources/bin/orca'
    )
    assert.equal(
      resolveBinary!({
        platform: 'linux',
        env: {},
        fileExists: () => false
      }),
      'orca'
    )

    // 6. Child env strips ELECTRON_RUN_AS_NODE case-insensitively and omits undefined values
    const cleanedEnv = buildChildEnv!({
      PATH: 'C:\\Windows\\System32',
      ELECTRON_RUN_AS_NODE: '1',
      electron_run_as_node: '1',
      EMPTY_UNDEF: undefined
    })
    assert.equal('ELECTRON_RUN_AS_NODE' in cleanedEnv, false)
    assert.equal('electron_run_as_node' in cleanedEnv, false)
    assert.equal('EMPTY_UNDEF' in cleanedEnv, false)
    assert.equal(cleanedEnv.PATH, 'C:\\Windows\\System32')

    // 7. execFile options spy: verifies windowsHide: true, shell: false, and stripped env
    let capturedExecOpts: Record<string, unknown> | null = null
    let capturedBinary = ''
    const spyRunner = createNodeCliRunner({
      platform: 'win32',
      execPath: winDesktopExe,
      cwd: winRoot,
      env: { PATH: 'C:\\Windows\\System32', ELECTRON_RUN_AS_NODE: '1' },
      fileExists: (p: string) => winExisting1.has(p.toLowerCase()),
      execFileFn: ((file: string, _args: readonly string[], opts: Record<string, unknown>, cb: (err: null, stdout: string, stderr: string) => void) => {
        capturedBinary = file
        capturedExecOpts = opts
        cb(null, JSON.stringify({ ok: true, result: { bots: [] } }), '')
      }) as unknown as never
    } as Record<string, unknown>)
    const spyRes = await runOrcaJson<{ bots: unknown[] }>(spyRunner, ['bot', 'list', '--json'], {
      timeoutMs: 3000
    })
    assert.equal(spyRes.ok, true)
    assert.equal(capturedBinary, winCliExe)
    assert.equal(capturedExecOpts?.['windowsHide'], true)
    assert.equal(capturedExecOpts?.['shell'], false)
    assert.equal(
      ((capturedExecOpts?.['env'] as Record<string, unknown>) ?? {})['ELECTRON_RUN_AS_NODE'],
      undefined
    )

    // 8. Real subprocess end-to-end Worker poll with trap desktop orca.exe vs resources/bin/orca.exe and ELECTRON_RUN_AS_NODE=1
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-bug30-win32-'))
    try {
      const desktopTrapPath = path.join(tmpRoot, 'orca.exe')
      const resourcesBinDir = path.join(tmpRoot, 'resources', 'bin')
      await fs.mkdir(resourcesBinDir, { recursive: true })
      await fs.writeFile(path.join(tmpRoot, 'resources', 'app.asar'), 'stub', 'utf8')

      const shebang = `#!${process.execPath}\n`
      await fs.writeFile(
        desktopTrapPath,
        `${shebang}process.stderr.write("Error: Cannot find module 'C:\\\\Users\\\\dev\\\\AppData\\\\Local\\\\Programs\\\\orca\\\\bot'\\n"); process.exit(1);\n`,
        'utf8'
      )
      await fs.chmod(desktopTrapPath, 0o755)

      const sampleItemJson = JSON.stringify(
        makeRawItem({
          uid: 'u-win-1',
          number: 42,
          title: '[PROJ-12] Windows poll verification'
        })
      )
      const realCliPath = path.join(resourcesBinDir, 'orca.exe')
      await fs.writeFile(
        realCliPath,
        `${shebang}
if (process.env.ELECTRON_RUN_AS_NODE !== undefined) {
  process.stderr.write('ELECTRON_RUN_AS_NODE leaked into CLI child process!\\n');
  process.exit(1);
}
const sampleItem = ${sampleItemJson};
const args = process.argv.slice(2);
if (args[0] === 'bot' && args[1] === 'list') {
  process.stdout.write(JSON.stringify({ ok: true, result: { bots: [{ id: 'bot-win', name: 'win-bot', paused: false }] } }));
} else if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
  process.stdout.write(JSON.stringify({ ok: true, result: { items: [sampleItem], nextCursor: null } }));
} else if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
  process.stdout.write(JSON.stringify({ ok: true, result: { item: sampleItem, events: [] } }));
} else {
  process.stdout.write(JSON.stringify({ ok: true, result: { messages: [], worktrees: [], chats: [], terminals: [] } }));
}
`,
        'utf8'
      )
      await fs.chmod(realCliPath, 0o755)

      const realWinSimRunner = createNodeCliRunner({
        platform: 'win32',
        execPath: desktopTrapPath,
        cwd: tmpRoot,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORCA_CLI_COMMAND: '' },
        // Windows CreateProcess cannot execute a #! shebang script named `.exe`; delegate to real node subprocess with identical opts/env.
        execFileFn:
          process.platform === 'win32'
            ? ((
                file: string,
                args: readonly string[],
                opts: Record<string, unknown>,
                cb: (err: Error | null, stdout: string, stderr: string) => void
              ) => execFile(process.execPath, [file, ...args], opts, cb))
            : undefined
      } as Record<string, unknown>)

      workerModule.setWorkerTestDeps({ cliRunner: realWinSimRunner })
      const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
      const worker = await mountWorker(workerModule, { host })
      try {
        const snap = await worker.request('inbox.refresh')
        assert.equal(snap.pollError, null, `expected clean poll, got: ${snap.pollError}`)
        assert.equal(snap.items.length, 1)
        assert.equal(snap.items[0].uid, 'u-win-1')
      } finally {
        await worker.deactivate()
        workerModule.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('BUG-30 AC-02: completes 72+ bot polling at concurrency 10 within expanded budget without truncation, isolates single-bot failures, and adaptively scales budget for 150 bots', async () => {
    assert.equal(workerModule.POLL_CONCURRENCY, 10)
    assert.equal(workerModule.POLL_TOTAL_BUDGET_MS, 60_000)

    const computeAdaptive = (
      workerModule as unknown as {
        computeAdaptivePollBudgetMs?: (
          botCount: number,
          concurrency?: number,
          baseBudgetMs?: number
        ) => number
      }
    ).computeAdaptivePollBudgetMs
    assert.equal(
      typeof computeAdaptive,
      'function',
      'computeAdaptivePollBudgetMs must be exported'
    )
    assert.equal(computeAdaptive!(72, 10, 60_000), 60_000)
    assert.equal(computeAdaptive!(150, 10, 60_000), 82_500)
    assert.equal(computeAdaptive!(500, 10, 60_000), 120_000)

    // 1. 72 Bots full poll + concurrency peak verification + single-bot fault isolation
    const bots72 = Array.from({ length: 72 }, (_, idx) => ({
      id: `bot-${idx + 1}`,
      name: `fleet-bot-${idx + 1}`,
      paused: false
    }))
    let virtualNow = 1_700_000_000_000
    let inFlightLists = 0
    let peakConcurrentLists = 0
    let injectSingleBotFaults = false

    const { runner: fleetRunner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: bots72 })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return okJson({ messages: [] })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return okJson({ worktrees: [] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botId = args[args.indexOf('--bot') + 1]
        const botNum = Number(botId.replace('bot-', ''))
        inFlightLists += 1
        if (inFlightLists > peakConcurrentLists) {
          peakConcurrentLists = inFlightLists
        }
        return new Promise<string>((resolve, reject) => {
          setTimeout(() => {
            inFlightLists -= 1
            // Simulate ~320-450ms cumulative time across 72 bots (32,400ms total > old 20,000ms budget, < 60,000ms)
            virtualNow += 450
            if (injectSingleBotFaults && botNum === 37) {
              reject(new InboxRpcError('timeout', '调用 orca CLI 超时或已取消。'))
              return
            }
            if (injectSingleBotFaults && botNum === 58) {
              resolve(
                JSON.stringify({
                  ok: false,
                  error: { code: 'action_failed', message: 'bot runtime busy' }
                })
              )
              return
            }
            const item = makeRawItem({
              uid: `u-fleet-${botNum}`,
              number: 1000 + botNum,
              updatedAt: 1_700_000_000_000 + botNum
            })
            resolve(okJson({ items: [item], nextCursor: null }))
          }, 6)
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const num = Number(args[3])
        const botNum = num - 1000
        return okJson({
          item: makeRawItem({ uid: `u-fleet-${botNum}`, number: num }),
          events: []
        })
      }
      return okJson({ chats: [], terminals: [] })
    })

    workerModule.setWorkerTestDeps({
      cliRunner: fleetRunner,
      now: () => virtualNow,
      platform: 'linux'
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      const snap1 = await worker.request('inbox.refresh')
      assert.equal(snap1.pollError, null, `72-bot poll must not truncate, got: ${snap1.pollError}`)
      assert.equal(snap1.items.length, 72, 'all 72 bots must be polled without budget truncation')
      assert.equal(
        peakConcurrentLists,
        10,
        `expected peak concurrency 10 for 72 bots, got ${peakConcurrentLists}`
      )

      // Inject single-bot timeout (bot-37) + action_failed (bot-58) on next poll:
      // Remaining 70 bots must succeed, and prior items for unsynced bot-37 & bot-58 remain preserved!
      injectSingleBotFaults = true
      const snap2 = await worker.request('inbox.refresh')
      assert.ok(snap2.pollError?.includes('部分 Bot 轮询失败'), `unexpected pollError: ${snap2.pollError}`)
      assert.ok(snap2.pollError?.includes('fleet-bot-37'))
      assert.ok(snap2.pollError?.includes('fleet-bot-58'))
      assert.equal(
        snap2.pollError?.includes('预算'),
        false,
        'isolated bot faults must not trigger total budget truncation'
      )
      assert.equal(snap2.items.length, 72, 'healthy 70 bots + 2 preserved unsynced bots retained')
    } finally {
      await worker.deactivate()
      workerModule.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }

    // 2. 150 Bots adaptive budget extension (>60,000ms virtual elapsed, <82,500ms adaptive budget)
    const bots150 = Array.from({ length: 150 }, (_, idx) => ({
      id: `mega-${idx + 1}`,
      name: `mega-bot-${idx + 1}`,
      paused: false
    }))
    let megaVirtualNow = 1_700_000_000_000
    const { runner: megaRunner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: bots150 })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        // 150 * 480ms = 72,000ms (> 60,000ms base budget, < 82,500ms adaptive budget!)
        megaVirtualNow += 480
        return okJson({ items: [], nextCursor: null })
      }
      return okJson({ messages: [], worktrees: [], chats: [], terminals: [] })
    })

    workerModule.setWorkerTestDeps({
      cliRunner: megaRunner,
      now: () => megaVirtualNow
    })
    const megaHost = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const megaWorker = await mountWorker(workerModule, { host: megaHost })
    try {
      const megaSnap = await megaWorker.request('inbox.refresh')
      assert.equal(
        megaSnap.pollError,
        null,
        `150-bot adaptive budget should complete cleanly at 72s virtual elapsed, got: ${megaSnap.pollError}`
      )
    } finally {
      await megaWorker.deactivate()
      workerModule.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('BUG-30 QA-R1: strips wrapping quotes/whitespace from env CLI paths and guards non-finite/non-positive concurrency & budget inputs against 0-worker skips', async () => {
    const resolveBinary = cliModule.resolveOrcaCliBinary
    const mapConcurrent = cliModule.mapWithConcurrency
    const computeAdaptive = workerModule.computeAdaptivePollBudgetMs

    // 1. B1: Quoted & spaced ORCA_CLI_COMMAND, ORCA_CLI_BIN_DIR, LOCALAPPDATA, PROGRAMFILES, PROGRAMFILES(X86), and empty quotes fallback
    const quotedCliExe = 'D:\\My Tools\\Orca CLI\\orca.exe'
    assert.equal(
      resolveBinary({
        platform: 'win32',
        execPath: 'C:\\Windows\\System32\\node.exe',
        cwd: 'C:\\Workspace\\demo',
        env: { ORCA_CLI_COMMAND: `"${quotedCliExe}"` },
        fileExists: (p: string) => p === quotedCliExe
      }),
      quotedCliExe,
      'double-quoted ORCA_CLI_COMMAND with spaces must resolve cleanly'
    )
    assert.equal(
      resolveBinary({
        platform: 'win32',
        execPath: 'C:\\Windows\\System32\\node.exe',
        cwd: 'C:\\Workspace\\demo',
        env: { ORCA_CLI_COMMAND: `  '${quotedCliExe}'  ` },
        fileExists: (p: string) => p === quotedCliExe
      }),
      quotedCliExe,
      'single-quoted and padded ORCA_CLI_COMMAND with spaces must resolve cleanly'
    )
    assert.equal(
      resolveBinary({
        platform: 'win32',
        env: { ORCA_CLI_COMMAND: '"D:\\\\My Tools\\\\Orca CLI\\\\orca.exe"' },
        fileExists: (p: string) => p === quotedCliExe
      }),
      quotedCliExe,
      'double-backslash quoted ORCA_CLI_COMMAND from .env/JSON must normalize and resolve cleanly'
    )
    assert.equal(
      resolveBinary({
        platform: 'darwin',
        command: ' "./local-bin/orca" '
      }),
      './local-bin/orca',
      'explicit relative ./ prefix must be preserved after quote stripping'
    )

    const binDirWithSpaces = 'E:\\Shared Tools\\Orca CLI Bin'
    const binDirExe = `${binDirWithSpaces}\\orca.exe`
    assert.equal(
      resolveBinary({
        platform: 'win32',
        execPath: 'C:\\Windows\\System32\\node.exe',
        cwd: 'C:\\Workspace\\demo',
        env: {
          ORCA_CLI_COMMAND: '  ""  ',
          ORCA_CLI_BIN_DIR: `  "${binDirWithSpaces}"  `
        },
        fileExists: (p: string) => p === binDirExe
      }),
      binDirExe,
      'empty-quoted ORCA_CLI_COMMAND must fall through to double-quoted ORCA_CLI_BIN_DIR'
    )

    const localAppDir = 'C:\\Users\\dev user\\AppData\\Local'
    const localAppCli = `${localAppDir}\\Programs\\orca\\resources\\bin\\orca.exe`
    assert.equal(
      resolveBinary({
        platform: 'win32',
        execPath: 'C:\\Windows\\System32\\node.exe',
        cwd: 'C:\\Workspace\\demo',
        env: {
          ORCA_CLI_COMMAND: "''",
          ORCA_CLI_BIN_DIR: '""',
          LOCALAPPDATA: `"${localAppDir}"`
        },
        fileExists: (p: string) => p === localAppCli
      }),
      localAppCli,
      'quoted LOCALAPPDATA with spaces must infer Programs\\orca\\resources\\bin\\orca.exe'
    )

    const pfDir = 'D:\\Custom Program Files'
    const pfCli = `${pfDir}\\Orca\\resources\\bin\\orca.exe`
    assert.equal(
      resolveBinary({
        platform: 'win32',
        execPath: 'C:\\Windows\\System32\\node.exe',
        cwd: 'C:\\Workspace\\demo',
        env: {
          LOCALAPPDATA: '""',
          PROGRAMFILES: `  "${pfDir}"  `
        },
        fileExists: (p: string) => p === pfCli
      }),
      pfCli,
      'quoted PROGRAMFILES with spaces must infer Orca\\resources\\bin\\orca.exe'
    )

    const pf86Dir = 'C:\\Program Files (x86)'
    const pf86Cli = `${pf86Dir}\\Orca\\resources\\bin\\orca.exe`
    assert.equal(
      resolveBinary({
        platform: 'win32',
        execPath: 'C:\\Windows\\System32\\node.exe',
        cwd: 'C:\\Workspace\\demo',
        env: {
          PROGRAMFILES: "''",
          'PROGRAMFILES(X86)': `'${pf86Dir}'`
        },
        fileExists: (p: string) => p === pf86Cli
      }),
      pf86Cli,
      'single-quoted PROGRAMFILES(X86) must infer Orca\\resources\\bin\\orca.exe'
    )

    assert.equal(
      resolveBinary({
        platform: 'darwin',
        env: { ORCA_CLI_COMMAND: '"/Applications/Orca App/Contents/Resources/bin/orca"' },
        fileExists: (p: string) => p === '/Applications/Orca App/Contents/Resources/bin/orca'
      }),
      '/Applications/Orca App/Contents/Resources/bin/orca',
      'quoted ORCA_CLI_COMMAND on macOS/Linux must also strip wrapping quotes'
    )

    // 2. B2: computeAdaptivePollBudgetMs guards across NaN, 0, negative, and +/-Infinity
    assert.equal(computeAdaptive(Number.NaN), 60_000)
    assert.equal(computeAdaptive(72, Number.NaN), 60_000)
    assert.equal(computeAdaptive(72, 10, Number.NaN), 60_000)
    assert.equal(computeAdaptive(0, 10, 60_000), 60_000)
    assert.equal(computeAdaptive(-12, 10, 60_000), 60_000)
    assert.equal(computeAdaptive(Number.POSITIVE_INFINITY, 10, 60_000), 60_000)
    assert.equal(computeAdaptive(Number.NEGATIVE_INFINITY, 10, 60_000), 60_000)
    assert.equal(computeAdaptive(72, 0, 60_000), 120_000)
    assert.equal(computeAdaptive(72, -5, 60_000), 120_000)
    assert.equal(computeAdaptive(72, Number.POSITIVE_INFINITY, 60_000), 60_000)
    assert.equal(computeAdaptive(72, Number.NEGATIVE_INFINITY, 60_000), 60_000)
    assert.equal(computeAdaptive(72, 10, 0), 60_000)
    assert.equal(computeAdaptive(72, 10, -5_000), 60_000)
    assert.equal(computeAdaptive(72, 10, Number.POSITIVE_INFINITY), 60_000)
    assert.equal(computeAdaptive(72, 10, Number.NEGATIVE_INFINITY), 60_000)

    // 3. B2: mapWithConcurrency & Worker polling never spawn 0 workers on NaN / 0 / negative / +/-Infinity
    assert.deepEqual(
      await mapConcurrent([], Number.NaN, async (x: number) => x * 2),
      []
    )
    for (const badLimit of [
      Number.NaN,
      0,
      -3,
      Number.NEGATIVE_INFINITY,
      Number.POSITIVE_INFINITY
    ]) {
      let active = 0
      let peak = 0
      const source = [10, 20, 30, 40]
      const mapped = await mapConcurrent(source, badLimit, async (val, idx) => {
        active += 1
        if (active > peak) {
          peak = active
        }
        await new Promise((r) => setTimeout(r, 2))
        active -= 1
        return val + idx
      })
      assert.deepEqual(
        mapped,
        [10, 21, 32, 43],
        `mapWithConcurrency must process all items when limit=${String(badLimit)}`
      )
      assert.ok(
        peak >= 1 && peak <= source.length,
        `mapWithConcurrency peak (${peak}) must be in [1, ${source.length}] for limit=${String(badLimit)}`
      )
    }

    const sampleBots = Array.from({ length: 12 }, (_, idx) => ({
      id: `guard-bot-${idx + 1}`,
      name: `guard-bot-${idx + 1}`,
      paused: false
    }))
    for (const badNumeric of [
      Number.NaN,
      0,
      -10,
      Number.NEGATIVE_INFINITY,
      Number.POSITIVE_INFINITY
    ]) {
      const seenBots = new Set<string>()
      const { runner: guardRunner } = createFakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return okJson({ bots: sampleBots })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          const botId = args[args.indexOf('--bot') + 1]
          seenBots.add(botId)
          const idx = Number(botId.replace('guard-bot-', ''))
          return okJson({
            items: [
              makeRawItem({
                uid: `u-guard-${idx}`,
                number: 2000 + idx,
                updatedAt: 1_700_000_000_000 + idx
              })
            ],
            nextCursor: null
          })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
          const num = Number(args[3])
          const idx = num - 2000
          return okJson({
            item: makeRawItem({ uid: `u-guard-${idx}`, number: num }),
            events: []
          })
        }
        return okJson({ messages: [], worktrees: [], chats: [], terminals: [] })
      })

      workerModule.setWorkerTestDeps({
        cliRunner: guardRunner,
        pollConcurrency: badNumeric,
        pollTotalBudgetMs: badNumeric,
        pollCliTimeoutMs: badNumeric
      })
      const guardHost = mockHost({
        settings: { pollIntervalSeconds: 60, notificationsEnabled: false }
      })
      const guardWorker = await mountWorker(workerModule, { host: guardHost })
      try {
        const snap = await guardWorker.request('inbox.refresh')
        assert.equal(
          snap.pollError,
          null,
          `poll must succeed with fallback defaults when deps numeric=${String(badNumeric)}, got: ${snap.pollError}`
        )
        assert.equal(
          seenBots.size,
          sampleBots.length,
          `all ${sampleBots.length} bots must be scanned when deps numeric=${String(badNumeric)}`
        )
        assert.equal(snap.items.length, sampleBots.length)
      } finally {
        await guardWorker.deactivate()
        workerModule.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    }
  })

  test('REQ-34 AC-03, AC-04 & AC-05 (diagnostics): aggregates chain totalCacheReadTokens, per-bot multi-round/multi-model summaries, and per-node relay summaries', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const baseTime = 1_700_000_500_000
      const pmNativeId = '11111111-2222-4333-8444-555555555501'
      const devR1NativeId = '11111111-2222-4333-8444-555555555502'
      const devWorkerNativeId = '11111111-2222-4333-8444-555555555503'
      const qaNativeId = '11111111-2222-4333-8444-555555555504'
      const devR2NativeId = '11111111-2222-4333-8444-555555555505'

      const makeClaudeLine = (
        id: string,
        tsMs: number,
        model: string,
        uncached: number,
        cacheRead: number,
        output: number
      ) =>
        JSON.stringify({
          timestamp: new Date(tsMs).toISOString(),
          message: {
            id,
            model,
            usage: {
              input_tokens: uncached,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: cacheRead,
              output_tokens: output
            }
          }
        })

      // pm-bot: totalInput = 20_000, cacheRead = 15_000 (75%), output = 1_000
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${pmNativeId}.jsonl`),
        [
          makeClaudeLine('pm-1', baseTime + 100, 'claude-sonnet-4-6', 5_000, 0, 400),
          makeClaudeLine('pm-2', baseTime + 200, 'claude-sonnet-4-6', 0, 15_000, 600)
        ].join('\n'),
        'utf8'
      )

      // dev-bot R1 main session (claude-opus-4-6): totalInput = 50_000, cacheRead = 40_000, output = 3_000
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${devR1NativeId}.jsonl`),
        [
          makeClaudeLine('dev1-1', baseTime + 1_000, 'claude-opus-4-6', 10_000, 0, 1_000),
          makeClaudeLine('dev1-2', baseTime + 2_000, 'claude-opus-4-6', 0, 40_000, 2_000)
        ].join('\n'),
        'utf8'
      )

      // dev-bot R1 dispatched child worker (claude-haiku-4-5): totalInput = 10_000, cacheRead = 5_000, output = 500
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${devWorkerNativeId}.jsonl`),
        [
          makeClaudeLine('devw-1', baseTime + 1_500, 'claude-haiku-4-5', 5_000, 0, 200),
          makeClaudeLine('devw-2', baseTime + 1_800, 'claude-haiku-4-5', 0, 5_000, 300)
        ].join('\n'),
        'utf8'
      )

      // qa-bot: totalInput = 30_000, cacheRead = 24_000 (80%), output = 1_500
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${qaNativeId}.jsonl`),
        [
          makeClaudeLine('qa-1', baseTime + 3_000, 'claude-sonnet-4-6', 6_000, 0, 500),
          makeClaudeLine('qa-2', baseTime + 4_000, 'claude-sonnet-4-6', 0, 24_000, 1_000)
        ].join('\n'),
        'utf8'
      )

      // dev-bot R2 rework session (claude-sonnet-4-6): totalInput = 40_000, cacheRead = 30_000, output = 2_000
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${devR2NativeId}.jsonl`),
        [
          makeClaudeLine('dev2-1', baseTime + 5_000, 'claude-sonnet-4-6', 10_000, 0, 800),
          makeClaudeLine('dev2-2', baseTime + 6_000, 'claude-sonnet-4-6', 0, 30_000, 1_200)
        ].join('\n'),
        'utf8'
      )

      const sessDb = new DatabaseSync(env.sessDbPath)
      const insertSess = sessDb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      for (const [sid, nativeId] of [
        ['sess-pm-34', pmNativeId],
        ['sess-dev-r1-34', devR1NativeId],
        ['sess-dev-worker-34', devWorkerNativeId],
        ['sess-qa-34', qaNativeId],
        ['sess-dev-r2-34', devR2NativeId]
      ] as const) {
        insertSess.run(
          sid,
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: nativeId } }],
            lastTurn: { state: 'settled' }
          })
        )
      }
      sessDb.close()

      const orchDb = new DatabaseSync(env.orchDbPath)
      orchDb.exec(`
        CREATE TABLE IF NOT EXISTS dispatch_contexts (
          id TEXT PRIMARY KEY,
          assignee_orca_session_id TEXT,
          dispatched_at INTEGER,
          created_at INTEGER,
          completed_at INTEGER,
          follow_up_of_dispatch_id TEXT
        );
      `)
      orchDb
        .prepare(
          'INSERT INTO dispatch_contexts (id, assignee_orca_session_id, dispatched_at, created_at, completed_at) VALUES (?, ?, ?, ?, ?)'
        )
        .run('ctx-dev-w1', 'orca_session_id:sess-dev-worker-34', baseTime + 1_400, baseTime + 1_400, baseTime + 1_900)
      orchDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => baseTime + 10_000
      })

      const target = {
        pipelineKey: 'task:PROJ-34',
        taskKey: 'PROJ-34',
        title: '链路与分 Bot Token 明细校验',
        isCompleted: false,
        relayChain: [
          {
            nodeId: 'pm:1',
            roleKind: 'bot' as const,
            botId: 'bot-pm',
            displayName: 'pm-bot',
            visualState: 'completed' as const,
            round: 1,
            chatId: 'sess-pm-34',
            chatAvailable: true,
            handedOffAt: baseTime,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'dev:1',
            roleKind: 'bot' as const,
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed' as const,
            round: 1,
            chatId: 'sess-dev-r1-34',
            chatAvailable: true,
            handedOffAt: baseTime + 1_000,
            handoffSummary: null,
            links: [],
            workerPods: [
              {
                podId: 'pod-dev-w1',
                status: 'completed' as const,
                agentName: 'sub-worker',
                branch: 'feat/proj-34',
                taskSummary: '子任务检索',
                startedAt: baseTime + 1_400,
                settledAt: baseTime + 1_900,
                dispatchRef: 'dispatch:ctx-dev-w1',
                terminalHandle: null,
                worktreeId: null,
                workspaceKind: 'worktree' as const,
                hostId: 'local'
              }
            ]
          },
          {
            nodeId: 'qa:1',
            roleKind: 'bot' as const,
            botId: 'bot-qa',
            displayName: 'qa-bot',
            visualState: 'completed' as const,
            round: 1,
            chatId: 'sess-qa-34',
            chatAvailable: true,
            handedOffAt: baseTime + 3_000,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'dev:2',
            roleKind: 'bot' as const,
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'working' as const,
            round: 2,
            chatId: 'sess-dev-r2-34',
            chatAvailable: true,
            handedOffAt: baseTime + 5_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: baseTime + 6_500
      }

      const pollRes = await engine.collectPipelineBadges([target], {})
      const badge = pollRes.badgesByPipelineKey.get('task:PROJ-34')
      assert.ok(badge)
      // Total input: 20k + 50k + 10k + 30k + 40k = 150_000
      // Total output: 1k + 3k + 0.5k + 1.5k + 2k = 8_000
      // Total cacheRead: 15k + 40k + 5k + 24k + 30k = 114_000
      assert.equal(badge.totalInputTokens, 150_000)
      assert.equal(badge.totalOutputTokens, 8_000)
      assert.equal(badge.totalCacheReadTokens, 114_000)

      // AC-05: badge carries lightweight per-node relay summaries so Node Inspector renders synchronously
      assert.ok(Array.isArray(badge.nodeSummaries))
      const devR1Node = badge.nodeSummaries!.find((n) => n.nodeId === 'dev:1')
      const devR2Node = badge.nodeSummaries!.find((n) => n.nodeId === 'dev:2')
      assert.ok(devR1Node, 'dev:1 R1 summary must exist (including attached child workerPod)')
      assert.equal(devR1Node!.totalInputTokens, 60_000)
      assert.equal(devR1Node!.totalOutputTokens, 3_500)
      assert.equal(devR1Node!.cacheReadTokens, 45_000)
      assert.equal(devR1Node!.totalTokens, 63_500)
      assert.equal(devR1Node!.cacheHitRate, 75)

      assert.ok(devR2Node, 'dev:2 R2 summary must be tracked separately for R2 node inspection')
      assert.equal(devR2Node!.totalInputTokens, 40_000)
      assert.equal(devR2Node!.totalOutputTokens, 2_000)
      assert.equal(devR2Node!.cacheReadTokens, 30_000)
      assert.equal(devR2Node!.totalTokens, 42_000)

      // AC-03 & AC-04: diagnosePipeline aggregates per-bot summaries across R1 + R2 + child models while retaining model breakdown
      const detail = await engine.diagnosePipeline(target)
      assert.equal(detail.badge.totalCacheReadTokens, 114_000)
      assert.ok(Array.isArray(detail.botSummaries))
      assert.equal(detail.botSummaries!.length, 3, 'dev-bot R1 + worker + R2 must consolidate into one bot row alongside pm-bot and qa-bot')

      const devBotSummary = detail.botSummaries!.find((b) => b.botId === 'bot-dev')
      assert.ok(devBotSummary)
      assert.equal(devBotSummary!.displayName, 'dev-bot')
      assert.deepEqual(devBotSummary!.rounds, [1, 2])
      assert.equal(devBotSummary!.totalInputTokens, 100_000)
      assert.equal(devBotSummary!.totalOutputTokens, 5_500)
      assert.equal(devBotSummary!.cacheReadTokens, 75_000)
      assert.equal(devBotSummary!.cacheHitRate, 75)
      assert.equal(devBotSummary!.totalTokens, 105_500)
      assert.equal(devBotSummary!.models.length, 3, 'retains opus, sonnet, and haiku model breakdown under dev-bot')

      // nodeModels also carries cacheReadTokens and cacheHitRate
      const opusModel = detail.nodeModels.find((m) => m.model === 'claude-opus-4-6')
      assert.ok(opusModel)
      assert.equal(opusModel!.totalInputTokens, 50_000)
      assert.equal(opusModel!.cacheReadTokens, 40_000)
      assert.equal(opusModel!.cacheHitRate, 80)

      // Blast-radius guard: when R1 and R2 reuse the SAME Home Chat sessionId, chain totals & botSummaries MUST NOT double-count while still recording rounds [1, 2]
      const sharedHomeTarget = {
        ...target,
        pipelineKey: 'task:PROJ-34-SHARED',
        homeChatIds: new Set(['sess-dev-r1-34']),
        relayChain: [
          {
            nodeId: 'dev:1',
            roleKind: 'bot' as const,
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'completed' as const,
            round: 1,
            chatId: 'sess-dev-r1-34',
            isHomeChat: true,
            chatAvailable: true,
            handedOffAt: baseTime + 900,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'dev:2',
            roleKind: 'bot' as const,
            botId: 'bot-dev',
            displayName: 'dev-bot',
            visualState: 'working' as const,
            round: 2,
            chatId: 'sess-dev-r1-34',
            isHomeChat: true,
            chatAvailable: true,
            handedOffAt: baseTime + 1_900,
            handoffSummary: null,
            links: []
          }
        ]
      }
      const sharedDetail = await engine.diagnosePipeline(sharedHomeTarget)
      assert.equal(sharedDetail.badge.totalInputTokens, 50_000, 'shared Home Chat across R1+R2 must never double-count input tokens')
      assert.deepEqual(sharedDetail.botSummaries?.[0]?.rounds, [1, 2], 'shared Home Chat across R1+R2 must preserve both rounds [1, 2]')
    } finally {
      await env.cleanup()
    }
  })

  test('BUG-46 (AC-01, AC-02 & AC-03): cross-taskKey umbrella item merges strongly-attributed child worktree pods into 1 active card with branch badge, deduplicates Stage 3 occupied items, and isolates unrelated taskKey worktrees', () => {
    const nowMs = 1_700_500_000_000
    const bots = [
      { id: 'bot-pm', name: 'pm-bot', paused: false },
      { id: 'bot-lead', name: 'lead-bot', paused: false },
      { id: 'bot-dev', name: 'dev-bot', paused: false }
    ]

    const chatsByBotId = new Map([
      [
        'bot-pm',
        [
          {
            id: 'chat-pm-req32',
            title: '[PROJ-REQ-32] 报表口径治理专项',
            home: false,
            closed: true,
            lastActivityAt: nowMs - 120_000
          }
        ]
      ],
      [
        'bot-lead',
        [
          {
            id: 'chat-lead-home',
            title: 'Home',
            home: true,
            closed: false,
            lastActivityAt: nowMs - 10_000
          },
          {
            id: 'chat-lead-344',
            title: '[PROJ-REQ-32] 统筹报表治理与缺陷清零',
            home: false,
            closed: false,
            lastActivityAt: nowMs - 5_000
          }
        ]
      ]
    ])

    const umbrellaItem344 = makeRawItem({
      uid: 'uid-lead-344',
      number: 344,
      status: 'waiting',
      title: '[PROJ-REQ-32] 统筹报表治理与缺陷清零',
      chat: {
        id: 'chat-lead-344',
        kind: 'chat',
        title: '[PROJ-REQ-32] 统筹报表治理与缺陷清零'
      },
      wait: 'Waiting on worker ctx_bug37_dev',
      updatedAt: nowMs - 5_000,
      links: [
        {
          kind: 'dispatch',
          ref: 'ctx_bug36_dev',
          state: 'completed',
          agent: 'antigravity',
          title: '[PROJ-BUG-36] 修复历史维度聚合口径',
          startedAt: nowMs - 90_000,
          settledAt: nowMs - 50_000,
          pr: { ref: 'refs/heads/dev-bot/task-proj-bug-36' }
        },
        {
          kind: 'dispatch',
          ref: 'ctx_bug36_qa',
          state: 'completed',
          agent: 'codex',
          title: '[PROJ-BUG-36] 独立 QA 回归验收',
          startedAt: nowMs - 48_000,
          settledAt: nowMs - 30_000
        },
        {
          kind: 'dispatch',
          ref: 'ctx_bug37_dev',
          state: 'running',
          agent: 'antigravity',
          title: '[PROJ-BUG-37] 修复跨任务键卡片重复渲染',
          startedAt: nowMs - 20_000
        }
      ]
    })

    const upstreamClosedPmItem = makeRawItem({
      uid: 'uid-pm-343',
      number: 343,
      status: 'done',
      title: '[PROJ-REQ-32] 报表口径治理立项',
      chat: {
        id: 'chat-pm-req32',
        kind: 'chat',
        title: '[PROJ-REQ-32] 报表口径治理专项'
      },
      updatedAt: nowMs - 110_000,
      closedAt: nowMs - 110_000
    })

    const handoffMessages = [
      {
        id: 'msg-req32-handoff',
        type: 'handoff',
        from_handle: 'orca_session_id:chat-pm-req32',
        to_handle: 'orca_session_id:chat-lead-344',
        subject: '[PROJ-REQ-32] 移交研发统筹推进子缺陷',
        body: '请统筹修复关联缺陷并验收',
        sequence: 1,
        created_at: new Date(nowMs - 100_000).toISOString()
      }
    ]

    // Case 1: Strong attribution via parentPaneKey -> parentChatId === 'chat-lead-344'
    const resByParentChat = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        { bot: bots[0], rawItem: upstreamClosedPmItem },
        { bot: bots[1], rawItem: umbrellaItem344 }
      ],
      messages: handoffMessages,
      worktrees: [
        {
          workspaceKind: 'git',
          worktreeId: 'wt-proj-bug-37',
          hostId: 'local',
          bot: 'lead-bot',
          botHome: false,
          branch: 'refs/heads/dev-bot/task-proj-bug-37',
          isArchived: false,
          agents: [
            {
              paneKey: 'structured-agent-session-worker-bug37:pane',
              parentPaneKey: 'structured-agent-session-chat-lead-344:pane',
              state: 'working',
              agentType: 'antigravity',
              taskTitle: '[PROJ-BUG-37] 修复跨任务键卡片重复渲染',
              stateStartedAt: nowMs - 20_000
            }
          ]
        }
      ],
      terminals: [],
      chatsByBotId,
      nowMs
    })

    assert.equal(
      resByParentChat.activePipelines.length,
      1,
      'Umbrella item #344 (PROJ-REQ-32) and its child worktree pod (PROJ-BUG-37) must render as exactly 1 active card'
    )
    const mergedCard = resByParentChat.activePipelines[0]
    assert.equal(mergedCard.pipelineKey, 'task:PROJ-REQ-32')
    assert.equal(mergedCard.itemNumber, 344)
    assert.equal(mergedCard.status, 'worker_running')
    assert.equal(
      mergedCard.workerPods.length,
      3,
      'Must merge live running pod with running dispatch 1:1 and keep 2 completed dispatches (total 3 workers, no duplicates)'
    )
    const runningWorker = mergedCard.workerPods.find((p) => p.status === 'running')
    assert.ok(runningWorker, 'Merged card must contain the running worker')
    assert.equal(
      runningWorker!.branch,
      'dev-bot/task-proj-bug-37',
      'Running worker must retain the live worktree branch badge'
    )
    assert.equal(runningWorker!.worktreeId, 'wt-proj-bug-37')
    assert.equal(runningWorker!.dispatchRef, 'ctx_bug37_dev')

    // Case 2: Strong attribution via linkedItems / dispatch preamble without parentPaneKey,
    // PLUS blast-radius isolation check against unrelated taskKey worktrees (including Home parentChatId & colliding external GitHub issue #344)
    const resIsolation = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        { bot: bots[0], rawItem: upstreamClosedPmItem },
        { bot: bots[1], rawItem: umbrellaItem344 }
      ],
      messages: handoffMessages,
      worktrees: [
        // Child pod attributed via linkedItems (item #344 on lead-bot) without parentPaneKey
        {
          workspaceKind: 'git',
          worktreeId: 'wt-proj-bug-37-linked',
          hostId: 'local',
          bot: 'lead-bot',
          botHome: false,
          branch: 'refs/heads/dev-bot/task-proj-bug-37',
          linkedItems: [{ uid: 'uid-lead-344', number: 344 }],
          isArchived: false,
          agents: [
            {
              paneKey: 'structured-agent-session-worker-bug37-linked:pane',
              state: 'working',
              agentType: 'antigravity',
              taskTitle: '[PROJ-BUG-37] 修复跨任务键卡片重复渲染',
              stateStartedAt: nowMs - 19_000
            }
          ]
        },
        // Unrelated independent worktree on another taskKey (OTHER-99), even with Home parentPaneKey and colliding linkedIssue: 344
        {
          workspaceKind: 'git',
          worktreeId: 'wt-other-99',
          hostId: 'local',
          bot: 'lead-bot',
          botHome: false,
          branch: 'refs/heads/dev-bot/task-other-99',
          linkedIssue: { number: 344 },
          isArchived: false,
          agents: [
            {
              paneKey: 'structured-agent-session-worker-other99:pane',
              parentPaneKey: 'structured-agent-session-chat-lead-home:pane',
              state: 'working',
              agentType: 'codex',
              taskTitle: '[OTHER-99] 独立归档脚本热修',
              stateStartedAt: nowMs - 15_000
            }
          ]
        }
      ],
      terminals: [],
      chatsByBotId,
      nowMs
    })

    assert.equal(
      resIsolation.activePipelines.length,
      2,
      'Must produce 1 merged card for #344 and 1 separate card for unrelated OTHER-99'
    )
    const req32Card = resIsolation.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-REQ-32')
    const other99Card = resIsolation.activePipelines.find((p) => p.pipelineKey === 'task:OTHER-99')
    assert.ok(req32Card, 'PROJ-REQ-32 card must exist')
    assert.ok(other99Card, 'Independent OTHER-99 card must remain isolated')
    assert.equal(req32Card!.itemNumber, 344)
    assert.equal(req32Card!.workerPods.length, 3)
    assert.equal(
      req32Card!.workerPods.find((p) => p.status === 'running')?.branch,
      'dev-bot/task-proj-bug-37'
    )
    assert.equal(
      other99Card!.itemNumber,
      null,
      'Unrelated OTHER-99 orphan card must NOT steal #344 item number'
    )
    assert.equal(
      other99Card!.workerPods.length,
      1,
      'Unrelated OTHER-99 orphan card must NOT duplicate #344 dispatch workers'
    )
    assert.equal(other99Card!.workerPods[0].branch, 'dev-bot/task-other-99')

    // Case 3 (AC-02 Stage 3 fallback deduplication):
    // An unattributed worker pod (no parentPaneKey, no linkedItems, no dispatch preamble) falls through Stage 2,
    // and in Stage 3 its worker status/escalation message targets already-occupied chat-lead-344.
    // Stage 3 MUST merge it into the existing #344 active card instead of spawning a 2nd card with duplicated #344 workers.
    const resStage3Fallback = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        { bot: bots[0], rawItem: upstreamClosedPmItem },
        { bot: bots[1], rawItem: umbrellaItem344 }
      ],
      messages: [
        ...handoffMessages,
        {
          id: 'msg-worker-status-to-344',
          type: 'status',
          from_handle: 'orca_session_id:worker-orphan-bug37',
          to_handle: 'orca_session_id:chat-lead-344',
          subject: '[PROJ-BUG-37] 子任务单测执行中',
          body: '正在跑回归套件',
          sequence: 2,
          created_at: new Date(nowMs - 10_000).toISOString()
        }
      ],
      worktrees: [
        {
          workspaceKind: 'git',
          worktreeId: 'wt-proj-bug-37-stage3',
          hostId: 'local',
          bot: 'lead-bot',
          botHome: false,
          branch: 'refs/heads/dev-bot/task-proj-bug-37',
          isArchived: false,
          agents: [
            {
              paneKey: 'structured-agent-session-worker-orphan-bug37:pane',
              orcaSessionId: 'orca_session_id:worker-orphan-bug37',
              state: 'working',
              agentType: 'antigravity',
              taskTitle: '[PROJ-BUG-37] 修复跨任务键卡片重复渲染',
              stateStartedAt: nowMs - 18_000
            }
          ]
        }
      ],
      terminals: [],
      chatsByBotId,
      nowMs
    })

    assert.equal(
      resStage3Fallback.activePipelines.length,
      1,
      'Stage 3 fallback must merge orphan worker targeting occupied chat-lead-344 into existing #344 card without duplicate card'
    )
    assert.equal(resStage3Fallback.activePipelines[0].itemNumber, 344)
    assert.equal(resStage3Fallback.activePipelines[0].workerPods.length, 3)
    assert.equal(
      resStage3Fallback.activePipelines[0].workerPods.find((p) => p.status === 'running')?.branch,
      'dev-bot/task-proj-bug-37'
    )

    // Case 4 (Blast-radius sibling yield):
    // If two active items with cross-namespace explicit taskKeys (TEAMA-101 vs TEAMB-202) share the same non-Home chat session,
    // a worktree pod with taskKey=TEAMB-202 and parentChatId=shared-chat must NOT be stolen by TEAMA-101 even if TEAMA-101 has higher updatedAt.
    const resSiblingYield = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        {
          bot: bots[2],
          rawItem: makeRawItem({
            uid: 'uid-dev-a',
            number: 501,
            status: 'in_progress',
            title: '[TEAMA-101] 同会话任务 A',
            chat: { id: 'chat-dev-shared', kind: 'chat', title: '共享开发会话' },
            updatedAt: nowMs - 1_000
          })
        },
        {
          bot: bots[2],
          rawItem: makeRawItem({
            uid: 'uid-dev-b',
            number: 502,
            status: 'in_progress',
            title: '[TEAMB-202] 同会话任务 B',
            chat: { id: 'chat-dev-shared', kind: 'chat', title: '共享开发会话' },
            updatedAt: nowMs - 20_000
          })
        }
      ],
      messages: [],
      worktrees: [
        {
          workspaceKind: 'git',
          worktreeId: 'wt-teamb-202',
          hostId: 'local',
          bot: 'dev-bot',
          botHome: false,
          branch: 'refs/heads/dev-bot/task-teamb-202',
          isArchived: false,
          agents: [
            {
              paneKey: 'structured-agent-session-worker-b:pane',
              parentPaneKey: 'structured-agent-session-chat-dev-shared:pane',
              state: 'working',
              agentType: 'antigravity',
              taskTitle: '[TEAMB-202] 实现任务 B',
              stateStartedAt: nowMs - 15_000
            }
          ]
        }
      ],
      terminals: [],
      chatsByBotId: new Map([
        [
          'bot-dev',
          [
            {
              id: 'chat-dev-shared',
              title: '共享开发会话',
              home: false,
              closed: false,
              lastActivityAt: nowMs - 1_000
            }
          ]
        ]
      ]),
      nowMs
    })

    assert.equal(resSiblingYield.activePipelines.length, 2)
    const pipeA = resSiblingYield.activePipelines.find((p) => p.pipelineKey === 'task:TEAMA-101')
    const pipeB = resSiblingYield.activePipelines.find((p) => p.pipelineKey === 'task:TEAMB-202')
    assert.ok(pipeA && pipeB)
    assert.equal(pipeA!.workerPods.length, 0, 'TEAMA-101 must yield shared-chat pod whose taskKey matches sibling TEAMB-202')
    assert.equal(pipeB!.workerPods.length, 1, 'TEAMB-202 must claim its exact taskKey pod')
    assert.equal(pipeB!.workerPods[0].branch, 'dev-bot/task-teamb-202')

    // Case 5 (QA-R1 P0 & P1 regressions):
    // 1) P0: External GitHub/GitLab PR/MR/Issue objects inside worktree `linkedItems` (and bare bot-less item numbers)
    //    MUST NEVER count as strong Bot Item attribution across conflicting taskKeys (e.g. PR #25 on OTHER-999 vs Bot Item #25 on PROJ-100).
    // 2) P1: `mergeNodeWorkerPods` multi-pass priority pairing MUST NOT let an earlier running dispatch (`ctx_36`, PROJ-BUG-36, without live worktree)
    //    fuzzily hijack a later running dispatch's live worktree pod (`ctx_37`, PROJ-BUG-37).
    const qaBot = { id: 'b1', name: 'lead-bot', paused: false }
    const resQaR1 = aggregateDualZoneState({
      bots: [qaBot],
      needsYouItems: [],
      activeItems: [
        {
          bot: qaBot,
          rawItem: makeRawItem({
            uid: 'u25',
            number: 25,
            status: 'waiting',
            title: '[PROJ-100] A',
            chat: { id: 'c25', kind: 'chat', title: '[PROJ-100] A' },
            updatedAt: 2,
            links: [
              {
                kind: 'dispatch',
                ref: 'ctx_36',
                state: 'running',
                agent: 'antigravity',
                title: '[PROJ-BUG-36] X',
                startedAt: 1
              },
              {
                kind: 'dispatch',
                ref: 'ctx_37',
                state: 'running',
                agent: 'antigravity',
                title: '[PROJ-BUG-37] Y',
                startedAt: 2
              }
            ]
          })
        }
      ],
      messages: [],
      worktrees: [
        {
          worktreeId: 'wt-999',
          hostId: 'local',
          bot: 'lead-bot',
          branch: 'dev/task-other-999',
          linkedItems: [
            {
              number: 25,
              origins: ['github'],
              provider: 'github',
              type: 'pr',
              url: 'https://github.com/example/repo/pull/25'
            }
          ],
          agents: [
            {
              paneKey: 'structured-agent-session-w999:p',
              parentPaneKey: 'structured-agent-session-chome:p',
              state: 'working',
              agentType: 'codex',
              taskTitle: '[OTHER-999] Z',
              stateStartedAt: 3
            }
          ]
        },
        {
          worktreeId: 'wt-botless-25',
          hostId: 'local',
          branch: 'dev/task-manual-888',
          linkedItems: [25],
          agents: [
            {
              paneKey: 'structured-agent-session-w888:p',
              state: 'working',
              agentType: 'codex',
              taskTitle: '[MANUAL-888] W',
              stateStartedAt: 4
            }
          ]
        },
        {
          worktreeId: 'wt-37',
          hostId: 'local',
          bot: 'lead-bot',
          branch: 'dev/task-proj-bug-37',
          agents: [
            {
              paneKey: 'structured-agent-session-w37:p',
              parentPaneKey: 'structured-agent-session-c25:p',
              state: 'working',
              agentType: 'antigravity',
              taskTitle: '[PROJ-BUG-37] Y',
              prompt: '--dispatch-id ctx_37\n=== TASK ===',
              stateStartedAt: 2
            }
          ]
        }
      ],
      terminals: [],
      chatsByBotId: new Map([
        [
          'b1',
          [
            { id: 'chome', title: 'Home', home: true, closed: false, lastActivityAt: 5 },
            { id: 'c25', title: '[PROJ-100] A', home: false, closed: false, lastActivityAt: 5 }
          ]
        ]
      ]),
      nowMs: 9
    })

    assert.equal(
      resQaR1.activePipelines.length,
      3,
      'PROJ-100 #25 must NOT absorb external GitHub PR #25 (OTHER-999) or bot-less bare #25 (MANUAL-888)'
    )
    const proj100Pipe = resQaR1.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-100')
    const other999Pipe = resQaR1.activePipelines.find((p) => p.pipelineKey === 'task:OTHER-999')
    const manual888Pipe = resQaR1.activePipelines.find((p) => p.pipelineKey === 'task:MANUAL-888')
    assert.ok(proj100Pipe && other999Pipe && manual888Pipe)

    assert.equal(
      proj100Pipe!.workerPods.length,
      2,
      'PROJ-100 #25 must preserve both ctx_36 (dispatch-only) and ctx_37 (merged with live wt-37) without hijacking or duplication'
    )
    const pod36 = proj100Pipe!.workerPods.find((w) => w.dispatchRef === 'ctx_36')
    const pod37 = proj100Pipe!.workerPods.find((w) => w.dispatchRef === 'ctx_37')
    assert.ok(pod36, 'ctx_36 must remain visible and not be swallowed')
    assert.ok(pod37, 'ctx_37 must pair 1:1 with wt-37')
    assert.equal(pod36!.branch, null)
    assert.equal(pod36!.taskSummary, '[PROJ-BUG-36] X')
    assert.equal(pod37!.branch, 'dev/task-proj-bug-37')
    assert.equal(pod37!.worktreeId, 'wt-37')
    assert.equal(pod37!.taskSummary, '[PROJ-BUG-37] Y')

    assert.equal(other999Pipe!.workerPods.length, 1)
    assert.equal(other999Pipe!.workerPods[0].branch, 'dev/task-other-999')
    assert.equal(manual888Pipe!.workerPods.length, 1)
    assert.equal(manual888Pipe!.workerPods[0].branch, 'dev/task-manual-888')
  })

  test('BUG-47: item_links dispatches and same-name multi-round/botId-less hops consolidate into a single Bot row without splitting bot:id vs name:displayName', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const baseTime = 1_700_600_000_000
      const leadMainNativeId = '11111111-2222-4333-8444-555555555541'
      const leadDispatchOnlyNativeId = '11111111-2222-4333-8444-555555555542'
      const leadPodSharedNativeId = '11111111-2222-4333-8444-555555555543'
      const leadR2NoBotIdNativeId = '11111111-2222-4333-8444-555555555544'

      const makeClaudeLine = (
        id: string,
        tsMs: number,
        model: string,
        uncached: number,
        cacheRead: number,
        output: number
      ) =>
        JSON.stringify({
          timestamp: new Date(tsMs).toISOString(),
          message: {
            id,
            model,
            usage: {
              input_tokens: uncached,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: cacheRead,
              output_tokens: output
            }
          }
        })

      // 1) lead-bot R1 main session (claude-opus-4-6): input = 40_000, cacheRead = 32_000, output = 2_000 (2 calls)
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${leadMainNativeId}.jsonl`),
        [
          makeClaudeLine('lm-1', baseTime + 100, 'claude-opus-4-6', 8_000, 0, 800),
          makeClaudeLine('lm-2', baseTime + 200, 'claude-opus-4-6', 0, 32_000, 1_200)
        ].join('\n'),
        'utf8'
      )

      // 2) lead-bot item_links-only historical dispatch (claude-sonnet-4-6): input = 60_000, cacheRead = 50_000, output = 3_000 (2 calls)
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${leadDispatchOnlyNativeId}.jsonl`),
        [
          makeClaudeLine('ld-1', baseTime + 400, 'claude-sonnet-4-6', 10_000, 0, 1_000),
          makeClaudeLine('ld-2', baseTime + 500, 'claude-sonnet-4-6', 0, 50_000, 2_000)
        ].join('\n'),
        'utf8'
      )

      // 3) lead-bot dispatch present in BOTH item_links AND node.workerPods (claude-sonnet-4-6): input = 30_000, cacheRead = 25_000, output = 1_500 (2 calls)
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${leadPodSharedNativeId}.jsonl`),
        [
          makeClaudeLine('lp-1', baseTime + 700, 'claude-sonnet-4-6', 5_000, 0, 500),
          makeClaudeLine('lp-2', baseTime + 800, 'claude-sonnet-4-6', 0, 25_000, 1_000)
        ].join('\n'),
        'utf8'
      )

      // 4) lead-bot R2 rework hop where botId happens to be null (claude-haiku-4-5): input = 20_000, cacheRead = 15_000, output = 1_000 (1 call)
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${leadR2NoBotIdNativeId}.jsonl`),
        [makeClaudeLine('lr2-1', baseTime + 1_100, 'claude-haiku-4-5', 5_000, 15_000, 1_000)].join('\n'),
        'utf8'
      )

      const botDb = new DatabaseSync(env.botItemsDbPath)
      botDb
        .prepare(
          'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run('uid-lead-42', 42, 'bot-lead', 'sess-lead-main-47', '[PROJ-47] Token 明细聚合', 'working', baseTime, baseTime + 900)
      botDb
        .prepare('INSERT INTO item_links (item_uid, kind, ref) VALUES (?, ?, ?)')
        .run('uid-lead-42', 'dispatch', 'ctx-lead-link-only-47')
      botDb
        .prepare('INSERT INTO item_links (item_uid, kind, ref) VALUES (?, ?, ?)')
        .run('uid-lead-42', 'dispatch', 'ctx-lead-shared-47')
      botDb.close()

      const orchDb = new DatabaseSync(env.orchDbPath)
      const insertDispatch = orchDb.prepare(
        'INSERT INTO dispatch_contexts (id, assignee_orca_session_id, dispatched_at, created_at, completed_at) VALUES (?, ?, ?, ?, ?)'
      )
      insertDispatch.run('ctx-lead-link-only-47', 'orca_session_id:sess-lead-link-only-47', String(baseTime + 350), String(baseTime + 350), String(baseTime + 600))
      insertDispatch.run('ctx-lead-shared-47', 'orca_session_id:sess-lead-shared-47', String(baseTime + 650), String(baseTime + 650), String(baseTime + 900))
      orchDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      const insertSess = sessDb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      for (const [sid, nativeId] of [
        ['sess-lead-main-47', leadMainNativeId],
        ['sess-lead-link-only-47', leadDispatchOnlyNativeId],
        ['sess-lead-shared-47', leadPodSharedNativeId],
        ['sess-lead-r2-47', leadR2NoBotIdNativeId]
      ] as const) {
        insertSess.run(
          sid,
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: nativeId } }],
            lastTurn: { state: 'settled' }
          })
        )
      }
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => baseTime + 5_000
      })

      const target = {
        pipelineKey: 'task:PROJ-47',
        taskKey: 'PROJ-47',
        title: 'Token 明细聚合',
        isCompleted: false,
        relayChain: [
          {
            nodeId: 'lead:1',
            roleKind: 'bot' as const,
            botId: 'bot-lead',
            displayName: 'lead-bot',
            itemNumber: 42,
            visualState: 'completed' as const,
            round: 1,
            chatId: 'sess-lead-main-47',
            chatAvailable: true,
            handedOffAt: baseTime,
            handoffSummary: null,
            links: [],
            workerPods: [
              {
                podId: 'pod-lead-shared-47',
                status: 'completed' as const,
                agentName: 'code-worker',
                branch: 'fix/proj-47',
                taskSummary: '执行修复',
                startedAt: baseTime + 650,
                settledAt: baseTime + 900,
                dispatchRef: 'dispatch:ctx-lead-shared-47',
                terminalHandle: null,
                worktreeId: null,
                workspaceKind: 'worktree' as const,
                hostId: 'local'
              }
            ]
          },
          {
            nodeId: 'lead:2',
            roleKind: 'bot' as const,
            botId: null,
            displayName: 'lead-bot',
            visualState: 'working' as const,
            round: 2,
            chatId: 'sess-lead-r2-47',
            chatAvailable: true,
            handedOffAt: baseTime + 1_000,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: baseTime + 1_500
      }

      const detail = await engine.diagnosePipeline(target)
      assert.ok(Array.isArray(detail.botSummaries))
      assert.equal(
        detail.botSummaries!.length,
        1,
        'all lead-bot sessions (main + item_links dispatch + pod dispatch + botId-less R2) must consolidate into 1 Bot row'
      )

      const leadRow = detail.botSummaries![0]
      assert.equal(leadRow.displayName, 'lead-bot')
      assert.equal(leadRow.botId, 'bot-lead')
      assert.deepEqual(leadRow.rounds, [1, 2])
      assert.equal(leadRow.llmCalls, 7)
      assert.equal(leadRow.totalInputTokens, 150_000)
      assert.equal(leadRow.totalOutputTokens, 7_500)
      assert.equal(leadRow.cacheReadTokens, 122_000)
      assert.equal(leadRow.totalTokens, 157_500)

      // 3 distinct models under lead-bot whose stats sum strictly to parent row without duplication
      assert.equal(leadRow.models.length, 3)
      const sumModelCalls = leadRow.models.reduce((acc, m) => acc + m.llmCalls, 0)
      const sumModelInput = leadRow.models.reduce((acc, m) => acc + m.totalInputTokens, 0)
      const sumModelOutput = leadRow.models.reduce((acc, m) => acc + m.totalOutputTokens, 0)
      const sumModelCache = leadRow.models.reduce((acc, m) => acc + (m.cacheReadTokens ?? 0), 0)
      const sumModelTotal = leadRow.models.reduce((acc, m) => acc + m.totalTokens, 0)
      assert.equal(sumModelCalls, leadRow.llmCalls)
      assert.equal(sumModelInput, leadRow.totalInputTokens)
      assert.equal(sumModelOutput, leadRow.totalOutputTokens)
      assert.equal(sumModelCache, leadRow.cacheReadTokens)
      assert.equal(sumModelTotal, leadRow.totalTokens)

      const sonnetModel = leadRow.models.find((m) => m.model === 'claude-sonnet-4-6')
      assert.ok(sonnetModel)
      assert.equal(sonnetModel!.totalInputTokens, 90_000, 'two sonnet dispatches combine cleanly under sonnet')
      assert.ok(
        sonnetModel!.scopeLabels?.includes('Worker: code-worker'),
        'collectPods rich worker scopeHint must not be shadowed by item_links dispatch'
      )

      // QA-Round-1 Regression (B1-a): reverse-order unambiguous merge (botId: null arrives BEFORE botId: 'bot-lead')
      // must still consolidate into 1 row with botKey 'bot:bot-lead' and leave ZERO 'name:lead-bot' residue in nodeModels!
      const reverseDetail = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-47-REV',
        taskKey: 'PROJ-47-REV',
        title: '逆序无 botId 先到归并校验',
        isCompleted: false,
        relayChain: [
          {
            nodeId: 'lead:r1-null',
            roleKind: 'bot' as const,
            botId: null,
            displayName: 'lead-bot',
            visualState: 'completed' as const,
            round: 1,
            chatId: 'sess-lead-r2-47',
            chatAvailable: true,
            handedOffAt: baseTime,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'lead:r2-real',
            roleKind: 'bot' as const,
            botId: 'bot-lead',
            displayName: 'lead-bot',
            visualState: 'working' as const,
            round: 2,
            chatId: 'sess-lead-main-47',
            chatAvailable: true,
            handedOffAt: baseTime + 500,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: baseTime + 1_500
      })
      assert.equal(reverseDetail.botSummaries?.length, 1, 'reverse-order null->bot-lead must still merge into 1 row')
      assert.equal(reverseDetail.botSummaries![0].botId, 'bot-lead')
      assert.equal(reverseDetail.botSummaries![0].botKey, 'bot:bot-lead')
      assert.equal(
        reverseDetail.nodeModels.every((nm) => nm.botKey === 'bot:bot-lead'),
        true,
        'nodeModels must also carry canonical bot:bot-lead when botId:null node precedes botId:bot-lead node'
      )

      // QA-Round-1 Regression (B1-b): two DIFFERENT real botIds sharing the same displayName ('review-bot')
      // + an ambiguous botId:null ('review-bot') MUST stay strictly isolated as 3 distinct rows!
      const distinctSameNameDetail = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-47-DISTINCT',
        taskKey: 'PROJ-47-DISTINCT',
        title: '同名异 botId 强隔离与歧义项不误并校验',
        isCompleted: false,
        relayChain: [
          {
            nodeId: 'revA:1',
            roleKind: 'bot' as const,
            botId: 'bot-real-alpha',
            displayName: 'review-bot',
            visualState: 'completed' as const,
            round: 1,
            chatId: 'sess-lead-link-only-47', // 60k input (standalone session without item_links)
            chatAvailable: true,
            handedOffAt: baseTime,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'revB:1',
            roleKind: 'bot' as const,
            botId: 'bot-real-beta',
            displayName: 'review-bot',
            visualState: 'completed' as const,
            round: 1,
            chatId: 'sess-lead-shared-47', // 30k input
            chatAvailable: true,
            handedOffAt: baseTime + 500,
            handoffSummary: null,
            links: []
          },
          {
            nodeId: 'revNull:1',
            roleKind: 'bot' as const,
            botId: null,
            displayName: 'review-bot',
            visualState: 'working' as const,
            round: 1,
            chatId: 'sess-lead-r2-47', // 20k input
            chatAvailable: true,
            handedOffAt: baseTime + 900,
            handoffSummary: null,
            links: []
          }
        ],
        workerPods: [],
        updatedAt: baseTime + 1_500
      })
      assert.equal(
        distinctSameNameDetail.botSummaries?.length,
        3,
        'bot-real-alpha, bot-real-beta, and ambiguous null-botId review-bot must remain 3 separate rows'
      )
      const alphaSummary = distinctSameNameDetail.botSummaries!.find((b) => b.botId === 'bot-real-alpha')
      const betaSummary = distinctSameNameDetail.botSummaries!.find((b) => b.botId === 'bot-real-beta')
      const nullSummary = distinctSameNameDetail.botSummaries!.find((b) => b.botId === null)
      assert.ok(alphaSummary && betaSummary && nullSummary)
      assert.equal(alphaSummary!.botKey, 'bot:bot-real-alpha')
      assert.equal(alphaSummary!.totalInputTokens, 60_000)
      assert.deepEqual(alphaSummary!.nodeIds, ['revA:1'])
      assert.equal(betaSummary!.botKey, 'bot:bot-real-beta')
      assert.equal(betaSummary!.totalInputTokens, 30_000)
      assert.deepEqual(betaSummary!.nodeIds, ['revB:1'])
      assert.equal(nullSummary!.botKey, 'name:review-bot')
      assert.equal(nullSummary!.totalInputTokens, 20_000)
      assert.deepEqual(nullSummary!.nodeIds, ['revNull:1'])
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-49 (AC-01, AC-02 & AC-03): shared parent Bot session across completed and running TaskIDs deduplicates Token/calls to deterministic primary owner and prevents PR/item/summary bleed', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const nowMs = 1_700_700_000_000
      const bots = [
        { id: 'bot-lead', name: 'lead-bot', paused: false },
        { id: 'bot-dev', name: 'dev-bot', paused: false }
      ]

      // 1. Validate foreign task key helper precision (catches foreign REQ-40/REQ-43/bracketed IDs, ignores UTF-8/SHA-256 and self references)
      assert.equal(hasForeignTaskReferenceOnly('审批 PROJ-REQ-43 PR #14', 'PROJ-REQ-42'), true)
      assert.equal(hasForeignTaskReferenceOnly('REQ-40 已合并结案', 'PROJ-REQ-42'), true)
      assert.equal(hasForeignTaskReferenceOnly('[OTHER-99] 历史结案', 'PROJ-REQ-42'), true)
      assert.equal(hasForeignTaskReferenceOnly('采用 UTF-8 与 SHA-256 原子校验', 'PROJ-REQ-42'), false)
      assert.equal(hasForeignTaskReferenceOnly('继 REQ-40 之后推进 [PROJ-REQ-42]', 'PROJ-REQ-42'), false)

      // 2. Build realistic multi-task shared parent coordinator session `chat-lead-351`:
      //    - Completed item #351 (`PROJ-REQ-44`) closed in `chat-lead-351` with PR #14 + closeNote mentioning `PROJ-REQ-40` PR #12
      //    - Chat metadata (`title` & `lastSaid`) still carries `PROJ-REQ-43` / `PROJ-REQ-40` PR #12
      //    - Two running child workers spawned from `chat-lead-351`:
      //      a) `PROJ-REQ-42` with its own worker dispatch `ctx-req42-worker` and own Draft PR #15
      //      b) `PROJ-REQ-45` freshly started without any worker bill yet
      const closedItem351 = makeRawItem({
        uid: 'uid-lead-351',
        number: 351,
        status: 'done',
        title: '[PROJ-REQ-44] 审批 PROJ-REQ-43 PR #14 归档结案',
        chat: {
          id: 'chat-lead-351',
          kind: 'chat',
          title: '[PROJ-REQ-44] 协调总管会话'
        },
        closeNote: '已完成 PROJ-REQ-40 (https://github.com/example/repo/pull/12) 与 PR #14 合并结案。',
        links: [
          {
            kind: 'pr',
            pr: {
              number: 14,
              url: 'https://github.com/example/repo/pull/14',
              state: 'merged'
            }
          }
        ],
        createdAt: nowMs - 180_000,
        updatedAt: nowMs - 60_000,
        closedAt: nowMs - 60_000
      })

      const chatsByBotId = new Map([
        [
          'bot-lead',
          [
            {
              id: 'chat-lead-351',
              title: '[PROJ-REQ-44] 协调总管会话',
              home: false,
              closed: false,
              lastAsked: '请审批 PROJ-REQ-43 PR #14',
              lastSaid: 'PROJ-REQ-40 已合并结案，详见 https://github.com/example/repo/pull/12',
              lastActivityAt: nowMs - 5_000
            }
          ]
        ]
      ])

      const worktrees = [
        {
          workspaceKind: 'git',
          worktreeId: 'wt-proj-req-42',
          hostId: 'local',
          bot: 'lead-bot',
          botHome: false,
          branch: 'refs/heads/dev-bot/task-proj-req-42',
          isArchived: false,
          linkedItems: [
            {
              provider: 'github',
              type: 'pr',
              number: 15,
              label: 'PR #15',
              url: 'https://github.com/example/repo/pull/15'
            }
          ],
          agents: [
            {
              paneKey: 'structured-agent-session-worker-42:pane',
              parentPaneKey: 'structured-agent-session-chat-lead-351:pane',
              state: 'working',
              agentType: 'antigravity',
              taskTitle: '[PROJ-REQ-42] 优化共享会话去重与防串台',
              prompt: '--dispatch-id ctx_req42_worker',
              stateStartedAt: nowMs - 20_000
            }
          ]
        },
        {
          workspaceKind: 'git',
          worktreeId: 'wt-proj-req-45',
          hostId: 'local',
          bot: 'lead-bot',
          botHome: false,
          branch: 'refs/heads/dev-bot/task-proj-req-45',
          isArchived: false,
          agents: [
            {
              paneKey: 'structured-agent-session-worker-45:pane',
              parentPaneKey: 'structured-agent-session-chat-lead-351:pane',
              state: 'working',
              agentType: 'codex',
              taskTitle: '[PROJ-REQ-45] 新启动子任务尚无账单',
              stateStartedAt: nowMs - 10_000
            }
          ]
        }
      ]

      const aggregated = aggregateDualZoneState({
        bots,
        needsYouItems: [],
        activeItems: [],
        closedItems: [{ bot: bots[0], rawItem: closedItem351 }],
        messages: [],
        worktrees,
        terminals: [],
        chatsByBotId,
        nowMs
      })

      assert.equal(aggregated.activePipelines.length, 2)
      assert.equal(aggregated.completedPipelines?.length, 1)

      const activeReq42 = aggregated.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-REQ-42')
      const activeReq45 = aggregated.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-REQ-45')
      const completedReq44 = aggregated.completedPipelines!.find(
        (p) => p.pipelineKey === 'task:PROJ-REQ-44'
      )
      assert.ok(activeReq42 && activeReq45 && completedReq44)

      // AC-01: Shared parent session deterministically elects `task:PROJ-REQ-44` (#351) as primary owner;
      // split running cards `task:PROJ-REQ-42` & `task:PROJ-REQ-45` mark the parent node as `sharedSession` + `reusedSession`.
      const primaryLeadNode = completedReq44!.relayChain.find((n) => n.chatId === 'chat-lead-351')
      const reusedLeadNode42 = activeReq42!.relayChain.find((n) => n.chatId === 'chat-lead-351')
      const reusedLeadNode45 = activeReq45!.relayChain.find((n) => n.chatId === 'chat-lead-351')
      assert.ok(primaryLeadNode && reusedLeadNode42 && reusedLeadNode45)

      assert.equal(primaryLeadNode!.sharedSession, true)
      assert.equal(Boolean(primaryLeadNode!.reusedSession), false)
      assert.equal(primaryLeadNode!.itemNumber, 351)

      assert.equal(reusedLeadNode42!.sharedSession, true)
      assert.equal(reusedLeadNode42!.reusedSession, true)
      assert.equal(reusedLeadNode42!.primaryPipelineKey, 'task:PROJ-REQ-44')
      assert.equal(reusedLeadNode42!.primaryTaskKey, 'PROJ-REQ-44')

      assert.equal(reusedLeadNode45!.sharedSession, true)
      assert.equal(reusedLeadNode45!.reusedSession, true)
      assert.equal(reusedLeadNode45!.primaryPipelineKey, 'task:PROJ-REQ-44')

      // AC-02: Zero foreign item (#351), foreign summary (REQ-40/REQ-43), or foreign PR (#12/#14) bleed on `PROJ-REQ-42`;
      // while `PROJ-REQ-42`'s own worker PR #15 and `PROJ-REQ-44`'s own PR #12/#14 are preserved on their respective cards.
      assert.equal(reusedLeadNode42!.itemNumber, null, 'reused parent node must not bind foreign item #351')
      assert.equal(reusedLeadNode42!.assignmentSummary, '优化共享会话去重与防串台')
      assert.equal(
        (reusedLeadNode42!.outputMarkdown ?? '').includes('PROJ-REQ-40'),
        false,
        'foreign lastSaid summary must not bleed into running PROJ-REQ-42'
      )
      assert.equal(
        (reusedLeadNode42!.outputMarkdown ?? '').includes('pull/12'),
        false,
        'foreign PR #12 URL in shared chat lastSaid must not bleed into PROJ-REQ-42'
      )
      assert.deepEqual(
        activeReq42!.externalLinks.map((l) => l.url),
        ['https://github.com/example/repo/pull/15'],
        'PROJ-REQ-42 card must display only its own worker PR #15 and exclude foreign PR #12/#14'
      )
      assert.deepEqual(
        reusedLeadNode42!.links.map((l) => l.url),
        ['https://github.com/example/repo/pull/15']
      )
      assert.deepEqual(
        activeReq45!.externalLinks.map((l) => l.url),
        [],
        'PROJ-REQ-45 without PR must not inherit foreign PR #12/#14'
      )
      const completedUrls = completedReq44!.externalLinks.map((l) => l.url).sort()
      assert.deepEqual(completedUrls, [
        'https://github.com/example/repo/pull/12',
        'https://github.com/example/repo/pull/14'
      ])

      // 3. AC-01 Token & Call Deduplication in `createTokenDiagnosticsEngine` (both `collectPipelineBadges` and `diagnosePipeline`):
      //    - Shared parent session `chat-lead-351`: 9 calls, 1_170_000 input (1_150_000 cacheRead), 4_100 output
      //    - Old item #351 historical dispatch `ctx-req44-old` in DB `item_links`: 2 calls, 30_000 input, 900 output
      //    - Running `PROJ-REQ-42` own worker dispatch `ctx-req42-worker`: 3 calls, 45_000 input (36_000 cacheRead), 1_500 output
      const leadNativeId = 'synthetic-claude-lead-351'
      const oldDispNativeId = 'synthetic-claude-old-351'
      const req42WorkerNativeId = 'synthetic-claude-worker-42'

      const makeClaudeStep = (
        id: string,
        tsMs: number,
        uncached: number,
        cacheRead: number,
        output: number
      ) =>
        JSON.stringify({
          timestamp: new Date(tsMs).toISOString(),
          message: {
            id,
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: uncached,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: cacheRead,
              output_tokens: output
            }
          }
        })

      // 9 calls on shared parent session `chat-lead-351`: 1st call 20k cold + 8 warm calls * (143_750 cacheRead) = 1_170_000 input, 4_100 output
      const leadSteps = [makeClaudeStep('lead-1', nowMs - 170_000, 20_000, 0, 500)]
      for (let idx = 2; idx <= 9; idx++) {
        leadSteps.push(makeClaudeStep(`lead-${idx}`, nowMs - 170_000 + idx * 1_000, 0, 143_750, 450))
      }
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${leadNativeId}.jsonl`),
        leadSteps.join('\n'),
        'utf8'
      )

      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${oldDispNativeId}.jsonl`),
        [
          makeClaudeStep('old-1', nowMs - 140_000, 10_000, 0, 400),
          makeClaudeStep('old-2', nowMs - 138_000, 0, 20_000, 500)
        ].join('\n'),
        'utf8'
      )

      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${req42WorkerNativeId}.jsonl`),
        [
          makeClaudeStep('w42-1', nowMs - 18_000, 9_000, 0, 500),
          makeClaudeStep('w42-2', nowMs - 15_000, 0, 18_000, 500),
          makeClaudeStep('w42-3', nowMs - 12_000, 0, 18_000, 500)
        ].join('\n'),
        'utf8'
      )

      const botDb = new DatabaseSync(env.botItemsDbPath)
      botDb
        .prepare(
          'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'uid-lead-351',
          351,
          'bot-lead',
          'chat-lead-351',
          '[PROJ-REQ-44] 审批 PROJ-REQ-43 PR #14 归档结案',
          'done',
          nowMs - 180_000,
          nowMs - 60_000,
          nowMs - 60_000
        )
      botDb
        .prepare('INSERT INTO item_links (item_uid, kind, ref) VALUES (?, ?, ?)')
        .run('uid-lead-351', 'dispatch', 'ctx-req44-old')
      botDb.close()

      const orchDb = new DatabaseSync(env.orchDbPath)
      const insDisp = orchDb.prepare(
        'INSERT INTO dispatch_contexts (id, assignee_orca_session_id, dispatched_at, created_at, completed_at) VALUES (?, ?, ?, ?, ?)'
      )
      insDisp.run(
        'ctx-req44-old',
        'orca_session_id:sess-old-351',
        String(nowMs - 145_000),
        String(nowMs - 145_000),
        String(nowMs - 130_000)
      )
      insDisp.run(
        'ctx_req42_worker',
        'orca_session_id:sess-worker-42',
        String(nowMs - 20_000),
        String(nowMs - 20_000),
        null
      )
      orchDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      const insSess = sessDb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      for (const [sid, nativeId] of [
        ['chat-lead-351', leadNativeId],
        ['sess-old-351', oldDispNativeId],
        ['sess-worker-42', req42WorkerNativeId]
      ] as const) {
        insSess.run(
          sid,
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: nativeId } }],
            lastTurn: { state: 'settled' }
          })
        )
      }
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => nowMs
      })

      const targetReq44 = {
        pipelineKey: completedReq44!.pipelineKey,
        taskKey: completedReq44!.taskKey,
        title: completedReq44!.title,
        isCompleted: true,
        relayChain: completedReq44!.relayChain,
        workerPods: [],
        updatedAt: completedReq44!.updatedAt
      }
      const targetReq42 = {
        pipelineKey: activeReq42!.pipelineKey,
        taskKey: activeReq42!.taskKey,
        title: activeReq42!.title,
        isCompleted: false,
        relayChain: activeReq42!.relayChain,
        workerPods: activeReq42!.workerPods,
        updatedAt: activeReq42!.updatedAt
      }
      const targetReq45 = {
        pipelineKey: activeReq45!.pipelineKey,
        taskKey: activeReq45!.taskKey,
        title: activeReq45!.title,
        isCompleted: false,
        relayChain: activeReq45!.relayChain,
        workerPods: activeReq45!.workerPods,
        updatedAt: activeReq45!.updatedAt
      }

      const pollBadges = await engine.collectPipelineBadges(
        [targetReq42, targetReq45, targetReq44],
        {}
      )
      const diagReq44 = await engine.diagnosePipeline(targetReq44)
      const diagReq42 = await engine.diagnosePipeline(targetReq42)
      const diagReq45 = await engine.diagnosePipeline(targetReq45)

      // Primary completed pipeline `PROJ-REQ-44` counts shared parent session (9 calls, 1.17M input, 4.1k output) + its own dispatch (2 calls, 30k input, 900 output) = 11 calls, 1.20M input, 5k output
      assert.equal(diagReq44.badge.llmCalls, 11)
      assert.equal(diagReq44.badge.totalInputTokens, 1_200_000)
      assert.equal(diagReq44.badge.totalOutputTokens, 5_000)
      assert.equal(diagReq44.badge.reusedSessionCount, undefined)
      assert.deepEqual(pollBadges.badgesByPipelineKey.get('task:PROJ-REQ-44'), diagReq44.badge)

      // Reused running pipeline `PROJ-REQ-42` counts ONLY its own worker `ctx-req42-worker` (3 calls, 45k input, 1.5k output) — NEVER double-counting the 1.17M / 9-call parent session or old #351 item_links!
      assert.equal(diagReq42.badge.llmCalls, 3)
      assert.equal(diagReq42.badge.totalInputTokens, 45_000)
      assert.equal(diagReq42.badge.totalOutputTokens, 1_500)
      assert.equal(diagReq42.badge.reusedSessionCount, 1)
      assert.deepEqual(diagReq42.badge.reusedPrimaryTaskKeys, ['PROJ-REQ-44'])
      assert.deepEqual(pollBadges.badgesByPipelineKey.get('task:PROJ-REQ-42'), diagReq42.badge)

      // Reused running pipeline `PROJ-REQ-45` without own worker bill yet stays at 0 calls with `reusedSessionCount = 1`
      assert.equal(diagReq45.badge.llmCalls, 0)
      assert.equal(diagReq45.badge.totalInputTokens, 0)
      assert.equal(diagReq45.badge.tone, 'unavailable')
      assert.equal(diagReq45.badge.reusedSessionCount, 1)
      assert.deepEqual(diagReq45.badge.reusedPrimaryTaskKeys, ['PROJ-REQ-44'])
      assert.deepEqual(pollBadges.badgesByPipelineKey.get('task:PROJ-REQ-45'), diagReq45.badge)

      // Order-invariance determinism check for `annotateSharedSessionsAcrossPipelines`
      const cloneA: ActivePipelineItem = JSON.parse(JSON.stringify(activeReq42))
      const cloneB: ActivePipelineItem = JSON.parse(JSON.stringify(activeReq45))
      for (const n of [...cloneA.relayChain, ...cloneB.relayChain]) {
        delete n.sharedSession
        delete n.reusedSession
        delete n.primaryPipelineKey
        delete n.primaryTaskKey
      }
      const fwd = [JSON.parse(JSON.stringify(cloneA)), JSON.parse(JSON.stringify(cloneB))]
      const rev = [JSON.parse(JSON.stringify(cloneB)), JSON.parse(JSON.stringify(cloneA))]
      annotateSharedSessionsAcrossPipelines({ items: [], activePipelines: fwd, completedPipelines: [] })
      annotateSharedSessionsAcrossPipelines({ items: [], activePipelines: rev, completedPipelines: [] })
      const fwd45 = fwd.find((p: ActivePipelineItem) => p.pipelineKey === 'task:PROJ-REQ-45')!
      const rev45 = rev.find((p: ActivePipelineItem) => p.pipelineKey === 'task:PROJ-REQ-45')!
      assert.equal(
        fwd45.relayChain.find((n: { chatId: string | null }) => n.chatId === 'chat-lead-351')?.primaryPipelineKey,
        'task:PROJ-REQ-42'
      )
      assert.equal(
        rev45.relayChain.find((n: { chatId: string | null }) => n.chatId === 'chat-lead-351')?.primaryPipelineKey,
        'task:PROJ-REQ-42'
      )

      // Cold-start cache round-trip blast-radius guard: `truncateSnapshotForCache` -> `ensureSafeInboxSnapshot` preserves shared/reused session flags
      const hydratedSnap = ensureSafeInboxSnapshot(
        truncateSnapshotForCache({
          items: aggregated.items,
          activePipelines: aggregated.activePipelines,
          completedPipelines: aggregated.completedPipelines,
          lastSyncedAt: nowMs,
          pollError: null,
          partialWarnings: [],
          pollIntervalSeconds: 15,
          notificationsEnabled: true
        })
      )
      const hydratedNode42 = hydratedSnap.activePipelines
        .find((p) => p.pipelineKey === 'task:PROJ-REQ-42')
        ?.relayChain.find((n) => n.chatId === 'chat-lead-351')
      assert.equal(hydratedNode42?.reusedSession, true)
      assert.equal(hydratedNode42?.primaryTaskKey, 'PROJ-REQ-44')
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-49 QA-Round-1 Regression (P1-1, P1-2 & P1-3): multi-item/Home time-window slicing never evaporates Token, Stage 1/2 shared parent chat never swallows or drops conflicting Stage 3 worktrees, and duplicate-pipelineKey Needs You cards + partial-poll merges stay deduplicated', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const nowMs = 1_700_800_000_000
      const bots = [
        { id: 'bot-lead', name: 'lead-bot', paused: false },
        { id: 'bot-dev', name: 'dev-bot', paused: false }
      ]

      const makeClaudeStep = (
        id: string,
        tsMs: number,
        uncached: number,
        cacheRead: number,
        output: number
      ) =>
        JSON.stringify({
          timestamp: new Date(tsMs).toISOString(),
          message: {
            id,
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: uncached,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: cacheRead,
              output_tokens: output
            }
          }
        })

      // =========================================================================
      // Part A (P1-1 ② + P1-3 Active): Shared non-Home session `chat-multi-351` hosting:
      //   1) Closed item #351 (`PROJ-REQ-44`, PR #14) during [now-300s .. now-200s]
      //   2) Active item #352 (`PROJ-REQ-42`, PR #42) during [now-120s .. open]
      //   3) Stage 3 item-less running worktree `wt-45` (`PROJ-REQ-45`, PR #45) spawned from `chat-multi-351`
      // =========================================================================
      const closed351 = makeRawItem({
        uid: 'uid-multi-351',
        number: 351,
        status: 'done',
        title: '[PROJ-REQ-44] 第一单归档结案',
        chat: { id: 'chat-multi-351', kind: 'chat', title: '[PROJ-REQ-44] 协调会话' },
        closeNote: 'PR #14 已合并',
        links: [
          {
            kind: 'pr',
            pr: { number: 14, url: 'https://github.com/example/repo/pull/14', state: 'merged' }
          }
        ],
        createdAt: nowMs - 300_000,
        updatedAt: nowMs - 200_000,
        closedAt: nowMs - 200_000
      })

      const active352 = makeRawItem({
        uid: 'uid-multi-352',
        number: 352,
        status: 'in_progress',
        title: '[PROJ-REQ-42] 第二单正在执行',
        chat: { id: 'chat-multi-351', kind: 'chat', title: '[PROJ-REQ-44] 协调会话' },
        links: [
          {
            kind: 'pr',
            pr: { number: 42, url: 'https://github.com/example/repo/pull/42', state: 'open' }
          }
        ],
        createdAt: nowMs - 120_000,
        updatedAt: nowMs - 30_000
      })

      const wt45 = {
        workspaceKind: 'git',
        worktreeId: 'wt-multi-45',
        hostId: 'local',
        bot: 'lead-bot',
        botHome: false,
        branch: 'refs/heads/dev-bot/task-proj-req-45',
        isArchived: false,
        linkedItems: [
          {
            provider: 'github',
            type: 'pr',
            number: 45,
            label: 'PR #45',
            url: 'https://github.com/example/repo/pull/45'
          }
        ],
        agents: [
          {
            paneKey: 'structured-agent-session-worker-multi-45:pane',
            parentPaneKey: 'structured-agent-session-chat-multi-351:pane',
            state: 'working',
            agentType: 'antigravity',
            taskTitle: '[PROJ-REQ-45] 第三单独立子任务',
            prompt: '--dispatch-id ctx_multi_45',
            stateStartedAt: nowMs - 20_000
          }
        ]
      }

      const chatsMulti = new Map([
        [
          'bot-lead',
          [
            {
              id: 'chat-multi-351',
              title: '[PROJ-REQ-44] 协调会话',
              home: false,
              closed: false,
              lastSaid: '历史消息 https://github.com/example/repo/pull/14',
              lastActivityAt: nowMs - 5_000
            }
          ]
        ]
      ])

      const aggMulti = aggregateDualZoneState({
        bots,
        needsYouItems: [],
        activeItems: [{ bot: bots[0], rawItem: active352 }],
        closedItems: [{ bot: bots[0], rawItem: closed351 }],
        messages: [],
        worktrees: [wt45],
        terminals: [],
        chatsByBotId: chatsMulti,
        nowMs
      })

      // P1-3 verification: `wt-45` (`PROJ-REQ-45`) MUST NOT be swallowed into `PROJ-REQ-42`!
      assert.equal(aggMulti.activePipelines.length, 2, 'REQ-42 and REQ-45 must stay 2 distinct active cards')
      assert.equal(aggMulti.completedPipelines?.length, 1, 'REQ-44 stays 1 completed card')
      const pipe42 = aggMulti.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-REQ-42')!
      const pipe45 = aggMulti.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-REQ-45')!
      const pipe44 = aggMulti.completedPipelines!.find((p) => p.pipelineKey === 'task:PROJ-REQ-44')!
      assert.ok(pipe42 && pipe45 && pipe44)
      assert.equal(pipe42.workerPods.length, 0, 'REQ-42 must not swallow REQ-45 worktree pod')
      assert.equal(pipe45.workerPods.length, 1, 'REQ-45 owns its worktree pod')
      assert.deepEqual(
        pipe42.externalLinks.map((l) => l.url),
        ['https://github.com/example/repo/pull/42'],
        'REQ-42 keeps only PR #42 without PR #45 or PR #14'
      )
      assert.deepEqual(
        pipe45.externalLinks.map((l) => l.url),
        ['https://github.com/example/repo/pull/45'],
        'REQ-45 keeps only PR #45 without PR #42 or PR #14'
      )
      assert.deepEqual(
        pipe44.externalLinks.map((l) => l.url),
        ['https://github.com/example/repo/pull/14']
      )

      // P1-1 ② verification: Both #351 (`REQ-44`) and #352 (`REQ-42`) own distinct bound items on `chat-multi-351`,
      // so NEITHER is marked `reusedSession: true`; only item-less `REQ-45` is marked `reusedSession: true`.
      const node44 = pipe44.relayChain.find((n) => n.chatId === 'chat-multi-351')!
      const node42 = pipe42.relayChain.find((n) => n.chatId === 'chat-multi-351')!
      const node45 = pipe45.relayChain.find((n) => n.chatId === 'chat-multi-351')!
      assert.equal(node44.sharedSession, true)
      assert.equal(Boolean(node44.reusedSession), false)
      assert.equal(node42.sharedSession, true)
      assert.equal(Boolean(node42.reusedSession), false, '#352 must NOT be marked reusedSession to preserve its time slice & item_links')
      assert.equal(node45.sharedSession, true)
      assert.equal(node45.reusedSession, true, 'item-less Stage 3 REQ-45 marks reusedSession against active window owner')

      // =========================================================================
      // Part B (P1-1 ①): Reused Home Chat (`isHomeChat: true`) where #351 (`PROJ-REQ-44`) closed,
      // followed by an item-less active task (`PROJ-REQ-42`) dispatched from the same Home Chat
      // =========================================================================
      const homeClosed351 = makeRawItem({
        uid: 'uid-home-361',
        number: 361,
        status: 'done',
        title: '[PROJ-REQ-44] Home 第一单已结案',
        chat: { id: 'chat-lead-home-49', kind: 'home', title: 'Home' },
        createdAt: nowMs - 300_000,
        updatedAt: nowMs - 200_000,
        closedAt: nowMs - 200_000
      })
      const wtHome42 = {
        workspaceKind: 'git',
        worktreeId: 'wt-home-42',
        hostId: 'local',
        bot: 'lead-bot',
        botHome: false,
        branch: 'refs/heads/dev-bot/task-proj-req-42',
        isArchived: false,
        agents: [
          {
            paneKey: 'structured-agent-session-worker-home-42:pane',
            parentPaneKey: 'structured-agent-session-chat-lead-home-49:pane',
            state: 'working',
            agentType: 'antigravity',
            taskTitle: '[PROJ-REQ-42] Home 结案后新派发无单据任务',
            prompt: '--dispatch-id ctx_home_42',
            stateStartedAt: nowMs - 90_000
          }
        ]
      }
      const chatsHome = new Map([
        [
          'bot-lead',
          [
            {
              id: 'chat-lead-home-49',
              title: 'Home',
              home: true,
              closed: false,
              lastActivityAt: nowMs - 10_000
            }
          ]
        ]
      ])
      const aggHome = aggregateDualZoneState({
        bots,
        needsYouItems: [],
        activeItems: [],
        closedItems: [{ bot: bots[0], rawItem: homeClosed351 }],
        messages: [],
        worktrees: [wtHome42],
        terminals: [],
        chatsByBotId: chatsHome,
        nowMs
      })
      const homePipe42 = aggHome.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-REQ-42')!
      const homePipe44 = aggHome.completedPipelines!.find((p) => p.pipelineKey === 'task:PROJ-REQ-44')!
      assert.ok(homePipe42 && homePipe44)
      const homeNode42 = homePipe42.relayChain.find((n) => n.chatId === 'chat-lead-home-49')!
      assert.equal(
        Boolean(homeNode42.reusedSession),
        false,
        'Post-close active item-less Home Chat card must own the open Home time window instead of evaporating'
      )

      // Seed SQLite + Claude bills for both Part A (`chat-multi-351`) and Part B (`chat-lead-home-49`)
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-multi-351.jsonl'),
        [
          // #351 window [now-300s .. now-200s]: 2 calls, 60k input
          makeClaudeStep('m351-1', nowMs - 280_000, 20_000, 0, 500),
          makeClaudeStep('m351-2', nowMs - 240_000, 0, 40_000, 500),
          // #352 window [now-120s .. open]: 2 calls, 50k input
          makeClaudeStep('m352-1', nowMs - 100_000, 10_000, 0, 500),
          makeClaudeStep('m352-2', nowMs - 60_000, 0, 40_000, 500)
        ].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-disp-351.jsonl'),
        [makeClaudeStep('d351-1', nowMs - 260_000, 30_000, 0, 600)].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-disp-352.jsonl'),
        [makeClaudeStep('d352-1', nowMs - 80_000, 25_000, 0, 400)].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-worker-45.jsonl'),
        [makeClaudeStep('w45-1', nowMs - 15_000, 15_000, 0, 300)].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-home-49.jsonl'),
        [
          // Home #351 closed window [now-300s .. now-200s]: 2 calls, 30k input
          makeClaudeStep('h351-1', nowMs - 280_000, 10_000, 0, 300),
          makeClaudeStep('h351-2', nowMs - 230_000, 0, 20_000, 300),
          // Home post-close active REQ-42 window [now-90s .. open]: 2 calls, 28k input
          makeClaudeStep('h42-1', nowMs - 85_000, 8_000, 0, 300),
          makeClaudeStep('h42-2', nowMs - 50_000, 0, 20_000, 300)
        ].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-home-w42.jsonl'),
        [makeClaudeStep('hw42-1', nowMs - 40_000, 12_000, 0, 200)].join('\n'),
        'utf8'
      )

      const botDb = new DatabaseSync(env.botItemsDbPath)
      const insItem = botDb.prepare(
        'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      insItem.run('uid-multi-351', 351, 'bot-lead', 'chat-multi-351', '[PROJ-REQ-44] 第一单归档结案', 'done', nowMs - 300_000, nowMs - 200_000, nowMs - 200_000)
      insItem.run('uid-multi-352', 352, 'bot-lead', 'chat-multi-351', '[PROJ-REQ-42] 第二单正在执行', 'in_progress', nowMs - 120_000, nowMs - 30_000, null)
      insItem.run('uid-home-361', 361, 'bot-lead', 'chat-lead-home-49', '[PROJ-REQ-44] Home 第一单已结案', 'done', nowMs - 300_000, nowMs - 200_000, nowMs - 200_000)
      const insLink = botDb.prepare('INSERT INTO item_links (item_uid, kind, ref) VALUES (?, ?, ?)')
      insLink.run('uid-multi-351', 'dispatch', 'ctx_multi_351_disp')
      insLink.run('uid-multi-352', 'dispatch', 'ctx_multi_352_disp')
      botDb.close()

      const orchDb = new DatabaseSync(env.orchDbPath)
      const insDisp = orchDb.prepare(
        'INSERT INTO dispatch_contexts (id, assignee_orca_session_id, dispatched_at, created_at, completed_at) VALUES (?, ?, ?, ?, ?)'
      )
      insDisp.run('ctx_multi_351_disp', 'orca_session_id:sess-disp-351', String(nowMs - 265_000), String(nowMs - 265_000), String(nowMs - 250_000))
      insDisp.run('ctx_multi_352_disp', 'orca_session_id:sess-disp-352', String(nowMs - 85_000), String(nowMs - 85_000), null)
      insDisp.run('ctx_multi_45', 'orca_session_id:sess-worker-45', String(nowMs - 20_000), String(nowMs - 20_000), null)
      insDisp.run('ctx_home_42', 'orca_session_id:sess-home-w42', String(nowMs - 90_000), String(nowMs - 90_000), null)
      orchDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      const insSess = sessDb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      for (const [sid, nativeId] of [
        ['chat-multi-351', 'synthetic-multi-351'],
        ['sess-disp-351', 'synthetic-disp-351'],
        ['sess-disp-352', 'synthetic-disp-352'],
        ['sess-worker-45', 'synthetic-worker-45'],
        ['chat-lead-home-49', 'synthetic-home-49'],
        ['sess-home-w42', 'synthetic-home-w42']
      ] as const) {
        insSess.run(
          sid,
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: nativeId } }],
            lastTurn: { state: 'settled' }
          })
        )
      }
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => nowMs
      })

      const multiTargets = [
        {
          pipelineKey: pipe44.pipelineKey,
          taskKey: pipe44.taskKey,
          title: pipe44.title,
          isCompleted: true,
          relayChain: pipe44.relayChain,
          workerPods: [],
          updatedAt: pipe44.updatedAt
        },
        {
          pipelineKey: pipe42.pipelineKey,
          taskKey: pipe42.taskKey,
          title: pipe42.title,
          isCompleted: false,
          relayChain: pipe42.relayChain,
          workerPods: pipe42.workerPods,
          updatedAt: pipe42.updatedAt
        },
        {
          pipelineKey: pipe45.pipelineKey,
          taskKey: pipe45.taskKey,
          title: pipe45.title,
          isCompleted: false,
          relayChain: pipe45.relayChain,
          workerPods: pipe45.workerPods,
          updatedAt: pipe45.updatedAt
        }
      ]
      const multiBadges = await engine.collectPipelineBadges(multiTargets, {})
      // #351 (`PROJ-REQ-44`): 2 parent slice calls (60k) + 1 item_links dispatch (30k) = 3 calls, 90k input
      assert.equal(multiBadges.badgesByPipelineKey.get('task:PROJ-REQ-44')?.llmCalls, 3)
      assert.equal(multiBadges.badgesByPipelineKey.get('task:PROJ-REQ-44')?.totalInputTokens, 90_000)
      // #352 (`PROJ-REQ-42`): 2 parent slice calls (50k) + 1 item_links dispatch (25k) = 3 calls, 75k input (ZERO evaporation!)
      assert.equal(multiBadges.badgesByPipelineKey.get('task:PROJ-REQ-42')?.llmCalls, 3)
      assert.equal(multiBadges.badgesByPipelineKey.get('task:PROJ-REQ-42')?.totalInputTokens, 75_000)
      // Stage 3 `PROJ-REQ-45`: 1 worker call (15k), zero parent double-count
      assert.equal(multiBadges.badgesByPipelineKey.get('task:PROJ-REQ-45')?.llmCalls, 1)
      assert.equal(multiBadges.badgesByPipelineKey.get('task:PROJ-REQ-45')?.totalInputTokens, 15_000)

      const homeTargets = [
        {
          pipelineKey: homePipe44.pipelineKey,
          taskKey: homePipe44.taskKey,
          title: homePipe44.title,
          isCompleted: true,
          relayChain: homePipe44.relayChain,
          homeChatIds: new Set(['chat-lead-home-49']),
          workerPods: [],
          updatedAt: homePipe44.updatedAt
        },
        {
          pipelineKey: homePipe42.pipelineKey,
          taskKey: homePipe42.taskKey,
          title: homePipe42.title,
          isCompleted: false,
          relayChain: homePipe42.relayChain,
          homeChatIds: new Set(['chat-lead-home-49']),
          workerPods: homePipe42.workerPods,
          updatedAt: homePipe42.updatedAt
        }
      ]
      const homeBadges = await engine.collectPipelineBadges(homeTargets, {})
      // Closed Home #351: 2 pre-close calls (30k)
      assert.equal(homeBadges.badgesByPipelineKey.get('task:PROJ-REQ-44')?.llmCalls, 2)
      assert.equal(homeBadges.badgesByPipelineKey.get('task:PROJ-REQ-44')?.totalInputTokens, 30_000)
      // Post-close item-less Home `PROJ-REQ-42`: 2 post-close Home calls (28k) + 1 worker call (12k) = 3 calls, 40k input (ZERO evaporation!)
      assert.equal(homeBadges.badgesByPipelineKey.get('task:PROJ-REQ-42')?.llmCalls, 3)
      assert.equal(homeBadges.badgesByPipelineKey.get('task:PROJ-REQ-42')?.totalInputTokens, 40_000)

      // =========================================================================
      // Part C (P1-2 + P1-3 Upper):
      //   1) Two `Needs You` cards sharing the SAME `taskKey` (`PROJ-REQ-42`) and SAME parent session `chat-multi-351`
      //   2) Plus a concurrent conflicting Stage 3 running worktree `wt-46` (`PROJ-REQ-46` + PR #46) on `chat-multi-351`
      //   3) Plus idempotent re-annotation after partial-poll preserved pipeline merge
      // =========================================================================
      const needsItemA = mapRawItemToInboxItem(
        makeRawItem({
          uid: 'uid-needs-42a',
          number: 421,
          status: 'needs_you',
          title: '[PROJ-REQ-42] 待拍板问题 A',
          chat: { id: 'chat-multi-351', kind: 'chat', title: '[PROJ-REQ-42] 拍板会话' },
          updatedAt: nowMs - 25_000
        }),
        bots[0],
        undefined,
        nowMs
      )!
      const needsItemB = mapRawItemToInboxItem(
        makeRawItem({
          uid: 'uid-needs-42b',
          number: 422,
          status: 'needs_you',
          title: '[PROJ-REQ-42] 待拍板问题 B',
          chat: { id: 'chat-multi-351', kind: 'chat', title: '[PROJ-REQ-42] 拍板会话' },
          updatedAt: nowMs - 15_000
        }),
        bots[0],
        undefined,
        nowMs
      )!
      const wt46 = {
        workspaceKind: 'git',
        worktreeId: 'wt-upper-46',
        hostId: 'local',
        bot: 'lead-bot',
        botHome: false,
        branch: 'refs/heads/dev-bot/task-proj-req-46',
        isArchived: false,
        linkedItems: [
          {
            provider: 'github',
            type: 'pr',
            number: 46,
            label: 'PR #46',
            url: 'https://github.com/example/repo/pull/46'
          }
        ],
        agents: [
          {
            paneKey: 'structured-agent-session-worker-upper-46:pane',
            parentPaneKey: 'structured-agent-session-chat-multi-351:pane',
            state: 'working',
            agentType: 'codex',
            taskTitle: '[PROJ-REQ-46] 与待拍板共享父会话的独立运行任务',
            stateStartedAt: nowMs - 10_000
          }
        ]
      }

      const aggUpper = aggregateDualZoneState({
        bots,
        needsYouItems: [needsItemA, needsItemB],
        activeItems: [],
        closedItems: [],
        messages: [],
        worktrees: [wt46],
        terminals: [],
        chatsByBotId: chatsMulti,
        nowMs
      })

      // P1-3 Upper verification: `wt-46` (`PROJ-REQ-46`) MUST NOT be dropped by `upperOccupiedChatIds`!
      assert.equal(aggUpper.items.length, 2)
      assert.equal(aggUpper.activePipelines.length, 1, 'Conflicting taskKey worktree REQ-46 must remain visible in Active Zone')
      assert.equal(aggUpper.activePipelines[0].pipelineKey, 'task:PROJ-REQ-46')
      assert.deepEqual(
        aggUpper.activePipelines[0].externalLinks.map((l) => l.url),
        ['https://github.com/example/repo/pull/46']
      )

      // P1-2 verification: Same-cluster `Needs You` cards receive disambiguated `pipelineKey`s and per-card `reusedSession` flags without node-index corruption
      const cardA = aggUpper.items.find((it) => it.uid === 'uid-needs-42a')!
      const cardB = aggUpper.items.find((it) => it.uid === 'uid-needs-42b')!
      assert.notEqual(cardA.pipelineKey, cardB.pipelineKey, 'Duplicate Needs You pipelineKeys must be disambiguated')
      assert.equal(cardA.pipelineKey, 'task:PROJ-REQ-42')
      assert.equal(cardB.pipelineKey, 'task:PROJ-REQ-42:item:uid-needs-42b')

      const cardANode = cardA.relayChain!.find((n) => n.chatId === 'chat-multi-351')!
      const cardBNode = cardB.relayChain!.find((n) => n.chatId === 'chat-multi-351')!
      assert.equal(cardANode.sharedSession, true)
      assert.equal(Boolean(cardANode.reusedSession), false, 'Primary Needs You card counts the session once')
      assert.equal(cardBNode.sharedSession, true)
      assert.equal(cardBNode.reusedSession, true, '2nd Needs You card in same cluster marks reusedSession')
      assert.equal(cardB.relayChain!.length, 2, 'No cross-card nodeIndices corruption')

      const upperTargets = aggUpper.items.map((it) => ({
        pipelineKey: it.pipelineKey ?? `needs:${it.uid}`,
        taskKey: it.taskKey ?? null,
        title: it.title,
        isCompleted: false,
        relayChain: it.relayChain ?? [],
        workerPods: it.workerPods ?? [],
        updatedAt: it.updatedAt
      }))
      const upperBadges = await engine.collectPipelineBadges(upperTargets, {})
      assert.ok((upperBadges.badgesByPipelineKey.get(cardA.pipelineKey!)?.llmCalls ?? 0) > 0)
      assert.equal(
        upperBadges.badgesByPipelineKey.get(cardB.pipelineKey!)?.llmCalls,
        0,
        '2nd Needs You card badge must stay 0 (never overwritten by 1st card badge)'
      )
      assert.equal(upperBadges.badgesByPipelineKey.get(cardB.pipelineKey!)?.reusedSessionCount, 1)

      // Partial-poll preserved pipeline merge re-annotation check:
      // Merging a preserved pipeline that shares `chat-multi-351` without prior flags and re-running `annotateSharedSessionsAcrossPipelines` is idempotent & deduplicates cleanly.
      const preservedUnflagged: ActivePipelineItem = {
        ...aggUpper.activePipelines[0],
        pipelineKey: 'task:PROJ-REQ-99',
        taskKey: 'PROJ-REQ-99',
        currentBotId: 'bot-dev',
        relayChain: aggUpper.activePipelines[0].relayChain.map((n) => ({
          ...n,
          sharedSession: undefined,
          reusedSession: undefined,
          primaryPipelineKey: undefined,
          primaryTaskKey: undefined
        }))
      }
      const mergedActive = [...aggUpper.activePipelines, preservedUnflagged]
      annotateSharedSessionsAcrossPipelines({
        items: aggUpper.items,
        activePipelines: mergedActive,
        completedPipelines: []
      })
      const preservedAfter = mergedActive.find((p) => p.pipelineKey === 'task:PROJ-REQ-99')!
      assert.equal(
        preservedAfter.relayChain.find((n) => n.chatId === 'chat-multi-351')?.reusedSession,
        true,
        'Preserved partial-poll pipeline sharing parent chat must be annotated reusedSession on merge'
      )
      assert.equal(
        aggUpper.items.find((it) => it.uid === 'uid-needs-42b')?.pipelineKey,
        'task:PROJ-REQ-42:item:uid-needs-42b',
        'Idempotent re-annotation must not stack duplicate :item:<uid>:item:<uid> suffixes'
      )
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-49 QA-Round-2 Regression: item-less Stage 3 card matching chat title never steals bound item window/item_links or binds stale closed DB items, and untagged dual Needs You cards preserve per-card item binding and time-window slices', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const nowMs = 1_766_600_000_000
      const eightDaysMs = 8 * 24 * 60 * 60 * 1_000
      const twoDaysMs = 2 * 24 * 60 * 60 * 1_000
      const bots = [{ id: 'bot-lead', name: 'lead-bot', paused: false }]

      const makeClaudeStep = (
        id: string,
        tsMs: number,
        uncached: number,
        cacheRead: number,
        output: number
      ) =>
        JSON.stringify({
          timestamp: new Date(tsMs).toISOString(),
          message: {
            id,
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: uncached,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: cacheRead,
              output_tokens: output
            }
          }
        })

      // =========================================================================
      // Blocker 1A (Exact QA Round 2 reproduction):
      // `chat-351` (title `[PROJ-REQ-44] 历史协调会话`) hosts:
      //   - Item-less Stage 3 running worktree `wt-44` (`PROJ-REQ-44`, matching chat title!)
      //   - Active bound item `#352 [PROJ-REQ-42]` (today parent session 50k + `item_links` `ctx_352` 25k = 75k)
      //   - Plus an 8-day-old `done #351 [PROJ-REQ-44]` (11k) that slid off the 7d/Top20 panel but remains in `bot-items.sqlite`
      // =========================================================================
      const active352 = makeRawItem({
        uid: 'uid-r2-352',
        number: 352,
        status: 'in_progress',
        title: '[PROJ-REQ-42] 今日活跃绑定任务',
        chat: { id: 'chat-r2-351', kind: 'chat', title: '[PROJ-REQ-44] 历史协调会话' },
        createdAt: nowMs - 120_000,
        updatedAt: nowMs - 20_000
      })
      const wt44 = {
        workspaceKind: 'git',
        worktreeId: 'wt-r2-44',
        hostId: 'local',
        bot: 'lead-bot',
        botHome: false,
        branch: 'refs/heads/dev-bot/task-proj-req-44',
        isArchived: false,
        agents: [
          {
            paneKey: 'structured-agent-session-worker-r2-44:pane',
            parentPaneKey: 'structured-agent-session-chat-r2-351:pane',
            state: 'working',
            agentType: 'codex',
            taskTitle: '[PROJ-REQ-44] 同会话无单据 Stage 3 卡片',
            stateStartedAt: nowMs - 30_000
          }
        ]
      }
      const chats351 = new Map([
        [
          'bot-lead',
          [
            {
              id: 'chat-r2-351',
              title: '[PROJ-REQ-44] 历史协调会话',
              home: false,
              closed: false,
              lastActivityAt: nowMs - 10_000
            }
          ]
        ]
      ])

      const aggBlocker1 = aggregateDualZoneState({
        bots,
        needsYouItems: [],
        activeItems: [{ bot: bots[0], rawItem: active352 }],
        closedItems: [],
        messages: [],
        worktrees: [wt44],
        terminals: [],
        chatsByBotId: chats351,
        nowMs
      })

      const pipe42 = aggBlocker1.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-REQ-42')!
      const pipe44 = aggBlocker1.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-REQ-44')!
      assert.ok(pipe42 && pipe44)

      const node352 = pipe42.relayChain.find((n) => n.chatId === 'chat-r2-351')!
      const nodeWt44 = pipe44.relayChain.find((n) => n.chatId === 'chat-r2-351')!
      assert.equal(node352.itemNumber, 352)
      assert.equal(
        Boolean(node352.reusedSession),
        false,
        'Bound active item #352 must win over item-less title-matching Stage 3 card and NEVER be marked reusedSession'
      )
      assert.equal(nodeWt44.reusedSession, true)
      assert.equal(nodeWt44.primaryTaskKey, 'PROJ-REQ-42')

      // =========================================================================
      // Blocker 1B: Post-close active item-less Stage 3 card on a session whose older #361 (>7d)
      // slid off the panel while #362 (2d ago) closed in Completed Zone, plus standalone active
      // item-less `wt-363 [PROJ-REQ-44]` sharing `taskKey` with an 8-day-old `done #363` in DB
      // =========================================================================
      const slidOld361 = makeRawItem({
        uid: 'uid-r2-361',
        number: 361,
        status: 'done',
        title: '[PROJ-REQ-40] 八天前已滑出面板老单',
        chat: { id: 'chat-r2-postclose', kind: 'chat', title: '[PROJ-REQ-40] 复用协调会话' },
        createdAt: nowMs - eightDaysMs - 300_000,
        updatedAt: nowMs - eightDaysMs - 200_000,
        closedAt: nowMs - eightDaysMs - 200_000
      })
      const recentDone362 = makeRawItem({
        uid: 'uid-r2-362',
        number: 362,
        status: 'done',
        title: '[PROJ-REQ-41] 两天前已结案单',
        chat: { id: 'chat-r2-postclose', kind: 'chat', title: '[PROJ-REQ-40] 复用协调会话' },
        createdAt: nowMs - twoDaysMs - 300_000,
        updatedAt: nowMs - twoDaysMs - 200_000,
        closedAt: nowMs - twoDaysMs - 200_000
      })
      const wtPostClose44 = {
        workspaceKind: 'git',
        worktreeId: 'wt-r2-post44',
        hostId: 'local',
        bot: 'lead-bot',
        botHome: false,
        branch: 'refs/heads/dev-bot/task-proj-req-44',
        isArchived: false,
        agents: [
          {
            paneKey: 'structured-agent-session-worker-r2-post44:pane',
            parentPaneKey: 'structured-agent-session-chat-r2-postclose:pane',
            state: 'working',
            agentType: 'codex',
            taskTitle: '[PROJ-REQ-44] 结案后今日新启动无单据任务',
            stateStartedAt: nowMs - 60_000
          }
        ]
      }
      const aggPostClose = aggregateDualZoneState({
        bots,
        needsYouItems: [],
        activeItems: [],
        closedItems: [
          { bot: bots[0], rawItem: slidOld361 },
          { bot: bots[0], rawItem: recentDone362 }
        ],
        messages: [],
        worktrees: [wtPostClose44],
        terminals: [],
        chatsByBotId: new Map([
          [
            'bot-lead',
            [
              {
                id: 'chat-r2-postclose',
                title: '[PROJ-REQ-40] 复用协调会话',
                home: false,
                closed: false,
                lastActivityAt: nowMs - 10_000
              }
            ]
          ]
        ]),
        nowMs
      })
      const pipePost44 = aggPostClose.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-REQ-44')!
      const pipeDone41 = aggPostClose.completedPipelines!.find((p) => p.pipelineKey === 'task:PROJ-REQ-41')!
      assert.ok(pipePost44 && pipeDone41)
      assert.equal(
        Boolean(pipePost44.relayChain.find((n) => n.chatId === 'chat-r2-postclose')!.reusedSession),
        false,
        'Post-close active item-less card on multi-item sliced session must own the post-close open window'
      )

      // =========================================================================
      // Blocker 2 (Exact QA Round 2 reproduction):
      // Two untagged (`taskKey: null`) `Needs You` cards `#401` and `#402` sharing the SAME non-Home session `chat-r2-400`:
      //   - `#401`: parent window 30k + `item_links` `ctx_r2_401` 15k = 45k (even if `#401.updatedAt` refreshed after `#402.createdAt`!)
      //   - `#402`: parent window 50k
      // =========================================================================
      const needs401 = mapRawItemToInboxItem(
        makeRawItem({
          uid: 'uid-r2-401',
          number: 401,
          status: 'needs_you',
          title: '第一道无单号架构确认提问',
          chat: { id: 'chat-r2-400', kind: 'chat', title: '日常架构讨论' },
          createdAt: nowMs - 240_000,
          updatedAt: nowMs - 70_000
        }),
        bots[0],
        {
          events: [
            {
              id: 'ask-401',
              kind: 'ask',
              at: nowMs - 240_000,
              data: { ask: { context: '第一道无单号架构确认提问', questions: [] } }
            }
          ]
        },
        nowMs
      )!
      const needs402 = mapRawItemToInboxItem(
        makeRawItem({
          uid: 'uid-r2-402',
          number: 402,
          status: 'needs_you',
          title: '第二道无单号发布窗口提问',
          chat: { id: 'chat-r2-400', kind: 'chat', title: '日常架构讨论' },
          createdAt: nowMs - 100_000,
          updatedAt: nowMs - 20_000
        }),
        bots[0],
        {
          events: [
            {
              id: 'ask-402',
              kind: 'ask',
              at: nowMs - 100_000,
              data: { ask: { context: '第二道无单号发布窗口提问', questions: [] } }
            }
          ]
        },
        nowMs
      )!

      const aggBlocker2 = aggregateDualZoneState({
        bots,
        needsYouItems: [needs401, needs402],
        activeItems: [],
        closedItems: [],
        messages: [],
        worktrees: [],
        terminals: [],
        chatsByBotId: new Map([
          [
            'bot-lead',
            [
              {
                id: 'chat-r2-400',
                title: '日常架构讨论',
                home: false,
                closed: false,
                lastActivityAt: nowMs - 15_000
              }
            ]
          ]
        ]),
        nowMs
      })

      assert.equal(aggBlocker2.items.length, 2)
      const card401 = aggBlocker2.items.find((it) => it.uid === 'uid-r2-401')!
      const card402 = aggBlocker2.items.find((it) => it.uid === 'uid-r2-402')!
      assert.ok(card401 && card402)
      assert.notEqual(card401.pipelineKey, card402.pipelineKey)

      const node401 = card401.relayChain!.find((n) => n.chatId === 'chat-r2-400')!
      const node402 = card402.relayChain!.find((n) => n.chatId === 'chat-r2-400')!
      assert.equal(node401.itemNumber, 401, '#401 card node must bind item #401 instead of being overwritten by #402')
      assert.equal(node402.itemNumber, 402, '#402 card node must bind item #402')
      assert.equal(Boolean(node401.reusedSession), false, '#401 must own its own time-window slice & item_links')
      assert.equal(Boolean(node402.reusedSession), false, '#402 must own its own time-window slice & item_links')

      // =========================================================================
      // Seed SQLite + Claude JSONL bills for Blocker 1A, Blocker 1B & Blocker 2
      // =========================================================================
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-r2-351.jsonl'),
        [
          // 8 days ago `#351` closed window: 11k input
          makeClaudeStep('r2-351-old', nowMs - eightDaysMs - 250_000, 11_000, 0, 300),
          // Today `#352` active window: 2 calls, 50k input
          makeClaudeStep('r2-352-1', nowMs - 100_000, 15_000, 0, 400),
          makeClaudeStep('r2-352-2', nowMs - 50_000, 0, 35_000, 400)
        ].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-r2-disp352.jsonl'),
        [makeClaudeStep('r2-d352-1', nowMs - 80_000, 25_000, 0, 500)].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-r2-postclose.jsonl'),
        [
          // 8d ago `#361`: 11k
          makeClaudeStep('r2-361', nowMs - eightDaysMs - 250_000, 11_000, 0, 200),
          // 2d ago `#362`: 22k
          makeClaudeStep('r2-362', nowMs - twoDaysMs - 250_000, 22_000, 0, 300),
          // 8d ago same-taskKey `#363 [PROJ-REQ-44]` would be stale if present; today post-close `PROJ-REQ-44`: 48k
          makeClaudeStep('r2-post44-1', nowMs - 50_000, 18_000, 0, 400),
          makeClaudeStep('r2-post44-2', nowMs - 30_000, 0, 30_000, 400)
        ].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-r2-400.jsonl'),
        [
          // `#401` window [now-240s .. now-100s): 2 calls, 30k input
          makeClaudeStep('r2-401-1', nowMs - 210_000, 10_000, 0, 300),
          makeClaudeStep('r2-401-2', nowMs - 170_000, 0, 20_000, 300),
          // `#402` window [now-100s .. open]: 2 calls, 50k input
          makeClaudeStep('r2-402-1', nowMs - 85_000, 15_000, 0, 400),
          makeClaudeStep('r2-402-2', nowMs - 45_000, 0, 35_000, 400)
        ].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-r2-disp401.jsonl'),
        [makeClaudeStep('r2-d401-1', nowMs - 190_000, 15_000, 0, 300)].join('\n'),
        'utf8'
      )

      const botDb = new DatabaseSync(env.botItemsDbPath)
      const insItem = botDb.prepare(
        'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      // Blocker 1A DB rows: 8d-old `done #351 [PROJ-REQ-44]` + today `in_progress #352 [PROJ-REQ-42]`
      insItem.run(
        'uid-r2-351',
        351,
        'bot-lead',
        'chat-r2-351',
        '[PROJ-REQ-44] 八天前已结案首单',
        'done',
        nowMs - eightDaysMs - 300_000,
        nowMs - eightDaysMs - 200_000,
        nowMs - eightDaysMs - 200_000
      )
      insItem.run(
        'uid-r2-352',
        352,
        'bot-lead',
        'chat-r2-351',
        '[PROJ-REQ-42] 今日活跃绑定任务',
        'in_progress',
        nowMs - 120_000,
        nowMs - 20_000,
        null
      )
      // Blocker 1B DB rows: includes an 8d-old `done #361 [PROJ-REQ-44]` sharing `PROJ-REQ-44` with today's item-less `wtPostClose44`!
      insItem.run(
        'uid-r2-361',
        361,
        'bot-lead',
        'chat-r2-postclose',
        '[PROJ-REQ-44] 八天前同单号已结案老单',
        'done',
        nowMs - eightDaysMs - 300_000,
        nowMs - eightDaysMs - 200_000,
        nowMs - eightDaysMs - 200_000
      )
      insItem.run(
        'uid-r2-362',
        362,
        'bot-lead',
        'chat-r2-postclose',
        '[PROJ-REQ-41] 两天前已结案单',
        'done',
        nowMs - twoDaysMs - 300_000,
        nowMs - twoDaysMs - 200_000,
        nowMs - twoDaysMs - 200_000
      )
      // Blocker 2 DB rows: two untagged `needs_you` items `#401` and `#402`
      insItem.run(
        'uid-r2-401',
        401,
        'bot-lead',
        'chat-r2-400',
        '第一道无单号架构确认提问',
        'needs_you',
        nowMs - 240_000,
        nowMs - 70_000,
        null
      )
      insItem.run(
        'uid-r2-402',
        402,
        'bot-lead',
        'chat-r2-400',
        '第二道无单号发布窗口提问',
        'needs_you',
        nowMs - 100_000,
        nowMs - 20_000,
        null
      )

      const insLink = botDb.prepare('INSERT INTO item_links (item_uid, kind, ref) VALUES (?, ?, ?)')
      insLink.run('uid-r2-352', 'dispatch', 'ctx_r2_352')
      insLink.run('uid-r2-401', 'dispatch', 'ctx_r2_401')
      botDb.close()

      const orchDb = new DatabaseSync(env.orchDbPath)
      const insDisp = orchDb.prepare(
        'INSERT INTO dispatch_contexts (id, assignee_orca_session_id, dispatched_at, created_at, completed_at) VALUES (?, ?, ?, ?, ?)'
      )
      insDisp.run(
        'ctx_r2_352',
        'orca_session_id:sess-r2-disp352',
        String(nowMs - 90_000),
        String(nowMs - 90_000),
        null
      )
      insDisp.run(
        'ctx_r2_401',
        'orca_session_id:sess-r2-disp401',
        String(nowMs - 200_000),
        String(nowMs - 200_000),
        String(nowMs - 180_000)
      )
      orchDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      const insSess = sessDb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      for (const [sid, nativeId] of [
        ['chat-r2-351', 'synthetic-r2-351'],
        ['sess-r2-disp352', 'synthetic-r2-disp352'],
        ['chat-r2-postclose', 'synthetic-r2-postclose'],
        ['chat-r2-400', 'synthetic-r2-400'],
        ['sess-r2-disp401', 'synthetic-r2-disp401']
      ] as const) {
        insSess.run(
          sid,
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: nativeId } }],
            lastTurn: { state: 'settled' }
          })
        )
      }
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => nowMs
      })

      // Verify Blocker 1A: `REQ-42` = 75k (50k today parent + 25k ctx_r2_352), `REQ-44` = 0 (reusedSessionCount=1, never stale 11k!)
      const b1Targets = [pipe42, pipe44].map((p) => ({
        pipelineKey: p.pipelineKey,
        taskKey: p.taskKey,
        title: p.title,
        isCompleted: false,
        relayChain: p.relayChain,
        workerPods: p.workerPods,
        updatedAt: p.updatedAt
      }))
      const b1Badges = await engine.collectPipelineBadges(b1Targets, {})
      assert.equal(b1Badges.badgesByPipelineKey.get('task:PROJ-REQ-42')?.totalInputTokens, 75_000)
      assert.equal(b1Badges.badgesByPipelineKey.get('task:PROJ-REQ-42')?.llmCalls, 3)
      assert.equal(b1Badges.badgesByPipelineKey.get('task:PROJ-REQ-44')?.totalInputTokens, 0)
      assert.equal(b1Badges.badgesByPipelineKey.get('task:PROJ-REQ-44')?.reusedSessionCount, 1)
      const diagB1_42 = await engine.diagnosePipeline(b1Targets[0])
      assert.deepEqual(diagB1_42.badge, b1Badges.badgesByPipelineKey.get('task:PROJ-REQ-42'))

      // Verify Blocker 1B: `pipeDone41` (`#362`) = 22k, and active item-less `pipePost44` (`PROJ-REQ-44`)
      // NEVER binds the 8d-old stale `done #361 [PROJ-REQ-44]` (11k) via `matchingTaskRows` — it counts today's 48k!
      const b1bTargets = [
        {
          pipelineKey: pipeDone41.pipelineKey,
          taskKey: pipeDone41.taskKey,
          title: pipeDone41.title,
          isCompleted: true,
          relayChain: pipeDone41.relayChain,
          workerPods: [],
          updatedAt: pipeDone41.updatedAt
        },
        {
          pipelineKey: pipePost44.pipelineKey,
          taskKey: pipePost44.taskKey,
          title: pipePost44.title,
          isCompleted: false,
          relayChain: pipePost44.relayChain,
          workerPods: pipePost44.workerPods,
          updatedAt: pipePostCloseUpdatedAt(pipePost44)
        }
      ]
      function pipePostCloseUpdatedAt(p: ActivePipelineItem): number {
        return p.updatedAt
      }
      const b1bBadges = await engine.collectPipelineBadges(b1bTargets, {})
      assert.equal(b1bBadges.badgesByPipelineKey.get('task:PROJ-REQ-41')?.totalInputTokens, 22_000)
      assert.equal(
        b1bBadges.badgesByPipelineKey.get('task:PROJ-REQ-44')?.totalInputTokens,
        48_000,
        'Active item-less node must reject stale closed matchingTaskRows (#361 11k) and capture today open window (48k)'
      )

      // Verify Blocker 2: `#401` = 45k (30k parent slice + 15k item_links `ctx_r2_401`), `#402` = 50k (parent slice), ZERO overlap & ZERO evaporation!
      const b2Targets = [card401, card402].map((it) => ({
        pipelineKey: it.pipelineKey!,
        taskKey: it.taskKey ?? null,
        title: it.title,
        isCompleted: false,
        relayChain: it.relayChain ?? [],
        workerPods: it.workerPods ?? [],
        updatedAt: it.updatedAt
      }))
      const b2Badges = await engine.collectPipelineBadges(b2Targets, {})
      assert.equal(b2Badges.badgesByPipelineKey.get(card401.pipelineKey!)?.totalInputTokens, 45_000)
      assert.equal(b2Badges.badgesByPipelineKey.get(card401.pipelineKey!)?.llmCalls, 3)
      assert.equal(b2Badges.badgesByPipelineKey.get(card402.pipelineKey!)?.totalInputTokens, 50_000)
      assert.equal(b2Badges.badgesByPipelineKey.get(card402.pipelineKey!)?.llmCalls, 2)
      const diag401 = await engine.diagnosePipeline(b2Targets[0])
      const diag402 = await engine.diagnosePipeline(b2Targets[1])
      assert.deepEqual(diag401.badge, b2Badges.badgesByPipelineKey.get(card401.pipelineKey!))
      assert.deepEqual(diag402.badge, b2Badges.badgesByPipelineKey.get(card402.pipelineKey!))
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-55 (AC-01, AC-02 & AC-03): unified in-memory and SQLite shared-session slice truth prevents chat-title fallback evaporation, reused-card independent item_links evaporation, and post-close slid-out SQLite item evaporation', async () => {
    const env = await createSyntheticOrcaEnv()
    try {
      const nowMs = 1_701_200_000_000
      const twoDaysMs = 2 * 24 * 60 * 60 * 1000
      const eightDaysMs = 8 * 24 * 60 * 60 * 1000
      const bots = [
        { id: 'bot-lead', name: 'lead-bot', paused: false },
        { id: 'bot-dev', name: 'dev-bot', paused: false }
      ]

      const makeClaudeStep = (
        id: string,
        tsMs: number,
        uncached: number,
        cacheRead: number,
        output: number
      ) =>
        JSON.stringify({
          timestamp: new Date(tsMs).toISOString(),
          message: {
            id,
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: uncached,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: cacheRead,
              output_tokens: output
            }
          }
        })

      // =========================================================================
      // AC-01a: Non-Home `chat-a` carries `[PROJ-REQ-10]` in `chat.title`, while
      // dual `Needs You` cards `#401` and `#402` have untagged `item.title`s.
      // Slice keys MUST inspect `item.title` only (never falling back to `chat.title`),
      // preserving `#401` = 45k (30k parent slice + 15k `ctx_55_401`) and
      // `#402` = 70k (50k parent slice + 20k `ctx_55_402`) without 70k evaporation.
      // =========================================================================
      const needsA401 = mapRawItemToInboxItem(
        makeRawItem({
          uid: 'uid-55-a401',
          number: 401,
          status: 'needs_you',
          title: '第一道架构决策确认（事项标题未带单号）',
          chat: { id: 'chat-55-a', kind: 'chat', title: '[PROJ-REQ-10] 协调会话' },
          createdAt: nowMs - 240_000,
          updatedAt: nowMs - 110_000
        }),
        bots[0],
        {
          events: [
            {
              id: 'ask-55-a401',
              kind: 'ask',
              at: nowMs - 240_000,
              data: { ask: { context: '请确认第一道架构决策', questions: [] } }
            }
          ]
        },
        nowMs
      )!
      const needsA402 = mapRawItemToInboxItem(
        makeRawItem({
          uid: 'uid-55-a402',
          number: 402,
          status: 'needs_you',
          title: '第二道发布窗口确认（事项标题未带单号）',
          chat: { id: 'chat-55-a', kind: 'chat', title: '[PROJ-REQ-10] 协调会话' },
          createdAt: nowMs - 100_000,
          updatedAt: nowMs - 20_000
        }),
        bots[0],
        {
          events: [
            {
              id: 'ask-55-a402',
              kind: 'ask',
              at: nowMs - 100_000,
              data: { ask: { context: '请确认第二道发布窗口', questions: [] } }
            }
          ]
        },
        nowMs
      )!

      const aggA = aggregateDualZoneState({
        bots,
        needsYouItems: [needsA401, needsA402],
        activeItems: [],
        closedItems: [],
        messages: [],
        worktrees: [],
        terminals: [],
        chatsByBotId: new Map([
          [
            'bot-lead',
            [
              {
                id: 'chat-55-a',
                title: '[PROJ-REQ-10] 协调会话',
                home: false,
                closed: false,
                lastActivityAt: nowMs - 10_000
              }
            ]
          ]
        ]),
        nowMs
      })
      const cardA401 = aggA.items.find((it) => it.uid === 'uid-55-a401')!
      const cardA402 = aggA.items.find((it) => it.uid === 'uid-55-a402')!
      assert.ok(cardA401 && cardA402)
      assert.equal(
        Boolean(cardA401.relayChain!.find((n) => n.chatId === 'chat-55-a')!.reusedSession),
        false,
        'AC-01a: #401 must own its own time-window slice'
      )
      assert.equal(
        Boolean(cardA402.relayChain!.find((n) => n.chatId === 'chat-55-a')!.reusedSession),
        false,
        'AC-01a: #402 with untagged item.title under tagged chat.title must NOT be marked reusedSession'
      )

      // AC-01b: First item `#411` explicitly carries `[PROJ-REQ-10]` in `item.title`, while follow-up
      // `#412` omits `[TASK-ID]` in `item.title` under `chat.title = "[PROJ-REQ-10] 协调会话"`
      const needsMix411 = mapRawItemToInboxItem(
        makeRawItem({
          uid: 'uid-55-m411',
          number: 411,
          status: 'needs_you',
          title: '[PROJ-REQ-10] 首单带显式单号提问',
          chat: { id: 'chat-55-mix', kind: 'chat', title: '[PROJ-REQ-10] 协调会话' },
          createdAt: nowMs - 240_000,
          updatedAt: nowMs - 110_000
        }),
        bots[0],
        undefined,
        nowMs
      )!
      const needsMix412 = mapRawItemToInboxItem(
        makeRawItem({
          uid: 'uid-55-m412',
          number: 412,
          status: 'needs_you',
          title: '次单追问未写显式单号',
          chat: { id: 'chat-55-mix', kind: 'chat', title: '[PROJ-REQ-10] 协调会话' },
          createdAt: nowMs - 100_000,
          updatedAt: nowMs - 20_000
        }),
        bots[0],
        undefined,
        nowMs
      )!
      const aggMix = aggregateDualZoneState({
        bots,
        needsYouItems: [needsMix411, needsMix412],
        activeItems: [],
        closedItems: [],
        messages: [],
        worktrees: [],
        terminals: [],
        chatsByBotId: new Map([
          [
            'bot-lead',
            [
              {
                id: 'chat-55-mix',
                title: '[PROJ-REQ-10] 协调会话',
                home: false,
                closed: false,
                lastActivityAt: nowMs - 10_000
              }
            ]
          ]
        ]),
        nowMs
      })
      const cardMix412 = aggMix.items.find((it) => it.uid === 'uid-55-m412')!
      assert.equal(
        Boolean(cardMix412.relayChain!.find((n) => n.chatId === 'chat-55-mix')!.reusedSession),
        false,
        'AC-01b: mixed tagged + untagged item.title pair yields 2 distinct slice keys matching SQLite'
      )

      // =========================================================================
      // AC-02: Both `Needs You` cards `#421` and `#422` explicitly carry `[PROJ-REQ-10]`
      // in `item.title` on `chat-b`. `#421` counts full parent session (80k) + `ctx_55_421` (15k) = 95k;
      // secondary `#422` marks `reusedSession: true` to skip parent session (80k) while preserving
      // its own independent `itemNumber: 422` `item_links` (`ctx_55_422` = 20k, `reusedSessionCount: 1`).
      // =========================================================================
      const needsB421 = mapRawItemToInboxItem(
        makeRawItem({
          uid: 'uid-55-b421',
          number: 421,
          status: 'needs_you',
          title: '[PROJ-REQ-10] 同单显式单号第一问',
          chat: { id: 'chat-55-b', kind: 'chat', title: '[PROJ-REQ-10] 协调会话' },
          createdAt: nowMs - 240_000,
          updatedAt: nowMs - 110_000
        }),
        bots[0],
        undefined,
        nowMs
      )!
      const needsB422 = mapRawItemToInboxItem(
        makeRawItem({
          uid: 'uid-55-b422',
          number: 422,
          status: 'needs_you',
          title: '[PROJ-REQ-10] 同单显式单号第二问（含独立子派发）',
          chat: { id: 'chat-55-b', kind: 'chat', title: '[PROJ-REQ-10] 协调会话' },
          createdAt: nowMs - 100_000,
          updatedAt: nowMs - 20_000
        }),
        bots[0],
        undefined,
        nowMs
      )!
      const aggB = aggregateDualZoneState({
        bots,
        needsYouItems: [needsB421, needsB422],
        activeItems: [],
        closedItems: [],
        messages: [],
        worktrees: [],
        terminals: [],
        chatsByBotId: new Map([
          [
            'bot-lead',
            [
              {
                id: 'chat-55-b',
                title: '[PROJ-REQ-10] 协调会话',
                home: false,
                closed: false,
                lastActivityAt: nowMs - 10_000
              }
            ]
          ]
        ]),
        nowMs
      })
      const cardB421 = aggB.items.find((it) => it.uid === 'uid-55-b421')!
      const cardB422 = aggB.items.find((it) => it.uid === 'uid-55-b422')!
      assert.equal(
        Boolean(cardB421.relayChain!.find((n) => n.chatId === 'chat-55-b')!.reusedSession),
        false
      )
      assert.equal(
        cardB422.relayChain!.find((n) => n.chatId === 'chat-55-b')!.reusedSession,
        true,
        'AC-02: secondary card with identical explicit [TASK-ID] in item.title marks reusedSession'
      )

      // =========================================================================
      // AC-03: Older closed `#361` slid out of in-memory `closedItems` pagination and
      // exists ONLY in `bot-items.sqlite`; in-memory `closedItems` only has recent `#362 [PROJ-REQ-41]` (22k)
      // plus today's active item-less Stage 3 `wt-c44 [PROJ-REQ-44]` (48k) and secondary `wt-c45 [PROJ-REQ-45]`.
      // `#362` stays sealed at 22k, `REQ-44` claims today's post-close open window (48k, 0 evaporation),
      // and 2nd item-less `REQ-45` stays deduplicated at 0 (`reusedSessionCount: 1`).
      // =========================================================================
      const recentDoneC362 = makeRawItem({
        uid: 'uid-55-c362',
        number: 362,
        status: 'done',
        title: '[PROJ-REQ-41] 两天前已结案近期单',
        chat: { id: 'chat-55-c', kind: 'chat', title: '[PROJ-REQ-40] 复用协调会话' },
        createdAt: nowMs - twoDaysMs - 300_000,
        updatedAt: nowMs - twoDaysMs - 200_000,
        closedAt: nowMs - twoDaysMs - 200_000
      })
      const wtC44 = {
        workspaceKind: 'git',
        worktreeId: 'wt-55-c44',
        hostId: 'local',
        bot: 'lead-bot',
        botHome: false,
        branch: 'refs/heads/dev-bot/task-proj-req-44',
        isArchived: false,
        agents: [
          {
            paneKey: 'structured-agent-session-worker-55-c44:pane',
            parentPaneKey: 'structured-agent-session-chat-55-c:pane',
            state: 'working',
            agentType: 'codex',
            taskTitle: '[PROJ-REQ-44] 结案后今日新启动无单据任务',
            stateStartedAt: nowMs - 60_000
          }
        ]
      }
      const wtC45 = {
        workspaceKind: 'git',
        worktreeId: 'wt-55-c45',
        hostId: 'local',
        bot: 'lead-bot',
        botHome: false,
        branch: 'refs/heads/dev-bot/task-proj-req-45',
        isArchived: false,
        agents: [
          {
            paneKey: 'structured-agent-session-worker-55-c45:pane',
            parentPaneKey: 'structured-agent-session-chat-55-c:pane',
            state: 'working',
            agentType: 'codex',
            taskTitle: '[PROJ-REQ-45] 同会话并发第二无单据任务',
            stateStartedAt: nowMs - 30_000
          }
        ]
      }
      const aggC = aggregateDualZoneState({
        bots,
        needsYouItems: [],
        activeItems: [],
        // NOTE: `#361` is intentionally OMITTED from `closedItems` (slid out of in-memory page, only in SQLite!)
        closedItems: [{ bot: bots[0], rawItem: recentDoneC362 }],
        messages: [],
        worktrees: [wtC44, wtC45],
        terminals: [],
        chatsByBotId: new Map([
          [
            'bot-lead',
            [
              {
                id: 'chat-55-c',
                title: '[PROJ-REQ-40] 复用协调会话',
                home: false,
                closed: false,
                lastActivityAt: nowMs - 10_000
              }
            ]
          ]
        ]),
        nowMs
      })
      const pipeC362 = aggC.completedPipelines!.find((p) => p.pipelineKey === 'task:PROJ-REQ-41')!
      const pipeC44 = aggC.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-REQ-44')!
      const pipeC45 = aggC.activePipelines.find((p) => p.pipelineKey === 'task:PROJ-REQ-45')!
      assert.ok(pipeC362 && pipeC44 && pipeC45)

      // Seed Claude JSONL bills + SQLite databases for AC-01, AC-02 & AC-03
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-55-a.jsonl'),
        [
          makeClaudeStep('a-401-1', nowMs - 210_000, 10_000, 0, 300),
          makeClaudeStep('a-401-2', nowMs - 170_000, 0, 20_000, 300),
          makeClaudeStep('a-402-1', nowMs - 85_000, 15_000, 0, 400),
          makeClaudeStep('a-402-2', nowMs - 45_000, 0, 35_000, 400)
        ].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-55-disp-a401.jsonl'),
        [makeClaudeStep('da-401', nowMs - 190_000, 15_000, 0, 300)].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-55-disp-a402.jsonl'),
        [makeClaudeStep('da-402', nowMs - 70_000, 20_000, 0, 350)].join('\n'),
        'utf8'
      )

      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-55-b.jsonl'),
        [
          makeClaudeStep('b-421-1', nowMs - 210_000, 10_000, 0, 300),
          makeClaudeStep('b-421-2', nowMs - 170_000, 0, 20_000, 300),
          makeClaudeStep('b-422-1', nowMs - 85_000, 15_000, 0, 400),
          makeClaudeStep('b-422-2', nowMs - 45_000, 0, 35_000, 400)
        ].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-55-disp-b421.jsonl'),
        [makeClaudeStep('db-421', nowMs - 190_000, 15_000, 0, 300)].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-55-disp-b422.jsonl'),
        [makeClaudeStep('db-422', nowMs - 70_000, 20_000, 0, 350)].join('\n'),
        'utf8'
      )

      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', 'synthetic-55-c.jsonl'),
        [
          makeClaudeStep('c-361', nowMs - eightDaysMs - 250_000, 11_000, 0, 200),
          makeClaudeStep('c-362', nowMs - twoDaysMs - 250_000, 22_000, 0, 300),
          makeClaudeStep('c-44-1', nowMs - 50_000, 18_000, 0, 400),
          makeClaudeStep('c-44-2', nowMs - 25_000, 0, 30_000, 400)
        ].join('\n'),
        'utf8'
      )

      const botDb = new DatabaseSync(env.botItemsDbPath)
      const insItem = botDb.prepare(
        'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      insItem.run(
        'uid-55-a401',
        401,
        'bot-lead',
        'chat-55-a',
        '第一道架构决策确认（事项标题未带单号）',
        'needs_you',
        nowMs - 240_000,
        nowMs - 110_000,
        null
      )
      insItem.run(
        'uid-55-a402',
        402,
        'bot-lead',
        'chat-55-a',
        '第二道发布窗口确认（事项标题未带单号）',
        'needs_you',
        nowMs - 100_000,
        nowMs - 20_000,
        null
      )
      insItem.run(
        'uid-55-b421',
        421,
        'bot-lead',
        'chat-55-b',
        '[PROJ-REQ-10] 同单显式单号第一问',
        'needs_you',
        nowMs - 240_000,
        nowMs - 110_000,
        null
      )
      insItem.run(
        'uid-55-b422',
        422,
        'bot-lead',
        'chat-55-b',
        '[PROJ-REQ-10] 同单显式单号第二问（含独立子派发）',
        'needs_you',
        nowMs - 100_000,
        nowMs - 20_000,
        null
      )
      // Slid-out `#361` exists ONLY in `bot-items.sqlite`!
      insItem.run(
        'uid-55-c361',
        361,
        'bot-lead',
        'chat-55-c',
        '[PROJ-REQ-40] 八天前已滑出内存分页老单',
        'done',
        nowMs - eightDaysMs - 300_000,
        nowMs - eightDaysMs - 200_000,
        nowMs - eightDaysMs - 200_000
      )
      insItem.run(
        'uid-55-c362',
        362,
        'bot-lead',
        'chat-55-c',
        '[PROJ-REQ-41] 两天前已结案近期单',
        'done',
        nowMs - twoDaysMs - 300_000,
        nowMs - twoDaysMs - 200_000,
        nowMs - twoDaysMs - 200_000
      )

      const insLink = botDb.prepare('INSERT INTO item_links (item_uid, kind, ref) VALUES (?, ?, ?)')
      insLink.run('uid-55-a401', 'dispatch', 'ctx_55_a401')
      insLink.run('uid-55-a402', 'dispatch', 'ctx_55_a402')
      insLink.run('uid-55-b421', 'dispatch', 'ctx_55_b421')
      insLink.run('uid-55-b422', 'dispatch', 'ctx_55_b422')
      botDb.close()

      const orchDb = new DatabaseSync(env.orchDbPath)
      const insDisp = orchDb.prepare(
        'INSERT INTO dispatch_contexts (id, assignee_orca_session_id, dispatched_at, created_at, completed_at) VALUES (?, ?, ?, ?, ?)'
      )
      insDisp.run('ctx_55_a401', 'orca_session_id:sess-55-da401', String(nowMs - 200_000), String(nowMs - 200_000), String(nowMs - 180_000))
      insDisp.run('ctx_55_a402', 'orca_session_id:sess-55-da402', String(nowMs - 80_000), String(nowMs - 80_000), String(nowMs - 60_000))
      insDisp.run('ctx_55_b421', 'orca_session_id:sess-55-db421', String(nowMs - 200_000), String(nowMs - 200_000), String(nowMs - 180_000))
      insDisp.run('ctx_55_b422', 'orca_session_id:sess-55-db422', String(nowMs - 80_000), String(nowMs - 80_000), String(nowMs - 60_000))
      orchDb.close()

      const sessDb = new DatabaseSync(env.sessDbPath)
      const insSess = sessDb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      for (const [sid, nativeId] of [
        ['chat-55-a', 'synthetic-55-a'],
        ['sess-55-da401', 'synthetic-55-disp-a401'],
        ['sess-55-da402', 'synthetic-55-disp-a402'],
        ['chat-55-b', 'synthetic-55-b'],
        ['sess-55-db421', 'synthetic-55-disp-b421'],
        ['sess-55-db422', 'synthetic-55-disp-b422'],
        ['chat-55-c', 'synthetic-55-c']
      ] as const) {
        insSess.run(
          sid,
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: nativeId } }],
            lastTurn: { state: 'settled' }
          })
        )
      }
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => nowMs
      })

      // Verify AC-01 Token accuracy: `#401` = 45k, `#402` = 70k (0 evaporation!)
      const targetsA = [cardA401, cardA402].map((it) => ({
        pipelineKey: it.pipelineKey!,
        taskKey: it.taskKey ?? null,
        title: it.title,
        isCompleted: false,
        relayChain: it.relayChain ?? [],
        workerPods: it.workerPods ?? [],
        updatedAt: it.updatedAt
      }))
      const badgesA = await engine.collectPipelineBadges(targetsA, {})
      assert.equal(badgesA.badgesByPipelineKey.get(cardA401.pipelineKey!)?.totalInputTokens, 45_000)
      assert.equal(badgesA.badgesByPipelineKey.get(cardA402.pipelineKey!)?.totalInputTokens, 70_000)
      assert.deepEqual(
        (await engine.diagnosePipeline(targetsA[1])).badge,
        badgesA.badgesByPipelineKey.get(cardA402.pipelineKey!)
      )

      // Verify AC-02 Token accuracy: `#421` = 95k (80k parent + 15k `ctx_55_b421`),
      // `#422` = 20k (skips 80k parent via `reusedSession: true`, preserves own `ctx_55_b422` 20k, `reusedSessionCount: 1`)
      const targetsB = [cardB421, cardB422].map((it) => ({
        pipelineKey: it.pipelineKey!,
        taskKey: it.taskKey ?? null,
        title: it.title,
        isCompleted: false,
        relayChain: it.relayChain ?? [],
        workerPods: it.workerPods ?? [],
        updatedAt: it.updatedAt
      }))
      const badgesB = await engine.collectPipelineBadges(targetsB, {})
      assert.equal(badgesB.badgesByPipelineKey.get(cardB421.pipelineKey!)?.totalInputTokens, 95_000)
      assert.equal(badgesB.badgesByPipelineKey.get(cardB422.pipelineKey!)?.totalInputTokens, 20_000)
      assert.equal(badgesB.badgesByPipelineKey.get(cardB422.pipelineKey!)?.reusedSessionCount, 1)
      const diagB422 = await engine.diagnosePipeline(targetsB[1])
      assert.deepEqual(
        diagB422.badge,
        badgesB.badgesByPipelineKey.get(cardB422.pipelineKey!)
      )
      assert.equal(
        diagB422.relayNodeSummaries?.[0]?.totalInputTokens,
        20_000,
        'AC-02 drawer relayNodeSummaries must attribute 20k independent item_links dispatch to card #422 node'
      )
      assert.equal(
        diagB422.botSummaries?.[0]?.totalInputTokens,
        20_000,
        'AC-02 drawer botSummaries must attribute 20k independent item_links dispatch to lead-bot'
      )

      // Order-invariance check when `sortInboxItems` orders newer `#422` ahead of `#421`
      const reversedBadgesB = await engine.collectPipelineBadges([targetsB[1], targetsB[0]], {})
      assert.deepEqual(
        reversedBadgesB.badgesByPipelineKey.get(cardB421.pipelineKey!),
        badgesB.badgesByPipelineKey.get(cardB421.pipelineKey!)
      )
      assert.deepEqual(
        reversedBadgesB.badgesByPipelineKey.get(cardB422.pipelineKey!),
        badgesB.badgesByPipelineKey.get(cardB422.pipelineKey!)
      )

      // Also verify cross-pipeline duplicate-itemNumber guard: cloning `#421`'s bound itemNumber onto
      // another reused card must NOT double-count `#421`'s `ctx_55_b421` (15k)!
      const clonedSameItemCard: typeof cardB422 = {
        ...cardB422,
        uid: 'uid-55-b421-dup',
        number: 421,
        pipelineKey: 'task:PROJ-REQ-10',
        relayChain: cardB421.relayChain!.map((n) => ({ ...n }))
      }
      const dupItems = [
        { ...cardB421 },
        clonedSameItemCard
      ]
      annotateSharedSessionsAcrossPipelines({
        items: dupItems,
        activePipelines: [],
        completedPipelines: []
      })
      const dupTargets = dupItems.map((it) => ({
        pipelineKey: it.pipelineKey!,
        taskKey: it.taskKey ?? null,
        title: it.title,
        isCompleted: false,
        relayChain: it.relayChain ?? [],
        workerPods: it.workerPods ?? [],
        updatedAt: it.updatedAt
      }))
      const dupBadges = await engine.collectPipelineBadges(dupTargets, {})
      assert.equal(
        dupBadges.badgesByPipelineKey.get(dupItems[1].pipelineKey!)?.totalInputTokens,
        0,
        'Reused card sharing already-claimed itemNumber 421 must not double-count 421 item_links'
      )
      assert.equal(
        (await engine.diagnosePipeline(dupTargets[1])).badge.totalInputTokens,
        0
      )

      // Verify AC-03 Token accuracy: `#362` = 22k, `REQ-44` = 48k (`reusedSessionCount` cleared),
      // `REQ-45` = 0 (`reusedSessionCount: 1`, no double-counting of 48k)
      const targetsC = [
        {
          pipelineKey: pipeC362.pipelineKey,
          taskKey: pipeC362.taskKey,
          title: pipeC362.title,
          isCompleted: true,
          relayChain: pipeC362.relayChain,
          workerPods: [],
          updatedAt: pipeC362.updatedAt
        },
        {
          pipelineKey: pipeC44.pipelineKey,
          taskKey: pipeC44.taskKey,
          title: pipeC44.title,
          isCompleted: false,
          relayChain: pipeC44.relayChain,
          workerPods: pipeC44.workerPods,
          updatedAt: pipeC44.updatedAt
        },
        {
          pipelineKey: pipeC45.pipelineKey,
          taskKey: pipeC45.taskKey,
          title: pipeC45.title,
          isCompleted: false,
          relayChain: pipeC45.relayChain,
          workerPods: pipeC45.workerPods,
          updatedAt: pipeC45.updatedAt
        }
      ]
      const badgesC = await engine.collectPipelineBadges(targetsC, {})
      assert.equal(badgesC.badgesByPipelineKey.get('task:PROJ-REQ-41')?.totalInputTokens, 22_000)
      assert.equal(
        badgesC.badgesByPipelineKey.get('task:PROJ-REQ-44')?.totalInputTokens,
        48_000,
        'AC-03: post-close active item-less REQ-44 must own today 48k open window when older #361 exists only in SQLite'
      )
      assert.equal(
        badgesC.badgesByPipelineKey.get('task:PROJ-REQ-44')?.reusedSessionCount,
        undefined
      )
      assert.equal(badgesC.badgesByPipelineKey.get('task:PROJ-REQ-45')?.totalInputTokens, 0)
      assert.equal(badgesC.badgesByPipelineKey.get('task:PROJ-REQ-45')?.reusedSessionCount, 1)
      assert.deepEqual(
        badgesC.badgesByPipelineKey.get('task:PROJ-REQ-45')?.reusedPrimaryTaskKeys,
        ['PROJ-REQ-44'],
        'Promoted post-close open-window candidate REQ-44 aligns secondary REQ-45 reusedPrimaryTaskKeys'
      )
      assert.deepEqual(
        (await engine.diagnosePipeline(targetsC[1])).badge,
        badgesC.badgesByPipelineKey.get('task:PROJ-REQ-44')
      )

      // Worker poll-path parity: `readKnownChatItemsForChats` hydrates slid-out SQLite `#361` into
      // `extraKnownChatItems` so in-memory `relayChain` node flags also clear `reusedSession` directly,
      // and cache round-trip leaves zero `undefined` own properties.
      const dbKnownForC = await engine.readKnownChatItemsForChats(['chat-55-c'])
      assert.equal(dbKnownForC.length, 2)
      const aggCWithDbKnown = aggregateDualZoneState({
        bots,
        needsYouItems: [],
        activeItems: [],
        closedItems: [{ bot: bots[0], rawItem: recentDoneC362 }],
        messages: [],
        worktrees: [wtC44, wtC45],
        terminals: [],
        chatsByBotId: new Map([
          [
            'bot-lead',
            [
              {
                id: 'chat-55-c',
                title: '[PROJ-REQ-40] 复用协调会话',
                home: false,
                closed: false,
                lastActivityAt: nowMs - 10_000
              }
            ]
          ]
        ]),
        extraKnownChatItems: dbKnownForC,
        nowMs
      })
      const hydratedC44 = aggCWithDbKnown.activePipelines.find(
        (p) => p.pipelineKey === 'task:PROJ-REQ-44'
      )!
      const hydratedC45 = aggCWithDbKnown.activePipelines.find(
        (p) => p.pipelineKey === 'task:PROJ-REQ-45'
      )!
      assert.equal(
        Boolean(hydratedC44.relayChain.find((n) => n.chatId === 'chat-55-c')?.reusedSession),
        false,
        'Worker SQLite-hydrated knownChatItems unmarks reusedSession on first post-close active item-less card'
      )
      assert.equal(
        hydratedC45.relayChain.find((n) => n.chatId === 'chat-55-c')?.reusedSession,
        true,
        'Second concurrent item-less card remains reusedSession against first open-window owner'
      )
      const roundTripSnap = ensureSafeInboxSnapshot(
        truncateSnapshotForCache({
          items: [...aggA.items, ...aggB.items],
          activePipelines: aggC.activePipelines,
          completedPipelines: aggC.completedPipelines,
          lastSyncedAt: nowMs,
          pollError: null,
          partialWarnings: [],
          pollIntervalSeconds: 15,
          notificationsEnabled: true
        })
      )
      for (const node of [
        ...roundTripSnap.items.flatMap((i) => i.relayChain ?? []),
        ...roundTripSnap.activePipelines.flatMap((p) => p.relayChain)
      ]) {
        for (const k of Object.keys(node)) {
          assert.notEqual((node as Record<string, unknown>)[k], undefined)
        }
      }
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-55 (QA-Round-1): prevents shared worktree pod, shared item_links, and follow_up_of_dispatch_id double-counting on reusedSession secondary cards', async () => {
    const env = await createSyntheticOrcaEnv()
    const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0)
    try {
      const bots = [{ id: 'bot-lead', name: 'lead-bot', paused: false }]
      const makeClaudeStep = (
        id: string,
        tsMs: number,
        uncached: number,
        cacheRead: number,
        output: number
      ) =>
        JSON.stringify({
          timestamp: new Date(tsMs).toISOString(),
          message: {
            id,
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: uncached,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: cacheRead,
              output_tokens: output
            }
          }
        })
      const chatsByBotId = new Map([
        [
          'bot-lead',
          [
            {
              id: 'chat-r1-b',
              title: '[PROJ-REQ-10] 协调会话',
              home: false,
              closed: false,
              lastActivityAt: nowMs - 10_000
            }
          ]
        ]
      ])

      // Seed bills: parent `chat-r1-b` = 80k, `ctx_421` = 15k, `ctx_422` = 20k, `ctx_shared` = 25k, `ctx_421_sub` = 10k
      await fs.mkdir(path.join(env.claudeProjectsDir, 'proj-r1'), { recursive: true })
      const writeSingleStepBill = async (file: string, id: string, ts: number, tokens: number) => {
        await fs.writeFile(
          path.join(env.claudeProjectsDir, 'proj-r1', file),
          makeClaudeStep(id, ts, tokens, 0, 300),
          'utf8'
        )
      }
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-r1', 'bill-parent-b.jsonl'),
        [
          makeClaudeStep('pb-1', nowMs - 220_000, 30_000, 0, 400),
          makeClaudeStep('pb-2', nowMs - 60_000, 0, 50_000, 400)
        ].join('\n'),
        'utf8'
      )
      await writeSingleStepBill('bill-421.jsonl', 'd-421', nowMs - 190_000, 15_000)
      await writeSingleStepBill('bill-422.jsonl', 'd-422', nowMs - 70_000, 20_000)
      await writeSingleStepBill('bill-shared.jsonl', 'd-shared', nowMs - 130_000, 25_000)
      await writeSingleStepBill('bill-421-sub.jsonl', 'd-421-sub', nowMs - 175_000, 10_000)

      const sessDb = new DatabaseSync(env.sessDbPath)
      const insSess = sessDb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      for (const [sid, nativeId] of [
        ['chat-r1-b', 'bill-parent-b'],
        ['sess-r1-421', 'bill-421'],
        ['sess-r1-422', 'bill-422'],
        ['sess-r1-shared', 'bill-shared'],
        ['sess-r1-421-sub', 'bill-421-sub']
      ] as const) {
        insSess.run(
          sid,
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: nativeId } }],
            lastTurn: { state: 'settled' }
          })
        )
      }
      sessDb.close()

      const botDb = new DatabaseSync(env.botItemsDbPath)
      const insItem = botDb.prepare(
        'INSERT INTO items (uid, number, owner_bot_id, chat_id, title, status, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
      insItem.run(
        'uid-r1-421',
        421,
        'bot-lead',
        'chat-r1-b',
        '[PROJ-REQ-10] 方案评审第一问',
        'needs_you',
        nowMs - 240_000,
        nowMs - 110_000,
        null
      )
      insItem.run(
        'uid-r1-422',
        422,
        'bot-lead',
        'chat-r1-b',
        '[PROJ-REQ-10] 风险确认第二问',
        'needs_you',
        nowMs - 100_000,
        nowMs - 20_000,
        null
      )
      const insLink = botDb.prepare('INSERT INTO item_links (item_uid, kind, ref) VALUES (?, ?, ?)')
      insLink.run('uid-r1-421', 'dispatch', 'ctx_421')
      insLink.run('uid-r1-422', 'dispatch', 'ctx_422')
      botDb.close()

      const orchDb = new DatabaseSync(env.orchDbPath)
      const insDisp = orchDb.prepare(
        'INSERT INTO dispatch_contexts (id, assignee_orca_session_id, dispatched_at, created_at, completed_at, follow_up_of_dispatch_id) VALUES (?, ?, ?, ?, ?, ?)'
      )
      insDisp.run(
        'ctx_421',
        'orca_session_id:sess-r1-421',
        String(nowMs - 200_000),
        String(nowMs - 200_000),
        String(nowMs - 180_000),
        null
      )
      insDisp.run(
        'ctx_422',
        'orca_session_id:sess-r1-422',
        String(nowMs - 80_000),
        String(nowMs - 80_000),
        String(nowMs - 60_000),
        null
      )
      insDisp.run(
        'ctx_shared',
        'orca_session_id:sess-r1-shared',
        String(nowMs - 150_000),
        String(nowMs - 150_000),
        String(nowMs - 120_000),
        null
      )
      orchDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => nowMs
      })

      // =========================================================================
      // Scenario (a1): Shared same-task Worktree pod `ctx_shared` (25k) without
      // item-specific binding -> `#421` = 120,000, `#422` = 20,000 (0 double-count)
      // =========================================================================
      const raw421 = makeRawItem({
        uid: 'uid-r1-421',
        number: 421,
        status: 'needs_you',
        title: '[PROJ-REQ-10] 方案评审第一问',
        chat: { id: 'chat-r1-b', kind: 'chat', title: '[PROJ-REQ-10] 协调会话' },
        createdAt: nowMs - 240_000,
        updatedAt: nowMs - 110_000,
        links: [{ kind: 'dispatch', ref: 'ctx_421', state: 'completed' }]
      })
      const raw422 = makeRawItem({
        uid: 'uid-r1-422',
        number: 422,
        status: 'needs_you',
        title: '[PROJ-REQ-10] 风险确认第二问',
        chat: { id: 'chat-r1-b', kind: 'chat', title: '[PROJ-REQ-10] 协调会话' },
        createdAt: nowMs - 100_000,
        updatedAt: nowMs - 20_000,
        links: [{ kind: 'dispatch', ref: 'ctx_422', state: 'completed' }]
      })
      const sharedWt = {
        workspaceKind: 'git',
        worktreeId: 'wt-r1-shared',
        hostId: 'local',
        bot: 'lead-bot',
        botHome: false,
        branch: 'refs/heads/dev-bot/task-proj-req-10',
        isArchived: false,
        agents: [
          {
            paneKey: 'structured-agent-session-sess-r1-shared:pane',
            parentPaneKey: 'structured-agent-session-chat-r1-b:pane',
            state: 'working',
            agentType: 'claude',
            dispatchId: 'ctx_shared',
            taskTitle: '[PROJ-REQ-10] 同任务共享子 Worker',
            stateStartedAt: nowMs - 150_000
          }
        ]
      }
      const makeAskDetail = (id: string, at: number) => ({
        events: [{ id, kind: 'ask', at, data: { ask: { context: '请确认', questions: [] } } }]
      })
      const aggSharedPod = aggregateDualZoneState({
        bots,
        needsYouItems: [
          mapRawItemToInboxItem(raw422, bots[0], makeAskDetail('ask-r1-422', nowMs - 100_000), nowMs)!,
          mapRawItemToInboxItem(raw421, bots[0], makeAskDetail('ask-r1-421', nowMs - 240_000), nowMs)!
        ],
        activeItems: [],
        closedItems: [],
        messages: [],
        worktrees: [sharedWt],
        terminals: [],
        chatsByBotId,
        nowMs
      })
      const cardA1_421 = aggSharedPod.items.find((it) => it.uid === 'uid-r1-421')!
      const cardA1_422 = aggSharedPod.items.find((it) => it.uid === 'uid-r1-422')!
      assert.equal(
        (cardA1_422.workerPods ?? []).some((p) => p.dispatchRef === 'ctx_shared'),
        false,
        'Scenario (a1): domain must not attach unbound shared worktree pod onto secondary reusedSession card #422'
      )

      const buildTarget = (it: typeof cardA1_421) => ({
        pipelineKey: it.pipelineKey!,
        taskKey: it.taskKey ?? null,
        title: it.title,
        isCompleted: false,
        relayChain: it.relayChain ?? [],
        workerPods: it.workerPods ?? [],
        updatedAt: it.updatedAt
      })
      const tA1_421 = buildTarget(cardA1_421)
      const tA1_422 = buildTarget(cardA1_422)

      // Also verify defense-in-depth when `ctx_shared` pod is forcefully present in `node.workerPods` & `target.workerPods` of #422
      const sharedPodObj = (cardA1_421.workerPods ?? []).find((p) => p.dispatchRef === 'ctx_shared')!
      assert.ok(sharedPodObj)
      const forcedT422 = {
        ...tA1_422,
        relayChain: tA1_422.relayChain.map((n) =>
          n.roleKind === 'bot'
            ? { ...n, workerPods: [...(n.workerPods ?? []), sharedPodObj] }
            : n
        ),
        workerPods: [...tA1_422.workerPods, sharedPodObj]
      }

      for (const candidate422 of [tA1_422, forcedT422]) {
        const fwd = await engine.collectPipelineBadges([tA1_421, candidate422], {})
        const rev = await engine.collectPipelineBadges([candidate422, tA1_421], {})
        const diag421 = await engine.diagnosePipeline(tA1_421)
        const diag422 = await engine.diagnosePipeline(candidate422)

        assert.equal(fwd.badgesByPipelineKey.get(tA1_421.pipelineKey)?.totalInputTokens, 120_000)
        assert.equal(fwd.badgesByPipelineKey.get(candidate422.pipelineKey)?.totalInputTokens, 20_000)
        assert.deepEqual(rev.badgesByPipelineKey.get(tA1_421.pipelineKey), fwd.badgesByPipelineKey.get(tA1_421.pipelineKey))
        assert.deepEqual(rev.badgesByPipelineKey.get(candidate422.pipelineKey), fwd.badgesByPipelineKey.get(candidate422.pipelineKey))
        assert.deepEqual(diag421.badge, fwd.badgesByPipelineKey.get(tA1_421.pipelineKey))
        assert.deepEqual(diag422.badge, fwd.badgesByPipelineKey.get(candidate422.pipelineKey))
        assert.equal(diag422.relayNodeSummaries?.[0]?.totalInputTokens, 20_000)
        assert.equal(diag422.botSummaries?.[0]?.totalInputTokens, 20_000)
      }

      // =========================================================================
      // Scenario (a2): Both `#421` and `#422` co-reference `ctx_shared` (25k) in
      // `item_links` (both SQLite `item_links` and CLI `rawItem.links`) ->
      // `#421` = 120,000, `#422` = 20,000 across forward, reverse & single-card diagnosePipeline
      // =========================================================================
      const botDbA2 = new DatabaseSync(env.botItemsDbPath)
      botDbA2
        .prepare('INSERT INTO item_links (item_uid, kind, ref) VALUES (?, ?, ?)')
        .run('uid-r1-421', 'dispatch', 'ctx_shared')
      botDbA2
        .prepare('INSERT INTO item_links (item_uid, kind, ref) VALUES (?, ?, ?)')
        .run('uid-r1-422', 'dispatch', 'ctx_shared')
      botDbA2.close()

      const rawA2_421 = {
        ...raw421,
        links: [
          { kind: 'dispatch', ref: 'ctx_421', state: 'completed' },
          { kind: 'dispatch', ref: 'ctx_shared', state: 'completed' }
        ]
      }
      const rawA2_422 = {
        ...raw422,
        links: [
          { kind: 'dispatch', ref: 'ctx_422', state: 'completed' },
          { kind: 'dispatch', ref: 'ctx_shared', state: 'completed' }
        ]
      }
      const aggSharedLinks = aggregateDualZoneState({
        bots,
        needsYouItems: [
          mapRawItemToInboxItem(rawA2_422, bots[0], makeAskDetail('ask-r1-422', nowMs - 100_000), nowMs)!,
          mapRawItemToInboxItem(rawA2_421, bots[0], makeAskDetail('ask-r1-421', nowMs - 240_000), nowMs)!
        ],
        activeItems: [],
        closedItems: [],
        messages: [],
        worktrees: [],
        terminals: [],
        chatsByBotId,
        nowMs
      })
      const tA2_421 = buildTarget(aggSharedLinks.items.find((it) => it.uid === 'uid-r1-421')!)
      const tA2_422 = buildTarget(aggSharedLinks.items.find((it) => it.uid === 'uid-r1-422')!)

      const fwdA2 = await engine.collectPipelineBadges([tA2_421, tA2_422], {})
      const revA2 = await engine.collectPipelineBadges([tA2_422, tA2_421], {})
      const diagA2_421 = await engine.diagnosePipeline(tA2_421)
      const diagA2_422 = await engine.diagnosePipeline(tA2_422)

      assert.equal(fwdA2.badgesByPipelineKey.get(tA2_421.pipelineKey)?.totalInputTokens, 120_000)
      assert.equal(
        fwdA2.badgesByPipelineKey.get(tA2_422.pipelineKey)?.totalInputTokens,
        20_000,
        'Scenario (a2): co-referenced shared item_links ctx_shared (25k) must be claimed solely by primary #421'
      )
      assert.deepEqual(revA2.badgesByPipelineKey.get(tA2_421.pipelineKey), fwdA2.badgesByPipelineKey.get(tA2_421.pipelineKey))
      assert.deepEqual(revA2.badgesByPipelineKey.get(tA2_422.pipelineKey), fwdA2.badgesByPipelineKey.get(tA2_422.pipelineKey))
      assert.deepEqual(diagA2_421.badge, fwdA2.badgesByPipelineKey.get(tA2_421.pipelineKey))
      assert.deepEqual(diagA2_422.badge, fwdA2.badgesByPipelineKey.get(tA2_422.pipelineKey))

      // Clean up `ctx_shared` item_links before Scenario (b)
      const botDbClean = new DatabaseSync(env.botItemsDbPath)
      botDbClean.prepare("DELETE FROM item_links WHERE ref = 'ctx_shared'").run()
      botDbClean.close()

      // =========================================================================
      // Scenario (b): `follow_up_of_dispatch_id` continuation chain
      // (b1) `ctx_422.follow_up_of_dispatch_id = 'ctx_421'`: must NEVER bidirectionally
      //      swallow across distinct `item_uid`s -> `#421` = 95,000, `#422` = 20,000
      //      (eliminating `#421=115000, #422=35000` 35k double-count)
      // (b2) Intermediate unlinked `ctx_421_sub` (10k, follow_up of `ctx_421`) with
      //      `ctx_422.follow_up_of_dispatch_id = 'ctx_421_sub'` -> `#421` owns `ctx_421_sub`
      //      (105,000) while `#422` excludes primary's follow-up family and stays 20,000
      // =========================================================================
      const orchDbB1 = new DatabaseSync(env.orchDbPath)
      orchDbB1
        .prepare("UPDATE dispatch_contexts SET follow_up_of_dispatch_id = 'ctx_421' WHERE id = 'ctx_422'")
        .run()
      orchDbB1.close()

      const aggB = aggregateDualZoneState({
        bots,
        needsYouItems: [
          mapRawItemToInboxItem(raw422, bots[0], makeAskDetail('ask-r1-422', nowMs - 100_000), nowMs)!,
          mapRawItemToInboxItem(raw421, bots[0], makeAskDetail('ask-r1-421', nowMs - 240_000), nowMs)!
        ],
        activeItems: [],
        closedItems: [],
        messages: [],
        worktrees: [],
        terminals: [],
        chatsByBotId,
        nowMs
      })
      const tB_421 = buildTarget(aggB.items.find((it) => it.uid === 'uid-r1-421')!)
      const tB_422 = buildTarget(aggB.items.find((it) => it.uid === 'uid-r1-422')!)

      const fwdB1 = await engine.collectPipelineBadges([tB_421, tB_422], {})
      const revB1 = await engine.collectPipelineBadges([tB_422, tB_421], {})
      const diagB1_421 = await engine.diagnosePipeline(tB_421)
      const diagB1_422 = await engine.diagnosePipeline(tB_422)

      assert.equal(
        fwdB1.badgesByPipelineKey.get(tB_421.pipelineKey)?.totalInputTokens,
        95_000,
        'Scenario (b1): primary #421 must not swallow ctx_422 bound to distinct uid-r1-422'
      )
      assert.equal(
        fwdB1.badgesByPipelineKey.get(tB_422.pipelineKey)?.totalInputTokens,
        20_000,
        'Scenario (b1): secondary #422 must not swallow ctx_421 bound to primary uid-r1-421'
      )
      assert.deepEqual(revB1.badgesByPipelineKey.get(tB_421.pipelineKey), fwdB1.badgesByPipelineKey.get(tB_421.pipelineKey))
      assert.deepEqual(revB1.badgesByPipelineKey.get(tB_422.pipelineKey), fwdB1.badgesByPipelineKey.get(tB_422.pipelineKey))
      assert.deepEqual(diagB1_421.badge, fwdB1.badgesByPipelineKey.get(tB_421.pipelineKey))
      assert.deepEqual(diagB1_422.badge, fwdB1.badgesByPipelineKey.get(tB_422.pipelineKey))

      const orchDbB2 = new DatabaseSync(env.orchDbPath)
      orchDbB2
        .prepare(
          'INSERT INTO dispatch_contexts (id, assignee_orca_session_id, dispatched_at, created_at, completed_at, follow_up_of_dispatch_id) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(
          'ctx_421_sub',
          'orca_session_id:sess-r1-421-sub',
          String(nowMs - 178_000),
          String(nowMs - 178_000),
          String(nowMs - 170_000),
          'ctx_421'
        )
      orchDbB2
        .prepare(
          "UPDATE dispatch_contexts SET follow_up_of_dispatch_id = 'ctx_421_sub' WHERE id = 'ctx_422'"
        )
        .run()
      orchDbB2.close()

      const fwdB2 = await engine.collectPipelineBadges([tB_421, tB_422], {})
      const revB2 = await engine.collectPipelineBadges([tB_422, tB_421], {})
      const diagB2_421 = await engine.diagnosePipeline(tB_421)
      const diagB2_422 = await engine.diagnosePipeline(tB_422)

      assert.equal(fwdB2.badgesByPipelineKey.get(tB_421.pipelineKey)?.totalInputTokens, 105_000)
      assert.equal(fwdB2.badgesByPipelineKey.get(tB_422.pipelineKey)?.totalInputTokens, 20_000)
      assert.deepEqual(revB2.badgesByPipelineKey.get(tB_421.pipelineKey), fwdB2.badgesByPipelineKey.get(tB_421.pipelineKey))
      assert.deepEqual(revB2.badgesByPipelineKey.get(tB_422.pipelineKey), fwdB2.badgesByPipelineKey.get(tB_422.pipelineKey))
      assert.deepEqual(diagB2_421.badge, fwdB2.badgesByPipelineKey.get(tB_421.pipelineKey))
      assert.deepEqual(diagB2_422.badge, fwdB2.badgesByPipelineKey.get(tB_422.pipelineKey))
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-56 (AC-1 ~ AC-4): includes itemless completed workers, interleaves DESC with Bot Items under 7d/top-20 rules, deduplicates bound/active chains, filters idle chats, and supports Token summary & diagnosis', async () => {
    const nowMs = Date.parse('2026-12-27T04:00:00.000Z')
    const bots = [
      { id: 'bot-dev', name: 'dev-bot' },
      { id: 'bot-doc', name: 'doc-bot' },
      { id: 'bot-idle', name: 'idle-bot' }
    ]
    const chatsByBotId = new Map([
      [
        'bot-dev',
        [
          { id: 'chat:chat-dev-home', title: 'Home', home: true },
          { id: 'chat:chat-dev-501', title: '[PROJ-501] Existing closed item', home: false },
          { id: 'chat:chat-dev-active', title: '[PROJ-502] Active pipeline', home: false },
          { id: 'chat:chat-dev-needs', title: '[PROJ-503] Needs decision', home: false }
        ]
      ],
      [
        'bot-doc',
        [
          { id: 'chat:chat-doc-home', title: 'Home', home: true },
          { id: 'chat:chat-doc-fast', title: 'Update plugin skills guide', home: false }
        ]
      ]
    ])

    // 1. Domain aggregation: itemless completed worktrees + worker_done messages + dedup + idle filter
    const closedItem501 = {
      bot: bots[0],
      rawItem: {
        uid: 'uid-501',
        number: 501,
        title: '[PROJ-501] Existing closed item',
        status: 'done',
        chat: { id: 'chat:chat-dev-501', title: '[PROJ-501] Existing closed item', kind: 'chat' },
        closedAt: new Date(nowMs - 60_000).toISOString(),
        updatedAt: new Date(nowMs - 60_000).toISOString(),
        links: [{ kind: 'dispatch', ref: 'dispatch:ctx_bound_501' }]
      }
    }
    const activeItem502 = {
      bot: bots[0],
      rawItem: {
        uid: 'uid-502',
        number: 502,
        title: '[PROJ-502] Active pipeline',
        status: 'in_progress',
        chat: { id: 'chat:chat-dev-active', title: '[PROJ-502] Active pipeline', kind: 'chat' },
        updatedAt: new Date(nowMs - 15_000).toISOString()
      }
    }
    const needsItem503 = {
      uid: 'uid-503',
      number: 503,
      botId: 'bot-dev',
      botName: 'dev-bot',
      chatId: 'chat-dev-needs',
      isHomeChat: false,
      title: '[PROJ-503] Needs decision',
      context: 'Please confirm scope',
      questions: [{ prompt: 'Approve?', options: [{ label: 'Yes' }, { label: 'No' }] }],
      externalLinks: [],
      version: 1,
      askEventId: 'evt-503',
      askedAt: nowMs - 20_000,
      updatedAt: nowMs - 20_000,
      taskKey: 'PROJ-503'
    }

    const agg = aggregateThreeZoneState({
      bots,
      needsYouItems: [needsItem503],
      activeItems: [activeItem502],
      closedItems: [closedItem501],
      chatsByBotId,
      nowMs,
      messages: [
        {
          id: 'msg-done-newer',
          type: 'worker_done',
          from_handle: 'structworker_w1',
          to_handle: 'run:run_doc_1',
          run_id: 'run_doc_1',
          subject: '[DOCS-101] Docs fast-track update finished',
          body: 'Updated README and skill index. PR https://github.com/example/repo/pull/88',
          created_at: new Date(nowMs - 10_000).toISOString(),
          payload: JSON.stringify({
            dispatchId: 'ctx_docs_101',
            taskId: 'task_docs_101',
            outcome: 'succeeded'
          })
        },
        // Bound to Bot Item #501 via dispatch link -> must NOT duplicate
        {
          id: 'msg-done-bound-501',
          type: 'worker_done',
          from_handle: 'structworker_w501',
          to_handle: 'run:run_501',
          subject: 'Worker finished bound item',
          body: 'Done',
          created_at: new Date(nowMs - 5_000).toISOString(),
          payload: JSON.stringify({
            dispatchId: 'ctx_bound_501',
            taskId: 'task_501',
            outcome: 'succeeded'
          })
        },
        // Matches active PROJ-502 -> must NOT appear in completed
        {
          id: 'msg-done-active-502',
          type: 'worker_done',
          from_handle: 'structworker_w502',
          to_handle: 'run:run_502',
          subject: '[PROJ-502] Sub-step finished while pipeline active',
          body: 'Step 1 done',
          created_at: new Date(nowMs - 8_000).toISOString(),
          payload: JSON.stringify({
            dispatchId: 'ctx_step_502',
            taskId: 'task_502',
            outcome: 'succeeded'
          })
        },
        // Matches needs_you PROJ-503 -> must NOT appear in completed
        {
          id: 'msg-done-needs-503',
          type: 'worker_done',
          from_handle: 'structworker_w503',
          to_handle: 'run:run_503',
          subject: '[PROJ-503] Draft ready awaiting approval',
          body: 'Waiting owner',
          created_at: new Date(nowMs - 7_000).toISOString(),
          payload: JSON.stringify({
            dispatchId: 'ctx_step_503',
            taskId: 'task_503',
            outcome: 'succeeded'
          })
        }
      ],
      worktrees: [
        // Valid itemless completed worker #1 (newer than Bot Item #501, paired with msg-done-newer)
        {
          worktreeId: 'repo-1::/tmp/ws/docs-101',
          hostId: 'local',
          bot: 'bot-doc',
          botHome: false,
          branch: 'feat/docs-101',
          status: 'inactive',
          lastActivityAt: nowMs - 10_000,
          linkedItems: [],
          agents: [
            {
              paneKey: 'structured-agent-session-sess-docs-worker-101',
              orcaSessionId: 'orca_session_id:sess-docs-worker-101',
              parentPaneKey: 'structured-agent-session-chat-doc-fast',
              state: 'done',
              agentType: 'codex',
              taskTitle: '[DOCS-101] Update plugin skills guide',
              prompt:
                'Your coordinator\'s Orca session ID is: orca_session_id:chat-doc-fast\n--dispatch-id ctx_docs_101\n=== TASK ===\nUpdate skills guide',
              stateStartedAt: nowMs - 40_000,
              updatedAt: nowMs - 10_000
            }
          ]
        },
        // Valid itemless completed worker #2 (older than Bot Item #501, spawned from Home chat without taskKey)
        {
          worktreeId: 'repo-1::/tmp/ws/trivial-cleanup',
          hostId: 'local',
          bot: 'bot-dev',
          botHome: false,
          branch: 'chore/typo-fix',
          status: 'inactive',
          lastActivityAt: nowMs - 120_000,
          linkedItems: [],
          agents: [
            {
              paneKey: 'structured-agent-session-sess-typo-worker',
              orcaSessionId: 'orca_session_id:sess-typo-worker',
              parentPaneKey: 'structured-agent-session-chat-dev-home',
              state: 'done',
              agentType: 'claude',
              taskTitle: 'Fix typo in CONTRIBUTING.md',
              stateStartedAt: nowMs - 180_000,
              updatedAt: nowMs - 120_000
            }
          ]
        },
        // Expired > 7d itemless completed worker -> must be excluded by COMPLETED_RETENTION_MS
        {
          worktreeId: 'repo-1::/tmp/ws/expired-8d',
          hostId: 'local',
          bot: 'bot-doc',
          botHome: false,
          branch: 'chore/old-docs-99',
          status: 'inactive',
          lastActivityAt: nowMs - COMPLETED_RETENTION_MS - 5_000,
          linkedItems: [],
          agents: [
            {
              paneKey: 'structured-agent-session-sess-expired',
              orcaSessionId: 'orca_session_id:sess-expired',
              parentPaneKey: 'structured-agent-session-chat-doc-home',
              state: 'done',
              agentType: 'codex',
              taskTitle: '[DOCS-099] Expired 8 days ago',
              stateStartedAt: nowMs - COMPLETED_RETENTION_MS - 50_000,
              updatedAt: nowMs - COMPLETED_RETENTION_MS - 5_000
            }
          ]
        },
        // Worktree explicitly linked to Bot Item #501 -> must NOT duplicate
        {
          worktreeId: 'repo-1::/tmp/ws/proj-501',
          hostId: 'local',
          bot: 'bot-dev',
          botHome: false,
          branch: 'feat/proj-501',
          status: 'inactive',
          lastActivityAt: nowMs - 55_000,
          linkedItems: [{ uid: 'uid-501', number: 501, botId: 'bot-dev' }],
          agents: [
            {
              paneKey: 'structured-agent-session-sess-501-w',
              orcaSessionId: 'orca_session_id:sess-501-w',
              state: 'done',
              agentType: 'codex',
              taskTitle: 'Implement 501',
              updatedAt: nowMs - 55_000
            }
          ]
        },
        // Worktree with 1 done agent AND 1 still-working agent -> belongs to Active Zone, NOT Completed!
        {
          worktreeId: 'repo-1::/tmp/ws/still-running',
          hostId: 'local',
          bot: 'bot-doc',
          botHome: false,
          branch: 'feat/docs-105',
          status: 'working',
          lastActivityAt: nowMs - 2_000,
          linkedItems: [],
          agents: [
            {
              paneKey: 'structured-agent-session-sess-105-a',
              state: 'done',
              agentType: 'codex',
              taskTitle: '[DOCS-105] Step 1',
              updatedAt: nowMs - 30_000
            },
            {
              paneKey: 'structured-agent-session-sess-105-b',
              state: 'working',
              agentType: 'codex',
              taskTitle: '[DOCS-105] Step 2 running',
              updatedAt: nowMs - 2_000
            }
          ]
        },
        // Pure idle Bot Home chat (`botHome: true`, `state: 'done'`) -> MUST BE FILTERED OUT
        {
          worktreeId: 'bot-home-idle',
          hostId: 'local',
          bot: 'bot-idle',
          botHome: true,
          status: 'inactive',
          lastActivityAt: nowMs - 3_000,
          agents: [
            {
              paneKey: 'structured-agent-session-chat-idle-home',
              orcaSessionId: 'orca_session_id:chat-idle-home',
              state: 'done',
              agentType: 'claude',
              prompt: 'Hello there, how are you?',
              lastAssistantMessage: 'Doing great!',
              updatedAt: nowMs - 3_000
            }
          ]
        },
        // Pure idle main worktree chat (`isMainWorktree: true`, no dispatch/task credentials, `state: 'done'`) -> MUST BE FILTERED OUT
        {
          worktreeId: 'repo-main::/tmp/ws/main-repo',
          hostId: 'local',
          botHome: false,
          isMainWorktree: true,
          branch: 'main',
          status: 'inactive',
          lastActivityAt: nowMs - 4_000,
          agents: [
            {
              paneKey: 'structured-agent-session-sess-casual-chat',
              orcaSessionId: 'orca_session_id:sess-casual-chat',
              state: 'done',
              agentType: 'claude',
              prompt: 'Explain how git rebase works',
              updatedAt: nowMs - 4_000
            }
          ]
        },
        // Pure idle non-main worktree without dispatch credentials, taskTitle, taskKey, or linked PR/Issue -> MUST BE FILTERED OUT
        {
          worktreeId: 'repo-1::/tmp/ws/scratch-dir',
          hostId: 'local',
          bot: 'bot-doc',
          botHome: false,
          isMainWorktree: false,
          branch: 'scratch',
          status: 'inactive',
          lastActivityAt: nowMs - 6_000,
          agents: [
            {
              paneKey: 'structured-agent-session-sess-scratch-idle',
              orcaSessionId: 'orca_session_id:sess-scratch-idle',
              state: 'done',
              agentType: 'claude',
              prompt: 'Quick question',
              updatedAt: nowMs - 6_000
            }
          ]
        }
      ] as unknown as RawWorktreeEntry[]
    })

    assert.equal(
      agg.completedPipelines.length,
      3,
      'Expected exactly 3 completed entries: DOCS-101 (-10s), PROJ-501 (-60s), and typo-fix (-120s)'
    )
    assert.deepEqual(
      agg.completedPipelines.map((p) => ({
        taskKey: p.taskKey,
        itemNumber: p.itemNumber,
        botId: p.currentBotId,
        completedAt: p.completedAt
      })),
      [
        { taskKey: 'DOCS-101', itemNumber: null, botId: 'bot-doc', completedAt: nowMs - 10_000 },
        { taskKey: 'PROJ-501', itemNumber: 501, botId: 'bot-dev', completedAt: nowMs - 60_000 },
        { taskKey: null, itemNumber: null, botId: 'bot-dev', completedAt: nowMs - 120_000 }
      ],
      'Completed pipelines must interleave itemless workers and Bot Items sorted by completedAt DESC'
    )
    assert.equal(
      agg.completedPipelines[0].externalLinks.some((l) => l.url === 'https://github.com/example/repo/pull/88'),
      true,
      'worker_done PR link should merge into itemless completed pipeline'
    )
    assert.equal(
      agg.activePipelines.some((p) => p.taskKey === 'DOCS-105'),
      true,
      'DOCS-105 with a running agent stays in activePipelines'
    )

    // 2. Top-20 cap (`MAX_COMPLETED_PIPELINES`) across mixed Bot Items & itemless workers
    const manyClosedItems = Array.from({ length: 12 }, (_, idx) => ({
      bot: bots[0],
      rawItem: {
        uid: `uid-cap-${idx}`,
        number: 600 + idx,
        title: `[CAP-ITEM-${idx}] Closed item ${idx}`,
        status: 'done',
        chat: { id: `chat:cap-item-${idx}`, title: `[CAP-ITEM-${idx}] Closed`, kind: 'chat' },
        closedAt: new Date(nowMs - (idx * 2 + 1) * 1_000).toISOString()
      }
    }))
    const manyCompletedDispatches = Array.from({ length: 14 }, (_, idx) => ({
      dispatchId: `ctx_cap_${idx}`,
      taskId: `task_cap_${idx}`,
      status: 'done' as const,
      taskTitle: `[CAP-WORK-${idx}] Fast worker ${idx}`,
      botId: 'bot-doc',
      botName: 'doc-bot',
      coordinatorChatId: 'chat-doc-home',
      assigneeSessionId: `sess-cap-w-${idx}`,
      dispatchedAt: nowMs - (idx * 2 + 2) * 1_000 - 500,
      completedAt: nowMs - (idx * 2 + 2) * 1_000
    }))
    const cappedAgg = aggregateThreeZoneState({
      bots,
      needsYouItems: [],
      activeItems: [],
      closedItems: manyClosedItems,
      messages: [],
      worktrees: [],
      chatsByBotId,
      completedDispatches: manyCompletedDispatches,
      nowMs
    })
    assert.equal(
      cappedAgg.completedPipelines.length,
      MAX_COMPLETED_PIPELINES,
      'Mixed completed list must enforce MAX_COMPLETED_PIPELINES (20)'
    )
    for (let i = 1; i < cappedAgg.completedPipelines.length; i++) {
      assert.equal(
        cappedAgg.completedPipelines[i - 1].completedAt >= cappedAgg.completedPipelines[i].completedAt,
        true,
        'Capped completed list must remain strictly DESC by completedAt'
      )
    }

    // 3. End-to-end worker poll + released terminal in SQLite `orchestration.db` + Token badge & diagnosis drawer
    const env = await createSyntheticOrcaEnv()
    try {
      const orchDb = new DatabaseSync(env.orchDbPath)
      orchDb.exec(`
        DROP TABLE IF EXISTS dispatch_contexts;
        CREATE TABLE runs (
          id TEXT PRIMARY KEY,
          objective TEXT,
          coordinator_orca_session_id TEXT
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          run_id TEXT,
          task_title TEXT,
          display_name TEXT,
          status TEXT,
          result TEXT,
          created_at TEXT,
          completed_at TEXT
        );
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          run_id TEXT,
          task_id TEXT,
          status TEXT,
          termination_reason TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          dispatched_at TEXT,
          created_at TEXT,
          completed_at TEXT,
          follow_up_of_dispatch_id TEXT
        );
      `)
      // Released itemless fast-track worker on doc-bot (terminal already closed, not in `worktree ps`!)
      orchDb
        .prepare('INSERT INTO runs (id, objective, coordinator_orca_session_id) VALUES (?, ?, ?)')
        .run('run_fast_201', 'Refresh skill docs', 'orca_session_id:chat-doc-201')
      orchDb
        .prepare(
          'INSERT INTO tasks (id, run_id, task_title, display_name, status, result, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'task_fast_201',
          'run_fast_201',
          '[DOCS-201] Refresh skill docs',
          'Refresh skill docs',
          'completed',
          'Updated docs cleanly',
          new Date(nowMs - 50_000).toISOString(),
          new Date(nowMs - 12_000).toISOString()
        )
      orchDb
        .prepare(
          'INSERT INTO dispatch_contexts (id, run_id, task_id, status, termination_reason, creator_orca_session_id, assignee_orca_session_id, dispatched_at, created_at, completed_at, follow_up_of_dispatch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'ctx_fast_201',
          'run_fast_201',
          'task_fast_201',
          'completed',
          null,
          'orca_session_id:chat-doc-201',
          'orca_session_id:sess-worker-201',
          new Date(nowMs - 48_000).toISOString(),
          new Date(nowMs - 48_000).toISOString(),
          new Date(nowMs - 12_000).toISOString(),
          null
        )
      // Failed / operator_close dispatch whose task is still `ready` -> must NOT appear in completed
      orchDb
        .prepare(
          'INSERT INTO tasks (id, run_id, task_title, display_name, status, result, created_at, completed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'task_incomplete_202',
          'run_fast_201',
          '[DOCS-202] Aborted mid-way',
          'Aborted mid-way',
          'ready',
          null,
          new Date(nowMs - 30_000).toISOString(),
          null
        )
      orchDb
        .prepare(
          'INSERT INTO dispatch_contexts (id, run_id, task_id, status, termination_reason, creator_orca_session_id, assignee_orca_session_id, dispatched_at, created_at, completed_at, follow_up_of_dispatch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .run(
          'ctx_incomplete_202',
          'run_fast_201',
          'task_incomplete_202',
          'failed',
          'operator_close',
          'orca_session_id:chat-doc-201',
          'orca_session_id:sess-worker-202',
          new Date(nowMs - 28_000).toISOString(),
          new Date(nowMs - 28_000).toISOString(),
          new Date(nowMs - 8_000).toISOString(),
          null
        )
      orchDb.close()

      // Session records for coordinator `chat-doc-201` (sharing workspaceId with doc-bot botHome) & worker `sess-worker-201`
      const coordNativeId = 'claude-coord-201'
      const workerNativeId = 'claude-worker-201'
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${coordNativeId}.jsonl`),
        JSON.stringify({
          timestamp: new Date(nowMs - 45_000).toISOString(),
          message: {
            id: 'm_coord_1',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 4_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 6_000, output_tokens: 300 }
          }
        }) + '\n',
        'utf8'
      )
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${workerNativeId}.jsonl`),
        JSON.stringify({
          timestamp: new Date(nowMs - 20_000).toISOString(),
          message: {
            id: 'm_worker_1',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 5_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 15_000, output_tokens: 700 }
          }
        }) + '\n',
        'utf8'
      )

      const sessTypoNativeId = 'claude-typo-worker'
      await fs.writeFile(
        path.join(env.claudeProjectsDir, 'proj-demo', `${sessTypoNativeId}.jsonl`),
        JSON.stringify({
          timestamp: new Date(nowMs - 130_000).toISOString(),
          message: {
            id: 'm_typo_1',
            model: 'claude-sonnet-4-6',
            usage: { input_tokens: 3_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 9_000, output_tokens: 400 }
          }
        }) + '\n',
        'utf8'
      )

      const sessDb = new DatabaseSync(env.sessDbPath)
      const insSess = sessDb.prepare(
        'INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      insSess.run(
        'chat-doc-201',
        JSON.stringify({
          sessionId: 'chat-doc-201',
          provider: 'claude',
          conversationName: '[DOCS-201] Refresh skill docs',
          location: { workspaceId: 'ws-bot-doc-home', workspaceKind: 'folder' },
          providerHandleChain: [{ handle: { nativeId: coordNativeId } }]
        })
      )
      insSess.run(
        'sess-worker-201',
        JSON.stringify({
          sessionId: 'sess-worker-201',
          provider: 'claude',
          localWorkspacePath: env.workspaceDir,
          providerHandleChain: [{ handle: { nativeId: workerNativeId } }]
        })
      )
      insSess.run(
        'sess-typo-worker',
        JSON.stringify({
          sessionId: 'sess-typo-worker',
          provider: 'claude',
          localWorkspacePath: env.workspaceDir,
          providerHandleChain: [{ handle: { nativeId: sessTypoNativeId } }]
        })
      )
      sessDb.close()

      // Verify worktree-only standalone completed worker (without dispatchRef in SQLite) also resolves sessionId tokens
      const standaloneEngine = createTokenDiagnosticsEngine({
        now: () => nowMs,
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })
      const typoPipe = agg.completedPipelines[2]
      const typoBadges = await standaloneEngine.collectPipelineBadges(
        [
          {
            pipelineKey: typoPipe.pipelineKey,
            taskKey: typoPipe.taskKey,
            title: typoPipe.title,
            isCompleted: true,
            relayChain: typoPipe.relayChain,
            workerPods: [],
            homeChatIds: new Set(['chat-dev-home']),
            updatedAt: typoPipe.updatedAt
          }
        ],
        {}
      )
      assert.equal(
        typoBadges.badgesByPipelineKey.get(typoPipe.pipelineKey)?.totalInputTokens,
        12_000,
        'Worktree-only completed standalone worker (without dispatchRef) must resolve direct pod.sessionId tokens'
      )

      const { runner, calls } = createFakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return okJson({ bots })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return okJson({ items: [] })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return okJson({
            messages: [
              {
                id: 'm-wd-201',
                type: 'worker_done',
                from_handle: 'structworker_201',
                to_handle: 'run:run_fast_201',
                run_id: 'run_fast_201',
                subject: '[DOCS-201] Skill docs refreshed',
                body: 'All skill docs updated.',
                created_at: new Date(nowMs - 12_000).toISOString(),
                payload: JSON.stringify({
                  dispatchId: 'ctx_fast_201',
                  taskId: 'task_fast_201',
                  outcome: 'succeeded'
                })
              }
            ]
          })
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return okJson({
            worktrees: [
              {
                worktreeId: 'ws-bot-doc-home',
                hostId: 'local',
                bot: 'bot-doc',
                botHome: true,
                status: 'inactive',
                agents: [
                  {
                    paneKey: 'structured-agent-session-chat-doc-home',
                    orcaSessionId: 'orca_session_id:chat-doc-home',
                    state: 'done'
                  }
                ]
              },
              {
                worktreeId: 'ws-bot-idle-home',
                hostId: 'local',
                bot: 'bot-idle',
                botHome: true,
                status: 'inactive',
                agents: [
                  {
                    paneKey: 'structured-agent-session-chat-idle-home',
                    orcaSessionId: 'orca_session_id:chat-idle-home',
                    state: 'done'
                  }
                ]
              }
            ]
          })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          const botIdx = args.indexOf('--bot')
          const bId = botIdx >= 0 ? args[botIdx + 1] : ''
          if (bId === 'bot-doc') {
            return okJson({
              chats: [
                { id: 'chat:chat-doc-home', title: 'Home', home: true },
                { id: 'chat:chat-doc-201', title: '[DOCS-201] Refresh skill docs', home: false }
              ]
            })
          }
          return okJson({ chats: [] })
        }
        return okJson({})
      })

      workerModule.setWorkerTestDeps({
        now: () => nowMs,
        orcaDataDir: env.orcaDataDir,
        claudeProjectsDir: env.claudeProjectsDir,
        codexSessionsDir: env.codexSessionsDir,
        cliRunner: runner
      })

      const host = mockHost()
      const worker = await mountWorker(workerModule, { host })
      try {
        await flushAsync()
        const state = await waitForInitialSync(worker)

        assert.equal(
          calls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'ps' && c.args.includes('7d')),
          true,
          'worktree ps should query --since 7d to align with 7-day completed retention'
        )
        assert.equal(
          calls.some((c) => c.args[0] === 'bot' && c.args[1] === 'chats' && c.args.includes('bot-idle')),
          false,
          'pure idle bot must still have zero bot chats calls'
        )

        const completed = state.completedPipelines ?? []
        assert.equal(
          completed.length,
          1,
          'Released itemless worker DOCS-201 must appear in completedPipelines while incomplete DOCS-202 is excluded'
        )
        assert.equal(completed[0].taskKey, 'DOCS-201')
        assert.equal(completed[0].currentBotId, 'bot-doc')
        assert.equal(completed[0].itemNumber, null)
        assert.equal(completed[0].completedAt, nowMs - 12_000)
        assert.equal(
          completed[0].tokenBadge?.totalInputTokens,
          30_000,
          'Token badge must sum coordinator (10k) + released standalone worker (20k) tokens'
        )
        assert.equal(completed[0].tokenBadge?.totalOutputTokens, 1_000)

        const diagnosis = (await worker.request('inbox.getTokenDiagnosis', {
          pipelineKey: completed[0].pipelineKey
        })) as { badge: { totalInputTokens: number; llmCalls: number } }
        assert.equal(diagnosis.badge.totalInputTokens, 30_000)
        assert.equal(diagnosis.badge.llmCalls, 2)
      } finally {
        await worker.deactivate()
        workerModule.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await env.cleanup()
    }
  })

  test('ORCA-NEEDS-YOU-INBOX-REQ-56 QA Round 1 Regressions: shared/main worktree isolation, idle/interrupted child branch filtering, follow_up reverse propagation + failed retry dc.status, and botless worker safety', async () => {
    const nowMs = 1_780_200_000_000
    const bots = [
      { id: 'bot-dev', name: 'dev-bot' },
      { id: 'bot-doc', name: 'doc-bot' }
    ]
    const chatsByBotId = new Map([
      [
        'bot-doc',
        [
          { id: 'chat-doc-home', title: 'Home', home: true },
          { id: 'chat-doc-shared-coord', title: 'Docs Workspace Session', home: false }
        ]
      ]
    ])

    // [P1-1] + [P1-2] + [P2-1] Domain aggregation checks
    const agg = aggregateThreeZoneState({
      bots,
      needsYouItems: [],
      activeItems: [],
      closedItems: [],
      messages: [],
      chatsByBotId,
      nowMs,
      completedDispatches: [
        // [P1-1a] Completed `--worktree current` dispatch on main worktree `repo-main`
        // (while `repo-main` simultaneously has an unrelated `working` interactive chat below)
        {
          dispatchId: 'ctx_shared_201',
          taskId: 'task_shared_201',
          runId: 'run_shared_201',
          status: 'done',
          taskTitle: '[DOCS-201] Refresh root architecture doc',
          botId: 'bot-doc',
          botName: 'doc-bot',
          coordinatorChatId: 'chat-doc-home',
          assigneeSessionId: 'sess-w-201',
          agentName: 'codex',
          worktreeId: 'repo-main',
          dispatchedAt: nowMs - 50_000,
          completedAt: nowMs - 10_000
        },
        // [P1-1b] Second distinct taskKey completed on the exact same `repo-main` worktree -> must NOT merge with DOCS-201
        {
          dispatchId: 'ctx_shared_205',
          taskId: 'task_shared_205',
          runId: 'run_shared_205',
          status: 'done',
          taskTitle: '[DOCS-205] Audit release checklist',
          botId: 'bot-doc',
          botName: 'doc-bot',
          coordinatorChatId: 'chat-doc-home',
          assigneeSessionId: 'sess-w-205',
          agentName: 'claude',
          worktreeId: 'repo-main',
          dispatchedAt: nowMs - 90_000,
          completedAt: nowMs - 30_000
        },
        // [P1-1b] Two taskKey-less dispatches sharing the same reused child worktree under Home Chat -> must NOT merge
        {
          dispatchId: 'ctx_tl_a',
          taskId: 'task_tl_a',
          runId: 'run_tl_a',
          status: 'done',
          taskTitle: 'Normalize markdown headings',
          botId: 'bot-doc',
          botName: 'doc-bot',
          coordinatorChatId: 'chat-doc-home',
          assigneeSessionId: 'sess-tl-a',
          agentName: 'codex',
          worktreeId: 'repo-1::/tmp/ws/reused-child',
          dispatchedAt: nowMs - 80_000,
          completedAt: nowMs - 40_000
        },
        {
          dispatchId: 'ctx_tl_b',
          taskId: 'task_tl_b',
          runId: 'run_tl_b',
          status: 'done',
          taskTitle: 'Fix broken anchor links',
          botId: 'bot-doc',
          botName: 'doc-bot',
          coordinatorChatId: 'chat-doc-home',
          assigneeSessionId: 'sess-tl-b',
          agentName: 'claude',
          worktreeId: 'repo-1::/tmp/ws/reused-child',
          dispatchedAt: nowMs - 70_000,
          completedAt: nowMs - 45_000
        },
        // [P2-1] Botless plain user workspace session launching a standalone worker (`botId: null`)
        {
          dispatchId: 'ctx_plain_301',
          taskId: 'task_plain_301',
          runId: 'run_plain_301',
          status: 'done',
          taskTitle: '[PLAIN-301] Standalone workspace refactor',
          botId: null,
          botName: null,
          coordinatorChatId: 'user-plain-chat-id',
          assigneeSessionId: 'sess-plain-301',
          agentName: 'claude',
          worktreeId: 'repo-1::/tmp/ws/plain-301',
          dispatchedAt: nowMs - 60_000,
          completedAt: nowMs - 20_000
        }
      ],
      worktrees: [
        // Main worktree with an unrelated currently `working` user chat -> must NOT evaporate DOCS-201 or DOCS-205
        {
          worktreeId: 'repo-main',
          hostId: 'local',
          isMainWorktree: true,
          branch: 'main',
          status: 'working',
          liveTerminalCount: 1,
          hasAttachedPty: true,
          agents: [
            {
              paneKey: 'structured-agent-session-sess-live-other',
              orcaSessionId: 'orca_session_id:sess-live-other',
              state: 'working',
              agentType: 'claude',
              prompt: 'Unrelated interactive question in main repo',
              updatedAt: nowMs - 1_000
            }
          ]
        },
        // [P1-2a] Active child feature branch with linked PR and idle interactive Claude chat (`state: 'done'`, no dispatchCredential/taskTitle) -> MUST BE REJECTED
        {
          worktreeId: 'repo-1::/tmp/ws/proj-888-wip',
          hostId: 'local',
          isMainWorktree: false,
          branch: 'feat/PROJ-888-wip',
          status: 'active',
          liveTerminalCount: 1,
          hasAttachedPty: true,
          linkedPR: { url: 'https://github.com/example/repo/pull/888' },
          agents: [
            {
              paneKey: 'structured-agent-session-sess-manual-888',
              orcaSessionId: 'orca_session_id:sess-manual-888',
              state: 'done',
              interrupted: false,
              agentType: 'claude',
              prompt: 'Can you explain this function?',
              updatedAt: nowMs - 5_000
            }
          ]
        },
        // [P1-2b] Inactive child feature branch with linked PR and manual interactive chat (`state: 'done'`, no dispatchCredential/taskTitle) -> MUST BE REJECTED
        {
          worktreeId: 'repo-1::/tmp/ws/proj-889-wip',
          hostId: 'local',
          isMainWorktree: false,
          branch: 'feat/PROJ-889-wip',
          status: 'inactive',
          liveTerminalCount: 0,
          hasAttachedPty: false,
          linkedPR: { url: 'https://github.com/example/repo/pull/889' },
          agents: [
            {
              paneKey: 'structured-agent-session-sess-manual-889',
              orcaSessionId: 'orca_session_id:sess-manual-889',
              state: 'done',
              interrupted: false,
              agentType: 'claude',
              prompt: 'Draft a quick note',
              updatedAt: nowMs - 6_000
            }
          ]
        },
        // [P1-2c] Dispatched child worktree whose session was interrupted (`interrupted: true`) or failed (`outcome: 'failure'`) -> MUST BE REJECTED
        {
          worktreeId: 'repo-1::/tmp/ws/proj-890-interrupted',
          hostId: 'local',
          bot: 'bot-dev',
          isMainWorktree: false,
          branch: 'feat/PROJ-890',
          status: 'inactive',
          agents: [
            {
              paneKey: 'structured-agent-session-sess-890-int',
              orcaSessionId: 'orca_session_id:sess-890-int',
              parentPaneKey: 'structured-agent-session-chat-dev-home',
              state: 'done',
              interrupted: true,
              agentType: 'claude',
              taskTitle: '[PROJ-890] Interrupted worker',
              updatedAt: nowMs - 7_000
            },
            {
              paneKey: 'structured-agent-session-sess-891-fail',
              orcaSessionId: 'orca_session_id:sess-891-fail',
              parentPaneKey: 'structured-agent-session-chat-dev-home',
              state: 'done',
              interrupted: false,
              agentType: 'codex',
              taskTitle: '[PROJ-891] Failed outcome worker',
              mainAgent: { state: 'done', outcome: 'failure' },
              updatedAt: nowMs - 8_000
            }
          ]
        }
      ] as unknown as RawWorktreeEntry[]
    })

    // Verify P1-1 & P1-2: exactly 5 distinct completed tasks (DOCS-201, PLAIN-301, DOCS-205, Normalize markdown headings, Fix broken anchor links)
    assert.deepEqual(
      agg.completedPipelines.map((p) => ({ taskKey: p.taskKey, title: p.title })),
      [
        { taskKey: 'DOCS-201', title: 'Refresh root architecture doc' },
        { taskKey: 'PLAIN-301', title: 'Standalone workspace refactor' },
        { taskKey: 'DOCS-205', title: 'Audit release checklist' },
        { taskKey: null, title: 'Normalize markdown headings' },
        { taskKey: null, title: 'Fix broken anchor links' }
      ],
      'Shared/main worktrees must neither evaporate completed dispatches nor cross-merge distinct tasks, and manual/interrupted child branches must be excluded'
    )
    const docs201 = agg.completedPipelines.find((p) => p.taskKey === 'DOCS-201')!
    const docs205 = agg.completedPipelines.find((p) => p.taskKey === 'DOCS-205')!
    assert.equal(docs201.relayChain[1]?.workerPods?.length, 1)
    assert.equal(docs201.relayChain[1]?.workerPods?.[0]?.dispatchRef, 'ctx_shared_201')
    assert.equal(docs205.relayChain[1]?.workerPods?.length, 1)
    assert.equal(docs205.relayChain[1]?.workerPods?.[0]?.dispatchRef, 'ctx_shared_205')

    // Verify P2-1: botless standalone task has empty `currentBotId`, `node.botId === null`, and `node.chatAvailable === false`
    const plain301 = agg.completedPipelines.find((p) => p.taskKey === 'PLAIN-301')!
    assert.equal(plain301.currentBotId, '')
    const plainWorkerNode = plain301.relayChain.find((n) => n.roleKind === 'bot')!
    assert.equal(plainWorkerNode.botId, null)
    assert.equal(plainWorkerNode.chatId, 'user-plain-chat-id')
    assert.equal(plainWorkerNode.chatAvailable, false)

    // [P1-3] SQLite `readRecentCompletedDispatches`: in-flight `follow_up` reverse propagation + failed retry `dc.status` validation + [P2-1] Worker RPC guards
    const env = await createSyntheticOrcaEnv()
    try {
      const orchDb = new DatabaseSync(env.orchDbPath)
      orchDb.exec(`
        DROP TABLE IF EXISTS dispatch_contexts;
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          task_title TEXT,
          display_name TEXT,
          status TEXT,
          result TEXT
        );
        CREATE TABLE dispatch_contexts (
          id TEXT PRIMARY KEY,
          run_id TEXT,
          task_id TEXT,
          status TEXT,
          termination_reason TEXT,
          creator_orca_session_id TEXT,
          assignee_orca_session_id TEXT,
          dispatched_at TEXT,
          completed_at TEXT,
          follow_up_of_dispatch_id TEXT
        );
      `)
      const insTask = orchDb.prepare(
        'INSERT INTO tasks (id, task_title, display_name, status, result) VALUES (?, ?, ?, ?, ?)'
      )
      const insDc = orchDb.prepare(
        'INSERT INTO dispatch_contexts (id, run_id, task_id, status, termination_reason, creator_orca_session_id, assignee_orca_session_id, dispatched_at, completed_at, follow_up_of_dispatch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )

      // 1) Taskless 3-step follow_up chain where step1 & step2 completed, but step3 is still `dispatched` (in-flight) -> step1 & step2 MUST NOT leak!
      insDc.run(
        'ctx_chain_step1',
        null,
        null,
        'completed',
        null,
        'orca_session_id:chat-plain-chain',
        'orca_session_id:sess-chain-1',
        new Date(nowMs - 90_000).toISOString(),
        new Date(nowMs - 70_000).toISOString(),
        null
      )
      insDc.run(
        'ctx_chain_step2',
        null,
        null,
        'completed',
        null,
        'orca_session_id:chat-plain-chain',
        'orca_session_id:sess-chain-2',
        new Date(nowMs - 65_000).toISOString(),
        new Date(nowMs - 40_000).toISOString(),
        'ctx_chain_step1'
      )
      insDc.run(
        'ctx_chain_step3',
        null,
        null,
        'dispatched',
        null,
        'orca_session_id:chat-plain-chain',
        'orca_session_id:sess-chain-3',
        new Date(nowMs - 30_000).toISOString(),
        null,
        'ctx_chain_step2'
      )

      // 2) Retried task `task_retry_777`: attempt 1 failed (`operator_close`), attempt 2 completed -> `tasks.status = 'completed'`, ONLY attempt 2 may export!
      insTask.run(
        'task_retry_777',
        '[PROJ-777] Stabilize flaky test',
        'Stabilize flaky test',
        'completed',
        'Fixed on retry'
      )
      insDc.run(
        'ctx_try1_failed',
        'run_777',
        'task_retry_777',
        'failed',
        'operator_close',
        'orca_session_id:user-plain-coord',
        'orca_session_id:sess-777-try1',
        new Date(nowMs - 80_000).toISOString(),
        new Date(nowMs - 55_000).toISOString(),
        null
      )
      insDc.run(
        'ctx_try2_ok',
        'run_777',
        'task_retry_777',
        'completed',
        null,
        'orca_session_id:user-plain-coord',
        'orca_session_id:sess-777-try2',
        new Date(nowMs - 50_000).toISOString(),
        new Date(nowMs - 15_000).toISOString(),
        null
      )

      // 3) Task with only failed dispatch context despite `tasks.status = 'completed'` -> entire task excluded!
      insTask.run(
        'task_only_failed_778',
        '[PROJ-778] Broken task state',
        'Broken task state',
        'completed',
        null
      )
      insDc.run(
        'ctx_778_failed',
        'run_778',
        'task_only_failed_778',
        'failed',
        'operator_close',
        'orca_session_id:user-plain-coord',
        'orca_session_id:sess-778-fail',
        new Date(nowMs - 45_000).toISOString(),
        new Date(nowMs - 20_000).toISOString(),
        null
      )
      orchDb.close()

      const engine = createTokenDiagnosticsEngine({
        now: () => nowMs,
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        }
      })
      const recentRows = await engine.readRecentCompletedDispatches({
        nowMs,
        worktrees: [],
        bots
      })
      assert.deepEqual(
        recentRows.map((r) => ({ id: r.dispatchId, status: r.status, botId: r.botId })),
        [{ id: 'ctx_try2_ok', status: 'done', botId: null }],
        'In-flight follow_up ancestors and failed retry dispatch_contexts must be excluded'
      )

      // Verify Worker RPC guards (`openChat` rejects fake `worker` botId without CLI call; `getBotAvatars` ignores `worker`; partial Bot poll does not zombie-preserve botless completed cards)
      let failDocBotPoll = false
      const { runner, calls } = createFakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return okJson({ bots })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          if (failDocBotPoll && args.includes('bot-doc')) {
            return errJson('timeout', 'transient timeout')
          }
          return okJson({ items: [] })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return okJson({ messages: [] })
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return okJson({ worktrees: [] })
        }
        return okJson({})
      })

      workerModule.setWorkerTestDeps({
        now: () => nowMs,
        orcaDataDir: env.orcaDataDir,
        claudeProjectsDir: env.claudeProjectsDir,
        codexSessionsDir: env.codexSessionsDir,
        cliRunner: runner
      })

      const host = mockHost()
      const worker = await mountWorker(workerModule, { host })
      try {
        await flushAsync()
        const snap1 = await waitForInitialSync(worker)
        assert.equal(snap1.completedPipelines?.length, 1)
        assert.equal(snap1.completedPipelines?.[0]?.taskKey, 'PROJ-777')
        assert.equal(snap1.completedPipelines?.[0]?.currentBotId, '')

        const avatarsRes = (await worker.request('inbox.getBotAvatars', {
          botIds: ['worker']
        })) as { avatars: Record<string, string> }
        assert.deepEqual(avatarsRes.avatars, {})

        let openErrCode = ''
        try {
          await worker.request('inbox.openChat', {
            botId: 'worker',
            chatId: 'user-plain-coord'
          })
        } catch (err) {
          openErrCode = (err as { code?: string }).code ?? ''
        }
        assert.equal(openErrCode, 'invalid_params')
        assert.equal(
          calls.some((c) => c.args[0] === 'bot' && c.args[1] === 'chats' && c.args[2] === 'open'),
          false,
          'openChat must never invoke `orca bot chats open --bot worker`'
        )

        // Now clear orchestration.db completed rows and trigger a partial Bot poll failure on `bot-doc`:
        // botless PROJ-777 (`currentBotId: ''`) must NOT be zombie-preserved by `!succeededBotIds.has('')`
        const orchDb2 = new DatabaseSync(env.orchDbPath)
        orchDb2.exec('DELETE FROM dispatch_contexts;')
        orchDb2.close()
        failDocBotPoll = true
        const refreshed = (await worker.request('inbox.refresh')) as InboxSnapshot
        assert.equal(
          refreshed.completedPipelines?.length ?? 0,
          0,
          'Botless completed card must not be zombie-preserved when an unrelated Bot poll partially fails'
        )
      } finally {
        await worker.deactivate()
        workerModule.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-63 AC-1 & AC-2: multi-segment taskKey extraction, 4-round non-home coordinator Worker merge (chronological order + zero duplicate Token), in-flight + settled round merge, and cross-task/Home anti-crosstalk', async () => {
    // 1. Multi-segment & bare structured title taskKey extraction + noise guards
    assert.equal(extractTaskKey('[AILE-BI-BUG-57] 修复报表导出为空'), 'AILE-BI-BUG-57')
    assert.equal(
      extractTaskKey('# Builder 任务规格：ORCA-NEEDS-YOU-INBOX-REQ-63\n正文含 OTHER-999 不应扫描'),
      'ORCA-NEEDS-YOU-INBOX-REQ-63'
    )
    assert.equal(extractTaskKey('QA 复测：AILE-BI-BUG-57 导出校验'), 'AILE-BI-BUG-57')
    assert.equal(extractTaskKey('ABC-123 常规单号标题'), 'ABC-123')
    assert.equal(
      extractTaskKey('普通标题第一行无单号\n第二行正文提到 AILE-BI-BUG-99 严禁提取'),
      null
    )
    assert.equal(
      extractTaskKey('修复 UTF-8 与 SHA-256 在 HTTP-503 / AC-01 / STEP-2 / GPT-4 / CLAUDE-4 下的提示'),
      null
    )
    assert.equal(extractBranchTaskKey('feat/AILE-BI-BUG-57-export-fix'), 'AILE-BI-BUG-57')
    assert.equal(extractBranchTaskKey('u/task-aile-bi-bug-57-r2'), 'AILE-BI-BUG-57')
    assert.equal(
      extractBranchTaskKey('dev-bot/task-orca-needs-you-inbox-req-63'),
      'ORCA-NEEDS-YOU-INBOX-REQ-63'
    )

    const nowMs = Date.parse('2026-12-28T07:00:00Z')
    const bots: RawBotSummary[] = [{ id: 'bot-lead', name: 'lead-bot', paused: false }]
    const chatsByBotId = new Map<string, RawBotChat[]>([
      [
        'bot-lead',
        [
          { id: 'chat-lead-home', title: 'Home', home: true, closed: false },
          {
            id: 'chat-lead-bug57',
            title: '研发调度：AILE-BI-BUG-57 报表导出修复',
            home: false,
            closed: false
          },
          {
            id: 'chat-lead-wt-only',
            title: '无单号直驱重构支线',
            home: false,
            closed: false
          },
          {
            id: 'chat-lead-mixed',
            title: '多单复用调度支线',
            home: false,
            closed: false
          },
          {
            id: 'chat-lead-inflight',
            title: '在途第4轮复测支线：ORCA-NEEDS-YOU-INBOX-REQ-63',
            home: false,
            closed: false
          }
        ]
      ]
    ])

    // Case A (AC-1): 4 sequential `worker-start` rounds (Builder -> QA -> Rework -> Re-verify)
    // under the SAME non-home coordinatorChatId with distinct dispatchId/taskId/runId & multi-segment taskKey
    // + Case B (AC-1): 4 sequential taskKey-less rounds sharing same non-home coordinatorChatId + non-shared worktree
    // + Case C (AC-1 in-flight): 3 settled rounds + 1 running 4th round merged on the active card
    // + Case D (AC-2): Different taskKeys (`AILE-BI-BUG-57` vs `AILE-BI-BUG-58`) under `chat-lead-mixed` & Home Chat dispatches MUST NOT merge
    const agg = aggregateThreeZoneState({
      bots,
      needsYouItems: [],
      activeItems: [],
      closedItems: [],
      messages: [],
      chatsByBotId,
      nowMs,
      completedDispatches: [
        // Case A: 4 completed rounds for AILE-BI-BUG-57 (passed out-of-order to verify chronological sorting)
        {
          dispatchId: 'ctx_b57_r4',
          taskId: 'task_b57_4',
          runId: 'run_b57_4',
          status: 'done',
          taskTitle: 'Round 4 QA 复测通过：AILE-BI-BUG-57',
          summary: '4-QA R2 复测通过',
          resultMarkdown: '第 2 轮复测全部 AC 通过',
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-lead-bug57',
          assigneeSessionId: 'sess-b57-w4',
          agentName: 'verifier-r2',
          worktreeId: 'repo-1::/tmp/ws/bug-57-qa2',
          dispatchedAt: nowMs - 40_000,
          completedAt: nowMs - 10_000
        },
        {
          dispatchId: 'ctx_b57_r1',
          taskId: 'task_b57_1',
          runId: 'run_b57_1',
          status: 'done',
          taskTitle: 'Round 1 Builder 初版实现：AILE-BI-BUG-57',
          summary: '1-Builder 初版实现',
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-lead-bug57',
          assigneeSessionId: 'sess-b57-w1',
          agentName: 'builder-r1',
          worktreeId: 'repo-1::/tmp/ws/bug-57',
          dispatchedAt: nowMs - 160_000,
          completedAt: nowMs - 130_000
        },
        {
          dispatchId: 'ctx_b57_r3',
          taskId: 'task_b57_3',
          runId: 'run_b57_3',
          status: 'done',
          taskTitle: 'Round 3 Builder 返修空指针：AILE-BI-BUG-57',
          summary: '3-Builder R2 返修',
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-lead-bug57',
          assigneeSessionId: 'sess-b57-w3',
          agentName: 'builder-r2',
          worktreeId: 'repo-1::/tmp/ws/bug-57',
          dispatchedAt: nowMs - 80_000,
          completedAt: nowMs - 50_000
        },
        {
          dispatchId: 'ctx_b57_r2',
          taskId: 'task_b57_2',
          runId: 'run_b57_2',
          status: 'done',
          taskTitle: 'Round 2 QA 首轮验收打回：AILE-BI-BUG-57',
          summary: '2-QA R1 打回返修',
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-lead-bug57',
          assigneeSessionId: 'sess-b57-w2',
          agentName: 'verifier-r1',
          worktreeId: 'repo-1::/tmp/ws/bug-57-qa1',
          dispatchedAt: nowMs - 120_000,
          completedAt: nowMs - 90_000
        },
        // Case B: 4 taskKey-less rounds sharing same non-home `chat-lead-wt-only` + dedicated `repo-1::/tmp/ws/wt-dedicated`
        ...[1, 2, 3, 4].map((round) => ({
          dispatchId: `ctx_wt_r${round}`,
          taskId: `task_wt_${round}`,
          runId: `run_wt_${round}`,
          status: 'done' as const,
          taskTitle: `无单号阶段 ${round}`,
          summary: `阶段-${round}`,
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-lead-wt-only',
          assigneeSessionId: `sess-wt-w${round}`,
          agentName: `worker-s${round}`,
          worktreeId: 'repo-1::/tmp/ws/wt-dedicated',
          dispatchedAt: nowMs - (200 - round * 20) * 1000,
          completedAt: nowMs - (190 - round * 20) * 1000
        })),
        // Case C: 3 prior completed rounds while Round 4 is currently `working` in `worktrees` below
        ...[1, 2, 3].map((round) => ({
          dispatchId: `ctx_req63_r${round}`,
          taskId: `task_req63_${round}`,
          runId: `run_req63_${round}`,
          status: 'done' as const,
          taskTitle: `ORCA-NEEDS-YOU-INBOX-REQ-63 Round ${round}`,
          summary: `REQ63-R${round}`,
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-lead-inflight',
          assigneeSessionId: `sess-req63-w${round}`,
          agentName: `agent-r${round}`,
          worktreeId: 'repo-1::/tmp/ws/req-63',
          dispatchedAt: nowMs - (150 - round * 30) * 1000,
          completedAt: nowMs - (135 - round * 30) * 1000
        })),
        // Case D1 (AC-2): Same non-home coordinator `chat-lead-mixed` with DIFFERENT multi-segment taskKeys -> MUST stay split + reusedSession
        {
          dispatchId: 'ctx_mix_101',
          taskId: 'task_mix_101',
          runId: 'run_mix_101',
          status: 'done',
          taskTitle: '修复图表口径：AILE-BI-BUG-101',
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-lead-mixed',
          assigneeSessionId: 'sess-mix-101',
          agentName: 'codex',
          worktreeId: 'repo-1::/tmp/ws/mix-shared',
          dispatchedAt: nowMs - 60_000,
          completedAt: nowMs - 20_000
        },
        {
          dispatchId: 'ctx_mix_102',
          taskId: 'task_mix_102',
          runId: 'run_mix_102',
          status: 'done',
          taskTitle: '修复权限过滤：AILE-BI-BUG-102',
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-lead-mixed',
          assigneeSessionId: 'sess-mix-102',
          agentName: 'claude',
          worktreeId: 'repo-1::/tmp/ws/mix-shared',
          dispatchedAt: nowMs - 55_000,
          completedAt: nowMs - 25_000
        },
        // Case D2 (AC-2): Home Chat dispatching two taskKey-less tasks -> MUST stay split
        {
          dispatchId: 'ctx_home_a',
          taskId: 'task_home_a',
          runId: 'run_home_a',
          status: 'done',
          taskTitle: '整理本地脚本 A',
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-lead-home',
          assigneeSessionId: 'sess-home-a',
          agentName: 'codex',
          worktreeId: 'repo-1::/tmp/ws/home-wt-a',
          dispatchedAt: nowMs - 50_000,
          completedAt: nowMs - 30_000
        },
        {
          dispatchId: 'ctx_home_b',
          taskId: 'task_home_b',
          runId: 'run_home_b',
          status: 'done',
          taskTitle: '整理本地脚本 B',
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-lead-home',
          assigneeSessionId: 'sess-home-b',
          agentName: 'claude',
          worktreeId: 'repo-1::/tmp/ws/home-wt-b',
          dispatchedAt: nowMs - 45_000,
          completedAt: nowMs - 35_000
        }
      ],
      worktrees: [
        {
          worktreeId: 'repo-1::/tmp/ws/req-63',
          hostId: 'local',
          bot: 'bot-lead',
          isMainWorktree: false,
          branch: 'feat/ORCA-NEEDS-YOU-INBOX-REQ-63-chain-merge',
          status: 'working',
          agents: [
            {
              paneKey: 'structured-agent-session-sess-req63-w4',
              orcaSessionId: 'orca_session_id:sess-req63-w4',
              parentPaneKey: 'structured-agent-session-chat-lead-inflight',
              state: 'working',
              agentType: 'agent-r4',
              taskTitle: 'ORCA-NEEDS-YOU-INBOX-REQ-63 Round 4 Re-verify',
              prompt: '--dispatch-id ctx_req63_r4\n=== TASK ===\nRe-verify REQ-63',
              stateStartedAt: nowMs - 15_000,
              updatedAt: nowMs - 2_000
            }
          ]
        }
      ] as unknown as RawWorktreeEntry[]
    })

    // Verify AC-1 Case A: AILE-BI-BUG-57 merged into 1 completed card, 1 coordinator node, 0 reusedSession, 4 pods in chronological order
    const bug57Cards = agg.completedPipelines.filter((p) => p.taskKey === 'AILE-BI-BUG-57')
    assert.equal(bug57Cards.length, 1, '4 rounds of AILE-BI-BUG-57 must merge into 1 completed card')
    const bug57 = bug57Cards[0]
    const bug57BotNodes = bug57.relayChain.filter((n) => n.roleKind === 'bot')
    assert.equal(bug57BotNodes.length, 1, 'Merged chain must keep exactly 1 coordinator bot node')
    assert.equal(Boolean(bug57BotNodes[0].reusedSession), false, 'Merged coordinator node must not be marked reusedSession')
    assert.deepEqual(
      (bug57BotNodes[0].workerPods ?? []).map((p) => p.agentName),
      ['builder-r1', 'verifier-r1', 'builder-r2', 'verifier-r2'],
      '4 WorkerPods must be attached in chronological order (Builder -> QA -> Rework -> Re-verify)'
    )

    // Verify AC-1 Case B: 4 taskKey-less rounds on dedicated non-shared worktree under same non-home coordinator merged into 1 card
    const wtOnlyCards = agg.completedPipelines.filter((p) => p.currentChatId === 'chat-lead-wt-only')
    assert.equal(wtOnlyCards.length, 1, '4 taskKey-less rounds on dedicated worktree + non-home coordinator must merge into 1 card')
    const wtOnlyCoordNode = wtOnlyCards[0].relayChain.find((n) => n.roleKind === 'bot')!
    assert.equal(Boolean(wtOnlyCoordNode.reusedSession), false)
    assert.deepEqual(
      (wtOnlyCoordNode.workerPods ?? []).map((p) => p.agentName),
      ['worker-s1', 'worker-s2', 'worker-s3', 'worker-s4']
    )

    // Verify AC-1 Case C: In-flight Round 4 active card includes prior settled Rounds 1..3 in chronological order
    assert.equal(agg.activePipelines.length, 1)
    assert.equal(agg.activePipelines[0].taskKey, 'ORCA-NEEDS-YOU-INBOX-REQ-63')
    const activeCoordNode = agg.activePipelines[0].relayChain.find((n) => n.roleKind === 'bot')!
    assert.deepEqual(
      (activeCoordNode.workerPods ?? []).map((p) => ({ agent: p.agentName, status: p.status })),
      [
        { agent: 'agent-r1', status: 'completed' },
        { agent: 'agent-r2', status: 'completed' },
        { agent: 'agent-r3', status: 'completed' },
        { agent: 'agent-r4', status: 'running' }
      ]
    )
    assert.equal(
      agg.completedPipelines.some((p) => p.taskKey === 'ORCA-NEEDS-YOU-INBOX-REQ-63'),
      false,
      'Prior settled rounds consumed into active card must not leak duplicate completed card'
    )

    // Verify AC-2 Case D1 & D2: Different taskKeys (`AILE-BI-BUG-101` vs `AILE-BI-BUG-102`) & Home Chat tasks remain separate with reusedSession dedup
    const mix101 = agg.completedPipelines.find((p) => p.taskKey === 'AILE-BI-BUG-101')!
    const mix102 = agg.completedPipelines.find((p) => p.taskKey === 'AILE-BI-BUG-102')!
    assert.ok(mix101 && mix102, 'Distinct multi-segment taskKeys under same coordinator must split into separate cards')
    const mixReusedFlags = [mix101, mix102].map((p) =>
      Boolean(p.relayChain.find((n) => n.roleKind === 'bot')?.reusedSession)
    )
    assert.deepEqual(
      mixReusedFlags.sort(),
      [false, true],
      'Split cross-task cards sharing non-home coordinator must retain primary vs reusedSession deduplication'
    )
    const homeCompleted = agg.completedPipelines.filter((p) => p.currentChatId === 'chat-lead-home')
    assert.equal(homeCompleted.length, 2, 'Home Chat distinct taskKey-less dispatches must stay separate')

    // Verify AC-1 End-to-End Token Diagnostics: Coordinator session + 4 Worker sessions summed accurately with 0 duplicate billing
    const env = await createSyntheticOrcaEnv()
    try {
      const sessDb = new DatabaseSync(env.sessDbPath)
      const insRec = sessDb.prepare(
        'INSERT OR REPLACE INTO agent_session_records (session_id, record_json) VALUES (?, ?)'
      )
      const claudeProjDir = path.join(env.claudeProjectsDir, 'proj-bug57')
      await fs.mkdir(claudeProjDir, { recursive: true })
      const registerClaudeBill = async (orcaSid: string, nativeId: string, inputTok: number, outTok: number) => {
        insRec.run(
          orcaSid,
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { agent: 'claude', nativeId } }]
          })
        )
        const line = JSON.stringify({
          type: 'assistant',
          timestamp: new Date(nowMs - 20_000).toISOString(),
          message: {
            id: `msg_${nativeId}_1`,
            model: 'claude-sonnet-4-6',
            usage: {
              input_tokens: inputTok,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
              output_tokens: outTok
            }
          }
        })
        await fs.writeFile(path.join(claudeProjDir, `${nativeId}.jsonl`), `${line}\n`, 'utf8')
      }
      // Coordinator = 1000 + 200 = 1200; 4 Workers = 2000+100, 3000+100, 4000+100, 5000+100 (total = 1200 + 14400 = 15600, 5 LLM calls)
      await registerClaudeBill('chat-lead-bug57', 'native-coord-57', 1000, 200)
      await registerClaudeBill('sess-b57-w1', 'native-b57-w1', 2000, 100)
      await registerClaudeBill('sess-b57-w2', 'native-b57-w2', 3000, 100)
      await registerClaudeBill('sess-b57-w3', 'native-b57-w3', 4000, 100)
      await registerClaudeBill('sess-b57-w4', 'native-b57-w4', 5000, 100)
      sessDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => nowMs
      })
      const diag = await engine.diagnosePipeline({
        pipelineKey: bug57.pipelineKey,
        taskKey: bug57.taskKey,
        title: bug57.title,
        isCompleted: true,
        updatedAt: bug57.updatedAt,
        relayChain: bug57.relayChain,
        workerPods: []
      })
      assert.equal(
        diag.badge.totalInputTokens + diag.badge.totalOutputTokens,
        15_600,
        'Coordinator (1200) + 4 Workers (14400) must sum to 15600 without duplicate billing'
      )
      assert.equal(diag.badge.llmCalls, 5, '1 coordinator call + 4 worker calls = 5 calls total')
      assert.equal(diag.totalSessionsCount, 5, '5 distinct sessions (1 coordinator + 4 workers) accounted once each')
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-63 AC-3 & AC-4: restores real automation/system trigger origins (SQLite bot_conversation_acts_for, chat metadata, orca:*/run:* handles) while preserving human owner origin', async () => {
    const nowMs = Date.parse('2026-12-28T07:30:00Z')
    const env = await createSyntheticOrcaEnv()
    try {
      const orchDb = new DatabaseSync(env.orchDbPath)
      orchDb.exec(`
        CREATE TABLE IF NOT EXISTS bot_conversation_acts_for (
          session_id TEXT PRIMARY KEY,
          acts_for TEXT,
          triggered_by TEXT,
          created_at TEXT,
          list_holder TEXT,
          automation_id TEXT
        );
      `)
      const insActs = orchDb.prepare(
        'INSERT INTO bot_conversation_acts_for (session_id, acts_for, triggered_by, automation_id) VALUES (?, ?, ?, ?)'
      )
      // 1) Scheduled automation session (`automation_id` present, even when acts_for contains owner)
      insActs.run('chat-auto- patrol'.replace(/\s+/g, ''), '[{"kind":"owner"}]', null, 'auto_daily_patrol_01')
      // 2) Normal human session (`acts_for: owner`, `automation_id: null`)
      insActs.run('chat-human-1', '[{"kind":"owner"}]', null, null)
      orchDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => nowMs
      })
      const dbOrigins = await engine.readChatTriggerOriginsForChats([
        'orca_session_id:chat-auto-patrol',
        'chat-human-1'
      ])
      assert.equal(dbOrigins.get('chat-auto-patrol')?.roleKind, 'automation')
      assert.equal(dbOrigins.get('chat-human-1')?.roleKind, 'owner')

      const bots: RawBotSummary[] = [
        { id: 'bot-ops', name: 'ops-bot', paused: false },
        { id: 'bot-dev', name: 'dev-bot', paused: false }
      ]
      const chatsByBotId = new Map<string, RawBotChat[]>([
        [
          'bot-ops',
          [
            { id: 'chat-ops-home', title: 'Home', home: true, closed: false },
            { id: 'chat-auto-patrol', title: '[OPS-10] 每日零Token巡检', home: false, closed: false },
            { id: 'chat-sys-run', title: '[OPS-20] 系统守护自动调度', home: false, closed: false },
            { id: 'chat-human-1', title: '[OPS-30] 人工发起配置调整', home: false, closed: false }
          ]
        ],
        [
          'bot-dev',
          [{ id: 'chat-dev-20', title: '[OPS-20] 自动修复执行', home: false, closed: false }]
        ]
      ])

      const agg = aggregateThreeZoneState({
        bots,
        needsYouItems: [
          {
            uid: 'uid-auto-10',
            number: 10,
            botId: 'bot-ops',
            botName: 'ops-bot',
            chatId: 'chat-auto-patrol',
            title: '[OPS-10] 巡检发现异常待确认',
            context: '定时巡检报告',
            questions: [],
            externalLinks: [],
            version: 1,
            askEventId: 'ev-10',
            askedAt: nowMs - 10_000,
            updatedAt: nowMs - 10_000,
            staleReplyWarning: null
          },
          {
            uid: 'uid-human-30',
            number: 30,
            botId: 'bot-ops',
            botName: 'ops-bot',
            chatId: 'chat-human-1',
            title: '[OPS-30] 人工发起配置待拍板',
            context: '请确认变更',
            questions: [],
            externalLinks: [],
            version: 1,
            askEventId: 'ev-30',
            askedAt: nowMs - 5_000,
            updatedAt: nowMs - 5_000,
            staleReplyWarning: null
          }
        ],
        activeItems: [
          {
            bot: bots[1],
            rawItem: {
              uid: 'uid-sys-20',
              number: 20,
              title: '[OPS-20] 自动修复执行',
              status: 'in_progress',
              chat: { id: 'chat-dev-20', kind: 'chat', title: '[OPS-20] 自动修复执行' },
              updatedAt: nowMs - 8_000
            }
          }
        ],
        closedItems: [],
        messages: [
          // System handle `run:*` initiating OPS-20 into ops-bot via entry dispatch/handoff, which then hands off to dev-bot (no human owner)
          {
            id: 'm_sys_init',
            type: 'handoff',
            from_handle: 'run:run_watchdog_20',
            to_handle: 'orca_session_id:chat-sys-run',
            subject: '[OPS-20] 自动触发告警修复',
            body: '检测到服务指标异常，自动调度修复',
            created_at: new Date(nowMs - 30_000).toISOString()
          },
          {
            id: 'm_sys_handoff',
            type: 'handoff',
            from_handle: 'orca_session_id:chat-sys-run',
            to_handle: 'orca_session_id:chat-dev-20',
            subject: '[OPS-20] 委派 dev-bot 修复',
            body: '请执行自愈脚本',
            created_at: new Date(nowMs - 20_000).toISOString()
          },
          // Noise guard for AC-4: `orca:items` notifying bot that human owner updated item 30 + `run:* -> dispatch:*` reply MUST NOT turn OPS-30 into system trigger!
          {
            id: 'm_human_owner_notice',
            type: 'status',
            from_handle: 'orca:items',
            to_handle: 'orca_session_id:chat-human-1',
            subject: 'Your owner updated (item 30 "[OPS-30] 人工发起配置待拍板")',
            body: 'Owner updated item',
            created_at: new Date(nowMs - 6_000).toISOString()
          },
          {
            id: 'm_internal_reply',
            type: 'status',
            from_handle: 'run:run_human_30',
            to_handle: 'dispatch:ctx_human_30',
            subject: 'Re: Question',
            body: 'Proceed with default',
            created_at: new Date(nowMs - 5_500).toISOString()
          }
        ],
        worktrees: [],
        chatsByBotId,
        chatTriggerOrigins: dbOrigins,
        nowMs
      })

      // AC-3a: NeedsYou item triggered by scheduled automation shows `automation` ('定时任务') as 1st hop
      const itemAuto = agg.items.find((i) => i.uid === 'uid-auto-10')!
      assert.equal(itemAuto.triggerKind, 'automation')
      assert.equal(itemAuto.relayChain?.[0]?.roleKind, 'automation')
      assert.equal(itemAuto.relayChain?.[0]?.displayName, '定时任务')
      assert.equal(itemAuto.relayChain?.[0]?.assignmentSummary, '触发定时巡检/自动调度')

      // AC-3b: Multi-hop active pipeline initiated by `run:*` system handle without owner shows `system` ('自动化触发') as 1st hop
      const pipeSys = agg.activePipelines.find((p) => p.taskKey === 'OPS-20')!
      assert.equal(pipeSys.relayChain[0]?.roleKind, 'system')
      assert.equal(pipeSys.relayChain[0]?.displayName, '自动化触发')
      assert.deepEqual(
        pipeSys.relayChain.map((n) => n.displayName),
        ['自动化触发', 'ops-bot', 'dev-bot']
      )

      // AC-4: Human-initiated item keeps `owner` ('你') as 1st hop despite `orca:items` owner-update & `run:* -> dispatch:*` status messages
      const itemHuman = agg.items.find((i) => i.uid === 'uid-human-30')!
      assert.equal(itemHuman.triggerKind, undefined)
      assert.equal(itemHuman.relayChain?.[0]?.roleKind, 'owner')
      assert.equal(itemHuman.relayChain?.[0]?.displayName, '你')
      assert.equal(itemHuman.relayChain?.[0]?.assignmentSummary, '发起需求')
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-63 QA-Round-1 Regression: P1-1 URL/hyphen/task-suffix extraction, P1-2 cross-worktree/cohabiting-parent/Bot-Item multi-round Worker merge without evaporation, and P1-3 human owner origin short-circuit & allowlist', async () => {
    // [P1-1] Exact adversarial extraction assertions from QA Round 1
    assert.equal(extractTaskKey('Check https://x.io/API-DOCS-2/g'), null)
    assert.equal(extractTaskKey('Open https://x.io/p%BC-12'), null)
    assert.equal(extractTaskKey('Fix END-TO-END-2'), null)
    assert.equal(extractBranchTaskKey('fix/login-page-bug-2'), null)
    assert.equal(
      extractBranchTaskKey('u/task-orca-needs-you-inbox-req-63-r2'),
      'ORCA-NEEDS-YOU-INBOX-REQ-63'
    )
    assert.equal(
      extractBranchTaskKey('u/task-orca-needs-you-inbox-req-63-round-2'),
      'ORCA-NEEDS-YOU-INBOX-REQ-63'
    )

    const nowMs = Date.parse('2026-12-28T08:00:00Z')
    const bots: RawBotSummary[] = [
      { id: 'bot-lead', name: 'lead-bot', paused: false },
      { id: 'bot-qa', name: 'qa-bot', paused: false }
    ]
    const chatsByBotId = new Map<string, RawBotChat[]>([
      [
        'bot-lead',
        [
          { id: 'chat-diff-wts-done', title: '无单号跨子仓全完结支线', home: false, closed: false },
          { id: 'chat-diff-wts-active', title: '无单号跨子仓在途支线', home: false, closed: false },
          { id: 'chat-cohabit-wt', title: '父子同仓协调支线', home: false, closed: false },
          { id: 'chat-bound-active-42', title: '[PROJ-42] 进行中绑单协调支线', home: false, closed: false },
          { id: 'chat-bound-done-43', title: '[PROJ-43] 已结案绑单协调支线', home: false, closed: true },
          { id: 'chat-human-cron', title: '[Cron] 修复周报定时发送', home: false, closed: false },
          { id: 'chat-human-hop1', title: '[PROJ-50] 多跳人工首棒', home: false, closed: false },
          { id: 'chat-person-alice', title: '[PROJ-51] Alice 触发会话', home: false, closed: false }
        ]
      ],
      [
        'bot-qa',
        [{ id: 'chat-human-hop2', title: '[PROJ-50] 多跳下游第2棒', home: false, closed: false }]
      ]
    ])

    // [P1-2] 1) Taskless 4 rounds across DIFFERENT child worktrees (all settled & 3 settled + 1 active);
    // 2) Dedicated worktree cohabited by parent coordinator (`parentPaneKey: null`) + child workers;
    // 3) Non-home coordinator bound to `in_progress` Bot Item #42 and `done` Bot Item #43
    const aggP12 = aggregateThreeZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        {
          bot: bots[0],
          rawItem: {
            uid: 'uid-item-42',
            number: 42,
            title: '[PROJ-42] 进行中绑单多轮派发',
            status: 'in_progress',
            chat: { id: 'chat-bound-active-42', kind: 'chat', title: '[PROJ-42] 进行中绑单协调支线' },
            updatedAt: nowMs - 5_000
          }
        }
      ],
      closedItems: [
        {
          bot: bots[0],
          rawItem: {
            uid: 'uid-item-43',
            number: 43,
            title: '[PROJ-43] 已结案绑单多轮派发',
            status: 'done',
            closeNote: '全部 4 轮验收通过',
            chat: { id: 'chat-bound-done-43', kind: 'chat', title: '[PROJ-43] 已结案绑单协调支线' },
            closedAt: nowMs - 8_000,
            updatedAt: nowMs - 8_000
          }
        }
      ],
      messages: [],
      chatsByBotId,
      nowMs,
      completedDispatches: [
        // P1-2(1a): 4 settled taskless rounds each on a DIFFERENT child worktree under `chat-diff-wts-done`
        ...[1, 2, 3, 4].map((r) => ({
          dispatchId: `ctx_dw_done_${r}`,
          taskId: `task_dw_done_${r}`,
          runId: `run_dw_done_${r}`,
          status: 'done' as const,
          taskTitle: `重构子模块步骤 ${r}`,
          summary: `跨仓完成-${r}`,
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-diff-wts-done',
          assigneeSessionId: `sess-dw-done-${r}`,
          agentName: `dw-done-w${r}`,
          worktreeId: `repo-1::/tmp/ws/dw-done-${r}`,
          dispatchedAt: nowMs - (200 - r * 20) * 1000,
          completedAt: nowMs - (190 - r * 20) * 1000
        })),
        // P1-2(1b): 3 settled taskless rounds on DIFFERENT child worktrees while Round 4 runs on a 4th worktree
        ...[1, 2, 3].map((r) => ({
          dispatchId: `ctx_dw_act_${r}`,
          taskId: `task_dw_act_${r}`,
          runId: `run_dw_act_${r}`,
          status: 'done' as const,
          taskTitle: `在途跨仓步骤 ${r}`,
          summary: `在途跨仓-${r}`,
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-diff-wts-active',
          assigneeSessionId: `sess-dw-act-${r}`,
          agentName: `dw-act-w${r}`,
          worktreeId: `repo-1::/tmp/ws/dw-act-${r}`,
          dispatchedAt: nowMs - (180 - r * 20) * 1000,
          completedAt: nowMs - (170 - r * 20) * 1000
        })),
        // P1-2(2): 3 settled taskless rounds on `repo-1::/tmp/ws/cohabit` cohabited by parent coordinator + child worker
        ...[1, 2, 3].map((r) => ({
          dispatchId: `ctx_coh_${r}`,
          taskId: `task_coh_${r}`,
          runId: `run_coh_${r}`,
          status: 'done' as const,
          taskTitle: `同仓步骤 ${r}`,
          summary: `同仓-${r}`,
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-cohabit-wt',
          assigneeSessionId: `sess-coh-${r}`,
          agentName: `coh-w${r}`,
          worktreeId: 'repo-1::/tmp/ws/cohabit',
          dispatchedAt: nowMs - (180 - r * 20) * 1000,
          completedAt: nowMs - (170 - r * 20) * 1000
        })),
        // P1-2(3a): 3 settled rounds under coordinator bound to `in_progress` Bot Item #42 (Round 4 is live below)
        ...[1, 2, 3].map((r) => ({
          dispatchId: `ctx_item42_${r}`,
          taskId: `task_item42_${r}`,
          runId: `run_item42_${r}`,
          status: 'done' as const,
          taskTitle: `[PROJ-42] Round ${r}`,
          summary: `Item42-R${r}`,
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-bound-active-42',
          assigneeSessionId: `sess-i42-${r}`,
          agentName: `i42-w${r}`,
          worktreeId: `repo-1::/tmp/ws/i42-${r}`,
          dispatchedAt: nowMs - (160 - r * 20) * 1000,
          completedAt: nowMs - (150 - r * 20) * 1000
        })),
        // P1-2(3b): 4 settled rounds under coordinator bound to `done` Bot Item #43
        ...[1, 2, 3, 4].map((r) => ({
          dispatchId: `ctx_item43_${r}`,
          taskId: `task_item43_${r}`,
          runId: `run_item43_${r}`,
          status: 'done' as const,
          taskTitle: `[PROJ-43] Round ${r}`,
          summary: `Item43-R${r}`,
          botId: 'bot-lead',
          botName: 'lead-bot',
          coordinatorChatId: 'chat-bound-done-43',
          assigneeSessionId: `sess-i43-${r}`,
          agentName: `i43-w${r}`,
          worktreeId: `repo-1::/tmp/ws/i43-${r}`,
          dispatchedAt: nowMs - (180 - r * 20) * 1000,
          completedAt: nowMs - (170 - r * 20) * 1000
        }))
      ],
      worktrees: [
        // Round 4 running for P1-2(1b) on a 4th child worktree
        {
          worktreeId: 'repo-1::/tmp/ws/dw-act-4',
          hostId: 'local',
          bot: 'bot-lead',
          isMainWorktree: false,
          branch: 'fix/refactor-step-4',
          status: 'working',
          agents: [
            {
              paneKey: 'structured-agent-session-sess-dw-act-4',
              orcaSessionId: 'orca_session_id:sess-dw-act-4',
              parentPaneKey: 'structured-agent-session-chat-diff-wts-active',
              state: 'working',
              agentType: 'dw-act-w4',
              taskTitle: '在途跨仓步骤 4',
              stateStartedAt: nowMs - 10_000,
              updatedAt: nowMs - 1_000
            }
          ]
        },
        // Cohabited worktree for P1-2(2): parent coordinator (`parentPaneKey: null`) + Round 4 child worker
        {
          worktreeId: 'repo-1::/tmp/ws/cohabit',
          hostId: 'local',
          bot: 'bot-lead',
          isMainWorktree: false,
          branch: 'fix/cohabit-work',
          status: 'working',
          agents: [
            {
              paneKey: 'structured-agent-session-chat-cohabit-wt',
              orcaSessionId: 'orca_session_id:chat-cohabit-wt',
              parentPaneKey: null,
              state: 'waiting',
              agentType: 'claude',
              conversationName: '父子同仓协调支线',
              stateStartedAt: nowMs - 200_000,
              updatedAt: nowMs - 2_000
            },
            {
              paneKey: 'structured-agent-session-sess-coh-4',
              orcaSessionId: 'orca_session_id:sess-coh-4',
              parentPaneKey: 'structured-agent-session-chat-cohabit-wt',
              state: 'working',
              agentType: 'coh-w4',
              taskTitle: '同仓步骤 4',
              stateStartedAt: nowMs - 10_000,
              updatedAt: nowMs - 1_000
            }
          ]
        },
        // Round 4 running for P1-2(3a) (`in_progress` Bot Item #42)
        {
          worktreeId: 'repo-1::/tmp/ws/i42-4',
          hostId: 'local',
          bot: 'bot-lead',
          isMainWorktree: false,
          branch: 'feat/PROJ-42-r4',
          status: 'working',
          agents: [
            {
              paneKey: 'structured-agent-session-sess-i42-4',
              orcaSessionId: 'orca_session_id:sess-i42-4',
              parentPaneKey: 'structured-agent-session-chat-bound-active-42',
              state: 'working',
              agentType: 'i42-w4',
              taskTitle: '[PROJ-42] Round 4',
              stateStartedAt: nowMs - 9_000,
              updatedAt: nowMs - 1_000
            }
          ]
        }
      ] as unknown as RawWorktreeEntry[]
    })

    // Assert P1-2(1a): 4 taskless rounds across different child worktrees -> 1 completed card, 0 reusedSession, 4 chronological pods
    const dwDoneCards = aggP12.completedPipelines.filter((p) => p.currentChatId === 'chat-diff-wts-done')
    assert.equal(dwDoneCards.length, 1)
    const dwDoneNode = dwDoneCards[0].relayChain.find((n) => n.roleKind === 'bot')!
    assert.equal(Boolean(dwDoneNode.reusedSession), false)
    assert.deepEqual(
      (dwDoneNode.workerPods ?? []).map((p) => p.agentName),
      ['dw-done-w1', 'dw-done-w2', 'dw-done-w3', 'dw-done-w4']
    )

    // Assert P1-2(1b): 3 settled + 1 active across different child worktrees -> 1 active card with all 4 pods, 0 evaporation
    const dwActCard = aggP12.activePipelines.find((p) => p.currentChatId === 'chat-diff-wts-active')!
    assert.ok(dwActCard)
    assert.deepEqual(
      dwActCard.workerPods.map((p) => p.agentName),
      ['dw-act-w1', 'dw-act-w2', 'dw-act-w3', 'dw-act-w4']
    )

    // Assert P1-2(2): Parent coordinator cohabiting child worktree -> 1 active card with all 4 pods, 0 evaporation
    const cohCard = aggP12.activePipelines.find((p) => p.currentChatId === 'chat-cohabit-wt')!
    assert.ok(cohCard)
    assert.deepEqual(
      cohCard.workerPods.map((p) => p.agentName),
      ['coh-w1', 'coh-w2', 'coh-w3', 'coh-w4']
    )

    // Assert P1-2(3a & 3b): Bound `in_progress` Item #42 and `done` Item #43 retain all 4 chronological WorkerPods
    const item42Card = aggP12.activePipelines.find((p) => p.itemNumber === 42)!
    assert.ok(item42Card)
    assert.deepEqual(
      item42Card.workerPods.map((p) => p.agentName),
      ['i42-w1', 'i42-w2', 'i42-w3', 'i42-w4']
    )
    const item43Card = aggP12.completedPipelines.find((p) => p.itemNumber === 43)!
    assert.ok(item43Card)
    const item43Node = item43Card.relayChain.find((n) => n.roleKind === 'bot')!
    assert.deepEqual(
      (item43Node.workerPods ?? []).map((p) => p.agentName),
      ['i43-w1', 'i43-w2', 'i43-w3', 'i43-w4']
    )

    // [P1-3] Human owner SQLite truth short-circuit, mid-run/downstream status immunity, and strict allowlist
    const env = await createSyntheticOrcaEnv()
    try {
      const orchDb = new DatabaseSync(env.orchDbPath)
      orchDb.exec(`
        CREATE TABLE IF NOT EXISTS bot_conversation_acts_for (
          session_id TEXT PRIMARY KEY,
          acts_for TEXT,
          triggered_by TEXT,
          created_at TEXT,
          list_holder TEXT,
          automation_id TEXT
        );
      `)
      const insActs = orchDb.prepare(
        'INSERT INTO bot_conversation_acts_for (session_id, acts_for, triggered_by, automation_id) VALUES (?, ?, ?, ?)'
      )
      insActs.run('chat-human-cron', '[{"kind":"owner"}]', null, null)
      insActs.run('chat-human-hop1', '[{"kind":"owner"}]', null, null)
      insActs.run('chat-person-alice', '[{"kind":"owner"}]', 'person:alice', null)
      orchDb.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: env.orcaDataDir,
          claudeProjectsDir: env.claudeProjectsDir,
          codexSessionsDir: env.codexSessionsDir
        },
        now: () => nowMs
      })
      const origins = await engine.readChatTriggerOriginsForChats([
        'chat-human-cron',
        'chat-human-hop1',
        'chat-person-alice'
      ])
      assert.equal(origins.get('chat-human-cron')?.roleKind, 'owner')
      assert.equal(origins.get('chat-human-hop1')?.roleKind, 'owner')
      assert.equal(origins.get('chat-person-alice')?.roleKind, 'owner', 'triggered_by="person:alice" must classify as owner, never system')

      const aggP13 = aggregateThreeZoneState({
        bots,
        needsYouItems: [
          // 1) Human chat titled `"[Cron] 修复周报定时发送"` + mid-run `orca:scheduler` status notice
          {
            uid: 'uid-cron-title-human',
            number: 90,
            botId: 'bot-lead',
            botName: 'lead-bot',
            chatId: 'chat-human-cron',
            title: '[Cron] 修复周报定时发送',
            context: '请确认修复方案',
            questions: [],
            externalLinks: [],
            version: 1,
            askEventId: 'ev-90',
            askedAt: nowMs - 5_000,
            updatedAt: nowMs - 5_000,
            staleReplyWarning: null
          },
          // 3) `triggered_by="person:alice"` human chat
          {
            uid: 'uid-alice-human',
            number: 91,
            botId: 'bot-lead',
            botName: 'lead-bot',
            chatId: 'chat-person-alice',
            title: '[PROJ-51] Alice 发起的需求',
            context: '请确认',
            questions: [],
            externalLinks: [],
            version: 1,
            askEventId: 'ev-91',
            askedAt: nowMs - 4_000,
            updatedAt: nowMs - 4_000,
            staleReplyWarning: null
          }
        ],
        activeItems: [
          // 2) Multi-hop human chain (lead-bot -> qa-bot) without explicit owner message, receiving mid-run/2nd-hop `orca:scheduler` & `run:*` status
          {
            bot: bots[1],
            rawItem: {
              uid: 'uid-multihop-50',
              number: 50,
              title: '[PROJ-50] 多跳下游验收',
              status: 'in_progress',
              chat: { id: 'chat-human-hop2', kind: 'chat', title: '[PROJ-50] 多跳下游第2棒' },
              updatedAt: nowMs - 3_000
            }
          }
        ],
        closedItems: [],
        messages: [
          {
            id: 'm_mid_sched_90',
            type: 'status',
            from_handle: 'orca:scheduler',
            to_handle: 'orca_session_id:chat-human-cron',
            subject: 'Scheduler heartbeat check',
            body: 'Status ping',
            created_at: new Date(nowMs - 8_000).toISOString()
          },
          {
            id: 'm_hop1_to_hop2',
            type: 'handoff',
            from_handle: 'orca_session_id:chat-human-hop1',
            to_handle: 'orca_session_id:chat-human-hop2',
            subject: '[PROJ-50] 提测 qa-bot',
            body: '请验收 PR',
            created_at: new Date(nowMs - 20_000).toISOString()
          },
          {
            id: 'm_downstream_run_notice',
            type: 'status',
            from_handle: 'run:run_50_sub',
            to_handle: 'orca_session_id:chat-human-hop2',
            subject: '[PROJ-50] Worker status update',
            body: 'Sub-run progress',
            created_at: new Date(nowMs - 10_000).toISOString()
          },
          {
            id: 'm_downstream_sched_handoff',
            type: 'handoff',
            from_handle: 'orca:scheduler',
            to_handle: 'orca_session_id:chat-human-hop2',
            subject: '[PROJ-50] Downstream reminder',
            body: 'Reminder on 2nd hop',
            created_at: new Date(nowMs - 9_000).toISOString()
          }
        ],
        worktrees: [],
        chatsByBotId,
        chatTriggerOrigins: origins,
        nowMs
      })

      const cronHumanItem = aggP13.items.find((i) => i.uid === 'uid-cron-title-human')!
      assert.equal(cronHumanItem.triggerKind, undefined)
      assert.equal(cronHumanItem.relayChain?.[0]?.roleKind, 'owner')
      assert.equal(cronHumanItem.relayChain?.[0]?.displayName, '你')

      const aliceItem = aggP13.items.find((i) => i.uid === 'uid-alice-human')!
      assert.equal(aliceItem.triggerKind, undefined)
      assert.equal(aliceItem.relayChain?.[0]?.roleKind, 'owner')
      assert.equal(aliceItem.relayChain?.[0]?.displayName, '你')

      const multiHop50 = aggP13.activePipelines.find((p) => p.taskKey === 'PROJ-50')!
      assert.deepEqual(
        multiHop50.relayChain.map((n) => ({ roleKind: n.roleKind, name: n.displayName })),
        [
          { roleKind: 'bot', name: 'lead-bot' },
          { roleKind: 'bot', name: 'qa-bot' }
        ],
        'Multi-hop human chain without explicit owner event must keep its original 1st-hop Bot without prepending fake automation/system node'
      )
    } finally {
      await env.cleanup()
    }
  })

  test('REQ-64 AC-1 & AC-2: active structworker terminal binding from SQLite, terminal switch navigated:false fallback to worktree activate, and cleaned-worktree + coordinator metadata decoration', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nyi-req64-'))
    try {
      const orchDbPath = path.join(tmpDir, 'orchestration.db')
      const sessDbPath = path.join(tmpDir, 'agent-session-domain.db')
      const nowMs = 1_776_910_000_000

      const orchDb = new DatabaseSync(orchDbPath)
      try {
        orchDb.exec(`
          CREATE TABLE tasks (
            id TEXT PRIMARY KEY,
            task_title TEXT,
            display_name TEXT,
            status TEXT,
            result TEXT
          );
          CREATE TABLE runs (
            id TEXT PRIMARY KEY,
            objective TEXT,
            coordinator_orca_session_id TEXT
          );
          CREATE TABLE dispatch_contexts (
            id TEXT PRIMARY KEY,
            run_id TEXT,
            task_id TEXT,
            status TEXT,
            termination_reason TEXT,
            assignee_handle TEXT,
            assignee_pane_key TEXT,
            assignee_orca_session_id TEXT,
            creator_orca_session_id TEXT,
            dispatched_at INTEGER,
            completed_at INTEGER,
            follow_up_of_dispatch_id TEXT,
            creator_dispatch_id TEXT,
            host_scope TEXT
          );
          CREATE TABLE worker_terminal_resources (
            id TEXT PRIMARY KEY,
            origin_dispatch_id TEXT,
            owner_dispatch_id TEXT,
            worktree_id TEXT,
            terminal_handle TEXT,
            pane_key TEXT,
            host_scope TEXT,
            ownership_state TEXT,
            release_state TEXT
          );
        `)
        // 1) Running supervised worker with active structworker handle (note: pane_key suffix differs from worktree ps, matching real Orca runtime)
        orchDb
          .prepare(
            `INSERT INTO dispatch_contexts (id, run_id, task_id, status, assignee_handle, assignee_pane_key, assignee_orca_session_id, creator_orca_session_id, dispatched_at, completed_at, host_scope)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            'ctx_live_64',
            'run_64',
            'task_live_64',
            'dispatched',
            'structworker_live_handle_64',
            'structured-agent-session-sess-worker-64:db-suffix-1',
            'sess-worker-64',
            'chat-coord-64',
            nowMs - 20_000,
            null,
            '{"kind":"local","hostId":"local"}'
          )
        orchDb
          .prepare(
            `INSERT INTO worker_terminal_resources (id, origin_dispatch_id, owner_dispatch_id, worktree_id, terminal_handle, pane_key, host_scope, ownership_state, release_state)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            'wtr_live_64',
            'ctx_live_64',
            'ctx_live_64',
            'repo-inbox::/tmp/nonexistent-live-in-ps-64',
            'structworker_live_handle_64',
            'structured-agent-session-sess-worker-64:db-suffix-1',
            '{"kind":"local","hostId":"local"}',
            'owned',
            'not_requested'
          )

        // 2) Settled worker whose terminal was released and worktree was cleaned (missing from worktree ps and disk)
        orchDb
          .prepare(`INSERT INTO tasks (id, task_title, display_name, status, result) VALUES (?, ?, ?, ?, ?)`)
          .run('task_done_64', '[ORCA-NEEDS-YOU-INBOX-REQ-60] 历史已完成任务', '历史任务', 'succeeded', '已完成交付')
        orchDb
          .prepare(
            `INSERT INTO dispatch_contexts (id, run_id, task_id, status, assignee_handle, assignee_pane_key, assignee_orca_session_id, creator_orca_session_id, dispatched_at, completed_at, host_scope)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            'ctx_done_64',
            'run_done_64',
            'task_done_64',
            'completed',
            'structworker_released_handle_60',
            'structured-agent-session-sess-done-60:db-suffix-2',
            'sess-done-60',
            'chat-coord-done-60',
            nowMs - 90_000,
            nowMs - 30_000,
            '{"kind":"local","hostId":"local"}'
          )
        orchDb
          .prepare(
            `INSERT INTO worker_terminal_resources (id, origin_dispatch_id, owner_dispatch_id, worktree_id, terminal_handle, pane_key, host_scope, ownership_state, release_state)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            'wtr_done_64',
            'ctx_done_64',
            'ctx_done_64',
            'repo-inbox::/tmp/nonexistent-cleaned-wt-60',
            'structworker_released_handle_60',
            'structured-agent-session-sess-done-60:db-suffix-2',
            '{"kind":"local","hostId":"local"}',
            'released',
            'released'
          )
      } finally {
        orchDb.close()
      }

      const sessDb = new DatabaseSync(sessDbPath)
      try {
        sessDb.exec(`CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);`)
        sessDb
          .prepare(`INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)`)
          .run(
            'sess-done-60',
            JSON.stringify({
              provider: 'codex',
              location: { workspaceId: 'repo-inbox::/tmp/nonexistent-cleaned-wt-60' }
            })
          )
        sessDb
          .prepare(`INSERT INTO agent_session_records (session_id, record_json) VALUES (?, ?)`)
          .run(
            'chat-coord-done-60',
            JSON.stringify({
              provider: 'antigravity',
              conversationName: 'REQ-60 协调会话'
            })
          )
      } finally {
        sessDb.close()
      }

      let switchResponseMode: 'navigated_true' | 'navigated_false' | 'stale_err' = 'navigated_true'
      let worktreeActivateOk = true
      const switchCalls: string[] = []
      const activateCalls: string[] = []

      const { runner } = createFakeRunner((args) => {
        if (args[0] === 'bot' && args[1] === 'list') {
          return okJson({ bots: [{ id: 'bot-dev', name: 'dev-bot', state: 'active' }] })
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return okJson({ items: [], nextCursor: null })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          return okJson({
            chats: [
              { id: 'chat-coord-64', title: '[ORCA-NEEDS-YOU-INBOX-REQ-64] 开发协调', home: false, closed: false },
              { id: 'chat-coord-done-60', title: '[ORCA-NEEDS-YOU-INBOX-REQ-60] 历史协调', home: false, closed: true }
            ]
          })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return okJson({ messages: [] })
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return okJson({
            worktrees: [
              {
                worktreeId: 'repo-inbox::/tmp/nonexistent-live-in-ps-64',
                workspaceKind: 'git',
                hostId: 'local',
                bot: 'bot-dev',
                branch: 'refs/heads/feat/task-orca-needs-you-inbox-req-64',
                agents: [
                  {
                    paneKey: 'structured-agent-session-sess-worker-64:ps-suffix-9',
                    orcaSessionId: 'sess-worker-64',
                    parentPaneKey: 'structured-agent-session-chat-coord-64:coord-1',
                    state: 'working',
                    agentType: 'antigravity',
                    prompt: 'Your task ID is: task_live_64\n--dispatch-id ctx_live_64\n=== TASK ===\nBuilder REQ-64',
                    stateStartedAt: nowMs - 20_000,
                    updatedAt: nowMs - 1_000
                  }
                ]
              }
            ]
          })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          // `terminal list` only returns regular PTYs, NOT `structworker_*`
          return okJson({ terminals: [] })
        }
        if (args[0] === 'terminal' && args[1] === 'switch') {
          const handle = args[args.indexOf('--terminal') + 1] ?? ''
          switchCalls.push(handle)
          if (switchResponseMode === 'stale_err') {
            return errJson('terminal_handle_stale', 'No live terminal matches')
          }
          return okJson({
            focus: { navigated: switchResponseMode === 'navigated_true' }
          })
        }
        if (args[0] === 'worktree' && args[1] === 'activate') {
          const wt = args[args.indexOf('--worktree') + 1] ?? ''
          activateCalls.push(wt)
          return worktreeActivateOk
            ? okJson({ activated: true })
            : errJson('worktree_not_found', 'Worktree removed')
        }
        return okJson({})
      })

      workerModule.setWorkerTestDeps({
        cliRunner: runner,
        now: () => nowMs,
        orcaDataDir: tmpDir
      })
      const host = mockHost()
      const worker = await mountWorker(workerModule, { host })

      try {
        const snap = (await worker.request('inbox.refresh')) as InboxSnapshot
        assert.equal(snap.activePipelines.length, 1)
        const livePod = snap.activePipelines[0].workerPods[0]
        assert.equal(
          livePod.terminalHandle,
          'structworker_live_handle_64',
          'Running worker must bind active structworker_* handle from SQLite even when paneKey suffix differs'
        )
        assert.equal(
          livePod.worktreeCleaned,
          undefined,
          'Worktree present in worktree ps must NOT be marked cleaned'
        )
        assert.equal(livePod.coordinatorBotId, 'bot-dev')
        assert.equal(livePod.coordinatorChatId, 'chat-coord-64')

        assert.equal(snap.completedPipelines?.length, 1)
        const settledPod = snap.completedPipelines![0].relayChain.flatMap((n) => n.workerPods ?? [])[0]
        assert.equal(
          settledPod.terminalHandle,
          null,
          'Released structworker_* handle must NOT bind to completed worker'
        )
        assert.equal(
          settledPod.worktreeCleaned,
          true,
          'Worktree absent from worktree ps and missing on disk must be marked worktreeCleaned: true'
        )
        assert.equal(
          settledPod.coordinatorBotId,
          null,
          'Closed coordinator session (closed: true) must NOT be exposed as an openable coordinator fallback'
        )
        assert.equal(settledPod.coordinatorChatId, null)
        assert.equal(settledPod.coordinatorUnavailableReason, 'chat_closed')

        // Focus strategy 1: structworker switch succeeds with navigated: true -> method: 'terminal'
        switchResponseMode = 'navigated_true'
        const r1 = await worker.request('inbox.focusWorker', {
          terminalHandle: livePod.terminalHandle,
          worktreeId: livePod.worktreeId,
          workspaceKind: 'worktree'
        })
        assert.deepEqual(r1, { ok: true, method: 'terminal' })
        assert.deepEqual(switchCalls, ['structworker_live_handle_64'])
        assert.deepEqual(activateCalls, [])

        // Focus strategy 2: structworker switch returns ok:true with focus.navigated:false -> falls back to worktree activate
        switchResponseMode = 'navigated_false'
        const r2 = await worker.request('inbox.focusWorker', {
          terminalHandle: livePod.terminalHandle,
          worktreeId: livePod.worktreeId,
          workspaceKind: 'worktree'
        })
        assert.deepEqual(r2, { ok: true, method: 'worktree' })
        assert.equal(switchCalls.length, 2)
        assert.deepEqual(activateCalls, ['repo-inbox::/tmp/nonexistent-live-in-ps-64'])

        // Focus strategy 3: structworker switch returns terminal_handle_stale AND worktree activate fails -> explicit cleaned error
        switchResponseMode = 'stale_err'
        worktreeActivateOk = false
        await assert.rejects(
          () =>
            worker.request('inbox.focusWorker', {
              terminalHandle: livePod.terminalHandle,
              worktreeId: 'repo-inbox::/tmp/nonexistent-cleaned-wt-60',
              workspaceKind: 'worktree'
            }),
          (err: unknown) =>
            (err as { code?: string }).code === 'unavailable' &&
            /已清理或不可用/.test(String((err as { message?: string }).message))
        )
      } finally {
        await worker.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('REQ-64 AC-3: canonicalizes short and full taskKeys (e.g. REQ-56 <-> ORCA-NEEDS-YOU-INBOX-REQ-56) within same coordinator session or same repo without false cross-repo/cross-ticket merges', () => {
    const nowMs = 1_776_920_000_000
    const bots: RawBotSummary[] = [
      { id: 'bot-pm', name: 'pm-bot' },
      { id: 'bot-dev', name: 'dev-bot' }
    ]

    // 1. Pure helper boundary & negative checks
    assert.equal(areTaskKeysSuffixCompatible('REQ-56', 'ORCA-NEEDS-YOU-INBOX-REQ-56'), true)
    assert.equal(areTaskKeysSuffixCompatible('ORCA-NEEDS-YOU-INBOX-REQ-56', 'REQ-56'), true)
    assert.equal(areTaskKeysSuffixCompatible('INBOX-REQ-56', 'ORCA-NEEDS-YOU-INBOX-REQ-56'), true)
    assert.equal(areTaskKeysSuffixCompatible('REQ-56', 'ORCA-NEEDS-YOU-INBOX-REQ-57'), false)
    assert.equal(areTaskKeysSuffixCompatible('REQ-6', 'ORCA-NEEDS-YOU-INBOX-REQ-56'), false)
    assert.equal(areTaskKeysSuffixCompatible('BUG-56', 'ORCA-NEEDS-YOU-INBOX-REQ-56'), false)
    assert.equal(areTaskKeysSuffixCompatible('OTHER-APP-REQ-56', 'ORCA-NEEDS-YOU-INBOX-REQ-56'), false)
    assert.equal(
      pickCanonicalTaskKey('REQ-56', 'ORCA-NEEDS-YOU-INBOX-REQ-56'),
      'ORCA-NEEDS-YOU-INBOX-REQ-56'
    )
    assert.equal(
      extractFullTaskKeyNamespaceSlug('ORCA-NEEDS-YOU-INBOX-REQ-56'),
      'orca-needs-you-inbox'
    )
    assert.equal(extractFullTaskKeyNamespaceSlug('REQ-56'), null)
    assert.ok(
      extractRepoIdentityKeys({
        worktreeId: 'repo-uuid-1::/Users/tester/orca/workspaces/orca-needs-you-inbox/task-req-56'
      }).includes('repo-slug:orca-needs-you-inbox')
    )

    // 2. Positive Case A: Same coordinator session (and upstream handoff chain) merges short `[REQ-56]` item with full `ORCA-NEEDS-YOU-INBOX-REQ-56` worker
    const chatsSameCoord = new Map<string, readonly RawBotChat[]>([
      ['bot-pm', [{ id: 'chat-pm-56', title: '[REQ-56] 需求立项', home: false, closed: false }]],
      ['bot-dev', [{ id: 'chat-dev-56', title: '[REQ-56] 开发实现', home: false, closed: false }]]
    ])
    const aggSameCoord = aggregateThreeZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        {
          bot: bots[1],
          rawItem: {
            uid: 'uid-dev-56',
            number: 56,
            title: '[REQ-56] 开发聚焦降级与单号归一',
            status: 'in_progress',
            chat: { id: 'chat-dev-56', kind: 'chat', title: '[REQ-56] 开发实现' },
            updatedAt: nowMs - 5_000
          }
        }
      ],
      closedItems: [
        {
          bot: bots[0],
          rawItem: {
            uid: 'uid-pm-56',
            number: 12,
            title: '[REQ-56] 需求拆解',
            status: 'done',
            chat: { id: 'chat-pm-56', kind: 'chat', title: '[REQ-56] 需求立项' },
            updatedAt: nowMs - 30_000,
            closedAt: nowMs - 25_000
          }
        }
      ],
      messages: [
        {
          id: 'm-handoff-56',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-pm-56',
          to_handle: 'orca_session_id:chat-dev-56',
          subject: '[REQ-56] 移交开发',
          body: '请按规格实现',
          created_at: new Date(nowMs - 24_000).toISOString()
        }
      ],
      worktrees: [
        {
          worktreeId: 'repo-inbox::/tmp/orca/workspaces/orca-needs-you-inbox/task-orca-needs-you-inbox-req-56',
          workspaceKind: 'git',
          hostId: 'local',
          bot: 'bot-dev',
          branch: 'refs/heads/feat/task-orca-needs-you-inbox-req-56',
          agents: [
            {
              paneKey: 'structured-agent-session-worker-56:1',
              orcaSessionId: 'worker-56',
              parentPaneKey: 'structured-agent-session-chat-dev-56:1',
              state: 'working',
              agentType: 'codex',
              taskTitle: 'Builder: ORCA-NEEDS-YOU-INBOX-REQ-56',
              stateStartedAt: nowMs - 10_000,
              updatedAt: nowMs - 1_000
            }
          ]
        }
      ],
      chatsByBotId: chatsSameCoord,
      completedDispatches: [
        {
          dispatchId: 'ctx_r1_short_56',
          taskId: 'task_r1_56',
          status: 'done',
          taskTitle: '[REQ-56] 第一轮实现',
          botId: 'bot-dev',
          botName: 'dev-bot',
          coordinatorChatId: 'chat-dev-56',
          assigneeSessionId: 'worker-56-r1',
          agentName: 'claude',
          worktreeId: 'repo-inbox::/tmp/orca/workspaces/orca-needs-you-inbox/task-req-56',
          dispatchedAt: nowMs - 50_000,
          completedAt: nowMs - 20_000
        }
      ],
      nowMs
    })

    assert.equal(aggSameCoord.activePipelines.length, 1, 'Short & full taskKeys in same session must merge into 1 active card')
    assert.equal(aggSameCoord.completedPipelines.length, 0, 'Prior short-key round must not leak as a 2nd card in completed zone')
    assert.equal(aggSameCoord.activePipelines[0].taskKey, 'ORCA-NEEDS-YOU-INBOX-REQ-56')
    assert.equal(aggSameCoord.activePipelines[0].workerPods.length, 2, 'Both R1 short-key pod and R2 full-key pod attach to the single card')

    // 3. Positive Case B: Cross-session within the SAME repository merges short `REQ-56` and full `ORCA-NEEDS-YOU-INBOX-REQ-56`
    const chatsCrossSessionSameRepo = new Map<string, readonly RawBotChat[]>([
      [
        'bot-dev',
        [
          { id: 'chat-old-56', title: '[REQ-56] 历史会话', home: false, closed: true },
          { id: 'chat-new-56', title: '[ORCA-NEEDS-YOU-INBOX-REQ-56] 新调度会话', home: false, closed: false }
        ]
      ]
    ])
    const aggSameRepo = aggregateThreeZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        {
          bot: bots[1],
          rawItem: {
            uid: 'uid-new-56',
            number: 58,
            title: '[ORCA-NEEDS-YOU-INBOX-REQ-56] 第二棒推进',
            description: '关联 PR: https://github.com/acme/orca-needs-you-inbox/pull/56',
            status: 'in_progress',
            chat: { id: 'chat-new-56', kind: 'chat', title: '[ORCA-NEEDS-YOU-INBOX-REQ-56] 新调度会话' },
            updatedAt: nowMs - 2_000
          }
        }
      ],
      closedItems: [
        {
          bot: bots[1],
          rawItem: {
            uid: 'uid-old-56',
            number: 55,
            title: '[REQ-56] 第一棒已完成',
            description: '首轮 PR: https://github.com/acme/orca-needs-you-inbox/pull/55',
            status: 'done',
            chat: { id: 'chat-old-56', kind: 'chat', title: '[REQ-56] 历史会话' },
            updatedAt: nowMs - 40_000,
            closedAt: nowMs - 35_000
          }
        }
      ],
      messages: [],
      worktrees: [],
      chatsByBotId: chatsCrossSessionSameRepo,
      completedDispatches: [
        {
          dispatchId: 'ctx_old_wt_56',
          taskId: 'task_old_wt_56',
          status: 'done',
          taskTitle: '[REQ-56] 旧会话独立派单',
          botId: 'bot-dev',
          botName: 'dev-bot',
          coordinatorChatId: 'chat-old-standalone-56',
          assigneeSessionId: 'sess-old-standalone-56',
          agentName: 'codex',
          worktreeId: 'repo-inbox::/tmp/orca/workspaces/orca-needs-you-inbox/task-req-56',
          dispatchedAt: nowMs - 60_000,
          completedAt: nowMs - 45_000
        }
      ],
      nowMs
    })
    assert.equal(aggSameRepo.activePipelines.length, 1, 'Same-repo short & full taskKeys across sessions must merge into 1 card')
    assert.equal(aggSameRepo.completedPipelines.length, 0, 'Same-repo historical short-key card must not split into a 2nd completed card')
    assert.equal(aggSameRepo.activePipelines[0].taskKey, 'ORCA-NEEDS-YOU-INBOX-REQ-56')

    // 4. Negative Cases:
    // (a) Different repository `other-app` `[REQ-56]` vs `orca-needs-you-inbox` `[ORCA-NEEDS-YOU-INBOX-REQ-56]` -> MUST NOT MERGE
    // (b) Unrelated isolated `[REQ-56]` without repo or shared chat -> MUST NOT MERGE
    // (c) Different ticket number/type in same repo/session (`[REQ-57]` & `[BUG-56]`) -> MUST NOT MERGE
    const chatsNeg = new Map<string, readonly RawBotChat[]>([
      [
        'bot-dev',
        [
          { id: 'chat-inbox-56', title: '[ORCA-NEEDS-YOU-INBOX-REQ-56] 收件箱任务', home: false, closed: false },
          { id: 'chat-other-repo-56', title: '[REQ-56] 另一仓库同编号任务', home: false, closed: false },
          { id: 'chat-inbox-58', title: '[ORCA-NEEDS-YOU-INBOX-REQ-58] 收件箱任务58', home: false, closed: false },
          { id: 'chat-orphan-58', title: '[REQ-58] 无仓库关联任务58', home: false, closed: false },
          { id: 'chat-inbox-57', title: '[REQ-57] 同仓异号任务', home: false, closed: false },
          { id: 'chat-inbox-bug56', title: '[BUG-56] 同仓异类型任务', home: false, closed: false }
        ]
      ]
    ])
    const aggNeg = aggregateThreeZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        {
          bot: bots[1],
          rawItem: {
            uid: 'uid-neg-inbox-56',
            number: 101,
            title: '[ORCA-NEEDS-YOU-INBOX-REQ-56] 收件箱主单',
            description: 'https://github.com/acme/orca-needs-you-inbox/pull/101',
            status: 'in_progress',
            chat: { id: 'chat-inbox-56', kind: 'chat', title: '[ORCA-NEEDS-YOU-INBOX-REQ-56] 收件箱任务' },
            updatedAt: nowMs - 1_000
          }
        },
        {
          bot: bots[1],
          rawItem: {
            uid: 'uid-neg-other-56',
            number: 102,
            title: '[REQ-56] 另一仓库任务',
            description: 'https://github.com/acme/other-app/pull/56',
            status: 'in_progress',
            chat: { id: 'chat-other-repo-56', kind: 'chat', title: '[REQ-56] 另一仓库同编号任务' },
            updatedAt: nowMs - 2_000
          }
        },
        {
          bot: bots[1],
          rawItem: {
            uid: 'uid-neg-inbox-58',
            number: 106,
            title: '[ORCA-NEEDS-YOU-INBOX-REQ-58] 收件箱主单58',
            description: 'https://github.com/acme/orca-needs-you-inbox/pull/106',
            status: 'in_progress',
            chat: { id: 'chat-inbox-58', kind: 'chat', title: '[ORCA-NEEDS-YOU-INBOX-REQ-58] 收件箱任务58' },
            updatedAt: nowMs - 2_500
          }
        },
        {
          bot: bots[1],
          rawItem: {
            uid: 'uid-neg-orphan-58',
            number: 103,
            title: '[REQ-58] 无仓无共享会话孤立单',
            status: 'in_progress',
            chat: { id: 'chat-orphan-58', kind: 'chat', title: '[REQ-58] 无仓库关联任务58' },
            updatedAt: nowMs - 3_000
          }
        },
        {
          bot: bots[1],
          rawItem: {
            uid: 'uid-neg-inbox-57',
            number: 104,
            title: '[REQ-57] 同仓不同编号',
            description: 'https://github.com/acme/orca-needs-you-inbox/pull/104',
            status: 'in_progress',
            chat: { id: 'chat-inbox-57', kind: 'chat', title: '[REQ-57] 同仓异号任务' },
            updatedAt: nowMs - 4_000
          }
        },
        {
          bot: bots[1],
          rawItem: {
            uid: 'uid-neg-inbox-bug56',
            number: 105,
            title: '[BUG-56] 同仓不同类型',
            description: 'https://github.com/acme/orca-needs-you-inbox/pull/105',
            status: 'in_progress',
            chat: { id: 'chat-inbox-bug56', kind: 'chat', title: '[BUG-56] 同仓异类型任务' },
            updatedAt: nowMs - 5_000
          }
        }
      ],
      closedItems: [],
      messages: [],
      worktrees: [],
      chatsByBotId: chatsNeg,
      nowMs
    })

    assert.equal(
      aggNeg.activePipelines.length,
      6,
      'Cross-repo REQ-56, repo-less isolated REQ-58, REQ-57, and BUG-56 must remain 6 distinct cards without false merging'
    )
  })

  test('REQ-64 QA Round 1 Regression (P1-1, P1-2, P1-3 & P2-1~3): isolates cross-repo identical short taskKeys with disambiguated pipelineKeys, preserves R1 Token + item_links across merged short/full rounds, blocks resurrected dead structworker handles & Home/closed coordinator fallbacks, and guards remote hostId + folder-workspace focus', async () => {
    const nowMs = 1_776_940_000_000
    const bots: RawBotSummary[] = [
      { id: 'bot-dev', name: 'dev-bot' },
      { id: 'bot-ops', name: 'ops-bot' }
    ]

    // 1. [P1-1] Two different repositories both using identical bare short key `REQ-56` MUST NOT merge in Active or Completed zones
    assert.equal(
      doRepoIdentitiesConflict(
        new Set(['repo-full:github.com/acme/repo-alpha', 'repo-slug:repo-alpha']),
        new Set(['repo-full:github.com/acme/repo-beta', 'repo-slug:repo-beta'])
      ),
      true
    )
    const aggCrossRepoShort = aggregateThreeZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        {
          bot: bots[0],
          rawItem: {
            uid: 'u-alpha-56',
            number: 10,
            title: '[REQ-56] Repo Alpha feature',
            description: 'https://github.com/acme/repo-alpha/pull/10',
            status: 'in_progress',
            chat: { id: 'c-alpha-56', kind: 'chat', title: '[REQ-56] Repo Alpha' },
            updatedAt: nowMs - 2_000
          }
        },
        {
          bot: bots[1],
          rawItem: {
            uid: 'u-beta-56',
            number: 20,
            title: '[REQ-56] Repo Beta feature',
            description: 'https://github.com/acme/repo-beta/pull/20',
            status: 'in_progress',
            chat: { id: 'c-beta-56', kind: 'chat', title: '[REQ-56] Repo Beta' },
            updatedAt: nowMs - 1_000
          }
        }
      ],
      closedItems: [],
      messages: [],
      worktrees: [
        // [P2-1] Remote host worktree must NOT be marked `worktreeCleaned` by local `isWorktreeCleaned`
        {
          worktreeId: 'repo-alpha::/tmp/ws/repo-alpha/task-req-56',
          workspaceKind: 'git',
          hostId: 'local',
          bot: 'bot-dev',
          branch: 'feat/task-req-56',
          agents: [
            {
              paneKey: 'structured-agent-session-w-alpha:1',
              orcaSessionId: 'w-alpha',
              parentPaneKey: 'structured-agent-session-c-alpha-56:1',
              state: 'working',
              agentType: 'codex',
              taskTitle: '[REQ-56] Alpha worker',
              stateStartedAt: nowMs - 5_000,
              updatedAt: nowMs - 1_000
            }
          ]
        }
      ],
      completedDispatches: [
        // A third repo `repo-gamma` with settled standalone `REQ-56` must NOT be swallowed by active `repo-alpha`/`repo-beta` `REQ-56`
        {
          dispatchId: 'ctx_gamma_56',
          taskId: 'task_gamma_56',
          status: 'done',
          taskTitle: '[REQ-56] Repo Gamma standalone done',
          resultMarkdown: 'Merged https://github.com/acme/repo-gamma/pull/30',
          botId: 'bot-dev',
          botName: 'dev-bot',
          coordinatorChatId: 'c-home-dev',
          assigneeSessionId: 's-gamma-56',
          agentName: 'claude',
          worktreeId: 'repo-gamma::/tmp/orca/workspaces/repo-gamma/task-req-56',
          dispatchedAt: nowMs - 30_000,
          completedAt: nowMs - 10_000
        }
      ],
      chatsByBotId: new Map<string, readonly RawBotChat[]>([
        [
          'bot-dev',
          [
            { id: 'c-alpha-56', title: '[REQ-56] Repo Alpha', home: false, closed: false },
            { id: 'c-home-dev', title: 'Home', home: true, closed: false }
          ]
        ],
        ['bot-ops', [{ id: 'c-beta-56', title: '[REQ-56] Repo Beta', home: false, closed: false }]]
      ]),
      isWorktreeCleaned: (wtId) => wtId.includes('repo-gamma'),
      nowMs
    })

    assert.equal(
      aggCrossRepoShort.activePipelines.length,
      2,
      'Two different repositories both using short key REQ-56 must stay 2 distinct active cards'
    )
    assert.notEqual(
      aggCrossRepoShort.activePipelines[0].pipelineKey,
      aggCrossRepoShort.activePipelines[1].pipelineKey,
      'Cross-repo REQ-56 cards must have disambiguated distinct pipelineKeys'
    )
    assert.equal(
      aggCrossRepoShort.completedPipelines.length,
      1,
      'Repo Gamma settled standalone REQ-56 must not be swallowed by Repo Alpha/Beta active REQ-56'
    )
    const gammaPod = aggCrossRepoShort.completedPipelines[0].relayChain.flatMap((n) => n.workerPods ?? [])[0]
    assert.equal(
      gammaPod.coordinatorChatId,
      null,
      'Home Chat coordinator must NOT be exposed as coordinator fallback target'
    )
    assert.equal(gammaPod.coordinatorUnavailableReason, 'home_chat')

    // [P2-1] Remote host pod check
    const aggRemotePod = aggregateThreeZoneState({
      bots: [bots[0]],
      needsYouItems: [
        {
          uid: 'u-remote-pod',
          number: 77,
          botId: 'bot-dev',
          botName: 'dev-bot',
          chatId: 'c-remote-77',
          isHomeChat: false,
          title: '[PROJ-77] Remote worker check',
          context: '',
          questions: [],
          externalLinks: [],
          askedAt: nowMs - 5_000,
          updatedAt: nowMs - 1_000,
          version: 1,
          askEventId: 'ask-77',
          staleReplyWarning: null,
          workerPods: [
            {
              podId: 'pod-remote-1',
              status: 'running',
              agentName: 'codex',
              branch: 'feat/remote',
              taskSummary: 'Remote pod',
              startedAt: nowMs - 5_000,
              terminalHandle: null,
              worktreeId: 'remote-repo::/remote/path/wt',
              workspaceKind: 'worktree',
              hostId: 'runtime:paired-remote'
            }
          ]
        }
      ],
      activeItems: [],
      closedItems: [],
      messages: [],
      worktrees: [],
      chatsByBotId: new Map([['bot-dev', [{ id: 'c-remote-77', title: '[PROJ-77]', home: false, closed: false }]]]),
      isWorktreeCleaned: () => true,
      nowMs
    })
    assert.equal(
      aggRemotePod.items[0].workerPods?.[0]?.worktreeCleaned,
      undefined,
      'Non-local hostId pod must NOT be falsely marked worktreeCleaned by local worktree check'
    )

    // [P2-2] Full key with only `repo-id:` + `fullNamespaceSlug` matches short key with `repo-slug:`
    const aggIdPlusNs = aggregateThreeZoneState({
      bots: [bots[0]],
      needsYouItems: [],
      activeItems: [
        {
          bot: bots[0],
          rawItem: {
            uid: 'u-short-slug',
            number: 81,
            title: '[REQ-81] Short key with GitHub URL',
            description: 'https://github.com/acme/orca-needs-you-inbox/pull/81',
            status: 'in_progress',
            chat: { id: 'c-81-a', kind: 'chat', title: '[REQ-81] Step 1' },
            updatedAt: nowMs - 2_000
          }
        }
      ],
      closedItems: [],
      messages: [],
      worktrees: [],
      completedDispatches: [
        {
          dispatchId: 'ctx_81_full_id_only',
          taskId: 'task_81',
          status: 'done',
          taskTitle: 'Builder: ORCA-NEEDS-YOU-INBOX-REQ-81',
          botId: 'bot-dev',
          botName: 'dev-bot',
          coordinatorChatId: 'c-81-b',
          assigneeSessionId: 's-81-b',
          agentName: 'codex',
          worktreeId: 'uuid-custom-repo::/tmp/custom-flat-dir',
          dispatchedAt: nowMs - 20_000,
          completedAt: nowMs - 10_000
        }
      ],
      chatsByBotId: new Map([
        [
          'bot-dev',
          [
            { id: 'c-81-a', title: '[REQ-81] Step 1', home: false, closed: false },
            { id: 'c-81-b', title: '[ORCA-NEEDS-YOU-INBOX-REQ-81] Step 0', home: false, closed: true }
          ]
        ]
      ]),
      nowMs
    })
    assert.equal(aggIdPlusNs.activePipelines.length, 1)
    assert.equal(aggIdPlusNs.activePipelines[0].taskKey, 'ORCA-NEEDS-YOU-INBOX-REQ-81')
    assert.equal(aggIdPlusNs.completedPipelines.length, 0)

    // 2. [P1-2, P1-3 & P2-3] Merged short+full Token preservation (including R1 item_links), dead structworker handle blocking, and folder-workspace stale terminal error copy
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nyi-req64-r1-'))
    try {
      const claudeDir = path.join(tmpDir, 'claude', 'proj')
      await fs.mkdir(claudeDir, { recursive: true })
      const coordClaudeId = '11111111-2222-4222-8222-aaaaaaaaaaaa'
      const subClaudeId = '11111111-2222-4222-8222-bbbbbbbbbbbb'
      await fs.writeFile(
        path.join(claudeDir, `${coordClaudeId}.jsonl`),
        [
          JSON.stringify({
            timestamp: new Date(nowMs - 40_000).toISOString(),
            message: { id: 'm-r1', model: 'claude-sonnet-4-6', usage: { input_tokens: 10_000, output_tokens: 1_000 } }
          }),
          JSON.stringify({
            timestamp: new Date(nowMs - 5_000).toISOString(),
            message: { id: 'm-r2', model: 'claude-sonnet-4-6', usage: { input_tokens: 20_000, output_tokens: 2_000 } }
          })
        ].join('\n'),
        'utf8'
      )
      await fs.writeFile(
        path.join(claudeDir, `${subClaudeId}.jsonl`),
        JSON.stringify({
          timestamp: new Date(nowMs - 35_000).toISOString(),
          message: { id: 'm-sub', model: 'claude-sonnet-4-6', usage: { input_tokens: 5_000, output_tokens: 500 } }
        }),
        'utf8'
      )

      const botDb = new DatabaseSync(path.join(tmpDir, 'bot-items.sqlite'))
      try {
        botDb.exec(`
          CREATE TABLE items (uid TEXT PRIMARY KEY, number INT, owner_bot_id TEXT, chat_id TEXT, title TEXT, status TEXT, created_at INT, updated_at INT, closed_at INT);
          CREATE TABLE item_links (item_uid TEXT, kind TEXT, ref TEXT);
        `)
        botDb.prepare('INSERT INTO items VALUES (?,?,?,?,?,?,?,?,?)').run(
          'u-r1',
          55,
          'bot-dev',
          'c-merged-56',
          '[REQ-56] R1 short key round',
          'done',
          nowMs - 50_000,
          nowMs - 25_000,
          nowMs - 25_000
        )
        botDb.prepare('INSERT INTO item_links VALUES (?,?,?)').run('u-r1', 'dispatch', 'ctx_r1_sub')
        botDb.prepare('INSERT INTO items VALUES (?,?,?,?,?,?,?,?,?)').run(
          'u-r2',
          56,
          'bot-dev',
          'c-merged-56',
          '[ORCA-NEEDS-YOU-INBOX-REQ-56] R2 full key round',
          'in_progress',
          nowMs - 15_000,
          nowMs - 2_000,
          null
        )
      } finally {
        botDb.close()
      }

      const orchDb = new DatabaseSync(path.join(tmpDir, 'orchestration.db'))
      try {
        orchDb.exec(`
          CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, assignee_orca_session_id TEXT, assignee_handle TEXT, assignee_pane_key TEXT, status TEXT, dispatched_at TEXT, created_at TEXT, completed_at TEXT, follow_up_of_dispatch_id TEXT, host_scope TEXT);
          CREATE TABLE worker_terminal_resources (terminal_handle TEXT, pane_key TEXT, worktree_id TEXT, owner_dispatch_id TEXT, origin_dispatch_id TEXT, ownership_state TEXT, release_state TEXT, host_scope TEXT);
        `)
        // R1 child dispatch linked to u-r1
        orchDb.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?)').run(
          'ctx_r1_sub',
          'sess-r1-sub',
          'structworker_r1_done',
          'structured-agent-session-sess-r1-sub:1',
          'completed',
          new Date(nowMs - 45_000).toISOString(),
          new Date(nowMs - 45_000).toISOString(),
          new Date(nowMs - 30_000).toISOString(),
          null,
          'local'
        )
        // Dead handle 1: released in worker_terminal_resources, but stale in_progress with null completed_at in dispatch_contexts
        orchDb.prepare('INSERT INTO worker_terminal_resources VALUES (?,?,?,?,?,?,?,?)').run(
          'structworker_dead_released',
          'structured-agent-session-d1:1',
          'r::/tmp/m1',
          'ctx_dead_1',
          'ctx_dead_1',
          'released',
          'released',
          'local'
        )
        orchDb.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?)').run(
          'ctx_dead_1',
          's-d1',
          'structworker_dead_released',
          'structured-agent-session-d1:1',
          'in_progress',
          new Date(nowMs - 9_000).toISOString(),
          new Date(nowMs - 9_000).toISOString(),
          null,
          null,
          'local'
        )
        // Dead handle 2: canceled / failed with null completed_at in dispatch_contexts
        orchDb.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?)').run(
          'ctx_dead_2',
          's-d2',
          'structworker_dead_canceled',
          'structured-agent-session-d2:1',
          'canceled',
          new Date(nowMs - 8_000).toISOString(),
          new Date(nowMs - 8_000).toISOString(),
          null,
          null,
          'local'
        )
        orchDb.prepare('INSERT INTO dispatch_contexts VALUES (?,?,?,?,?,?,?,?,?,?)').run(
          'ctx_dead_3',
          's-d3',
          'structworker_dead_failed',
          'structured-agent-session-d3:1',
          'failed',
          new Date(nowMs - 7_000).toISOString(),
          new Date(nowMs - 7_000).toISOString(),
          null,
          null,
          'local'
        )
      } finally {
        orchDb.close()
      }

      const sessDb = new DatabaseSync(path.join(tmpDir, 'agent-session-domain.db'))
      try {
        sessDb.exec('CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);')
        sessDb.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(
          'c-merged-56',
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: coordClaudeId } }]
          })
        )
        sessDb.prepare('INSERT INTO agent_session_records VALUES (?,?)').run(
          'sess-r1-sub',
          JSON.stringify({
            provider: 'claude',
            providerHandleChain: [{ handle: { provider: 'claude', sessionId: subClaudeId } }]
          })
        )
      } finally {
        sessDb.close()
      }

      const aggMerged = aggregateThreeZoneState({
        bots: [bots[0]],
        needsYouItems: [],
        messages: [],
        worktrees: [],
        activeItems: [
          {
            bot: bots[0],
            rawItem: {
              uid: 'u-r2',
              number: 56,
              title: '[ORCA-NEEDS-YOU-INBOX-REQ-56] R2 full key round',
              status: 'in_progress',
              chat: { id: 'c-merged-56', kind: 'chat', title: '[REQ-56] Dev' },
              createdAt: nowMs - 15_000,
              updatedAt: nowMs - 2_000
            }
          }
        ],
        closedItems: [
          {
            bot: bots[0],
            rawItem: {
              uid: 'u-r1',
              number: 55,
              title: '[REQ-56] R1 short key round',
              status: 'done',
              chat: { id: 'c-merged-56', kind: 'chat', title: '[REQ-56] Dev' },
              createdAt: nowMs - 50_000,
              updatedAt: nowMs - 25_000,
              closedAt: nowMs - 25_000
            }
          }
        ],
        chatsByBotId: new Map([['bot-dev', [{ id: 'c-merged-56', title: '[REQ-56] Dev', home: false, closed: false }]]]),
        nowMs
      })

      const eng = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir: tmpDir,
          claudeProjectsDir: path.join(tmpDir, 'claude'),
          codexSessionsDir: path.join(tmpDir, 'no-codex')
        },
        homedir: tmpDir,
        now: () => nowMs
      })
      const mergedPipe = aggMerged.activePipelines[0]!
      const diag = await eng.diagnosePipeline({
        pipelineKey: mergedPipe.pipelineKey,
        taskKey: mergedPipe.taskKey,
        title: mergedPipe.title,
        isCompleted: false,
        relayChain: mergedPipe.relayChain,
        workerPods: mergedPipe.workerPods,
        updatedAt: mergedPipe.updatedAt
      })
      assert.equal(
        diag.badge.totalInputTokens,
        35_000,
        'Merged short+full rounds must retain R1 parent tokens (10k) + R2 parent tokens (20k) + R1 item_links child tokens (5k)'
      )

      const liveTerms = await eng.readActiveWorkerTerminals()
      assert.deepEqual(
        liveTerms,
        [],
        'Released, canceled, and failed structworker_* handles must NEVER be resurrected'
      )

      // [P2-3] folder-workspace with stale terminal handle gets distinct error copy
      const { runner } = createFakeRunner((args) => {
        if (args[0] === 'terminal' && args[1] === 'switch') {
          return errJson('terminal_handle_stale', 'stale')
        }
        return okJson({ bots: [], items: [], messages: [], worktrees: [] })
      })
      workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => nowMs })
      const host = mockHost()
      const worker = await mountWorker(workerModule, { host })
      try {
        await assert.rejects(
          () =>
            worker.request('inbox.focusWorker', {
              terminalHandle: 'term_stale_folder',
              worktreeId: 'folder:ws-1',
              workspaceKind: 'folder-workspace'
            }),
          (err: unknown) =>
            (err as { code?: string }).code === 'unavailable' &&
            /文件夹工作区.*终端句柄已失效或未就绪/.test(String((err as { message?: string }).message))
        )
      } finally {
        await worker.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('Four-Zone Waiting Split: routes static waiting to waitingPipelines, keeps waiting with active child worker in activePipelines, and reflects counts in status bar', () => {
    const nowMs = 1_760_000_000_000
    const bots = [
      { id: 'bot-dev', name: 'dev-bot', paused: false },
      { id: 'bot-qa', name: 'qa-bot', paused: false }
    ]

    const state = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        // 1) Pure static waiting (waiting on upstream PR merge, no running child worker) -> waitingPipelines
        {
          bot: bots[0],
          rawItem: makeRawItem({
            uid: 'u-wait-static',
            number: 401,
            status: 'waiting',
            title: '[PROJ-401] 等待上游 PR 合并后继续',
            wait: { text: '等待上游 PR #88 合并', at: nowMs - 30_000 },
            chat: { id: 'chat-wait-static', kind: 'chat', title: '[PROJ-401] 等待上游 PR 合并后继续' },
            updatedAt: nowMs - 30_000
          })
        },
        // 2) Main item status='waiting', BUT has a running child worker -> MUST stay in activePipelines
        {
          bot: bots[0],
          rawItem: makeRawItem({
            uid: 'u-wait-with-worker',
            number: 402,
            status: 'waiting',
            title: '[PROJ-402] 等待子 Worker 完成回归测试',
            wait: { text: '等待子 Worker 执行完成', at: nowMs - 20_000 },
            chat: { id: 'chat-wait-worker', kind: 'chat', title: '[PROJ-402] 等待子 Worker 完成回归测试' },
            updatedAt: nowMs - 20_000
          })
        },
        // 3) Regular in_progress item -> stays in activePipelines
        {
          bot: bots[1],
          rawItem: makeRawItem({
            uid: 'u-in-progress',
            number: 403,
            status: 'in_progress',
            title: '[PROJ-403] 正在编写集成测试',
            chat: { id: 'chat-in-progress', kind: 'chat', title: '[PROJ-403] 正在编写集成测试' },
            updatedAt: nowMs - 10_000
          })
        }
      ],
      closedItems: [],
      messages: [],
      worktrees: [
        {
          worktreeId: 'repo-1::/ws/proj-402',
          hostId: 'local',
          bot: 'bot-dev',
          botHome: false,
          branch: 'feat/proj-402',
          status: 'active',
          lastActivityAt: nowMs - 5_000,
          linkedItems: [{ uid: 'u-wait-with-worker', number: 402, botId: 'bot-dev' }],
          agents: [
            {
              paneKey: 'worker-402:1',
              orcaSessionId: 'sess-worker-402',
              state: 'working',
              agentType: 'codex',
              prompt: '[PROJ-402] 运行回归测试套件',
              stateStartedAt: nowMs - 15_000
            }
          ]
        }
      ],
      terminals: [],
      chatsByBotId: new Map([
        [
          'bot-dev',
          [
            { id: 'chat-wait-static', title: '[PROJ-401] 等待上游 PR 合并后继续', home: false, closed: false },
            { id: 'chat-wait-worker', title: '[PROJ-402] 等待子 Worker 完成回归测试', home: false, closed: false }
          ]
        ],
        [
          'bot-qa',
          [{ id: 'chat-in-progress', title: '[PROJ-403] 正在编写集成测试', home: false, closed: false }]
        ]
      ]),
      nowMs
    })

    // Pure static waiting goes to waitingPipelines
    assert.equal(state.waitingPipelines.length, 1, 'pure static waiting must route to waitingPipelines')
    assert.equal(state.waitingPipelines[0].taskKey, 'PROJ-401')
    assert.equal(state.waitingPipelines[0].status, 'waiting')
    assert.equal(state.waitingPipelines[0].waitingNote, '等待上游 PR #88 合并')

    // Waiting with running child worker AND regular in_progress stay in activePipelines
    assert.equal(state.activePipelines.length, 2, 'waiting with running child worker + in_progress must stay in activePipelines')
    const workerPipe = state.activePipelines.find((p) => p.taskKey === 'PROJ-402')
    assert.ok(workerPipe, 'PROJ-402 with running child worker must remain in activePipelines')
    assert.equal(workerPipe.status, 'worker_running')
    assert.ok(workerPipe.workerPods.some((p) => p.status === 'running'))

    const inProgPipe = state.activePipelines.find((p) => p.taskKey === 'PROJ-403')
    assert.ok(inProgPipe, 'PROJ-403 in_progress must remain in activePipelines')

    // Status bar reflects 4-zone counts cleanly
    const sbActiveAndWaiting = computeStatusBarState({
      items: [],
      activePipelines: state.activePipelines,
      waitingPipelines: state.waitingPipelines,
      completedPipelines: [],
      lastSyncedAt: nowMs,
      pollError: null,
      partialWarnings: [],
      pollIntervalSeconds: 15,
      notificationsEnabled: true
    })
    assert.equal(sbActiveAndWaiting.text, 'Needs You: 0 · 2 运行中 · 1 等待中')
    assert.equal(sbActiveAndWaiting.tooltip, 'Needs You: 0 · 正在执行 2 · 等待中 1')

    const sbWaitingOnly = computeStatusBarState({
      items: [],
      activePipelines: [],
      waitingPipelines: state.waitingPipelines,
      completedPipelines: [],
      lastSyncedAt: nowMs,
      pollError: null,
      partialWarnings: [],
      pollIntervalSeconds: 15,
      notificationsEnabled: true
    })
    assert.equal(sbWaitingOnly.text, 'Needs You: 0 · 1 等待中')
    assert.equal(sbWaitingOnly.tooltip, 'Needs You: 0 · 正在执行 0 · 等待中 1')

    // ensureSafeInboxSnapshot preserves waitingPipelines
    const safeSnap = ensureSafeInboxSnapshot({
      items: [],
      activePipelines: state.activePipelines,
      waitingPipelines: state.waitingPipelines,
      completedPipelines: [],
      lastSyncedAt: nowMs,
      pollError: null,
      partialWarnings: [],
      pollIntervalSeconds: 15,
      notificationsEnabled: true
    })
    assert.equal(safeSnap.waitingPipelines?.length, 1)
    assert.equal(safeSnap.waitingPipelines?.[0]?.taskKey, 'PROJ-401')
  })

  test('Four-Zone Review Regressions (P1 compat + P2 partial-poll dedup & cross-repo taskKey protection)', async () => {
    const nowMs = 1_760_000_000_000
    let pollRound = 1

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({
          bots: [
            { id: 'bot-a', name: 'alpha-bot', paused: false },
            { id: 'bot-b', name: 'beta-bot', paused: false }
          ]
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botIdx = args.indexOf('--bot')
        const botId = botIdx >= 0 ? args[botIdx + 1] : ''

        if (pollRound === 1) {
          if (botId === 'bot-a') {
            return okJson({
              items: [
                makeRawItem({
                  uid: 'u-wait-810',
                  number: 810,
                  status: 'waiting',
                  title: '[PROJ-810] 等待外部审批回调',
                  wait: { text: '等待外部审批回调', at: nowMs - 20_000 },
                  chat: { id: 'chat-a-810', kind: 'chat', title: '[PROJ-810] 等待外部审批回调' },
                  updatedAt: nowMs - 20_000
                }),
                makeRawItem({
                  uid: 'u-wait-900-beta',
                  number: 900,
                  status: 'waiting',
                  title: '[PROJ-900] Beta 仓库等待发布窗口',
                  wait: { text: '等待 Beta 发布窗口', at: nowMs - 15_000 },
                  links: [{ url: 'https://github.com/acme/repo-beta/pull/900', kind: 'pr' }],
                  chat: { id: 'chat-a-900', kind: 'chat', title: '[PROJ-900] Beta 仓库等待发布窗口' },
                  updatedAt: nowMs - 15_000
                })
              ]
            })
          }
          return okJson({ items: [] })
        }

        // Round 2: bot-a fails completely; bot-b succeeds with:
        // (1) a done item for the SAME pipelineKey task:PROJ-810 (must NOT duplicate across waiting & completed)
        // (2) a needs_you item for the SAME bare taskKey PROJ-900 in a DIFFERENT repo acme/repo-alpha (must NOT delete bot-a's repo-beta waiting card)
        if (botId === 'bot-a') {
          return errJson('timeout', 'bot-a transient timeout')
        }
        if (botId === 'bot-b') {
          return okJson({
            items: [
              makeRawItem({
                uid: 'u-done-810',
                number: 811,
                status: 'done',
                title: '[PROJ-810] 协同子单已完成',
                closeNote: '子单完成',
                chat: { id: 'chat-b-811', kind: 'chat', title: '[PROJ-810] 协同子单已完成' },
                closedAt: nowMs - 5_000,
                updatedAt: nowMs - 5_000
              }),
              makeRawItem({
                uid: 'u-needs-900-alpha',
                number: 901,
                status: 'needs_you',
                title: '[PROJ-900] Alpha 仓库待拍板发布',
                links: [{ url: 'https://github.com/acme/repo-alpha/pull/900', kind: 'pr' }],
                chat: { id: 'chat-b-901', kind: 'chat', title: '[PROJ-900] Alpha 仓库待拍板发布' },
                updatedAt: nowMs - 3_000
              })
            ]
          })
        }
        return okJson({ items: [] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const num = Number(args[3])
        if (num === 901) {
          return okJson({
            item: makeRawItem({
              uid: 'u-needs-900-alpha',
              number: 901,
              status: 'needs_you',
              title: '[PROJ-900] Alpha 仓库待拍板发布',
              links: [{ url: 'https://github.com/acme/repo-alpha/pull/900', kind: 'pr' }],
              chat: { id: 'chat-b-901', kind: 'chat', title: '[PROJ-900] Alpha 仓库待拍板发布' },
              updatedAt: nowMs - 3_000
            }),
            events: [
              {
                id: 'evt-ask-901',
                kind: 'ask',
                createdAt: nowMs - 3_000,
                payload: {
                  questions: [{ prompt: '是否发布 Alpha？', options: [{ label: '批准' }] }]
                }
              }
            ]
          })
        }
        return okJson({ item: null, events: [] })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return okJson({ chats: [] })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return okJson({ messages: [] })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return okJson({ worktrees: [] })
      }
      return okJson({})
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => nowMs })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    try {
      await flushAsync()

      // P1: Legacy RPC client (no supportsWaitingZone) sees waiting pipelines merged in activePipelines (never empty!)
      const legacySnap = (await worker.request('inbox.getState')) as InboxSnapshot
      assert.equal(legacySnap.activePipelines.length, 2, 'legacy getState must include waiting pipelines in activePipelines')
      assert.equal(legacySnap.waitingPipelines?.length, 2)

      // P1: Modern 4-zone RPC client (supportsWaitingZone: true) sees split activePipelines vs waitingPipelines
      const modernSnap = (await worker.request('inbox.getState', {
        supportsWaitingZone: true
      })) as InboxSnapshot
      assert.equal(modernSnap.activePipelines.length, 0, 'modern 4-zone getState must keep static waiting out of activePipelines')
      assert.equal(modernSnap.waitingPipelines?.length, 2)

      // P1: Broadcast inbox.updated carries legacy-compatible merged activePipelines + waitingPipelines
      const postedUpdates = worker.posts.filter((e) => e.event === 'inbox.updated')
      assert.ok(postedUpdates.length >= 1)
      const latestPosted = postedUpdates[postedUpdates.length - 1].payload as InboxSnapshot
      assert.equal(latestPosted.activePipelines.length, 2, 'inbox.updated broadcast must stay backward-compatible for old panels')
      assert.equal(latestPosted.waitingPipelines?.length, 2)

      // Trigger Round 2 partial failure (bot-a fails, bot-b succeeds)
      pollRound = 2
      const round2Snap = (await worker.request('inbox.refresh', {
        supportsWaitingZone: true
      })) as InboxSnapshot

      // P2 #1: PROJ-810 preserved in waitingPipelines MUST NOT also appear in completedPipelines (open items win)
      assert.ok(
        (round2Snap.waitingPipelines ?? []).some((p) => p.pipelineKey === 'task:PROJ-810'),
        'preserved waiting PROJ-810 must stay in waitingPipelines'
      )
      assert.equal(
        (round2Snap.completedPipelines ?? []).some((p) => p.pipelineKey === 'task:PROJ-810'),
        false,
        'completedPipelines must NOT duplicate task:PROJ-810 already open in waitingPipelines'
      )

      // P2 #2: Repo-alpha needs_you PROJ-900 MUST NOT delete repo-beta waiting PROJ-900 on partial failure
      assert.ok(
        round2Snap.items.some((it) => it.uid === 'u-needs-900-alpha'),
        'repo-alpha needs_you PROJ-900 must appear in items'
      )
      assert.ok(
        (round2Snap.waitingPipelines ?? []).some((p) => p.taskKey === 'PROJ-900' && p.itemNumber === 900),
        'repo-beta waiting PROJ-900 must NOT be falsely deleted by colliding bare taskKey from repo-alpha'
      )
    } finally {
      await worker.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('Four-Zone Astra R2 P2: strictly parses @repo:/@scope:, ignores @scope: as repo evidence, and requires same-repo/item proof for different pipelineKeys', () => {
    const nowMs = 1_760_000_000_000

    // 1) Strict @repo: & @scope: parsing aligned with disambiguatePipelineKeyForRepo
    const parsedHostRepo = parsePipelineKeyDisambiguator('task:PROJ-900@repo:github.com/acme/beta')
    assert.deepEqual(parsedHostRepo, {
      kind: 'repo',
      value: 'github.com/acme/beta',
      repoKeys: ['repo-full:github.com/acme/beta', 'repo-owner:acme/beta', 'repo-slug:beta']
    })

    const parsedOwnerRepo = parsePipelineKeyDisambiguator('task:PROJ-900@repo:acme/beta')
    assert.deepEqual(parsedOwnerRepo, {
      kind: 'repo',
      value: 'acme/beta',
      repoKeys: ['repo-owner:acme/beta', 'repo-slug:beta']
    })

    const parsedSlugRepo = parsePipelineKeyDisambiguator('task:PROJ-900@repo:beta:item:u-1')
    assert.deepEqual(parsedSlugRepo, {
      kind: 'repo',
      value: 'beta',
      repoKeys: ['repo-slug:beta']
    })

    const parsedScope = parsePipelineKeyDisambiguator('task:PROJ-900@scope:chat-a-900')
    assert.deepEqual(parsedScope, {
      kind: 'scope',
      value: 'chat-a-900',
      repoKeys: []
    })

    const makeNeedsItem = (overrides: Partial<InboxItem>): InboxItem => ({
      uid: 'u-needs-1',
      number: 901,
      botId: 'bot-b',
      botName: 'beta-bot',
      chatId: 'chat-b-901',
      title: '[PROJ-900] 待拍板',
      context: '',
      questions: [],
      externalLinks: [],
      version: 1,
      askEventId: 'evt-1',
      askedAt: nowMs - 5_000,
      updatedAt: nowMs - 5_000,
      taskKey: 'PROJ-900',
      pipelineKey: 'task:PROJ-900',
      ...overrides
    })

    // 2) @repo:acme/beta on old waiting card + same-repo PR link on bare task:PROJ-900 needs_you -> MUST supersede (no false conflict from "repo:" prefix!)
    assert.equal(
      isPreservedPipelineSupersededByUpperNeeds(
        {
          pipelineKey: 'task:PROJ-900@repo:acme/beta',
          taskKey: 'PROJ-900',
          title: '[PROJ-900] Beta 等待',
          currentBotId: 'bot-a',
          currentChatId: 'chat-a-900',
          itemNumber: 900
        },
        [
          makeNeedsItem({
            pipelineKey: 'task:PROJ-900',
            externalLinks: [{ url: 'https://github.com/acme/beta/pull/900', label: 'PR #900', kind: 'pr' }]
          })
        ]
      ),
      true,
      '@repo:acme/beta must match same-repo PR link on task:PROJ-900 without false conflict'
    )

    // 3) @scope:chat-a-900 is NOT repo evidence: when both cards share acme/beta PR link, @scope: must NOT trigger false repo conflict
    assert.equal(
      isPreservedPipelineSupersededByUpperNeeds(
        {
          pipelineKey: 'task:PROJ-900@scope:chat-a-900',
          taskKey: 'PROJ-900',
          title: '[PROJ-900] Beta 等待',
          currentBotId: 'bot-a',
          currentChatId: 'chat-a-900',
          itemNumber: 900,
          externalLinks: [{ url: 'https://github.com/acme/beta/pull/900' }]
        },
        [
          makeNeedsItem({
            pipelineKey: 'task:PROJ-900@repo:acme/beta'
          })
        ]
      ),
      true,
      '@scope: must not be treated as repo evidence or cause false conflict against @repo:acme/beta'
    )

    // 4) One-sided repo info: old waiting card has @repo:acme/alpha, new needs_you has bare task:PROJ-900 with NO repo info and different bot/item/chat -> MUST NOT supersede!
    assert.equal(
      isPreservedPipelineSupersededByUpperNeeds(
        {
          pipelineKey: 'task:PROJ-900@repo:acme/alpha',
          taskKey: 'PROJ-900',
          title: '[PROJ-900] Alpha 等待',
          currentBotId: 'bot-a',
          currentChatId: 'chat-a-900',
          itemNumber: 900
        },
        [
          makeNeedsItem({
            pipelineKey: 'task:PROJ-900',
            externalLinks: []
          })
        ]
      ),
      false,
      'one-sided @repo:acme/alpha vs bare task:PROJ-900 without repo/item/chat proof must NOT delete old waiting card'
    )

    // 5) Reverse one-sided repo info: old waiting card has @scope:chat-a-900 (no repo), new needs_you has @repo:acme/alpha -> MUST NOT supersede!
    assert.equal(
      isPreservedPipelineSupersededByUpperNeeds(
        {
          pipelineKey: 'task:PROJ-900@scope:chat-a-900',
          taskKey: 'PROJ-900',
          title: '[PROJ-900] 无仓信息等待',
          currentBotId: 'bot-a',
          currentChatId: 'chat-a-900',
          itemNumber: 900
        },
        [
          makeNeedsItem({
            pipelineKey: 'task:PROJ-900@repo:acme/alpha'
          })
        ]
      ),
      false,
      'different pipelineKeys with one-sided repo info (@scope vs @repo) must NOT supersede without same-item/chat proof'
    )
  })

  test('Four-Zone Boundary Regression: waiting pipeline with historical done node & stopped worker routes to waitingPipelines, not activePipelines', () => {
    const nowMs = 1_760_000_000_000
    const bots = [
      { id: 'bot-pm', name: 'pm-bot', paused: false },
      { id: 'bot-dev', name: 'dev-bot', paused: false }
    ]

    // Direct isStaticWaitingPipeline boundary checks
    const waitingWithDoneAndStopped: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-702',
      taskKey: 'PROJ-702',
      title: '等待外部依赖合入',
      status: 'waiting',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-dev-702',
      itemNumber: 702,
      relayChain: [
        {
          nodeId: 'bot-pm:0',
          roleKind: 'bot',
          botId: 'bot-pm',
          displayName: 'pm-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-pm-701',
          chatAvailable: true,
          handedOffAt: nowMs - 60_000,
          handoffSummary: '已交接研发',
          itemStatus: 'done',
          itemNumber: 701,
          links: [],
          workerPods: []
        },
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'waiting',
          round: 1,
          chatId: 'chat-dev-702',
          chatAvailable: true,
          handedOffAt: nowMs - 30_000,
          handoffSummary: null,
          itemStatus: 'waiting',
          itemNumber: 702,
          waitingNote: '等待上游依赖发布',
          links: [],
          workerPods: [
            {
              podId: 'pod-stopped-702',
              status: 'stopped',
              agentName: 'codex',
              branch: 'feat/proj-702',
              taskSummary: '前期调研已停止',
              startedAt: nowMs - 45_000,
              terminalHandle: null,
              worktreeId: 'repo-1::/ws/proj-702',
              workspaceKind: 'worktree',
              hostId: 'local'
            }
          ]
        }
      ],
      workerPods: [
        {
          podId: 'pod-stopped-702',
          status: 'stopped',
          agentName: 'codex',
          branch: 'feat/proj-702',
          taskSummary: '前期调研已停止',
          startedAt: nowMs - 45_000,
          terminalHandle: null,
          worktreeId: 'repo-1::/ws/proj-702',
          workspaceKind: 'worktree',
          hostId: 'local'
        }
      ],
      waitingNote: '等待上游依赖发布',
      externalLinks: [],
      updatedAt: nowMs - 30_000
    }
    assert.equal(
      isStaticWaitingPipeline(waitingWithDoneAndStopped),
      true,
      'waiting pipeline with historical done node and stopped worker must classify as static waiting'
    )
    assert.equal(
      isStaticWaitingPipeline({
        ...waitingWithDoneAndStopped,
        relayChain: [
          ...waitingWithDoneAndStopped.relayChain.slice(0, 1),
          { ...waitingWithDoneAndStopped.relayChain[1], itemStatus: 'in_progress' }
        ]
      }),
      false,
      'pipeline containing an in_progress node must NOT classify as static waiting'
    )

    // Full aggregateDualZoneState check: upstream pm-bot (#701 done, even while pm-bot's chat is busy elsewhere)
    // handed off to dev-bot (#702 waiting) with a stopped child worker -> must route to waitingPipelines!
    const state = aggregateDualZoneState({
      bots,
      needsYouItems: [],
      activeItems: [
        {
          bot: bots[1],
          rawItem: makeRawItem({
            uid: 'u-dev-702',
            number: 702,
            status: 'waiting',
            title: '[PROJ-702] 等待上游依赖发布',
            wait: { text: '等待上游依赖发布', at: nowMs - 30_000 },
            chat: { id: 'chat-dev-702', kind: 'chat', title: '[PROJ-702] 等待上游依赖发布' },
            updatedAt: nowMs - 30_000
          })
        }
      ],
      closedItems: [
        {
          bot: bots[0],
          rawItem: makeRawItem({
            uid: 'u-pm-701',
            number: 701,
            status: 'done',
            title: '[PROJ-702] 需求拆解完成',
            closeNote: '已移交研发',
            chat: { id: 'chat-pm-701', kind: 'chat', title: '[PROJ-702] 需求拆解完成' },
            closedAt: nowMs - 60_000,
            updatedAt: nowMs - 60_000
          })
        }
      ],
      messages: [
        {
          id: 'm-702-1',
          type: 'handoff',
          from_handle: 'orca_session_id:chat-pm-701',
          to_handle: 'orca_session_id:chat-dev-702',
          subject: '[PROJ-702] 派发开发',
          body: '请实现并在合入后通知',
          sequence: 1,
          created_at: new Date(nowMs - 55_000).toISOString()
        }
      ],
      worktrees: [
        // Upstream PM chat happens to have an active working session (unrelated to completed #701)
        {
          worktreeId: 'repo-1::/ws/pm-home',
          hostId: 'local',
          bot: 'bot-pm',
          botHome: true,
          branch: 'main',
          status: 'active',
          lastActivityAt: nowMs - 5_000,
          linkedItems: [],
          agents: [
            {
              paneKey: 'pm-home:1',
              orcaSessionId: 'chat-pm-701',
              state: 'working',
              agentType: 'claude',
              prompt: '处理其他需求',
              stateStartedAt: nowMs - 5_000
            }
          ]
        },
        // Downstream dev-bot has a stopped/idle child worker on PROJ-702
        {
          worktreeId: 'repo-1::/ws/proj-702',
          hostId: 'local',
          bot: 'bot-dev',
          botHome: false,
          branch: 'feat/proj-702',
          status: 'inactive',
          lastActivityAt: nowMs - 40_000,
          linkedItems: [{ uid: 'u-dev-702', number: 702, botId: 'bot-dev' }],
          agents: [
            {
              paneKey: 'worker-702:1',
              orcaSessionId: 'sess-worker-702',
              state: 'stopped',
              agentType: 'codex',
              prompt: '[PROJ-702] 前期调研',
              stateStartedAt: nowMs - 45_000
            }
          ]
        }
      ],
      terminals: [],
      chatsByBotId: new Map([
        ['bot-pm', [{ id: 'chat-pm-701', title: '[PROJ-702] 需求拆解完成', home: false, closed: false }]],
        ['bot-dev', [{ id: 'chat-dev-702', title: '[PROJ-702] 等待上游依赖发布', home: false, closed: false }]]
      ]),
      nowMs
    })

    assert.equal(
      state.activePipelines.some((p) => p.taskKey === 'PROJ-702'),
      false,
      'PROJ-702 (waiting with historical done upstream & stopped worker) must NOT fall into activePipelines'
    )
    const waitingPipe = state.waitingPipelines.find((p) => p.taskKey === 'PROJ-702')
    assert.ok(waitingPipe, 'PROJ-702 must route into waitingPipelines')
    assert.equal(waitingPipe.status, 'waiting')
    assert.equal(waitingPipe.waitingNote, '等待上游依赖发布')
  })
})

describe('REQ-68 paired remote Orca server Bot polling, environment passthrough & collision isolation', () => {
  test('AC-01 & AC-04: normalizeBotServer, withEnvironmentArgs, and aggregateThreeZoneState isolate same-ID/same-number local vs remote bots without local regression', () => {
    assert.deepEqual(normalizeBotServer({ name: 'win-remote', on: 'env-win-01' }), {
      name: 'win-remote',
      on: 'env-win-01'
    })
    assert.deepEqual(normalizeBotServer({ name: 'win-fallback', on: '  ' }), {
      name: 'win-fallback',
      on: 'win-fallback'
    })
    assert.equal(normalizeBotServer(undefined), null)
    assert.equal(normalizeBotServer(null), null)
    assert.equal(normalizeBotServer({ name: 'local', on: 'local' }), null)
    assert.equal(normalizeEnvironmentSelector('  env-win-01 '), 'env-win-01')
    assert.equal(normalizeEnvironmentSelector('local'), null)
    assert.equal(getBotScopeKey('dev-bot', null), 'dev-bot')
    assert.equal(getBotScopeKey('dev-bot', { name: 'win', on: 'env-win' }), 'env-win::dev-bot')

    assert.deepEqual(withEnvironmentArgs(['bot', 'item', 'list', '--bot', 'b1', '--json'], null), [
      'bot',
      'item',
      'list',
      '--bot',
      'b1',
      '--json'
    ])
    assert.deepEqual(
      withEnvironmentArgs(['bot', 'item', 'list', '--bot', 'b1', '--json'], {
        name: 'win-remote',
        on: 'env-win-01'
      }),
      ['bot', 'item', 'list', '--bot', 'b1', '--environment', 'env-win-01', '--json']
    )

    const nowMs = 1_700_500_000_000
    const localBot: RawBotSummary = { id: 'dev-bot', name: 'dev-bot' }
    const remoteCloneBot: RawBotSummary = {
      id: 'dev-bot',
      name: 'dev-bot',
      server: { name: 'win-remote', on: 'env-win-01' }
    }

    const localNeed = mapRawItemToInboxItem(
      {
        uid: 'uid-local-1',
        number: 1,
        title: '[PROJ-40] 本机审批事项',
        status: 'needs_you',
        chat: { id: 'chat-local-1', kind: 'chat', title: '[PROJ-40] Local' },
        question: {
          eventId: 'ev-local-1',
          text: '确认本机发布？',
          decisions: [{ question: '确认本机发布？', replies: [{ label: '确认' }] }]
        },
        version: 1,
        updatedAt: nowMs - 1000
      },
      localBot,
      null,
      nowMs
    )!
    assert.equal('server' in localNeed, false, 'Local InboxItem must omit server field (zero regression)')

    const remoteNeed = mapRawItemToInboxItem(
      {
        uid: 'uid-remote-1',
        number: 1,
        title: '[PROJ-41] 远端审批事项',
        status: 'needs_you',
        chat: { id: 'chat-remote-1', kind: 'chat', title: '[PROJ-41] Remote' },
        question: {
          eventId: 'ev-remote-1',
          text: '确认远端发布？',
          decisions: [{ question: '确认远端发布？', replies: [{ label: '批准' }] }]
        },
        version: 2,
        updatedAt: nowMs - 500
      },
      remoteCloneBot,
      null,
      nowMs
    )!
    assert.deepEqual(remoteNeed.server, { name: 'win-remote', on: 'env-win-01' })

    const agg = aggregateThreeZoneState({
      bots: [localBot, remoteCloneBot],
      needsYouItems: [localNeed, remoteNeed],
      activeItems: [
        {
          bot: remoteCloneBot,
          rawItem: {
            uid: 'uid-remote-active-1',
            number: 1,
            title: '[PROJ-42] 远端同号 #1 在途任务',
            status: 'in_progress',
            chat: { id: 'chat-remote-2', kind: 'chat', title: '[PROJ-42] Active' },
            updatedAt: nowMs - 200
          }
        }
      ],
      closedItems: [
        {
          bot: remoteCloneBot,
          rawItem: {
            uid: 'uid-remote-done-3',
            number: 3,
            title: '[PROJ-43] 远端已结案任务',
            status: 'done',
            closeNote: '远端验证通过',
            chat: { id: 'chat-remote-3', kind: 'chat', title: '[PROJ-43] Done' },
            closedAt: nowMs - 100,
            updatedAt: nowMs - 100
          }
        }
      ],
      messages: [],
      worktrees: [],
      chatsByBotId: new Map([
        ['dev-bot', [{ id: 'chat-local-1', title: '[PROJ-40] Local', home: false, closed: false }]],
        [
          'env-win-01::dev-bot',
          [
            { id: 'chat-remote-1', title: '[PROJ-41] Remote', home: false, closed: false },
            { id: 'chat-remote-2', title: '[PROJ-42] Active', home: false, closed: false },
            { id: 'chat-remote-3', title: '[PROJ-43] Done', home: false, closed: true }
          ]
        ]
      ]),
      nowMs
    })

    assert.equal(agg.items.length, 2, 'Both local #1 and remote #1 Needs You items must coexist')
    assert.equal(
      agg.activePipelines.length,
      1,
      'Remote active #1 must NOT be swallowed by local Needs You #1 sharing the same botId'
    )
    assert.deepEqual(agg.activePipelines[0]?.server, { name: 'win-remote', on: 'env-win-01' })
    assert.deepEqual(agg.completedPipelines[0]?.server, { name: 'win-remote', on: 'env-win-01' })

    const remoteItemOut = agg.items.find((it) => it.uid === 'uid-remote-1')!
    const localItemOut = agg.items.find((it) => it.uid === 'uid-local-1')!
    assert.equal('server' in localItemOut, false)
    assert.deepEqual(remoteItemOut.server, { name: 'win-remote', on: 'env-win-01' })
    const remoteBotHop = remoteItemOut.relayChain?.find((n) => n.roleKind === 'bot')
    assert.deepEqual(remoteBotHop?.server, { name: 'win-remote', on: 'env-win-01' })
    assert.equal(remoteBotHop?.chatAvailable, true)
  })

  test('AC-02 & AC-03: worker polls remote bots, opens remote chats, and reconciles/submits remote replies with --environment <server.on> while keeping local bots untouched', async () => {
    const nowMs = 1_700_510_000_000
    const REMOTE_BOT_UUID = '00000000-0000-4000-8000-000000000040'
    const REMOTE_ENV = 'win-paired-host'
    const REMOTE_CHAT_ID = '00000000-0000-4000-8000-000000000401'
    const LOCAL_CHAT_ID = '00000000-0000-4000-8000-000000000101'

    const extractEnvFlag = (args: readonly string[]): string | null => {
      const idx = args.indexOf('--environment')
      return idx >= 0 ? (args[idx + 1] ?? null) : null
    }

    let remoteSendAttempts = 0
    const recordedCalls: string[][] = []

    const { runner } = createFakeRunner((args) => {
      recordedCalls.push([...args])
      const envFlag = extractEnvFlag(args)

      if (args[0] === 'bot' && args[1] === 'list') {
        assert.equal(envFlag, null, 'bot list must run globally without --environment')
        return okJson({
          bots: [
            { id: 'local-dev-bot', name: 'dev-bot' },
            {
              id: REMOTE_BOT_UUID,
              name: 'remote-qa-bot',
              server: { name: 'Windows QA Host', on: REMOTE_ENV }
            }
          ]
        })
      }

      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return okJson({ messages: [] })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return okJson({ worktrees: [] })
      }

      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botIdx = args.indexOf('--bot')
        const targetBot = botIdx >= 0 ? args[botIdx + 1] : ''
        if (targetBot === REMOTE_BOT_UUID) {
          if (envFlag !== REMOTE_ENV) {
            return errJson('not_found', `No bot named ${REMOTE_BOT_UUID}`)
          }
          return okJson({
            items: [
              {
                uid: 'uid-remote-40',
                number: 7,
                title: '[PROJ-40] 远端验收回归拍板',
                status: 'needs_you',
                version: 3,
                lastEventId: 'e12',
                chat: { id: REMOTE_CHAT_ID, kind: 'chat', title: '[PROJ-40] Remote QA' },
                question: {
                  eventId: 'e12',
                  text: '是否通过远端回归？',
                  decisions: [
                    {
                      question: '是否通过远端回归？',
                      replies: [{ label: '通过' }, { label: '打回' }]
                    }
                  ]
                },
                updatedAt: nowMs - 1000
              }
            ]
          })
        }
        if (targetBot === 'local-dev-bot') {
          if (envFlag !== null) {
            return errJson('invalid_environment', `Unexpected --environment ${envFlag} for local bot`)
          }
          return okJson({
            items: [
              {
                uid: 'uid-local-10',
                number: 7,
                title: '[PROJ-10] 本机事项',
                status: 'needs_you',
                version: 1,
                lastEventId: 'e1',
                chat: { id: LOCAL_CHAT_ID, kind: 'chat', title: '[PROJ-10] Local Dev' },
                question: {
                  eventId: 'e1',
                  text: '确认本机动作？',
                  decisions: [{ question: '确认本机动作？', replies: [{ label: '继续' }] }]
                },
                updatedAt: nowMs - 2000
              }
            ]
          })
        }
      }

      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const itemNum = args[3]
        if (envFlag === REMOTE_ENV && itemNum === '7') {
          return okJson({
            item: {
              uid: 'uid-remote-40',
              number: 7,
              title: '[PROJ-40] 远端验收回归拍板',
              status: 'needs_you',
              version: 3,
              lastEventId: 'e12',
              chat: { id: REMOTE_CHAT_ID, kind: 'chat', title: '[PROJ-40] Remote QA' }
            },
            events: [
              {
                id: 'e12',
                kind: 'ask',
                at: nowMs - 1000,
                data: {
                  ask: {
                    context: '远端 Windows 节点测试报告已出',
                    questions: [
                      {
                        question: '是否通过远端回归？',
                        options: [{ label: '通过', detail: '准予合入' }, { label: '打回' }]
                      }
                    ]
                  }
                }
              }
            ]
          })
        }
        if (envFlag === null && itemNum === '7') {
          return okJson({
            item: {
              uid: 'uid-local-10',
              number: 7,
              title: '[PROJ-10] 本机事项',
              status: 'needs_you',
              version: 1,
              lastEventId: 'e1',
              chat: { id: LOCAL_CHAT_ID, kind: 'chat', title: '[PROJ-10] Local Dev' }
            },
            events: [
              {
                id: 'e1',
                kind: 'ask',
                at: nowMs - 2000,
                data: {
                  ask: {
                    context: '本机上下文',
                    questions: [{ question: '确认本机动作？', options: [{ label: '继续' }] }]
                  }
                }
              }
            ]
          })
        }
        return errJson('not_found', `Item #${itemNum} not found on env=${String(envFlag)}`)
      }

      if (args[0] === 'bot' && args[1] === 'chats' && args[2] !== 'open') {
        const botIdx = args.indexOf('--bot')
        const targetBot = botIdx >= 0 ? args[botIdx + 1] : ''
        if (targetBot === REMOTE_BOT_UUID) {
          if (envFlag !== REMOTE_ENV) {
            return errJson('not_found', `No bot named ${REMOTE_BOT_UUID}`)
          }
          return okJson({
            chats: [{ id: REMOTE_CHAT_ID, title: '[PROJ-40] Remote QA', home: false, closed: false }]
          })
        }
        if (targetBot === 'local-dev-bot' && envFlag === null) {
          return okJson({
            chats: [{ id: LOCAL_CHAT_ID, title: '[PROJ-10] Local Dev', home: false, closed: false }]
          })
        }
        return errJson('not_found', `Unexpected chats call bot=${targetBot} env=${String(envFlag)}`)
      }

      if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
        const botIdx = args.indexOf('--bot')
        const targetBot = botIdx >= 0 ? args[botIdx + 1] : ''
        if (targetBot === REMOTE_BOT_UUID) {
          if (envFlag !== REMOTE_ENV) {
            return errJson('not_found', `No bot named ${REMOTE_BOT_UUID}`)
          }
          return okJson({ opened: true })
        }
        if (targetBot === 'local-dev-bot' && envFlag === null) {
          return okJson({ opened: true })
        }
        return errJson('not_found', `Unexpected open call bot=${targetBot} env=${String(envFlag)}`)
      }

      if (args[0] === 'agent' && args[1] === 'send') {
        const targetSession = args[2]
        if (targetSession === `orca_session_id:${REMOTE_CHAT_ID}`) {
          if (envFlag !== REMOTE_ENV) {
            return errJson('agent_unknown', `Unknown session ${targetSession} on local host`)
          }
          remoteSendAttempts++
          // Simulate sleeping remote chat on first attempt to verify reopen (`bot chats open`) also carries --environment!
          if (remoteSendAttempts === 1) {
            return errJson('agent_unknown', 'Remote chat tab is sleeping')
          }
          return okJson({ accepted: true })
        }
        if (targetSession === `orca_session_id:${LOCAL_CHAT_ID}` && envFlag === null) {
          return okJson({ accepted: true })
        }
        return errJson('agent_unknown', `Unexpected agent send ${targetSession} env=${String(envFlag)}`)
      }

      return okJson({})
    })

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      now: () => nowMs
    })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    try {
      const snap = (await worker.request('inbox.refresh')) as InboxSnapshot
      assert.equal(snap.pollError, null, 'Polling paired remote bots must succeed with zero No bot named <uuid> errors')
      assert.equal(snap.items.length, 2)

      const remoteItem = snap.items.find((it) => it.uid === 'uid-remote-40')!
      const localItem = snap.items.find((it) => it.uid === 'uid-local-10')!
      assert.deepEqual(remoteItem.server, { name: 'Windows QA Host', on: REMOTE_ENV })
      assert.equal(remoteItem.context.includes('远端 Windows 节点测试报告已出'), true)
      assert.equal('server' in localItem, false)

      // Open remote chat explicitly with environment AND implicitly via snapshot lookup fallback
      await worker.request('inbox.openChat', {
        botId: REMOTE_BOT_UUID,
        chatId: REMOTE_CHAT_ID,
        environment: REMOTE_ENV
      })
      await worker.request('inbox.openChat', {
        botId: REMOTE_BOT_UUID,
        chatId: REMOTE_CHAT_ID
      })
      // Open local chat without environment
      await worker.request('inbox.openChat', {
        botId: 'local-dev-bot',
        chatId: LOCAL_CHAT_ID
      })

      // Submit reply to remote item (exercises `bot item show` + `agent send` -> `agent_unknown` -> `bot chats open` -> `agent send`)
      const replyRes = (await worker.request('inbox.submitReply', {
        uid: remoteItem.uid,
        itemNumber: remoteItem.number,
        botId: remoteItem.botId,
        chatId: remoteItem.chatId,
        environment: REMOTE_ENV,
        expectedVersion: remoteItem.version,
        expectedAskEventId: remoteItem.askEventId,
        submissionId: 'sub-remote-40',
        answers: [{ prompt: '是否通过远端回归？', selectedLabels: ['通过'] }]
      })) as { ok: boolean; snapshot: InboxSnapshot }
      assert.equal(replyRes.ok, true)
      assert.equal(
        replyRes.snapshot.items.some((it) => it.uid === 'uid-remote-40'),
        false,
        'Accepted remote reply must optimistically remove item into Pending-Ack'
      )
      assert.equal(remoteSendAttempts, 2, 'Should reopen sleeping remote chat and deliver reply on retry')

      const remoteOpenCalls = recordedCalls.filter(
        (c) => c[0] === 'bot' && c[1] === 'chats' && c[2] === 'open' && c.includes(REMOTE_BOT_UUID)
      )
      assert.equal(remoteOpenCalls.length, 3, '2 explicit/fallback openChat + 1 submitReply wakeup reopen')
      for (const call of remoteOpenCalls) {
        assert.equal(extractEnvFlag(call), REMOTE_ENV)
      }
    } finally {
      await worker.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('QA Round-1 Regression: scopes byItemNum, itemCountByBot, singleBotScopeKey, botHomeSignals & unanchoredActiveBotIds so remote items never hijack local pods or pollute same-ID local attribution', async () => {
    const t = 1_700_520_000_000
    const localBotA: RawBotSummary = { id: 'loc-b', name: 'loc-b' }
    const remoteBotB: RawBotSummary = {
      id: 'rem-b',
      name: 'rem-b',
      server: { name: 'Win', on: 'win' }
    }
    const sharedLocalBot: RawBotSummary = { id: 'shared-bot', name: 'shared-bot' }
    const sharedRemoteBot: RawBotSummary = {
      id: 'shared-bot',
      name: 'shared-bot',
      server: { name: 'Win', on: 'win' }
    }

    // Scenario 1: Remote Needs You #1 must NEVER hijack a local running worktree pod bound to local #1
    const remoteNeed1 = mapRawItemToInboxItem(
      {
        uid: 'uid-rem-1',
        number: 1,
        title: 'Remote approval #1',
        status: 'needs_you',
        chat: { id: 'chat-rem-1', kind: 'chat' },
        question: {
          eventId: 'ev-rem-1',
          text: 'Approve remote?',
          decisions: [{ question: 'Approve remote?', replies: [{ label: 'Yes' }] }]
        },
        version: 1,
        updatedAt: t
      },
      remoteBotB,
      null,
      t
    )!

    const res1 = aggregateThreeZoneState({
      bots: [localBotA, remoteBotB],
      needsYouItems: [remoteNeed1],
      activeItems: [
        {
          bot: localBotA,
          rawItem: {
            uid: 'uid-loc-1',
            number: 1,
            title: 'Local active #1',
            status: 'in_progress',
            chat: { id: 'chat-loc-1', kind: 'chat' },
            updatedAt: t
          }
        }
      ],
      closedItems: [],
      messages: [],
      worktrees: [
        {
          worktreeId: 'repo::/tmp/wt-1',
          status: 'working',
          hostId: 'local',
          bot: 'loc-b',
          linkedItems: [{ number: 1, bot: 'loc-b' }],
          agents: [
            {
              agentType: 'codex',
              state: 'working',
              structuredHostOwned: true,
              stateStartedAt: t
            }
          ]
        }
      ],
      chatsByBotId: new Map(),
      nowMs: t
    })
    assert.equal(
      res1.items[0]?.workerPods?.length ?? 0,
      0,
      'Remote Needs You #1 must not steal local running pod via unscoped byItemNum'
    )
    assert.equal(
      res1.activePipelines[0]?.workerPods.length,
      1,
      'Local In Progress #1 must retain its local running worktree pod'
    )

    // Scenario 2: Same-ID remote bot item must NOT inflate local itemCountByBot or break local single-bot pod attribution
    const res2 = aggregateThreeZoneState({
      bots: [sharedLocalBot, sharedRemoteBot],
      needsYouItems: [],
      activeItems: [
        {
          bot: sharedLocalBot,
          rawItem: {
            uid: 'uid-loc-shared',
            number: 1,
            title: 'Local shared task',
            status: 'in_progress',
            chat: { id: 'chat-loc-shared', kind: 'chat' },
            updatedAt: t
          }
        },
        {
          bot: sharedRemoteBot,
          rawItem: {
            uid: 'uid-rem-shared',
            number: 1,
            title: 'Remote shared task',
            status: 'in_progress',
            chat: { id: 'chat-rem-shared', kind: 'chat' },
            updatedAt: t
          }
        }
      ],
      closedItems: [],
      messages: [],
      worktrees: [
        {
          worktreeId: 'repo::/tmp/wt-shared',
          status: 'working',
          hostId: 'local',
          bot: 'shared-bot',
          agents: [
            {
              agentType: 'claude',
              state: 'working',
              structuredHostOwned: true,
              stateStartedAt: t
            }
          ]
        }
      ],
      chatsByBotId: new Map(),
      nowMs: t
    })
    assert.equal(
      res2.activePipelines.length,
      2,
      'Local pod must attach to local single-task pipeline rather than spawning a 3rd orphan pipeline'
    )
    const localSharedPipe = res2.activePipelines.find((p) => !p.server)!
    const remoteSharedPipe = res2.activePipelines.find((p) => Boolean(p.server))!
    assert.equal(localSharedPipe.workerPods.length, 1)
    assert.equal(remoteSharedPipe.workerPods.length, 0)

    // Scenario 3: When local shared-bot has 0 items and remote shared-bot has 1 item, local pod & local botHomeSignals must NEVER bind to remote cluster
    const res3 = aggregateThreeZoneState({
      bots: [sharedLocalBot, sharedRemoteBot],
      needsYouItems: [],
      activeItems: [
        {
          bot: sharedRemoteBot,
          rawItem: {
            uid: 'uid-rem-waiting',
            number: 1,
            title: 'Remote waiting task',
            status: 'waiting',
            wait: 'Waiting on remote CI',
            chat: { id: 'chat-rem-wait', kind: 'chat' },
            updatedAt: t - 5000
          }
        }
      ],
      closedItems: [],
      messages: [],
      worktrees: [
        {
          worktreeId: 'repo::/tmp/wt-local-only',
          status: 'working',
          hostId: 'local',
          bot: 'shared-bot',
          linkedIssue: 1,
          agents: [
            {
              agentType: 'codex',
              state: 'working',
              structuredHostOwned: true,
              stateStartedAt: t
            }
          ]
        },
        {
          worktreeId: 'bot-home-shared',
          botHome: true,
          hostId: 'local',
          bot: 'shared-bot',
          agents: [
            {
              agentType: 'claude',
              state: 'working',
              orcaSessionId: 'chat-local-home-live',
              lastAsked: 'Local home question',
              stateStartedAt: t
            }
          ]
        }
      ],
      chatsByBotId: new Map([
        ['shared-bot', [{ id: 'chat-local-home-live', title: 'Home', home: true, closed: false }]]
      ]),
      nowMs: t
    })
    const remoteWaitPipe = res3.waitingPipelines.find((p) => p.server?.on === 'win')!
    assert.ok(remoteWaitPipe, 'Remote waiting pipeline must exist in waitingPipelines')
    assert.equal(
      res3.activePipelines.some((p) => p.server?.on === 'win'),
      false,
      'Static remote waiting pipeline must not remain in activePipelines'
    )
    assert.equal(
      remoteWaitPipe.workerPods.length,
      0,
      'Local pod with bare linkedIssue=1 & same botId must NEVER attach to remote cluster'
    )
    assert.equal(
      remoteWaitPipe.status,
      'waiting',
      'Local botHome working signal must NEVER mark remote same-ID pipeline as working'
    )
    const localStandalonePipes = res3.activePipelines.filter((p) => !p.server)
    assert.equal(
      localStandalonePipes.length,
      2,
      'Local unlinked pod and local botHome conversation must remain independent local active pipelines'
    )

    // Scenario 4: Worker unanchoredActiveBotIds & botsByScopeMap strictly isolate local vs remote same-ID bot chat fetches
    const chatsFetchedForEnv: Array<string | null> = []
    const { runner } = createFakeRunner((args) => {
      const envIdx = args.indexOf('--environment')
      const envVal = envIdx >= 0 ? (args[envIdx + 1] ?? null) : null
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({
          bots: [
            { id: 'shared-bot', name: 'shared-bot' },
            { id: 'shared-bot', name: 'shared-bot', server: { name: 'Win', on: 'win' } }
          ]
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        if (envVal === 'win') {
          return okJson({
            items: [
              {
                uid: 'uid-rem-unanchored',
                number: 5,
                title: '远端无单号无会话锚点在途项',
                status: 'in_progress',
                updatedAt: t
              }
            ]
          })
        }
        return okJson({ items: [] })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return okJson({
          messages: [
            {
              id: 'msg_1',
              type: 'handoff',
              from: 'owner',
              to: 'bot:shared-bot',
              chatId: 'chat-local-msg',
              subject: '本机无单号派单',
              created_at: t - 1000
            }
          ]
        })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return okJson({ worktrees: [] })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        chatsFetchedForEnv.push(envVal)
        return okJson({ chats: [] })
      }
      return okJson({})
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => t })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    try {
      const snap = (await worker.request('inbox.refresh')) as InboxSnapshot
      assert.equal(snap.pollError, null)
      assert.deepEqual(
        chatsFetchedForEnv,
        ['win'],
        'Remote unanchored bot must NOT match local same-ID orchestration actor or trigger local bot chats fetch'
      )
    } finally {
      await worker.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('Waiting zone classification & same-Bot cross-chat closed-vs-open isolation (US-02 regression + cross-Bot REQ-123 handoff)', () => {
    const NOW = 1_777_300_000_000

    // Case 1: waiting pipeline with historical done node + stopped child Worker (no active node/pod) -> waitingPipelines, NOT activePipelines
    const waitingWithHistory = {
      pipelineKey: 'task:PROJ-501',
      taskKey: 'PROJ-501',
      title: '等待外部定时复评窗口',
      status: 'waiting' as const,
      currentBotId: 'bot-qa',
      currentBotName: 'qa-bot',
      currentChatId: 'chat-wait-501',
      itemNumber: 501,
      waitingNote: '等待定时提醒',
      externalLinks: [],
      updatedAt: NOW - 10_000,
      workerPods: [
        {
          podId: 'pod-stopped-1',
          status: 'stopped' as const,
          agentName: 'codex',
          branch: 'fix/old',
          taskSummary: '已停止的历史子 Worker',
          startedAt: NOW - 300_000,
          settledAt: NOW - 240_000,
          terminalHandle: null,
          worktreeId: null,
          workspaceKind: 'worktree' as const,
          hostId: 'local'
        }
      ],
      relayChain: [
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot' as const,
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'completed' as const,
          itemStatus: 'done' as const,
          round: 1,
          chatId: 'chat-dev-501',
          chatAvailable: true,
          handedOffAt: NOW - 200_000,
          handoffSummary: '已完成前置检查',
          links: [],
          workerPods: [
            {
              podId: 'pod-stopped-1',
              status: 'stopped' as const,
              agentName: 'codex',
              branch: 'fix/old',
              taskSummary: '已停止的历史子 Worker',
              startedAt: NOW - 300_000,
              settledAt: NOW - 240_000,
              terminalHandle: null,
              worktreeId: null,
              workspaceKind: 'worktree' as const,
              hostId: 'local'
            }
          ]
        },
        {
          nodeId: 'bot-qa:2',
          roleKind: 'bot' as const,
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'waiting' as const,
          itemStatus: 'waiting' as const,
          round: 2,
          chatId: 'chat-wait-501',
          chatAvailable: true,
          handedOffAt: NOW - 10_000,
          handoffSummary: null,
          waitingNote: '等待定时提醒',
          links: []
        }
      ]
    }
    assert.equal(
      isStaticWaitingPipeline(waitingWithHistory),
      true,
      'waiting pipeline with only historical done node and stopped child Worker must stay in waitingPipelines'
    )

    // Case 2: Same Bot with closed #24 (chat A, home) and waiting #349 (chat B, topic) both containing short code US-02
    const opsBot = { id: 'bot-ops', name: 'ops-bot', paused: false }
    const devBot = { id: 'bot-dev', name: 'dev-bot', paused: false }
    const qaBot = { id: 'bot-qa', name: 'qa-bot', paused: false }

    const aggSameBot = aggregateThreeZoneState({
      bots: [opsBot],
      needsYouItems: [],
      activeItems: [
        {
          bot: opsBot,
          rawItem: {
            uid: 'uid-349',
            number: 349,
            title: '节点 US-02 月付续费提醒与稳定性复评',
            status: 'waiting',
            wait: '等待 2027-01-11 09:00 定时提醒',
            updatedAt: NOW - 20_000,
            chat: { id: 'chat-us02-topic-349', kind: 'topic', title: 'US-02 续费复评' }
          }
        }
      ],
      closedItems: [
        {
          bot: opsBot,
          rawItem: {
            uid: 'uid-24',
            number: 24,
            title: '12 月 6 日下架节点 US-02',
            status: 'done',
            closedAt: NOW - 86_400_000,
            updatedAt: NOW - 86_400_000,
            closeNote: '已完成下架归档',
            chat: { id: 'chat-us02-home-24', kind: 'home', title: 'Home' }
          }
        }
      ],
      messages: [],
      worktrees: [],
      chatsByBotId: new Map([
        [
          'bot-ops',
          [
            { id: 'chat-us02-home-24', home: true, title: 'Home' },
            { id: 'chat-us02-topic-349', home: false, title: 'US-02 续费复评' }
          ]
        ]
      ]),
      nowMs: NOW
    })

    assert.equal(aggSameBot.activePipelines.length, 0, 'waiting #349 must NOT fall into activePipelines')
    assert.equal(aggSameBot.waitingPipelines.length, 1, '#349 must be independently placed in waitingPipelines')
    assert.equal(aggSameBot.waitingPipelines[0].itemNumber, 349)
    assert.equal(aggSameBot.waitingPipelines[0].status, 'waiting')
    assert.equal(aggSameBot.completedPipelines.length, 1, '#24 must remain independently in completedPipelines')
    assert.equal(aggSameBot.completedPipelines[0].itemNumber, 24)
    assert.notEqual(
      aggSameBot.waitingPipelines[0].pipelineKey,
      aggSameBot.completedPipelines[0].pipelineKey,
      'disambiguated pipelineKeys must prevent #24 from colliding with #349'
    )

    // Case 3: Cross-Bot handoff (dev-bot done -> qa-bot waiting, sharing REQ-123) MUST still merge into ONE pipeline in waitingPipelines
    const aggCrossBot = aggregateThreeZoneState({
      bots: [devBot, qaBot],
      needsYouItems: [],
      activeItems: [
        {
          bot: qaBot,
          rawItem: {
            uid: 'uid-qa-123',
            number: 124,
            title: '[REQ-123] QA 等待灰度窗口验证',
            status: 'waiting',
            wait: '等待灰度发布完成',
            updatedAt: NOW - 15_000,
            chat: { id: 'chat-qa-123', kind: 'topic', title: 'REQ-123 QA' }
          }
        }
      ],
      closedItems: [
        {
          bot: devBot,
          rawItem: {
            uid: 'uid-dev-123',
            number: 123,
            title: '[REQ-123] Dev 完成代码实现',
            status: 'done',
            closedAt: NOW - 60_000,
            updatedAt: NOW - 60_000,
            closeNote: '已交付 QA',
            chat: { id: 'chat-dev-123', kind: 'topic', title: 'REQ-123 Dev' }
          }
        }
      ],
      messages: [],
      worktrees: [],
      chatsByBotId: new Map([
        ['bot-dev', [{ id: 'chat-dev-123', home: false, title: 'REQ-123 Dev' }]],
        ['bot-qa', [{ id: 'chat-qa-123', home: false, title: 'REQ-123 QA' }]]
      ]),
      nowMs: NOW
    })

    assert.equal(aggCrossBot.activePipelines.length, 0, 'cross-Bot waiting pipeline with done upstream must stay in waitingPipelines')
    assert.equal(aggCrossBot.waitingPipelines.length, 1, 'cross-Bot REQ-123 must merge into one waiting pipeline')
    assert.equal(aggCrossBot.completedPipelines.length, 0, 'merged done upstream must not duplicate into completedPipelines')
    const crossBots = aggCrossBot.waitingPipelines[0].relayChain
      .filter((n) => n.roleKind === 'bot')
      .map((n) => n.botId)
    assert.ok(crossBots.includes('bot-dev') && crossBots.includes('bot-qa'), 'merged cross-Bot chain must contain both dev-bot and qa-bot')
  })

  test('BUG-72 AC-01: preservedWaitingPipelines scopes succeededBotIds by getBotScopeKey(p.currentBotId, p.server) for remote same-ID bots', async () => {
    const nowMs = 1_765_000_000_000
    let pollRound = 1

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({
          bots: [
            { id: 'shared-bot', name: 'shared-bot', paused: false },
            {
              id: 'shared-bot',
              name: 'shared-bot',
              paused: false,
              server: { name: 'WinHost', on: 'win' }
            }
          ]
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const envIdx = args.indexOf('--environment')
        const envVal = envIdx >= 0 ? args[envIdx + 1] : null

        if (pollRound === 1) {
          // Round 1: both local & remote succeed; remote shared-bot has static waiting #42
          if (envVal === 'win') {
            return okJson({
              items: [
                makeRawItem({
                  uid: 'u-rem-wait-42',
                  number: 42,
                  status: 'waiting',
                  title: '[PROJ-721] 等待远端构建产物上传',
                  wait: { text: '等待 WinHost 构建上传', at: nowMs - 20_000 },
                  links: [{ url: 'https://github.com/acme/repo-win/pull/42', kind: 'pr' }],
                  chat: { id: 'chat-rem-42', kind: 'chat', title: '[PROJ-721] 远端等待' },
                  updatedAt: nowMs - 20_000
                })
              ]
            })
          }
          return okJson({ items: [] })
        }

        if (pollRound === 2) {
          // Round 2: remote shared-bot fails (transient timeout), while local shared-bot succeeds
          // and even exposes a local needs_you item with the SAME host-independent itemNumber #42
          if (envVal === 'win') {
            return errJson('timeout', 'remote win host transient timeout')
          }
          return okJson({
            items: [
              makeRawItem({
                uid: 'u-loc-needs-42',
                number: 42,
                status: 'needs_you',
                title: '[PROJ-721] 本机独立仓审批',
                links: [{ url: 'https://github.com/acme/repo-mac/pull/42', kind: 'pr' }],
                chat: { id: 'chat-loc-42', kind: 'chat', title: '[PROJ-721] 本机审批' },
                updatedAt: nowMs - 5_000
              })
            ]
          })
        }

        // Round 3: remote shared-bot recovers and succeeds with empty items (waiting #42 finished/cleared),
        // while local shared-bot experiences a transient timeout!
        if (envVal === 'win') {
          return okJson({ items: [] })
        }
        return errJson('timeout', 'local shared-bot transient timeout')
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const envIdx = args.indexOf('--environment')
        const envVal = envIdx >= 0 ? args[envIdx + 1] : null
        const num = Number(args[3])
        if (!envVal && num === 42) {
          return okJson({
            item: makeRawItem({
              uid: 'u-loc-needs-42',
              number: 42,
              status: 'needs_you',
              title: '[PROJ-721] 本机独立仓审批',
              links: [{ url: 'https://github.com/acme/repo-mac/pull/42', kind: 'pr' }],
              chat: { id: 'chat-loc-42', kind: 'chat', title: '[PROJ-721] 本机审批' },
              updatedAt: nowMs - 5_000
            }),
            events: [
              {
                id: 'evt-loc-42',
                kind: 'ask',
                createdAt: nowMs - 5_000,
                payload: {
                  questions: [{ prompt: '批准本机发布？', options: [{ label: '批准' }] }]
                }
              }
            ]
          })
        }
        return okJson({ item: null, events: [] })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return okJson({ chats: [] })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return okJson({ messages: [] })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return okJson({ worktrees: [] })
      }
      return okJson({})
    })

    workerModule.setWorkerTestDeps({ cliRunner: runner, now: () => nowMs })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    try {
      await flushAsync()

      const r1 = (await worker.request('inbox.getState', {
        supportsWaitingZone: true
      })) as InboxSnapshot
      assert.equal(r1.waitingPipelines?.length, 1, 'Round 1 must place remote waiting #42 in waitingPipelines')
      assert.equal(r1.waitingPipelines?.[0]?.server?.on, 'win')

      // Round 2: remote shared-bot fails, local shared-bot succeeds -> remote waiting #42 MUST be preserved!
      pollRound = 2
      const r2 = (await worker.request('inbox.refresh', {
        supportsWaitingZone: true
      })) as InboxSnapshot
      assert.equal(r2.items.length, 1, 'Local shared-bot needs_you #42 must appear in items')
      assert.ok(
        (r2.waitingPipelines ?? []).some(
          (p) => p.server?.on === 'win' && p.itemNumber === 42 && p.taskKey === 'PROJ-721'
        ),
        'Remote shared-bot waiting #42 must stay preserved when only local same-ID shared-bot succeeded'
      )

      // Round 3: remote shared-bot succeeds with 0 items, local shared-bot fails -> remote waiting #42 MUST be cleared (no zombie)!
      pollRound = 3
      const r3 = (await worker.request('inbox.refresh', {
        supportsWaitingZone: true
      })) as InboxSnapshot
      assert.equal(
        (r3.waitingPipelines ?? []).some((p) => p.server?.on === 'win'),
        false,
        'Remote shared-bot waiting #42 must NOT be zombie-preserved once remote shared-bot poll succeeded'
      )
    } finally {
      await worker.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('BUG-72 AC-03: parsePipelineKeyDisambiguator strips @item: cluster suffix and preserves @repo:/@scope: through aggregateThreeZoneState & partial-failure superseding', () => {
    const nowMs = 1_765_000_000_000

    // 1) Direct unit coverage of @item: combinations with @repo:, @scope:, and :item:
    assert.deepEqual(
      parsePipelineKeyDisambiguator('task:PROJ-900@repo:github.com/acme/beta@item:24'),
      {
        kind: 'repo',
        value: 'github.com/acme/beta',
        repoKeys: ['repo-full:github.com/acme/beta', 'repo-owner:acme/beta', 'repo-slug:beta']
      }
    )
    assert.deepEqual(
      parsePipelineKeyDisambiguator('task:PROJ-900@repo:acme/beta@item:24-2:item:u-1'),
      {
        kind: 'repo',
        value: 'acme/beta',
        repoKeys: ['repo-owner:acme/beta', 'repo-slug:beta']
      }
    )
    assert.deepEqual(
      parsePipelineKeyDisambiguator('task:PROJ-900@scope:chat-a-900@item:24'),
      {
        kind: 'scope',
        value: 'chat-a-900',
        repoKeys: []
      }
    )
    assert.deepEqual(
      parsePipelineKeyDisambiguator('task:PROJ-900@scope:bot@win-host@item:24:item:u-2'),
      {
        kind: 'scope',
        value: 'bot@win-host',
        repoKeys: []
      }
    )
    assert.equal(
      parsePipelineKeyDisambiguator('task:US-02@item:24'),
      null,
      'bare taskKey with only @item: disambiguator must not be mistaken for @repo: or @scope:'
    )

    // 2) End-to-end cluster collision in aggregateThreeZoneState producing @scope:...@item:24 at src/domain.ts:7194
    const opsBot: RawBotSummary = { id: 'bot-ops', name: 'ops-bot', paused: false }
    const qaBot: RawBotSummary = { id: 'bot-qa', name: 'qa-bot', paused: false }
    const agg = aggregateThreeZoneState({
      bots: [opsBot, qaBot],
      needsYouItems: [
        {
          uid: 'u-alpha-10',
          number: 10,
          botId: 'bot-qa',
          botName: 'qa-bot',
          chatId: 'chat-alpha-10',
          title: '[PROJ-723] Alpha 仓审批',
          context: '',
          questions: [],
          externalLinks: [
            { label: 'PR', url: 'https://github.com/acme/repo-alpha/pull/10', kind: 'pr' }
          ],
          version: 1,
          askEventId: 'ev-10',
          askedAt: nowMs - 30_000,
          updatedAt: nowMs - 30_000
        },
        {
          uid: 'u-gamma-11',
          number: 11,
          botId: 'bot-qa',
          botName: 'qa-bot',
          chatId: 'chat-gamma-11',
          title: '[PROJ-723] Gamma 仓审批',
          context: '',
          questions: [],
          externalLinks: [
            { label: 'PR', url: 'https://github.com/acme/repo-gamma/pull/11', kind: 'pr' }
          ],
          version: 1,
          askEventId: 'ev-11',
          askedAt: nowMs - 29_000,
          updatedAt: nowMs - 29_000
        }
      ],
      activeItems: [
        {
          bot: opsBot,
          rawItem: {
            uid: 'u-home-349',
            number: 349,
            title: '[PROJ-723] Home 等待窗口 A',
            status: 'waiting',
            wait: '等待窗口 A',
            chat: { id: 'chat-ops-home', kind: 'home', title: 'Home' },
            updatedAt: nowMs - 20_000
          }
        }
      ],
      closedItems: [
        {
          bot: opsBot,
          rawItem: {
            uid: 'u-home-24',
            number: 24,
            title: '[PROJ-723] Home 历史归档 B',
            status: 'done',
            closedAt: nowMs - 86_400_000,
            closeNote: '已归档',
            chat: { id: 'chat-ops-home', kind: 'home', title: 'Home' },
            updatedAt: nowMs - 86_400_000
          }
        }
      ],
      messages: [],
      worktrees: [],
      chatsByBotId: new Map([['bot-ops', [{ id: 'chat-ops-home', home: true, title: 'Home' }]]]),
      nowMs
    })

    assert.equal(agg.waitingPipelines.length, 1)
    assert.equal(agg.completedPipelines.length, 1)
    assert.equal(agg.completedPipelines[0].pipelineKey, 'task:PROJ-723@scope:chat-ops-home@item:24')
    assert.deepEqual(parsePipelineKeyDisambiguator(agg.completedPipelines[0].pipelineKey), {
      kind: 'scope',
      value: 'chat-ops-home',
      repoKeys: []
    })

    // 3) Preserved card with @repo:acme/repo-beta@item:24 (even with externalLinks stripped) retains repo identity across superseding checks
    const strippedPreservedBetaCard = {
      ...agg.waitingPipelines[0],
      pipelineKey: 'task:PROJ-723@repo:acme/repo-beta@item:24',
      externalLinks: [],
      relayChain: agg.waitingPipelines[0].relayChain.map((n) => ({
        ...n,
        links: [],
        handoffSummary: null,
        outputMarkdown: null
      }))
    }

    // Cross-repo needs_you (acme/repo-alpha & acme/repo-gamma) MUST NOT supersede @repo:acme/repo-beta@item:24
    assert.equal(
      isPreservedPipelineSupersededByUpperNeeds(strippedPreservedBetaCard, agg.items),
      false,
      'conflicting repos must NOT supersede @repo:acme/repo-beta@item:24 waiting card'
    )

    // Same-repo needs_you (acme/repo-beta) MUST supersede @repo:acme/repo-beta@item:24 via recovered @repo: identity
    const sameRepoBetaNeeds: InboxItem = {
      ...agg.items[0],
      uid: 'u-beta-handoff',
      number: 500,
      chatId: 'chat-qa-beta-500',
      pipelineKey: 'task:PROJ-723',
      taskKey: 'PROJ-723',
      externalLinks: [
        { label: 'PR', url: 'https://github.com/acme/repo-beta/pull/500', kind: 'pr' }
      ]
    }
    assert.equal(
      isPreservedPipelineSupersededByUpperNeeds(strippedPreservedBetaCard, [sameRepoBetaNeeds]),
      true,
      'same-repo acme/repo-beta needs_you must supersede @repo:acme/repo-beta@item:24 waiting card'
    )
  })
})
