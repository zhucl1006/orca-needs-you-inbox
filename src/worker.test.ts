import type { OrcaWorkerApi } from 'orca/worker'
import { afterEach, assert, beforeEach, describe, mockHost, mountWorker, test } from 'orca/testing'
import type { CliRunner } from './cli.ts'
import {
  classifyLinkKind,
  mapAskEventQuestions,
  mapDecisionsToQuestions,
  pruneNotifiedKeys,
  sanitizeExternalUrl
} from './domain.ts'
import {
  COMMAND_OPEN_INBOX,
  COMMAND_REFRESH_INBOX,
  InboxRpcError,
  PENDING_ACK_TTL_MS,
  STORAGE_KEY_CACHED,
  STORAGE_KEY_NOTIFIED,
  STORAGE_KEY_REPLIED,
  type NotifiedKeysMap,
  type SubmitReplyInput
} from './protocol.ts'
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

describe('worker & domain behavior', () => {
  afterEach(() => {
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

    // Verify `--status needs-you` CLI flag and paused bot inclusion
    assert.ok(
      calls.some((c) => c.args.includes('--bot') && c.args.includes('bot-2') && c.args.includes('needs-you'))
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
    const sentMessages: Array<{ target: string; message: string; retryId: string }> = []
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
        const retryId = args[args.indexOf('--retry-request') + 1]
        if (failFirstSendWithAgentUnknown) {
          failFirstSendWithAgentUnknown = false
          return errJson('agent_unknown', 'Session is not loaded')
        }
        sentMessages.push({ target, message, retryId })
        return okJson({ accepted: true, requestId: retryId })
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

    // Self-healed agent_unknown: chats open called, then exact same --retry-request retried
    assert.equal(openedChats.length, 1)
    assert.equal(sentMessages.length, 1)
    assert.equal(sentMessages[0].target, 'orca_session_id:00000000-0000-4000-8000-000000000042')
    assert.equal(sentMessages[0].retryId, 'sub-fixed-123')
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
})
