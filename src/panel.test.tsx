import { assert, describe, hostError, mockHost, mount, mountWorker, test } from 'orca/testing'
import type { CliRunner } from './cli.ts'
import * as panel from './panel.tsx'
import type { InboxItem, InboxSnapshot, SubmitReplyInput } from './protocol.ts'
import * as workerModule from './worker.ts'

function makeItem(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    uid: 'item-1',
    number: 101,
    botId: 'bot-1',
    botName: 'release-bot',
    chatId: '00000000-0000-4000-8000-000000000101',
    title: 'Approve staging release',
    context: 'All checks passed.',
    questions: [
      {
        prompt: 'Select release action',
        recommended: 0,
        multi: false,
        options: [
          { label: 'Approve', detail: 'Deploy to staging cluster' },
          { label: 'Reject', detail: 'Stop pipeline' }
        ]
      }
    ],
    externalLinks: [
      { label: 'PR #12', url: 'https://github.com/example/repo/pull/12', kind: 'pr' },
      { label: 'Unsafe', url: 'javascript:alert(1)', kind: 'url' }
    ],
    version: 2,
    askEventId: 'ev-10',
    askedAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    staleReplyWarning: null,
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<InboxSnapshot> = {}): InboxSnapshot {
  return {
    items: [],
    activePipelines: [],
    lastSyncedAt: 1_700_000_000_000,
    pollError: null,
    partialWarnings: [],
    pollIntervalSeconds: 15,
    notificationsEnabled: true,
    ...overrides
  }
}

describe('panel UI states & interactions', () => {
  test('renders Loading skeleton before getState resolves, then Empty state, and updates on AC-06 settings broadcast', async () => {
    let sawPendingBeforeMountResolved = false
    const host = mockHost({
      requests: {
        'inbox.getState': () =>
          new Promise<InboxSnapshot>((resolve) => {
            setTimeout(() => {
              sawPendingBeforeMountResolved = true
              resolve(makeSnapshot({ items: [], pollIntervalSeconds: 15 }))
            }, 25)
          })
      }
    })
    const view = await mount(panel, { host })

    // If mount returned before getState resolved, Loading skeleton must be visible now;
    // otherwise getState settled during mount and EmptyState is visible.
    if (!sawPendingBeforeMountResolved) {
      assert.ok(view.findAll({ type: 'Skeleton' }).length >= 2)
      await new Promise((r) => setTimeout(r, 40))
      await view.settled()
    }

    assert.ok(view.find({ type: 'EmptyState' }))
    assert.match(view.find({ type: 'EmptyState' })?.props.description as string, /15 秒/)

    // AC-06: worker posts updated poll interval
    await view.post('inbox.updated', makeSnapshot({ items: [], pollIntervalSeconds: 60 }))
    assert.match(view.find({ type: 'EmptyState' })?.props.description as string, /60 秒/)

    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    await view.unmount()
  })

  test('renders Loading skeleton on fresh install (lastSyncedAt === null) instead of flashing EmptyState until first poll completes', async () => {
    const host = mockHost({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [],
            lastSyncedAt: null,
            pollError: null
          })
      }
    })
    const view = await mount(panel, { host })
    assert.ok(view.findAll({ type: 'Skeleton' }).length >= 2)
    assert.equal(view.find({ type: 'EmptyState' }), null)

    await view.post(
      'inbox.updated',
      makeSnapshot({
        items: [],
        lastSyncedAt: 1_700_000_050_000,
        pollError: null
      })
    )
    assert.equal(view.findAll({ type: 'Skeleton' }).length, 0)
    assert.ok(view.find({ type: 'EmptyState' }))

    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    await view.unmount()
  })

  test('renders No-Permission / Unavailable callout when host denies capability', async () => {
    const host = mockHost({
      requests: {
        'inbox.getState': () => {
          throw hostError('capability_denied', 'Missing required capability')
        }
      }
    })
    const view = await mount(panel, { host })
    const callout = view.find({ type: 'Callout' })
    assert.ok(callout)
    assert.equal(callout.props.title, '权限未就绪或环境受限')
    assert.match(callout.text, /Settings → Plugins/)
    assert.deepEqual(view.errors, [])
    await view.unmount()
  })

  test('AC-03: sorts items updatedAt DESC, collapses long context, safely opens external links, and refreshes', async () => {
    const older = makeItem({
      uid: 'older',
      number: 1,
      title: 'Older item',
      updatedAt: 1000,
      context: 'Short context'
    })
    const newer = makeItem({
      uid: 'newer',
      number: 2,
      title: 'Newer item',
      updatedAt: 5000,
      context: 'Long context '.repeat(40)
    })

    let refreshed = false
    const host = mockHost({
      requests: {
        'inbox.getState': () => makeSnapshot({ items: [older, newer] }),
        'inbox.refresh': () => {
          refreshed = true
          return makeSnapshot({ items: [newer] })
        }
      }
    })

    const view = await mount(panel, { host })

    // Headings order: Upper zone heading, Newer item, Older item
    const headings = view.findAll({ type: 'Heading' }).map((h) => h.text)
    assert.deepEqual(headings, ['🟠 待你拍板 (2)', 'Newer item', 'Older item'])

    // Long context (>320 chars) collapsed by default
    const collapsible = view.find({ type: 'Collapsible' })
    assert.ok(collapsible)
    assert.equal(collapsible.props.title, '查看完整上下文')

    // Unsafe javascript: link is filtered out; safe https link opens via shell.openExternal on user press
    assert.equal(view.find({ text: 'Unsafe' }), null)
    await view.press({ text: 'PR #12' })
    assert.deepEqual(host.callsOf('shell.openExternal'), [
      { url: 'https://github.com/example/repo/pull/12' }
    ])
    assert.deepEqual(view.refusals, [])

    // Manual refresh updates cards
    await view.press({ label: '手动刷新' })
    assert.equal(refreshed, true)
    assert.equal(view.findAll({ type: 'Card' }).length, 1)

    await view.unmount()
  })

  test('AC-04: handles single-select + draft merge, multi-select, multi-question, Cmd+Enter, and in-flight lock', async () => {
    const submitted: SubmitReplyInput[] = []

    const singleItem = makeItem({ uid: 'single-1', number: 11 })
    const multiSelectItem = makeItem({
      uid: 'multi-1',
      number: 12,
      title: 'Select gates',
      updatedAt: 900,
      questions: [
        {
          prompt: 'Pick checks',
          multi: true,
          recommended: 0,
          options: [{ label: 'Unit tests' }, { label: 'Type check' }]
        }
      ]
    })
    const compositeItem = makeItem({
      uid: 'comp-1',
      number: 13,
      title: 'Composite decision',
      updatedAt: 800,
      questions: [
        {
          prompt: 'Region',
          multi: false,
          options: [{ label: 'US' }, { label: 'EU' }]
        },
        {
          prompt: 'Extra flags',
          multi: true,
          options: [{ label: 'DryRun' }, { label: 'Verbose' }]
        }
      ]
    })

    let currentItems = [singleItem, multiSelectItem, compositeItem]
    let disabledWhileInFlight: boolean | undefined

    const host = mockHost({
      requests: {
        'inbox.getState': () => makeSnapshot({ items: currentItems }),
        'inbox.submitReply': async (input) => {
          submitted.push(input)
          if (submitted.length === 1) {
            await new Promise((r) => setTimeout(r, 25))
          }
          currentItems = currentItems.filter((i) => i.uid !== input.uid)
          return { ok: true, snapshot: makeSnapshot({ items: currentItems }) }
        }
      }
    })

    const view = await mount(panel, { host })
    const cards = view.findAll({ type: 'Card' })
    assert.equal(cards.length, 3)

    // Type supplemental draft in single-select card, then press recommended button
    assert.ok(view.find({ type: 'Heading', text: 'Approve staging release' }))
    const singleTextarea = view.findAll({ type: 'Textarea' })[0]
    await view.type(singleTextarea, 'Proceed carefully')

    const approveBtn = view.find({ text: '★ 推荐 · Approve' })!
    const pressPromise = view.press(approveBtn)
    await new Promise((r) => setTimeout(r, 5))
    disabledWhileInFlight = view.find({ text: '★ 推荐 · Approve' })?.disabled
    await pressPromise

    assert.equal(disabledWhileInFlight, true)
    assert.equal(submitted.length, 1)

    assert.equal(submitted[0].answers[0].selectedLabels[0], 'Approve')
    assert.equal(submitted[0].customText, 'Proceed carefully')
    assert.equal(view.find({ type: 'Heading', text: 'Approve staging release' }), null)

    // Multi-select card: toggle two checkboxes and click 提交已选
    await view.toggle({ label: 'Unit tests (★ 推荐)' })
    await view.toggle({ label: 'Type check' })
    assert.equal(view.valueOf({ label: 'Unit tests (★ 推荐)' }), true)
    assert.equal(view.valueOf({ label: 'Type check' }), true)
    const multiSubmitBtn = view.findAll({ type: 'Button', text: '提交已选' })[0]
    assert.ok(multiSubmitBtn, 'multiSubmitBtn should exist')
    assert.equal(multiSubmitBtn.disabled, false, 'multiSubmitBtn should be enabled')
    await view.press(multiSubmitBtn)
    assert.equal(submitted.length, 2)
    assert.deepEqual(submitted[1].answers[0].selectedLabels, ['Unit tests', 'Type check'])

    // Composite multi-question card: pick Q1=EU, Q2=DryRun, submit via Cmd+Enter in Textarea
    await view.press({ text: 'EU' })
    await view.toggle({ label: 'DryRun' })
    const compTextarea = view.findAll({ type: 'Textarea' })[0]
    await view.type(compTextarea, 'Confirmed both', { submit: true })

    assert.equal(submitted.length, 3)
    assert.deepEqual(submitted[2].answers, [
      { prompt: 'Region', selectedLabels: ['EU'] },
      { prompt: 'Extra flags', selectedLabels: ['DryRun'] }
    ])
    assert.equal(submitted[2].customText, 'Confirmed both')
    assert.equal(view.findAll({ type: 'Card' }).length, 0)

    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
    await view.unmount()
  })

  test('AC-05: conflict preserves custom draft and selections 100%, shows error callout, and triggers refresh', async () => {
    const item = makeItem({
      uid: 'u-conflict',
      number: 77,
      questions: [
        {
          prompt: 'Pick',
          multi: true,
          options: [{ label: 'Alpha' }, { label: 'Beta' }]
        }
      ]
    })

    let refreshCount = 0
    const host = mockHost({
      requests: {
        'inbox.getState': () => makeSnapshot({ items: [item] }),
        'inbox.submitReply': () => {
          throw hostError('conflict', '该事项已更新为新一轮提问，请查看最新问题后再批复。')
        },
        'inbox.refresh': () => {
          refreshCount++
          return makeSnapshot({ items: [item] })
        }
      }
    })

    const view = await mount(panel, { host })

    await view.toggle({ label: 'Beta' })
    const textarea = view.find({ type: 'Textarea' })!
    await view.type(textarea, 'Keep my draft intact')
    await view.press({ text: '提交已选' })

    // Draft and checkbox state remain preserved!
    assert.equal(view.valueOf(view.find({ type: 'Textarea' })!), 'Keep my draft intact')
    assert.equal(view.valueOf({ label: 'Beta' }), true)

    // Error callout shown and refresh triggered automatically
    const callout = view.find({ type: 'Callout' })
    assert.ok(callout)
    assert.match(callout.text, /新一轮提问/)
    assert.equal(refreshCount, 1)

    await view.unmount()
  })

  test('renders non-blocking Poll Error warning callout with cached card below and supports openChat', async () => {
    const item = makeItem({ uid: 'u-cached', number: 88 })
    const opened: Array<{ botId: string; chatId: string }> = []

    const host = mockHost({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [item],
            pollError: '部分 Bot 轮询失败：qa-bot: timeout'
          }),
        'inbox.openChat': (input) => {
          opened.push(input)
          return { ok: true }
        }
      }
    })

    const view = await mount(panel, { host })
    const callout = view.find({ type: 'Callout' })
    assert.ok(callout)
    assert.equal(callout.props.title, '轮询异常')
    assert.ok(view.find({ type: 'Heading', text: 'Approve staging release' }))

    await view.press({ text: '打开原会话' })
    assert.deepEqual(opened, [{ botId: item.botId, chatId: item.chatId }])

    await view.unmount()
  })

  test('supports free-text card with no structured options via 发送批复 button', async () => {
    const submitted: SubmitReplyInput[] = []
    let items: InboxItem[] = [
      makeItem({
        uid: 'u-free',
        number: 99,
        title: 'Provide release note',
        questions: [],
        externalLinks: []
      })
    ]

    const host = mockHost({
      requests: {
        'inbox.getState': () => makeSnapshot({ items }),
        'inbox.submitReply': (input) => {
          submitted.push(input)
          items = []
          return { ok: true, snapshot: makeSnapshot({ items }) }
        }
      }
    })

    const view = await mount(panel, { host })
    const sendBtn = view.find({ type: 'Button', text: '发送批复' })!
    assert.equal(sendBtn.disabled, true)

    const textarea = view.find({ type: 'Textarea' })!
    await view.type(textarea, 'LGTM, ship v0.1.0')
    assert.equal(view.find({ type: 'Button', text: '发送批复' })?.disabled, false)

    await view.press({ type: 'Button', text: '发送批复' })
    assert.equal(submitted.length, 1)
    assert.deepEqual(submitted[0].answers, [])
    assert.equal(submitted[0].customText, 'LGTM, ship v0.1.0')
    assert.ok(view.find({ type: 'EmptyState' }))

    await view.unmount()
  })

  test('enforces synchronous re-entrancy lock, mints fresh submissionId on retry after not-applied error, and shows reconciled success notice', async () => {
    const submitted: SubmitReplyInput[] = []
    let items: InboxItem[] = [
      makeItem({ uid: 'u-sync-1', number: 110, updatedAt: 2000 }),
      makeItem({
        uid: 'u-retry-2',
        number: 111,
        title: 'Confirm rollout',
        updatedAt: 1000,
        questions: [
          {
            prompt: 'Select rollout ring',
            multi: true,
            options: [{ label: 'Canary' }, { label: 'Global' }]
          }
        ]
      })
    ]
    let failCard2Once = true

    const host = mockHost({
      requests: {
        'inbox.getState': () => makeSnapshot({ items }),
        'inbox.refresh': () => makeSnapshot({ items }),
        'inbox.submitReply': async (input) => {
          submitted.push(input)
          if (input.uid === 'u-sync-1') {
            await new Promise((r) => setTimeout(r, 25))
            items = items.filter((i) => i.uid !== input.uid)
            return { ok: true, snapshot: makeSnapshot({ items }) }
          }
          if (failCard2Once) {
            failCard2Once = false
            throw hostError(
              'action_failed',
              '批复请求凭证失效，已回查确认该事项尚未生效；已重置请求标识并保留所选内容，请重新点击提交。'
            )
          }
          items = items.filter((i) => i.uid !== input.uid)
          return {
            ok: true,
            reconciled: true,
            notice: '已回查确认事项 #111 状态已更新，批复已生效。',
            snapshot: makeSnapshot({ items })
          }
        }
      }
    })

    const view = await mount(panel, { host })

    // 1. Synchronous double-trigger (quick-option press + Cmd+Enter in same tick) fires at most 1 RPC
    const approveBtn = view.find({ text: '★ 推荐 · Approve' })!
    const firstTextarea = view.findAll({ type: 'Textarea' })[0]
    const p1 = view.press(approveBtn)
    const p2 = view.press(approveBtn)
    const p3 = view.type(firstTextarea, 'Extra', { submit: true })
    await Promise.all([p1, p2, p3])

    assert.equal(submitted.length, 1)
    assert.equal(submitted[0].uid, 'u-sync-1')

    // 2. Not-applied reconciliation failure preserves draft & selection, then retry generates a fresh submissionId and shows success Callout on reconciled recovery
    await view.toggle({ label: 'Canary' })
    const secondTextarea = view.find({ type: 'Textarea' })!
    await view.type(secondTextarea, 'Keep note on retry')
    await view.press({ text: '提交已选' })

    assert.equal(submitted.length, 2)
    assert.equal(view.valueOf({ label: 'Canary' }), true)
    assert.equal(view.valueOf(view.find({ type: 'Textarea' })!), 'Keep note on retry')
    const errCallout = view.find({ type: 'Callout' })
    assert.ok(errCallout)
    assert.match(errCallout.text, /尚未生效/)

    // Retry click -> fresh submissionId, reconciled success notice shown above EmptyState
    await view.press({ text: '提交已选' })
    assert.equal(submitted.length, 3)
    assert.notEqual(submitted[2].submissionId, submitted[1].submissionId)
    assert.ok(view.find({ type: 'EmptyState' }))

    const successCallout = view.find({ type: 'Callout' })
    assert.ok(successCallout)
    assert.equal(successCallout.props.tone, 'success')
    assert.match(successCallout.text, /批复已生效/)

    await view.unmount()
  })

  test('E2E (Panel <-> Worker): approval flow handles not-applied no-receipt, fresh retry, and reconciled applied state', async () => {
    let liveStatus = 'needs_you'
    let sendCount = 0
    const recordedSendArgs: Array<readonly string[]> = []

    const cliRunner: CliRunner = {
      async exec(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { bots: [{ id: 'bot-1', name: 'Test Bot', paused: false }] }
            }),
            stderr: ''
          }
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                items:
                  liveStatus === 'needs_you'
                    ? [
                        {
                          uid: 'e2e-item-42',
                          number: 42,
                          title: 'Approve test deployment #42',
                          status: 'needs_you',
                          chat: { id: '00000000-0000-4000-8000-000000000042' },
                          question: {
                            eventId: 'ev-42',
                            text: 'Confirm deployment?',
                            decisions: [
                              {
                                question: 'Proceed with deployment?',
                                multi: false,
                                replies: [
                                  { label: 'Approve', recommended: true },
                                  { label: 'Cancel', recommended: false }
                                ]
                              }
                            ]
                          },
                          version: 1,
                          lastEventId: 'ev-42',
                          updatedAt: 1_700_000_000_000
                        }
                      ]
                    : [],
                nextCursor: null
              }
            }),
            stderr: ''
          }
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'show') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                item: {
                  uid: 'e2e-item-42',
                  number: 42,
                  title: 'Approve test deployment #42',
                  status: liveStatus,
                  chat: { id: '00000000-0000-4000-8000-000000000042' },
                  question: { eventId: 'ev-42', text: 'Confirm deployment?', decisions: [] },
                  version: liveStatus === 'needs_you' ? 1 : 2,
                  lastEventId: liveStatus === 'needs_you' ? 'ev-42' : 'ev-43'
                },
                events: [{ id: 'ev-42', kind: 'commented', at: 1_700_000_000_000, data: { ask: {} } }]
              }
            }),
            stderr: ''
          }
        }
        if (args[0] === 'agent' && args[1] === 'read') {
          return { stdout: JSON.stringify({ ok: true, result: { entries: [] } }), stderr: '' }
        }
        if (args[0] === 'agent' && args[1] === 'send') {
          sendCount++
          recordedSendArgs.push(args)
          if (sendCount === 1) {
            // Attempt 1: simulate retry_not_replayable when effect has NOT taken effect
            return {
              stdout: JSON.stringify({
                id: 'rpc-1',
                ok: false,
                error: {
                  code: 'retry_not_replayable',
                  message:
                    'Mutation request 33333333-3333-4333-8333-333333333333 has no receipt to replay; it may already have taken effect, so it was not run again.'
                }
              }),
              stderr: ''
            }
          }
          // Attempt 2: effect took effect (item transitioned to in_progress), even though CLI returned retry_not_replayable
          liveStatus = 'in_progress'
          return {
            stdout: JSON.stringify({
              id: 'rpc-2',
              ok: false,
              error: {
                code: 'retry_not_replayable',
                message:
                  'Mutation request 44444444-4444-4444-8444-444444444444 has no receipt to replay; it may already have taken effect, so it was not run again.'
              }
            }),
            stderr: ''
          }
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }), stderr: '' }
        }
        if (args[0] === 'worktree' && args[1] === 'ps') {
          return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }), stderr: '' }
        }
        if (args[0] === 'bot' && args[1] === 'chats' && args[2] === '--bot') {
          return { stdout: JSON.stringify({ ok: true, result: { chats: [] } }), stderr: '' }
        }
        throw new Error(`Unexpected CLI call: ${args.join(' ')}`)
      }
    }

    workerModule.setWorkerTestDeps({ cliRunner, now: () => 1_700_000_900_000 })
    const workerHost = mockHost()
    const worker = await mountWorker(workerModule, { host: workerHost })

    try {
      for (let i = 0; i < 6; i++) {
        await new Promise((r) => setTimeout(r, 0))
      }

      const panelHost = mockHost({
        requests: {
          'inbox.getState': () => worker.request('inbox.getState'),
          'inbox.refresh': () => worker.request('inbox.refresh'),
          'inbox.submitReply': (input) => worker.request('inbox.submitReply', input),
          'inbox.openChat': (input) => worker.request('inbox.openChat', input),
          'inbox.focusWorker': (input) => worker.request('inbox.focusWorker', input)
        }
      })
      const view = await mount(panel, { host: panelHost })

      // Type supplemental note, click quick-option Approve -> Attempt 1 not applied
      const textarea = view.find({ type: 'Textarea' })!
      await view.type(textarea, 'Ship after checks')
      await view.press({ text: '★ 推荐 · Approve' })

      assert.equal(sendCount, 1)
      assert.equal(recordedSendArgs[0].includes('--retry-request'), false)
      assert.equal(view.valueOf(view.find({ type: 'Textarea' })!), 'Ship after checks')
      const errBanner = view.find({ type: 'Callout' })
      assert.ok(errBanner)
      assert.match(errBanner.text, /尚未生效/)

      // Click quick-option Approve again -> Attempt 2 reconciles live status=in_progress as applied!
      await view.press({ text: '★ 推荐 · Approve' })
      assert.equal(sendCount, 2)
      assert.equal(recordedSendArgs[1].includes('--retry-request'), false)
      assert.ok(view.find({ type: 'EmptyState' }))

      const okBanner = view.find({ type: 'Callout' })
      assert.ok(okBanner)
      assert.equal(okBanner.props.tone, 'success')
      assert.match(okBanner.text, /已回查确认事项 #42 状态已更新，批复已生效/)

      await view.unmount()
    } finally {
      await worker.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('AC-01 & AC-02 & AC-03 & AC-05 & AC-06 & AC-07 (panel): renders dual-zone telemetry, wrapped relay chain, R2 rework, worker pod focus, hop records & partial degradation', async () => {
    const openedChats: Array<{ botId: string; chatId: string }> = []
    const focusedWorkers: Array<unknown> = []

    const dualSnap = makeSnapshot({
      items: [
        makeItem({
          uid: 'u-upper-1',
          number: 42,
          taskKey: 'PROJ-42',
          title: '[PROJ-42] 确认生产发布窗口',
          relayChain: [
            {
              nodeId: 'origin:0',
              roleKind: 'owner',
              botId: null,
              displayName: '你',
              visualState: 'completed',
              round: 1,
              chatId: null,
              chatAvailable: false,
              handedOffAt: 1_700_000_000_000,
              handoffSummary: '发起需求',
              links: []
            },
            {
              nodeId: 'bot-issue:1',
              roleKind: 'bot',
              botId: 'bot-issue',
              displayName: 'issue-bot',
              visualState: 'completed',
              round: 1,
              chatId: 'chat-issue-1',
              chatAvailable: true,
              handedOffAt: 1_700_000_010_000,
              handoffSummary: '整理需求转 pm-bot',
              links: []
            },
            {
              nodeId: 'bot-pm:2',
              roleKind: 'bot',
              botId: 'bot-pm',
              displayName: 'pm-bot',
              visualState: 'completed',
              round: 1,
              chatId: 'chat-pm-1',
              chatAvailable: true,
              handedOffAt: 1_700_000_020_000,
              handoffSummary: '拆解派发 dev-bot',
              links: []
            },
            {
              nodeId: 'bot-dev:3',
              roleKind: 'bot',
              botId: 'bot-dev',
              displayName: 'dev-bot',
              visualState: 'completed',
              round: 1,
              chatId: 'chat-dev-1',
              chatAvailable: true,
              handedOffAt: 1_700_000_030_000,
              handoffSummary: '完成开发交 qa-bot',
              links: [{ label: 'PR #42', url: 'https://github.com/example/repo/pull/42', kind: 'pr' }]
            },
            {
              nodeId: 'bot-qa:4',
              roleKind: 'bot',
              botId: 'bot-qa',
              displayName: 'qa-bot',
              visualState: 'active',
              round: 1,
              chatId: 'chat-qa-1',
              chatAvailable: true,
              handedOffAt: 1_700_000_040_000,
              handoffSummary: '回归通过等待拍板',
              links: [{ label: 'BadLink', url: 'javascript:alert(1)', kind: 'url' }]
            },
            {
              nodeId: 'wait:5',
              roleKind: 'owner',
              botId: null,
              displayName: '等你拍板',
              visualState: 'waiting_owner',
              round: 1,
              chatId: null,
              chatAvailable: false,
              handedOffAt: 1_700_000_040_000,
              handoffSummary: null,
              links: []
            }
          ]
        })
      ],
      activePipelines: [
        {
          pipelineKey: 'task:PROJ-88',
          taskKey: 'PROJ-88',
          title: '修复并发幂等锁',
          status: 'worker_running',
          currentBotId: 'bot-dev',
          currentBotName: 'dev-bot',
          currentChatId: 'chat-dev-88',
          itemNumber: 88,
          relayChain: [
            {
              nodeId: 'bot-dev:0',
              roleKind: 'bot',
              botId: 'bot-dev',
              displayName: 'dev-bot',
              visualState: 'completed',
              round: 1,
              chatId: 'chat-dev-88',
              chatAvailable: true,
              handedOffAt: 1_700_000_010_000,
              handoffSummary: '初次提交',
              links: []
            },
            {
              nodeId: 'bot-qa:1',
              roleKind: 'bot',
              botId: 'bot-qa',
              displayName: 'qa-bot',
              visualState: 'completed',
              round: 1,
              chatId: 'chat-qa-88',
              chatAvailable: false,
              handedOffAt: 1_700_000_020_000,
              handoffSummary: '发现竞态打回返修',
              links: []
            },
            {
              nodeId: 'bot-dev:2',
              roleKind: 'bot',
              botId: 'bot-dev',
              displayName: 'dev-bot',
              visualState: 'active',
              round: 2,
              chatId: 'chat-dev-88',
              chatAvailable: true,
              handedOffAt: 1_700_000_050_000,
              handoffSummary: '返修并发锁逻辑',
              links: []
            }
          ],
          workerPods: [
            {
              podId: 'term_88',
              status: 'running',
              agentName: 'codex',
              branch: 'fix/proj-88',
              taskSummary: '正在修复并发竞态并补充回归测试',
              startedAt: 1_700_000_045_000,
              terminalHandle: 'term_88',
              worktreeId: 'id:repo::/wt/88',
              workspaceKind: 'worktree',
              hostId: 'local'
            }
          ],
          waitingNote: null,
          externalLinks: [],
          updatedAt: 1_700_000_050_000
        }
      ],
      partialWarnings: ['worktree ps 超时，部分工作区指标已降级']
    })

    const host = mockHost({
      requests: {
        'inbox.getState': () => dualSnap,
        'inbox.openChat': (input) => {
          if (input.chatId === 'chat-qa-88') {
            throw hostError('unavailable', '原具体子会话已失效或不可用，未自动切换至默认会话，请检查该 Bot 会话列表。')
          }
          openedChats.push(input)
          return { ok: true }
        },
        'inbox.focusWorker': (input) => {
          focusedWorkers.push(input)
          return { ok: true, method: 'terminal' }
        }
      }
    })

    const view = await mount(panel, { host })

    // AC-01: no Tabs, no Switch (idle toggle), single-line telemetry counters
    assert.equal(view.find({ type: 'Tabs' }), null)
    assert.equal(view.find({ type: 'Switch' }), null)
    assert.equal(view.find({ type: 'Tree' }), null)
    const badges = view.findAll({ type: 'Badge' }).map((b) => b.text)
    assert.ok(badges.some((t) => /1 待拍板/.test(t)))
    assert.ok(badges.some((t) => /1 链路运行/.test(t)))
    assert.ok(badges.some((t) => /等你拍板/.test(t)))

    const headings = view.findAll({ type: 'Heading' }).map((h) => h.text)
    assert.ok(headings.includes('🟠 待你拍板 (1)'))
    assert.ok(headings.includes('🔵 正在执行 (1)'))

    // AC-02 & AC-03: wrap Row, no +N folding, R2 rework badge visible
    const wrapRows = view.findAll({ type: 'Row' }).filter((r) => r.props.wrap === true)
    assert.ok(wrapRows.length >= 2)
    assert.ok(view.find({ text: 'dev-bot R2' }))
    assert.equal(view.find({ text: /\+\d+\s*站/ }), null)

    // AC-07: partial warning Callout shown without clearing cards
    const warnCallout = view.findAll({ type: 'Callout' }).find((c) => c.props.title === '局部数据源降级')
    assert.ok(warnCallout)
    assert.equal(view.findAll({ type: 'Card' }).length, 2)

    // AC-05: click Bot capsule opens specific chatId; unavailable chat shows warning notice without fallback
    await view.press({ text: 'issue-bot' })
    assert.deepEqual(openedChats, [{ botId: 'bot-issue', chatId: 'chat-issue-1' }])

    // Click qa-bot in lower card (whose chatId is chat-qa-88) -> shows warning callout
    const qaButtons = view.findAll({ type: 'Button', text: 'qa-bot' })
    await view.press(qaButtons[qaButtons.length - 1])
    assert.ok(view.findAll({ type: 'Callout' }).some((c) => /未自动切换至默认会话/.test(c.text)))

    // AC-05: click Worker focus button -> calls inbox.focusWorker
    await view.press({ text: '聚焦' })
    assert.equal(focusedWorkers.length, 1)

    // AC-05: hop records & URL sanitization (javascript: link filtered)
    assert.equal(view.find({ text: 'BadLink' }), null)
    const hopCollapsibles = view
      .findAll({ type: 'Collapsible' })
      .filter((c) => typeof c.props.title === 'string' && c.props.title.startsWith('展开每棒记录'))
    assert.equal(hopCollapsibles.length, 2)

    // AC-06: when items=0 and activePipelines=1, EmptyState must NOT render
    await view.post('inbox.updated', makeSnapshot({ items: [], activePipelines: dualSnap.activePipelines }))
    assert.equal(view.find({ type: 'EmptyState' }), null)

    // AC-06: when 0+0, EmptyState renders 全员待命
    await view.post('inbox.updated', makeSnapshot({ items: [], activePipelines: [] }))
    const empty = view.find({ type: 'EmptyState' })
    assert.ok(empty)
    assert.equal(empty.props.title, '全员待命')

    await view.unmount()
  })
})
