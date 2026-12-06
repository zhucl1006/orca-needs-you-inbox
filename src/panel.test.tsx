import { assert, describe, hostError, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import type { InboxItem, InboxSnapshot, SubmitReplyInput } from './protocol.ts'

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
    lastSyncedAt: 1_700_000_000_000,
    pollError: null,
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

    // Headings order: Panel title, Newer item, Older item
    const headings = view.findAll({ type: 'Heading' }).map((h) => h.text)
    assert.deepEqual(headings, ['Needs You Inbox', 'Newer item', 'Older item'])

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
})
