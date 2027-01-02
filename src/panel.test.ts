import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { assert, describe, hostError, mockHost, mountWorker, test } from 'orca/testing'
import { escapeHtml, renderSafeMarkdown, sanitizeAvatarDataUri } from '../panel/markdown.mjs'
import { createPanelController } from '../panel/controller.mjs'
import { deriveDiagnosticGuardrailRules } from './agents-md-rules.ts'
import type { CliRunner } from './cli.ts'
import type {
  ActivePipelineItem,
  CompletedPipelineItem,
  InboxItem,
  InboxSnapshot,
  PipelineTokenDiagnosisDetail,
  RelayNode,
  SubmitReplyInput
} from './protocol.ts'
import { createTokenDiagnosticsEngine } from './token-diagnostics.ts'
import * as workerModule from './worker.ts'

const NOW = 1_700_300_000_000
const SAMPLE_PNG_DATA_URI =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function makeItem(overrides: Partial<InboxItem> = {}): InboxItem {
  const botId = overrides.botId ?? 'bot-release'
  const botName = overrides.botName ?? 'release-bot'
  const chatId = overrides.chatId ?? '00000000-0000-4000-8000-000000000101'
  return {
    uid: 'item-1',
    number: 101,
    botId,
    botName,
    chatId,
    taskKey: 'ORCA-REQ-13',
    title: '[ORCA-REQ-13] 确认发布 Staging 构建包',
    context: '### 预检结论\n- CI **全部通过**\n- 等待 Owner 拍板',
    questions: [
      {
        prompt: '请选择发布动作',
        recommended: 0,
        multi: false,
        options: [
          { label: '立即发布', detail: '部署至预发集群并跑冒烟测试' },
          { label: '暂缓发布', detail: '保留当前版本' }
        ]
      }
    ],
    externalLinks: [
      { label: 'PR #12', url: 'https://github.com/example/repo/pull/12', kind: 'pr' },
      { label: 'Unsafe', url: 'javascript:alert(1)', kind: 'url' }
    ],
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
        handedOffAt: NOW - 600_000,
        handoffSummary: '发起发布申请',
        assignmentSummary: '发起需求',
        outputMarkdown: '请推进 Staging 验证并汇报。',
        links: []
      },
      {
        nodeId: 'bot-dev:1',
        roleKind: 'bot',
        botId: 'bot-dev',
        displayName: 'dev-bot',
        visualState: 'completed',
        round: 1,
        chatId: 'chat-dev-101',
        chatAvailable: true,
        handedOffAt: NOW - 300_000,
        handoffSummary: '完成构建与单测',
        assignmentSummary: '构建与回归校验',
        outputMarkdown: '已合并构建脚本并通过 `npm test`，详见 [PR #12](https://github.com/example/repo/pull/12)。',
        links: [{ label: 'PR #12', url: 'https://github.com/example/repo/pull/12', kind: 'pr' }],
        workerPods: [
          {
            podId: 'pod-dev-1',
            status: 'waiting',
            agentName: 'codex',
            branch: 'feat/ORCA-REQ-13',
            taskSummary: '构建产物校验完毕',
            startedAt: NOW - 350_000,
            terminalHandle: 'term_dev_1',
            worktreeId: 'id:repo::/wt/101',
            workspaceKind: 'worktree',
            hostId: 'local'
          }
        ]
      },
      {
        nodeId: `${botId}:2`,
        roleKind: 'bot',
        botId,
        displayName: botName,
        visualState: 'waiting_owner',
        round: 1,
        chatId,
        chatAvailable: true,
        handedOffAt: NOW - 60_000,
        handoffSummary: '等待发布拍板',
        assignmentSummary: '确认发布 Staging 构建包',
        outputMarkdown: '### 预检结论\n- CI **全部通过**\n- 等待 Owner 拍板',
        links: []
      }
    ],
    version: 2,
    askEventId: 'ev-10',
    askedAt: NOW - 60_000,
    updatedAt: NOW - 60_000,
    staleReplyWarning: null,
    ...overrides
  }
}

function makeSnapshot(overrides: Partial<InboxSnapshot> = {}): InboxSnapshot {
  return {
    items: [],
    activePipelines: [],
    completedPipelines: [],
    lastSyncedAt: NOW,
    pollError: null,
    partialWarnings: [],
    pollIntervalSeconds: 15,
    notificationsEnabled: true,
    ...overrides
  }
}

function createFakeFrameBridge(options: {
  requests?: Record<string, (input?: unknown) => unknown | Promise<unknown>>
  initialStorage?: Record<string, unknown>
  onOpenExternal?: (url: string) => { opened: boolean; reason?: 'cancelled' | 'consent-unavailable' } | Promise<{ opened: boolean; reason?: 'cancelled' | 'consent-unavailable' }>
}) {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  const requestCalls: Array<{ name: string; input: unknown }> = []
  const externalUrls: string[] = []
  const storageData: Record<string, unknown> = { ...(options.initialStorage ?? {}) }

  const orcaApi = {
    plugin: {
      async request(name: string, input?: unknown) {
        requestCalls.push({ name, input })
        const handler = options.requests?.[name]
        if (!handler) {
          if (name === 'inbox.getBotAvatars') {
            return { avatars: {} }
          }
          throw hostError('unknown_method', `Unhandled request: ${name}`)
        }
        return await handler(input)
      },
      on(event: string, cb: (payload: unknown) => void) {
        const set = listeners.get(event) ?? new Set()
        set.add(cb)
        listeners.set(event, set)
        return {
          dispose() {
            set.delete(cb)
          }
        }
      }
    },
    storage: {
      async get(key: string) {
        return key in storageData ? storageData[key] : null
      },
      async set(key: string, value: unknown) {
        storageData[key] = value
      }
    },
    shell: {
      async openExternal(url: string) {
        externalUrls.push(url)
        if (options.onOpenExternal) {
          return await options.onOpenExternal(url)
        }
        return { opened: true }
      }
    }
  }

  return {
    orcaApi,
    requestCalls,
    externalUrls,
    storageData,
    emit(event: string, payload: unknown) {
      for (const cb of listeners.get(event) ?? []) {
        cb(payload)
      }
    }
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0))
  }
}

describe('sandboxed HTML panel: XSS safety, three-zone UI, avatars & Node Inspector', () => {
  test('renderSafeMarkdown strictly escapes XSS vectors, formats Markdown cleanly, and blocks unsafe protocols', () => {
    assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')

    const md = [
      '### 验收摘要 <script>alert("xss")</script>',
      '',
      '- **通过项**：`orca plugin check` 与 `<Image>` 替换',
      '- 详情见 [PR #42](https://github.com/example/repo/pull/42) 与 [[PROJ-12] 内部单据](item:12) 与 [恶意链接](javascript:alert(1))',
      '- 截断行内代码修复 `82d4',
      '',
      '```ts',
      'const unsafe = "<svg onload=alert(1)>"',
      '```'
    ].join('\n')

    const html = renderSafeMarkdown(md)
    assert.equal(html.includes('<script>'), false, 'raw <script> tag must never survive')
    assert.equal(html.includes('<svg onload'), false, 'code block HTML must be escaped')
    assert.equal(html.includes('javascript:alert'), false, 'javascript: href must be neutralized')
    assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'))
    assert.ok(html.includes('<strong>通过项</strong>'))
    assert.ok(html.includes('<code class="md-code">orca plugin check</code>'))
    assert.ok(html.includes('data-url="https://github.com/example/repo/pull/42"'))
    assert.ok(html.includes('[PROJ-12] 内部单据'), 'nested bracketed link label must render cleanly')
    assert.equal(html.includes('](item:12)'), false, 'non-http internal scheme must unwrap to clean label')
    assert.ok(html.includes('<code class="md-code">82d4</code>'))
    assert.ok(html.includes('<pre class="md-pre" data-lang="ts"><code>'))

    assert.equal(sanitizeAvatarDataUri(SAMPLE_PNG_DATA_URI), SAMPLE_PNG_DATA_URI)
    assert.equal(sanitizeAvatarDataUri('javascript:alert(1)'), null)
    assert.equal(sanitizeAvatarDataUri('data:image/svg+xml;base64,PHN2Zz4='), null)
  })

  test('AC-01 & AC-02 & AC-03 & AC-05: renders three zones, fetches unknown bot avatars once, drives Node Inspector without premature openChat, and isolates spinners to true working nodes', async () => {
    const openedChats: Array<{ botId: string; chatId: string }> = []
    const focusedPods: Array<unknown> = []
    const avatarRequests: Array<string[] | undefined> = []

    const activeWorking: ActivePipelineItem = {
      pipelineKey: 'task:ORCA-REQ-14',
      taskKey: 'ORCA-REQ-14',
      title: '实现实时会话信号捕获',
      status: 'working',
      currentBotId: 'bot-lead',
      currentBotName: 'lead-bot',
      currentChatId: 'chat-lead-14',
      itemNumber: null,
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
          handedOffAt: NOW - 120_000,
          handoffSummary: '发起会话',
          assignmentSummary: '发起对话提问',
          outputMarkdown: '请确认实时信号设计',
          links: []
        },
        {
          nodeId: 'bot-lead:1',
          roleKind: 'bot',
          botId: 'bot-lead',
          displayName: 'lead-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-lead-14',
          chatAvailable: true,
          handedOffAt: NOW - 20_000,
          handoffSummary: '正在分析会话流',
          assignmentSummary: '实时信号方案分析',
          outputMarkdown: '正在整理 **botHome** 活跃态映射。',
          links: []
        }
      ],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 20_000
    }

    const activeStaticWaiting: ActivePipelineItem = {
      pipelineKey: 'task:ORCA-REQ-15',
      taskKey: 'ORCA-REQ-15',
      title: '等待预发环境冒烟回调',
      status: 'waiting',
      currentBotId: 'bot-qa',
      currentBotName: 'qa-bot',
      currentChatId: 'chat-qa-15',
      itemNumber: 15,
      relayChain: [
        {
          nodeId: 'bot-qa:0',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'waiting',
          round: 1,
          chatId: 'chat-qa-15',
          chatAvailable: true,
          handedOffAt: NOW - 90_000,
          handoffSummary: '等待回调',
          assignmentSummary: '预发冒烟测试监控',
          outputMarkdown: '已触发远端流水线。',
          waitingNote: '等待 CI 冒烟套件返回结果',
          links: []
        }
      ],
      workerPods: [],
      waitingNote: '等待 CI 冒烟套件返回结果',
      externalLinks: [],
      updatedAt: NOW - 90_000
    }

    const completedDone: CompletedPipelineItem = {
      pipelineKey: 'task:ORCA-REQ-12',
      taskKey: 'ORCA-REQ-12',
      title: '完成双区接力链追踪发布',
      status: 'done',
      currentBotId: 'bot-qa',
      currentBotName: 'qa-bot',
      currentChatId: 'chat-qa-12',
      itemNumber: 12,
      relayChain: [
        {
          nodeId: 'bot-dev:0',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-dev-12',
          chatAvailable: false,
          handedOffAt: NOW - 900_000,
          handoffSummary: '提交 PR',
          assignmentSummary: '实现双区链路',
          outputMarkdown: '已完成全部单元测试。',
          links: []
        },
        {
          nodeId: 'bot-qa:1',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-qa-12',
          chatAvailable: false,
          handedOffAt: NOW - 400_000,
          handoffSummary: '验收通过',
          assignmentSummary: 'QA 终审验收',
          outputMarkdown: '### 结案报告\n所有门禁均已通过。',
          links: []
        }
      ],
      closeNote: '所有门禁均已通过。',
      externalLinks: [],
      completedAt: NOW - 400_000,
      updatedAt: NOW - 400_000
    }

    const initialSnap = makeSnapshot({
      items: [makeItem()],
      activePipelines: [activeWorking, activeStaticWaiting],
      completedPipelines: [completedDone]
    })

    let renderedHtml = ''
    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () => initialSnap,
        'inbox.getBotAvatars': (input) => {
          const ids = (input as { botIds?: string[] } | undefined)?.botIds
          avatarRequests.push(ids)
          // Return avatar for bot-dev and bot-release; omit bot-qa & bot-lead to verify fallback badge AND no infinite re-fetch!
          const map: Record<string, string> = {}
          if (!ids || ids.includes('bot-dev')) map['bot-dev'] = SAMPLE_PNG_DATA_URI
          if (!ids || ids.includes('bot-release')) map['bot-release'] = SAMPLE_PNG_DATA_URI
          return { avatars: map }
        },
        'inbox.openChat': (input) => {
          openedChats.push(input as { botId: string; chatId: string })
          return { ok: true }
        },
        'inbox.focusWorker': (input) => {
          focusedPods.push(input)
          return { ok: true, method: 'terminal' }
        }
      }
    })

    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (html) => {
        renderedHtml = html
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // AC-01: Single-line 3-zone telemetry counters & all 3 zone sections rendered on one page (no Tabs, no "展开每棒记录")
    assert.match(renderedHtml, /1 待拍板/)
    assert.match(renderedHtml, /2 正在执行/)
    assert.match(renderedHtml, /1 已完成/)
    assert.match(renderedHtml, /🟠 待你拍板/)
    assert.match(renderedHtml, /🔵 正在执行/)
    assert.match(renderedHtml, /🟢 已完成/)
    assert.equal(renderedHtml.includes('展开每棒记录'), false, 'AC-03: legacy 展开每棒记录 collapsible must be deleted')

    // AC-02: Avatars fetched once on mount; repeated `inbox.updated` with same bots (even ones without avatar.png) triggers 0 extra avatar RPCs!
    assert.equal(avatarRequests.length, 1)
    assert.ok(renderedHtml.includes(SAMPLE_PNG_DATA_URI), 'real Bot avatar data URI must render in <img>')
    assert.ok(renderedHtml.includes('avatar-fallback'), 'missing avatar / owner node must render crisp fallback badge')
    bridge.emit('inbox.updated', initialSnap)
    await flushMicrotasks()
    assert.equal(avatarRequests.length, 1, 'bots without avatar.png must not trigger repeated getBotAvatars on every poll')

    // AC-05: `lead-bot` (`working`) renders spinner class, while `qa-bot` (`waiting`) renders static `⏳` without spinner!
    assert.ok(renderedHtml.includes('等待 CI 冒烟套件返回结果'))
    assert.ok(renderedHtml.includes('is-working'), 'working node must carry is-working state')
    assert.ok(renderedHtml.includes('is-waiting'), 'static waiting node must carry static is-waiting state')

    // AC-03: Default selected node on Needs You card (`item-1`) is `bot-release:2` (`waiting_owner`) showing approval options;
    // clicking upstream `bot-dev:1` switches Node Inspector to `dev-bot`'s output & WorkerPod WITHOUT calling `inbox.openChat`!
    assert.ok(renderedHtml.includes('立即发布'), 'default selected waiting_owner node shows quick approval options')
    assert.equal(renderedHtml.includes('构建产物校验完毕'), false, 'upstream dev-bot WorkerPod hidden while release-bot is selected')

    ctrl.setDraft('item-1', '保留我的审批备注草稿')
    ctrl.selectNode('needs:item-1', 'bot-dev:1')
    assert.equal(openedChats.length, 0, 'AC-03: clicking horizontal relay node must NOT jump to chat')
    assert.ok(renderedHtml.includes('构建产物校验完毕'), 'selecting dev-bot reveals dev-bot WorkerPod in Node Inspector')
    assert.ok(renderedHtml.includes('已合并构建脚本并通过'), 'selecting dev-bot renders dev-bot Markdown output')
    assert.equal(renderedHtml.includes('立即发布'), false, 'approval form hidden while inspecting upstream hop')

    // Clicking `[聚焦]` inside dev-bot's Node Inspector calls `inbox.focusWorker`
    await ctrl.focusWorker({
      terminalHandle: 'term_dev_1',
      worktreeId: 'id:repo::/wt/101',
      workspaceKind: 'worktree'
    })
    assert.equal(focusedPods.length, 1)

    // Clicking `[↗ 打开该会话]` button inside Node Inspector explicitly calls `inbox.openChat` for `dev-bot`
    await ctrl.openChat('bot-dev', 'chat-dev-101')
    assert.deepEqual(openedChats, [{ botId: 'bot-dev', chatId: 'chat-dev-101' }])

    // Clicking `bot-dev:1` a second time collapses Node Inspector; clicking `bot-release:2` restores approval form + draft!
    ctrl.selectNode('needs:item-1', 'bot-dev:1')
    assert.equal(renderedHtml.includes('构建产物校验完毕'), false, 'second click on same node collapses Node Inspector')

    ctrl.selectNode('needs:item-1', 'bot-release:2')
    assert.ok(renderedHtml.includes('立即发布'), 'clicking back on end node restores approval form')
    assert.ok(renderedHtml.includes('保留我的审批备注草稿'), 'draft preserved 100% across node switches')

    ctrl.dispose()
  })

  test('enforces synchronous submit re-entrancy lock, preserves drafts on conflict/error, and passes Panel <-> Worker E2E', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-panel-e2e-'))
    let liveStatus = 'needs_you'
    let sendCount = 0

    try {
      const cliRunner: CliRunner = {
        async exec(args) {
          if (args[0] === 'bot' && args[1] === 'list') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: { bots: [{ id: 'bot-1', name: 'release-bot', paused: false }] }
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
                            uid: 'e2e-42',
                            number: 42,
                            title: '[ORCA-REQ-42] 审批线上变更',
                            status: 'needs_you',
                            chat: { id: 'chat-release-42', kind: 'chat', title: '[ORCA-REQ-42] 审批线上变更' },
                            question: {
                              eventId: 'ev-42',
                              text: '是否继续？',
                              decisions: [
                                {
                                  question: '请选择操作',
                                  multi: true,
                                  replies: [
                                    { label: '执行迁移', recommended: true },
                                    { label: '发送通知', recommended: false }
                                  ]
                                }
                              ]
                            },
                            version: 1,
                            lastEventId: 'ev-42',
                            updatedAt: NOW
                          }
                        ]
                      : [
                          {
                            uid: 'e2e-42',
                            number: 42,
                            title: '[ORCA-REQ-42] 审批线上变更',
                            status: 'done',
                            closeNote: '变更已顺利执行完毕',
                            chat: { id: 'chat-release-42', kind: 'chat', title: '[ORCA-REQ-42] 审批线上变更' },
                            version: 2,
                            lastEventId: 'ev-43',
                            updatedAt: NOW + 1000,
                            closedAt: NOW + 1000
                          }
                        ],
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
                    uid: 'e2e-42',
                    number: 42,
                    title: '[ORCA-REQ-42] 审批线上变更',
                    status: liveStatus,
                    chat: { id: 'chat-release-42' },
                    question: { eventId: 'ev-42', text: '是否继续？', decisions: [] },
                    version: liveStatus === 'needs_you' ? 1 : 2,
                    lastEventId: liveStatus === 'needs_you' ? 'ev-42' : 'ev-43'
                  },
                  events: [{ id: 'ev-42', kind: 'commented', at: NOW, data: { ask: {} } }]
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
            if (sendCount === 1) {
              await new Promise((r) => setTimeout(r, 20))
              return {
                stdout: JSON.stringify({
                  ok: false,
                  error: { code: 'runtime_error', message: '模拟首次投递失败以验证草稿保留' }
                }),
                stderr: ''
              }
            }
            liveStatus = 'done'
            return { stdout: JSON.stringify({ ok: true, result: { accepted: true } }), stderr: '' }
          }
          if (args[0] === 'orchestration' && args[1] === 'inbox') {
            return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }), stderr: '' }
          }
          if (args[0] === 'worktree' && args[1] === 'ps') {
            return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }), stderr: '' }
          }
          if (args[0] === 'bot' && args[1] === 'chats') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  chats: [{ id: 'chat-release-42', title: '[ORCA-REQ-42] 审批线上变更', closed: false }]
                }
              }),
              stderr: ''
            }
          }
          throw new Error(`Unexpected CLI: ${args.join(' ')}`)
        }
      }

      workerModule.setWorkerTestDeps({
        cliRunner,
        now: () => NOW + 2000,
        botsRootDir: tmpDir
      })
      const worker = await mountWorker(workerModule, { host: mockHost() })
      try {
        await flushMicrotasks()

        let html = ''
        const bridge = createFakeFrameBridge({
          requests: {
            'inbox.getState': () => worker.request('inbox.getState'),
            'inbox.refresh': () => worker.request('inbox.refresh'),
            'inbox.submitReply': (input) => worker.request('inbox.submitReply', input as SubmitReplyInput),
            'inbox.openChat': (input) => worker.request('inbox.openChat', input as { botId: string; chatId: string }),
            'inbox.focusWorker': (input) => worker.request('inbox.focusWorker', input as Record<string, unknown>),
            'inbox.getBotAvatars': (input) => worker.request('inbox.getBotAvatars', input as { botIds?: string[] })
          }
        })

        const ctrl = createPanelController({
          orcaApi: bridge.orcaApi,
          now: () => NOW + 2000,
          onRender: (nextHtml) => {
            html = nextHtml
          }
        })
        await ctrl.init()
        await flushMicrotasks()

        ctrl.toggleMultiOption('e2e-42', 0, '执行迁移', true)
        ctrl.setDraft('e2e-42', '请同步归档变更日志')

        // Fire two concurrent submitSelectedOrDraft calls in the same tick -> synchronous lock ensures only 1 RPC fires!
        const p1 = ctrl.submitSelectedOrDraft('e2e-42')
        const p2 = ctrl.submitSelectedOrDraft('e2e-42')
        await Promise.all([p1, p2])
        await flushMicrotasks()

        assert.equal(sendCount, 1, 'synchronous re-entrancy lock must block duplicate concurrent submit')
        assert.match(html, /模拟首次投递失败/, 'error banner shown on failure')
        assert.equal(ctrl.getState().draftsByUid['e2e-42'], '请同步归档变更日志', 'draft preserved 100% on failure')
        assert.deepEqual(ctrl.getState().selectionsByUid['e2e-42']?.[0], ['执行迁移'], 'checkbox selection preserved 100% on failure')

        // Retry -> succeeds, card leaves Needs You, and next refresh shows it in `🟢 已完成`!
        await ctrl.submitSelectedOrDraft('e2e-42')
        await ctrl.refresh()
        await flushMicrotasks()

        assert.equal(sendCount, 2)
        assert.equal(ctrl.getState().draftsByUid['e2e-42'], undefined)
        assert.match(html, /🟢 已完成/)
        assert.match(html, /变更已顺利执行完毕/)

        ctrl.dispose()
      } finally {
        await worker.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })

  test('covers loading skeleton, permission & pollError callouts, 0+0+0 empty state vs completed-only view, quick-reply + draft merge, composite questions, and external link guards', async () => {
    // 1. Fresh install loading skeleton (`lastSyncedAt === null`) -> transitions to EmptyState when `0+0+0` syncs
    let html = ''
    const submitted: SubmitReplyInput[] = []
    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [],
            activePipelines: [],
            completedPipelines: [],
            lastSyncedAt: null,
            pollError: null
          }),
        'inbox.submitReply': (input) => {
          submitted.push(input as SubmitReplyInput)
          return { ok: true, snapshot: makeSnapshot({ items: [] }) }
        },
        'inbox.openChat': () => {
          throw hostError('unavailable', '原具体子会话已失效或不可用')
        }
      },
      onOpenExternal: () => ({ opened: false, reason: 'consent-unavailable' })
    })

    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (h) => {
        html = h
      }
    })
    await ctrl.init()
    assert.ok(html.includes('skeleton-card'), 'fresh install with lastSyncedAt===null shows skeleton')
    assert.equal(html.includes('全员待命'), false)

    // Broadcast 0+0+0 synced snapshot -> EmptyState
    bridge.emit('inbox.updated', makeSnapshot({ pollIntervalSeconds: 30 }))
    assert.ok(html.includes('全员待命'))
    assert.ok(html.includes('30 秒'))

    // Broadcast 0+0+1 (only completedPipelines > 0) -> EmptyState hidden, Completed zone shown
    bridge.emit(
      'inbox.updated',
      makeSnapshot({
        completedPipelines: [
          {
            pipelineKey: 'task:PROJ-9',
            taskKey: 'PROJ-9',
            title: '近期归档任务',
            status: 'canceled',
            currentBotId: 'bot-qa',
            currentBotName: 'qa-bot',
            currentChatId: 'chat-qa-9',
            itemNumber: 9,
            relayChain: [
              {
                nodeId: 'bot-qa:0',
                roleKind: 'bot',
                botId: 'bot-qa',
                displayName: 'qa-bot',
                visualState: 'canceled',
                round: 1,
                chatId: 'chat-qa-9',
                chatAvailable: false,
                handedOffAt: NOW - 30_000,
                handoffSummary: '已取消',
                assignmentSummary: '近期归档任务',
                outputMarkdown: '需求合并取消。',
                links: []
              }
            ],
            closeNote: '需求合并取消。',
            externalLinks: [],
            completedAt: NOW - 30_000,
            updatedAt: NOW - 30_000
          }
        ]
      })
    )
    assert.equal(html.includes('全员待命'), false, 'EmptyState must not render when completedPipelines is non-empty')
    assert.ok(html.includes('🟢 已完成 (1)'))
    assert.ok(html.includes('已取消'))

    // Single-select quick reply merges typed custom draft
    const single = makeItem({ uid: 'single-merge', number: 201 })
    const composite = makeItem({
      uid: 'comp-merge',
      number: 202,
      updatedAt: NOW - 120_000,
      questions: [
        { prompt: '部署区域', multi: false, options: [{ label: 'CN' }, { label: 'US' }] },
        { prompt: '校验门禁', multi: true, options: [{ label: 'Typecheck' }, { label: 'Smoke' }] }
      ]
    })
    bridge.emit(
      'inbox.updated',
      makeSnapshot({
        items: [single, composite],
        pollError: '部分 Bot 轮询失败：ext-bot: timeout',
        partialWarnings: ['terminal list 超时，终端直达已降级']
      })
    )
    assert.ok(html.includes('轮询异常'))
    assert.ok(html.includes('局部数据源降级'))

    ctrl.setDraft('single-merge', '附带灰度观察说明')
    await ctrl.quickReplyByIndex('single-merge', 0)
    assert.equal(submitted.length, 1)
    assert.deepEqual(submitted[0].answers, [{ prompt: '请选择发布动作', selectedLabels: ['立即发布'] }])
    assert.equal(submitted[0].customText, '附带灰度观察说明')

    // Re-emit composite card and submit Q1 + Q2
    bridge.emit('inbox.updated', makeSnapshot({ items: [composite] }))
    ctrl.selectSingleOptionByIndex('comp-merge', 0, 1) // US
    ctrl.toggleMultiOptionByIndex('comp-merge', 1, 0, true) // Typecheck
    await ctrl.submitSelectedOrDraft('comp-merge', '组合确认')
    assert.equal(submitted.length, 2)
    assert.deepEqual(submitted[1].answers, [
      { prompt: '部署区域', selectedLabels: ['US'] },
      { prompt: '校验门禁', selectedLabels: ['Typecheck'] }
    ])
    assert.equal(submitted[1].customText, '组合确认')

    // External link protocol block + consent-unavailable warning + openChat failure notice
    await ctrl.openExternal('javascript:alert(1)')
    assert.equal(bridge.externalUrls.length, 0)
    assert.match(html, /拦截不安全的外部链接协议/)

    await ctrl.openExternal('https://github.com/example/repo/pull/12')
    assert.deepEqual(bridge.externalUrls, ['https://github.com/example/repo/pull/12'])
    assert.match(html, /无法确认外链授权/)

    await ctrl.openChat('bot-qa', 'chat-qa-9')
    assert.match(html, /原具体子会话已失效/)

    ctrl.dispose()

    // Permission denied initial load state
    let permHtml = ''
    const deniedBridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () => {
          throw hostError('capability_denied', 'Missing required capability')
        }
      }
    })
    const deniedCtrl = createPanelController({
      orcaApi: deniedBridge.orcaApi,
      now: () => NOW,
      onRender: (h) => {
        permHtml = h
      }
    })
    await deniedCtrl.init()
    assert.match(permHtml, /权限未就绪或环境受限/)
    deniedCtrl.dispose()
  })

  test('REQ-14 AC-01, AC-02, AC-03 & AC-04: collapsible zones persist across polls/reloads without resetting selected nodes, top-bar interval selector syncs bi-directionally, status capsules auto-expand & scroll, and legacy visualState=active renders spinner', async () => {
    const legacyActivePipe: ActivePipelineItem = {
      pipelineKey: 'task:WEB-REQ-18',
      taskKey: 'WEB-REQ-18',
      title: '网关超时重试与幂等保护',
      status: 'in_progress',
      currentBotId: 'bot-dev',
      currentBotName: 'Developer',
      currentChatId: 'chat-dev-18',
      itemNumber: 18,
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
          handedOffAt: NOW - 120_000,
          handoffSummary: '发起需求',
          outputMarkdown: '请补齐幂等保护',
          links: []
        },
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'Developer',
          // Simulate legacy cached visualState: 'active' from v0.2.0
          visualState: 'active' as unknown as ActivePipelineItem['relayChain'][number]['visualState'],
          round: 1,
          chatId: 'chat-dev-18',
          chatAvailable: true,
          handedOffAt: NOW - 30_000,
          handoffSummary: '编码实现中',
          assignmentSummary: '实现重试拦截器',
          outputMarkdown: '正在编写指数退避单测。',
          links: []
        }
      ],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 30_000
    }

    const completedPipe: CompletedPipelineItem = {
      pipelineKey: 'task:DOCS-REQ-09',
      taskKey: 'DOCS-REQ-09',
      title: '生成 OpenAPI v3 接口文档',
      status: 'done',
      currentBotId: 'bot-qa',
      currentBotName: 'QA',
      currentChatId: 'chat-qa-09',
      itemNumber: 9,
      relayChain: [
        {
          nodeId: 'bot-qa:0',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'QA',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-qa-09',
          chatAvailable: false,
          handedOffAt: NOW - 200_000,
          handoffSummary: '验收通过',
          assignmentSummary: '校验 OpenAPI 契约',
          outputMarkdown: '契约校验 0 差异。',
          links: []
        }
      ],
      closeNote: '契约校验 0 差异。',
      externalLinks: [],
      completedAt: NOW - 200_000,
      updatedAt: NOW - 200_000
    }

    let currentSnap = makeSnapshot({
      items: [], // 0 Needs You items to test empty capsule jump!
      activePipelines: [legacyActivePipe],
      completedPipelines: [completedPipe],
      pollIntervalSeconds: 15
    })

    let html = ''
    const scrollCalls: Array<{ zone: string; empty: boolean }> = []
    const intervalUpdates: number[] = []

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () => currentSnap,
        'inbox.refresh': () => currentSnap,
        'inbox.setPollInterval': (input) => {
          const sec = (input as { pollIntervalSeconds: number }).pollIntervalSeconds
          intervalUpdates.push(sec)
          currentSnap = { ...currentSnap, pollIntervalSeconds: sec }
          return { ok: true, pollIntervalSeconds: sec, snapshot: currentSnap }
        }
      }
    })

    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      },
      onScrollToZone: (zone, info) => {
        scrollCalls.push({ zone, empty: info.empty })
      }
    } as Parameters<typeof createPanelController>[0])

    await ctrl.init()
    await flushMicrotasks()

    // AC-04: Legacy `visualState: "active"` maps cleanly to running spinner & "正在执行"
    assert.ok(html.includes('is-working'), 'legacy visualState=active must map to is-working class')
    assert.ok(html.includes('spin-ring'), 'legacy visualState=active must render spin-ring')

    // AC-03: Three interactive `<button>` capsules in sticky telemetry bar
    assert.ok(html.includes('data-action="jump-zone"'), 'status capsules must be interactive jump-zone buttons')
    assert.ok(html.includes('⏱ 15s'), 'top bar must display current 15s poll interval')

    // Select upstream node `origin:0` on active card, then collapse `completed` zone
    ctrl.selectNode('active:task:WEB-REQ-18', 'origin:0')
    assert.ok(html.includes('请补齐幂等保护'), 'upstream owner node selected in Node Inspector')

    const extCtrl = ctrl as unknown as {
      toggleZone: (zone: 'active' | 'waiting' | 'completed') => void
      jumpToZone: (zone: 'needs' | 'active' | 'waiting' | 'completed') => void
      toggleIntervalMenu: (open?: boolean) => void
      setPollInterval: (sec: number) => Promise<void>
      getState: () => {
        collapsedZones: { active: boolean; waiting: boolean; completed: boolean }
        isIntervalMenuOpen: boolean
        selectedNodeByCardKey: Record<string, string | null | undefined>
      }
    }

    extCtrl.toggleZone('completed')
    await flushMicrotasks()
    assert.equal(extCtrl.getState().collapsedZones.completed, true)
    assert.ok(html.includes('🟢 已完成 (1)'), 'collapsed zone must keep heading row and count')
    assert.ok(html.includes('aria-expanded="false"'), 'collapsed zone toggle button must set aria-expanded="false"')
    assert.equal(html.includes('契约校验 0 差异'), false, 'collapsed zone must hide its card list')
    assert.deepEqual(bridge.storageData['inbox.collapsedZones.v1'], {
      active: false,
      waiting: false,
      completed: true
    })

    // AC-01 Key Invariant: background `inbox.updated` AND manual `refresh()` MUST NOT reset collapsed state or selected node!
    bridge.emit('inbox.updated', { ...currentSnap, lastSyncedAt: NOW + 15_000 })
    await ctrl.refresh()
    await flushMicrotasks()
    assert.equal(extCtrl.getState().collapsedZones.completed, true, 'polling/refresh must never reset collapsedZones')
    assert.equal(
      extCtrl.getState().selectedNodeByCardKey['active:task:WEB-REQ-18'],
      'origin:0',
      'polling/refresh must never reset selectedNodeByCardKey'
    )
    assert.ok(html.includes('请补齐幂等保护'), 'selected node content still shown after poll & refresh')
    assert.equal(html.includes('契约校验 0 差异'), false, 'completed zone stays collapsed after poll & refresh')

    // Verify persistence across panel re-mount using stored `inbox.collapsedZones.v1`
    let remountHtml = ''
    const ctrl2 = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (h) => {
        remountHtml = h
      }
    })
    await ctrl2.init()
    await flushMicrotasks()
    assert.equal(remountHtml.includes('契约校验 0 差异'), false, 're-mounted panel restores collapsed state from storage')
    ctrl2.dispose()

    // AC-03: Clicking `🟢 1 已完成` capsule automatically expands collapsed `completed` zone, updates persistence, and scrolls!
    extCtrl.jumpToZone('completed')
    await flushMicrotasks()
    assert.equal(extCtrl.getState().collapsedZones.completed, false, 'jumpToZone must auto-expand collapsed target zone')
    assert.ok(html.includes('契约校验 0 差异'), 'expanded completed zone now renders cards')
    assert.deepEqual(bridge.storageData['inbox.collapsedZones.v1'], {
      active: false,
      waiting: false,
      completed: false
    })
    assert.deepEqual(scrollCalls[scrollCalls.length - 1], { zone: 'completed', empty: false })

    // AC-03: Clicking `🟠 0 待拍板` (0 items) never throws, gives lightweight non-blocking hint, and triggers empty scroll callback
    extCtrl.jumpToZone('needs')
    assert.deepEqual(scrollCalls[scrollCalls.length - 1], { zone: 'needs', empty: true })
    assert.match(html, /暂无.*待你拍板/)

    // AC-02: Open interval menu -> shows 5s, 10s, 15s, 30s, 60s -> switch to 5s -> persists via RPC; external settings push 60s -> syncs top bar!
    extCtrl.toggleIntervalMenu()
    assert.equal(extCtrl.getState().isIntervalMenuOpen, true)
    for (const label of ['5s', '10s', '15s', '30s', '60s']) {
      assert.ok(html.includes(label), `interval menu must offer ${label}`)
    }
    await extCtrl.setPollInterval(5)
    assert.deepEqual(intervalUpdates, [5])
    assert.equal(extCtrl.getState().isIntervalMenuOpen, false)
    assert.ok(html.includes('⏱ 5s'), 'top bar updates to 5s immediately')

    // External change from Orca Settings -> Worker posts inbox.updated with 60s -> top bar updates to 60s
    bridge.emit('inbox.updated', { ...currentSnap, pollIntervalSeconds: 60 })
    assert.ok(html.includes('⏱ 60s'), 'top bar syncs when settings change externally')

    ctrl.dispose()
  })

  test('REQ-14 AC-03 sticky guardrail: styles.css uses overflow-x: clip on html/body and keeps .telemetry-bar ancestors free of scroll-container overflow', async () => {
    const cssPath = fileURLToPath(new URL('../panel/styles.css', import.meta.url))
    const cssText = await fs.readFile(cssPath, 'utf8')
    const strippedCss = cssText.replace(/\/\*[\s\S]*?\*\//g, '')

    // Extract rules by selector block to verify html, body, #app, and .panel-container never hijack position: sticky
    const ruleRe = /([^{}]+)\{([^{}]*)\}/g
    let match: RegExpExecArray | null
    let sawRootClip = false
    let sawStickyTelemetry = false
    let sawZoneScrollMargin = false

    while ((match = ruleRe.exec(strippedCss)) !== null) {
      const rawSelectors = match[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      const body = match[2]

      const touchesStickyAncestor = rawSelectors.some(
        (sel) =>
          sel === 'html' ||
          sel === 'body' ||
          sel === '#app' ||
          sel === '.panel-container'
      )
      if (touchesStickyAncestor) {
        assert.equal(
          /overflow(?:-[xy])?\s*:\s*(?:hidden|auto|scroll)\b/i.test(body),
          false,
          `sticky ancestor (${rawSelectors.join(', ')}) must never set overflow hidden/auto/scroll`
        )
        if (/overflow-x\s*:\s*clip\b/i.test(body)) {
          sawRootClip = true
        }
      }

      if (rawSelectors.includes('.telemetry-bar') && /position\s*:\s*sticky\b/i.test(body)) {
        sawStickyTelemetry = true
        assert.match(body, /top\s*:\s*0\b/)
      }

      if (rawSelectors.includes('.zone-section') && /scroll-margin-top\s*:/i.test(body)) {
        sawZoneScrollMargin = true
      }
    }

    assert.equal(sawRootClip, true, 'html/body must explicitly declare overflow-x: clip')
    assert.equal(sawStickyTelemetry, true, '.telemetry-bar must declare position: sticky; top: 0')
    assert.equal(sawZoneScrollMargin, true, '.zone-section must declare scroll-margin-top clearance')
  })

  test('REQ-15 AC-03 & AC-04: renders 4-state capsule micro-badges (✓, #Item ⏳, ⚙️ N + spinner, self-working spinner without ⚙️), frontline default focus priority, delegation lineage + Waits on, and ├─ / └─ child Worker tree', async () => {
    const multiLevelPipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-15',
      taskKey: 'PROJ-15',
      title: '实现多级单据合流与四态微章',
      status: 'worker_running',
      currentBotId: 'bot-dev',
      currentBotName: 'Developer',
      currentChatId: 'chat-dev-160',
      itemNumber: 160,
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
          handedOffAt: NOW - 300_000,
          handoffSummary: '发起多级合流升级',
          assignmentSummary: '发起需求',
          outputMarkdown: '请统筹落地多级单据合流。',
          links: [],
          delegatedFrom: null,
          delegatedTo: '研发总管'
        },
        {
          nodeId: 'bot-lead:1',
          roleKind: 'bot',
          botId: 'bot-lead',
          displayName: '研发总管',
          visualState: 'waiting',
          round: 1,
          chatId: 'chat-lead-158',
          chatAvailable: true,
          handedOffAt: NOW - 240_000,
          handoffSummary: '已立项派发 PM',
          assignmentSummary: '升级多智能体收件箱多级合流',
          outputMarkdown: '已建立督办单并委派项目经理拆解。',
          waitingNote: '等待项目经理与研发交付 PR',
          links: [],
          workerPods: [],
          itemNumber: 158,
          itemStatus: 'waiting',
          delegatedFrom: '你',
          delegatedTo: '项目经理'
        },
        {
          nodeId: 'bot-pm:2',
          roleKind: 'bot',
          botId: 'bot-pm',
          displayName: '项目经理',
          visualState: 'waiting',
          round: 1,
          chatId: 'chat-pm-159',
          chatAvailable: true,
          handedOffAt: NOW - 180_000,
          handoffSummary: '已产出规格书派发研发',
          assignmentSummary: '拆解多级合流规格与排期',
          outputMarkdown: '已完成 AC-01~AC-05 规格拆解。',
          waitingNote: '等待 Developer 完成编码与单测',
          links: [],
          workerPods: [],
          itemNumber: 159,
          itemStatus: 'waiting',
          delegatedFrom: '研发总管',
          delegatedTo: 'Developer'
        },
        {
          nodeId: 'bot-dev:3',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'Developer',
          visualState: 'working',
          round: 1,
          chatId: 'chat-dev-160',
          chatAvailable: true,
          handedOffAt: NOW - 45_000,
          handoffSummary: '并行子 Worker 执行中',
          assignmentSummary: '实现 v0.5.0 多级单据合流',
          outputMarkdown: '已派发 2 个并行子 Worker 推进前后端任务。',
          waitingNote: null,
          links: [],
          itemNumber: 160,
          itemStatus: 'in_progress',
          delegatedFrom: '项目经理',
          delegatedTo: null,
          workerPods: [
            {
              podId: 'pod-run-1',
              status: 'running',
              agentName: 'codex',
              branch: 'feat/proj-15-domain',
              taskSummary: '实现连通分量归并与 URL 规范化',
              startedAt: NOW - 45_000,
              terminalHandle: 'term_160_a',
              worktreeId: 'id:repo::/wt/160a',
              workspaceKind: 'worktree',
              hostId: 'local'
            },
            {
              podId: 'pod-run-2',
              status: 'running',
              agentName: 'claude',
              branch: 'feat/proj-15-panel',
              taskSummary: '实现横向胶囊四态微章与详情树',
              startedAt: NOW - 35_000,
              terminalHandle: 'term_160_b',
              worktreeId: 'id:repo::/wt/160b',
              workspaceKind: 'worktree',
              hostId: 'local'
            },
            {
              podId: 'ctx_done_0',
              status: 'completed',
              agentName: 'codex',
              branch: null,
              taskSummary: '完成基线核验与协议设计',
              startedAt: NOW - 150_000,
              settledAt: NOW - 90_000,
              dispatchRef: 'ctx_done_0',
              terminalHandle: null,
              worktreeId: null,
              workspaceKind: 'worktree',
              hostId: 'local'
            }
          ]
        },
        // Downstream completed historical hop should NOT steal focus from working Developer node!
        {
          nodeId: 'bot-audit:4',
          roleKind: 'bot',
          botId: 'bot-audit',
          displayName: '安全扫描',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-audit-161',
          chatAvailable: false,
          handedOffAt: NOW - 100_000,
          handoffSummary: '预检通过',
          assignmentSummary: '依赖安全预检',
          outputMarkdown: '0 漏洞。',
          links: [],
          itemNumber: 161,
          itemStatus: 'done',
          delegatedFrom: 'Developer',
          delegatedTo: null
        }
      ],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 10_000
    }

    // Bot self-working pipeline (State 4: blue working spinner WITHOUT ⚙️ badge)
    const selfWorkingPipe: ActivePipelineItem = {
      pipelineKey: 'chat:bot-arch:chat-arch-1',
      taskKey: null,
      title: '架构评审直接对话',
      status: 'working',
      currentBotId: 'bot-arch',
      currentBotName: 'Architect',
      currentChatId: 'chat-arch-1',
      itemNumber: null,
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
          handedOffAt: NOW - 20_000,
          handoffSummary: '询问方案',
          links: []
        },
        {
          nodeId: 'bot-arch:1',
          roleKind: 'bot',
          botId: 'bot-arch',
          displayName: 'Architect',
          visualState: 'working',
          round: 1,
          chatId: 'chat-arch-1',
          chatAvailable: true,
          handedOffAt: NOW - 15_000,
          handoffSummary: '思考中',
          outputMarkdown: '正在推导连通分量边界安全性。',
          links: [],
          workerPods: []
        }
      ],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 15_000
    }

    // Waiting-only pipeline where downstream waiting node (#159) must win default focus over upstream waiting (#158) and trailing completed node
    const waitingPriorityPipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-16',
      taskKey: 'PROJ-16',
      title: '等待下游排期确认',
      status: 'waiting',
      currentBotId: 'bot-pm',
      currentBotName: '项目经理',
      currentChatId: 'chat-pm-259',
      itemNumber: 259,
      relayChain: [
        {
          nodeId: 'bot-lead:0',
          roleKind: 'bot',
          botId: 'bot-lead',
          displayName: '研发总管',
          visualState: 'waiting',
          round: 1,
          chatId: 'chat-lead-258',
          chatAvailable: true,
          handedOffAt: NOW - 5_000,
          handoffSummary: '补充督办备注',
          waitingNote: '等待项目经理排期',
          links: [],
          itemNumber: 258,
          itemStatus: 'waiting',
          delegatedFrom: '你',
          delegatedTo: '项目经理'
        },
        {
          nodeId: 'bot-pm:1',
          roleKind: 'bot',
          botId: 'bot-pm',
          displayName: '项目经理',
          visualState: 'waiting',
          round: 1,
          chatId: 'chat-pm-259',
          chatAvailable: true,
          handedOffAt: NOW - 30_000,
          handoffSummary: '等待外部接口就绪',
          waitingNote: '等待第三方沙箱环境开通',
          links: [],
          itemNumber: 259,
          itemStatus: 'waiting',
          delegatedFrom: '研发总管',
          delegatedTo: null
        },
        {
          nodeId: 'bot-ci:2',
          roleKind: 'bot',
          botId: 'bot-ci',
          displayName: 'CI预检',
          visualState: 'completed',
          round: 1,
          chatId: null,
          chatAvailable: false,
          handedOffAt: NOW - 60_000,
          handoffSummary: '预检完毕',
          links: [],
          itemNumber: 260,
          itemStatus: 'done'
        }
      ],
      workerPods: [],
      waitingNote: '等待第三方沙箱环境开通',
      externalLinks: [],
      updatedAt: NOW - 20_000
    }

    let html = ''
    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [],
            activePipelines: [multiLevelPipe, selfWorkingPipe, waitingPriorityPipe],
            completedPipelines: []
          })
      }
    })

    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // 1. Horizontal capsule 4-state micro-badges:
    // - `#158` & `#159` on waiting capsules
    // - `#160` + `⚙️ 2` on Developer capsule (2 running out of 3 total pods!)
    // - Architect (`bot-arch:1`) has working spinner WITHOUT any `⚙️` badge!
    assert.ok(html.includes('#158'), 'upstream supervisor capsule must display #158 item badge')
    assert.ok(html.includes('#159'), 'midstream PM capsule must display #159 item badge')
    assert.ok(html.includes('#160'), 'frontline Developer capsule must display #160 item badge')
    assert.ok(html.includes('⚙️ 2'), 'Developer capsule with 2 running + 1 completed pods must show ⚙️ 2 badge')
    assert.equal(html.includes('⚙️ 3'), false, 'settled completed WorkerPod must not inflate active ⚙️ count')

    const archCapsuleMatch = /data-node-id="bot-arch:1"[\s\S]*?<\/button>/.exec(html)
    assert.ok(archCapsuleMatch, 'Architect self-working capsule must render')
    assert.ok(archCapsuleMatch[0].includes('spin-ring'), 'self-working Bot capsule must show blue spin-ring')
    assert.equal(archCapsuleMatch[0].includes('⚙️'), false, 'self-working Bot without child Workers must NOT show ⚙️')

    // 2. AC-04 Frontline default focus priority:
    // - On PROJ-15: `Developer` (`bot-dev:3`, working with active Workers) is selected by default (not trailing completed `bot-audit:4`)
    // - On PROJ-16: most downstream `waiting` node `项目经理` (`bot-pm:1`, #259) is selected by default (not trailing completed `bot-ci:2` and not upstream `bot-lead:0`)
    assert.ok(
      html.includes('等待旗下 Worker 回报（2 运行中 / 1 已完成）'),
      'default selected Developer Node Inspector must clearly state 等待旗下 Worker 回报（2 运行中 / 1 已完成）'
    )
    assert.ok(html.includes('├─'), 'multi-worker tree must render ├─ prefix for non-last child workers')
    assert.ok(html.includes('└─'), 'multi-worker tree must render └─ prefix for last child worker')
    assert.ok(html.includes('实现连通分量归并与 URL 规范化'))
    assert.ok(html.includes('实现横向胶囊四态微章与详情树'))
    assert.ok(html.includes('完成基线核验与协议设计'), 'completed dispatch child worker summary must render in tree')

    assert.ok(
      html.includes('等待第三方沙箱环境开通'),
      'PROJ-16 default focus must select most downstream waiting node (#259), not trailing completed hop or upstream #258'
    )

    // 3. AC-03 Clicking upstream waiting supervisor node (`bot-lead:1`, #158) reveals delegation lineage & Waits on condition
    ctrl.selectNode('active:task:PROJ-15', 'bot-lead:1')
    assert.ok(
      html.includes('承接自 你 ➔ 已委派给下游 项目经理'),
      'selecting upstream waiting supervisor node must display 承接自 X ➔ 已委派给下游 Y'
    )
    assert.ok(
      html.includes('Waits on') && html.includes('等待项目经理与研发交付 PR'),
      'selecting upstream waiting supervisor node must display Waits on waiting condition'
    )

    // Clicking midstream waiting node (`bot-pm:2`, #159) shows its own delegation lineage & Waits on
    ctrl.selectNode('active:task:PROJ-15', 'bot-pm:2')
    assert.ok(html.includes('承接自 研发总管 ➔ 已委派给下游 Developer'))
    assert.ok(html.includes('等待 Developer 完成编码与单测'))

    ctrl.dispose()
  })

  test('REQ-15 QA-Round-1 Regression (BLOCKER-03): dual needs_you items in the same merged chain lock default focus and approval form strictly to each card own node', async () => {
    const sharedChain = [
      {
        nodeId: 'origin:0',
        roleKind: 'owner' as const,
        botId: null,
        displayName: '你',
        visualState: 'completed' as const,
        round: 1,
        chatId: null,
        chatAvailable: false,
        handedOffAt: NOW - 120_000,
        handoffSummary: '发起需求',
        links: []
      },
      {
        nodeId: 'bot-pm:1',
        roleKind: 'bot' as const,
        botId: 'bot-pm',
        displayName: '项目经理',
        visualState: 'waiting_owner' as const,
        round: 1,
        chatId: 'chat-pm-159',
        chatAvailable: true,
        handedOffAt: NOW - 10_000,
        handoffSummary: '确认产品范围',
        outputMarkdown: 'PM #159 范围评估结论',
        links: [],
        itemNumber: 159,
        itemStatus: 'needs_you' as const
      },
      {
        nodeId: 'bot-dev:2',
        roleKind: 'bot' as const,
        botId: 'bot-dev',
        displayName: 'Developer',
        visualState: 'waiting_owner' as const,
        round: 1,
        chatId: 'chat-dev-160',
        chatAvailable: true,
        handedOffAt: NOW - 5_000,
        handoffSummary: '确认超时阈值',
        outputMarkdown: 'Developer #160 技术方案说明',
        links: [],
        itemNumber: 160,
        itemStatus: 'needs_you' as const
      }
    ]

    const item159 = makeItem({
      uid: 'uid-159',
      number: 159,
      botId: 'bot-pm',
      botName: '项目经理',
      chatId: 'chat-pm-159',
      taskKey: 'PROJ-15',
      title: '[PROJ-15] PM 请确认产品范围',
      context: 'PM #159 范围评估结论',
      questions: [
        {
          prompt: '是否砍掉次要特性？',
          recommended: 0,
          multi: false,
          options: [{ label: '同意砍掉', detail: '仅保留核心能力' }]
        }
      ],
      relayChain: sharedChain
    })

    const item160 = makeItem({
      uid: 'uid-160',
      number: 160,
      botId: 'bot-dev',
      botName: 'Developer',
      chatId: 'chat-dev-160',
      taskKey: 'PROJ-15',
      title: '[PROJ-15] Dev 请确认接口超时阈值',
      context: 'Developer #160 技术方案说明',
      questions: [
        {
          prompt: '超时设为多少？',
          recommended: 0,
          multi: false,
          options: [{ label: '15秒', detail: '默认值' }]
        }
      ],
      relayChain: sharedChain
    })

    // Also include a legacy v0.4.0 cached Needs You item (no itemNumber/itemStatus on RelayNodes)
    // to prove `doesNodeMatchApprovalItem` falls back cleanly to `botId + chatId`.
    const legacyV040Item = makeItem({
      uid: 'uid-legacy-170',
      number: 170,
      botId: 'bot-pm',
      botName: '项目经理',
      chatId: 'chat-legacy-pm-170',
      taskKey: 'PROJ-17',
      title: '[PROJ-17] 旧缓存兼容验证',
      questions: [
        {
          prompt: '是否沿用旧版配置？',
          recommended: 0,
          multi: false,
          options: [{ label: '沿用' }]
        }
      ],
      relayChain: [
        {
          nodeId: 'bot-pm:0',
          roleKind: 'bot' as const,
          botId: 'bot-pm',
          displayName: '项目经理',
          visualState: 'waiting_owner' as const,
          round: 1,
          chatId: 'chat-legacy-pm-170',
          chatAvailable: true,
          handedOffAt: NOW - 20_000,
          handoffSummary: '等待确认',
          links: []
        },
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot' as const,
          botId: 'bot-dev',
          displayName: 'Developer',
          visualState: 'waiting_owner' as const,
          round: 1,
          chatId: 'chat-legacy-dev-171',
          chatAvailable: true,
          handedOffAt: NOW - 10_000,
          handoffSummary: '另一挂起节点',
          links: []
        }
      ]
    })

    let html = ''
    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [item159, item160, legacyV040Item],
            activePipelines: [],
            completedPipelines: []
          })
      }
    })
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    const getCardHtml = (uid: string): string => {
      const m = new RegExp(`data-card-key="needs:${uid}"[\\s\\S]*?<\\/article>`).exec(html)
      assert.ok(m, `card needs:${uid} must exist`)
      return m[0]
    }

    // 1. Default render: Card #159 selects PM #159 and shows #159's question; Card #160 selects Developer #160 and shows #160's question
    const card159Default = getCardHtml('uid-159')
    assert.ok(
      card159Default.includes('class="inspector-name">项目经理 <span class="inspector-item-num">#159</span>'),
      'Card #159 must default-focus PM #159, not chain-tail Developer #160'
    )
    assert.ok(card159Default.includes('是否砍掉次要特性？'), 'Card #159 must render #159 approval form on PM #159 node')
    assert.equal(card159Default.includes('超时设为多少？'), false)

    const card160Default = getCardHtml('uid-160')
    assert.ok(
      card160Default.includes('class="inspector-name">Developer <span class="inspector-item-num">#160</span>'),
      'Card #160 must default-focus Developer #160'
    )
    assert.ok(card160Default.includes('超时设为多少？'), 'Card #160 must render #160 approval form on Developer #160 node')
    assert.equal(card160Default.includes('是否砍掉次要特性？'), false)

    // 2. Switching Card #159 inspector to sibling waiting_owner node Developer #160 must NOT mount #159's approval form and must keep draft
    ctrl.setDraft('uid-159', 'PM 批复草稿保留验证')
    ctrl.selectNode('needs:uid-159', 'bot-dev:2')
    const card159InspectingDev = getCardHtml('uid-159')
    assert.ok(
      card159InspectingDev.includes('class="inspector-name">Developer <span class="inspector-item-num">#160</span>'),
      'Card #159 inspector must switch to Developer #160'
    )
    assert.equal(
      card159InspectingDev.includes('是否砍掉次要特性？'),
      false,
      'Card #159 MUST NOT render #159 approval form when inspecting sibling waiting_owner node #160'
    )
    assert.equal(card159InspectingDev.includes('data-action="submit-reply"'), false)

    // 3. Switching Card #159 back to PM #159 restores approval form + draft, and clicking PM #159 again collapses inspector
    ctrl.selectNode('needs:uid-159', 'bot-pm:1')
    const card159Back = getCardHtml('uid-159')
    assert.ok(card159Back.includes('是否砍掉次要特性？'))
    assert.ok(card159Back.includes('PM 批复草稿保留验证'))

    ctrl.selectNode('needs:uid-159', 'bot-pm:1')
    const card159Collapsed = getCardHtml('uid-159')
    assert.equal(card159Collapsed.includes('class="node-inspector"'), false, 'clicking active own node toggles inspector closed')

    // 4. Switching Card #160 inspector to sibling waiting_owner node PM #159 must NOT mount #160's approval form
    ctrl.selectNode('needs:uid-160', 'bot-pm:1')
    const card160InspectingPm = getCardHtml('uid-160')
    assert.ok(card160InspectingPm.includes('class="inspector-name">项目经理 <span class="inspector-item-num">#159</span>'))
    assert.equal(card160InspectingPm.includes('超时设为多少？'), false)
    assert.equal(card160InspectingPm.includes('data-action="submit-reply"'), false)

    // 5. Legacy v0.4.0 cache compatibility (nodes lack itemNumber): fallback botId+chatId selects PM node and renders approval form
    const cardLegacy = getCardHtml('uid-legacy-170')
    assert.ok(cardLegacy.includes('class="inspector-name">项目经理</div>'))
    assert.ok(cardLegacy.includes('是否沿用旧版配置？'))

    ctrl.dispose()
  })

  test('REQ-22 AC-04, AC-05, AC-06 & AC-07: renders risk micro-badges across 3 zones, lazy-loads 5-metric drawer without clobbering drafts/inspector, renders 5-element explainers, and runs copy + launch actions with fallback', async () => {
    const needsItem = makeItem({
      uid: 'uid-22-needs',
      number: 220,
      taskKey: 'PROJ-22',
      pipelineKey: 'task:PROJ-22',
      title: '[PROJ-22] 网关流控阈值确认',
      tokenBadge: {
        pipelineKey: 'task:PROJ-22',
        tone: 'danger',
        llmCalls: 34,
        totalInputTokens: 1_420_000,
        totalOutputTokens: 48_600,
        peakContextTokens: 238_400,
        over200kCalls: 4,
        cacheHitRate: 51.8,
        spikeCount: 3,
        isEstimated: false,
        alerts: ['over_200k', 'high_calls', 'low_cache', 'context_spike']
      }
    })

    const activeHealthy: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-25',
      taskKey: 'PROJ-25',
      title: '登录态幂等锁单测',
      status: 'working',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-25',
      itemNumber: 25,
      relayChain: [
        {
          nodeId: 'dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-25',
          chatAvailable: true,
          handedOffAt: NOW - 5_000,
          handoffSummary: '执行单测',
          links: []
        }
      ],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 5_000,
      tokenBadge: {
        pipelineKey: 'task:PROJ-25',
        tone: 'healthy',
        llmCalls: 11,
        totalInputTokens: 214_000,
        totalOutputTokens: 9_200,
        peakContextTokens: 68_200,
        over200kCalls: 0,
        cacheHitRate: 86.4,
        spikeCount: 0,
        isEstimated: false,
        alerts: []
      }
    }

    const activeEstimated: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-26',
      taskKey: 'PROJ-26',
      title: 'Webhook 签名回归',
      status: 'working',
      currentBotId: 'bot-qa',
      currentBotName: 'qa-bot',
      currentChatId: 'chat-26',
      itemNumber: 26,
      relayChain: [
        {
          nodeId: 'qa:1',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-26',
          chatAvailable: true,
          handedOffAt: NOW - 10_000,
          handoffSummary: '回归验证',
          links: []
        }
      ],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 10_000,
      tokenBadge: {
        pipelineKey: 'task:PROJ-26',
        tone: 'estimated',
        llmCalls: 8,
        totalInputTokens: 156_500,
        totalOutputTokens: 6_400,
        peakContextTokens: 54_000,
        over200kCalls: 0,
        cacheHitRate: 74.2,
        spikeCount: 0,
        isEstimated: true,
        alerts: []
      }
    }

    const completedUnavailable: CompletedPipelineItem = {
      pipelineKey: 'task:PROJ-19',
      taskKey: 'PROJ-19',
      title: '已归档任务（无账单）',
      status: 'done',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: null,
      itemNumber: 19,
      relayChain: [],
      closeNote: '已完成',
      externalLinks: [],
      completedAt: NOW - 3600_000,
      updatedAt: NOW - 3600_000,
      tokenBadge: {
        pipelineKey: 'task:PROJ-19',
        tone: 'unavailable',
        llmCalls: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        peakContextTokens: 0,
        over200kCalls: 0,
        cacheHitRate: null,
        spikeCount: 0,
        isEstimated: false,
        alerts: []
      }
    }

    let resolveDiag!: (v: unknown) => void
    let launchShouldFail = false
    const copyCalls: unknown[] = []
    const launchCalls: unknown[] = []

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [needsItem],
            activePipelines: [activeHealthy, activeEstimated],
            completedPipelines: [completedUnavailable]
          }),
        'inbox.getTokenDiagnosis': () =>
          new Promise((resolve) => {
            resolveDiag = resolve
          }),
        'inbox.copyDiagnosticPrompt': (input) => {
          copyCalls.push(input)
          return { ok: true }
        },
        'inbox.launchOptimizationChat': (input) => {
          launchCalls.push(input)
          if (launchShouldFail) {
            throw hostError('action_failed', '启动独立分析会话超时')
          }
          return { ok: true, agentId: 'antigravity', worktreeSelector: 'path:~/demo' }
        }
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // AC-04: Verify risk micro-badges rendered in all 3 zones and zero currency symbols
    assert.ok(html.includes('token-health-badge is-danger'))
    assert.ok(html.includes('token-health-badge is-healthy'))
    assert.ok(html.includes('token-health-badge is-estimated'))
    assert.ok(html.includes('≈ 估算'))
    assert.ok(html.includes('暂无账单'))

    // Preserve draft and selected node while toggling token drawer
    ctrl.setDraft('uid-22-needs', '保留批复草稿文本')
    ctrl.selectNode('needs:uid-22-needs', 'bot-dev:1')
    assert.ok(html.includes('class="node-inspector"'))

    // Click badge on needs card -> Loading state in drawer without losing node inspector
    const togglePromise = ctrl.toggleTokenDrawer('needs:uid-22-needs', 'task:PROJ-22')
    await flushMicrotasks()
    assert.ok(html.includes('token-diag-drawer'))
    assert.ok(html.includes('token-diag-loading'))
    assert.ok(html.includes('class="node-inspector"'))

    // Resolve lazy detail load (AC-05)
    resolveDiag({
      pipelineKey: 'task:PROJ-22',
      taskKey: 'PROJ-22',
      title: '网关流控阈值确认',
      badge: needsItem.tokenBadge,
      sources: ['Antigravity', 'Claude Code'],
      cacheHitCount: 1,
      totalSessionsCount: 2,
      degradedNodes: [],
      nodeCallsBreakdown: [
        { nodeLabel: 'dev-bot', llmCalls: 22 },
        { nodeLabel: 'pm-bot', llmCalls: 12 }
      ],
      cacheBreakpoints: [
        {
          nodeLabel: 'dev-bot',
          stepLabel: 'Step #9',
          prevHitRatePct: 89,
          currHitRatePct: 0,
          coldInputTokens: 42_600,
          pauseSeconds: 462,
          reason: '停顿 7m42s 超出缓存存活窗口（约 5 分钟）'
        }
      ],
      spikes: [
        {
          nodeLabel: 'dev-bot',
          toolName: 'read_file',
          argsSummary: 'path: ~/demo/dist/stats.json token=[REDACTED]',
          deltaTokens: 64_200,
          stepTokens: 64_200,
          timestampMs: NOW - 30_000
        }
      ],
      nodeModels: [
        {
          nodeLabel: 'dev-bot',
          provider: 'antigravity',
          model: 'gemini-4-hydrogen',
          tier: 'heavy',
          llmCalls: 22,
          totalInputTokens: 1_000_000,
          totalOutputTokens: 35_000,
          thinkingTokens: 21_000,
          thinkingRatioPct: 60,
          quality: 'exact',
          sourceHint: null,
          tierHint: null
        },
        {
          nodeLabel: 'qa-bot',
          provider: 'antigravity',
          model: 'Unknown',
          tier: 'unknown',
          llmCalls: 12,
          totalInputTokens: 420_000,
          totalOutputTokens: 13_600,
          thinkingTokens: null,
          thinkingRatioPct: null,
          quality: 'estimated',
          sourceHint: 'contextUsage 估算',
          tierHint: null
        }
      ],
      optimizationPrompt: '# 任务链 Token 健康度复盘\n- PROJ-22\n- read_file +64.2k'
    })
    await togglePromise
    await flushMicrotasks()

    assert.ok(html.includes('238.4k'))
    assert.ok(html.includes('Step #9'))
    assert.ok(html.includes('read_file'))
    assert.ok(html.includes('[REDACTED]'))
    // Healthy metric (modelThinking) folds into green summary bar by default (REQ-48 AC-02)
    assert.ok(html.includes('1 项指标正常'))
    assert.equal(html.includes('gemini-4-hydrogen'), false, 'healthy modelThinking folds by default until expanded')
    ctrl.toggleHealthyMetrics('needs:uid-22-needs')
    assert.ok(html.includes('gemini-4-hydrogen'))
    assert.ok(html.includes('N/A'), 'null thinkingRatioPct must render N/A instead of 0%')
    assert.equal(/[$¥]|\b(?:USD|RMB)\b/.test(html), false, 'UI must contain zero currency symbols')

    // Draft is still intact when switching back to approval node
    ctrl.selectNode('needs:uid-22-needs', 'bot-release:2')
    assert.ok(html.includes('保留批复草稿文本'))

    // AC-06: Toggle 5-element plain-Chinese explainer for each of the 5 metrics
    for (const metricKey of ['over200k', 'llmCalls', 'cacheHit', 'spikes', 'modelThinking']) {
      ctrl.toggleMetricExplainer('needs:uid-22-needs', metricKey)
      assert.ok(html.includes('explainer-popover'), `${metricKey} explainer must render`)
      assert.ok(html.includes('① 指标含义'))
      assert.ok(html.includes('② 理想阈值'))
      assert.ok(html.includes('③ 放大原理'))
      assert.ok(html.includes('④ 常见诱因'))
      assert.ok(html.includes('⑤ 优化方法'))
    }
    ctrl.closeMetricExplainer()
    assert.equal(html.includes('class="explainer-popover"'), false)

    // AC-07: Copy prompt + Launch optimization chat + Failure fallback
    await ctrl.copyDiagnosticPrompt('task:PROJ-22')
    assert.equal(copyCalls.length, 1)
    assert.ok(html.includes('已复制 Prompt'))

    await ctrl.launchOptimizationChat('task:PROJ-22')
    assert.equal(launchCalls.length, 1)
    assert.ok(html.includes('antigravity'))

    launchShouldFail = true
    await ctrl.launchOptimizationChat('task:PROJ-22')
    assert.ok(html.includes('复制优化 Prompt'), 'failure fallback must guide user to copy prompt')

    // Verify overflow-x: clip preserved in panel/styles.css
    const cssPath = fileURLToPath(new URL('../panel/styles.css', import.meta.url))
    const css = await fs.readFile(cssPath, 'utf8')
    assert.match(css, /overflow-x:\s*clip/)

    ctrl.dispose()
  })

  test('BUG-23 AC-03: renders N/A for null/undefined cacheHitRate without coercion bugs and never labels 0% or null cacheHitRate as healthy continuous hits', async () => {
    const singleTurnHealthy: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-23-NULL',
      taskKey: 'PROJ-23-NULL',
      title: '单轮冷启动无缓存数据',
      status: 'working',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-23-null',
      itemNumber: 231,
      relayChain: [],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 1_000,
      tokenBadge: {
        pipelineKey: 'task:PROJ-23-NULL',
        tone: 'healthy',
        llmCalls: 1,
        totalInputTokens: 18_000,
        totalOutputTokens: 500,
        peakContextTokens: 18_000,
        over200kCalls: 0,
        cacheHitRate: undefined as unknown as null,
        spikeCount: 0,
        isEstimated: false,
        alerts: []
      }
    }

    const highCallsNullCacheWarning: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-23-WARN-NULL',
      taskKey: 'PROJ-23-WARN-NULL',
      title: '多轮估算无缓存高呼叫告警',
      status: 'working',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-23-warn',
      itemNumber: 232,
      relayChain: [],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 2_000,
      tokenBadge: {
        pipelineKey: 'task:PROJ-23-WARN-NULL',
        tone: 'warning',
        llmCalls: 24,
        totalInputTokens: 90_000,
        totalOutputTokens: 4_000,
        peakContextTokens: 32_000,
        over200kCalls: 0,
        cacheHitRate: null,
        spikeCount: 0,
        isEstimated: true,
        alerts: ['high_calls']
      }
    }

    const zeroCacheMultiTurn: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-23-ZERO',
      taskKey: 'PROJ-23-ZERO',
      title: '多轮真实 0% 缓存命中',
      status: 'working',
      currentBotId: 'bot-qa',
      currentBotName: 'qa-bot',
      currentChatId: 'chat-23-zero',
      itemNumber: 233,
      relayChain: [],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 3_000,
      tokenBadge: {
        pipelineKey: 'task:PROJ-23-ZERO',
        tone: 'warning',
        llmCalls: 3,
        totalInputTokens: 9_000,
        totalOutputTokens: 600,
        peakContextTokens: 3_500,
        over200kCalls: 0,
        cacheHitRate: 0,
        spikeCount: 0,
        isEstimated: false,
        alerts: ['low_cache']
      }
    }

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [],
            activePipelines: [singleTurnHealthy, highCallsNullCacheWarning, zeroCacheMultiTurn],
            completedPipelines: []
          }),
        'inbox.getTokenDiagnosis': (rawInput) => {
          const input = rawInput as { pipelineKey: string }
          if (input.pipelineKey === 'task:PROJ-23-NULL') {
            return {
              pipelineKey: 'task:PROJ-23-NULL',
              taskKey: 'PROJ-23-NULL',
              title: '单轮冷启动无缓存数据',
              badge: { ...singleTurnHealthy.tokenBadge!, cacheHitRate: null },
              sources: ['Claude Code'],
              cacheHitCount: 0,
              totalSessionsCount: 1,
              degradedNodes: [],
              nodeCallsBreakdown: [{ nodeLabel: 'dev-bot', llmCalls: 1 }],
              cacheBreakpoints: [],
              spikes: [],
              nodeModels: [],
              optimizationPrompt: 'Prompt Cache 命中率: N/A'
            }
          }
          return {
            pipelineKey: 'task:PROJ-23-ZERO',
            taskKey: 'PROJ-23-ZERO',
            title: '多轮真实 0% 缓存命中',
            badge: zeroCacheMultiTurn.tokenBadge!,
            sources: ['Claude Code'],
            cacheHitCount: 0,
            totalSessionsCount: 1,
            degradedNodes: [],
            nodeCallsBreakdown: [{ nodeLabel: 'qa-bot', llmCalls: 3 }],
            cacheBreakpoints: [],
            spikes: [],
            nodeModels: [],
            optimizationPrompt: 'Prompt Cache 命中率: 0%'
          }
        }
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // Micro-badge checks: no "undefined% 缓存", no "null% 缓存"
    assert.equal(html.includes('undefined%'), false, 'undefined cacheHitRate must never render undefined%')
    assert.equal(html.includes('null%'), false, 'null cacheHitRate must never render null%')
    assert.ok(html.includes('🟢 1 呼 · 健康'))
    assert.ok(html.includes('🟠 24 呼 · 1 项关注'))
    assert.ok(html.includes('🟠 3 呼 · 0% 缓存'))

    // Drawer 1: null cacheHitRate -> folds into healthy summary bar as 缓存 N/A, expands to >N/A< and NEVER "缓存连续命中良好"
    await ctrl.toggleTokenDrawer('active:task:PROJ-23-NULL', 'task:PROJ-23-NULL')
    await flushMicrotasks()
    assert.ok(html.includes('缓存 N/A'))
    ctrl.toggleHealthyMetrics('active:task:PROJ-23-NULL')
    assert.ok(html.includes('>N/A<'))
    assert.equal(html.includes('缓存连续命中良好'), false, 'null cacheHitRate must not claim healthy cache hits')
    await ctrl.toggleTokenDrawer('active:task:PROJ-23-NULL', 'task:PROJ-23-NULL')

    // Drawer 2: 0% cacheHitRate with 0 breakpoints -> renders 0% and NEVER "缓存连续命中良好"
    await ctrl.toggleTokenDrawer('active:task:PROJ-23-ZERO', 'task:PROJ-23-ZERO')
    await flushMicrotasks()
    assert.ok(html.includes('>0%<'))
    assert.equal(html.includes('缓存连续命中良好'), false, '0% cacheHitRate must never claim 缓存连续命中良好')

    ctrl.dispose()
  })

  test('BUG-24 AC-01: invalidates and reloads token diagnosis drawer when snapshot badge refreshes from 0 to 4 calls (open or closed) without losing approval drafts', async () => {
    const NOW = 1_710_000_100_000
    let diagnosisCalls = 0
    let serverCallsCount = 0

    const makeBadge = (calls: number): NonNullable<ActivePipelineItem['tokenBadge']> =>
      calls <= 0
        ? {
            pipelineKey: 'task:PROJ-24',
            tone: 'unavailable',
            llmCalls: 0,
            totalInputTokens: 0,
            totalOutputTokens: 0,
            peakContextTokens: 0,
            over200kCalls: 0,
            cacheHitRate: null,
            spikeCount: 0,
            isEstimated: false,
            alerts: []
          }
        : {
            pipelineKey: 'task:PROJ-24',
            tone: 'healthy',
            llmCalls: calls,
            totalInputTokens: calls * 25_000,
            totalOutputTokens: calls * 400,
            peakContextTokens: 25_000,
            over200kCalls: 0,
            cacheHitRate: 87,
            spikeCount: 0,
            isEstimated: false,
            alerts: []
          }

    const approvalItem = makeItem({
      uid: 'uid-draft-24',
      number: 24,
      title: '[PROJ-24-APPROVAL] 待批复事项草稿保持验证'
    })

    const makeHomeActivePipe = (calls: number): ActivePipelineItem => ({
      pipelineKey: 'task:PROJ-24',
      taskKey: 'PROJ-24',
      title: 'Home Chat 执行中卡片',
      status: 'in_progress',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'sess-home-24',
      itemNumber: 42,
      relayChain: [],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 10_000,
      tokenBadge: makeBadge(calls)
    })

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [approvalItem],
            activePipelines: [makeHomeActivePipe(serverCallsCount)],
            completedPipelines: []
          }),
        'inbox.getTokenDiagnosis': () => {
          diagnosisCalls++
          const badge = makeBadge(serverCallsCount)
          return {
            pipelineKey: 'task:PROJ-24',
            taskKey: 'PROJ-24',
            title: 'Home Chat 执行中卡片',
            badge,
            sources: serverCallsCount > 0 ? ['Antigravity'] : [],
            cacheHitCount: 0,
            totalSessionsCount: 1,
            degradedNodes:
              serverCallsCount === 0
                ? ['dev-bot: 该 Home 时间窗内无匹配的模型调用步骤']
                : [],
            nodeCallsBreakdown:
              serverCallsCount > 0 ? [{ nodeLabel: 'dev-bot', llmCalls: serverCallsCount }] : [],
            cacheBreakpoints: [],
            spikes: [],
            nodeModels: [],
            optimizationPrompt: `LLM 呼叫总次数: ${serverCallsCount} 次`
          }
        }
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // User selects option and writes custom draft on approval item
    ctrl.toggleMultiOption('uid-draft-24', 0, 'Approve', true)
    ctrl.setDraft('uid-draft-24', '确认按统一时间窗方案执行')

    // 1. User opens drawer initially when 0 calls were matched -> caches 0-call detail
    await ctrl.toggleTokenDrawer('active:task:PROJ-24', 'task:PROJ-24')
    await flushMicrotasks()
    assert.equal(diagnosisCalls, 1)
    assert.ok(html.includes('该 Home 时间窗内无匹配的模型调用步骤'))

    // 2. Live poll pushes updated snapshot with badge = "4 呼 · 87% 缓存" while drawer is OPEN
    serverCallsCount = 4
    bridge.emit(
      'inbox.updated',
      makeSnapshot({
        items: [approvalItem],
        activePipelines: [makeHomeActivePipe(4)],
        completedPipelines: []
      })
    )
    await flushMicrotasks()
    await flushMicrotasks()

    assert.equal(
      diagnosisCalls,
      2,
      'open drawer must automatically re-fetch diagnosis when snapshot badge advances from 0 to 4 calls'
    )
    assert.ok(html.includes('🟢 4 呼 · 87% 缓存'))
    assert.ok(html.includes('5 项指标正常'), 'healthy 4-call chain folds into 5-item summary bar by default')
    ctrl.toggleHealthyMetrics('active:task:PROJ-24')
    assert.ok(
      html.includes('整链共 4 次 · 单节点峰值 4 次（dev-bot）') ||
        html.includes('4 次（健康 &lt;20）') ||
        html.includes('4 次（健康 <20）')
    )
    assert.equal(
      html.includes('该 Home 时间窗内无匹配的模型调用步骤'),
      false,
      'stale 0-call degraded banner must be replaced immediately'
    )
    // Approval draft and selected option MUST remain 100% intact
    assert.ok(html.includes('确认按统一时间窗方案执行'))
    assert.equal(ctrl.canSubmitUid('uid-draft-24'), true)

    // 3. User closes drawer, then another poll advances badge from 4 calls to 6 calls, then user re-opens drawer
    await ctrl.toggleTokenDrawer('active:task:PROJ-24', 'task:PROJ-24')
    await flushMicrotasks()

    serverCallsCount = 6
    bridge.emit(
      'inbox.updated',
      makeSnapshot({
        items: [approvalItem],
        activePipelines: [makeHomeActivePipe(6)],
        completedPipelines: []
      })
    )
    await flushMicrotasks()

    // While closed, it must invalidate stale 4-call cache without eagerly fetching until re-opened
    assert.equal(diagnosisCalls, 2, 'closed drawer invalidates cache lazily without polling RPC')

    await ctrl.toggleTokenDrawer('active:task:PROJ-24', 'task:PROJ-24')
    await flushMicrotasks()
    assert.equal(diagnosisCalls, 3, 're-opening drawer after badge change must fetch fresh 6-call detail')
    assert.ok(html.includes('🟢 6 呼 · 87% 缓存'))
    assert.ok(html.includes('dev-bot (6 次)'))
    assert.ok(html.includes('确认按统一时间窗方案执行'))

    ctrl.dispose()
  })

  test('REQ-25 AC-01, AC-02 & AC-04: renders per-node >200k red highlight breakdown with XSS escaping, single-node peak call format (including 0-call & cold-start fallbacks), and warm-turn + TTL vs hot-break cache summary', async () => {
    const NOW = 1_710_200_000_000

    const richPipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-25-UI-RICH',
      taskKey: 'PROJ-25-UI-RICH',
      title: 'v0.6.3 模块 1/2/3 全景渲染验证',
      status: 'working',
      currentBotId: 'bot-dev',
      currentBotName: 'Developer',
      currentChatId: 'chat-r25-rich',
      itemNumber: 251,
      relayChain: [],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 5_000,
      tokenBadge: {
        pipelineKey: 'task:PROJ-25-UI-RICH',
        tone: 'danger',
        llmCalls: 67,
        peakNodeCalls: 35,
        peakNodeLabel: '体验官',
        callAlertTone: 'healthy',
        totalInputTokens: 1_240_000,
        totalOutputTokens: 28_000,
        peakContextTokens: 218_400,
        over200kCalls: 2,
        cacheHitRate: 84.5,
        overallCacheHitRate: 61.2,
        warmLlmCalls: 64,
        ttlCacheDropCount: 2,
        hotCacheBreakCount: 1,
        spikeCount: 0,
        isEstimated: false,
        alerts: ['over_200k', 'low_cache']
      }
    }

    const coldPipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-25-UI-COLD',
      taskKey: 'PROJ-25-UI-COLD',
      title: '全单呼冷启动与 0 呼边界验证',
      status: 'working',
      currentBotId: 'bot-pm',
      currentBotName: '项目经理',
      currentChatId: 'chat-r25-cold',
      itemNumber: 252,
      relayChain: [],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 3_000,
      tokenBadge: {
        pipelineKey: 'task:PROJ-25-UI-COLD',
        tone: 'healthy',
        llmCalls: 2,
        peakNodeCalls: 1,
        peakNodeLabel: '项目经理',
        callAlertTone: 'healthy',
        totalInputTokens: 38_000,
        totalOutputTokens: 900,
        peakContextTokens: 20_000,
        over200kCalls: 0,
        cacheHitRate: null,
        overallCacheHitRate: 0,
        warmLlmCalls: 0,
        ttlCacheDropCount: 0,
        hotCacheBreakCount: 0,
        spikeCount: 0,
        isEstimated: false,
        alerts: []
      }
    }

    const zeroCallPipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-25-UI-ZERO',
      taskKey: 'PROJ-25-UI-ZERO',
      title: '零呼叫空节点回退验证',
      status: 'waiting',
      currentBotId: 'bot-pm',
      currentBotName: '项目经理',
      currentChatId: 'chat-r25-zero',
      itemNumber: 253,
      relayChain: [],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 1_000,
      tokenBadge: {
        pipelineKey: 'task:PROJ-25-UI-ZERO',
        tone: 'unavailable',
        llmCalls: 0,
        peakNodeCalls: 0,
        peakNodeLabel: null,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        peakContextTokens: 0,
        over200kCalls: 0,
        cacheHitRate: null,
        spikeCount: 0,
        isEstimated: false,
        alerts: []
      }
    }

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [],
            activePipelines: [richPipe, coldPipe, zeroCallPipe],
            completedPipelines: []
          }),
        'inbox.getTokenDiagnosis': (rawInput) => {
          const { pipelineKey } = rawInput as { pipelineKey: string }
          if (pipelineKey === 'task:PROJ-25-UI-RICH') {
            return {
              pipelineKey,
              taskKey: 'PROJ-25-UI-RICH',
              title: richPipe.title,
              badge: richPipe.tokenBadge!,
              sources: ['Antigravity', 'Claude Code'],
              cacheHitCount: 1,
              totalSessionsCount: 3,
              degradedNodes: [],
              nodeOver200kBreakdown: [
                {
                  nodeLabel: 'Developer · Worker <img src=x onerror=alert(1)>',
                  over200kCalls: 2,
                  peakContextTokens: 218_400,
                  isOver200k: true,
                  isEstimated: false
                },
                {
                  nodeLabel: 'Developer',
                  over200kCalls: 0,
                  peakContextTokens: 51_000,
                  isOver200k: false,
                  isEstimated: false
                },
                {
                  nodeLabel: '项目经理',
                  over200kCalls: 0,
                  peakContextTokens: 35_300,
                  isOver200k: false,
                  isEstimated: false
                }
              ],
              nodeCallsBreakdown: [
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
                  llmCalls: 20,
                  peakSessionCalls: 20,
                  baselineLimit: 25,
                  isExperiential: false,
                  tone: 'healthy'
                },
                {
                  nodeLabel: 'Developer · Worker <img src=x onerror=alert(1)>',
                  llmCalls: 12,
                  peakSessionCalls: 12,
                  baselineLimit: 25,
                  isExperiential: false,
                  tone: 'healthy'
                }
              ],
              cacheBreakpoints: [
                {
                  nodeLabel: 'Developer',
                  stepLabel: 'Step #4',
                  prevHitRatePct: 91,
                  currHitRatePct: 12,
                  coldInputTokens: 28_000,
                  pauseSeconds: 35,
                  category: 'hot_prefix_break',
                  deltaMs: 35_000,
                  reason: '热执行前缀击穿：间隔 35s (<=5m) 内缓存骤降'
                },
                {
                  nodeLabel: '体验官',
                  stepLabel: 'Step #12',
                  prevHitRatePct: 88,
                  currHitRatePct: 0,
                  coldInputTokens: 34_000,
                  pauseSeconds: 420,
                  category: 'ttl_expired',
                  deltaMs: 420_000,
                  reason: 'TTL 自然过期：停顿 7m0s 超出 5 分钟缓存存活窗口'
                }
              ],
              spikes: [],
              nodeModels: [],
              optimizationPrompt: '# Prompt'
            }
          }
          if (pipelineKey === 'task:PROJ-25-UI-COLD') {
            return {
              pipelineKey,
              taskKey: 'PROJ-25-UI-COLD',
              title: coldPipe.title,
              badge: coldPipe.tokenBadge!,
              sources: ['Claude Code'],
              cacheHitCount: 0,
              totalSessionsCount: 2,
              degradedNodes: [],
              nodeOver200kBreakdown: [
                {
                  nodeLabel: '项目经理',
                  over200kCalls: 0,
                  peakContextTokens: 20_000,
                  isOver200k: false,
                  isEstimated: false
                }
              ],
              nodeCallsBreakdown: [
                {
                  nodeLabel: '项目经理',
                  llmCalls: 1,
                  peakSessionCalls: 1,
                  baselineLimit: 25,
                  isExperiential: false,
                  tone: 'healthy'
                },
                {
                  nodeLabel: 'Developer',
                  llmCalls: 1,
                  peakSessionCalls: 1,
                  baselineLimit: 25,
                  isExperiential: false,
                  tone: 'healthy'
                }
              ],
              cacheBreakpoints: [],
              spikes: [],
              nodeModels: [],
              optimizationPrompt: '# Cold Prompt'
            }
          }
          return {
            pipelineKey,
            taskKey: 'PROJ-25-UI-ZERO',
            title: zeroCallPipe.title,
            badge: zeroCallPipe.tokenBadge!,
            sources: [],
            cacheHitCount: 0,
            totalSessionsCount: 0,
            degradedNodes: [],
            nodeOver200kBreakdown: [],
            nodeCallsBreakdown: [],
            cacheBreakpoints: [],
            spikes: [],
            nodeModels: [],
            optimizationPrompt: '# Zero Prompt'
          }
        }
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // 1. Open rich drawer: verify AC-04 per-node >200k red highlight + XSS safety, AC-01 peak format & explainer, AC-02 warm rate + raw rate + TTL/hot split
    await ctrl.toggleTokenDrawer('active:task:PROJ-25-UI-RICH', 'task:PROJ-25-UI-RICH')
    await flushMicrotasks()

    assert.equal(html.includes('<img src=x'), false, 'nodeLabel in >200k breakdown must be HTML-escaped against XSS')
    assert.ok(html.includes('is-over200k'), 'exceeded >200k node must carry explicit red highlight CSS class')
    assert.ok(
      html.includes('Developer · Worker &lt;img src=x onerror=alert(1)&gt; (2 次 🔴 · 峰值 218.4k)'),
      'exceeded node must display >200k count, red marker, and peak tokens'
    )
    assert.ok(html.includes('Developer (0 次 · 峰值 51.0k)'), 'non-exceeded node must list 0 count and its peak tokens')
    assert.ok(html.includes('项目经理 (0 次 · 峰值 35.3k)'), 'all non-exceeded nodes must list their peak tokens')

    // llmCalls is healthy on PROJ-25-UI-RICH (experiential 35 <= 40), so expand healthy fold to inspect Module 2 details
    ctrl.toggleHealthyMetrics('active:task:PROJ-25-UI-RICH')
    assert.ok(html.includes('整链共 67 次 · 单节点峰值 35 次（体验官）'), 'Module 2 must format total calls and single-node peak with node label')
    assert.ok(html.includes('跨站拆棒重在控制单会话步数而非限制整链总步数'), 'Module 2 sub/tooltip must explain per-session baseline rationale')

    ctrl.toggleMetricExplainer('active:task:PROJ-25-UI-RICH', 'llmCalls')
    assert.ok(html.includes('40 次'), 'llmCalls explainer must mention experiential <=40 relaxed baseline')
    assert.ok(html.includes('25 次'), 'llmCalls explainer must mention regular <=25 baseline')

    assert.ok(html.includes('84.5%'), 'Module 3 must show warm-turn cache hit rate')
    assert.ok(html.includes('61.2%'), 'Module 3 sub must preserve overall raw cache hit rate including cold start')
    assert.ok(html.includes('TTL 自然过期 2 次'), 'Module 3 must show TTL natural expiry count')
    assert.ok(html.includes('热执行前缀击穿 1 次'), 'Module 3 must show hot prefix break count')

    // 2. Open all-single-call cold-start drawer: healthy summary bar shows 首轮冷启动, expanding shows "首轮冷启动（无热轮次）"
    await ctrl.toggleTokenDrawer('active:task:PROJ-25-UI-COLD', 'task:PROJ-25-UI-COLD')
    await flushMicrotasks()
    assert.ok(html.includes('首轮冷启动'))
    ctrl.toggleHealthyMetrics('active:task:PROJ-25-UI-COLD')
    assert.ok(html.includes('首轮冷启动（无热轮次）'), 'all-single-call chain must render 首轮冷启动（无热轮次）')

    // 3. Open 0-call empty drawer: expand healthy metrics to verify graceful fallback without empty parentheses
    await ctrl.toggleTokenDrawer('active:task:PROJ-25-UI-ZERO', 'task:PROJ-25-UI-ZERO')
    await flushMicrotasks()
    ctrl.toggleHealthyMetrics('active:task:PROJ-25-UI-ZERO')
    assert.ok(html.includes('整链共 0 次 · 单节点峰值 0 次（暂无活跃节点）'), '0-call chain must gracefully render fallback peak node text')

    ctrl.dispose()
  })

  test('REQ-25 Round 1 (B-01 & S-02): end-to-end diagnosePipeline -> createPanelController integration keeps R1(15)+R2(15) Developer + 35 体验官 healthy without false 🟠, flags real R1(28)+R2(10) exceedance, protects legacy snapshots, and eliminates unescaped < in metric-sub', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-inbox-r25-e2e-'))
    try {
      const orcaDataDir = path.join(tmpRoot, 'orca')
      const claudeProjDir = path.join(tmpRoot, 'claude', 'proj')
      const codexDir = path.join(tmpRoot, 'codex')
      await fs.mkdir(orcaDataDir, { recursive: true })
      await fs.mkdir(claudeProjDir, { recursive: true })
      await fs.mkdir(codexDir, { recursive: true })

      const db = new DatabaseSync(path.join(orcaDataDir, 'agent-session-domain.db'))
      db.exec(
        'CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT NOT NULL); CREATE TABLE journal_items (id INTEGER PRIMARY KEY, session_id TEXT, kind TEXT, created_at TEXT, item_json TEXT);'
      )
      const writeSession = async (sid: string, cid: string, calls: number) => {
        const lines = Array.from({ length: calls }, (_, idx) =>
          JSON.stringify({
            timestamp: new Date(1_766_500_000_000 + idx * 8_000).toISOString(),
            message: {
              id: `m-${cid}-${idx}`,
              model: 'claude-sonnet-4-6',
              usage: {
                input_tokens: idx === 0 ? 20_000 : 2_000,
                cache_read_input_tokens: idx === 0 ? 0 : 20_000,
                output_tokens: 100
              }
            }
          })
        )
        await fs.writeFile(path.join(claudeProjDir, `${cid}.jsonl`), lines.join('\n'), 'utf8')
        db.prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)').run(
          sid,
          cid,
          JSON.stringify({
            provider: 'claude',
            adoptedNativeId: cid,
            lastTurn: { state: 'settled' }
          })
        )
      }

      await writeSession('s-dev-r1-15', 'ffffffff-2501-4000-8000-000000000001', 15)
      await writeSession('s-exp-35', 'ffffffff-2501-4000-8000-000000000002', 35)
      await writeSession('s-dev-r2-15', 'ffffffff-2501-4000-8000-000000000003', 15)
      await writeSession('s-dev-r1-28', 'ffffffff-2501-4000-8000-000000000004', 28)
      await writeSession('s-dev-r2-10', 'ffffffff-2501-4000-8000-000000000005', 10)
      db.close()

      const engine = createTokenDiagnosticsEngine({
        sources: {
          orcaDataDir,
          claudeProjectsDir: path.join(tmpRoot, 'claude'),
          codexSessionsDir: codexDir
        }
      })

      const makeRelayNode = (id: string, name: string, chatId: string, round: number): RelayNode => ({
        nodeId: id,
        roleKind: 'bot',
        botId: `bot-${name}`,
        displayName: name,
        visualState: 'completed',
        round,
        chatId,
        chatAvailable: true,
        handedOffAt: null,
        handoffSummary: null,
        links: []
      })

      // Real diagnosePipeline output #1: Healthy R1(15) + R2(15) Developer + 35 体验官 (ZERO hand-crafted detail mock!)
      const healthyDetail = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-E2E-HEALTHY',
        taskKey: 'PROJ-25-E2E-HEALTHY',
        title: '真实产物联调：健康多轮合并',
        isCompleted: true,
        updatedAt: 1_766_500_500_000,
        workerPods: [],
        relayChain: [
          makeRelayNode('n1', 'Developer', 's-dev-r1-15', 1),
          makeRelayNode('n2', '体验官', 's-exp-35', 1),
          makeRelayNode('n3', 'Developer', 's-dev-r2-15', 2)
        ]
      })

      // Real diagnosePipeline output #2: True single-session exceedance R1(28) + R2(10) Developer
      const warnDetail = await engine.diagnosePipeline({
        pipelineKey: 'task:PROJ-25-E2E-WARN',
        taskKey: 'PROJ-25-E2E-WARN',
        title: '真实产物联调：单会话真超限',
        isCompleted: true,
        updatedAt: 1_766_500_500_000,
        workerPods: [],
        relayChain: [
          makeRelayNode('w1', 'Developer', 's-dev-r1-28', 1),
          makeRelayNode('w2', 'Developer', 's-dev-r2-10', 2)
        ]
      })

      // Legacy historical snapshot without peakNodeCalls / callAlertTone / peakSessionCalls / tone
      const legacyBadge = {
        pipelineKey: 'task:PROJ-25-LEGACY',
        tone: 'healthy' as const,
        llmCalls: 36,
        totalInputTokens: 120_000,
        totalOutputTokens: 3_000,
        peakContextTokens: 40_000,
        over200kCalls: 0,
        cacheHitRate: 88,
        spikeCount: 0,
        isEstimated: false,
        alerts: []
      }
      const legacyDetail = {
        pipelineKey: 'task:PROJ-25-LEGACY',
        taskKey: 'PROJ-25-LEGACY',
        title: '极旧快照回退无误报验证',
        badge: legacyBadge,
        sources: ['Claude Code'],
        cacheHitCount: 0,
        totalSessionsCount: 3,
        degradedNodes: [],
        nodeCallsBreakdown: [
          { nodeLabel: 'Developer', llmCalls: 30 },
          { nodeLabel: 'QA', llmCalls: 6 }
        ],
        cacheBreakpoints: [],
        spikes: [],
        nodeModels: [],
        optimizationPrompt: '# Legacy'
      }

      const makeActive = (pKey: string, title: string, badge: ActivePipelineItem['tokenBadge']): ActivePipelineItem => ({
        pipelineKey: pKey,
        taskKey: pKey.replace('task:', ''),
        title,
        status: 'working',
        currentBotId: 'bot-dev',
        currentBotName: 'Developer',
        currentChatId: 's-dev-r2-15',
        itemNumber: 1,
        relayChain: [],
        workerPods: [],
        waitingNote: null,
        externalLinks: [],
        updatedAt: 1_766_500_500_000,
        tokenBadge: badge
      })

      const bridge = createFakeFrameBridge({
        requests: {
          'inbox.getState': () =>
            makeSnapshot({
              items: [],
              activePipelines: [
                makeActive('task:PROJ-25-E2E-HEALTHY', healthyDetail.title, healthyDetail.badge),
                makeActive('task:PROJ-25-E2E-WARN', warnDetail.title, warnDetail.badge),
                makeActive('task:PROJ-25-LEGACY', legacyDetail.title, legacyBadge)
              ],
              completedPipelines: []
            }),
          'inbox.getTokenDiagnosis': (rawInput) => {
            const { pipelineKey } = rawInput as { pipelineKey: string }
            if (pipelineKey === 'task:PROJ-25-E2E-HEALTHY') return healthyDetail
            if (pipelineKey === 'task:PROJ-25-E2E-WARN') return warnDetail
            return legacyDetail
          }
        }
      })

      let html = ''
      const ctrl = createPanelController({
        orcaApi: bridge.orcaApi,
        now: () => 1_766_500_500_000,
        onRender: (next) => {
          html = next
        }
      })
      await ctrl.init()
      await flushMicrotasks()

      const extractOpenDrawerHtml = (fullHtml: string): string => {
        const start = fullHtml.indexOf('<section class="token-diag-drawer')
        assert.ok(start >= 0, 'token diagnosis drawer must be rendered')
        const end = fullHtml.indexOf('</section>', start)
        return fullHtml.slice(start, end + '</section>'.length)
      }

      // Case 1: Healthy merged Developer (15+15=30) + 体验官 (35) -> defaults to 5-healthy folded summary bar, expands cleanly
      await ctrl.toggleTokenDrawer('active:task:PROJ-25-E2E-HEALTHY', 'task:PROJ-25-E2E-HEALTHY')
      await flushMicrotasks()
      assert.ok(extractOpenDrawerHtml(html).includes('5 项指标正常'), 'All-green chain folds into 5-item healthy summary bar by default')
      ctrl.toggleHealthyMetrics('active:task:PROJ-25-E2E-HEALTHY')
      const healthyDrawerHtml = extractOpenDrawerHtml(html)

      assert.equal(healthyDetail.badge.alerts.includes('high_calls'), false)
      assert.equal(healthyDrawerHtml.includes('tone-warning'), false, 'Healthy chain must have zero tone-warning box')
      assert.equal(healthyDrawerHtml.includes('tone-danger'), false, 'Healthy chain must have zero tone-danger box')
      assert.ok(healthyDrawerHtml.includes('整链共 65 次 · 单节点峰值 35 次（体验官）'))
      assert.ok(
        healthyDrawerHtml.includes('Developer (30 次 · 单会话峰值 15 次)'),
        'Merged healthy Developer must show total calls + single-session peak without 🟠'
      )
      assert.equal(
        healthyDrawerHtml.includes('Developer (30 次 🟠)'),
        false,
        'Healthy R1(15)+R2(15) Developer must NEVER be flagged 🟠'
      )
      assert.equal(healthyDrawerHtml.includes('🟠'), false, 'Healthy chain drawer must contain zero 🟠 warning icons')
      assert.ok(
        healthyDetail.optimizationPrompt.includes('单会话峰值 15 次'),
        'Prompt must also clarify merged node single-session peak'
      )

      // S-02: Zero raw unescaped "<" inside any .metric-sub inner content
      const metricSubs = Array.from(
        healthyDrawerHtml.matchAll(/<div class="metric-sub">([\s\S]*?)<\/div>/g)
      ).map((m) => m[1])
      assert.ok(metricSubs.length === 5)
      for (const subInner of metricSubs) {
        assert.equal(
          subInner.includes('<'),
          false,
          `S-02: .metric-sub innerHTML must never contain raw unescaped '<': ${subInner}`
        )
      }

      // Case 2: True single-session exceedance R1(28) + R2(10) Developer
      await ctrl.toggleTokenDrawer('active:task:PROJ-25-E2E-HEALTHY', 'task:PROJ-25-E2E-HEALTHY')
      await ctrl.toggleTokenDrawer('active:task:PROJ-25-E2E-WARN', 'task:PROJ-25-E2E-WARN')
      await flushMicrotasks()
      const warnDrawerHtml = extractOpenDrawerHtml(html)

      assert.ok(warnDetail.badge.alerts.includes('high_calls'))
      assert.ok(warnDrawerHtml.includes('tone-warning'), 'True single-session exceedance (28 > 25) must render tone-warning')
      assert.ok(
        warnDrawerHtml.includes('Developer (38 次 · 单会话峰值 28 次 🟠)'),
        'Exceeded merged Developer must show total 38, single-session peak 28, and 🟠'
      )

      // Case 3: Legacy snapshot lacking peakNodeCalls / peakSessionCalls / tone must stay healthy without false warning
      await ctrl.toggleTokenDrawer('active:task:PROJ-25-E2E-WARN', 'task:PROJ-25-E2E-WARN')
      await ctrl.toggleTokenDrawer('active:task:PROJ-25-LEGACY', 'task:PROJ-25-LEGACY')
      await flushMicrotasks()
      const legacyDrawerHtml = extractOpenDrawerHtml(html)

      assert.equal(
        legacyDrawerHtml.includes('tone-warning'),
        false,
        'Legacy historical snapshot without single-session peak evidence must NOT be tainted tone-warning'
      )
      assert.equal(legacyDrawerHtml.includes('🟠'), false, 'Legacy historical snapshot must NOT fabricate 🟠 on merged total')

      ctrl.dispose()
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('ORCA-26 AC-02 & AC-03: panel retries transient non-JSON getState errors with bounded backoff, deduplicates concurrent tab-resume fetches, preserves existing snapshot & drafts on transient failures, and shows friendly Chinese message when cold-start retries exhaust', async () => {
    // 1. Cold-start transient `answered with a non-JSON value` recovers automatically via bounded backoff
    let coldAttempts = 0
    const recoveredSnap = makeSnapshot({
      items: [makeItem({ uid: 'item-orca-26', number: 26, title: '[PROJ-26] 页签切换恢复验证' })]
    })
    const recoveringBridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () => {
          coldAttempts++
          if (coldAttempts <= 2) {
            throw hostError('action_failed', 'inbox.getState answered with a non-JSON value')
          }
          return recoveredSnap
        }
      }
    })
    let html1 = ''
    const ctrl1 = createPanelController({
      orcaApi: recoveringBridge.orcaApi,
      now: () => NOW,
      retryDelaysMs: [5, 10, 15],
      onRender: (next) => {
        html1 = next
      }
    } as Parameters<typeof createPanelController>[0])

    await ctrl1.init()
    assert.equal(coldAttempts, 3, 'Should retry transient non-JSON getState and succeed on 3rd attempt')
    assert.equal(html1.includes('收件箱加载失败'), false)
    assert.equal(html1.includes('non-JSON value'), false)
    assert.ok(html1.includes('页签切换恢复验证'))

    // 2. Existing snapshot + user draft must survive transient tab-switch resume & refresh failures without red fatal screen
    ctrl1.selectSingleOptionByIndex('item-orca-26', 0, 1)
    ctrl1.setDraft('item-orca-26', '切换页签后依然保留的审批草稿')

    let resumeMode: 'fail_non_json' | 'fail_unavailable' | 'slow_fail' = 'fail_non_json'
    let resumeGetStateCalls = 0
    const slowHolder: { reject: ((err: unknown) => void) | null } = { reject: null }

    recoveringBridge.orcaApi.plugin.request = async (name: string, input?: unknown) => {
      recoveringBridge.requestCalls.push({ name, input })
      if (name === 'inbox.getBotAvatars') {
        return { avatars: {} }
      }
      if (name === 'inbox.getState') {
        resumeGetStateCalls++
        if (resumeMode === 'slow_fail') {
          return await new Promise((_resolve, reject) => {
            slowHolder.reject = reject
          })
        }
        if (resumeMode === 'fail_unavailable') {
          throw hostError('unavailable', 'worker exited before responding')
        }
        throw hostError('action_failed', 'inbox.getState answered with a non-JSON value')
      }
      if (name === 'inbox.refresh') {
        throw hostError('action_failed', 'inbox.refresh answered with a non-JSON value')
      }
      throw hostError('unknown_method', name)
    }

    const ctrlWithResume = ctrl1 as typeof ctrl1 & { resume?: () => Promise<void> }
    assert.equal(typeof ctrlWithResume.resume, 'function', 'Controller must expose resume() for tab visibility recovery')

    await ctrlWithResume.resume!()
    assert.equal(html1.includes('收件箱加载失败'), false, 'Tab switch failure with existing snapshot must NOT show fatal load error')
    assert.equal(html1.includes('non-JSON value'), false, 'Raw bridge non-JSON error string must never leak to UI')
    assert.ok(html1.includes('页签切换恢复验证'), 'Existing inbox cards must remain rendered')
    assert.equal(ctrl1.getState().draftsByUid['item-orca-26'], '切换页签后依然保留的审批草稿')
    assert.deepEqual(ctrl1.getState().selectionsByUid['item-orca-26']?.[0], ['暂缓发布'])

    // Transient worker restart (`unavailable`) on tab resume must ALSO keep existing snapshot instead of wiping screen with permission callout
    resumeMode = 'fail_unavailable'
    await ctrlWithResume.resume!()
    assert.equal(html1.includes('权限未就绪或环境受限'), false)
    assert.ok(html1.includes('页签切换恢复验证'))
    assert.equal(ctrl1.getState().draftsByUid['item-orca-26'], '切换页签后依然保留的审批草稿')

    // Manual refresh hitting non-JSON error also keeps snapshot & translates raw internal error string
    await ctrl1.refresh()
    assert.equal(html1.includes('收件箱加载失败'), false)
    assert.equal(html1.includes('answered with a non-JSON value'), false)
    assert.ok(html1.includes('页签切换恢复验证'))

    // 3. Single-flight deduplication & stale failure drop when `inbox.updated` arrives mid-flight
    resumeMode = 'slow_fail'
    const beforeCalls = resumeGetStateCalls
    const pA = ctrlWithResume.resume!()
    const pB = ctrlWithResume.resume!()
    const pC = ctrlWithResume.resume!()
    assert.equal(resumeGetStateCalls - beforeCalls, 1, 'Concurrent tab-resume triggers must share a single in-flight getState')

    // Deliver fresh snapshot via inbox.updated BEFORE the slow getState rejects
    recoveringBridge.emit('inbox.updated', makeSnapshot({
      items: [makeItem({ uid: 'item-orca-26', number: 26, title: '[PROJ-26] 广播已推进的最新标题' })]
    }))
    assert.ok(slowHolder.reject)
    slowHolder.reject(hostError('action_failed', 'inbox.getState answered with a non-JSON value'))
    await Promise.all([pA, pB, pC])

    assert.ok(html1.includes('广播已推进的最新标题'))
    assert.equal(ctrl1.getState().loadError, null)
    ctrl1.dispose()

    // 4. Exhausted cold-start retries without prior snapshot stops at bounded count & renders friendly Chinese retry message
    let exhaustedCalls = 0
    const alwaysBadBridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () => {
          exhaustedCalls++
          throw hostError('action_failed', 'inbox.getState answered with a non-JSON value')
        }
      }
    })
    let html2 = ''
    const ctrl2 = createPanelController({
      orcaApi: alwaysBadBridge.orcaApi,
      now: () => NOW,
      retryDelaysMs: [5, 5, 5],
      onRender: (next) => {
        html2 = next
      }
    } as Parameters<typeof createPanelController>[0])

    await ctrl2.init()
    assert.equal(exhaustedCalls, 4, '1 initial attempt + 3 bounded retries = 4 total calls')
    assert.ok(html2.includes('收件箱加载失败'))
    assert.equal(html2.includes('answered with a non-JSON value'), false, 'Exhausted cold-start error must show friendly Chinese prompt instead of raw internal bridge string')
    assert.ok(html2.includes('重试'))
    ctrl2.dispose()

    // 5. End-to-end Worker <-> Host strict z.json() advanced-IPC simulator <-> PanelController tab switch integration
    const assertStrictJsonOverStructuredClone = (name: string, raw: unknown): unknown => {
      const cloned = structuredClone(raw ?? null)
      const check = (v: unknown): boolean => {
        if (v === null || typeof v === 'string' || typeof v === 'boolean') return true
        if (typeof v === 'number') return Number.isFinite(v)
        if (Array.isArray(v)) return v.every(check)
        if (typeof v === 'object') {
          if (Object.getPrototypeOf(v) !== Object.prototype) return false
          return Object.keys(v as Record<string, unknown>).every((k) =>
            check((v as Record<string, unknown>)[k])
          )
        }
        return false
      }
      if (!check(cloned)) {
        throw hostError('action_failed', `${name} answered with a non-JSON value`)
      }
      return cloned
    }

    const e2eRunner: CliRunner = {
      async exec(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return { stdout: JSON.stringify({ ok: true, result: { bots: [{ id: 'bot-qa', name: 'qa-bot' }] } }), stderr: '' }
        }
        if (args[0] === 'orchestration' || args[0] === 'worktree' || (args[0] === 'bot' && args[1] === 'chats')) {
          return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
        }
        if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                items: [
                  {
                    uid: 'e2e-unrec-26',
                    number: 260,
                    title: '[PROJ-260] E2E 页签切换严格 JSON 校验',
                    status: 'needs_you',
                    chat: { id: '00000000-0000-4000-8000-000000000260', kind: 'chat', title: 'QA Gate' },
                    question: {
                      eventId: 'ev-260',
                      decisions: [
                        {
                          question: '是否放行发布？',
                          multi: false,
                          replies: [{ label: '放行' }, { label: '驳回' }]
                        }
                      ]
                    },
                    version: 1,
                    updatedAt: NOW
                  }
                ]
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
                item: { uid: 'e2e-unrec-26', number: 260, status: 'needs_you', version: 1 },
                events: [
                  {
                    id: 'ev-260',
                    kind: 'ask',
                    at: NOW,
                    data: {
                      ask: {
                        context: '回归检查完成。',
                        questions: [
                          {
                            prompt: '是否放行发布？',
                            multi: false,
                            options: [
                              { label: '放行', detail: '合并并打标' },
                              { label: '驳回', detail: '退回修复' }
                            ]
                          }
                        ]
                      }
                    }
                  }
                ]
              }
            }),
            stderr: ''
          }
        }
        return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
      }
    }

    workerModule.setWorkerTestDeps({ cliRunner: e2eRunner, now: () => NOW })
    const host = mockHost()
    const worker = await mountWorker(workerModule, { host })
    try {
      await worker.request('inbox.refresh')
      const e2eBridge = createFakeFrameBridge({
        requests: {
          'inbox.getState': async () =>
            assertStrictJsonOverStructuredClone('inbox.getState', await worker.request('inbox.getState')),
          'inbox.refresh': async () =>
            assertStrictJsonOverStructuredClone('inbox.refresh', await worker.request('inbox.refresh'))
        }
      })
      let e2eHtml = ''
      const e2eCtrl = createPanelController({
        orcaApi: e2eBridge.orcaApi,
        now: () => NOW,
        onRender: (h) => {
          e2eHtml = h
        }
      })
      await e2eCtrl.init()
      await (e2eCtrl as typeof e2eCtrl & { resume: () => Promise<void> }).resume()
      assert.equal(e2eHtml.includes('收件箱加载失败'), false)
      assert.ok(e2eHtml.includes('E2E 页签切换严格 JSON 校验'))
      assert.ok(e2eHtml.includes('合并并打标'))
      e2eCtrl.dispose()
    } finally {
      await worker.deactivate()
      workerModule.deactivate()
      workerModule.setWorkerTestDeps(undefined)
    }
  })

  test('ORCA-27 AC-01..AC-04 & AC-06: Token drawer & top best-practice injector support rule copy, repo switch, launch chat, diff preview modal with dirty-git & limit gates, and preserve approval drafts E2E', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orca27-panel-e2e-'))
    try {
      const repoAlphaDir = path.join(tmpRoot, 'alpha-web')
      const repoBetaDir = path.join(tmpRoot, 'beta-api')
      const orcaDataDir = path.join(tmpRoot, 'orca-data')
      const claudeProjDir = path.join(tmpRoot, 'claude', 'proj-270')
      const codexDir = path.join(tmpRoot, 'codex')
      await fs.mkdir(repoAlphaDir, { recursive: true })
      await fs.mkdir(repoBetaDir, { recursive: true })
      await fs.mkdir(orcaDataDir, { recursive: true })
      await fs.mkdir(claudeProjDir, { recursive: true })
      await fs.mkdir(codexDir, { recursive: true })

      await fs.writeFile(
        path.join(repoBetaDir, 'AGENTS.md'),
        '# AGENTS.md — beta-api\n\n## 1. Context Router\n- src/\n\n## 4. Anti-Patterns & Guardrails\n- [防复发] 既有安全护栏条目 1。\n',
        'utf8'
      )

      const NOW = 1_700_600_000_000
      const claudeNativeId = 'ffffffff-2700-4000-8000-000000000270'
      const db270 = new DatabaseSync(path.join(orcaDataDir, 'agent-session-domain.db'))
      db270.exec(
        'CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, adopted_native_id TEXT, record_json TEXT NOT NULL); CREATE TABLE journal_items (id INTEGER PRIMARY KEY, session_id TEXT, kind TEXT, created_at TEXT, item_json TEXT);'
      )
      const claudeLines270 = Array.from({ length: 28 }, (_, idx) => {
        const cacheRead = idx === 0 ? 0 : idx >= 10 ? 210_000 : 24_000
        const freshIn = idx === 10 ? 45_000 : idx === 0 ? 24_000 : 2_000
        return JSON.stringify({
          timestamp: new Date(NOW - 300_000 + idx * 5_000).toISOString(),
          message: {
            id: `msg-270-${idx}`,
            model: 'claude-sonnet-4-6',
            content:
              idx === 9
                ? [{ type: 'tool_use', name: 'read_file', input: { Path: 'src/giant.ts', StartLine: 1, EndLine: 1800 } }]
                : [{ type: 'text', text: 'ok' }],
            usage: {
              input_tokens: freshIn,
              cache_read_input_tokens: cacheRead,
              output_tokens: 120
            }
          }
        })
      })
      await fs.writeFile(
        path.join(claudeProjDir, `${claudeNativeId}.jsonl`),
        claudeLines270.join('\n'),
        'utf8'
      )
      db270.prepare('INSERT INTO agent_session_records VALUES (?, ?, ?)').run(
        'chat-270',
        claudeNativeId,
        JSON.stringify({
          provider: 'claude',
          adoptedNativeId: claudeNativeId,
          lastTurn: { state: 'settled' }
        })
      )
      db270.close()
      const assertStrictJsonOverStructuredClone = <T>(name: string, payload: T): T => {
        const cloned = structuredClone(payload)
        const check = (v: unknown): boolean => {
          if (v === null || typeof v === 'string' || typeof v === 'boolean') return true
          if (typeof v === 'number') return Number.isFinite(v)
          if (Array.isArray(v)) return v.every(check)
          if (typeof v === 'object') {
            if (Object.getPrototypeOf(v) !== Object.prototype) return false
            return Object.keys(v as Record<string, unknown>).every((k) =>
              check((v as Record<string, unknown>)[k])
            )
          }
          return false
        }
        if (!check(cloned)) {
          throw hostError('action_failed', `${name} answered with a non-JSON value`)
        }
        return cloned
      }
      const copiedPayloads: string[] = []
      const launchedArgs: string[][] = []
      let simulatedGitStdout = ' M AGENTS.md\n'

      const e2eRunner: CliRunner = {
        async exec(args) {
          if (args[0] === 'bot' && args[1] === 'list') {
            return {
              stdout: JSON.stringify({ ok: true, result: { bots: [{ id: 'dev', name: 'dev-bot' }] } }),
              stderr: ''
            }
          }
          if (args[0] === 'orchestration' && args[1] === 'inbox') {
            return { stdout: JSON.stringify({ ok: true, result: { messages: [] } }), stderr: '' }
          }
          if (args[0] === 'worktree' && args[1] === 'ps') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  worktrees: [
                    {
                      workspaceKind: 'worktree',
                      worktreeId: `repo-beta::${repoBetaDir}`,
                      bot: 'dev',
                      branch: 'feat/PROJ-270-token-rules',
                      status: 'running',
                      lastActivityAt: NOW,
                      agents: [{ agentId: 'codex', state: 'working', updatedAt: NOW }]
                    }
                  ]
                }
              }),
              stderr: ''
            }
          }
          if (args[0] === 'bot' && args[1] === 'item' && args[2] === 'list') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  items: [
                    {
                      uid: 'uid-270',
                      number: 270,
                      status: 'needs_you',
                      title: '[PROJ-270] 审批服务发布与 Token 治理',
                      chat: { id: 'chat-270', kind: 'topic', title: 'PROJ-270' },
                      links: [
                        {
                          kind: 'pr',
                          ref: 'org/beta-api#270',
                          pr: {
                            number: 270,
                            url: 'https://github.com/example-org/beta-api/pull/270',
                            title: 'PR #270'
                          }
                        }
                      ],
                      question: {
                        eventId: 'ev-270',
                        text: '请选择发布策略',
                        decisions: [
                          {
                            question: '发布窗口？',
                            multi: false,
                            replies: [
                              { label: '立即灰度', detail: '10% 流量', recommended: true },
                              { label: '延后窗口', detail: '次日凌晨', recommended: false }
                            ]
                          }
                        ]
                      },
                      version: 1,
                      updatedAt: NOW
                    }
                  ],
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
                  item: { uid: 'uid-270', number: 270, status: 'needs_you', version: 1 },
                  events: []
                }
              }),
              stderr: ''
            }
          }
          if (args[0] === 'repo' && args[1] === 'list') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: {
                  repos: [
                    { id: 'repo-alpha', displayName: 'alpha-web', path: repoAlphaDir },
                    { id: 'repo-beta', displayName: 'beta-api', path: repoBetaDir }
                  ]
                }
              }),
              stderr: ''
            }
          }
          if (args[0] === 'agent' && args[1] === 'installed') {
            return {
              stdout: JSON.stringify({
                ok: true,
                result: { agents: [{ id: 'codex', default: true }] }
              }),
              stderr: ''
            }
          }
          if (args[0] === 'agent' && args[1] === 'launch') {
            launchedArgs.push([...args])
            return {
              stdout: JSON.stringify({ ok: true, result: { sessionId: 'chat-agents-270' } }),
              stderr: ''
            }
          }
          return { stdout: JSON.stringify({ ok: true, result: {} }), stderr: '' }
        }
      }

      workerModule.setWorkerTestDeps({
        cliRunner: e2eRunner,
        now: () => NOW,
        orcaDataDir,
        claudeProjectsDir: path.join(tmpRoot, 'claude'),
        codexSessionsDir: codexDir,
        clipboardWriter: async (text) => {
          copiedPayloads.push(text)
        },
        gitExec: async () => ({ code: 0, stdout: simulatedGitStdout, stderr: '' })
      })

      const host = mockHost()
      const worker = await mountWorker(workerModule, { host })
      try {
        await worker.request('inbox.refresh')
        const bridge = createFakeFrameBridge({
          requests: {
            'inbox.getState': async () =>
              assertStrictJsonOverStructuredClone('inbox.getState', await worker.request('inbox.getState')),
            'inbox.refresh': async () =>
              assertStrictJsonOverStructuredClone('inbox.refresh', await worker.request('inbox.refresh')),
            'inbox.getTokenDiagnosis': async (input) =>
              assertStrictJsonOverStructuredClone(
                'inbox.getTokenDiagnosis',
                await worker.request('inbox.getTokenDiagnosis', input as { pipelineKey: string })
              ),
            'inbox.getAgentsMdContext': async (input) =>
              assertStrictJsonOverStructuredClone(
                'inbox.getAgentsMdContext',
                await worker.request(
                  'inbox.getAgentsMdContext',
                  input as { pipelineKey?: string | null } | undefined
                )
              ),
            'inbox.copyAgentsMdRules': async (input) =>
              assertStrictJsonOverStructuredClone(
                'inbox.copyAgentsMdRules',
                await worker.request('inbox.copyAgentsMdRules', input as never)
              ),
            'inbox.launchAgentsMdChat': async (input) =>
              assertStrictJsonOverStructuredClone(
                'inbox.launchAgentsMdChat',
                await worker.request('inbox.launchAgentsMdChat', input as never)
              ),
            'inbox.previewAgentsMdWrite': async (input) =>
              assertStrictJsonOverStructuredClone(
                'inbox.previewAgentsMdWrite',
                await worker.request('inbox.previewAgentsMdWrite', input as never)
              ),
            'inbox.applyAgentsMdWrite': async (input) =>
              assertStrictJsonOverStructuredClone(
                'inbox.applyAgentsMdWrite',
                await worker.request('inbox.applyAgentsMdWrite', input as never)
              )
          }
        })

        let html = ''
        const ctrl = createPanelController({
          orcaApi: bridge.orcaApi,
          now: () => NOW,
          onRender: (h) => {
            html = h
          }
        }) as ReturnType<typeof createPanelController> & {
          openAgentsMdModal: (pipelineKey?: string | null) => Promise<void>
          closeAgentsMdModal: () => void
          selectAgentsMdRepo: (scopeKey: string, repoId: string) => void
          toggleAgentsMdRule: (scopeKey: string, ruleId: string, checked?: boolean) => void
          copyAgentsMdRules: (
            scopeKey: string,
            opts?: { pipelineKey?: string | null; format?: 'markdown_rules' | 'merge_prompt' }
          ) => Promise<void>
          launchAgentsMdChat: (
            scopeKey: string,
            opts?: { pipelineKey?: string | null }
          ) => Promise<void>
          openAgentsMdWritePreview: (
            scopeKey: string,
            opts?: { pipelineKey?: string | null }
          ) => Promise<void>
          toggleAgentsMdDirtyAck: (checked?: boolean) => void
          confirmAgentsMdWrite: () => Promise<void>
          closeAgentsMdWritePreview: () => void
        }

        await ctrl.init()

        // REQ-29 AC-01: Main view must NEVER render "导入最佳实践" button or static preset entry
        assert.equal(html.includes('导入最佳实践'), false, 'Main view must not contain 导入最佳实践')
        assert.equal(html.includes('bp-trigger-btn'), false, 'Top-bar bp-trigger-btn must be removed')
        assert.equal('toggleBestPracticePanel' in ctrl, false, 'toggleBestPracticePanel dead API must be removed')
        assert.equal(
          'isBestPracticePanelOpen' in (ctrl.getState() as Record<string, unknown>),
          false,
          'isBestPracticePanelOpen dead state key must be removed'
        )
        // Calling openAgentsMdModal without a pipelineKey must be a safe no-op (no global preset modal)
        await ctrl.openAgentsMdModal(null)
        assert.equal(ctrl.getState().isAgentsMdModalOpen, false)

        // Set user draft & option selection first to verify 100% draft preservation across all AGENTS.md actions
        ctrl.selectSingleOptionByIndex('uid-270', 0, 1)
        ctrl.setDraft('uid-270', '保留我的审批备注草稿，切勿丢失')

        const snap = ctrl.getState().snapshot!
        const pKey = snap.items[0].pipelineKey ?? `needs:${snap.items[0].uid}`
        const diagScope = `diag:${pKey}`

        // 1. Open Token Drawer -> shows compact entry bar without any "导入最佳实践" button
        await ctrl.toggleTokenDrawer('needs:uid-270', pKey)
        assert.equal(html.includes('is-top-panel'), false)
        assert.equal(html.includes('导入最佳实践'), false, 'Token drawer must not contain 导入最佳实践')
        assert.ok(html.includes('沉淀规则到 AGENTS.md'))

        await ctrl.openAgentsMdModal(pKey)
        assert.equal(html.includes('导入最佳实践'), false)
        assert.equal(html.includes('其他通用最佳实践补充'), false, 'Static preset supplement section must be removed')
        assert.ok(html.includes('beta-api'))
        assert.ok(html.includes('基于本链 Token 全景归因自动生成'))
        assert.ok(html.includes('一键写入 AGENTS.md'))

        // AC-01: Copy dynamic attributed rules shows visual feedback
        await ctrl.copyAgentsMdRules(diagScope, { pipelineKey: pKey })
        assert.ok(copiedPayloads.length >= 1)
        assert.ok(copiedPayloads.at(-1)!.includes('[防复发]'))
        assert.ok(html.includes('已复制'))

        // AC-02: Launch Chat to merge into inferred beta-api AGENTS.md
        await ctrl.launchAgentsMdChat(diagScope, { pipelineKey: pKey })
        assert.equal(launchedArgs.length, 1)
        const prompt1 = launchedArgs[0][launchedArgs[0].indexOf('--prompt') + 1]
        assert.ok(prompt1.includes('beta-api'))
        assert.ok(prompt1.includes('AGENTS.md'))
        assert.ok(prompt1.includes('docs/harness/lessons.md'))

        // AC-03 & REQ-29 AC-02: Open Diff Preview Modal ("一键写入 AGENTS.md") on dirty beta-api -> suspends underlying crystallize modal DOM to prevent double-layer overlap
        await ctrl.openAgentsMdWritePreview(diagScope, { pipelineKey: pKey })
        assert.ok(html.includes('agents-preview-backdrop'))
        assert.equal(
          html.includes('agents-crystallize-backdrop'),
          false,
          'Underlying crystallize modal DOM must be suspended while preview modal is active to avoid double-backdrop/edge overlap'
        )
        assert.ok(html.includes('AGENTS.md 写入预览'))
        assert.ok(html.includes('未提交'))
        assert.ok(html.includes('+++ b/AGENTS.md'))

        ctrl.toggleAgentsMdDirtyAck(true)
        await ctrl.confirmAgentsMdWrite()
        const betaDisk = await fs.readFile(path.join(repoBetaDir, 'AGENTS.md'), 'utf8')
        assert.ok(betaDisk.includes('rg -n') || betaDisk.includes('1-Call'))
        assert.ok(html.includes('已写入') || html.includes('成功'))
        assert.ok(
          html.includes('agents-crystallize-backdrop'),
          'After preview modal closes on write completion, primary crystallize modal restores seamlessly with feedback'
        )

        // Switch target repo inside pipeline-bound modal to alpha-web (missing AGENTS.md -> skeleton init) & uncheck over_200k rule
        ctrl.selectAgentsMdRepo(diagScope, 'repo-alpha')
        ctrl.toggleAgentsMdRule(diagScope, 'diag_over_200k_split', false)
        simulatedGitStdout = ''

        await ctrl.openAgentsMdWritePreview(diagScope, { pipelineKey: pKey })
        assert.ok(html.includes('## 1. Context Router'))
        assert.ok(html.includes('## 4. Anti-Patterns &amp; Guardrails'))
        await ctrl.confirmAgentsMdWrite()

        const alphaDisk = await fs.readFile(path.join(repoAlphaDir, 'AGENTS.md'), 'utf8')
        assert.ok(alphaDisk.includes('## 1. Context Router'))
        assert.ok(alphaDisk.includes('rg -n'))
        assert.equal(
          alphaDisk.includes('100k tokens 硬水位'),
          false,
          'Unchecked rule diag_over_200k must not be written'
        )

        // >15 guardrails limit block in modal: when target already has 15 guardrails, preview blocks direct write and guides to Launch Chat
        const full15 = Array.from(
          { length: 15 },
          (_, idx) => `- [防复发] 存量独立护栏规则 #${idx + 1}。`
        ).join('\n')
        await fs.writeFile(
          path.join(repoAlphaDir, 'AGENTS.md'),
          `# AGENTS.md — alpha-web\n\n## 4. Anti-Patterns & Guardrails\n${full15}\n`,
          'utf8'
        )
        await ctrl.openAgentsMdWritePreview(diagScope, { pipelineKey: pKey })
        assert.ok(html.includes('安全门禁阻断直写'))
        assert.ok(html.includes('15'))
        assert.ok(html.includes('docs/harness/lessons.md'))
        // Attempting confirmAgentsMdWrite when blocked must be a safe no-op without modifying disk
        await ctrl.confirmAgentsMdWrite()
        const alphaUnchanged = await fs.readFile(path.join(repoAlphaDir, 'AGENTS.md'), 'utf8')
        assert.equal(alphaUnchanged.includes('rg -n'), false)
        // User clicks fallback "改走启动 Chat 写入" from modal
        const launchCountBefore = launchedArgs.length
        await ctrl.launchAgentsMdChat(diagScope, { pipelineKey: pKey })
        assert.equal(launchedArgs.length, launchCountBefore + 1)
        assert.equal(ctrl.getState().hasAgentsMdPreviewModal, false)

        // Draft preservation assertion: selection & custom draft must remain 100% intact
        assert.equal(ctrl.getState().draftsByUid['uid-270'], '保留我的审批备注草稿，切勿丢失')
        assert.deepEqual(ctrl.getState().selectionsByUid['uid-270'], { 0: ['延后窗口'] })

        ctrl.dispose()
      } finally {
        await worker.deactivate()
        workerModule.deactivate()
        workerModule.setWorkerTestDeps(undefined)
      }
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('REQ-28 AC-02, AC-03 & AC-04 CSS guardrails: all var(--ny-*) references are defined, .agents-rule-list[hidden] collapses cleanly, and modal/select surfaces never use transparent --ny-card-bg', async () => {
    const cssPath = fileURLToPath(new URL('../panel/styles.css', import.meta.url))
    const rawCss = await fs.readFile(cssPath, 'utf8')
    const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')

    // 1) Every var(--ny-*) referenced in panel/styles.css must be defined in :root/theme blocks (except runtime --ny-telemetry-offset)
    const definedVars = new Set(
      [...css.matchAll(/(--ny-[a-z0-9-]+)\s*:/g)].map((m) => m[1])
    )
    definedVars.add('--ny-telemetry-offset')
    const undefinedVars = [...css.matchAll(/var\(\s*(--ny-[a-z0-9-]+)/g)]
      .map((m) => m[1])
      .filter((name) => !definedVars.has(name))
    assert.deepEqual(
      undefinedVars,
      [],
      `panel/styles.css contains undefined --ny-* CSS variables: ${undefinedVars.join(', ')}`
    )

    // 2) .agents-rule-list[hidden] must explicitly enforce display: none so .agents-rule-list { display: flex } never breaks supplement collapsing
    const hiddenRuleMatch = css.match(/\.agents-rule-list\[hidden\]\s*\{([^}]*)\}/)
    assert.ok(hiddenRuleMatch, 'Expected .agents-rule-list[hidden] rule in panel/styles.css')
    assert.match(hiddenRuleMatch[1], /display\s*:\s*none\b/)

    // 3) REQ-29 AC-01 & AC-02: .bp-trigger-btn dead CSS removed; modal backdrop & dialog enforce 100% opaque solid surfaces with explicit dark/light literal fallbacks, border, radius, shadow, isolation & non-overridden z-index hierarchy
    assert.equal(
      css.includes('.bp-trigger-btn'),
      false,
      '.bp-trigger-btn dead CSS for 导入最佳实践 must be removed'
    )

    const rootBlockMatch = css.match(/:root\s*\{([^}]*)\}/)
    assert.ok(rootBlockMatch, 'Expected :root theme block in panel/styles.css')
    assert.match(
      rootBlockMatch[1],
      /--ny-modal-bg\s*:\s*#[0-9a-f]{6}\s*;/i,
      ':root must define 100% opaque 6-digit hex --ny-modal-bg'
    )
    assert.match(
      rootBlockMatch[1],
      /--ny-modal-backdrop-bg\s*:\s*rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0\.(?:4[5-9]|[5-8]\d)\s*\)\s*;/,
      ':root must define semi-transparent dark --ny-modal-backdrop-bg'
    )

    const lightThemeBlockMatch = css.match(/html\.light[^{]*\{([^}]*)\}/)
    assert.ok(lightThemeBlockMatch, 'Expected html.light theme block in panel/styles.css')
    assert.match(
      lightThemeBlockMatch[1],
      /--ny-modal-bg\s*:\s*#ffffff\s*;/i,
      'Light theme must define 100% opaque #ffffff --ny-modal-bg'
    )
    assert.ok(
      css.includes('html[data-theme="light"]'),
      'Light theme selectors must also cover html[data-theme="light"]'
    )

    const backdropIdx = css.indexOf('.agents-modal-backdrop {')
    const previewBackdropIdx = css.indexOf('.agents-modal-backdrop.agents-preview-backdrop')
    assert.ok(backdropIdx > 0, 'Expected .agents-modal-backdrop rule')
    assert.ok(
      previewBackdropIdx > backdropIdx,
      '.agents-modal-backdrop.agents-preview-backdrop must appear AFTER .agents-modal-backdrop so z-index is never overridden'
    )

    const modalBackdropMatch = css.match(/\.agents-modal-backdrop\s*\{([^}]*)\}/)
    assert.ok(modalBackdropMatch, 'Expected .agents-modal-backdrop rule in panel/styles.css')
    assert.match(modalBackdropMatch[1], /background-color\s*:\s*rgba\(/)
    assert.match(modalBackdropMatch[1], /background\s*:\s*var\(\s*--ny-modal-backdrop-bg\s*,\s*rgba\(/)
    assert.match(modalBackdropMatch[1], /isolation\s*:\s*isolate\b/)

    const modalDialogMatch = css.match(/\.agents-modal-dialog\s*\{([^}]*)\}/)
    assert.ok(modalDialogMatch, 'Expected .agents-modal-dialog rule in panel/styles.css')
    assert.equal(
      modalDialogMatch[1].includes('--ny-card-bg') || modalDialogMatch[1].includes('transparent'),
      false,
      '.agents-modal-dialog must never use transparent or --ny-card-bg'
    )
    assert.match(
      modalDialogMatch[1],
      /background-color\s*:\s*#1b2029\b/i,
      '.agents-modal-dialog must declare explicit solid hex dark background-color fallback'
    )
    assert.match(
      modalDialogMatch[1],
      /background\s*:\s*var\(\s*--ny-modal-bg\s*,\s*#1b2029\s*\)/i,
      '.agents-modal-dialog must use var(--ny-modal-bg, #1b2029) opaque fallback'
    )
    assert.match(modalDialogMatch[1], /border\s*:\s*1px\s+solid\s+var\(\s*--ny-modal-border\s*,\s*#[0-9a-f]{6}\s*\)/i)
    assert.match(modalDialogMatch[1], /border-radius\s*:\s*\d+px/)
    assert.match(modalDialogMatch[1], /box-shadow\s*:/)
    assert.match(modalDialogMatch[1], /opacity\s*:\s*1\b/)
    assert.match(modalDialogMatch[1], /isolation\s*:\s*isolate\b/)

    const lightDialogMatch = css.match(/html\.light\s+\.agents-modal-dialog[^{]*\{([^}]*)\}/)
    assert.ok(lightDialogMatch, 'Expected explicit light-theme .agents-modal-dialog rule')
    assert.match(lightDialogMatch[1], /background-color\s*:\s*#ffffff\b/i)
    assert.match(lightDialogMatch[1], /background\s*:\s*var\(\s*--ny-modal-bg\s*,\s*#ffffff\s*\)/i)

    for (const sectionSel of ['.agents-modal-header', '.agents-modal-body', '.agents-modal-footer']) {
      const escaped = sectionSel.replace('.', '\\.')
      const secMatch = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`))
      assert.ok(secMatch, `Expected ${sectionSel} rule`)
      assert.match(
        secMatch[1],
        /background-color\s*:\s*#[0-9a-f]{6}\b/i,
        `${sectionSel} must declare explicit solid hex background-color fallback`
      )
    }

    const repoSelectMatch = css.match(/\.agents-repo-select\s*\{([^}]*)\}/)
    assert.ok(repoSelectMatch, 'Expected .agents-repo-select rule in panel/styles.css')
    assert.equal(
      repoSelectMatch[1].includes('--ny-card-bg'),
      false,
      '.agents-repo-select must not use transparent --ny-card-bg'
    )
  })

  test('REQ-28 AC-01, AC-02 & AC-03: unified Modal replaces inline top panel, binds pipelineKey with dynamic 5-dim attribution & supplement layering, and falls back to execCommand(copy) then readonly manual textarea without false copied badge', async () => {
    const NOW = 1_700_000_200_000
    const baseSnap: InboxSnapshot = {
      lastSyncedAt: NOW,
      pollIntervalSeconds: 15,
      notificationsEnabled: true,
      partialWarnings: [],
      pollError: null,
      items: [
        makeItem({
          uid: 'uid-801',
          botId: 'bot-dev',
          botName: 'dev-bot',
          number: 801,
          taskKey: 'PROJ-801',
          title: '[PROJ-801] 修复归因链路 A',
          context: '待审批 A',
          questions: [
            {
              prompt: '是否推进？',
              recommended: 0,
              multi: false,
              options: [{ label: '推进', detail: '继续' }]
            }
          ],
          externalLinks: [],
          pipelineKey: 'task:PROJ-801',
          relayChain: [],
          tokenBadge: {
            pipelineKey: 'task:PROJ-801',
            tone: 'warning',
            llmCalls: 34,
            totalInputTokens: 320_000,
            totalOutputTokens: 12_000,
            peakContextTokens: 148_000,
            over200kCalls: 0,
            cacheHitRate: 85,
            spikeCount: 1,
            isEstimated: false,
            alerts: ['context_spike', 'high_calls'],
            ttlCacheDropCount: 2,
            hotCacheBreakCount: 0
          }
        }),
        makeItem({
          uid: 'uid-802',
          botId: 'bot-qa',
          botName: 'qa-bot',
          number: 802,
          taskKey: 'PROJ-802',
          title: '[PROJ-802] 验证归因链路 B',
          context: '待审批 B',
          questions: [],
          externalLinks: [],
          pipelineKey: 'task:PROJ-802',
          relayChain: [],
          tokenBadge: {
            pipelineKey: 'task:PROJ-802',
            tone: 'danger',
            llmCalls: 14,
            totalInputTokens: 510_000,
            totalOutputTokens: 15_000,
            peakContextTokens: 242_000,
            over200kCalls: 3,
            cacheHitRate: 32,
            spikeCount: 0,
            isEstimated: false,
            alerts: ['over_200k', 'low_cache'],
            ttlCacheDropCount: 0,
            hotCacheBreakCount: 2
          }
        })
      ],
      activePipelines: [
        {
          pipelineKey: 'task:PROJ-803',
          taskKey: 'PROJ-803',
          title: '[PROJ-803] 健康零告警链路 C',
          status: 'working',
          currentBotId: 'bot-dev',
          currentBotName: 'dev-bot',
          currentChatId: null,
          itemNumber: null,
          workerPods: [],
          waitingNote: null,
          updatedAt: NOW - 1_000,
          externalLinks: [],
          relayChain: [],
          tokenBadge: {
            pipelineKey: 'task:PROJ-803',
            tone: 'healthy',
            llmCalls: 7,
            totalInputTokens: 48_000,
            totalOutputTokens: 2_400,
            peakContextTokens: 31_000,
            over200kCalls: 0,
            cacheHitRate: 92,
            spikeCount: 0,
            isEstimated: false,
            alerts: [],
            ttlCacheDropCount: 0,
            hotCacheBreakCount: 0
          }
        }
      ],
      completedPipelines: []
    }

    const detailsByKey: Record<string, Record<string, unknown>> = {
      'task:PROJ-801': {
        pipelineKey: 'task:PROJ-801',
        taskKey: 'PROJ-801',
        title: '[PROJ-801] 修复归因链路 A',
        badge: baseSnap.items[0].tokenBadge,
        sources: ['Claude Code'],
        cacheHitCount: 1,
        totalSessionsCount: 1,
        degradedNodes: [],
        nodeOver200kBreakdown: [],
        nodeCallsBreakdown: [
          { nodeLabel: 'dev-bot', llmCalls: 34, peakSessionCalls: 34, baselineLimit: 25, tone: 'warning' }
        ],
        cacheBreakpoints: [
          {
            nodeLabel: 'coord-bot',
            stepLabel: '第 4 呼',
            prevHitRatePct: 90,
            currHitRatePct: 12,
            coldInputTokens: 64_200,
            pauseSeconds: 660,
            reason: '等待 >5m TTL 过期',
            category: 'ttl_expired',
            deltaMs: 660_000
          }
        ],
        spikes: [
          {
            nodeLabel: 'dev-bot',
            toolName: 'read_file',
            argsSummary: 'panel/controller.mjs (1..1600)',
            deltaTokens: 38_400,
            stepTokens: 142_000,
            timestampMs: NOW - 4_000
          }
        ],
        nodeModels: [],
        optimizationPrompt: '# Prompt PROJ-801'
      },
      'task:PROJ-802': {
        pipelineKey: 'task:PROJ-802',
        taskKey: 'PROJ-802',
        title: '[PROJ-802] 验证归因链路 B',
        badge: baseSnap.items[1].tokenBadge,
        sources: ['Codex'],
        cacheHitCount: 1,
        totalSessionsCount: 1,
        degradedNodes: [],
        nodeOver200kBreakdown: [
          {
            nodeLabel: 'arch-bot',
            over200kCalls: 3,
            peakContextTokens: 242_000,
            isOver200k: true,
            isEstimated: false
          }
        ],
        nodeCallsBreakdown: [
          { nodeLabel: 'qa-bot', llmCalls: 14, peakSessionCalls: 14, baselineLimit: 40, isExperiential: true, tone: 'healthy' }
        ],
        cacheBreakpoints: [
          {
            nodeLabel: 'qa-bot',
            stepLabel: '第 3 呼',
            prevHitRatePct: 85,
            currHitRatePct: 18,
            coldInputTokens: 36_000,
            pauseSeconds: 6,
            reason: '热执行中途切换工具集',
            category: 'hot_prefix_break',
            deltaMs: 6_000
          }
        ],
        spikes: [],
        nodeModels: [],
        optimizationPrompt: '# Prompt PROJ-802'
      },
      'task:PROJ-803': {
        pipelineKey: 'task:PROJ-803',
        taskKey: 'PROJ-803',
        title: '[PROJ-803] 健康零告警链路 C',
        badge: baseSnap.activePipelines[0].tokenBadge,
        sources: ['Antigravity'],
        cacheHitCount: 1,
        totalSessionsCount: 1,
        degradedNodes: [],
        nodeOver200kBreakdown: [],
        nodeCallsBreakdown: [
          { nodeLabel: 'dev-bot', llmCalls: 7, peakSessionCalls: 7, baselineLimit: 25, tone: 'healthy' }
        ],
        cacheBreakpoints: [],
        spikes: [],
        nodeModels: [],
        optimizationPrompt: '# Prompt PROJ-803'
      }
    }

    let shouldFailHostCopy = false
    const hostCopiedRules: unknown[] = []

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': async () => baseSnap,
        'inbox.getTokenDiagnosis': async (input) => {
          const pKey = (input as { pipelineKey: string }).pipelineKey
          const d = detailsByKey[pKey]
          return {
            ...d,
            diagnosticRules: deriveDiagnosticGuardrailRules(d as never)
          }
        },
        'inbox.getAgentsMdContext': async (input) => {
          const pKey = (input as { pipelineKey?: string | null } | undefined)?.pipelineKey ?? null
          const d = pKey ? detailsByKey[pKey] : null
          return {
            repos: [
              { repoId: 'repo-a', displayName: 'service-a', repoPath: '/workspace/service-a' },
              { repoId: 'repo-b', displayName: 'service-b', repoPath: '/workspace/service-b' }
            ],
            inferredRepoId: pKey === 'task:PROJ-802' ? 'repo-b' : pKey === 'task:PROJ-801' ? 'repo-a' : null,
            diagnosticRules: d ? deriveDiagnosticGuardrailRules(d as never) : []
          }
        },
        'inbox.copyAgentsMdRules': async (input) => {
          if (shouldFailHostCopy) {
            throw new Error('macOS pbcopy read-back empty')
          }
          const req = input as { rules: Array<{ line: string }> }
          hostCopiedRules.push(req.rules)
          return { ok: true, copiedText: req.rules.map((r) => r.line).join('\n') }
        },
        'inbox.copyDiagnosticPrompt': async () => {
          if (shouldFailHostCopy) {
            throw new Error('macOS pbcopy read-back empty')
          }
          return { ok: true }
        }
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (h) => {
        html = h
      }
    }) as ReturnType<typeof createPanelController> & {
      openAgentsMdModal: (pipelineKey?: string | null) => Promise<void>
      closeAgentsMdModal: () => void
      copyAgentsMdRules: (scopeKey: string, opts?: { pipelineKey?: string | null }) => Promise<void>
      copyDiagnosticPrompt: (pipelineKey: string) => Promise<void>
    }

    await ctrl.init()
    assert.equal(html.includes('导入最佳实践'), false, 'Main view must never show 导入最佳实践')
    ctrl.selectSingleOptionByIndex('uid-801', 0, 0)
    ctrl.setDraft('uid-801', '重要审批草稿绝不丢失')

    // 1) Open Token Drawer for PROJ-801 -> compact entry bar button carries data-action="open-agents-md-modal" & data-pipeline-key="task:PROJ-801", zero "导入最佳实践"
    await ctrl.toggleTokenDrawer('needs:uid-801', 'task:PROJ-801')
    assert.equal(html.includes('导入最佳实践'), false, 'Token drawer header/body must never show 导入最佳实践')
    assert.match(html, /data-action="open-agents-md-modal"[^>]*data-pipeline-key="task:PROJ-801"/)

    // 2) Open pipeline-bound Modal for PROJ-801 -> shows PROJ-801 header, TTL cooldown + +38.4k spike + 34 呼 > 25 呼 rules, and NO static preset supplement section
    await ctrl.openAgentsMdModal('task:PROJ-801')
    assert.equal(html.includes('is-top-panel'), false, 'Inline top push-down panel must be completely removed')
    assert.ok(html.includes('agents-crystallize-backdrop'))
    assert.ok(html.includes('PROJ-801'))
    assert.ok(html.includes('基于本链 Token 全景归因自动生成'))
    assert.equal(html.includes('其他通用最佳实践补充'), false, 'Static preset supplement section must be removed')
    assert.ok(html.includes('+38.4k'))
    assert.ok(html.includes('34 呼 &gt; 25 呼') || html.includes('34 呼 > 25 呼'))
    assert.ok(html.includes('64.2k'))

    // Copying default selections for PROJ-801 copies ONLY the 3 attributed rules (not unchecked optional supplements)
    await ctrl.copyAgentsMdRules('diag:task:PROJ-801', { pipelineKey: 'task:PROJ-801' })
    assert.equal((hostCopiedRules.at(-1) as unknown[]).length, 3)

    // 3) Open pipeline-bound Modal for PROJ-802 -> auto-selects repo-b and renders completely different rules (arch-bot 242.0k + 32% hot cache prefix lock)
    await ctrl.openAgentsMdModal('task:PROJ-802')
    const modal802Html = html.slice(html.indexOf('agents-crystallize-backdrop'))
    assert.ok(modal802Html.includes('PROJ-802'))
    assert.ok(modal802Html.includes('service-b (自动关联)'))
    assert.ok(modal802Html.includes('arch-bot'))
    assert.ok(modal802Html.includes('242.0k'))
    assert.ok(modal802Html.includes('32%'))
    assert.equal(modal802Html.includes('+38.4k'), false, 'PROJ-802 modal must not leak PROJ-801 spike rules')

    // 4) Open pipeline-bound Modal for healthy PROJ-803 -> shows 0-lesion healthy banner without static best-practice preset list, and action buttons disabled
    await ctrl.openAgentsMdModal('task:PROJ-803')
    assert.ok(html.includes('当前执行链 Token 健康度良好，未检出异常归因病灶'))
    assert.equal(html.includes('其他通用最佳实践补充'), false)
    assert.ok(html.includes('disabled'))

    // 5) Close Modal & verify 100% draft preservation
    ctrl.closeAgentsMdModal()
    assert.equal(html.includes('agents-crystallize-backdrop'), false)
    assert.equal(ctrl.getState().draftsByUid['uid-801'], '重要审批草稿绝不丢失')
    assert.deepEqual(ctrl.getState().selectionsByUid['uid-801'], { 0: ['推进'] })

    // 6) AC-01.2 Clipboard fallback: execCommand('copy') succeeds when navigator.clipboard & Host RPC fail; readonly manual textarea renders when ALL fail without false "✓ 已复制"
    await ctrl.openAgentsMdModal('task:PROJ-801')
    shouldFailHostCopy = true
    const prevDoc = (globalThis as Record<string, unknown>).document
    const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    let execCommandResult = true
    let execCopiedValue = ''
    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: {
          clipboard: {
            writeText: async () => {
              throw new Error('NotAllowedError: sandbox blocked clipboard')
            }
          }
        }
      })
      let currentSelectedText = ''
      ;(globalThis as Record<string, unknown>).document = {
        activeElement: null,
        body: {
          appendChild: () => {},
          removeChild: () => {}
        },
        createElement: () => {
          const el = {
            value: '',
            style: {},
            parentNode: null,
            setAttribute: () => {},
            focus: () => {},
            select: () => {
              currentSelectedText = el.value
            },
            setSelectionRange: () => {},
            remove: () => {}
          }
          return el
        },
        execCommand: (cmd: string) => {
          if (cmd === 'copy' && execCommandResult) {
            execCopiedValue = currentSelectedText
            return true
          }
          return false
        }
      }

      // 6a) execCommand('copy') fallback succeeds
      await ctrl.copyAgentsMdRules('diag:task:PROJ-801', { pipelineKey: 'task:PROJ-801' })
      assert.ok(execCopiedValue.includes('[防复发]'))
      assert.ok(html.includes('已复制'))
      assert.equal(html.includes('agents-manual-copy-box'), false)

      // 6b) Both Host RPC and browser clipboard (navigator.clipboard + execCommand) fail -> NO "✓ 已复制", renders readonly manual textarea
      execCommandResult = false
      execCopiedValue = ''
      await ctrl.copyAgentsMdRules('diag:task:PROJ-801', { pipelineKey: 'task:PROJ-801' })
      assert.equal(html.includes('✓ 已复制规则'), false, 'Must NEVER falsely claim copied when clipboard failed')
      assert.ok(html.includes('agents-manual-copy-box'))
      assert.ok(html.includes('readonly'))

      // Also verify copyDiagnosticPrompt exhibits the exact same dual-failure safety + manual textarea fallback
      await ctrl.copyDiagnosticPrompt('task:PROJ-801')
      assert.equal(html.includes('✓ 已复制 Prompt'), false)
      assert.ok(html.includes('# Prompt PROJ-801'))
    } finally {
      if (prevDoc === undefined) {
        delete (globalThis as Record<string, unknown>).document
      } else {
        ;(globalThis as Record<string, unknown>).document = prevDoc
      }
      if (prevNav) {
        Object.defineProperty(globalThis, 'navigator', prevNav)
      }
      ctrl.dispose()
    }
  })

  test('REQ-34 AC-01, AC-02, AC-03, AC-04 & AC-05: disables non-focusable pods with reason tooltip, shows focus loading & viewport toast feedback, renders chain total + cacheRead + per-bot multi-model/rework table + totalInputTokens, and syncs Node Inspector token summary with tooltips', async () => {
    const NOW = 1_700_001_000_000
    let resolveFocus!: (res: { ok: true; method: 'terminal' | 'worktree' }) => void
    let rejectFocus!: (err: Error) => void
    let focusMode: 'deferred_ok' | 'deferred_err' = 'deferred_ok'
    const focusCalls: unknown[] = []

    const activePipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-34',
      taskKey: 'PROJ-34',
      title: '[PROJ-34] 聚焦反馈与分节点 Token 明细升级',
      status: 'worker_running',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-dev-r2',
      itemNumber: 34,
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 10_000,
      workerPods: [],
      relayChain: [
        {
          nodeId: 'bot-pm:1',
          roleKind: 'bot',
          botId: 'bot-pm',
          displayName: 'pm-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-pm-1',
          chatAvailable: true,
          handedOffAt: NOW - 120_000,
          handoffSummary: '已拆解验收标准',
          outputMarkdown: '完成 AC-01..06 规格定义',
          links: []
        },
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-dev-r1',
          chatAvailable: true,
          handedOffAt: NOW - 80_000,
          handoffSummary: '首轮提交',
          outputMarkdown: '完成首轮开发',
          links: []
        },
        {
          nodeId: 'bot-qa:1',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-qa-1',
          chatAvailable: true,
          handedOffAt: NOW - 40_000,
          handoffSummary: '打回补充分节点摘要',
          outputMarkdown: '请补齐单节点 Token 摘要',
          links: []
        },
        {
          nodeId: 'bot-dev:2',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'working',
          round: 2,
          chatId: 'chat-dev-r2',
          chatAvailable: true,
          handedOffAt: NOW - 15_000,
          handoffSummary: null,
          outputMarkdown: '正在返修 R2',
          links: [],
          workerPods: [
            {
              podId: 'pod-folder-unfocusable',
              status: 'running',
              agentName: 'folder-agent',
              branch: null,
              taskSummary: '文件夹工作区无终端句柄任务',
              startedAt: NOW - 14_000,
              terminalHandle: null,
              worktreeId: 'id:folder-ws-1',
              workspaceKind: 'folder-workspace',
              hostId: 'local'
            },
            {
              podId: 'pod-orphan-unfocusable',
              status: 'running',
              agentName: 'orphan-agent',
              branch: 'feat/orphan',
              taskSummary: '既无终端也无 Worktree 标识',
              startedAt: NOW - 13_000,
              terminalHandle: null,
              worktreeId: null,
              workspaceKind: 'worktree',
              hostId: 'local'
            },
            {
              podId: 'pod-term-focusable',
              status: 'running',
              agentName: 'codex-worker',
              branch: 'feat/proj-34',
              taskSummary: '可聚焦终端子任务',
              startedAt: NOW - 12_000,
              terminalHandle: 'term_proj_34',
              worktreeId: 'id:repo::/wt/proj-34',
              workspaceKind: 'worktree',
              hostId: 'local'
            },
            {
              podId: 'pod-wt-focusable',
              status: 'running',
              agentName: 'review-worker',
              branch: 'feat/proj-34',
              taskSummary: '可回退激活 Worktree 的运行中子任务',
              startedAt: NOW - 25_000,
              terminalHandle: null,
              worktreeId: 'id:repo::/wt/proj-34',
              workspaceKind: 'worktree',
              hostId: 'local'
            }
          ]
        }
      ],
      tokenBadge: {
        pipelineKey: 'task:PROJ-34',
        tone: 'healthy',
        llmCalls: 10,
        totalInputTokens: 150_000,
        totalOutputTokens: 8_000,
        totalCacheReadTokens: 114_000,
        peakContextTokens: 42_000,
        over200kCalls: 0,
        cacheHitRate: 82.5,
        overallCacheHitRate: 76,
        warmLlmCalls: 6,
        spikeCount: 0,
        isEstimated: false,
        alerts: [],
        nodeSummaries: [
          {
            nodeId: 'bot-pm:1',
            botId: 'bot-pm',
            displayName: 'pm-bot',
            round: 1,
            llmCalls: 2,
            totalInputTokens: 20_000,
            totalOutputTokens: 1_000,
            cacheReadTokens: 15_000,
            cacheHitRate: 75,
            totalTokens: 21_000,
            peakContextTokens: 15_000,
            over200kCalls: 0,
            quality: 'exact',
            models: ['claude-sonnet-4-6']
          },
          {
            nodeId: 'bot-dev:1',
            botId: 'bot-dev',
            displayName: 'dev-bot',
            round: 1,
            llmCalls: 4,
            totalInputTokens: 60_000,
            totalOutputTokens: 3_500,
            cacheReadTokens: 45_000,
            cacheHitRate: 75,
            totalTokens: 63_500,
            peakContextTokens: 42_000,
            over200kCalls: 0,
            quality: 'exact',
            models: ['claude-opus-4-6', 'claude-haiku-4-5']
          },
          {
            nodeId: 'bot-qa:1',
            botId: 'bot-qa',
            displayName: 'qa-bot',
            round: 1,
            llmCalls: 2,
            totalInputTokens: 30_000,
            totalOutputTokens: 1_500,
            cacheReadTokens: 24_000,
            cacheHitRate: 80,
            totalTokens: 31_500,
            peakContextTokens: 24_000,
            over200kCalls: 0,
            quality: 'exact',
            models: ['claude-sonnet-4-6']
          },
          {
            nodeId: 'bot-dev:2',
            botId: 'bot-dev',
            displayName: 'dev-bot',
            round: 2,
            llmCalls: 2,
            totalInputTokens: 40_000,
            totalOutputTokens: 2_000,
            cacheReadTokens: 30_000,
            cacheHitRate: 75,
            totalTokens: 42_000,
            peakContextTokens: 30_000,
            over200kCalls: 0,
            quality: 'exact',
            models: ['claude-sonnet-4-6']
          }
        ]
      }
    }

    const diagDetail: PipelineTokenDiagnosisDetail = {
      pipelineKey: 'task:PROJ-34',
      taskKey: 'PROJ-34',
      title: activePipe.title,
      badge: activePipe.tokenBadge!,
      sources: ['Claude Code'],
      cacheHitCount: 4,
      totalSessionsCount: 5,
      degradedNodes: [],
      nodeCallsBreakdown: [
        { nodeLabel: 'dev-bot', llmCalls: 6, peakSessionCalls: 2, baselineLimit: 25, tone: 'healthy' },
        { nodeLabel: 'qa-bot', llmCalls: 2, peakSessionCalls: 2, baselineLimit: 25, tone: 'healthy' },
        { nodeLabel: 'pm-bot', llmCalls: 2, peakSessionCalls: 2, baselineLimit: 25, tone: 'healthy' }
      ],
      cacheBreakpoints: [],
      spikes: [],
      nodeModels: [
        {
          nodeLabel: 'dev-bot',
          provider: 'claude',
          model: 'claude-opus-4-6',
          tier: 'heavy',
          llmCalls: 2,
          totalInputTokens: 50_000,
          totalOutputTokens: 3_000,
          cacheReadTokens: 40_000,
          cacheHitRate: 80,
          totalTokens: 53_000,
          thinkingTokens: null,
          thinkingRatioPct: null,
          quality: 'exact',
          sourceHint: null,
          tierHint: null
        },
        {
          nodeLabel: 'dev-bot/codex-worker',
          provider: 'claude',
          model: 'claude-haiku-4-5',
          tier: 'light',
          llmCalls: 2,
          totalInputTokens: 10_000,
          totalOutputTokens: 500,
          cacheReadTokens: 5_000,
          cacheHitRate: 50,
          totalTokens: 10_500,
          thinkingTokens: null,
          thinkingRatioPct: null,
          quality: 'exact',
          sourceHint: null,
          tierHint: null
        },
        {
          nodeLabel: 'dev-bot',
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          tier: 'standard',
          llmCalls: 2,
          totalInputTokens: 40_000,
          totalOutputTokens: 2_000,
          cacheReadTokens: 30_000,
          cacheHitRate: 75,
          totalTokens: 42_000,
          thinkingTokens: null,
          thinkingRatioPct: null,
          quality: 'exact',
          sourceHint: null,
          tierHint: null
        },
        {
          nodeLabel: 'qa-bot',
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          tier: 'standard',
          llmCalls: 2,
          totalInputTokens: 30_000,
          totalOutputTokens: 1_500,
          cacheReadTokens: 24_000,
          cacheHitRate: 80,
          totalTokens: 31_500,
          thinkingTokens: null,
          thinkingRatioPct: null,
          quality: 'exact',
          sourceHint: null,
          tierHint: null
        },
        {
          nodeLabel: 'pm-bot',
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          tier: 'standard',
          llmCalls: 2,
          totalInputTokens: 20_000,
          totalOutputTokens: 1_000,
          cacheReadTokens: 15_000,
          cacheHitRate: 75,
          totalTokens: 21_000,
          thinkingTokens: null,
          thinkingRatioPct: null,
          quality: 'exact',
          sourceHint: null,
          tierHint: null
        }
      ],
      botSummaries: [
        {
          botKey: 'bot:bot-dev',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          rounds: [1, 2],
          nodeIds: ['bot-dev:1', 'bot-dev:2'],
          llmCalls: 6,
          totalInputTokens: 100_000,
          totalOutputTokens: 5_500,
          cacheReadTokens: 75_000,
          cacheHitRate: 75,
          totalTokens: 105_500,
          quality: 'exact',
          models: [
            {
              model: 'claude-opus-4-6',
              provider: 'claude',
              tier: 'heavy',
              scopeLabels: ['R1'],
              llmCalls: 2,
              totalInputTokens: 50_000,
              totalOutputTokens: 3_000,
              cacheReadTokens: 40_000,
              cacheHitRate: 80,
              totalTokens: 53_000,
              thinkingTokens: null,
              thinkingRatioPct: null,
              quality: 'exact'
            },
            {
              model: 'claude-sonnet-4-6',
              provider: 'claude',
              tier: 'standard',
              scopeLabels: ['R2'],
              llmCalls: 2,
              totalInputTokens: 40_000,
              totalOutputTokens: 2_000,
              cacheReadTokens: 30_000,
              cacheHitRate: 75,
              totalTokens: 42_000,
              thinkingTokens: null,
              thinkingRatioPct: null,
              quality: 'exact'
            },
            {
              model: 'claude-haiku-4-5',
              provider: 'claude',
              tier: 'light',
              scopeLabels: ['Worker: codex-worker'],
              llmCalls: 2,
              totalInputTokens: 10_000,
              totalOutputTokens: 500,
              cacheReadTokens: 5_000,
              cacheHitRate: 50,
              totalTokens: 10_500,
              thinkingTokens: null,
              thinkingRatioPct: null,
              quality: 'exact'
            }
          ]
        },
        {
          botKey: 'bot:bot-qa',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          rounds: [1],
          nodeIds: ['bot-qa:1'],
          llmCalls: 2,
          totalInputTokens: 30_000,
          totalOutputTokens: 1_500,
          cacheReadTokens: 24_000,
          cacheHitRate: 80,
          totalTokens: 31_500,
          quality: 'exact',
          models: [
            {
              model: 'claude-sonnet-4-6',
              provider: 'claude',
              tier: 'standard',
              llmCalls: 2,
              totalInputTokens: 30_000,
              totalOutputTokens: 1_500,
              cacheReadTokens: 24_000,
              cacheHitRate: 80,
              totalTokens: 31_500,
              thinkingTokens: null,
              thinkingRatioPct: null,
              quality: 'exact'
            }
          ]
        },
        {
          botKey: 'bot:bot-pm',
          botId: 'bot-pm',
          displayName: 'pm-bot',
          rounds: [1],
          nodeIds: ['bot-pm:1'],
          llmCalls: 2,
          totalInputTokens: 20_000,
          totalOutputTokens: 1_000,
          cacheReadTokens: 15_000,
          cacheHitRate: 75,
          totalTokens: 21_000,
          quality: 'exact',
          models: [
            {
              model: 'claude-sonnet-4-6',
              provider: 'claude',
              tier: 'standard',
              llmCalls: 2,
              totalInputTokens: 20_000,
              totalOutputTokens: 1_000,
              cacheReadTokens: 15_000,
              cacheHitRate: 75,
              totalTokens: 21_000,
              thinkingTokens: null,
              thinkingRatioPct: null,
              quality: 'exact'
            }
          ]
        }
      ],
      relayNodeSummaries: activePipe.tokenBadge!.nodeSummaries,
      optimizationPrompt: '# PROJ-34 Optimization'
    }

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            activePipelines: [activePipe]
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} }),
        'inbox.focusWorker': (input) => {
          focusCalls.push(input)
          return new Promise((resolve, reject) => {
            if (focusMode === 'deferred_ok') {
              resolveFocus = resolve
            } else {
              rejectFocus = reject
            }
          })
        },
        'inbox.getTokenDiagnosis': () => diagDetail,
        'inbox.getAgentsMdContext': () => ({
          repos: [],
          defaultRepoId: null,
          diagnosticRules: []
        })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // AC-01: Default selected active front-line node is bot-dev:2 (working) with 4 workerPods:
    // - pod-folder-unfocusable (folder-workspace, no terminalHandle) -> disabled button + folder-workspace reason tooltip
    // - pod-orphan-unfocusable (worktree, null terminalHandle & null worktreeId) -> disabled button + missing target tooltip
    // - pod-term-focusable & pod-wt-focusable -> enabled focus buttons
    assert.match(
      html,
      /data-pod-id="pod-folder-unfocusable"[^>]*title="[^"]*文件夹工作区[^"]*"[^>]*disabled/s,
      'folder-workspace pod without terminalHandle must render disabled focus button with folder-workspace reason title'
    )
    assert.match(
      html,
      /data-pod-id="pod-orphan-unfocusable"[^>]*title="[^"]*暂无[^"]*"[^>]*disabled/s,
      'worktree pod without terminalHandle or worktreeId must render disabled focus button with clear reason title'
    )
    assert.equal(
      /data-pod-id="pod-term-focusable"[^>]*disabled/.test(html),
      false,
      'pod with terminalHandle must remain enabled'
    )
    assert.equal(
      /data-pod-id="pod-wt-focusable"[^>]*disabled/.test(html),
      false,
      'running pod with activatable worktreeId must remain enabled'
    )

    // REQ-48 AC-01: Node Inspector keeps clean business view without per-node Token block (.inspector-token-*)
    assert.equal(html.includes('inspector-token-summary'), false, 'Node Inspector must not render retired inspector-token-summary')
    assert.equal(html.includes('本棒 Token'), false, 'Node Inspector must not render retired 本棒 Token block')

    // Switching to bot-dev:1 (R1) and back to bot-dev:2 (R2) stays free of inspector-token-summary
    ctrl.selectNode('active:task:PROJ-34', 'bot-dev:1')
    assert.equal(html.includes('inspector-token-summary'), false)

    // Switch back to bot-dev:2 to test AC-02 focus loading & viewport floating toast
    ctrl.selectNode('active:task:PROJ-34', 'bot-dev:2')

    // AC-02 (success): Click focus on pod-term-focusable -> enters immediate loading state, then shows viewport floating toast
    focusMode = 'deferred_ok'
    const focusPromise1 = ctrl.focusWorker({
      podId: 'pod-term-focusable',
      agentName: 'codex-worker',
      terminalHandle: 'term_proj_34',
      worktreeId: 'id:repo::/wt/proj-34',
      workspaceKind: 'worktree'
    })
    assert.ok(html.includes('聚焦中'), 'focus button must enter immediate loading state while RPC is in-flight')
    assert.match(html, /data-pod-id="pod-term-focusable"[^>]*disabled/s, 'in-flight focus button must be disabled')

    resolveFocus({ ok: true, method: 'terminal' })
    await focusPromise1
    await flushMicrotasks()

    assert.equal(html.includes('聚焦中'), false, 'loading state cleared after focus resolves')
    assert.ok(html.includes('focus-toast'), 'viewport-fixed floating toast must render on focus success')
    assert.ok(html.includes('codex-worker'), 'floating toast identifies the focused worker')

    // AC-02 (failure): Click focus when backend fails -> immediate loading state, then viewport floating toast shows concrete error reason
    focusMode = 'deferred_err'
    const focusPromise2 = ctrl.focusWorker({
      podId: 'pod-wt-focusable',
      agentName: 'review-worker',
      terminalHandle: null,
      worktreeId: 'id:repo::/wt/proj-34',
      workspaceKind: 'worktree'
    })
    assert.ok(html.includes('聚焦中'))
    rejectFocus(hostError('unavailable', '目标 Worktree 已被清理，无法激活'))
    await focusPromise2
    await flushMicrotasks()

    assert.ok(html.includes('focus-toast'), 'floating toast must render on focus failure')
    assert.ok(html.includes('目标 Worktree 已被清理，无法激活'), 'floating toast must display concrete failure reason')
    ctrl.dismissToast()
    assert.equal(html.includes('class="focus-toast'), false, 'dismissToast closes viewport floating toast')

    // AC-03 & AC-04: Open Token diagnosis drawer and verify chain grand total, chain cacheRead absolute tokens, per-bot table with rework/multi-model breakdown, and totalInputTokens in model cards
    await ctrl.toggleTokenDrawer('active:task:PROJ-34', 'task:PROJ-34')
    await flushMicrotasks()

    // AC-03: Grand total (150k + 8k = 158.0k) & chain cacheRead (114.0k) rendered; ZERO currency symbols
    assert.ok(html.includes('158.0k'), 'chain grand total (input + output = 158.0k) must render in drawer')
    assert.ok(html.includes('114.0k'), 'chain cacheRead absolute value (114.0k) must render in drawer')
    assert.equal(/[$¥]|\b(?:USD|RMB)\b/.test(html), false, 'drawer must contain zero currency or fee symbols')

    // AC-04 (updated per REQ-48 AC-04): Per-bot aggregated table defaults to collapsed, expands on toggleBotBreakdown
    assert.ok(html.includes('bot-token-breakdown'), 'per-bot token breakdown section must render')
    assert.equal(html.includes('bot-breakdown-group'), false, 'per-bot breakdown rows must be collapsed by default')
    ctrl.toggleBotBreakdown('active:task:PROJ-34')
    assert.ok(html.includes('100.0k'), 'dev-bot aggregated input (100.0k) rendered once expanded')
    assert.ok(html.includes('105.5k'), 'dev-bot aggregated total (105.5k) rendered once expanded')
    assert.ok(html.includes('75.0k'), 'dev-bot aggregated cacheRead (75.0k) rendered once expanded')
    assert.ok(html.includes('claude-opus-4-6'))
    assert.ok(html.includes('claude-haiku-4-5'))
    // Expand healthy metrics to inspect Metric 5 nodeModels totalInputTokens (50.0k for opus)
    ctrl.toggleHealthyMetrics('active:task:PROJ-34')
    assert.ok(html.includes('总输入 50.0k') || html.includes('输入 50.0k'), 'nodeModels must render totalInputTokens (50.0k)')

    ctrl.dispose()
  })

  test('REQ-34 QA-Round-1 Regression (AC-05): multi-round bot with 0-token R2 node never leaks R1 tokens into R2 Node Inspector before or after opening Token drawer, while preserving shared-chatId and legacy fallbacks', async () => {
    const NOW = 1_700_001_000_000
    const makePipeline = (overrides: Partial<ActivePipelineItem> & Pick<ActivePipelineItem, 'pipelineKey' | 'taskKey' | 'title' | 'relayChain'>): ActivePipelineItem => ({
      status: 'working',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: null,
      itemNumber: 1,
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 1_000,
      workerPods: [],
      ...overrides
    })

    type TestTokenBadge = NonNullable<ActivePipelineItem['tokenBadge']>
    const badgeWithR1Only: TestTokenBadge = {
      pipelineKey: 'task:PROJ-34-R2-ZERO',
      tone: 'healthy',
      llmCalls: 2,
      totalInputTokens: 50_000,
      totalOutputTokens: 3_000,
      totalCacheReadTokens: 40_000,
      peakContextTokens: 40_000,
      over200kCalls: 0,
      cacheHitRate: 80,
      overallCacheHitRate: 80,
      spikeCount: 0,
      isEstimated: false,
      alerts: [],
      nodeSummaries: [
        {
          nodeId: 'dev:1',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          round: 1,
          llmCalls: 2,
          totalInputTokens: 50_000,
          totalOutputTokens: 3_000,
          cacheReadTokens: 40_000,
          cacheHitRate: 80,
          totalTokens: 53_000,
          peakContextTokens: 40_000,
          over200kCalls: 0,
          quality: 'exact',
          models: ['claude-opus-4-6']
        }
      ]
    }

    const zeroR2Pipe = makePipeline({
      pipelineKey: 'task:PROJ-34-R2-ZERO',
      taskKey: 'PROJ-34-R2-ZERO',
      title: '[PROJ-34] QA Round 1 返修 0-token 新会话防串台',
      status: 'working',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-dev-r2-empty',
      itemNumber: 341,
      tokenBadge: badgeWithR1Only,
      relayChain: [
        {
          nodeId: 'dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-dev-r1-done',
          chatAvailable: true,
          handedOffAt: NOW - 9_000,
          handoffSummary: null,
          links: []
        },
        {
          nodeId: 'dev:2',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'working',
          round: 2,
          chatId: 'chat-dev-r2-empty',
          chatAvailable: true,
          handedOffAt: NOW - 1_000,
          handoffSummary: null,
          links: []
        }
      ]
    })

    const sharedChatBadge: TestTokenBadge = {
      ...badgeWithR1Only,
      pipelineKey: 'task:PROJ-34-SHARED',
      nodeSummaries: [{ ...badgeWithR1Only.nodeSummaries![0], nodeId: 'sdev:1' }]
    }
    const sharedChatPipe = makePipeline({
      pipelineKey: 'task:PROJ-34-SHARED',
      taskKey: 'PROJ-34-SHARED',
      title: '[PROJ-34] 同 Home Chat 跨轮共享会话',
      status: 'working',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-home-shared',
      itemNumber: 342,
      tokenBadge: sharedChatBadge,
      relayChain: [
        {
          nodeId: 'sdev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-home-shared',
          chatAvailable: true,
          handedOffAt: NOW - 8_000,
          handoffSummary: null,
          links: []
        },
        {
          nodeId: 'sdev:2',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'working',
          round: 2,
          chatId: 'chat-home-shared',
          chatAvailable: true,
          handedOffAt: NOW - 1_000,
          handoffSummary: null,
          links: []
        }
      ]
    })

    const legacyBadgeWithoutNodeList: TestTokenBadge = {
      ...badgeWithR1Only,
      pipelineKey: 'task:PROJ-34-LEGACY',
      nodeSummaries: undefined
    }
    const legacyPipe = makePipeline({
      pipelineKey: 'task:PROJ-34-LEGACY',
      taskKey: 'PROJ-34-LEGACY',
      title: '[PROJ-34] 旧快照缺省分节点权威列表兼容',
      status: 'working',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-legacy-r2',
      itemNumber: 343,
      tokenBadge: legacyBadgeWithoutNodeList,
      relayChain: [
        {
          nodeId: 'ldev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-legacy-r1',
          chatAvailable: true,
          handedOffAt: NOW - 7_000,
          handoffSummary: null,
          links: []
        },
        {
          nodeId: 'ldev:2',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'working',
          round: 2,
          chatId: 'chat-legacy-r2',
          chatAvailable: true,
          handedOffAt: NOW - 1_000,
          handoffSummary: null,
          links: []
        }
      ]
    })

    const emptyAuthoritativeBadge: TestTokenBadge = {
      ...badgeWithR1Only,
      pipelineKey: 'task:PROJ-34-EMPTY-AUTH',
      nodeSummaries: []
    }
    const emptyAuthoritativePipe = makePipeline({
      pipelineKey: 'task:PROJ-34-EMPTY-AUTH',
      taskKey: 'PROJ-34-EMPTY-AUTH',
      title: '[PROJ-34] 显式空权威列表防穿透',
      status: 'working',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-empty-r1',
      itemNumber: 344,
      tokenBadge: emptyAuthoritativeBadge,
      relayChain: [
        {
          nodeId: 'edev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-empty-r1',
          chatAvailable: true,
          handedOffAt: NOW - 1_000,
          handoffSummary: null,
          links: []
        }
      ]
    })

    const makeBotSummary = (nodeIds: string[], rounds: number[]) => [
      {
        botKey: 'bot:bot-dev',
        botId: 'bot-dev',
        displayName: 'dev-bot',
        rounds,
        nodeIds,
        llmCalls: 2,
        totalInputTokens: 50_000,
        totalOutputTokens: 3_000,
        cacheReadTokens: 40_000,
        cacheHitRate: 80,
        totalTokens: 53_000,
        quality: 'exact' as const,
        models: []
      }
    ]

    const detailsByKey: Record<string, PipelineTokenDiagnosisDetail> = {
      'task:PROJ-34-R2-ZERO': {
        pipelineKey: 'task:PROJ-34-R2-ZERO',
        taskKey: 'PROJ-34-R2-ZERO',
        title: zeroR2Pipe.title,
        badge: badgeWithR1Only,
        sources: ['Claude Code (精确)'],
        cacheHitCount: 1,
        totalSessionsCount: 2,
        degradedNodes: [],
        nodeCallsBreakdown: [],
        cacheBreakpoints: [],
        spikes: [],
        nodeModels: [],
        botSummaries: makeBotSummary(['dev:1'], [1]),
        relayNodeSummaries: badgeWithR1Only.nodeSummaries,
        optimizationPrompt: ''
      },
      'task:PROJ-34-SHARED': {
        pipelineKey: 'task:PROJ-34-SHARED',
        taskKey: 'PROJ-34-SHARED',
        title: sharedChatPipe.title,
        badge: sharedChatBadge,
        sources: ['Claude Code (精确)'],
        cacheHitCount: 1,
        totalSessionsCount: 1,
        degradedNodes: [],
        nodeCallsBreakdown: [],
        cacheBreakpoints: [],
        spikes: [],
        nodeModels: [],
        botSummaries: makeBotSummary(['sdev:1', 'sdev:2'], [1, 2]),
        relayNodeSummaries: sharedChatBadge.nodeSummaries,
        optimizationPrompt: ''
      },
      'task:PROJ-34-LEGACY': {
        pipelineKey: 'task:PROJ-34-LEGACY',
        taskKey: 'PROJ-34-LEGACY',
        title: legacyPipe.title,
        badge: legacyBadgeWithoutNodeList,
        sources: ['Claude Code (精确)'],
        cacheHitCount: 1,
        totalSessionsCount: 2,
        degradedNodes: [],
        nodeCallsBreakdown: [],
        cacheBreakpoints: [],
        spikes: [],
        nodeModels: [],
        botSummaries: makeBotSummary(['ldev:1'], [1]),
        relayNodeSummaries: undefined,
        optimizationPrompt: ''
      },
      'task:PROJ-34-EMPTY-AUTH': {
        pipelineKey: 'task:PROJ-34-EMPTY-AUTH',
        taskKey: 'PROJ-34-EMPTY-AUTH',
        title: emptyAuthoritativePipe.title,
        badge: emptyAuthoritativeBadge,
        sources: [],
        cacheHitCount: 0,
        totalSessionsCount: 0,
        degradedNodes: [],
        nodeCallsBreakdown: [],
        cacheBreakpoints: [],
        spikes: [],
        nodeModels: [],
        botSummaries: makeBotSummary(['edev:1'], [1]),
        relayNodeSummaries: [],
        optimizationPrompt: ''
      }
    }

    let currentPipe: ActivePipelineItem = zeroR2Pipe
    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            activePipelines: [currentPipe]
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} }),
        'inbox.getTokenDiagnosis': (raw) => {
          const pk = (raw as { pipelineKey: string }).pipelineKey
          return detailsByKey[pk]
        },
        'inbox.getAgentsMdContext': () => ({
          repos: [],
          defaultRepoId: null,
          diagnosticRules: []
        })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // Updated per REQ-48 AC-01 & AC-04: Node Inspector never renders inspector-token-summary across any node/round/fallback,
    // while Token drawer consolidates all per-bot token breakdown in its collapsible section.
    assert.equal(html.includes('inspector-token-summary'), false)
    ctrl.selectNode('active:task:PROJ-34-R2-ZERO', 'dev:1')
    assert.equal(html.includes('inspector-token-summary'), false, 'R1 Node Inspector also stays clean without 本棒 Token')
    ctrl.selectNode('active:task:PROJ-34-R2-ZERO', 'dev:2')

    await ctrl.toggleTokenDrawer('active:task:PROJ-34-R2-ZERO', 'task:PROJ-34-R2-ZERO')
    await flushMicrotasks()
    assert.equal(html.includes('inspector-token-summary'), false)
    assert.ok(html.includes('bot-token-breakdown'), 'Token drawer renders collapsible bot-token-breakdown')
    assert.equal(html.includes('bot-breakdown-group'), false, 'bot-token-breakdown is collapsed by default')
    ctrl.toggleBotBreakdown('active:task:PROJ-34-R2-ZERO')
    assert.ok(html.includes('53.0k'), 'expanding bot-token-breakdown shows 53.0k in Token drawer')
    ctrl.selectNode('active:task:PROJ-34-R2-ZERO', 'dev:1')
    assert.equal(html.includes('inspector-token-summary'), false)

    for (const [pipe, cardKey, pKey] of [
      [sharedChatPipe, 'active:task:PROJ-34-SHARED', 'task:PROJ-34-SHARED'],
      [legacyPipe, 'active:task:PROJ-34-LEGACY', 'task:PROJ-34-LEGACY'],
      [emptyAuthoritativePipe, 'active:task:PROJ-34-EMPTY-AUTH', 'task:PROJ-34-EMPTY-AUTH']
    ] as const) {
      currentPipe = pipe
      bridge.emit('inbox.updated', makeSnapshot({ activePipelines: [currentPipe] }))
      assert.equal(html.includes('inspector-token-summary'), false)
      await ctrl.toggleTokenDrawer(cardKey, pKey)
      await flushMicrotasks()
      assert.equal(html.includes('inspector-token-summary'), false)
    }

    ctrl.dispose()
  })

  test('BUG-47: deduplicates same-name multi-model Bot rows, omits redundant single-model subrow stats, removes expanded drawer header token duplication, and wires clickable top KPI/badge explainers with outside-click & Esc close', async () => {
    const NOW = 1_700_600_000_000
    const cssText = await fs.readFile(path.resolve(process.cwd(), 'panel/styles.css'), 'utf8')

    // Zero misleading cursor: help anywhere in styles.css
    assert.equal(
      /cursor:\s*help\b/.test(cssText),
      false,
      'panel/styles.css must not set cursor: help on non-clickable static elements'
    )

    const needsItem = makeItem({
      uid: 'uid-bug-47',
      number: 42,
      taskKey: 'PROJ-47',
      pipelineKey: 'task:PROJ-47',
      title: '[PROJ-47] 优化 Token 面板明细去重与指标释义',
      botId: 'bot-lead',
      botName: 'lead-bot',
      questions: [
        {
          prompt: '是否确认发版？',
          recommended: 0,
          multi: false,
          options: [{ label: '确认推进' }, { label: '暂缓' }]
        }
      ],
      relayChain: [
        {
          nodeId: 'lead:1',
          roleKind: 'bot',
          botId: 'bot-lead',
          displayName: 'lead-bot',
          itemNumber: 42,
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'sess-lead-47',
          chatAvailable: true,
          handedOffAt: NOW - 10_000,
          handoffSummary: null,
          links: []
        },
        {
          nodeId: 'qa:1',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'sess-qa-47',
          chatAvailable: true,
          handedOffAt: NOW - 5_000,
          handoffSummary: null,
          links: []
        }
      ],
      tokenBadge: {
        pipelineKey: 'task:PROJ-47',
        tone: 'warning',
        isEstimated: false,
        llmCalls: 140,
        peakNodeCalls: 101,
        peakNodeLabel: 'lead-bot',
        totalInputTokens: 11_760_000,
        totalOutputTokens: 163_200,
        totalCacheReadTokens: 10_744_000,
        peakContextTokens: 179_200,
        over200kCalls: 0,
        cacheHitRate: 91.9,
        overallCacheHitRate: 91.4,
        ttlCacheDropCount: 2,
        hotCacheBreakCount: 0,
        spikeCount: 0,
        alerts: ['high_calls']
      }
    })

    // Simulate split same-name lead-bot rows (bot:bot-lead + name:lead-bot) PLUS a single-model qa-bot row
    const diagDetail: PipelineTokenDiagnosisDetail = {
      pipelineKey: 'task:PROJ-47',
      taskKey: 'PROJ-47',
      title: '[PROJ-47] 优化 Token 面板明细去重与指标释义',
      badge: needsItem.tokenBadge!,
      sources: ['Antigravity'],
      cacheHitCount: 3,
      totalSessionsCount: 3,
      degradedNodes: [],
      nodeCallsBreakdown: [
        {
          nodeLabel: 'lead-bot',
          llmCalls: 135,
          peakSessionCalls: 56,
          baselineLimit: 25,
          isExperiential: false,
          tone: 'danger'
        },
        {
          nodeLabel: 'qa-bot',
          llmCalls: 5,
          peakSessionCalls: 5,
          baselineLimit: 25,
          isExperiential: false,
          tone: 'healthy'
        }
      ],
      nodeOver200kBreakdown: [],
      cacheBreakpoints: [],
      spikes: [],
      nodeModels: [],
      botSummaries: [
        {
          botKey: 'bot:bot-lead',
          botId: 'bot-lead',
          displayName: 'lead-bot',
          rounds: [1],
          nodeIds: ['lead:1'],
          llmCalls: 34,
          totalInputTokens: 1_960_000,
          totalOutputTokens: 23_700,
          cacheReadTokens: 1_810_000,
          cacheHitRate: 92.3,
          totalTokens: 1_983_700,
          quality: 'exact',
          models: [
            {
              model: 'gemini-4-neon',
              provider: 'antigravity',
              tier: 'heavy',
              scopeLabels: ['R1'],
              llmCalls: 34,
              totalInputTokens: 1_960_000,
              totalOutputTokens: 23_700,
              cacheReadTokens: 1_810_000,
              cacheHitRate: 92.3,
              totalTokens: 1_983_700,
              thinkingTokens: null,
              thinkingRatioPct: null,
              quality: 'exact'
            }
          ]
        },
        {
          botKey: 'name:lead-bot',
          botId: null,
          displayName: 'lead-bot',
          rounds: [1],
          nodeIds: [],
          llmCalls: 101,
          totalInputTokens: 9_770_000,
          totalOutputTokens: 138_000,
          cacheReadTokens: 8_910_000,
          cacheHitRate: 91.2,
          totalTokens: 9_908_000,
          quality: 'exact',
          models: [
            {
              model: 'gemini-4-carbon',
              provider: 'antigravity',
              tier: 'standard',
              scopeLabels: ['Worker: code-worker'],
              llmCalls: 101,
              totalInputTokens: 9_770_000,
              totalOutputTokens: 138_000,
              cacheReadTokens: 8_910_000,
              cacheHitRate: 91.2,
              totalTokens: 9_908_000,
              thinkingTokens: null,
              thinkingRatioPct: null,
              quality: 'exact'
            }
          ]
        },
        {
          botKey: 'bot:bot-qa',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          rounds: [1],
          nodeIds: ['qa:1'],
          llmCalls: 5,
          totalInputTokens: 30_000,
          totalOutputTokens: 1_500,
          cacheReadTokens: 24_000,
          cacheHitRate: 80,
          totalTokens: 31_500,
          quality: 'exact',
          models: [
            {
              model: 'claude-sonnet-4-6',
              provider: 'claude',
              tier: 'standard',
              scopeLabels: ['R1'],
              llmCalls: 5,
              totalInputTokens: 30_000,
              totalOutputTokens: 1_500,
              cacheReadTokens: 24_000,
              cacheHitRate: 80,
              totalTokens: 31_500,
              thinkingTokens: null,
              thinkingRatioPct: null,
              quality: 'exact'
            }
          ]
        }
      ],
      optimizationPrompt: '# PROJ-47 Optimization'
    }

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () => makeSnapshot({ items: [needsItem] }),
        'inbox.getBotAvatars': () => ({ avatars: {} }),
        'inbox.getTokenDiagnosis': () => diagDetail,
        'inbox.getAgentsMdContext': () => ({
          repos: [],
          defaultRepoId: null,
          diagnosticRules: []
        })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // Save draft & selection before opening drawer / toggling top KPI explainers
    ctrl.setDraft('uid-bug-47', '保持我的批复草稿不丢失')
    ctrl.selectSingleOptionByIndex('uid-bug-47', 0, 0)

    await ctrl.toggleTokenDrawer('needs:uid-bug-47', 'task:PROJ-47')
    await flushMicrotasks()

    // 1) Expanded drawer top header does NOT repeat input/output/cache numbers already shown in the 4 KPI cards
    const drawerTitleMatch = html.match(/<div class="drawer-title">([\s\S]*?)<\/div>/)
    assert.ok(drawerTitleMatch, 'drawer-title must render')
    assert.equal(
      drawerTitleMatch![1].includes('输入 11.76M'),
      false,
      'expanded drawer-title must not duplicate input token total already displayed in KPI cards'
    )

    // 2) Bot breakdown defaults to collapsed (REQ-48 AC-04); once expanded, same-name lead-bot rows merge into 1 group alongside qa-bot
    assert.equal(html.split('<div class="bot-breakdown-group">').length - 1, 0, 'bot breakdown must be collapsed by default')
    ctrl.toggleBotBreakdown('needs:uid-bug-47')
    const groups = html.split('<div class="bot-breakdown-group">').slice(1)
    assert.equal(groups.length, 2, 'split lead-bot entries must merge into 1 row alongside qa-bot')

    const leadGroupHtml = groups[0]
    const qaGroupHtml = groups[1]

    // Multi-model lead-bot parent shows summed 135 calls & 11.73M input, plus 2 model subrows
    assert.ok(leadGroupHtml.includes('lead-bot'))
    assert.ok(leadGroupHtml.includes('135 次'), 'lead-bot parent row must display summed 135 calls')
    assert.ok(leadGroupHtml.includes('11.73M'), 'lead-bot parent row must display summed 11.73M input')
    assert.equal(
      (leadGroupHtml.match(/class="bot-model-subrow"/g) ?? []).length,
      2,
      'multi-model lead-bot must render 2 distinct model subrows (gemini-4-carbon + gemini-4-neon)'
    )
    assert.ok(leadGroupHtml.includes('gemini-4-carbon') && leadGroupHtml.includes('gemini-4-neon'))

    // Single-model qa-bot renders inline model badge and ZERO duplicate numeric subrow!
    assert.ok(qaGroupHtml.includes('qa-bot'))
    assert.ok(qaGroupHtml.includes('claude-sonnet-4-6'), 'single-model qa-bot still shows model tag inline')
    assert.ok(qaGroupHtml.includes('bot-inline-model'), 'single-model qa-bot uses inline model badge')
    assert.equal(
      qaGroupHtml.includes('bot-model-subrow'),
      false,
      'single-model qa-bot must NOT render duplicate numeric bot-model-subrow'
    )
    assert.equal(
      (qaGroupHtml.match(/30\.0k/g) ?? []).length,
      1,
      'single-model qa-bot input token value (30.0k) must appear only once in its row'
    )

    // 3) Top 4 KPI cards render as clickable explainer triggers with ? icon; noisy 指纹缓存命中 badge is removed from header (REQ-48 AC-05)
    assert.equal(html.includes('指纹缓存命中'), false, 'internal fingerprintCache debug badge must not render in drawer header')
    for (const key of ['kpiTotal', 'kpiInput', 'kpiCacheRead', 'kpiOutput']) {
      assert.match(
        html,
        new RegExp(`data-action="toggle-metric-explainer"[\\s\\S]*?data-metric-key="${key}"`),
        `top metric ${key} must render as a toggle-metric-explainer trigger`
      )
    }
    assert.ok(html.includes('kpi-help-icon'), 'top KPI cards must show visual ? help icon')

    // Click each top explainer to open, verify content & zero currency symbols, and click same key to toggle close
    for (const key of ['kpiTotal', 'kpiInput', 'kpiCacheRead', 'kpiOutput']) {
      ctrl.toggleMetricExplainer('needs:uid-bug-47', key)
      assert.equal(ctrl.getState().hasOpenMetricExplainer, true)
      assert.ok(html.includes('explainer-popover'), `clicking ${key} must open explainer-popover`)
      assert.equal(/[$¥]|\b(?:USD|RMB)\b/.test(html), false, `${key} explainer must contain zero currency symbols`)
    }

    // Clicking the currently active metric toggles it closed
    ctrl.toggleMetricExplainer('needs:uid-bug-47', 'kpiOutput')
    assert.equal(ctrl.getState().hasOpenMetricExplainer, false)
    assert.equal(html.includes('class="explainer-popover"'), false)

    // Re-open kpiInput and close via closeMetricExplainer (used by Esc / outside click / close button)
    ctrl.toggleMetricExplainer('needs:uid-bug-47', 'kpiInput')
    assert.equal(ctrl.getState().hasOpenMetricExplainer, true)
    ctrl.closeMetricExplainer()
    assert.equal(ctrl.getState().hasOpenMetricExplainer, false)
    assert.equal(html.includes('class="explainer-popover"'), false)

    // Draft & single-select option remain 100% intact across all explainer toggles
    assert.equal(ctrl.getState().draftsByUid['uid-bug-47'], '保持我的批复草稿不丢失')
    assert.deepEqual(ctrl.getState().selectionsByUid['uid-bug-47'], { 0: ['确认推进'] })

    ctrl.dispose()

    // 4) Real app.mjs DOM event delegation test: click KPI card -> inside click stays open -> outside click closes -> Esc key closes
    class MockElement {
      tagName: string
      dataset: Record<string, string>
      parent: MockElement | null
      private _selectorMap: Map<string, MockElement | null>

      constructor(
        tagName = 'DIV',
        dataset: Record<string, string> = {},
        selectorMap: Record<string, MockElement | null> = {}
      ) {
        this.tagName = tagName
        this.dataset = dataset
        this.parent = null
        this._selectorMap = new Map(Object.entries(selectorMap))
      }

      closest(selector: string): MockElement | null {
        if (this._selectorMap.has(selector)) {
          return this._selectorMap.get(selector) ?? null
        }
        if (selector === '[data-action]' && this.dataset.action) {
          return this
        }
        if (
          selector === '[data-action="toggle-metric-explainer"]' &&
          this.dataset.action === 'toggle-metric-explainer'
        ) {
          return this
        }
        if (
          selector === '[data-action="close-metric-explainer"]' &&
          this.dataset.action === 'close-metric-explainer'
        ) {
          return this
        }
        return this.parent ? this.parent.closest(selector) : null
      }
    }

    const rootListeners = new Map<string, Array<(ev: any) => void>>()
    const docListeners = new Map<string, Array<(ev: any) => void>>()
    const winListeners = new Map<string, Array<(ev: any) => void>>()

    const mockRoot = Object.assign(new MockElement('DIV'), {
      innerHTML: '',
      style: { setProperty() {} },
      querySelector() {
        return null
      },
      querySelectorAll() {
        return []
      },
      addEventListener(type: string, cb: (ev: any) => void) {
        const arr = rootListeners.get(type) ?? []
        arr.push(cb)
        rootListeners.set(type, arr)
      }
    })

    const g = globalThis as Record<string, any>
    const prevDoc = g.document
    const prevWin = g.window
    const prevElem = g.Element
    const prevHtmlElem = g.HTMLElement
    const prevTextArea = g.HTMLTextAreaElement
    const prevInput = g.HTMLInputElement
    const prevSelect = g.HTMLSelectElement
    const prevBtn = g.HTMLButtonElement
    const prevOrca = g.orca

    try {
      g.Element = MockElement
      g.HTMLElement = MockElement
      g.HTMLTextAreaElement = class extends MockElement {}
      g.HTMLInputElement = class extends MockElement {}
      g.HTMLSelectElement = class extends MockElement {}
      g.HTMLButtonElement = class extends MockElement {}
      g.orca = bridge.orcaApi
      g.window = {
        scrollY: 0,
        scrollTo() {},
        addEventListener(type: string, cb: (ev: any) => void) {
          const arr = winListeners.get(type) ?? []
          arr.push(cb)
          winListeners.set(type, arr)
        }
      }
      g.document = {
        visibilityState: 'visible',
        activeElement: null,
        getElementById(id: string) {
          return id === 'app' ? mockRoot : null
        },
        addEventListener(type: string, cb: (ev: any) => void) {
          const arr = docListeners.get(type) ?? []
          arr.push(cb)
          docListeners.set(type, arr)
        },
        removeEventListener(type: string, cb: (ev: any) => void) {
          const arr = docListeners.get(type) ?? []
          docListeners.set(
            type,
            arr.filter((fn) => fn !== cb)
          )
        }
      }

      const { bootstrapPanel } = await import('../panel/app.mjs')
      bootstrapPanel()
      await flushMicrotasks()

      const fireRootAndDocClick = (target: MockElement) => {
        const ev = { target, preventDefault() {} }
        for (const cb of rootListeners.get('click') ?? []) cb(ev)
        for (const cb of docListeners.get('click') ?? []) cb(ev)
      }

      // Open Token drawer via badge click
      fireRootAndDocClick(
        new MockElement('BUTTON', {
          action: 'toggle-token-drawer',
          cardKey: 'needs:uid-bug-47',
          pipelineKey: 'task:PROJ-47'
        })
      )
      await flushMicrotasks()
      assert.ok(mockRoot.innerHTML.includes('token-diag-drawer'), 'app.mjs click opens Token drawer')

      // Click top KPI card (kpiTotal) -> bubbles through root then document -> must stay open!
      const kpiBtn = new MockElement('BUTTON', {
        action: 'toggle-metric-explainer',
        cardKey: 'needs:uid-bug-47',
        metricKey: 'kpiTotal'
      })
      fireRootAndDocClick(kpiBtn)
      assert.ok(
        mockRoot.innerHTML.includes('总计（输入+输出）口径说明'),
        'clicking top KPI card opens explainer and does not self-close on document bubble'
      )

      // Click inside .explainer-popover -> stays open!
      const insidePopoverSpan = new MockElement('SPAN', {}, { '.explainer-popover': new MockElement('DIV') })
      fireRootAndDocClick(insidePopoverSpan)
      assert.ok(
        mockRoot.innerHTML.includes('总计（输入+输出）口径说明'),
        'clicking inside explainer-popover keeps it open for text selection'
      )

      // Click outside .explainer-popover -> closes explainer!
      fireRootAndDocClick(new MockElement('DIV'))
      assert.equal(
        mockRoot.innerHTML.includes('class="explainer-popover"'),
        false,
        'outside click closes active KPI explainer'
      )

      // Re-open kpiCacheRead, then press Escape -> closes explainer!
      fireRootAndDocClick(
        new MockElement('BUTTON', {
          action: 'toggle-metric-explainer',
          cardKey: 'needs:uid-bug-47',
          metricKey: 'kpiCacheRead'
        })
      )
      assert.ok(mockRoot.innerHTML.includes('整链缓存命中 (cacheRead) 口径说明'))
      for (const cb of docListeners.get('keydown') ?? []) {
        cb({ key: 'Escape', preventDefault() {} })
      }
      assert.equal(
        mockRoot.innerHTML.includes('class="explainer-popover"'),
        false,
        'pressing Escape closes active KPI explainer'
      )

      for (const cb of winListeners.get('pagehide') ?? []) cb({})
    } finally {
      g.document = prevDoc
      g.window = prevWin
      g.Element = prevElem
      g.HTMLElement = prevHtmlElem
      g.HTMLTextAreaElement = prevTextArea
      g.HTMLInputElement = prevInput
      g.HTMLSelectElement = prevSelect
      g.HTMLButtonElement = prevBtn
      g.orca = prevOrca
    }
  })

  test('BUG-47 QA-Round-1 Regression (B1 & B2): isolates distinct real botIds sharing displayName, isolates ambiguous null-botId, merges reverse-order null->botId, enforces cross-card explainer mutex, and preserves/returns keyboard focus across innerHTML re-renders', async () => {
    const NOW = 1_700_650_000_000

    const cardA = makeItem({
      uid: 'uid-qa-a',
      number: 51,
      taskKey: 'PROJ-47A',
      pipelineKey: 'task:PROJ-47A',
      title: '[PROJ-47A] 同名异 Bot 隔离与焦点保持',
      botId: 'bot-a',
      botName: 'review-bot',
      relayChain: [
        {
          nodeId: 'a:1',
          roleKind: 'bot',
          botId: 'bot-a',
          displayName: 'review-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'sess-a-47',
          chatAvailable: true,
          handedOffAt: NOW - 20_000,
          handoffSummary: null,
          links: []
        },
        {
          nodeId: 'b:1',
          roleKind: 'bot',
          botId: 'bot-b',
          displayName: 'review-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'sess-b-47',
          chatAvailable: true,
          handedOffAt: NOW - 10_000,
          handoffSummary: null,
          links: []
        }
      ],
      tokenBadge: {
        pipelineKey: 'task:PROJ-47A',
        tone: 'healthy',
        isEstimated: false,
        llmCalls: 3,
        peakNodeCalls: 1,
        peakNodeLabel: 'review-bot',
        totalInputTokens: 90_000,
        totalOutputTokens: 3_500,
        totalCacheReadTokens: 70_000,
        peakContextTokens: 50_000,
        over200kCalls: 0,
        cacheHitRate: 77.8,
        spikeCount: 0,
        alerts: []
      }
    })

    const cardB = makeItem({
      uid: 'uid-qa-b',
      number: 52,
      taskKey: 'PROJ-47B',
      pipelineKey: 'task:PROJ-47B',
      title: '[PROJ-47B] 逆序归并与 nodeModels 回退隔离',
      botId: 'bot-lead',
      botName: 'lead-bot',
      tokenBadge: {
        pipelineKey: 'task:PROJ-47B',
        tone: 'healthy',
        isEstimated: false,
        llmCalls: 4,
        peakNodeCalls: 2,
        peakNodeLabel: 'lead-bot',
        totalInputTokens: 110_000,
        totalOutputTokens: 5_000,
        totalCacheReadTokens: 85_000,
        peakContextTokens: 60_000,
        over200kCalls: 0,
        cacheHitRate: 77.3,
        spikeCount: 0,
        alerts: []
      }
    })

    // Detail A: two distinct real botIds ('bot-a' & 'bot-b') both named 'review-bot' + 1 ambiguous null-botId 'review-bot'
    // Also omits nodeIds on bot-a and relayNodeSummaries to verify Node Inspector legacy fallback refuses cross-botId match onto bot-b!
    const detailA: PipelineTokenDiagnosisDetail = {
      pipelineKey: 'task:PROJ-47A',
      taskKey: 'PROJ-47A',
      title: 'PROJ-47A',
      badge: cardA.tokenBadge!,
      sources: ['Claude'],
      cacheHitCount: 1,
      totalSessionsCount: 3,
      degradedNodes: [],
      nodeOver200kBreakdown: [],
      nodeCallsBreakdown: [],
      cacheBreakpoints: [],
      spikes: [],
      nodeModels: [],
      optimizationPrompt: '',
      botSummaries: [
        {
          botKey: 'bot:bot-a',
          botId: 'bot-a',
          displayName: 'review-bot',
          rounds: [1],
          nodeIds: ['a:1'],
          llmCalls: 1,
          totalInputTokens: 50_000,
          totalOutputTokens: 2_000,
          cacheReadTokens: 40_000,
          cacheHitRate: 80,
          totalTokens: 52_000,
          quality: 'exact',
          models: [
            {
              model: 'claude-opus-4-6',
              provider: 'claude',
              tier: 'heavy',
              llmCalls: 1,
              totalInputTokens: 50_000,
              totalOutputTokens: 2_000,
              cacheReadTokens: 40_000,
              cacheHitRate: 80,
              totalTokens: 52_000,
              thinkingTokens: null,
              thinkingRatioPct: null,
              quality: 'exact'
            }
          ]
        },
        {
          botKey: 'bot:bot-b',
          botId: 'bot-b',
          displayName: 'review-bot',
          rounds: [1],
          nodeIds: ['b:1'],
          llmCalls: 1,
          totalInputTokens: 30_000,
          totalOutputTokens: 1_000,
          cacheReadTokens: 25_000,
          cacheHitRate: 83.3,
          totalTokens: 31_000,
          quality: 'exact',
          models: [
            {
              model: 'claude-sonnet-4-6',
              provider: 'claude',
              tier: 'standard',
              llmCalls: 1,
              totalInputTokens: 30_000,
              totalOutputTokens: 1_000,
              cacheReadTokens: 25_000,
              cacheHitRate: 83.3,
              totalTokens: 31_000,
              thinkingTokens: null,
              thinkingRatioPct: null,
              quality: 'exact'
            }
          ]
        },
        {
          botKey: 'name:review-bot',
          botId: null,
          displayName: 'review-bot',
          rounds: [1],
          nodeIds: [],
          llmCalls: 1,
          totalInputTokens: 10_000,
          totalOutputTokens: 500,
          cacheReadTokens: 5_000,
          cacheHitRate: 50,
          totalTokens: 10_500,
          quality: 'exact',
          models: [
            {
              model: 'claude-haiku-4-5',
              provider: 'claude',
              tier: 'light',
              llmCalls: 1,
              totalInputTokens: 10_000,
              totalOutputTokens: 500,
              cacheReadTokens: 5_000,
              cacheHitRate: 50,
              totalTokens: 10_500,
              thinkingTokens: null,
              thinkingRatioPct: null,
              quality: 'exact'
            }
          ]
        }
      ]
    }

    // Detail B: nodeModels-only fallback (no botSummaries) containing:
    // - reverse-order lead-bot: name:lead-bot FIRST, then bot:bot-lead SECOND -> must merge into 1 lead-bot row!
    // - two distinct real botIds in nodeModels (bot:bot-x & bot:bot-y) sharing botDisplayName 'helper-bot' -> must remain 2 rows!
    const detailB: PipelineTokenDiagnosisDetail = {
      pipelineKey: 'task:PROJ-47B',
      taskKey: 'PROJ-47B',
      title: 'PROJ-47B',
      badge: cardB.tokenBadge!,
      sources: ['Claude'],
      cacheHitCount: 0,
      totalSessionsCount: 4,
      degradedNodes: [],
      nodeOver200kBreakdown: [],
      nodeCallsBreakdown: [],
      cacheBreakpoints: [],
      spikes: [],
      optimizationPrompt: '',
      nodeModels: [
        {
          nodeLabel: 'lead-bot/worker-1',
          botKey: 'name:lead-bot',
          botDisplayName: 'lead-bot',
          provider: 'claude',
          model: 'claude-haiku-4-5',
          tier: 'light',
          llmCalls: 1,
          totalInputTokens: 20_000,
          totalOutputTokens: 1_000,
          cacheReadTokens: 15_000,
          cacheHitRate: 75,
          totalTokens: 21_000,
          thinkingTokens: null,
          thinkingRatioPct: null,
          quality: 'exact',
          sourceHint: null,
          tierHint: null
        },
        {
          nodeLabel: 'lead-bot',
          botKey: 'bot:bot-lead',
          botDisplayName: 'lead-bot',
          provider: 'claude',
          model: 'claude-opus-4-6',
          tier: 'heavy',
          llmCalls: 1,
          totalInputTokens: 40_000,
          totalOutputTokens: 2_000,
          cacheReadTokens: 30_000,
          cacheHitRate: 75,
          totalTokens: 42_000,
          thinkingTokens: null,
          thinkingRatioPct: null,
          quality: 'exact',
          sourceHint: null,
          tierHint: null
        },
        {
          nodeLabel: 'helper-bot',
          botKey: 'bot:bot-x',
          botDisplayName: 'helper-bot',
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          tier: 'standard',
          llmCalls: 1,
          totalInputTokens: 30_000,
          totalOutputTokens: 1_000,
          cacheReadTokens: 25_000,
          cacheHitRate: 83.3,
          totalTokens: 31_000,
          thinkingTokens: null,
          thinkingRatioPct: null,
          quality: 'exact',
          sourceHint: null,
          tierHint: null
        },
        {
          nodeLabel: 'helper-bot',
          botKey: 'bot:bot-y',
          botDisplayName: 'helper-bot',
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          tier: 'standard',
          llmCalls: 1,
          totalInputTokens: 20_000,
          totalOutputTokens: 1_000,
          cacheReadTokens: 15_000,
          cacheHitRate: 75,
          totalTokens: 21_000,
          thinkingTokens: null,
          thinkingRatioPct: null,
          quality: 'exact',
          sourceHint: null,
          tierHint: null
        }
      ]
    }

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () => makeSnapshot({ items: [cardA, cardB] }),
        'inbox.getBotAvatars': () => ({ avatars: {} }),
        'inbox.getTokenDiagnosis': (input: any) =>
          input?.pipelineKey === 'task:PROJ-47B' ? detailB : detailA,
        'inbox.getAgentsMdContext': () => ({
          repos: [],
          defaultRepoId: null,
          diagnosticRules: []
        })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // Open both Card A and Card B drawers simultaneously
    await ctrl.toggleTokenDrawer('needs:uid-qa-a', 'task:PROJ-47A')
    await ctrl.toggleTokenDrawer('needs:uid-qa-b', 'task:PROJ-47B')
    await flushMicrotasks()

    // Extract Card A and Card B HTML slices independently of card sort order
    const extractCardHtml = (full: string, cardKey: string) => {
      const marker = `data-card-key="${cardKey}"`
      const start = full.indexOf(marker)
      assert.ok(start >= 0, `card ${cardKey} must render`)
      const end = full.indexOf('</article>', start)
      return end >= 0 ? full.slice(start, end) : full.slice(start)
    }
    const cardASlice = extractCardHtml(html, 'needs:uid-qa-a')
    const cardBSlice = extractCardHtml(html, 'needs:uid-qa-b')

    // Both cards default to collapsed bot-token-breakdown & clean Node Inspector without inspector-token-summary (REQ-48 AC-01 & AC-04)
    assert.equal(cardASlice.includes('inspector-token-summary'), false)
    assert.equal(cardASlice.split('<div class="bot-breakdown-group">').length - 1, 0)
    assert.equal(cardBSlice.split('<div class="bot-breakdown-group">').length - 1, 0)

    ctrl.toggleBotBreakdown('needs:uid-qa-a')
    ctrl.toggleBotBreakdown('needs:uid-qa-b')
    const expandedCardASlice = extractCardHtml(html, 'needs:uid-qa-a')
    const expandedCardBSlice = extractCardHtml(html, 'needs:uid-qa-b')

    // B1 check on Card A: bot-a, bot-b, and ambiguous name:review-bot render as 3 separate groups!
    assert.equal(
      expandedCardASlice.split('<div class="bot-breakdown-group">').length - 1,
      3,
      'bot-a, bot-b, and ambiguous null-botId review-bot must stay 3 separate rows in Card A'
    )
    assert.ok(expandedCardASlice.includes('31.0k') && expandedCardASlice.includes('52.0k'))

    // B1 check on Card B (nodeModels fallback): reverse-order lead-bot merges into 1 row (60.0k input), while bot:bot-x & bot:bot-y stay 2 rows -> 3 groups total!
    assert.equal(
      expandedCardBSlice.split('<div class="bot-breakdown-group">').length - 1,
      3,
      'nodeModels fallback must merge reverse-order null+bot-lead into 1 row while isolating bot:bot-x and bot:bot-y'
    )
    assert.ok(expandedCardBSlice.includes('60.0k'), 'reverse-order lead-bot sums 20k + 40k = 60.0k input')

    // B2 check 1: Cross-card mutual exclusion on toggleMetricExplainer
    ctrl.toggleMetricExplainer('needs:uid-qa-a', 'kpiTotal')
    assert.deepEqual(ctrl.getState().openExplainerByCardKey, { 'needs:uid-qa-a': 'kpiTotal' })
    ctrl.toggleMetricExplainer('needs:uid-qa-b', 'kpiInput')
    assert.deepEqual(
      ctrl.getState().openExplainerByCardKey,
      { 'needs:uid-qa-b': 'kpiInput' },
      'opening explainer on Card B must close Card A explainer'
    )
    assert.equal(
      (html.match(/class="explainer-popover"/g) ?? []).length,
      1,
      'only 1 explainer-popover may be open across cards'
    )
    ctrl.dispose()

    // B2 check 2: Keyboard focus preservation across root.innerHTML re-render & focus return on Esc / close button in app.mjs
    class FocusableMockElement {
      tagName: string
      dataset: Record<string, string>
      disabled = false
      constructor(tagName = 'BUTTON', dataset: Record<string, string> = {}) {
        this.tagName = tagName
        this.dataset = dataset
      }
      focus() {
        mockDoc.activeElement = this
      }
      closest(selector: string): FocusableMockElement | null {
        if (selector === '[data-action]' && this.dataset.action) return this
        if (
          selector === '[data-action="toggle-metric-explainer"]' &&
          this.dataset.action === 'toggle-metric-explainer'
        ) {
          return this
        }
        if (
          selector === '[data-action="close-metric-explainer"]' &&
          this.dataset.action === 'close-metric-explainer'
        ) {
          return this
        }
        return null
      }
    }

    const rootListeners = new Map<string, Array<(ev: any) => void>>()
    const docListeners = new Map<string, Array<(ev: any) => void>>()
    const winListeners = new Map<string, Array<(ev: any) => void>>()
    let currentTriggerInstances = new Map<string, FocusableMockElement>()

    const mockDoc: Record<string, any> = {
      visibilityState: 'visible',
      activeElement: null as FocusableMockElement | null,
      getElementById(id: string) {
        return id === 'app' ? mockRoot : null
      },
      addEventListener(type: string, cb: (ev: any) => void) {
        const arr = docListeners.get(type) ?? []
        arr.push(cb)
        docListeners.set(type, arr)
      },
      removeEventListener(type: string, cb: (ev: any) => void) {
        docListeners.set(
          type,
          (docListeners.get(type) ?? []).filter((fn) => fn !== cb)
        )
      }
    }

    let rawHtml = ''
    const mockRoot = Object.assign(new FocusableMockElement('DIV'), {
      innerHTML: '',
      style: { setProperty() {} },
      querySelector(sel: string) {
        const match = sel.match(
          /data-action="toggle-metric-explainer"\].*data-card-key="([^"]+)".*data-metric-key="([^"]+)"/
        )
        if (match) {
          return currentTriggerInstances.get(`${match[1]}::${match[2]}`) ?? null
        }
        const foldMatch = sel.match(
          /data-action="(toggle-healthy-metrics|toggle-bot-breakdown|toggle-prompt-preview)"\].*data-card-key="([^"]+)"/
        )
        if (foldMatch) {
          return currentTriggerInstances.get(`${foldMatch[2]}::${foldMatch[1]}`) ?? null
        }
        return null
      },
      querySelectorAll() {
        return []
      },
      addEventListener(type: string, cb: (ev: any) => void) {
        const arr = rootListeners.get(type) ?? []
        arr.push(cb)
        rootListeners.set(type, arr)
      }
    })
    Object.defineProperty(mockRoot, 'innerHTML', {
      get() {
        return rawHtml
      },
      set(nextHtml: string) {
        rawHtml = nextHtml
        // Simulate real browser behavior: setting innerHTML detaches activeElement inside root (resets focus to body/null)
        // and creates fresh DOM button instances for every toggle-metric-explainer in nextHtml!
        mockDoc.activeElement = null
        currentTriggerInstances = new Map()
        const tagRegex = /<button\b([^>]*)>/g
        let m: RegExpExecArray | null
        while ((m = tagRegex.exec(nextHtml)) !== null) {
          const attrs = m[1]
          if (attrs.includes('data-action="toggle-metric-explainer"')) {
            const cMatch = attrs.match(/data-card-key="([^"]+)"/)
            const mMatch = attrs.match(/data-metric-key="([^"]+)"/)
            if (cMatch && mMatch) {
              currentTriggerInstances.set(
                `${cMatch[1]}::${mMatch[1]}`,
                new FocusableMockElement('BUTTON', {
                  action: 'toggle-metric-explainer',
                  cardKey: cMatch[1],
                  metricKey: mMatch[1]
                })
              )
            }
          } else {
            const foldAct = attrs.match(
              /data-action="(toggle-healthy-metrics|toggle-bot-breakdown|toggle-prompt-preview)"/
            )
            const cMatch = attrs.match(/data-card-key="([^"]+)"/)
            if (foldAct && cMatch) {
              currentTriggerInstances.set(
                `${cMatch[1]}::${foldAct[1]}`,
                new FocusableMockElement('BUTTON', {
                  action: foldAct[1],
                  cardKey: cMatch[1]
                })
              )
            }
          }
        }
      }
    })

    const g = globalThis as Record<string, any>
    const saved = {
      document: g.document,
      window: g.window,
      Element: g.Element,
      HTMLElement: g.HTMLElement,
      HTMLTextAreaElement: g.HTMLTextAreaElement,
      HTMLInputElement: g.HTMLInputElement,
      HTMLSelectElement: g.HTMLSelectElement,
      HTMLButtonElement: g.HTMLButtonElement,
      orca: g.orca
    }

    try {
      g.Element = FocusableMockElement
      g.HTMLElement = FocusableMockElement
      g.HTMLTextAreaElement = class extends FocusableMockElement {}
      g.HTMLInputElement = class extends FocusableMockElement {}
      g.HTMLSelectElement = class extends FocusableMockElement {}
      g.HTMLButtonElement = class extends FocusableMockElement {}
      g.orca = bridge.orcaApi
      g.document = mockDoc
      g.window = {
        scrollY: 0,
        scrollTo() {},
        addEventListener(type: string, cb: (ev: any) => void) {
          const arr = winListeners.get(type) ?? []
          arr.push(cb)
          winListeners.set(type, arr)
        }
      }

      const { bootstrapPanel } = await import('../panel/app.mjs')
      bootstrapPanel()
      await flushMicrotasks()

      const fireClick = (target: FocusableMockElement) => {
        const ev = { target, preventDefault() {} }
        for (const cb of rootListeners.get('click') ?? []) cb(ev)
        for (const cb of docListeners.get('click') ?? []) cb(ev)
      }

      // Open Card A drawer
      fireClick(
        new FocusableMockElement('BUTTON', {
          action: 'toggle-token-drawer',
          cardKey: 'needs:uid-qa-a',
          pipelineKey: 'task:PROJ-47A'
        })
      )
      await flushMicrotasks()

      // 1) Keyboard user focuses kpiTotal button and presses Enter/Space (fires click on focused button)
      const initialKpiBtn = currentTriggerInstances.get('needs:uid-qa-a::kpiTotal')
      assert.ok(initialKpiBtn, 'kpiTotal button instance must exist')
      initialKpiBtn!.focus()
      assert.equal(mockDoc.activeElement, initialKpiBtn)

      fireClick(initialKpiBtn!)
      assert.ok(rawHtml.includes('总计（输入+输出）口径说明'), 'Enter/Space opens kpiTotal explainer')
      const reRenderedKpiBtn = currentTriggerInstances.get('needs:uid-qa-a::kpiTotal')
      assert.ok(reRenderedKpiBtn && reRenderedKpiBtn !== initialKpiBtn, 'innerHTML created fresh button node')
      assert.equal(
        mockDoc.activeElement,
        reRenderedKpiBtn,
        'renderToDom MUST restore keyboard focus onto the newly rendered kpiTotal trigger button'
      )

      // 2) Keyboard user presses Enter/Space AGAIN on the currently focused button -> collapses & keeps focus!
      fireClick(mockDoc.activeElement!)
      assert.equal(rawHtml.includes('class="explainer-popover"'), false, 'second Enter/Space collapses explainer')
      assert.equal(
        mockDoc.activeElement,
        currentTriggerInstances.get('needs:uid-qa-a::kpiTotal'),
        'focus remains on kpiTotal trigger button after collapsing'
      )

      // 3) Expand healthy metrics via keyboard (focus preserved on toggle-healthy-metrics!), then open diagnostic ? button (llmCalls), move focus away, press Escape -> returns focus to circular ? button!
      const healthyFoldBtn = currentTriggerInstances.get('needs:uid-qa-a::toggle-healthy-metrics')!
      assert.ok(healthyFoldBtn, 'healthy summary toggle button must exist')
      healthyFoldBtn.focus()
      fireClick(healthyFoldBtn)
      assert.equal(
        mockDoc.activeElement,
        currentTriggerInstances.get('needs:uid-qa-a::toggle-healthy-metrics'),
        'renderToDom MUST preserve keyboard focus on toggle-healthy-metrics button across expand'
      )

      const callsHelpBtn = currentTriggerInstances.get('needs:uid-qa-a::llmCalls')!
      assert.ok(callsHelpBtn, 'circular ? info-trigger button for llmCalls must exist after expanding healthy metrics')
      callsHelpBtn.focus()
      fireClick(callsHelpBtn)
      assert.ok(rawHtml.includes('指标 ②：LLM 呼叫次数'))
      mockDoc.activeElement = new FocusableMockElement('DIV') // focus moved off trigger
      for (const cb of docListeners.get('keydown') ?? []) {
        cb({ key: 'Escape', preventDefault() {} })
      }
      assert.equal(rawHtml.includes('class="explainer-popover"'), false)
      assert.equal(
        mockDoc.activeElement,
        currentTriggerInstances.get('needs:uid-qa-a::llmCalls'),
        'Escape must return keyboard focus to the diagnostic metric ? trigger button'
      )

      // 4) Open kpiCacheRead explainer, activate close-metric-explainer ("收起 ✕") -> closes & returns focus to kpiCacheRead trigger!
      const cacheBtn = currentTriggerInstances.get('needs:uid-qa-a::kpiCacheRead')!
      cacheBtn.focus()
      fireClick(cacheBtn)
      assert.ok(rawHtml.includes('整链缓存命中 (cacheRead) 口径说明'))
      const closeBtn = new FocusableMockElement('BUTTON', {
        action: 'close-metric-explainer',
        cardKey: 'needs:uid-qa-a'
      })
      closeBtn.focus()
      fireClick(closeBtn)
      assert.equal(rawHtml.includes('class="explainer-popover"'), false)
      assert.equal(
        mockDoc.activeElement,
        currentTriggerInstances.get('needs:uid-qa-a::kpiCacheRead'),
        'activating close-metric-explainer must return keyboard focus to the kpiCacheRead trigger button'
      )

      for (const cb of winListeners.get('pagehide') ?? []) cb({})
    } finally {
      Object.assign(g, saved)
    }
  })

  test('REQ-48 (AC-01 ~ AC-05): retires Node Inspector per-node Token block, prioritizes abnormal metrics while folding healthy metrics into a single green summary bar, compacts breakpoint rows without 断层诱因 prefix, collapses per-bot breakdown by default, strips internal debug copy, softens ? triggers, and preserves drafts', async () => {
    const NOW = 1_700_800_000_000
    const cssText = await fs.readFile(path.resolve(process.cwd(), 'panel/styles.css'), 'utf8')
    assert.equal(/cursor:\s*help\b/.test(cssText), false, 'AC-01: zero static cursor: help in styles.css')
    assert.equal(cssText.includes('.inspector-token-'), false, 'AC-01: retired .inspector-token-* CSS removed')

    const mixedItem = makeItem({
      uid: 'uid-req-48',
      number: 48,
      taskKey: 'PROJ-48',
      pipelineKey: 'task:PROJ-48',
      title: '[PROJ-48] 精简流程卡片并重构 Token 全景面板',
      botId: 'bot-dev',
      botName: 'dev-bot',
      questions: [
        {
          prompt: '是否按异常优先折叠方案推进？',
          multi: true,
          options: [{ label: '确认推进' }, { label: '同步回归单测' }]
        }
      ],
      relayChain: [
        {
          nodeId: 'dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'chat-dev-48',
          chatAvailable: true,
          handedOffAt: NOW - 15_000,
          handoffSummary: null,
          assignmentSummary: '重构面板信息架构',
          links: [{ kind: 'pr', label: 'PR #27', url: 'https://github.com/example/repo/pull/27' }]
        },
        {
          nodeId: 'qa:1',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-qa-48',
          chatAvailable: true,
          handedOffAt: NOW - 60_000,
          handoffSummary: null,
          links: []
        }
      ],
      tokenBadge: {
        pipelineKey: 'task:PROJ-48',
        tone: 'warning',
        llmCalls: 38,
        totalInputTokens: 640_000,
        totalOutputTokens: 20_000,
        totalCacheReadTokens: 480_000,
        peakContextTokens: 86_600,
        over200kCalls: 0,
        cacheHitRate: 62.5,
        overallCacheHitRate: 75,
        warmLlmCalls: 36,
        ttlCacheDropCount: 0,
        hotCacheBreakCount: 1,
        spikeCount: 0,
        isEstimated: false,
        alerts: ['high_calls', 'low_cache'],
        peakNodeCalls: 31,
        peakNodeLabel: 'dev-bot',
        callAlertTone: 'warning'
      }
    })

    const allGreenPipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-48-GREEN',
      taskKey: 'PROJ-48-GREEN',
      title: '[PROJ-48-GREEN] 全绿灯健康执行链',
      status: 'working',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-green',
      itemNumber: 49,
      relayChain: [
        {
          nodeId: 'gdev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-green',
          chatAvailable: true,
          handedOffAt: NOW - 10_000,
          handoffSummary: null,
          links: []
        }
      ],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 5_000,
      tokenBadge: {
        pipelineKey: 'task:PROJ-48-GREEN',
        tone: 'healthy',
        llmCalls: 12,
        totalInputTokens: 180_000,
        totalOutputTokens: 6_000,
        totalCacheReadTokens: 158_400,
        peakContextTokens: 54_200,
        over200kCalls: 0,
        cacheHitRate: 91.5,
        overallCacheHitRate: 88,
        warmLlmCalls: 11,
        ttlCacheDropCount: 0,
        hotCacheBreakCount: 0,
        spikeCount: 0,
        isEstimated: false,
        alerts: [],
        peakNodeCalls: 12,
        peakNodeLabel: 'dev-bot',
        callAlertTone: 'healthy'
      }
    }

    const details: Record<string, PipelineTokenDiagnosisDetail> = {
      'task:PROJ-48': {
        pipelineKey: 'task:PROJ-48',
        taskKey: 'PROJ-48',
        title: mixedItem.title,
        badge: mixedItem.tokenBadge!,
        sources: ['Antigravity', 'Claude Code'],
        cacheHitCount: 3,
        totalSessionsCount: 2,
        degradedNodes: [],
        nodeCallsBreakdown: [
          { nodeLabel: 'dev-bot', llmCalls: 31, peakSessionCalls: 31, baselineLimit: 25, tone: 'warning' },
          { nodeLabel: 'qa-bot', llmCalls: 7, peakSessionCalls: 7, baselineLimit: 40, isExperiential: true, tone: 'healthy' }
        ],
        cacheBreakpoints: [
          {
            nodeLabel: 'dev-bot',
            stepLabel: 'Step #33',
            prevHitRatePct: 96.8,
            currHitRatePct: 0,
            coldInputTokens: 69_500,
            pauseSeconds: 65,
            category: 'hot_prefix_break',
            deltaMs: 65_000,
            reason: '热执行期内（间隔 65s ≤ 5m TTL）缓存骤降，疑似动态系统提示词或工具列表变更击穿前缀'
          }
        ],
        spikes: [],
        nodeModels: [
          {
            nodeLabel: 'dev-bot',
            provider: 'antigravity',
            model: 'gemini-4-carbon',
            tier: 'heavy',
            llmCalls: 31,
            totalInputTokens: 520_000,
            totalOutputTokens: 16_000,
            cacheReadTokens: 390_000,
            cacheHitRate: 75,
            thinkingTokens: 8_600,
            thinkingRatioPct: 54,
            quality: 'exact',
            sourceHint: null,
            tierHint: null
          },
          {
            nodeLabel: 'qa-bot',
            provider: 'claude',
            model: 'claude-sonnet-4-6',
            tier: 'standard',
            llmCalls: 7,
            totalInputTokens: 120_000,
            totalOutputTokens: 4_000,
            cacheReadTokens: 90_000,
            cacheHitRate: 75,
            thinkingTokens: 0,
            thinkingRatioPct: 0,
            quality: 'exact',
            sourceHint: null,
            tierHint: null
          }
        ],
        botSummaries: [
          {
            botKey: 'bot:bot-dev-a',
            botId: 'bot-dev-a',
            displayName: 'dev-bot',
            nodeIds: ['dev:1'],
            rounds: [1],
            llmCalls: 31,
            totalInputTokens: 520_000,
            totalOutputTokens: 16_000,
            cacheReadTokens: 390_000,
            cacheHitRate: 75,
            totalTokens: 536_000,
            quality: 'exact',
            models: [
              {
                provider: 'antigravity',
                model: 'gemini-4-carbon',
                tier: 'heavy',
                llmCalls: 31,
                totalInputTokens: 520_000,
                totalOutputTokens: 16_000,
                cacheReadTokens: 390_000,
                cacheHitRate: 75,
                totalTokens: 536_000,
                thinkingTokens: 8_600,
                thinkingRatioPct: 54,
                quality: 'exact',
                scopeLabels: ['R1']
              }
            ]
          },
          {
            botKey: 'bot:bot-dev-b',
            botId: 'bot-dev-b',
            displayName: 'dev-bot',
            nodeIds: ['qa:1'],
            rounds: [1],
            llmCalls: 7,
            totalInputTokens: 120_000,
            totalOutputTokens: 4_000,
            cacheReadTokens: 90_000,
            cacheHitRate: 75,
            totalTokens: 124_000,
            quality: 'exact',
            models: [
              {
                provider: 'claude',
                model: 'claude-sonnet-4-6',
                tier: 'standard',
                llmCalls: 7,
                totalInputTokens: 120_000,
                totalOutputTokens: 4_000,
                cacheReadTokens: 90_000,
                cacheHitRate: 75,
                totalTokens: 124_000,
                thinkingTokens: 0,
                thinkingRatioPct: 0,
                quality: 'exact',
                scopeLabels: ['R1']
              }
            ]
          }
        ],
        optimizationPrompt: '# PROJ-48 Prompt'
      },
      'task:PROJ-48-GREEN': {
        pipelineKey: 'task:PROJ-48-GREEN',
        taskKey: 'PROJ-48-GREEN',
        title: allGreenPipe.title,
        badge: allGreenPipe.tokenBadge!,
        sources: ['Claude Code'],
        cacheHitCount: 1,
        totalSessionsCount: 1,
        degradedNodes: [],
        nodeCallsBreakdown: [
          { nodeLabel: 'dev-bot', llmCalls: 12, peakSessionCalls: 12, baselineLimit: 25, tone: 'healthy' }
        ],
        cacheBreakpoints: [],
        spikes: [],
        nodeModels: [
          {
            nodeLabel: 'dev-bot',
            provider: 'claude',
            model: 'claude-sonnet-4-6',
            tier: 'standard',
            llmCalls: 12,
            totalInputTokens: 180_000,
            totalOutputTokens: 6_000,
            cacheReadTokens: 158_400,
            cacheHitRate: 88,
            thinkingTokens: 1_800,
            thinkingRatioPct: 30,
            quality: 'exact',
            sourceHint: null,
            tierHint: null
          }
        ],
        optimizationPrompt: '# PROJ-48-GREEN Prompt'
      }
    }

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [mixedItem],
            activePipelines: [allGreenPipe]
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} }),
        'inbox.getTokenDiagnosis': (raw) => details[(raw as { pipelineKey: string }).pipelineKey],
        'inbox.getAgentsMdContext': () => ({ repos: [], defaultRepoId: null, diagnosticRules: [] })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    const sliceCard = (cardKey: string) => {
      const marker = `data-card-key="${cardKey}"`
      const start = html.indexOf(marker)
      assert.ok(start >= 0, `card ${cardKey} must exist`)
      const end = html.indexOf('</article>', start)
      return html.slice(start, end + '</article>'.length)
    }

    // Enter draft & multi-select choices on mixedItem before any drawer/fold interaction
    ctrl.setDraft('uid-req-48', '保留自定义审批草稿零丢失')
    ctrl.toggleMultiOptionByIndex('uid-req-48', 0, 0, true)
    ctrl.toggleMultiOptionByIndex('uid-req-48', 0, 1, true)

    // AC-01: Node Inspector renders core business info (承接事项, PR #27) and ZERO 本棒 Token / inspector-token-*
    assert.ok(html.includes('重构面板信息架构'))
    assert.ok(html.includes('PR #27'))
    assert.equal(html.includes('inspector-token-'), false)
    assert.equal(html.includes('本棒 Token'), false)
    assert.equal(html.includes('cursor: help'), false)

    // Open mixed drawer (2 abnormal: llmCalls + cacheHit; 3 healthy: over200k + spikes + modelThinking)
    await ctrl.toggleTokenDrawer('needs:uid-req-48', 'task:PROJ-48')
    await flushMicrotasks()
    let mixedHtml = sliceCard('needs:uid-req-48')

    // AC-01 still holds after drawer detail loads & across node switches
    ctrl.selectNode('needs:uid-req-48', 'qa:1')
    assert.equal(html.includes('inspector-token-'), false)
    ctrl.selectNode('needs:uid-req-48', 'dev:1')
    mixedHtml = sliceCard('needs:uid-req-48')

    // AC-02 (mixed): Only 2 abnormal .metric-box cards render by default; 3 healthy items fold into 1 green summary bar
    assert.equal((mixedHtml.match(/<div class="metric-box\b/g) ?? []).length, 2, 'only 2 abnormal metrics render expanded by default')
    assert.ok(mixedHtml.includes('LLM 呼叫次数'))
    assert.ok(mixedHtml.includes('Prompt Cache 命中率（热轮次）'))
    assert.ok(
      mixedHtml.includes('3 项指标正常（峰值 86.6k · 0 突刺 · Thinking 43%）'),
      '3 healthy metrics fold into compact green summary bar with peak, spikes, and weighted Thinking %'
    )
    assert.match(mixedHtml, /data-action="toggle-healthy-metrics"[\s\S]*?aria-expanded="false"/)

    // AC-03: Compact single-line breakpoint row without "断层诱因：" prefix, preserving Step, type, interval, hit-rate drop, and cold input
    assert.equal(mixedHtml.includes('断层诱因'), false, 'redundant 断层诱因： prefix must be removed')
    assert.ok(mixedHtml.includes('is-compact-line'))
    assert.ok(mixedHtml.includes('Step #33'))
    assert.ok(mixedHtml.includes('🔴热执行前缀击穿'))
    assert.ok(mixedHtml.includes('间隔 65s'))
    assert.ok(mixedHtml.includes('96.8%→0% (+69.5k 冷输入)'))

    // AC-04: Bot breakdown defaults to collapsed with node & call summary; expanding reveals PR #26 distinct-botId isolation & single-model inline deduplication
    assert.ok(mixedHtml.includes('按 Bot 节点消耗明细（2 节点 · 38 次调用）'))
    assert.match(mixedHtml, /data-action="toggle-bot-breakdown"[\s\S]*?aria-expanded="false"/)
    assert.equal(mixedHtml.includes('bot-breakdown-group'), false, 'bot breakdown rows hidden while collapsed')

    ctrl.toggleBotBreakdown('needs:uid-req-48')
    mixedHtml = sliceCard('needs:uid-req-48')
    assert.match(mixedHtml, /data-action="toggle-bot-breakdown"[\s\S]*?aria-expanded="true"/)
    const botGroups = mixedHtml.split('<div class="bot-breakdown-group">').slice(1)
    assert.equal(botGroups.length, 2, 'same-name dev-bot with distinct botId (bot-dev-a vs bot-dev-b) must stay 2 separate rows')
    assert.ok(botGroups[0].includes('bot-inline-model') && !botGroups[0].includes('bot-model-subrow'))
    assert.equal((botGroups[0].match(/520\.0k/g) ?? []).length, 1, 'single-model input 520.0k appears only once')

    // Expand & collapse healthy metrics; verify explainer inside healthy metric cleans up when healthy section collapses
    ctrl.toggleHealthyMetrics('needs:uid-req-48')
    mixedHtml = sliceCard('needs:uid-req-48')
    assert.equal((mixedHtml.match(/<div class="metric-box\b/g) ?? []).length, 5, 'expanding healthy bar reveals all 5 metric boxes')
    ctrl.toggleMetricExplainer('needs:uid-req-48', 'modelThinking')
    assert.equal(ctrl.getState().hasOpenMetricExplainer, true)
    ctrl.toggleHealthyMetrics('needs:uid-req-48')
    mixedHtml = sliceCard('needs:uid-req-48')
    assert.equal((mixedHtml.match(/<div class="metric-box\b/g) ?? []).length, 2)
    assert.equal(ctrl.getState().hasOpenMetricExplainer, false, 'collapsing healthy fold must clear open explainer inside it')

    // AC-02 (all-green chain): 0 abnormal metric boxes by default, single green summary bar for all 5 metrics, expandable on click
    await ctrl.toggleTokenDrawer('active:task:PROJ-48-GREEN', 'task:PROJ-48-GREEN')
    await flushMicrotasks()
    let greenHtml = sliceCard('active:task:PROJ-48-GREEN')
    assert.equal((greenHtml.match(/<div class="metric-box\b/g) ?? []).length, 0, 'all-green chain renders 0 expanded metric boxes by default')
    assert.ok(greenHtml.includes('5 项指标正常（峰值 54.2k · 峰值 12 呼 · 缓存 91.5% · 0 突刺 · Thinking 30%）'))
    ctrl.toggleHealthyMetrics('active:task:PROJ-48-GREEN')
    greenHtml = sliceCard('active:task:PROJ-48-GREEN')
    assert.equal((greenHtml.match(/<div class="metric-box\b/g) ?? []).length, 5, 'all-green summary bar expands to 5 metric boxes on click')

    // AC-05: Zero internal debug copy, softened circular ? button (no "? 说明"), zero currency symbols, and 100% draft/selection preservation
    assert.equal(html.includes('三级模型回退解析'), false)
    assert.equal(html.includes('resumeCursor'), false)
    assert.equal(html.includes('journal_items'), false)
    assert.equal(html.includes('指纹缓存命中'), false)
    assert.equal(html.includes('>? 说明<'), false, 'noisy "? 说明" pill text must be replaced by circular "?" icon button')
    assert.match(html, /class="info-trigger[^"]*"[^>]*>\?<\/button>/)
    assert.equal(/[$¥]|\b(?:USD|RMB)\b/.test(html), false, 'zero currency or fee conversion symbols')

    assert.equal(ctrl.getState().draftsByUid['uid-req-48'], '保留自定义审批草稿零丢失')
    assert.deepEqual(ctrl.getState().selectionsByUid['uid-req-48'], {
      0: ['确认推进', '同步回归单测']
    })

    ctrl.dispose()
  })

  test('REQ-49 (AC-01, AC-02 & AC-03): panel labels reused parent session clearly without double-counting Token, keeps open-chat jump working, isolates foreign PRs, and preserves drafts', async () => {
    const NOW = 1_700_700_000_000

    const pendingItem = makeItem({
      uid: 'uid-req-49-draft',
      number: 90,
      botId: 'bot-pm',
      botName: 'pm-bot',
      chatId: 'chat-pm-90',
      title: '[PROJ-REQ-90] 待拍板草稿保护校验',
      taskKey: 'PROJ-REQ-90',
      pipelineKey: 'task:PROJ-REQ-90'
    })

    const reusedWithWorkerPipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-REQ-42',
      taskKey: 'PROJ-REQ-42',
      title: '优化共享会话去重与防串台',
      status: 'worker_running',
      currentBotId: 'bot-lead',
      currentBotName: 'lead-bot',
      currentChatId: 'chat-lead-351',
      itemNumber: null,
      updatedAt: NOW - 15_000,
      waitingNote: null,
      externalLinks: [
        {
          kind: 'pr',
          label: 'PR #15',
          url: 'https://github.com/example/repo/pull/15'
        }
      ],
      workerPods: [
        {
          podId: 'pod-req-42',
          status: 'running',
          agentName: 'antigravity',
          branch: 'dev-bot/task-proj-req-42',
          taskSummary: '[PROJ-REQ-42] 优化共享会话去重与防串台',
          startedAt: NOW - 20_000,
          terminalHandle: 'term-42',
          worktreeId: 'wt-42',
          workspaceKind: 'worktree',
          hostId: 'local'
        }
      ],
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
          handedOffAt: NOW - 25_000,
          handoffSummary: '发起需求',
          links: []
        },
        {
          nodeId: 'bot-lead:1',
          roleKind: 'bot',
          botId: 'bot-lead',
          displayName: 'lead-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-lead-351',
          chatAvailable: true,
          handedOffAt: NOW - 15_000,
          handoffSummary: '[PROJ-REQ-42] 优化共享会话去重与防串台',
          assignmentSummary: '优化共享会话去重与防串台',
          outputMarkdown: '[PROJ-REQ-42] Worker 正在执行修复',
          itemNumber: null,
          itemStatus: null,
          sharedSession: true,
          reusedSession: true,
          primaryPipelineKey: 'task:PROJ-REQ-44',
          primaryTaskKey: 'PROJ-REQ-44',
          workerPods: [
            {
              podId: 'pod-req-42',
              status: 'running',
              agentName: 'antigravity',
              branch: 'dev-bot/task-proj-req-42',
              taskSummary: '[PROJ-REQ-42] 优化共享会话去重与防串台',
              startedAt: NOW - 20_000,
              terminalHandle: 'term-42',
              worktreeId: 'wt-42',
              workspaceKind: 'worktree',
              hostId: 'local'
            }
          ],
          links: [
            {
              kind: 'pr',
              label: 'PR #15',
              url: 'https://github.com/example/repo/pull/15'
            }
          ]
        }
      ],
      tokenBadge: {
        pipelineKey: 'task:PROJ-REQ-42',
        tone: 'healthy',
        llmCalls: 3,
        peakNodeCalls: 3,
        peakNodeLabel: 'lead-bot/antigravity',
        callAlertTone: 'healthy',
        totalInputTokens: 45_000,
        totalOutputTokens: 1_500,
        totalCacheReadTokens: 36_000,
        peakContextTokens: 18_000,
        over200kCalls: 0,
        cacheHitRate: 100,
        overallCacheHitRate: 80,
        warmLlmCalls: 2,
        spikeCount: 0,
        isEstimated: false,
        alerts: [],
        reusedSessionCount: 1,
        reusedPrimaryTaskKeys: ['PROJ-REQ-44']
      }
    }

    const reusedZeroOwnBillPipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-REQ-45',
      taskKey: 'PROJ-REQ-45',
      title: '刚启动尚未落盘专属账单的子任务',
      status: 'worker_running',
      currentBotId: 'bot-lead',
      currentBotName: 'lead-bot',
      currentChatId: 'chat-lead-351',
      itemNumber: null,
      updatedAt: NOW - 10_000,
      waitingNote: null,
      externalLinks: [],
      workerPods: [],
      relayChain: [
        {
          nodeId: 'bot-lead:0',
          roleKind: 'bot',
          botId: 'bot-lead',
          displayName: 'lead-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-lead-351',
          chatAvailable: true,
          handedOffAt: NOW - 10_000,
          handoffSummary: '刚启动尚未落盘专属账单的子任务',
          assignmentSummary: '刚启动尚未落盘专属账单的子任务',
          sharedSession: true,
          reusedSession: true,
          primaryPipelineKey: 'task:PROJ-REQ-44',
          primaryTaskKey: 'PROJ-REQ-44',
          links: []
        }
      ],
      tokenBadge: {
        pipelineKey: 'task:PROJ-REQ-45',
        tone: 'unavailable',
        llmCalls: 0,
        totalInputTokens: 0,
        totalOutputTokens: 0,
        peakContextTokens: 0,
        over200kCalls: 0,
        cacheHitRate: null,
        spikeCount: 0,
        isEstimated: false,
        alerts: [],
        reusedSessionCount: 1,
        reusedPrimaryTaskKeys: ['PROJ-REQ-44']
      }
    }

    const primaryCompletedPipe = {
      pipelineKey: 'task:PROJ-REQ-44',
      taskKey: 'PROJ-REQ-44',
      title: '协调归档结案',
      status: 'done' as const,
      currentBotId: 'bot-lead',
      currentBotName: 'lead-bot',
      currentChatId: 'chat-lead-351',
      itemNumber: 351,
      closeNote: '已完成 PR #14 归档结案',
      completedAt: NOW - 60_000,
      updatedAt: NOW - 60_000,
      externalLinks: [
        {
          kind: 'pr' as const,
          label: 'PR #14',
          url: 'https://github.com/example/repo/pull/14'
        }
      ],
      relayChain: [
        {
          nodeId: 'bot-lead:0',
          roleKind: 'bot' as const,
          botId: 'bot-lead',
          displayName: 'lead-bot',
          visualState: 'completed' as const,
          round: 1,
          chatId: 'chat-lead-351',
          chatAvailable: true,
          handedOffAt: NOW - 60_000,
          handoffSummary: '已完成 PR #14 归档结案',
          assignmentSummary: '协调归档结案',
          outputMarkdown: '已完成 PR #14 归档结案',
          itemNumber: 351,
          itemStatus: 'done' as const,
          sharedSession: true,
          links: [
            {
              kind: 'pr' as const,
              label: 'PR #14',
              url: 'https://github.com/example/repo/pull/14'
            }
          ]
        }
      ],
      tokenBadge: {
        pipelineKey: 'task:PROJ-REQ-44',
        tone: 'healthy' as const,
        llmCalls: 9,
        peakNodeCalls: 9,
        peakNodeLabel: 'lead-bot',
        callAlertTone: 'healthy' as const,
        totalInputTokens: 1_170_000,
        totalOutputTokens: 4_100,
        totalCacheReadTokens: 1_150_000,
        peakContextTokens: 165_000,
        over200kCalls: 0,
        cacheHitRate: 98.3,
        overallCacheHitRate: 98.3,
        warmLlmCalls: 8,
        spikeCount: 0,
        isEstimated: false,
        alerts: []
      }
    }

    const openedChats: Array<{ botId: string; chatId: string }> = []
    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [pendingItem],
            activePipelines: [reusedWithWorkerPipe, reusedZeroOwnBillPipe],
            completedPipelines: [primaryCompletedPipe]
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} }),
        'inbox.openChat': (raw) => {
          openedChats.push(raw as { botId: string; chatId: string })
          return { ok: true }
        },
        'inbox.getTokenDiagnosis': (raw) => {
          const pk = (raw as { pipelineKey: string }).pipelineKey
          if (pk === 'task:PROJ-REQ-42') {
            return {
              pipelineKey: 'task:PROJ-REQ-42',
              taskKey: 'PROJ-REQ-42',
              title: reusedWithWorkerPipe.title,
              badge: reusedWithWorkerPipe.tokenBadge!,
              sources: ['Claude Code'],
              cacheHitCount: 1,
              totalSessionsCount: 1,
              degradedNodes: [],
              nodeCallsBreakdown: [
                {
                  nodeLabel: 'lead-bot/antigravity',
                  llmCalls: 3,
                  peakSessionCalls: 3,
                  baselineLimit: 25,
                  tone: 'healthy'
                }
              ],
              cacheBreakpoints: [],
              spikes: [],
              nodeModels: [
                {
                  nodeLabel: 'lead-bot/antigravity',
                  provider: 'claude',
                  model: 'claude-sonnet-4-6',
                  tier: 'standard',
                  llmCalls: 3,
                  totalInputTokens: 45_000,
                  totalOutputTokens: 1_500,
                  cacheReadTokens: 36_000,
                  cacheHitRate: 80,
                  thinkingTokens: 0,
                  thinkingRatioPct: 0,
                  quality: 'exact',
                  sourceHint: null,
                  tierHint: null
                }
              ],
              optimizationPrompt: '# PROJ-REQ-42 Prompt'
            }
          }
          throw new Error(`unexpected pipelineKey: ${pk}`)
        },
        'inbox.getAgentsMdContext': () => ({ repos: [], inferredRepoId: null, diagnosticRules: [] })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // Expand completed zone as well so both primary and reused cards are visible in DOM
    if (ctrl.getState().collapsedZones.completed) {
      ctrl.toggleZone('completed')
    }
    ctrl.setDraft('uid-req-49-draft', '跨会话切换草稿保留')

    const sliceCard = (cardKey: string) => {
      const marker = `data-card-key="${cardKey}"`
      const start = html.indexOf(marker)
      assert.ok(start >= 0, `card ${cardKey} must exist`)
      const end = html.indexOf('</article>', start)
      return html.slice(start, end + '</article>'.length)
    }

    const req42HtmlBefore = sliceCard('active:task:PROJ-REQ-42')
    const req45Html = sliceCard('active:task:PROJ-REQ-45')
    const req44Html = sliceCard('completed:task:PROJ-REQ-44')

    // 1. Reused parent node displays concise badge + clear Chinese explanation without double-counting 9 calls / 1.18M
    assert.ok(req42HtmlBefore.includes('node-reused-tag'))
    assert.ok(req42HtmlBefore.includes('复用会话'))
    assert.ok(
      req42HtmlBefore.includes('复用协调会话 · Token 已计入主链路 PROJ-REQ-44（不重复计费）'),
      'Node Inspector must clearly explain reused session Token attribution'
    )
    assert.ok(req42HtmlBefore.includes('🟢 3 呼'), 'badge shows only REQ-42 own 3 worker calls, not 9+3=12')
    assert.equal(req42HtmlBefore.includes('9 呼'), false)
    assert.equal(req42HtmlBefore.includes('PR #14'), false, 'foreign PR #14 must not appear on REQ-42 card')
    assert.ok(req42HtmlBefore.includes('PR #15'), 'REQ-42 own worker PR #15 renders cleanly')

    // 2. Zero-own-bill reused card displays clear reused badge instead of misleading duplicate count
    assert.ok(req45Html.includes('🔗 复用会话 · 已计主链'))
    assert.ok(req45Html.includes('复用协调会话 · Token 已计入主链路 PROJ-REQ-44（不重复计费）'))

    // 3. Primary owner card `PROJ-REQ-44 #351` retains its 9 calls & PR #14 without reused warning
    assert.ok(req44Html.includes('🟢 9 呼'))
    assert.ok(req44Html.includes('#351'))
    assert.ok(req44Html.includes('PR #14'))
    assert.equal(req44Html.includes('inspector-reused-note'), false)

    // 4. Open-chat button on reused parent session remains enabled and jumps to `chat-lead-351`
    assert.match(
      req42HtmlBefore,
      /data-action="open-chat"\s+data-bot-id="bot-lead"\s+data-chat-id="chat-lead-351"[\s\S]*?>↗ 打开该会话<\/button>/
    )
    await ctrl.openChat('bot-lead', 'chat-lead-351')
    assert.deepEqual(openedChats, [{ botId: 'bot-lead', chatId: 'chat-lead-351' }])

    // 5. Opening Token drawer on reused card shows `.drawer-reused-banner` & accurate 46.5k total (not 1.18M), zero currency symbols, and preserves drafts
    await ctrl.toggleTokenDrawer('active:task:PROJ-REQ-42', 'task:PROJ-REQ-42')
    await flushMicrotasks()
    const req42HtmlAfter = sliceCard('active:task:PROJ-REQ-42')
    assert.ok(req42HtmlAfter.includes('drawer-reused-banner'))
    assert.ok(
      req42HtmlAfter.includes('共享父会话 Token 已计入主链路 PROJ-REQ-44（不重复计费）')
    )
    assert.ok(req42HtmlAfter.includes('共 3 次调用'))
    assert.ok(req42HtmlAfter.includes('46.5k'))
    assert.equal(req42HtmlAfter.includes('1.18M'), false)
    assert.equal(html.includes('inspector-token-'), false)
    assert.equal(/[$¥]|\b(?:USD|RMB)\b/.test(html), false)
    assert.equal(ctrl.getState().draftsByUid['uid-req-49-draft'], '跨会话切换草稿保留')

    ctrl.dispose()
  })

  test('ORCA-NEEDS-YOU-INBOX-REQ-56 QA Round 1 Regression [P2-1]: botless standalone completed worker disables open-chat button and avoids fake worker avatar requests', async () => {
    const NOW = 1_780_200_000_000
    const avatarRequests: string[][] = []
    const openedChats: Array<{ botId: string; chatId: string }> = []

    const botlessCompletedPipe = {
      pipelineKey: 'task:PLAIN-301',
      taskKey: 'PLAIN-301',
      title: 'Standalone workspace refactor',
      status: 'done' as const,
      currentBotId: '',
      currentBotName: 'Worker',
      currentChatId: 'user-plain-chat-id',
      itemNumber: null,
      closeNote: 'Completed standalone refactor cleanly.',
      completedAt: NOW - 15_000,
      updatedAt: NOW - 15_000,
      externalLinks: [],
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
          handedOffAt: NOW - 60_000,
          handoffSummary: '发起需求',
          links: []
        },
        {
          nodeId: 'worker:1',
          roleKind: 'bot' as const,
          botId: null,
          displayName: 'Worker',
          visualState: 'completed' as const,
          round: 1,
          chatId: 'user-plain-chat-id',
          chatAvailable: false,
          handedOffAt: NOW - 60_000,
          handoffSummary: 'Completed standalone refactor cleanly.',
          assignmentSummary: 'Standalone workspace refactor',
          outputMarkdown: 'Completed standalone refactor cleanly.',
          links: []
        }
      ]
    }

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [],
            activePipelines: [],
            completedPipelines: [botlessCompletedPipe]
          }),
        'inbox.getBotAvatars': (raw) => {
          const ids = ((raw as { botIds?: string[] })?.botIds ?? []).slice()
          avatarRequests.push(ids)
          return { avatars: {} }
        },
        'inbox.openChat': (raw) => {
          openedChats.push(raw as { botId: string; chatId: string })
          return { ok: true }
        }
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    if (ctrl.getState().collapsedZones.completed) {
      ctrl.toggleZone('completed')
    }

    assert.equal(
      avatarRequests.length,
      0,
      'Botless standalone completed cards must not request getBotAvatars for fake worker IDs'
    )
    assert.match(
      html,
      /data-action="open-chat"\s+data-bot-id=""\s+data-chat-id="user-plain-chat-id"\s+title="该独立任务无归属 Bot，无法通过 Bot 会话跳转"\s+disabled\s*>↗ 打开该会话<\/button>/,
      'Open-chat button must be safely disabled with explanatory title when node has no real Bot'
    )
    assert.equal(openedChats.length, 0)

    ctrl.dispose()
  })

  test('REQ-63 AC-3 & AC-4 (panel): renders automation/system 1st-hop trigger nodes (including ensureNeedsYouChain fallback) while preserving human owner 1st hop', async () => {
    // 1) NeedsYou item with empty `relayChain` but `triggerKind: 'automation'` -> `ensureNeedsYouChain` must NOT overwrite back to '你'
    const autoFallbackItem = makeItem({
      uid: 'uid-auto-fallback',
      number: 631,
      botId: 'bot-ops',
      botName: 'ops-bot',
      chatId: 'chat-auto-631',
      title: '[OPS-631] 定时巡检异常待确认',
      triggerKind: 'automation',
      relayChain: []
    })
    // 2) Active pipeline with explicit `roleKind: 'system'` 1st hop
    const sysActivePipe: ActivePipelineItem = {
      pipelineKey: 'task:OPS-632',
      taskKey: 'OPS-632',
      title: '自动告警自愈',
      status: 'working',
      currentBotId: 'bot-ops',
      currentBotName: 'ops-bot',
      currentChatId: 'chat-sys-632',
      itemNumber: 632,
      triggerKind: 'system',
      updatedAt: NOW - 3_000,
      waitingNote: null,
      externalLinks: [],
      workerPods: [],
      relayChain: [
        {
          nodeId: 'origin:0',
          roleKind: 'system',
          botId: null,
          displayName: '自动化触发',
          visualState: 'completed',
          round: 1,
          chatId: null,
          chatAvailable: false,
          handedOffAt: NOW - 15_000,
          handoffSummary: '系统告警触发',
          assignmentSummary: '系统告警触发',
          outputMarkdown: null,
          links: []
        },
        {
          nodeId: 'bot-ops:1',
          roleKind: 'bot',
          botId: 'bot-ops',
          displayName: 'ops-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-sys-632',
          chatAvailable: true,
          handedOffAt: NOW - 3_000,
          handoffSummary: '执行自愈中',
          assignmentSummary: '自动告警自愈',
          outputMarkdown: null,
          links: []
        }
      ]
    }
    // 3) Human-initiated NeedsYou item (`relayChain: []`, no `triggerKind`) -> keeps '你'
    const humanItem = makeItem({
      uid: 'uid-human-633',
      number: 633,
      botId: 'bot-dev',
      botName: 'dev-bot',
      chatId: 'chat-human-633',
      title: '[PROJ-633] 人工需求审批',
      relayChain: []
    })

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [autoFallbackItem, humanItem],
            activePipelines: [sysActivePipe],
            completedPipelines: []
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    assert.ok(html.includes('avatar-automation') && html.includes('⏰'), 'Automation 1st hop must render ⏰ avatar-automation badge')
    assert.ok(html.includes('定时任务'), 'Automation 1st hop must display 定时任务 instead of 你')
    assert.ok(html.includes('avatar-system') && html.includes('⚡'), 'System 1st hop must render ⚡ avatar-system badge')
    assert.ok(html.includes('自动化触发'), 'System 1st hop must display 自动化触发')
    assert.ok(html.includes('avatar-owner') && html.includes('👤') && html.includes('>你<'), 'Human-initiated chain must still render 👤 你')

    // Inspecting the automation 1st hop shows its trigger summary and NO open-chat button
    ctrl.selectNode('needs:uid-auto-fallback', 'origin:0')
    assert.ok(html.includes('触发定时巡检/自动调度'), 'Selecting automation origin:0 must display automation trigger summary')

    ctrl.dispose()
  })

  test('REQ-64 (AC-1 & AC-2): running structworker focus feedback, settled/cleaned-worktree coordinator chat fallback, explicit botless degraded reason, and draft preservation', async () => {
    const NOW = 1_776_900_000_000
    const openChatCalls: Array<{ botId: string; chatId: string }> = []
    const focusCalls: Array<Record<string, unknown>> = []
    let nextFocusMethod: 'terminal' | 'worktree' = 'terminal'

    const approvalItem = makeItem({
      uid: 'uid-req64-draft',
      number: 64,
      botId: 'bot-dev',
      botName: 'dev-bot',
      chatId: 'chat-coord-64',
      title: '[ORCA-NEEDS-YOU-INBOX-REQ-64] 优化聚焦与降级体验',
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
          handedOffAt: NOW - 40_000,
          handoffSummary: '发起优化',
          outputMarkdown: null,
          links: []
        },
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'chat-coord-64',
          chatAvailable: true,
          handedOffAt: NOW - 10_000,
          handoffSummary: null,
          outputMarkdown: '请确认方案',
          links: [],
          workerPods: [
            {
              podId: 'pod-running-struct',
              status: 'running',
              agentName: 'codex-builder',
              branch: 'feat/req-64',
              taskSummary: '运行中带 structworker 句柄',
              startedAt: NOW - 12_000,
              terminalHandle: 'structworker_11111111-2222-3333-4444-555555555555',
              worktreeId: 'repo-inbox::/tmp/ws/orca-needs-you-inbox/task-req-64',
              workspaceKind: 'worktree',
              hostId: 'local'
            },
            {
              podId: 'pod-running-wt-only',
              status: 'running',
              agentName: 'claude-reviewer',
              branch: 'feat/req-64',
              taskSummary: '运行中无独立终端句柄',
              startedAt: NOW - 11_000,
              terminalHandle: null,
              worktreeId: 'repo-inbox::/tmp/ws/orca-needs-you-inbox/task-req-64',
              workspaceKind: 'worktree',
              hostId: 'local'
            },
            {
              podId: 'pod-cleaned-with-coord',
              status: 'running',
              agentName: 'cleaned-wt-worker',
              branch: 'feat/req-64-old',
              taskSummary: 'Worktree 已清理但有协调会话',
              startedAt: NOW - 25_000,
              terminalHandle: null,
              worktreeId: 'repo-inbox::/tmp/ws/orca-needs-you-inbox/task-req-64-old',
              worktreeCleaned: true,
              coordinatorBotId: 'bot-dev',
              coordinatorChatId: 'chat-coord-64',
              workspaceKind: 'worktree',
              hostId: 'local'
            },
            {
              podId: 'pod-settled-with-coord',
              status: 'completed',
              agentName: 'qa-verifier',
              branch: 'feat/req-64',
              taskSummary: '已完成回归校验',
              startedAt: NOW - 35_000,
              settledAt: NOW - 15_000,
              terminalHandle: null,
              worktreeId: 'repo-inbox::/tmp/ws/orca-needs-you-inbox/task-req-64',
              worktreeCleaned: true,
              coordinatorBotId: 'bot-dev',
              coordinatorChatId: 'chat-coord-64',
              workspaceKind: 'worktree',
              hostId: 'local'
            }
          ]
        }
      ]
    })

    const botlessCompletedPipe = {
      pipelineKey: 'completed:standalone-64',
      taskKey: 'PROJ-640',
      title: '独立无归属 Bot 任务',
      status: 'done' as const,
      currentBotId: '',
      currentBotName: 'codex',
      currentChatId: null,
      itemNumber: null,
      closeNote: '已完成独立处理',
      externalLinks: [],
      completedAt: NOW - 5_000,
      updatedAt: NOW - 5_000,
      relayChain: [
        {
          nodeId: 'standalone:1',
          roleKind: 'bot' as const,
          botId: null,
          displayName: 'codex',
          visualState: 'completed' as const,
          round: 1,
          chatId: null,
          chatAvailable: false,
          handedOffAt: NOW - 20_000,
          handoffSummary: null,
          outputMarkdown: '已完成独立处理',
          links: [],
          workerPods: [
            {
              podId: 'pod-settled-no-coord',
              status: 'completed' as const,
              agentName: 'codex',
              branch: 'fix/standalone',
              taskSummary: '已结束且无协调会话',
              startedAt: NOW - 20_000,
              settledAt: NOW - 5_000,
              terminalHandle: null,
              worktreeId: 'repo-x::/tmp/ws/x/task-1',
              worktreeCleaned: true,
              coordinatorBotId: null,
              coordinatorChatId: null,
              workspaceKind: 'worktree' as const,
              hostId: 'local'
            },
            {
              podId: 'pod-cleaned-no-coord',
              status: 'waiting' as const,
              agentName: 'helper-worker',
              branch: 'fix/standalone',
              taskSummary: 'Worktree 已清理且无协调会话',
              startedAt: NOW - 18_000,
              terminalHandle: null,
              worktreeId: 'repo-x::/tmp/ws/x/task-2',
              worktreeCleaned: true,
              coordinatorBotId: null,
              coordinatorChatId: null,
              workspaceKind: 'worktree' as const,
              hostId: 'local'
            }
          ]
        }
      ]
    }

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [approvalItem],
            activePipelines: [],
            completedPipelines: [botlessCompletedPipe]
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} }),
        'inbox.focusWorker': (input) => {
          focusCalls.push(input as Record<string, unknown>)
          return { ok: true, method: nextFocusMethod }
        },
        'inbox.openChat': (input) => {
          openChatCalls.push(input as { botId: string; chatId: string })
          return { ok: true }
        }
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // Save an owner draft to verify 100% draft preservation across focus & coordinator fallback actions
    ctrl.setDraft('uid-req64-draft', '保留这段审批草稿不丢失')

    // 1. Running pods render real `focus-worker` buttons; settled/cleaned pods NEVER render fake `focus-worker` buttons
    assert.match(
      html,
      /data-action="focus-worker"[^>]*data-pod-id="pod-running-struct"/s,
      'Running structworker pod must render focus-worker button'
    )
    assert.equal(
      /data-action="focus-worker"[^>]*data-pod-id="pod-cleaned-with-coord"/s.test(html),
      false,
      'Cleaned-worktree pod must NOT render fake focus-worker button'
    )
    assert.equal(
      /data-action="focus-worker"[^>]*data-pod-id="pod-settled-with-coord"/s.test(html),
      false,
      'Settled pod must NOT render fake focus-worker button'
    )
    assert.match(
      html,
      /data-action="open-worker-coordinator"[^>]*data-pod-id="pod-cleaned-with-coord"[^>]*>↗ 协调会话<\/button>/s,
      'Cleaned-worktree pod with coordinator session must degrade to ↗ 协调会话 button'
    )
    assert.match(
      html,
      /data-action="open-worker-coordinator"[^>]*data-pod-id="pod-settled-with-coord"[^>]*>↗ 协调会话<\/button>/s,
      'Settled pod with coordinator session must degrade to ↗ 协调会话 button'
    )

    // 2. AC-1: Running structworker focus -> terminal switch direct hit vs worktree fallback status messages
    nextFocusMethod = 'terminal'
    await ctrl.focusWorker({
      podId: 'pod-running-struct',
      agentName: 'codex-builder',
      terminalHandle: 'structworker_11111111-2222-3333-4444-555555555555',
      worktreeId: 'repo-inbox::/tmp/ws/orca-needs-you-inbox/task-req-64',
      workspaceKind: 'worktree'
    })
    assert.equal(focusCalls.length, 1)
    assert.equal(
      focusCalls[0].terminalHandle,
      'structworker_11111111-2222-3333-4444-555555555555'
    )
    assert.ok(html.includes('已聚焦到 Worker · codex-builder 终端'))

    nextFocusMethod = 'worktree'
    await ctrl.focusWorker({
      podId: 'pod-running-struct',
      agentName: 'codex-builder',
      terminalHandle: 'structworker_11111111-2222-3333-4444-555555555555',
      worktreeId: 'repo-inbox::/tmp/ws/orca-needs-you-inbox/task-req-64',
      workspaceKind: 'worktree'
    })
    assert.ok(
      html.includes('终端直达未就绪，已回退激活 Worker · codex-builder 所在 Worktree'),
      'Fallback from structworker handle to worktree activate must display explicit fallback status message'
    )

    await ctrl.focusWorker({
      podId: 'pod-running-wt-only',
      agentName: 'claude-reviewer',
      terminalHandle: null,
      worktreeId: 'repo-inbox::/tmp/ws/orca-needs-you-inbox/task-req-64',
      workspaceKind: 'worktree'
    })
    assert.ok(
      html.includes('已激活 Worker · claude-reviewer 所在 Worktree（无独立终端句柄）'),
      'Worktree activation without terminal handle must display explicit status message'
    )

    // 3. AC-2: Clicking degraded `↗ 协调会话` invokes `inbox.openChat` and shows explicit feedback
    await ctrl.openWorkerCoordinator({
      podId: 'pod-settled-with-coord',
      agentName: 'qa-verifier',
      botId: 'bot-dev',
      chatId: 'chat-coord-64'
    })
    assert.deepEqual(openChatCalls, [{ botId: 'bot-dev', chatId: 'chat-coord-64' }])
    assert.ok(html.includes('已打开 Worker · qa-verifier 所属协调会话'))

    // 4. AC-2 (negative / botless): Expand completed zone and verify explicit reason badge when no coordinator chat exists
    if (ctrl.getState().collapsedZones.completed) {
      ctrl.toggleZone('completed')
    }
    assert.equal(
      /data-action="focus-worker"[^>]*data-pod-id="pod-settled-no-coord"/s.test(html),
      false,
      'Botless settled pod must NOT render focus-worker button'
    )
    assert.match(
      html,
      /class="pod-degraded-reason"[^>]*data-pod-id="pod-settled-no-coord"[^>]*title="[^"]*无关联的 Bot 协调会话[^"]*"[^>]*>Worktree 已清理 · 无协调会话<\/span>/s,
      'Botless settled/cleaned pod must display explicit reason badge and tooltip'
    )
    assert.match(
      html,
      /class="pod-degraded-reason"[^>]*data-pod-id="pod-cleaned-no-coord"/s,
      'Botless cleaned-worktree pod must display explicit degraded reason'
    )

    // 5. Verify draft zero-loss constraint
    assert.ok(html.includes('保留这段审批草稿不丢失'), 'Approval form draft must remain 100% intact')

    ctrl.dispose()
  })

  test('REQ-64 QA Round 1 Regression (P1-3): blocks coordinator fallback to Home Chat or closed sessions and renders explicit reason badges instead of broken jump buttons', async () => {
    const NOW = 1_776_930_000_000
    const homeCard = makeItem({
      uid: 'uid-req64-home-guard',
      number: 641,
      botId: 'bot-dev',
      botName: 'dev-bot',
      chatId: 'chat-home-dev',
      isHomeChat: true,
      title: '[PROJ-641] Home 会话派生子任务',
      relayChain: [
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'chat-home-dev',
          isHomeChat: true,
          chatAvailable: true,
          handedOffAt: NOW - 10_000,
          handoffSummary: null,
          outputMarkdown: '主会话下子 Worker 已结束',
          links: [],
          workerPods: [
            {
              podId: 'pod-home-settled',
              status: 'completed',
              agentName: 'codex-home-worker',
              branch: 'fix/proj-641',
              taskSummary: '主会话派生已完成任务',
              startedAt: NOW - 30_000,
              settledAt: NOW - 5_000,
              terminalHandle: null,
              worktreeId: 'repo-1::/tmp/ws/proj-641',
              worktreeCleaned: true,
              coordinatorBotId: null,
              coordinatorChatId: null,
              coordinatorUnavailableReason: 'home_chat',
              workspaceKind: 'worktree',
              hostId: 'local'
            }
          ]
        }
      ]
    })

    const closedCoordPipe = {
      pipelineKey: 'active:closed-coord-642',
      taskKey: 'PROJ-642',
      title: '协调会话已关闭的子任务',
      status: 'waiting' as const,
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-closed-642',
      itemNumber: 642,
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 4_000,
      relayChain: [
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot' as const,
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'waiting' as const,
          round: 1,
          chatId: 'chat-closed-642',
          chatAvailable: false,
          handedOffAt: NOW - 20_000,
          handoffSummary: null,
          outputMarkdown: '所属协调会话已关闭',
          links: [],
          workerPods: [
            {
              podId: 'pod-closed-coord-cleaned',
              status: 'waiting' as const,
              agentName: 'claude-worker',
              branch: 'fix/proj-642',
              taskSummary: 'Worktree 已清理且协调会话已关闭',
              startedAt: NOW - 15_000,
              terminalHandle: null,
              worktreeId: 'repo-1::/tmp/ws/proj-642',
              worktreeCleaned: true,
              workspaceKind: 'worktree' as const,
              hostId: 'local'
            }
          ]
        }
      ]
    }

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [homeCard],
            activePipelines: [closedCoordPipe],
            completedPipelines: []
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    assert.equal(
      /data-action="open-worker-coordinator"[^>]*data-pod-id="pod-home-settled"/s.test(html),
      false,
      'Home Chat pod must NOT render ↗ 协调会话 fallback button (forbid fallback to Home)'
    )
    assert.match(
      html,
      /class="pod-degraded-reason"[^>]*data-pod-id="pod-home-settled"[^>]*>Worktree 已清理 · 禁回退主会话<\/span>/s,
      'Home Chat pod must render explicit 禁回退主会话 reason badge'
    )

    assert.equal(
      /data-action="open-worker-coordinator"[^>]*data-pod-id="pod-closed-coord-cleaned"/s.test(html),
      false,
      'Closed coordinator chat pod must NOT render broken ↗ 协调会话 button'
    )
    assert.match(
      html,
      /class="pod-degraded-reason"[^>]*data-pod-id="pod-closed-coord-cleaned"[^>]*>Worktree 已清理 · 协调会话已关闭<\/span>/s,
      'Closed coordinator chat pod must render explicit 协调会话已关闭 reason badge'
    )

    ctrl.dispose()
  })

  test('Four-Zone Waiting UI: renders 4 topbar capsules, independent waiting section collapse persistence, and jump-to-waiting auto-expand', async () => {
    const waitingPipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-501',
      taskKey: 'PROJ-501',
      title: '等待上游 PR 合并后继续',
      status: 'waiting',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-wait-501',
      itemNumber: 501,
      relayChain: [
        {
          nodeId: 'bot:bot-dev:0',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          chatId: 'chat-wait-501',
          chatAvailable: true,
          round: 1,
          visualState: 'waiting',
          itemStatus: 'waiting',
          itemNumber: 501,
          handedOffAt: NOW - 120_000,
          handoffSummary: null,
          waitingNote: '等待上游 PR #99 合并',
          links: [],
          workerPods: []
        }
      ],
      workerPods: [],
      waitingNote: '等待上游 PR #99 合并',
      externalLinks: [],
      updatedAt: NOW - 120_000
    }
    const activePipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-502',
      taskKey: 'PROJ-502',
      title: '正在执行单元测试',
      status: 'working',
      currentBotId: 'bot-qa',
      currentBotName: 'qa-bot',
      currentChatId: 'chat-active-502',
      itemNumber: 502,
      relayChain: [
        {
          nodeId: 'bot:bot-qa:0',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          chatId: 'chat-active-502',
          chatAvailable: true,
          round: 1,
          visualState: 'working',
          itemStatus: 'in_progress',
          itemNumber: 502,
          handedOffAt: NOW - 30_000,
          handoffSummary: null,
          links: [],
          workerPods: []
        }
      ],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 30_000
    }

    const snap = makeSnapshot({
      items: [],
      activePipelines: [activePipe],
      waitingPipelines: [waitingPipe],
      completedPipelines: []
    })

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () => snap,
        'inbox.refresh': () => snap,
        'inbox.getBotAvatars': () => ({ avatars: {} })
      }
    })

    let html = ''
    const scrollCalls: Array<{ zone: string; empty: boolean }> = []
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      },
      onScrollToZone: (zone, info) => {
        scrollCalls.push({ zone, empty: info.empty })
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // Topbar renders all 4 zone capsules with exact counts
    assert.match(html, /🟠 0 待拍板/)
    assert.match(html, /🔵 1 正在执行/)
    assert.match(html, /⏳ 1 等待中/)
    assert.match(html, /🟢 0 已完成/)
    assert.ok(html.includes('data-zone="waiting"'), 'waiting capsule must carry data-zone="waiting"')
    assert.ok(html.includes('id="zone-waiting"'), 'waiting zone section must render with id="zone-waiting"')
    assert.ok(html.includes('⏳ 等待中 (1)'), 'waiting zone heading must show count')
    assert.ok(html.includes('等待上游 PR 合并后继续'), 'waiting card title must render when expanded')
    assert.ok(html.includes('等待上游 PR #99 合并'), 'waiting note must render in inspector')

    // Independent collapse of waiting zone persists and does not collapse active zone
    ctrl.toggleZone('waiting')
    await flushMicrotasks()
    assert.equal(ctrl.getState().collapsedZones.waiting, true)
    assert.equal(ctrl.getState().collapsedZones.active, false)
    assert.equal(html.includes('等待上游 PR 合并后继续'), false, 'collapsed waiting zone must hide waiting cards')
    assert.ok(html.includes('正在执行单元测试'), 'active zone must remain expanded when waiting is collapsed')
    assert.deepEqual(bridge.storageData['inbox.collapsedZones.v1'], {
      active: false,
      waiting: true,
      completed: false
    })

    // Re-mounting restores collapsed waiting zone state from storage
    let remountHtml = ''
    const ctrl2 = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (h) => {
        remountHtml = h
      }
    })
    await ctrl2.init()
    await flushMicrotasks()
    assert.equal(ctrl2.getState().collapsedZones.waiting, true)
    assert.equal(remountHtml.includes('等待上游 PR 合并后继续'), false, 're-mounted panel must keep waiting zone collapsed')
    ctrl2.dispose()

    // Clicking waiting topbar capsule auto-expands waiting zone and scrolls to it
    ctrl.jumpToZone('waiting')
    await flushMicrotasks()
    assert.equal(ctrl.getState().collapsedZones.waiting, false, 'jumpToZone(waiting) must auto-expand waiting zone')
    assert.ok(html.includes('等待上游 PR 合并后继续'), 'expanded waiting zone must render its card again')
    assert.deepEqual(scrollCalls[scrollCalls.length - 1], { zone: 'waiting', empty: false })

    // P1 compat: receiving a legacy-compatible inbox.updated broadcast (where waitingPipe is merged into
    // activePipelines AND present in waitingPipelines) MUST deduplicate cleanly into 1 active + 1 waiting!
    bridge.emit('inbox.updated', {
      ...snap,
      activePipelines: [activePipe, waitingPipe],
      waitingPipelines: [waitingPipe],
      lastSyncedAt: NOW + 15_000
    })
    await flushMicrotasks()
    assert.match(html, /🔵 1 正在执行/, 'panel must deduplicate waitingPipe out of activePipelines on legacy broadcast')
    assert.match(html, /⏳ 1 等待中/, 'panel must keep waitingPipe in waiting zone on legacy broadcast')
    assert.equal(
      (html.match(/等待上游 PR 合并后继续/g) ?? []).length,
      1,
      'waiting card must render exactly once (never duplicated in both active and waiting zones)'
    )

    // Waiting pipeline with historical done node & stopped worker renders in #zone-waiting (0 active, 1 waiting)
    const waitingWithHistory: ActivePipelineItem = {
      ...waitingPipe,
      pipelineKey: 'task:PROJ-702',
      taskKey: 'PROJ-702',
      title: '等待历史已停子 Worker 唤醒',
      relayChain: [
        {
          nodeId: 'bot:bot-pm:0',
          roleKind: 'bot',
          botId: 'bot-pm',
          displayName: 'pm-bot',
          chatId: 'chat-pm-701',
          chatAvailable: true,
          round: 1,
          visualState: 'completed',
          itemStatus: 'done',
          itemNumber: 701,
          handedOffAt: NOW - 180_000,
          handoffSummary: '已交接研发',
          links: [],
          workerPods: []
        },
        {
          ...waitingPipe.relayChain[0],
          workerPods: [
            {
              podId: 'pod-stopped-702',
              status: 'stopped',
              agentName: 'codex',
              branch: 'feat/proj-702',
              taskSummary: '前期调研已停止',
              startedAt: NOW - 150_000,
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
          startedAt: NOW - 150_000,
          terminalHandle: null,
          worktreeId: 'repo-1::/ws/proj-702',
          workspaceKind: 'worktree',
          hostId: 'local'
        }
      ]
    }
    bridge.emit('inbox.updated', {
      ...snap,
      activePipelines: [waitingWithHistory],
      waitingPipelines: [waitingWithHistory],
      lastSyncedAt: NOW + 30_000
    })
    await flushMicrotasks()
    assert.match(html, /🔵 0 正在执行/, 'waiting pipeline with done node & stopped worker must show 0 active')
    assert.match(html, /⏳ 1 等待中/, 'waiting pipeline with done node & stopped worker must show 1 waiting')
    assert.ok(html.includes('id="zone-waiting"'), 'must render inside #zone-waiting')
    assert.equal(html.includes('id="zone-active"'), false, 'must NOT render #zone-active when only waiting pipeline exists')

    ctrl.dispose()
  })
})

describe('REQ-68 remote Bot display differentiation, avatar isolation & environment action passthrough', () => {
  test('AC-03 & AC-04: panel renders remote server badges, isolates remote avatars from same-ID local bots, and forwards environment on openChat / openWorkerCoordinator / submitReply', async () => {
    const REMOTE_CHAT_ID = '00000000-0000-4000-8000-000000000488'
    const LOCAL_CHAT_ID = '00000000-0000-4000-8000-000000000188'
    const REMOTE_COORD_CHAT_ID = '00000000-0000-4000-8000-000000000499'

    const localItem = makeItem({
      uid: 'uid-local-shared',
      number: 1,
      botId: 'shared-bot-id',
      botName: 'dev-bot',
      chatId: LOCAL_CHAT_ID,
      taskKey: 'PROJ-10',
      title: '[PROJ-10] 本机审批卡片',
      relayChain: undefined
    })

    const remoteItem = makeItem({
      uid: 'uid-remote-shared',
      number: 1,
      botId: 'shared-bot-id',
      botName: 'dev-bot',
      server: { name: 'Win-Server', on: 'env-win-server' },
      chatId: REMOTE_CHAT_ID,
      taskKey: 'PROJ-40',
      title: '[PROJ-40] 远端审批卡片',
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
          handedOffAt: NOW - 60_000,
          handoffSummary: '发起跨机任务',
          links: []
        },
        {
          nodeId: 'shared-bot-id:1',
          roleKind: 'bot',
          botId: 'shared-bot-id',
          displayName: 'dev-bot',
          visualState: 'completed',
          round: 1,
          chatId: LOCAL_CHAT_ID,
          chatAvailable: true,
          handedOffAt: NOW - 40_000,
          handoffSummary: '本机首棒处理',
          itemNumber: 1,
          itemStatus: 'done',
          links: []
        },
        {
          nodeId: 'shared-bot-id:2',
          roleKind: 'bot',
          botId: 'shared-bot-id',
          displayName: 'dev-bot',
          server: { name: 'Win-Server', on: 'env-win-server' },
          visualState: 'waiting_owner',
          round: 1,
          chatId: REMOTE_CHAT_ID,
          chatAvailable: true,
          handedOffAt: NOW - 10_000,
          handoffSummary: '远端等待拍板',
          itemNumber: 1,
          itemStatus: 'needs_you',
          links: [],
          workerPods: [
            {
              podId: 'pod-remote-settled',
              status: 'completed',
              agentName: 'codex-worker',
              branch: 'feat/proj-40',
              taskSummary: '远端已完结子任务',
              startedAt: NOW - 20_000,
              settledAt: NOW - 12_000,
              terminalHandle: null,
              worktreeId: 'repo-1::C:/ws/proj-40',
              worktreeCleaned: true,
              workspaceKind: 'worktree',
              hostId: 'env-win-server'
            }
          ]
        }
      ]
    })

    const remoteOnlyItem = makeItem({
      uid: 'uid-remote-only',
      number: 9,
      botId: 'only-remote-bot',
      botName: 'qa-bot',
      server: { name: 'QA-Box', on: 'env-qa-box' },
      chatId: REMOTE_COORD_CHAT_ID,
      taskKey: 'PROJ-49',
      title: '[PROJ-49] 纯远端无预构建链卡片',
      relayChain: undefined
    })

    const openChatPayloads: Array<Record<string, unknown>> = []
    const submitPayloads: Array<Record<string, unknown>> = []
    const avatarRequests: Array<string[]> = []

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [localItem, remoteItem, remoteOnlyItem],
            activePipelines: [],
            completedPipelines: []
          }),
        'inbox.getBotAvatars': (input) => {
          const req = (input as { botIds?: string[] } | undefined)?.botIds ?? []
          avatarRequests.push(req)
          return {
            avatars: {
              'shared-bot-id': SAMPLE_PNG_DATA_URI
            }
          }
        },
        'inbox.openChat': (input) => {
          openChatPayloads.push(input as Record<string, unknown>)
          return { ok: true }
        },
        'inbox.submitReply': (input) => {
          submitPayloads.push(input as Record<string, unknown>)
          const repliedUid = (input as { uid?: string }).uid
          return {
            ok: true,
            snapshot: makeSnapshot({
              items: [localItem, remoteItem, remoteOnlyItem].filter((it) => it.uid !== repliedUid)
            })
          }
        }
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // 1. Remote-only botIds are NOT sent to local filesystem avatar lookup
    assert.deepEqual(avatarRequests, [['shared-bot-id']])

    // 2. Remote card displays server-badge, node-server-tag, inspector-server-tag, and data-environment
    assert.equal(html.includes('🌐 Win-Server'), true, 'Remote card must display 🌐 Win-Server badge')
    assert.equal(html.includes('🌐 QA-Box'), true, 'Fallback remote chain must display 🌐 QA-Box badge')
    assert.match(
      html,
      /data-action="open-chat"[^>]*data-chat-id="00000000-0000-4000-8000-000000000488"[^>]*data-environment="env-win-server"/s,
      'Remote inspector open-chat button must carry data-environment="env-win-server"'
    )
    assert.match(
      html,
      /data-action="open-worker-coordinator"[^>]*data-pod-id="pod-remote-settled"[^>]*data-environment="env-win-server"/s,
      'Settled worker coordinator button on remote node must carry data-environment="env-win-server"'
    )

    // Local card open-chat button must NOT carry data-environment
    assert.equal(
      /data-action="open-chat"[^>]*data-chat-id="00000000-0000-4000-8000-000000000188"[^>]*data-environment=/s.test(
        html
      ),
      false,
      'Local open-chat button must omit data-environment'
    )

    // Remote node sharing `shared-bot-id` with local bot must use fallback initial avatar instead of local avatar PNG
    let remoteCardStart = html.indexOf('data-card-key="needs:uid-remote-shared"')
    assert.ok(remoteCardStart >= 0, 'Remote card must exist in rendered HTML')
    let remoteCardEnd = html.indexOf('</article>', remoteCardStart)
    let remoteCardHtml = html.slice(remoteCardStart, remoteCardEnd)
    assert.equal(
      remoteCardHtml.includes('data-action="quick-reply"'),
      true,
      'Default focus on remote #1 hop must render approval quick-reply actions'
    )
    const remoteInspectorIdx = remoteCardHtml.indexOf('class="node-inspector"')
    const remoteInspectorHtml = remoteCardHtml.slice(remoteInspectorIdx)
    assert.equal(
      remoteInspectorHtml.includes('class="avatar-img'),
      false,
      'Remote inspector must not reuse local bot avatar.png for same-ID remote bot'
    )

    // Selecting hop 1 (local #1 on the same cross-host chain) must NOT falsely match remote approvalItem #1
    ctrl.selectNode('needs:uid-remote-shared', 'shared-bot-id:1')
    remoteCardStart = html.indexOf('data-card-key="needs:uid-remote-shared"')
    remoteCardEnd = html.indexOf('</article>', remoteCardStart)
    remoteCardHtml = html.slice(remoteCardStart, remoteCardEnd)
    assert.equal(
      remoteCardHtml.includes('data-action="quick-reply"'),
      false,
      'Cross-host same itemNumber #1 on local hop must NOT render remote approval form'
    )
    ctrl.selectNode('needs:uid-remote-shared', 'shared-bot-id:2')

    // 3. Action passthrough: openChat (local vs remote) & openWorkerCoordinator (remote)
    await ctrl.openChat('shared-bot-id', LOCAL_CHAT_ID, undefined)
    await ctrl.openChat('shared-bot-id', REMOTE_CHAT_ID, 'env-win-server')
    await ctrl.openWorkerCoordinator({
      podId: 'pod-remote-settled',
      agentName: 'codex-worker',
      botId: 'shared-bot-id',
      chatId: REMOTE_CHAT_ID,
      environment: 'env-win-server'
    })
    assert.deepEqual(openChatPayloads, [
      { botId: 'shared-bot-id', chatId: LOCAL_CHAT_ID },
      { botId: 'shared-bot-id', chatId: REMOTE_CHAT_ID, environment: 'env-win-server' },
      { botId: 'shared-bot-id', chatId: REMOTE_CHAT_ID, environment: 'env-win-server' }
    ])

    // 4. Submit reply on remote card passes environment; local card omits environment
    await ctrl.quickReplyByIndex('uid-local-shared', 0)
    await ctrl.quickReplyByIndex('uid-remote-shared', 0)

    assert.equal(submitPayloads.length, 2)
    assert.equal(
      'environment' in submitPayloads[0]!,
      false,
      'Local submitReply payload must omit environment field'
    )
    assert.equal(
      submitPayloads[1]?.environment,
      'env-win-server',
      'Remote submitReply payload must pass environment: server.on'
    )

    ctrl.dispose()
  })

  test('smart child Worker collapse: keeps <=2 settled expanded, collapses >2 older settled while keeping all active visible, and preserves expand state across refreshes', async () => {
    const NOW = 1_750_000_000_000
    const mkPod = (
      podId: string,
      status: 'running' | 'waiting' | 'blocked' | 'completed' | 'failed' | 'stopped',
      taskSummary: string,
      startedAt: number,
      settledAt: number | null = null
    ) => ({
      podId,
      status,
      agentName: 'codex',
      branch: `feat/${podId}`,
      taskSummary,
      startedAt,
      settledAt,
      dispatchRef: podId,
      terminalHandle: null,
      worktreeId: null,
      workspaceKind: 'worktree' as const,
      hostId: 'local'
    })

    // Card A: 2 settled child workers (<= 2) -> all visible, no collapse toggle
    const pipeSmall: ActivePipelineItem = {
      pipelineKey: 'item:bot-dev:201',
      taskKey: 'PROJ-201',
      title: 'PROJ-201 少量历史子 Worker',
      status: 'working',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-dev-201',
      itemNumber: 201,
      updatedAt: NOW - 5_000,
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      relayChain: [
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-dev-201',
          chatAvailable: true,
          handedOffAt: NOW - 5_000,
          handoffSummary: '推进中',
          links: [],
          itemNumber: 201,
          itemStatus: 'in_progress',
          workerPods: [
            mkPod('pod-small-2', 'failed', 'SMALL_FAIL_2', NOW - 60_000, NOW - 40_000),
            mkPod('pod-small-1', 'completed', 'SMALL_DONE_1', NOW - 30_000, NOW - 10_000)
          ]
        }
      ]
    }

    // Card B: 2 active (running + waiting) + 6 settled (4 completed, 1 failed, 1 stopped)
    // Latest 2 settled are SETTLED_NEWEST_1 (NOW - 10s) and SETTLED_NEWEST_2 (NOW - 20s).
    // Older 4 settled (hidden by default) include 1 failed (SETTLED_OLD_FAIL_4).
    const pipeLarge: ActivePipelineItem = {
      pipelineKey: 'item:bot-qa:202',
      taskKey: 'PROJ-202',
      title: 'PROJ-202 多历史子 Worker 智能折叠',
      status: 'worker_running',
      currentBotId: 'bot-qa',
      currentBotName: 'qa-bot',
      currentChatId: 'chat-qa-202',
      itemNumber: 202,
      updatedAt: NOW - 2_000,
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      relayChain: [
        {
          nodeId: 'bot-qa:1',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-qa-202',
          chatAvailable: true,
          handedOffAt: NOW - 2_000,
          handoffSummary: '子 Worker 回归中',
          links: [],
          itemNumber: 202,
          itemStatus: 'in_progress',
          workerPods: [
            mkPod('pod-s6', 'completed', 'SETTLED_OLD_6', NOW - 115_000, NOW - 100_000),
            mkPod('pod-s5', 'stopped', 'SETTLED_OLD_STOP_5', NOW - 95_000, NOW - 80_000),
            mkPod('pod-s4', 'failed', 'SETTLED_OLD_FAIL_4', NOW - 75_000, NOW - 60_000),
            mkPod('pod-s3', 'completed', 'SETTLED_OLD_3', NOW - 55_000, NOW - 40_000),
            mkPod('pod-s2', 'completed', 'SETTLED_NEWEST_2', NOW - 35_000, NOW - 20_000),
            mkPod('pod-s1', 'completed', 'SETTLED_NEWEST_1', NOW - 25_000, NOW - 10_000),
            mkPod('pod-act-wait', 'waiting', 'ACTIVE_WAITING_WORKER', NOW - 8_000, null),
            mkPod('pod-act-run', 'running', 'ACTIVE_RUNNING_WORKER', NOW - 5_000, null)
          ]
        }
      ]
    }

    // Card C: 4 settled child workers sharing the exact same timestamp (chronological order).
    // Tie-breaker must retain larger-index (newer) entries TIE_NEW_2 & TIE_NEW_3 and collapse TIE_OLD_0 & TIE_OLD_1.
    const pipeTie: ActivePipelineItem = {
      pipelineKey: 'item:bot-ops:203',
      taskKey: 'PROJ-203',
      title: 'PROJ-203 同时间戳子 Worker 平局决胜',
      status: 'working',
      currentBotId: 'bot-ops',
      currentBotName: 'ops-bot',
      currentChatId: 'chat-ops-203',
      itemNumber: 203,
      updatedAt: NOW - 3_000,
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      relayChain: [
        {
          nodeId: 'bot-ops:1',
          roleKind: 'bot',
          botId: 'bot-ops',
          displayName: 'ops-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-ops-203',
          chatAvailable: true,
          handedOffAt: NOW - 3_000,
          handoffSummary: '同时间戳核验',
          links: [],
          itemNumber: 203,
          itemStatus: 'in_progress',
          workerPods: [
            mkPod('pod-tie-0', 'completed', 'TIE_OLD_0', NOW - 50_000, NOW - 30_000),
            mkPod('pod-tie-1', 'completed', 'TIE_OLD_1', NOW - 50_000, NOW - 30_000),
            mkPod('pod-tie-2', 'completed', 'TIE_NEW_2', NOW - 50_000, NOW - 30_000),
            mkPod('pod-tie-3', 'completed', 'TIE_NEW_3', NOW - 50_000, NOW - 30_000)
          ]
        }
      ]
    }

    let pollCount = 0
    let zoneMode: 'active' | 'completed' | 'removed' = 'active'
    const buildNextSnapshot = () => {
      pollCount++
      if (zoneMode === 'completed') {
        return makeSnapshot({
          lastSyncedAt: NOW + pollCount * 15_000,
          items: [],
          activePipelines: [pipeSmall, pipeTie],
          completedPipelines: [
            {
              pipelineKey: pipeLarge.pipelineKey,
              taskKey: pipeLarge.taskKey,
              title: pipeLarge.title,
              status: 'done',
              currentBotId: pipeLarge.currentBotId,
              currentBotName: pipeLarge.currentBotName,
              currentChatId: pipeLarge.currentChatId,
              itemNumber: pipeLarge.itemNumber,
              closeNote: null,
              completedAt: NOW,
              updatedAt: NOW,
              externalLinks: [],
              relayChain: pipeLarge.relayChain
            }
          ]
        })
      }
      if (zoneMode === 'removed') {
        return makeSnapshot({
          lastSyncedAt: NOW + pollCount * 15_000,
          items: [],
          activePipelines: [pipeSmall],
          completedPipelines: []
        })
      }
      return makeSnapshot({
        lastSyncedAt: NOW + pollCount * 15_000,
        items: [],
        activePipelines: [pipeSmall, pipeLarge, pipeTie],
        completedPipelines: []
      })
    }
    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': buildNextSnapshot,
        'inbox.refresh': buildNextSnapshot,
        'inbox.getBotAvatars': () => ({ avatars: {} })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // 1. Card A (<= 2 settled): both visible, no toggle button for pipeSmall
    assert.ok(html.includes('SMALL_DONE_1'))
    assert.ok(html.includes('SMALL_FAIL_2'))
    assert.equal(
      html.includes('data-worker-scope-key="item:bot-dev:201:bot-dev:1"'),
      false,
      '<= 2 settled child workers must not render a collapse toggle button'
    )

    // 2. Card B (> 2 settled): active workers always visible, latest 2 settled visible, older 4 hidden
    assert.ok(html.includes('ACTIVE_RUNNING_WORKER'), 'running child worker must remain visible')
    assert.ok(html.includes('ACTIVE_WAITING_WORKER'), 'waiting child worker must remain visible')
    assert.ok(html.includes('SETTLED_NEWEST_1'), 'newest settled child worker must remain visible')
    assert.ok(html.includes('SETTLED_NEWEST_2'), 'second newest settled child worker must remain visible')
    assert.equal(html.includes('SETTLED_OLD_3'), false, 'older settled worker #3 must be collapsed by default')
    assert.equal(html.includes('SETTLED_OLD_FAIL_4'), false, 'older failed worker #4 must be collapsed by default')
    assert.equal(html.includes('SETTLED_OLD_STOP_5'), false, 'older stopped worker #5 must be collapsed by default')
    assert.equal(html.includes('SETTLED_OLD_6'), false, 'older settled worker #6 must be collapsed by default')

    const scopeKey = 'item:bot-qa:202:bot-qa:1'
    const toggleAttr = `data-worker-scope-key="${scopeKey}"`
    assert.ok(
      html.includes(`data-action="toggle-worker-pods"`) &&
        html.includes(toggleAttr) &&
        html.includes(`aria-expanded="false"`),
      'collapsed state must render accessible toggle button with aria-expanded="false"'
    )
    assert.ok(html.includes('展开较早的 4 条历史子 Worker'), 'toggle label must include hidden count')
    assert.ok(html.includes('· 1 失败'), 'toggle button must surface hidden failed count hint')

    // Verify chronological tree order: toggle row is FIRST (with ├─) before latest settled & active rows
    const collapsedToggleIdx = html.indexOf(toggleAttr)
    const collapsedNewest2Idx = html.indexOf('SETTLED_NEWEST_2')
    const collapsedNewest1Idx = html.indexOf('SETTLED_NEWEST_1')
    const collapsedRunningIdx = html.indexOf('ACTIVE_RUNNING_WORKER')
    assert.ok(
      collapsedToggleIdx > -1 &&
        collapsedToggleIdx < collapsedNewest2Idx &&
        collapsedNewest2Idx < collapsedNewest1Idx &&
        collapsedNewest1Idx < collapsedRunningIdx,
      'toggle control must render at the top of the worker tree before newer/running items'
    )
    assert.ok(
      html.includes(
        '<div class="worker-pod-row worker-pod-toggle-row">\n          <span class="worker-tree-branch" aria-hidden="true">├─</span>'
      ),
      'top toggle row must use ├─ branch glyph'
    )

    // 2b. Card C (same-timestamp tie-breaker): retain newer (larger-index) entries, collapse older (smaller-index)
    assert.equal(html.includes('TIE_OLD_0'), false, 'same-timestamp tie-breaker must collapse smaller index 0')
    assert.equal(html.includes('TIE_OLD_1'), false, 'same-timestamp tie-breaker must collapse smaller index 1')
    assert.ok(html.includes('TIE_NEW_2'), 'same-timestamp tie-breaker must keep larger index 2')
    assert.ok(html.includes('TIE_NEW_3'), 'same-timestamp tie-breaker must keep larger index 3')
    assert.ok(html.includes('展开较早的 2 条历史子 Worker'))

    // 3. Expand -> all 6 settled workers visible in chronological order below toggle + aria-expanded="true"
    ctrl.toggleWorkerPods(scopeKey)
    assert.ok(html.includes('SETTLED_OLD_3'))
    assert.ok(html.includes('SETTLED_OLD_FAIL_4'))
    assert.ok(html.includes('SETTLED_OLD_STOP_5'))
    assert.ok(html.includes('SETTLED_OLD_6'))
    assert.ok(html.includes(`aria-expanded="true"`), 'expanded state must set aria-expanded="true"')
    assert.ok(html.includes('收起较早的 4 条历史子 Worker'), 'expanded state must show collapse label')
    const expandedToggleIdx = html.indexOf(toggleAttr)
    const expandedOld6Idx = html.indexOf('SETTLED_OLD_6')
    const expandedNewest1Idx = html.indexOf('SETTLED_NEWEST_1')
    const expandedRunningIdx = html.indexOf('ACTIVE_RUNNING_WORKER')
    assert.ok(
      expandedToggleIdx > -1 &&
        expandedToggleIdx < expandedOld6Idx &&
        expandedOld6Idx < expandedNewest1Idx &&
        expandedNewest1Idx < expandedRunningIdx,
      'expanded older history must flow chronologically below the top toggle row'
    )

    // 4. Periodic snapshot refresh & cross-zone transition (active -> completed) must preserve expanded state
    await ctrl.refresh()
    await flushMicrotasks()
    assert.ok(pollCount >= 2, 'refresh should have fetched a new snapshot')
    assert.equal(
      ctrl.getState().expandedWorkersByNodeKey[scopeKey],
      true,
      'expanded state must persist in controller state after snapshot refresh'
    )
    assert.ok(html.includes('SETTLED_OLD_6'), 'older settled workers must stay visible after snapshot refresh')
    assert.ok(html.includes(`aria-expanded="true"`), 'toggle button must stay aria-expanded="true" after refresh')

    zoneMode = 'completed'
    await ctrl.refresh()
    await flushMicrotasks()
    assert.equal(
      ctrl.getState().expandedWorkersByNodeKey[scopeKey],
      true,
      'expanded state must persist when pipeline transitions across zones (active -> completed)'
    )
    assert.ok(html.includes('SETTLED_OLD_6'), 'older settled workers must stay expanded after zone transition')

    // 5. Collapse again -> older 4 hidden again
    ctrl.toggleWorkerPods(scopeKey)
    assert.equal(html.includes('SETTLED_OLD_3'), false)
    assert.equal(html.includes('SETTLED_OLD_FAIL_4'), false)
    assert.ok(html.includes(`aria-expanded="false"`))
    assert.ok(html.includes('展开较早的 4 条历史子 Worker'))

    // 6. Disappeared card keys must be pruned from expandedWorkersByNodeKey on snapshot update
    ctrl.toggleWorkerPods(scopeKey)
    assert.equal(ctrl.getState().expandedWorkersByNodeKey[scopeKey], true)
    zoneMode = 'removed'
    await ctrl.refresh()
    await flushMicrotasks()
    assert.equal(
      Object.prototype.hasOwnProperty.call(ctrl.getState().expandedWorkersByNodeKey, scopeKey),
      false,
      'stale worker scope keys must be pruned once their card disappears from snapshot'
    )

    ctrl.dispose()
  })

  test('BUG-72 AC-02: renderWaitingCardHtml renders remote Server 🌐 badge and skips local avatar lookup for remote-only waiting bots', async () => {
    const NOW = 1_765_000_000_000
    const avatarRequests: string[][] = []

    const remoteWaitingPipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-722-REM',
      taskKey: 'PROJ-722',
      title: '[PROJ-722] 等待远端 Windows 签名机完成公证',
      status: 'waiting',
      currentBotId: 'rem-release-bot',
      currentBotName: 'release-bot',
      currentChatId: 'chat-rem-722',
      server: { name: 'Win-Signer', on: 'env-win-signer' },
      itemNumber: 72,
      waitingNote: '等待公证回调',
      workerPods: [],
      externalLinks: [],
      updatedAt: NOW - 30_000,
      relayChain: [
        {
          nodeId: 'bot:remote:env-win-signer::rem-release-bot:0',
          roleKind: 'bot',
          botId: 'rem-release-bot',
          displayName: 'release-bot',
          server: { name: 'Win-Signer', on: 'env-win-signer' },
          chatId: 'chat-rem-722',
          chatAvailable: true,
          round: 1,
          visualState: 'waiting',
          itemStatus: 'waiting',
          itemNumber: 72,
          waitingNote: '等待公证回调',
          handedOffAt: NOW - 30_000,
          handoffSummary: null,
          links: [],
          workerPods: []
        }
      ]
    }

    const nodeFallbackRemoteWaitingPipe: ActivePipelineItem = {
      ...remoteWaitingPipe,
      pipelineKey: 'task:PROJ-724-FALLBACK',
      taskKey: 'PROJ-724',
      title: '[PROJ-724] 节点级远端 Server 回退等待卡',
      currentBotId: 'rem-qa-bot',
      server: undefined,
      relayChain: [
        {
          ...remoteWaitingPipe.relayChain[0],
          nodeId: 'bot:remote:env-qa-box::rem-qa-bot:0',
          botId: 'rem-qa-bot',
          displayName: 'qa-bot',
          server: { name: 'QA-Remote', on: 'env-qa-box' },
          chatId: 'chat-rem-724'
        }
      ]
    }

    const localWaitingPipe: ActivePipelineItem = {
      ...remoteWaitingPipe,
      pipelineKey: 'task:PROJ-725-LOC',
      taskKey: 'PROJ-725',
      title: '[PROJ-725] 本机等待上游合并',
      currentBotId: 'loc-dev-bot',
      currentBotName: 'dev-bot',
      server: undefined,
      relayChain: [
        {
          ...remoteWaitingPipe.relayChain[0],
          nodeId: 'bot:loc-dev-bot:0',
          botId: 'loc-dev-bot',
          displayName: 'dev-bot',
          server: undefined,
          chatId: 'chat-loc-725'
        }
      ]
    }

    const snap = makeSnapshot({
      items: [],
      activePipelines: [],
      waitingPipelines: [remoteWaitingPipe, nodeFallbackRemoteWaitingPipe, localWaitingPipe],
      completedPipelines: []
    })

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () => snap,
        'inbox.refresh': () => snap,
        'inbox.getBotAvatars': (input) => {
          const ids = ((input as { botIds?: string[] })?.botIds ?? []).slice()
          avatarRequests.push(ids)
          return { avatars: {} }
        }
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // 1. Remote waiting card header renders `.server-badge` 🌐 Win-Signer
    const remStart = html.indexOf('data-card-key="waiting:task:PROJ-722-REM"')
    assert.ok(remStart >= 0, 'remote waiting card must render in #zone-cards-waiting')
    const remHeaderEnd = html.indexOf('<div class="relay-track"', remStart)
    const remHeaderHtml = html.slice(remStart, remHeaderEnd)
    assert.ok(
      remHeaderHtml.includes('class="server-badge"') && remHeaderHtml.includes('🌐 Win-Signer'),
      'remote waiting card header must render 🌐 Win-Signer server-badge'
    )

    // 2. Waiting card without pipe.server falls back to selectedNode.server (matching renderActiveCardHtml)
    const fbStart = html.indexOf('data-card-key="waiting:task:PROJ-724-FALLBACK"')
    assert.ok(fbStart >= 0)
    const fbHeaderEnd = html.indexOf('<div class="relay-track"', fbStart)
    const fbHeaderHtml = html.slice(fbStart, fbHeaderEnd)
    assert.ok(
      fbHeaderHtml.includes('class="server-badge"') && fbHeaderHtml.includes('🌐 QA-Remote'),
      'waiting card header must fall back to selectedNode.server for 🌐 QA-Remote server-badge'
    )

    // 3. Local waiting card header renders zero `.server-badge`
    const locStart = html.indexOf('data-card-key="waiting:task:PROJ-725-LOC"')
    assert.ok(locStart >= 0)
    const locHeaderEnd = html.indexOf('<div class="relay-track"', locStart)
    const locHeaderHtml = html.slice(locStart, locHeaderEnd)
    assert.equal(
      locHeaderHtml.includes('class="server-badge"'),
      false,
      'local waiting card header must NOT render server-badge'
    )

    // 4. Only local botId is sent to inbox.getBotAvatars (remote-only waiting botIds are excluded)
    assert.deepEqual(avatarRequests, [['loc-dev-bot']])

    ctrl.dispose()
  })

  test('bot filter pills support single selection, switching, toggling back to all, and keep global telemetry counts', async () => {
    const needsA = makeItem({
      uid: 'item-bot-a',
      number: 292,
      botId: 'bot-gpu',
      botName: 'gpu-bot',
      taskKey: 'PROJ-12',
      title: '[PROJ-12] 调度 GPU 集群算力',
      relayChain: [
        {
          nodeId: 'bot-gpu:1',
          roleKind: 'bot',
          botId: 'bot-gpu',
          displayName: 'gpu-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'chat-gpu-1',
          chatAvailable: true,
          handedOffAt: NOW - 60_000,
          handoffSummary: '等待确认显卡配额',
          assignmentSummary: '核验 GPU 节点可用性',
          links: []
        }
      ]
    })

    const needsB = makeItem({
      uid: 'item-bot-b',
      number: 293,
      botId: 'bot-oss',
      botName: 'oss-bot',
      taskKey: 'PROJ-13',
      title: '[PROJ-13] 审核 PR 文档改动',
      relayChain: [
        {
          nodeId: 'bot-oss:1',
          roleKind: 'bot',
          botId: 'bot-oss',
          displayName: 'oss-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'chat-oss-1',
          chatAvailable: true,
          handedOffAt: NOW - 30_000,
          handoffSummary: '等待发布说明拍板',
          assignmentSummary: '整理开源仓库 Changelog',
          links: []
        }
      ]
    })

    const activeGpu: ActivePipelineItem = {
      pipelineKey: 'active-gpu-1',
      taskKey: 'PROJ-14',
      title: '[PROJ-14] 训练任务压测',
      status: 'working',
      currentBotId: 'bot-gpu',
      currentBotName: 'gpu-bot',
      currentChatId: 'chat-gpu-2',
      itemNumber: 294,
      relayChain: [
        {
          nodeId: 'bot-gpu:active',
          roleKind: 'bot',
          botId: 'bot-gpu',
          displayName: 'gpu-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-gpu-2',
          chatAvailable: true,
          handedOffAt: NOW - 20_000,
          handoffSummary: '正在执行压测脚本',
          assignmentSummary: '执行多卡吞吐基准测试',
          waitingNote: '等待 CUDA 镜像拉取完成',
          links: []
        }
      ],
      workerPods: [],
      waitingNote: '等待 CUDA 镜像拉取完成',
      externalLinks: [],
      updatedAt: NOW - 15_000
    }

    const completedOss: CompletedPipelineItem = {
      pipelineKey: 'done-oss-1',
      taskKey: 'PROJ-15',
      title: '[PROJ-15] 合并依赖升级 PR',
      status: 'done',
      currentBotId: 'bot-oss',
      currentBotName: 'oss-bot',
      currentChatId: 'chat-oss-2',
      itemNumber: 295,
      relayChain: [
        {
          nodeId: 'bot-oss:done',
          roleKind: 'bot',
          botId: 'bot-oss',
          displayName: 'oss-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-oss-2',
          chatAvailable: true,
          handedOffAt: NOW - 120_000,
          handoffSummary: '已完成合入',
          assignmentSummary: '自动升级依赖并验证 CI',
          links: []
        }
      ],
      closeNote: 'PR #88 已合并',
      externalLinks: [],
      completedAt: NOW - 100_000,
      updatedAt: NOW - 100_000
    }

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [needsA, needsB],
            activePipelines: [activeGpu],
            completedPipelines: [completedOss]
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // Initial state: filter bar renders "全部" (4) and deduplicated bot pills (gpu-bot: 2, oss-bot: 2)
    assert.match(html, /data-action="filter-bot"[^>]*data-bot-id=""[^>]*aria-pressed="true"[^>]*>.*全部.*4/s)
    assert.match(html, /data-action="filter-bot"[^>]*data-bot-id="bot-gpu"[^>]*aria-pressed="false"[^>]*>.*gpu-bot.*2/s)
    assert.match(html, /data-action="filter-bot"[^>]*data-bot-id="bot-oss"[^>]*aria-pressed="false"[^>]*>.*oss-bot.*2/s)

    // Select gpu-bot
    ctrl.setBotFilter('bot-gpu')
    assert.equal(ctrl.getState().selectedBotFilter, 'bot-gpu')
    assert.match(html, /匹配 2 \/ 共 4/)
    assert.match(html, /🟠 待你拍板 \(匹配 1 \/ 共 2\)/)
    assert.match(html, /🔵 正在执行 \(匹配 1 \/ 共 1\)/)
    assert.equal(html.includes('data-card-key="needs:item-bot-a"'), true)
    assert.equal(html.includes('data-card-key="needs:item-bot-b"'), false)
    assert.equal(html.includes('data-card-key="active:active-gpu-1"'), true)
    assert.equal(html.includes('data-card-key="completed:done-oss-1"'), false)
    // Telemetry bar keeps real global counts (2 / 1 / 1)
    assert.match(html, /🟠 2 待拍板/)
    assert.match(html, /🔵 1 正在执行/)
    assert.match(html, /🟢 1 已完成/)

    // Switch directly to oss-bot
    ctrl.setBotFilter('bot-oss')
    assert.equal(ctrl.getState().selectedBotFilter, 'bot-oss')
    assert.equal(html.includes('data-card-key="needs:item-bot-a"'), false)
    assert.equal(html.includes('data-card-key="needs:item-bot-b"'), true)
    assert.equal(html.includes('data-card-key="completed:done-oss-1"'), true)

    // Clicking the active bot pill again toggles back to "全部"
    ctrl.setBotFilter('bot-oss')
    assert.equal(ctrl.getState().selectedBotFilter, null)
    assert.equal(html.includes('data-card-key="needs:item-bot-a"'), true)
    assert.equal(html.includes('data-card-key="needs:item-bot-b"'), true)
    assert.equal(html.includes('data-card-key="active:active-gpu-1"'), true)
    assert.equal(html.includes('data-card-key="completed:done-oss-1"'), true)

    ctrl.dispose()
  })

  test('keyword search matches title, item number, bot name, assignment summary, and Waits on case-insensitively and supports clear', async () => {
    const needsItem = makeItem({
      uid: 'item-search-1',
      number: 292,
      botId: 'bot-dev',
      botName: 'dev-bot',
      taskKey: 'PROJ-20',
      title: '[PROJ-20] GPU 推理服务扩容',
      relayChain: [
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'chat-dev-292',
          chatAvailable: true,
          handedOffAt: NOW - 60_000,
          handoffSummary: '等待确认副本数',
          assignmentSummary: '调整 TensorRT 推理参数',
          links: []
        }
      ]
    })

    const activePipe: ActivePipelineItem = {
      pipelineKey: 'pipe-search-2',
      taskKey: 'PROJ-21',
      title: '[PROJ-21] 灰度发布校验',
      status: 'waiting',
      currentBotId: 'bot-qa',
      currentBotName: 'qa-bot',
      currentChatId: 'chat-qa-293',
      itemNumber: 293,
      relayChain: [
        {
          nodeId: 'bot-qa:1',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'waiting',
          round: 1,
          chatId: 'chat-qa-293',
          chatAvailable: true,
          handedOffAt: NOW - 30_000,
          handoffSummary: '等待外部流水线',
          assignmentSummary: '回归接口兼容性',
          waitingNote: 'Waits on upstream Staging deploy',
          links: []
        }
      ],
      workerPods: [],
      waitingNote: 'Waits on upstream Staging deploy',
      externalLinks: [],
      updatedAt: NOW - 25_000
    }

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [needsItem],
            activePipelines: [activePipe],
            completedPipelines: []
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // Match title case-insensitively
    ctrl.setSearchQuery('gpu')
    assert.match(html, /data-action="clear-search"/)
    assert.equal(html.includes('data-card-key="needs:item-search-1"'), true)
    assert.equal(html.includes('data-card-key="active:pipe-search-2"'), false)

    // Match item number "#292"
    ctrl.setSearchQuery('#292')
    assert.equal(html.includes('data-card-key="needs:item-search-1"'), true)
    assert.equal(html.includes('data-card-key="active:pipe-search-2"'), false)

    // Match bot name
    ctrl.setSearchQuery('QA-BOT')
    assert.equal(html.includes('data-card-key="needs:item-search-1"'), false)
    assert.equal(html.includes('data-card-key="active:pipe-search-2"'), true)

    // Match assignment summary
    ctrl.setSearchQuery('tensorrt')
    assert.equal(html.includes('data-card-key="needs:item-search-1"'), true)
    assert.equal(html.includes('data-card-key="active:pipe-search-2"'), false)

    // Match Waits on text
    ctrl.setSearchQuery('staging deploy')
    assert.equal(html.includes('data-card-key="needs:item-search-1"'), false)
    assert.equal(html.includes('data-card-key="active:pipe-search-2"'), true)

    // Clear search restores all cards and hides clear button
    ctrl.clearSearchQuery()
    assert.equal(ctrl.getState().searchQuery, '')
    assert.equal(html.includes('data-action="clear-search"'), false)
    assert.equal(html.includes('data-card-key="needs:item-search-1"'), true)
    assert.equal(html.includes('data-card-key="active:pipe-search-2"'), true)

    ctrl.dispose()
  })

  test('combined bot filter + keyword search shows empty state and reset button when no cards match', async () => {
    const itemA = makeItem({
      uid: 'item-combo-1',
      number: 301,
      botId: 'bot-dev',
      botName: 'dev-bot',
      title: '[PROJ-30] 修复登录鉴权超时',
      relayChain: [
        {
          nodeId: 'bot-dev:combo',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'chat-dev-301',
          chatAvailable: true,
          handedOffAt: NOW - 60_000,
          handoffSummary: '等待鉴权方案拍板',
          assignmentSummary: '排查登录超时原因',
          links: []
        }
      ]
    })
    const itemB = makeItem({
      uid: 'item-combo-2',
      number: 302,
      botId: 'bot-qa',
      botName: 'qa-bot',
      title: '[PROJ-31] 补充 GPU 压测报告',
      relayChain: [
        {
          nodeId: 'bot-qa:combo',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'chat-qa-302',
          chatAvailable: true,
          handedOffAt: NOW - 40_000,
          handoffSummary: '等待压测结论确认',
          assignmentSummary: '汇总 GPU 压测指标',
          links: []
        }
      ]
    })

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [itemA, itemB],
            activePipelines: [],
            completedPipelines: []
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    ctrl.setBotFilter('bot-dev')
    ctrl.setSearchQuery('GPU')

    assert.match(html, /filter-empty-state/)
    assert.match(html, /未找到匹配的任务/)
    assert.match(html, /data-action="reset-filters"/)
    assert.match(html, /匹配 0 \/ 共 2/)
    assert.equal(html.includes('data-card-key="needs:item-combo-1"'), false)
    assert.equal(html.includes('data-card-key="needs:item-combo-2"'), false)

    // Reset filters clears both bot selection and keyword query
    ctrl.resetFilters()
    assert.equal(ctrl.getState().selectedBotFilter, null)
    assert.equal(ctrl.getState().searchQuery, '')
    assert.equal(html.includes('filter-empty-state'), false)
    assert.equal(html.includes('data-card-key="needs:item-combo-1"'), true)
    assert.equal(html.includes('data-card-key="needs:item-combo-2"'), true)

    ctrl.dispose()
  })

  test('background snapshot refresh preserves active bot filter and search query even if selected bot temporarily has no cards', async () => {
    const itemDev = makeItem({
      uid: 'item-refresh-dev',
      number: 401,
      botId: 'bot-dev',
      botName: 'dev-bot',
      title: '[PROJ-40] 优化 PR 构建缓存',
      relayChain: [
        {
          nodeId: 'bot-dev:refresh',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'chat-dev-401',
          chatAvailable: true,
          handedOffAt: NOW - 60_000,
          handoffSummary: '等待确认缓存策略',
          assignmentSummary: '优化 PR 构建缓存命中',
          links: []
        }
      ]
    })
    const itemQa = makeItem({
      uid: 'item-refresh-qa',
      number: 402,
      botId: 'bot-qa',
      botName: 'qa-bot',
      title: '[PROJ-41] 回归测试 PR 流水线',
      relayChain: [
        {
          nodeId: 'bot-qa:refresh',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'chat-qa-402',
          chatAvailable: true,
          handedOffAt: NOW - 30_000,
          handoffSummary: '等待回归放行',
          assignmentSummary: '执行 PR 流水线回归',
          links: []
        }
      ]
    })

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [itemDev, itemQa],
            activePipelines: [],
            completedPipelines: []
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    ctrl.setBotFilter('bot-dev')
    ctrl.setSearchQuery('PR')
    assert.equal(html.includes('data-card-key="needs:item-refresh-dev"'), true)
    assert.equal(html.includes('data-card-key="needs:item-refresh-qa"'), false)

    // 15s background refresh arrives where bot-dev still has matching card
    bridge.emit(
      'inbox.updated',
      makeSnapshot({
        items: [itemDev, itemQa],
        activePipelines: [],
        completedPipelines: [],
        lastSyncedAt: NOW + 15_000
      })
    )
    assert.equal(ctrl.getState().selectedBotFilter, 'bot-dev')
    assert.equal(ctrl.getState().searchQuery, 'PR')
    assert.equal(html.includes('data-card-key="needs:item-refresh-dev"'), true)
    assert.equal(html.includes('data-card-key="needs:item-refresh-qa"'), false)

    // Subsequent refresh arrives where bot-dev temporarily has 0 cards
    bridge.emit(
      'inbox.updated',
      makeSnapshot({
        items: [itemQa],
        activePipelines: [],
        completedPipelines: [],
        lastSyncedAt: NOW + 30_000
      })
    )
    assert.equal(ctrl.getState().selectedBotFilter, 'bot-dev')
    assert.equal(ctrl.getState().searchQuery, 'PR')
    assert.match(html, /data-action="filter-bot"[^>]*data-bot-id="bot-dev"[^>]*aria-pressed="true"[^>]*>.*dev-bot.*0/s)
    assert.match(html, /filter-empty-state/)
    assert.match(html, /当前选中的 Bot「dev-bot」暂无任务卡片/)
    assert.match(html, /data-action="reset-filters"/)

    ctrl.dispose()
  })

  test('review P2 fixes: empty snapshot keeps search input mounted, setSearchQuery supports forceRender for IME composition flush, and long unbroken bot name wraps safely', async () => {
    const itemA = makeItem({
      uid: 'item-p2-1',
      number: 501,
      botId: 'bot-long',
      botName: 'superlongcontinuousenglishbotnamewithoutspaces0123456789',
      title: '[PROJ-50] 验证空态与超长 Bot 名称'
    })

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items: [itemA],
            activePipelines: [],
            completedPipelines: []
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} })
      }
    })

    let html = ''
    let renderCount = 0
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        renderCount += 1
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // P2-1: setSearchQuery with same value skips redundant render by default, but forceRender flushes pending IME composition updates
    ctrl.setSearchQuery('PROJ')
    const countAfterFirstSet = renderCount
    ctrl.setSearchQuery('PROJ')
    assert.equal(renderCount, countAfterFirstSet)
    ctrl.setSearchQuery('PROJ', { forceRender: true })
    assert.equal(renderCount, countAfterFirstSet + 1)

    // P2-3: long unbroken English bot name renders in empty state when bot has 0 cards after refresh
    ctrl.setBotFilter('bot-long')
    ctrl.clearSearchQuery()
    bridge.emit(
      'inbox.updated',
      makeSnapshot({
        items: [
          makeItem({
            uid: 'item-p2-other',
            number: 502,
            botId: 'bot-other',
            botName: 'other-bot',
            title: '[PROJ-51] 其他 Bot 任务',
            relayChain: [
              {
                nodeId: 'bot-other:1',
                roleKind: 'bot',
                botId: 'bot-other',
                displayName: 'other-bot',
                visualState: 'waiting_owner',
                round: 1,
                chatId: 'chat-other-502',
                chatAvailable: true,
                handedOffAt: NOW - 10_000,
                handoffSummary: '等待确认',
                assignmentSummary: '其他任务',
                links: []
              }
            ]
          })
        ],
        activePipelines: [],
        completedPipelines: [],
        lastSyncedAt: NOW + 15_000
      })
    )
    assert.match(html, /filter-empty-state/)
    assert.match(
      html,
      /当前选中的 Bot「superlongcontinuousenglishbotnamewithoutspaces0123456789」暂无任务卡片/
    )

    // P2-2: resetting filters and transitioning to a 0-card empty snapshot still keeps the search input mounted
    ctrl.resetFilters()
    bridge.emit(
      'inbox.updated',
      makeSnapshot({
        items: [],
        activePipelines: [],
        completedPipelines: [],
        lastSyncedAt: NOW + 30_000
      })
    )
    assert.match(html, /data-action="search-input"/)
    assert.match(html, /全员待命/)

    // Verify CSS wrap guard for long bot names and app.mjs pendingRenderAfterComposition flush
    const stylesPath = path.resolve(process.cwd(), 'panel', 'styles.css')
    const stylesCss = await fs.readFile(stylesPath, 'utf8')
    assert.match(stylesCss, /\.empty-desc\s*\{[^}]*max-width:\s*min\(100%,\s*280px\);[^}]*overflow-wrap:\s*anywhere;/s)
    assert.match(stylesCss, /\.filter-empty-state\s+\.empty-desc\s*\{[^}]*max-width:\s*min\(100%,\s*280px\);[^}]*overflow-wrap:\s*anywhere;/s)

    const appPath = path.resolve(process.cwd(), 'panel', 'app.mjs')
    const appSource = await fs.readFile(appPath, 'utf8')
    assert.match(appSource, /pendingRenderAfterComposition/)
    assert.match(appSource, /setSearchQuery\(target\.value,\s*\{\s*forceRender:\s*shouldForceFlush\s*\}\)/)

    ctrl.dispose()
  })

  test('bot filter pills wrap and collapse beyond threshold, keep selected hidden bot visible, preserve expanded state on refresh, and keep search bar sticky', async () => {
    const botNames = [
      'alpha-bot',
      'beta-bot',
      'gamma-bot',
      'delta-bot',
      'epsilon-bot',
      'zeta-bot',
      'eta-bot',
      'theta-bot'
    ]
    const items = botNames.map((name, idx) =>
      makeItem({
        uid: `item-wrap-${idx + 1}`,
        number: 600 + idx + 1,
        botId: `bot-${idx + 1}`,
        botName: name,
        title: `[PROJ-${60 + idx}] 任务 ${name}`,
        relayChain: [
          {
            nodeId: `bot-${idx + 1}:1`,
            roleKind: 'bot',
            botId: `bot-${idx + 1}`,
            displayName: name,
            visualState: 'waiting_owner',
            round: 1,
            chatId: `chat-wrap-${idx + 1}`,
            chatAvailable: true,
            handedOffAt: NOW - (idx + 1) * 10_000,
            handoffSummary: `等待 ${name} 确认`,
            assignmentSummary: `执行 ${name} 子任务`,
            links: []
          }
        ]
      })
    )

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () =>
          makeSnapshot({
            items,
            activePipelines: [],
            completedPipelines: []
          }),
        'inbox.getBotAvatars': () => ({ avatars: {} })
      }
    })

    let html = ''
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // Search input lives inside dedicated sticky container separate from bot pills section
    assert.match(html, /class="filter-search-sticky"[^>]*>.*data-action="search-input"/s)
    assert.equal(ctrl.getState().isBotPillsExpanded, false)

    // Default collapsed: 5 visible bot pills + expand toggle (+3)
    const collapsedPillMatches = html.match(/data-action="filter-bot"[^>]*data-bot-id="bot-\d+"/g) ?? []
    assert.equal(collapsedPillMatches.length, 5)
    assert.match(
      html,
      /data-action="toggle-bot-pills"[^>]*aria-expanded="false"[^>]*>展开全部 \(\+3\) ▾<\/button>/
    )

    // Expand all 8 bot pills
    ctrl.toggleBotPillsExpanded()
    assert.equal(ctrl.getState().isBotPillsExpanded, true)
    const expandedPillMatches = html.match(/data-action="filter-bot"[^>]*data-bot-id="bot-\d+"/g) ?? []
    assert.equal(expandedPillMatches.length, 8)
    assert.match(
      html,
      /data-action="toggle-bot-pills"[^>]*aria-expanded="true"[^>]*>收起 ▴<\/button>/
    )

    // Background 15s refresh preserves expanded state
    bridge.emit(
      'inbox.updated',
      makeSnapshot({
        items,
        activePipelines: [],
        completedPipelines: [],
        lastSyncedAt: NOW + 15_000
      })
    )
    assert.equal(ctrl.getState().isBotPillsExpanded, true)
    assert.equal(
      (html.match(/data-action="filter-bot"[^>]*data-bot-id="bot-\d+"/g) ?? []).length,
      8
    )

    // Select a bot that falls in the collapsed tail (zeta-bot is sorted last alphabetically) and collapse
    ctrl.setBotFilter('bot-6')
    ctrl.toggleBotPillsExpanded(false)
    assert.equal(ctrl.getState().isBotPillsExpanded, false)
    assert.match(
      html,
      /data-action="filter-bot"[^>]*data-bot-id="bot-6"[^>]*aria-pressed="true"/
    )
    assert.match(
      html,
      /data-action="toggle-bot-pills"[^>]*aria-expanded="false"[^>]*>展开全部 \(\+2\) ▾<\/button>/
    )

    // CSS assertions: equal-width responsive grid without horizontal scroll, sticky search bar with z-index and opaque bg
    const stylesPath = path.resolve(process.cwd(), 'panel', 'styles.css')
    const stylesCss = await fs.readFile(stylesPath, 'utf8')
    const pillsBlockMatch = stylesCss.match(/\.filter-bot-pills\s*\{([^}]*)\}/s)
    assert.ok(pillsBlockMatch, 'expected .filter-bot-pills CSS block')
    assert.match(pillsBlockMatch[1], /display:\s*grid;/)
    assert.match(pillsBlockMatch[1], /grid-template-columns:\s*repeat\(auto-fill,\s*minmax\(110px,\s*1fr\)\);/)
    assert.equal(/overflow-x:\s*auto/.test(pillsBlockMatch[1]), false)

    // Toggle button lives in minimalist footer row (.filter-status-row), outside the bot grid
    assert.match(html, /class="filter-status-row"[\s\S]*class="filter-status-actions"[\s\S]*data-action="toggle-bot-pills"/)

    const stickyBlockMatch = stylesCss.match(/\.filter-search-sticky\s*\{([^}]*)\}/s)
    assert.ok(stickyBlockMatch, 'expected .filter-search-sticky CSS block')
    assert.match(stickyBlockMatch[1], /position:\s*sticky;/)
    assert.match(stickyBlockMatch[1], /top:\s*var\(--ny-telemetry-height/)
    assert.match(stickyBlockMatch[1], /z-index:\s*\d+;/)
    assert.match(stickyBlockMatch[1], /background-color:\s*var\(--ny-sticky-bg\);/)

    ctrl.dispose()
  })

  test('four-zone waitingPipelines: included in bot filter counts, bot filtering, keyword search, jumpToZone empty notice, and filter reset', async () => {
    const needsItem = makeItem({
      uid: 'item-4z-needs',
      number: 601,
      botId: 'bot-dev',
      botName: 'dev-bot',
      taskKey: 'PROJ-601',
      title: '[PROJ-601] 审批发布配置',
      relayChain: [
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'waiting_owner',
          round: 1,
          chatId: 'chat-dev-601',
          chatAvailable: true,
          handedOffAt: NOW - 60_000,
          handoffSummary: null,
          waitingNote: null,
          itemStatus: 'needs_you',
          itemNumber: 601,
          links: [],
          workerPods: []
        }
      ]
    })

    const activePipe: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-602',
      taskKey: 'PROJ-602',
      title: '[PROJ-602] 执行端到端回归',
      status: 'working',
      currentBotId: 'bot-qa',
      currentBotName: 'qa-bot',
      currentChatId: 'chat-qa-602',
      itemNumber: 602,
      relayChain: [
        {
          nodeId: 'bot-qa:1',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'working',
          round: 1,
          chatId: 'chat-qa-602',
          chatAvailable: true,
          handedOffAt: NOW - 45_000,
          handoffSummary: null,
          waitingNote: null,
          itemStatus: 'in_progress',
          itemNumber: 602,
          links: [],
          workerPods: []
        }
      ],
      workerPods: [],
      waitingNote: null,
      externalLinks: [],
      updatedAt: NOW - 45_000
    }

    const waitingDev: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-603',
      taskKey: 'PROJ-603',
      title: '[PROJ-603] 等待上游镜像构建',
      status: 'waiting',
      currentBotId: 'bot-dev',
      currentBotName: 'dev-bot',
      currentChatId: 'chat-dev-603',
      itemNumber: 603,
      relayChain: [
        {
          nodeId: 'bot-dev:1',
          roleKind: 'bot',
          botId: 'bot-dev',
          displayName: 'dev-bot',
          visualState: 'waiting',
          round: 1,
          chatId: 'chat-dev-603',
          chatAvailable: true,
          handedOffAt: NOW - 120_000,
          handoffSummary: null,
          waitingNote: 'Waits on upstream CI-PIPELINE-99',
          itemStatus: 'waiting',
          itemNumber: 603,
          links: [],
          workerPods: []
        }
      ],
      workerPods: [],
      waitingNote: 'Waits on upstream CI-PIPELINE-99',
      externalLinks: [],
      updatedAt: NOW - 120_000
    }

    const waitingOps: ActivePipelineItem = {
      pipelineKey: 'task:PROJ-604',
      taskKey: 'PROJ-604',
      title: '[PROJ-604] 等待灰度窗口开启',
      status: 'waiting',
      currentBotId: 'bot-ops',
      currentBotName: 'ops-bot',
      currentChatId: 'chat-ops-604',
      itemNumber: 604,
      relayChain: [
        {
          nodeId: 'bot-ops:1',
          roleKind: 'bot',
          botId: 'bot-ops',
          displayName: 'ops-bot',
          visualState: 'waiting',
          round: 1,
          chatId: 'chat-ops-604',
          chatAvailable: true,
          handedOffAt: NOW - 90_000,
          handoffSummary: null,
          waitingNote: '等待维护窗口 02:00 UTC',
          itemStatus: 'waiting',
          itemNumber: 604,
          links: [],
          workerPods: []
        }
      ],
      workerPods: [],
      waitingNote: '等待维护窗口 02:00 UTC',
      externalLinks: [],
      updatedAt: NOW - 90_000
    }

    const completedPipe: CompletedPipelineItem = {
      pipelineKey: 'task:PROJ-605',
      taskKey: 'PROJ-605',
      title: '[PROJ-605] 历史巡检已完成',
      status: 'done',
      currentBotId: 'bot-qa',
      currentBotName: 'qa-bot',
      currentChatId: 'chat-qa-605',
      itemNumber: 605,
      relayChain: [
        {
          nodeId: 'bot-qa:1',
          roleKind: 'bot',
          botId: 'bot-qa',
          displayName: 'qa-bot',
          visualState: 'completed',
          round: 1,
          chatId: 'chat-qa-605',
          chatAvailable: true,
          handedOffAt: NOW - 300_000,
          handoffSummary: null,
          waitingNote: null,
          itemStatus: 'done',
          itemNumber: 605,
          links: [],
          workerPods: []
        }
      ],
      closeNote: '巡检通过',
      externalLinks: [],
      completedAt: NOW - 240_000,
      updatedAt: NOW - 240_000
    }

    const snap = makeSnapshot({
      items: [needsItem],
      activePipelines: [activePipe],
      waitingPipelines: [waitingDev, waitingOps],
      completedPipelines: [completedPipe]
    })

    const bridge = createFakeFrameBridge({
      requests: {
        'inbox.getState': () => snap,
        'inbox.refresh': () => snap,
        'inbox.getBotAvatars': () => ({ avatars: {} })
      }
    })

    let html = ''
    const scrollCalls: Array<{ zone: string; empty: boolean }> = []
    const ctrl = createPanelController({
      orcaApi: bridge.orcaApi,
      now: () => NOW,
      onRender: (nextHtml) => {
        html = nextHtml
      },
      onScrollToZone: (zone, info) => {
        scrollCalls.push({ zone, empty: info.empty })
      }
    })
    await ctrl.init()
    await flushMicrotasks()

    // Total count across all 4 zones is 5 (1 needs + 1 active + 2 waiting + 1 completed)
    assert.match(html, /data-action="filter-bot"[^>]*data-bot-id=""[^>]*aria-pressed="true"[^>]*>.*全部.*5/s)
    assert.match(html, /data-action="filter-bot"[^>]*data-bot-id="bot-dev"[^>]*>.*dev-bot.*2/s)
    assert.match(html, /data-action="filter-bot"[^>]*data-bot-id="bot-qa"[^>]*>.*qa-bot.*2/s)
    assert.match(html, /data-action="filter-bot"[^>]*data-bot-id="bot-ops"[^>]*>.*ops-bot.*1/s)
    assert.match(html, /⏳ 2 等待中/)
    assert.match(html, /⏳ 等待中 \(2\)/)

    // Filter by bot-dev: 1 needs + 1 waiting = 2 / 5
    ctrl.setBotFilter('bot-dev')
    assert.match(html, /匹配 2 \/ 共 5/)
    assert.match(html, /🟠 待你拍板 \(匹配 1 \/ 共 1\)/)
    assert.match(html, /⏳ 等待中 \(匹配 1 \/ 共 2\)/)
    assert.equal(html.includes('data-card-key="waiting:task:PROJ-603"'), true)
    assert.equal(html.includes('data-card-key="waiting:task:PROJ-604"'), false)
    assert.equal(html.includes('id="zone-active"'), false)
    assert.equal(html.includes('id="zone-completed"'), false)
    // Telemetry bar keeps real 4-zone totals
    assert.match(html, /🟠 1 待拍板/)
    assert.match(html, /🔵 1 正在执行/)
    assert.match(html, /⏳ 2 等待中/)
    assert.match(html, /🟢 1 已完成/)

    // Filter by bot-qa (has 0 waiting cards): waiting section hides and jumpToZone('waiting') reports filtered empty notice
    ctrl.setBotFilter('bot-qa')
    assert.equal(html.includes('id="zone-waiting"'), false)
    ctrl.jumpToZone('waiting')
    assert.match(html, /当前筛选条件下暂无「等待中」匹配事项/)
    assert.deepEqual(scrollCalls[scrollCalls.length - 1], { zone: 'waiting', empty: true })

    // Keyword search matches waitingPipelines by waitingNote (case-insensitive)
    ctrl.setBotFilter(null)
    ctrl.setSearchQuery('ci-pipeline-99')
    assert.match(html, /匹配 1 \/ 共 5/)
    assert.match(html, /⏳ 等待中 \(匹配 1 \/ 共 2\)/)
    assert.equal(html.includes('data-card-key="waiting:task:PROJ-603"'), true)
    assert.equal(html.includes('data-card-key="waiting:task:PROJ-604"'), false)

    // Keyword search matches waitingPipelines by #itemNumber
    ctrl.setSearchQuery('#604')
    assert.match(html, /匹配 1 \/ 共 5/)
    assert.equal(html.includes('data-card-key="waiting:task:PROJ-604"'), true)
    assert.equal(html.includes('data-card-key="waiting:task:PROJ-603"'), false)

    // Non-matching search shows empty state; resetFilters restores all 4 zones
    ctrl.setSearchQuery('no-such-waiting-keyword')
    assert.match(html, /未找到匹配的任务/)
    assert.equal(html.includes('id="zone-waiting"'), false)
    ctrl.resetFilters()
    assert.equal(html.includes('id="zone-waiting"'), true)
    assert.equal(html.includes('data-card-key="waiting:task:PROJ-603"'), true)
    assert.equal(html.includes('data-card-key="waiting:task:PROJ-604"'), true)
    assert.match(html, /⏳ 等待中 \(2\)/)

    ctrl.dispose()
  })
})
