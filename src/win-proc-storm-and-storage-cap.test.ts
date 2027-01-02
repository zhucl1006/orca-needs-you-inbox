import { assert, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { JsonValue, OrcaWorkerApi } from 'orca/worker'
import type { CliRunner } from './cli.ts'
import {
  STORAGE_KEY_CACHED,
  STORAGE_KEY_REPLIED,
  STORAGE_KEY_TOKEN_CACHE,
  type InboxSnapshot
} from './protocol.ts'
import {
  STORAGE_KEY_BUDGET_BYTES,
  STORAGE_KEY_HARD_LIMIT_BYTES,
  buildTokenCacheShardKey,
  buildTokenCacheWritePlan,
  createStorageWriteBackoffController,
  enforceRecordStorageBudget,
  enforceSnapshotStorageBudget,
  isAllowedTokenCacheShardKey,
  isShardedTokenCacheManifest,
  readShardedTokenCache,
  readShardedTokenCacheDetailed,
  utf8JsonByteLength
} from './storage-budget.ts'
import type { TokenSummaryCacheEntry } from './token-diagnostics.ts'
import * as workerModule from './worker.ts'

function okJson(result: unknown): string {
  return JSON.stringify({ ok: true, result })
}

function createFakeRunner(
  handler: (args: readonly string[]) => string | Promise<string>
): {
  runner: CliRunner
  calls: string[][]
} {
  const calls: string[][] = []
  const runner: CliRunner = {
    async exec(args) {
      calls.push([...args])
      const stdout = await handler(args)
      return { stdout, stderr: '' }
    }
  }
  return { runner, calls }
}

function makeRawItem(overrides: Record<string, unknown> = {}) {
  return {
    uid: 'u-1',
    number: 42,
    title: 'PROJ-12 Review deployment checklist',
    status: 'needs_you',
    version: 1,
    updatedAt: 1_700_000_000_000,
    chat: { id: 'chat-1', title: 'PROJ-12 work', kind: 'task' },
    question: {
      eventId: 'ev-1',
      prompt: 'Approve release?',
      options: ['Approve', 'Hold']
    },
    ...overrides
  }
}

function makeTokenEntry(id: string, padSize: number, lastAccessedAt: number): TokenSummaryCacheEntry {
  return {
    cacheKey: `cache-${id}`,
    fingerprint: `fp-${id}-${'x'.repeat(padSize)}`,
    billFilePath: `/synthetic/sessions/${id}.jsonl`,
    provider: 'anthropic',
    model: 'claude-sonnet',
    tier: 'standard',
    quality: 'exact',
    sourceHint: null,
    llmCalls: 8,
    totalInputTokens: 8000,
    totalOutputTokens: 4000,
    totalCacheReadTokens: 6000,
    thinkingTokens: null,
    peakContextTokens: 4000,
    over200kCalls: 0,
    spikeCount: 0,
    maxSpikeDelta: 0,
    hasContinuousCalls: false,
    lastAccessedAt
  }
}

describe('Windows process storm throttling & 256 KiB storage key budget', () => {
  test('resolveEffectivePollConcurrency converges Windows local=3, Windows remote=2, non-Windows remote=3, and honors override', () => {
    assert.equal(
      workerModule.resolveEffectivePollConcurrency({ platform: 'win32', isRemote: false }),
      workerModule.WINDOWS_POLL_CONCURRENCY
    )
    assert.equal(workerModule.WINDOWS_POLL_CONCURRENCY, 3)
    assert.equal(
      workerModule.resolveEffectivePollConcurrency({ platform: 'win32', isRemote: true }),
      workerModule.WINDOWS_REMOTE_POLL_CONCURRENCY
    )
    assert.equal(workerModule.WINDOWS_REMOTE_POLL_CONCURRENCY, 2)
    assert.equal(
      workerModule.resolveEffectivePollConcurrency({ platform: 'darwin', isRemote: false }),
      workerModule.POLL_CONCURRENCY
    )
    assert.equal(
      workerModule.resolveEffectivePollConcurrency({ platform: 'linux', isRemote: true }),
      workerModule.REMOTE_POLL_CONCURRENCY
    )
    assert.equal(
      workerModule.resolveEffectivePollConcurrency({
        platform: 'win32',
        isRemote: false,
        override: 5
      }),
      5
    )
  })

  test('Windows poll semaphore caps instantaneous CLI concurrency across all phases (<=3 local, <=2 paired remote)', async () => {
    const bots = [
      ...Array.from({ length: 8 }, (_, idx) => ({
        id: `local-${idx + 1}`,
        name: `local-bot-${idx + 1}`,
        paused: false
      })),
      ...Array.from({ length: 6 }, (_, idx) => ({
        id: `remote-${idx + 1}`,
        name: `remote-bot-${idx + 1}`,
        paused: false,
        server: { id: 'srv-1', name: 'build-box', on: 'build-box' }
      }))
    ]
    let inFlightTotal = 0
    let peakTotal = 0
    let inFlightRemote = 0
    let peakRemote = 0

    const { runner } = createFakeRunner((args) => {
      const isRemote = args.includes('--environment')
      inFlightTotal += 1
      if (inFlightTotal > peakTotal) peakTotal = inFlightTotal
      if (isRemote) {
        inFlightRemote += 1
        if (inFlightRemote > peakRemote) peakRemote = inFlightRemote
      }
      return new Promise<string>((resolve) => {
        setTimeout(() => {
          inFlightTotal -= 1
          if (isRemote) inFlightRemote -= 1
          if (args[0] === 'bot' && args[1] === 'list') {
            resolve(okJson({ bots }))
            return
          }
          if (args[0] === 'orchestration' && args[1] === 'inbox') {
            resolve(okJson({ messages: [] }))
            return
          }
          if (args[0] === 'worktree' && args[1] === 'ps') {
            resolve(okJson({ worktrees: [] }))
            return
          }
          if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
            const botId = args[args.indexOf('--bot') + 1]
            resolve(
              okJson({
                items: [
                  makeRawItem({
                    uid: `u-${botId}`,
                    number: 100 + Number(botId.split('-')[1]),
                    chat: { id: `chat-${botId}`, title: `PROJ-${botId}`, kind: 'task' }
                  })
                ],
                nextCursor: null
              })
            )
            return
          }
          if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
            resolve(okJson({ item: makeRawItem({ number: Number(args[3]) }), events: [] }))
            return
          }
          resolve(okJson({ chats: [], terminals: [] }))
        }, 12)
      })
    })

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      platform: 'win32',
      now: () => 1_700_000_000_000
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      const snap = await worker.request('inbox.refresh')
      assert.equal(snap.items.length, 14)
      assert.ok(peakTotal <= 3, `expected Windows peak total CLI <= 3, got ${peakTotal}`)
      assert.ok(peakRemote <= 2, `expected Windows peak remote CLI <= 2, got ${peakRemote}`)
    } finally {
      await worker.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('paused bots are skipped on warm polls, refreshed on forceFull manual refresh, and woken when unpaused', async () => {
    let virtualNow = 1_700_000_000_000
    let pausedFlag = true
    let itemListCallsForPaused = 0

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({
          bots: [
            { id: 'bot-active', name: 'dev-bot', paused: false },
            { id: 'bot-paused', name: 'idle-bot', paused: pausedFlag }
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
        const botId = args[args.indexOf('--bot') + 1]
        if (botId === 'bot-paused') {
          itemListCallsForPaused += 1
        }
        return okJson({ items: [], nextCursor: null })
      }
      return okJson({ chats: [], terminals: [] })
    })

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      platform: 'win32',
      initialPanelVisible: false,
      now: () => virtualNow
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      // Initial poll runs on startup; wait a tick and verify paused bot polled once
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(itemListCallsForPaused, 1)

      // Trigger panel_open warm poll (not forceFull) after 65s -> paused bot must be skipped
      virtualNow += 65_000
      await worker.request('inbox.reportPanelActivity', {
        panelId: 'p1',
        visible: true,
        lastInteractionAt: virtualNow
      })
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(itemListCallsForPaused, 1, 'paused bot must be skipped on warm poll')

      // Manual forceFull refresh must bypass paused skip
      virtualNow += 5_000
      await worker.request('inbox.refresh')
      assert.equal(itemListCallsForPaused, 2, 'manual refresh must force-poll paused bot')

      // Unpause bot and trigger warm poll -> must wake immediately
      pausedFlag = false
      await worker.request('inbox.reportPanelActivity', { panelId: 'p1', visible: false })
      virtualNow += 65_000
      await worker.request('inbox.reportPanelActivity', {
        panelId: 'p1',
        visible: true,
        lastInteractionAt: virtualNow
      })
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(itemListCallsForPaused, 3, 'unpaused bot must wake immediately')
    } finally {
      await worker.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('slow endpoint caching: warm polls skip done/canceled & reuse bot chats, and paginated backfill triggers when open item closes', async () => {
    let virtualNow = 1_700_000_000_000
    let item1Open = true
    const itemListStatuses: string[] = []
    let chatsCalls = 0

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [{ id: 'b1', name: 'dev-bot', paused: false }] })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') {
        return okJson({ messages: [] })
      }
      if (args[0] === 'worktree' && args[1] === 'ps') {
        return okJson({ worktrees: [] })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const statusIdx = args.indexOf('--status')
        const status = statusIdx >= 0 ? args[statusIdx + 1] : ''
        const cursorIdx = args.indexOf('--cursor')
        const cursor = cursorIdx >= 0 ? args[cursorIdx + 1] : null
        itemListStatuses.push(`${status}${cursor ? `@${cursor}` : ''}`)
        if (status === 'done,canceled') {
          if (!cursor) {
            return okJson({
              items: [
                makeRawItem({
                  uid: 'u-closed-1',
                  number: 101,
                  status: 'done',
                  closedAt: virtualNow - 1000
                })
              ],
              nextCursor: 'page-2'
            })
          }
          return okJson({
            items: [
              makeRawItem({
                uid: 'u-open-1',
                number: 42,
                status: 'done',
                closedAt: virtualNow - 500
              })
            ],
            nextCursor: null
          })
        }
        const openItems = item1Open
          ? [
              makeRawItem({
                uid: 'u-open-1',
                number: 42,
                status: 'needs_you',
                chat: { id: 'chat-1', title: 'PROJ-12 work', kind: 'task' }
              })
            ]
          : []
        const closedItems = status.includes('done')
          ? [
              makeRawItem({
                uid: 'u-closed-old',
                number: 10,
                status: 'done',
                closedAt: virtualNow - 10_000,
                chat: { id: 'chat-1', title: 'PROJ-10 done', kind: 'task' }
              })
            ]
          : []
        return okJson({ items: [...openItems, ...closedItems], nextCursor: null })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        return okJson({ item: makeRawItem({ uid: 'u-open-1', number: 42 }), events: [] })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        chatsCalls += 1
        return okJson({ chats: [{ id: 'chat-1', title: 'PROJ-12 work', kind: 'task' }] })
      }
      return okJson({ terminals: [] })
    })

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      platform: 'win32',
      initialPanelVisible: false,
      now: () => virtualNow
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 20, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(itemListStatuses[0], 'needs-you,in-progress,waiting,done,canceled')
      assert.equal(chatsCalls, 1)

      // Warm poll 25s later (within 60s chats TTL and 120s closed TTL) -> skips done,canceled & reuses chats
      virtualNow += 25_000
      await worker.request('inbox.reportPanelActivity', {
        panelId: 'p1',
        visible: true,
        lastInteractionAt: virtualNow
      })
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(itemListStatuses[1], 'needs-you,in-progress,waiting')
      assert.equal(chatsCalls, 1, 'bot chats should be served from 60s cache')

      // Now open item u-open-1 disappears (closed) -> warm poll must trigger paginated done,canceled backfill
      item1Open = false
      await worker.request('inbox.reportPanelActivity', { panelId: 'p1', visible: false })
      virtualNow += 25_000
      await worker.request('inbox.reportPanelActivity', {
        panelId: 'p1',
        visible: true,
        lastInteractionAt: virtualNow
      })
      await new Promise((r) => setTimeout(r, 40))
      assert.ok(
        itemListStatuses.includes('done,canceled') &&
          itemListStatuses.includes('done,canceled@page-2'),
        `expected paginated closed backfill, got: ${itemListStatuses.join(', ')}`
      )
    } finally {
      await worker.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('computeEffectivePollDelayMs applies exponential backoff, hidden slowdown, and idle slowdown', () => {
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 0,
        panelVisible: true,
        idleDurationMs: 0,
        hasPendingOrActiveWork: false
      }),
      15_000
    )
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 2,
        panelVisible: true,
        idleDurationMs: 0,
        hasPendingOrActiveWork: true
      }),
      60_000
    )
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 10,
        panelVisible: true,
        idleDurationMs: 0,
        hasPendingOrActiveWork: true
      }),
      240_000
    )
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 0,
        panelVisible: false,
        idleDurationMs: 0,
        hasPendingOrActiveWork: true
      }),
      30_000
    )
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 0,
        panelVisible: false,
        idleDurationMs: 0,
        hasPendingOrActiveWork: false
      }),
      60_000
    )
    assert.equal(
      workerModule.computeEffectivePollDelayMs({
        baseIntervalSeconds: 15,
        consecutiveFailures: 0,
        panelVisible: true,
        idleDurationMs: workerModule.PANEL_IDLE_THRESHOLD_MS + 1000,
        hasPendingOrActiveWork: false
      }),
      45_000
    )
  })

  test('multi-panel lease aggregation, lease expiry auto-reclaim, and activity updates', async () => {
    let virtualNow = 1_700_000_000_000
    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') return okJson({ bots: [] })
      if (args[0] === 'orchestration' && args[1] === 'inbox') return okJson({ messages: [] })
      if (args[0] === 'worktree' && args[1] === 'ps') return okJson({ worktrees: [] })
      return okJson({ items: [], chats: [], terminals: [] })
    })

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      platform: 'win32',
      panelLeaseTtlMs: 60_000,
      now: () => virtualNow
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 15, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      await new Promise((r) => setTimeout(r, 30))
      // Panel A visible, Panel B visible
      const r1 = await worker.request('inbox.reportPanelActivity', {
        panelId: 'panel-a',
        visible: true,
        lastInteractionAt: virtualNow
      })
      assert.equal(r1.effectivePollIntervalMs, 15_000)

      await worker.request('inbox.reportPanelActivity', {
        panelId: 'panel-b',
        visible: true,
        lastInteractionAt: virtualNow
      })

      // Hide Panel A -> Panel B still visible => stays at 15s
      const r2 = await worker.request('inbox.reportPanelActivity', {
        panelId: 'panel-a',
        visible: false
      })
      assert.equal(r2.effectivePollIntervalMs, 15_000)

      // Advance past Panel B lease TTL (60s) -> Panel B expires, all panels inactive => slows to 60s
      virtualNow += 65_000
      const r3 = await worker.request('inbox.reportPanelActivity', {
        panelId: 'panel-c',
        visible: false
      })
      assert.equal(r3.effectivePollIntervalMs, 60_000)
    } finally {
      await worker.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('fault-domain isolation: single-bot business error isolates from healthy bots; paired remote host timeout backs off host without slowing local poll', async () => {
    let virtualNow = 1_700_000_000_000
    let remoteBotCalls = 0
    let brokenLocalCalls = 0
    let healthyLocalCalls = 0

    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({
          bots: [
            { id: 'healthy-1', name: 'healthy-bot', paused: false },
            { id: 'broken-1', name: 'broken-bot', paused: false },
            {
              id: 'r-1',
              name: 'remote-a',
              paused: false,
              server: { id: 's1', name: 'srv-a', on: 'srv-a' }
            },
            {
              id: 'r-2',
              name: 'remote-b',
              paused: false,
              server: { id: 's1', name: 'srv-a', on: 'srv-a' }
            }
          ]
        })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') return okJson({ messages: [] })
      if (args[0] === 'worktree' && args[1] === 'ps') return okJson({ worktrees: [] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        const botId = args[args.indexOf('--bot') + 1]
        if (botId === 'healthy-1') {
          healthyLocalCalls += 1
          return okJson({ items: [], nextCursor: null })
        }
        if (botId === 'broken-1') {
          brokenLocalCalls += 1
          return JSON.stringify({
            ok: false,
            error: { code: 'action_failed', message: 'bot config invalid' }
          })
        }
        remoteBotCalls += 1
        return JSON.stringify({
          ok: false,
          error: { code: 'timeout', message: 'remote host unreachable' }
        })
      }
      return okJson({ chats: [], terminals: [] })
    })

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      platform: 'win32',
      initialPanelVisible: false,
      now: () => virtualNow
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 15, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      // Poll 1 (startup): all 4 bots attempted
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(healthyLocalCalls, 1)
      assert.equal(brokenLocalCalls, 1)
      assert.equal(remoteBotCalls, 2)

      // Panel activity shows global interval is NOT exponentially backed off by single-bot or paired-remote faults
      virtualNow += 16_000
      const act = await worker.request('inbox.reportPanelActivity', {
        panelId: 'p1',
        visible: true,
        lastInteractionAt: virtualNow
      })
      assert.equal(act.effectivePollIntervalMs, 15_000)

      // Poll 2 (triggered by panel_open at +16s, within 30s backoff window):
      // healthy-1 runs, broken-1 & remote srv-a bots are skipped by fault-domain backoff!
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(healthyLocalCalls, 2)
      assert.equal(brokenLocalCalls, 1, 'broken bot must be skipped during backoff')
      assert.equal(remoteBotCalls, 2, 'remote host bots must be skipped during host backoff')

      // Manual refresh clears all fault-domain backoffs immediately
      await worker.request('inbox.refresh')
      assert.equal(healthyLocalCalls, 3)
      assert.equal(brokenLocalCalls, 2)
      assert.equal(remoteBotCalls, 4)
    } finally {
      await worker.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('72-bot Windows scale poll completes intact with semaphore peak <= 3', async () => {
    const bots72 = Array.from({ length: 72 }, (_, idx) => ({
      id: `bot-${idx + 1}`,
      name: `fleet-bot-${idx + 1}`,
      paused: false
    }))
    let virtualNow = 1_700_000_000_000
    let inFlight = 0
    let peak = 0

    const { runner } = createFakeRunner((args) => {
      inFlight += 1
      if (inFlight > peak) peak = inFlight
      return new Promise<string>((resolve) => {
        setTimeout(() => {
          inFlight -= 1
          virtualNow += 50
          if (args[0] === 'bot' && args[1] === 'list') {
            resolve(okJson({ bots: bots72 }))
            return
          }
          if (args[0] === 'orchestration' && args[1] === 'inbox') {
            resolve(okJson({ messages: [] }))
            return
          }
          if (args[0] === 'worktree' && args[1] === 'ps') {
            resolve(okJson({ worktrees: [] }))
            return
          }
          if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
            const botId = args[args.indexOf('--bot') + 1]
            const num = Number(botId.replace('bot-', ''))
            resolve(
              okJson({
                items: [makeRawItem({ uid: `u-w72-${num}`, number: 2000 + num })],
                nextCursor: null
              })
            )
            return
          }
          if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
            const num = Number(args[3])
            resolve(okJson({ item: makeRawItem({ uid: `u-w72-${num - 2000}`, number: num }), events: [] }))
            return
          }
          resolve(okJson({ chats: [], terminals: [] }))
        }, 2)
      })
    })

    workerModule.setWorkerTestDeps({
      cliRunner: runner,
      platform: 'win32',
      now: () => virtualNow
    })
    const host = mockHost({ settings: { pollIntervalSeconds: 60, notificationsEnabled: false } })
    const worker = await mountWorker(workerModule, { host })
    try {
      const snap = await worker.request('inbox.refresh')
      assert.equal(snap.pollError, null, `unexpected pollError: ${snap.pollError}`)
      assert.equal(snap.items.length, 72)
      assert.ok(peak <= 3, `expected peak concurrency <= 3 on win32, got ${peak}`)
    } finally {
      await worker.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('tokenSummaryCache dual-slot sharding keeps every key <= 200 KiB, supports legacy flat read, and enforces strict manifest validation', async () => {
    const store = new Map<string, JsonValue>()
    const entries: Record<string, TokenSummaryCacheEntry> = {}
    for (let i = 0; i < 60; i++) {
      entries[`pipe-${i}`] = makeTokenEntry(`p${i}`, 6000, 1_700_000_000_000 + i * 1000)
    }
    assert.ok(
      utf8JsonByteLength(entries) > STORAGE_KEY_HARD_LIMIT_BYTES,
      'test fixture must exceed 256 KiB hard limit'
    )

    // Write plan 1 (slot a)
    const plan1 = buildTokenCacheWritePlan(STORAGE_KEY_TOKEN_CACHE, entries, {
      maxKeyBytes: STORAGE_KEY_BUDGET_BYTES,
      nowMs: 1_700_000_100_000
    })
    assert.equal(plan1.activeSlot, 'a')
    assert.ok(plan1.shardWrites.length >= 2)
    for (const sw of plan1.shardWrites) {
      assert.ok(
        utf8JsonByteLength(sw.value) <= STORAGE_KEY_BUDGET_BYTES,
        `shard ${sw.key} exceeds 200 KiB`
      )
      assert.ok(isAllowedTokenCacheShardKey(STORAGE_KEY_TOKEN_CACHE, sw.key))
      store.set(sw.key, sw.value)
    }
    assert.ok(utf8JsonByteLength(plan1.manifestWrite.value) <= STORAGE_KEY_BUDGET_BYTES)
    assert.ok(isShardedTokenCacheManifest(plan1.manifestWrite.value))
    store.set(plan1.manifestWrite.key, plan1.manifestWrite.value)

    // Round-trip read
    const read1 = await readShardedTokenCache(STORAGE_KEY_TOKEN_CACHE, async (k) => store.get(k) ?? null)
    assert.equal(read1.activeSlot, 'a')
    assert.equal(Object.keys(read1.cache).length, 60)

    // Write plan 2 switches to slot b and marks slot a shards as obsolete
    const plan2 = buildTokenCacheWritePlan(STORAGE_KEY_TOKEN_CACHE, entries, {
      maxKeyBytes: STORAGE_KEY_BUDGET_BYTES,
      previousShardKeys: read1.shardKeys,
      activeSlot: read1.activeSlot,
      generation: read1.generation,
      nowMs: 1_700_000_200_000
    })
    assert.equal(plan2.activeSlot, 'b')
    for (const prevKey of read1.shardKeys) {
      assert.ok(
        plan2.obsoleteShardKeys.includes(prevKey),
        `previous slot-a shard ${prevKey} must be scheduled for cleanup`
      )
    }
    assert.ok(
      plan2.obsoleteShardKeys.every(
        (k) => isAllowedTokenCacheShardKey(STORAGE_KEY_TOKEN_CACHE, k) && !k.includes('.b.')
      ),
      'obsoleteShardKeys must only contain whitelisted inactive-slot or legacy shard keys'
    )

    // Legacy flat single-key compatibility
    const legacyStore = new Map<string, JsonValue>([
      [STORAGE_KEY_TOKEN_CACHE, { 'legacy-1': makeTokenEntry('leg', 100, 1_700_000_000_000) } as unknown as JsonValue]
    ])
    const legacyRead = await readShardedTokenCache(
      STORAGE_KEY_TOKEN_CACHE,
      async (k) => legacyStore.get(k) ?? null
    )
    assert.equal(Object.keys(legacyRead.cache).length, 1)
    assert.ok('legacy-1' in legacyRead.cache)

    // Strict manifest validation via readShardedTokenCacheDetailed rejects tampered/invalid manifests
    // and forbids write/cleanup or flat fallback.
    assert.equal(isAllowedTokenCacheShardKey(STORAGE_KEY_TOKEN_CACHE, '../evil.key'), false)
    const tamperedKeyRes = await readShardedTokenCacheDetailed(
      STORAGE_KEY_TOKEN_CACHE,
      async (k) =>
        k === STORAGE_KEY_TOKEN_CACHE
          ? {
              status: 'ok',
              value: {
                ...(plan1.manifestWrite.value as Record<string, unknown>),
                shardKeys: ['../evil.key']
              } as JsonValue
            }
          : { status: 'not_found' }
    )
    assert.equal(tamperedKeyRes.status, 'incomplete')
    assert.equal(tamperedKeyRes.allowWriteAndCleanup, false)

    const badSlotRes = await readShardedTokenCacheDetailed(
      STORAGE_KEY_TOKEN_CACHE,
      async (k) =>
        k === STORAGE_KEY_TOKEN_CACHE
          ? {
              status: 'ok',
              value: {
                ...(plan1.manifestWrite.value as Record<string, unknown>),
                activeSlot: 'invalid-slot'
              } as JsonValue
            }
          : { status: 'not_found' }
    )
    assert.equal(badSlotRes.status, 'incomplete')
    assert.equal(badSlotRes.allowWriteAndCleanup, false)
  })

  test('readShardedTokenCacheDetailed forbids write/cleanup on read_error or missing shard to prevent data loss', async () => {
    const manifest = {
      __orcaStorageSharded: 1,
      version: 2,
      activeSlot: 'a',
      generation: 3,
      shardKeys: [
        buildTokenCacheShardKey(STORAGE_KEY_TOKEN_CACHE, 0, 'a'),
        buildTokenCacheShardKey(STORAGE_KEY_TOKEN_CACHE, 1, 'a')
      ],
      updatedAt: 1_700_000_000_000
    } as unknown as JsonValue

    // Case 1: root read_error
    const rootErr = await readShardedTokenCacheDetailed(STORAGE_KEY_TOKEN_CACHE, async () => ({
      status: 'read_error'
    }))
    assert.equal(rootErr.status, 'read_error')
    assert.equal(rootErr.allowWriteAndCleanup, false)

    // Case 2: shard 1 missing (incomplete)
    const missingShard = await readShardedTokenCacheDetailed(STORAGE_KEY_TOKEN_CACHE, async (k) => {
      if (k === STORAGE_KEY_TOKEN_CACHE) return { status: 'ok', value: manifest }
      if (k.endsWith('.a.0')) {
        return {
          status: 'ok',
          value: { 'p-0': makeTokenEntry('0', 50, 1_700_000_000_000) } as unknown as JsonValue
        }
      }
      return { status: 'not_found' }
    })
    assert.equal(missingShard.status, 'incomplete')
    assert.equal(missingShard.allowWriteAndCleanup, false)
  })

  test('enforceSnapshotStorageBudget trims >400 KiB snapshot <= 200 KiB while preserving Needs You items', () => {
    const bigMarkdown = 'A'.repeat(25_000)
    const snapshot: InboxSnapshot = {
      items: [
        {
          uid: 'u-important',
          number: 42,
          botId: 'b1',
          botName: 'dev-bot',
          title: 'PROJ-12 Critical approval',
          version: 1,
          askEventId: 'ev-1',
          askedAt: 1_700_000_000_000,
          chatId: 'chat-1',
          context: 'Short context',
          questions: [
            {
              prompt: 'Ship?',
              options: [{ label: 'Yes' }, { label: 'No' }],
              multi: false
            }
          ],
          updatedAt: 1_700_000_000_000,
          externalLinks: []
        }
      ],
      activePipelines: Array.from({ length: 10 }, (_, i) => ({
        pipelineKey: `active-${i}`,
        title: `PROJ-${100 + i} Active pipeline`,
        taskKey: `PROJ-${100 + i}`,
        status: 'working' as const,
        currentBotId: 'b1',
        currentBotName: 'dev-bot',
        currentChatId: `c-${i}`,
        itemNumber: 100 + i,
        workerPods: [],
        waitingNote: null,
        externalLinks: [],
        updatedAt: 1_700_000_000_000 - i * 1000,
        relayChain: [
          {
            nodeId: `n-${i}`,
            roleKind: 'bot' as const,
            displayName: 'worker-1',
            visualState: 'working' as const,
            round: 1,
            botId: 'b1',
            chatId: `c-${i}`,
            chatAvailable: true,
            handedOffAt: 1_700_000_000_000,
            links: [],
            outputMarkdown: bigMarkdown,
            waitingNote: null,
            assignmentSummary: 'summary',
            handoffSummary: 'handoff'
          }
        ]
      })),
      completedPipelines: Array.from({ length: 15 }, (_, i) => ({
        pipelineKey: `done-${i}`,
        title: `PROJ-${200 + i} Done pipeline`,
        taskKey: `PROJ-${200 + i}`,
        status: 'done' as const,
        currentBotId: 'b1',
        currentBotName: 'dev-bot',
        currentChatId: `c-done-${i}`,
        itemNumber: 200 + i,
        completedAt: 1_700_000_000_000 - i * 1000,
        updatedAt: 1_700_000_000_000 - i * 1000,
        closeNote: bigMarkdown,
        externalLinks: [],
        relayChain: []
      })),
      lastSyncedAt: 1_700_000_000_000,
      pollError: null,
      partialWarnings: [],
      pollIntervalSeconds: 15,
      notificationsEnabled: true
    }

    assert.ok(utf8JsonByteLength(snapshot) > 400 * 1024, 'fixture must exceed 400 KiB')
    const trimmed = enforceSnapshotStorageBudget(snapshot, STORAGE_KEY_BUDGET_BYTES)
    assert.ok(
      utf8JsonByteLength(trimmed) <= STORAGE_KEY_BUDGET_BYTES,
      `trimmed snapshot must be <= 200 KiB, got ${utf8JsonByteLength(trimmed)}`
    )
    assert.equal(trimmed.items.length, 1)
    assert.equal(trimmed.items[0].uid, 'u-important')
  })

  test('enforceRecordStorageBudget trims oversized timestamped map keeping newest entries', () => {
    const rec: Record<string, { ts: number; payload: string }> = {}
    for (let i = 0; i < 100; i++) {
      rec[`k-${i}`] = { ts: 1000 + i, payload: 'p'.repeat(3000) }
    }
    assert.ok(utf8JsonByteLength(rec) > STORAGE_KEY_BUDGET_BYTES)
    const trimmed = enforceRecordStorageBudget(rec, (v) => v.ts, 20 * 1024)
    assert.ok(utf8JsonByteLength(trimmed) <= 20 * 1024)
    assert.ok('k-99' in trimmed, 'newest entry must be preserved')
    assert.ok(!('k-0' in trimmed), 'oldest entry must be evicted')
  })

  test('storage write backoff throttles repeated failures; interactive submitReply bypasses backoff and preserves dirty state', async () => {
    let virtualNow = 1_700_000_000_000
    const ctrl = createStorageWriteBackoffController(() => virtualNow)
    assert.equal(ctrl.canWrite('k1'), true)
    const f1 = ctrl.recordFailure('k1')
    assert.equal(f1.backoffMs, 30_000)
    assert.equal(ctrl.canWrite('k1'), false)
    virtualNow += 30_000
    assert.equal(ctrl.canWrite('k1'), true)
    const f2 = ctrl.recordFailure('k1')
    assert.equal(f2.backoffMs, 60_000)
    ctrl.recordSuccess('k1')
    assert.equal(ctrl.canWrite('k1'), true)

    // End-to-end worker test: failed replied storage write keeps item hidden via dirtyReplied,
    // and next interactive submitReply bypasses backoff once storage recovers.
    let failRepliedSet = true
    let repliedSetAttempts = 0
    const { runner } = createFakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return okJson({ bots: [{ id: 'b1', name: 'dev-bot', paused: false }] })
      }
      if (args[0] === 'orchestration' && args[1] === 'inbox') return okJson({ messages: [] })
      if (args[0] === 'worktree' && args[1] === 'ps') return okJson({ worktrees: [] })
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
        return okJson({
          items: [
            makeRawItem({ uid: 'u-1', number: 42 }),
            makeRawItem({ uid: 'u-2', number: 43, question: { eventId: 'ev-2', prompt: 'Ok?', options: ['Yes'] } })
          ],
          nextCursor: null
        })
      }
      if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
        const num = Number(args[3])
        const uid = num === 42 ? 'u-1' : 'u-2'
        const evId = num === 42 ? 'ev-1' : 'ev-2'
        return okJson({
          item: makeRawItem({ uid, number: num, question: { eventId: evId, prompt: 'Ok?', options: ['Yes'] } }),
          events: []
        })
      }
      if (args[0] === 'bot' && args[1] === 'chat' && args[2] === 'send') {
        return okJson({ sent: true })
      }
      return okJson({ chats: [], terminals: [] })
    })

    const storageMap = new Map<string, JsonValue>()
    const handlers = new Map<string, (input: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>>()
    const customOrca: OrcaWorkerApi = {
      log: () => {},
      storage: {
        async get(key: string) {
          return storageMap.get(key) ?? null
        },
        async set(key: string, value: JsonValue) {
          if (key === STORAGE_KEY_REPLIED) {
            repliedSetAttempts += 1
            if (failRepliedSet) {
              throw new Error('simulated transient storage write error')
            }
          }
          storageMap.set(key, value)
        }
      },
      settings: {
        async get() {
          return { pollIntervalSeconds: 60, notificationsEnabled: false }
        },
        async set() {},
        onDidChange() {
          return { dispose() {} }
        }
      },
      panels: {
        handle(name: string, fn: (input: unknown, ctx: { signal: AbortSignal }) => Promise<unknown>) {
          handlers.set(name, fn)
          return { dispose() {} }
        },
        post() {}
      },
      commands: {
        register() {
          return { dispose() {} }
        }
      },
      statusBar: {
        set() {
          return { dispose() {} }
        }
      },
      host: {
        has() {
          return false
        },
        async call() {
          return null as unknown as never
        }
      }
    } as unknown as OrcaWorkerApi

    const teardown = workerModule.createInboxWorker(customOrca, {
      cliRunner: runner,
      platform: 'win32',
      now: () => virtualNow
    })
    const invoke = async <T>(name: string, input?: unknown): Promise<T> => {
      const fn = handlers.get(name)
      assert.ok(fn, `handler ${name} must be registered`)
      return (await fn(input, { signal: new AbortController().signal })) as T
    }
    try {
      await invoke('inbox.refresh')
      // Submit reply for u-1 while storage.set(REPLIED) fails
      const res1 = await invoke<{ ok: boolean }>('inbox.submitReply', {
        uid: 'u-1',
        itemNumber: 42,
        botId: 'b1',
        chatId: 'chat-1',
        submissionId: 'sub-1',
        expectedVersion: 1,
        expectedAskEventId: 'ev-1',
        answers: [{ prompt: 'Ok?', selectedLabels: ['Yes'] }],
        customText: ''
      })
      assert.equal(res1.ok, true)
      assert.equal(repliedSetAttempts, 1)

      // Next poll within backoff window: u-1 stays suppressed via dirtyReplied, and background flush respects backoff
      const snapMid = await invoke<InboxSnapshot>('inbox.refresh')
      assert.equal(
        snapMid.items.some((i) => i.uid === 'u-1'),
        false,
        'dirtyReplied must keep replied item suppressed across poll'
      )
      assert.equal(repliedSetAttempts, 1, 'background dirty flush must respect backoff')

      // Recover storage and submit direct interactive reply for u-2 within backoff window -> bypasses backoff and flushes both!
      failRepliedSet = false
      const res2 = await invoke<{ ok: boolean }>('inbox.submitReply', {
        uid: 'u-2',
        itemNumber: 43,
        botId: 'b1',
        chatId: 'chat-1',
        submissionId: 'sub-2',
        expectedVersion: 1,
        expectedAskEventId: 'ev-2',
        answers: [{ prompt: 'Ok?', selectedLabels: ['Yes'] }],
        customText: ''
      })
      assert.equal(res2.ok, true)
      assert.equal(repliedSetAttempts, 2, 'interactive submitReply must bypass backoff')
      const persistedReplied = storageMap.get(STORAGE_KEY_REPLIED) as Record<string, unknown>
      assert.ok('u-1' in persistedReplied && 'u-2' in persistedReplied)

      // Cached snapshot must also be persisted within budget
      const cachedSnap = storageMap.get(STORAGE_KEY_CACHED)
      assert.ok(cachedSnap !== undefined && cachedSnap !== null)
      assert.ok(utf8JsonByteLength(cachedSnap) <= STORAGE_KEY_BUDGET_BYTES)
    } finally {
      teardown()
    }
  })

  test('BUG-72 AC-05: enforceSnapshotStorageBudget trims completedPipelines -> waitingPipelines -> activePipelines -> items in strict priority order', () => {
    const heavyMd = 'M'.repeat(6_000)
    const heavySummary = 'S'.repeat(600)
    const padTitle = 'T'.repeat(240)

    const makeActiveOrWaiting = (
      prefix: 'active' | 'waiting',
      count: number
    ): InboxSnapshot['activePipelines'] =>
      Array.from({ length: count }, (_, i) => ({
        pipelineKey: `${prefix}-${i}`,
        title: `PROJ-${prefix === 'active' ? 300 + i : 500 + i} ${padTitle}`,
        taskKey: `PROJ-${prefix === 'active' ? 300 + i : 500 + i}`,
        status: prefix === 'active' ? ('working' as const) : ('waiting' as const),
        currentBotId: 'dev-bot',
        currentBotName: 'dev-bot',
        currentChatId: `chat-${prefix}-${i}`,
        itemNumber: (prefix === 'active' ? 300 : 500) + i,
        workerPods: [],
        waitingNote: prefix === 'waiting' ? `等待依赖 #${i}` : null,
        externalLinks: [],
        updatedAt: 1_765_000_000_000 - i * 1000,
        relayChain: [
          {
            nodeId: `node-${prefix}-${i}`,
            roleKind: 'bot' as const,
            displayName: 'dev-bot',
            visualState: prefix === 'active' ? ('working' as const) : ('waiting' as const),
            round: 1,
            botId: 'dev-bot',
            chatId: `chat-${prefix}-${i}`,
            chatAvailable: true,
            handedOffAt: 1_765_000_000_000 - i * 1000,
            links: [],
            outputMarkdown: heavyMd,
            waitingNote: prefix === 'waiting' ? heavySummary : null,
            assignmentSummary: heavySummary,
            handoffSummary: heavySummary
          }
        ]
      }))

    const baseSnapshot: InboxSnapshot = {
      items: Array.from({ length: 2 }, (_, i) => ({
        uid: `u-needs-${i}`,
        number: 10 + i,
        botId: 'dev-bot',
        botName: 'dev-bot',
        title: `PROJ-${10 + i} Needs You approval`,
        version: 1,
        askEventId: `ev-${i}`,
        askedAt: 1_765_000_000_000 - i * 1000,
        chatId: `chat-needs-${i}`,
        context: 'C'.repeat(800),
        questions: [{ prompt: 'Approve?', options: [{ label: 'Yes' }], multi: false }],
        updatedAt: 1_765_000_000_000 - i * 1000,
        externalLinks: []
      })),
      activePipelines: makeActiveOrWaiting('active', 8),
      waitingPipelines: makeActiveOrWaiting('waiting', 10),
      completedPipelines: Array.from({ length: 8 }, (_, i) => ({
        pipelineKey: `done-${i}`,
        title: `PROJ-${700 + i} ${padTitle}`,
        taskKey: `PROJ-${700 + i}`,
        status: 'done' as const,
        currentBotId: 'dev-bot',
        currentBotName: 'dev-bot',
        currentChatId: `chat-done-${i}`,
        itemNumber: 700 + i,
        completedAt: 1_765_000_000_000 - i * 1000,
        updatedAt: 1_765_000_000_000 - i * 1000,
        closeNote: heavyMd,
        externalLinks: [],
        relayChain: []
      })),
      lastSyncedAt: 1_765_000_000_000,
      pollError: null,
      partialWarnings: [],
      pollIntervalSeconds: 15,
      notificationsEnabled: true
    }

    // Measure exact Stage 5a boundary (completed=0, items context=0, all active=8 & waiting=10 stripped of markdown & summaries)
    const probeAfterCompletedAndMarkdownStripped = enforceSnapshotStorageBudget(baseSnapshot, 40_000)
    assert.equal(
      (probeAfterCompletedAndMarkdownStripped.completedPipelines ?? []).length,
      0,
      'completedPipelines must be evicted to 0 before any waitingPipelines item is dropped'
    )
    assert.equal(
      probeAfterCompletedAndMarkdownStripped.waitingPipelines?.length,
      10,
      'all 10 waitingPipelines must remain intact when stripping completedPipelines + heavy markdown fits budget'
    )
    assert.equal(probeAfterCompletedAndMarkdownStripped.activePipelines.length, 8)
    assert.equal(probeAfterCompletedAndMarkdownStripped.items.length, 2)

    // Compute exact Stage 5a byte sizes (after completed=0, items context='', and markdown + summaries stripped)
    const stripSummariesSnapshot = (
      waitingCount: number
    ): InboxSnapshot => ({
      ...baseSnapshot,
      items: baseSnapshot.items.map((it) => ({ ...it, context: '' })),
      activePipelines: baseSnapshot.activePipelines.map((p) => ({
        ...p,
        relayChain: p.relayChain.map((n) => ({
          ...n,
          outputMarkdown: null,
          waitingNote: null,
          assignmentSummary: null,
          handoffSummary: null
        }))
      })),
      waitingPipelines: (baseSnapshot.waitingPipelines ?? []).slice(0, waitingCount).map((p) => ({
        ...p,
        relayChain: p.relayChain.map((n) => ({
          ...n,
          outputMarkdown: null,
          waitingNote: null,
          assignmentSummary: null,
          handoffSummary: null
        }))
      })),
      completedPipelines: []
    })

    const fullWaitingAfterStage5aBytes = utf8JsonByteLength(stripSummariesSnapshot(10))
    const zeroWaitingAfterStage5aBytes = utf8JsonByteLength(stripSummariesSnapshot(0))
    assert.ok(fullWaitingAfterStage5aBytes > zeroWaitingAfterStage5aBytes + 2000)

    const midWaitingBudget = Math.floor(
      (fullWaitingAfterStage5aBytes + zeroWaitingAfterStage5aBytes) / 2
    )
    const trimmedWaitingStage = enforceSnapshotStorageBudget(baseSnapshot, midWaitingBudget)
    assert.ok(
      utf8JsonByteLength(trimmedWaitingStage) <= midWaitingBudget,
      `trimmedWaitingStage must fit <= ${midWaitingBudget} bytes`
    )
    assert.equal((trimmedWaitingStage.completedPipelines ?? []).length, 0)
    assert.ok(
      (trimmedWaitingStage.waitingPipelines?.length ?? 0) < 10 &&
        (trimmedWaitingStage.waitingPipelines?.length ?? 0) > 0,
      `waitingPipelines must be partially trimmed (0 < len < 10) under midWaitingBudget, got ${trimmedWaitingStage.waitingPipelines?.length}`
    )
    assert.equal(
      trimmedWaitingStage.activePipelines.length,
      8,
      'activePipelines must stay 100% intact (8/8) while waitingPipelines is being trimmed'
    )
    assert.equal(
      trimmedWaitingStage.items.length,
      2,
      'Needs You items must stay 100% intact (2/2) while waitingPipelines is being trimmed'
    )

    // Tighten budget strictly below zeroWaitingAfterStage5aBytes so waitingPipelines hits 0 first, then activePipelines trims, while items stay 2/2
    const trimActiveBudget = Math.max(2048, zeroWaitingAfterStage5aBytes - 1_200)
    const trimmedActiveStage = enforceSnapshotStorageBudget(baseSnapshot, trimActiveBudget)
    assert.ok(utf8JsonByteLength(trimmedActiveStage) <= trimActiveBudget)
    assert.equal((trimmedActiveStage.completedPipelines ?? []).length, 0)
    assert.equal(
      trimmedActiveStage.waitingPipelines?.length ?? 0,
      0,
      'waitingPipelines must reach 0 before activePipelines loses any entry'
    )
    assert.ok(
      trimmedActiveStage.activePipelines.length < 8 && trimmedActiveStage.activePipelines.length > 0,
      `activePipelines must trim only after waitingPipelines is 0, got ${trimmedActiveStage.activePipelines.length}`
    )
    assert.equal(
      trimmedActiveStage.items.length,
      2,
      'Needs You items must remain untouched (2/2) even when activePipelines begins trimming'
    )
  })
})
