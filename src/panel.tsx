import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Checkbox,
  Collapsible,
  EmptyState,
  Heading,
  IconButton,
  Link,
  Markdown,
  plugin,
  read,
  RelativeTime,
  Row,
  set,
  shell,
  Skeleton,
  Spinner,
  Stack,
  Text,
  Textarea,
  update,
  type HostError,
  type PanelContext
} from 'orca'
import { sanitizeExternalUrl, sortInboxItems } from './domain.ts'
import type {
  ActivePipelineItem,
  InboxItem,
  InboxQuestion,
  InboxSnapshot,
  RelayNode,
  SubmitAnswer,
  WorkerPod
} from './protocol.ts'

type PanelError = {
  code: string
  message: string
}

type PanelNotice = {
  tone: 'success' | 'warning'
  message: string
}

const snapshot = atom<InboxSnapshot | null>(null)
const loadError = atom<PanelError | null>(null)
const isRefreshing = atom<boolean>(false)
const draftsByUid = atom<Record<string, string>>({})
const selectionsByUid = atom<Record<string, Record<number, string[]>>>({})
const submittingByUid = atom<Record<string, boolean>>({})
const submitErrorsByUid = atom<Record<string, string>>({})
const actionNotice = atom<PanelNotice | null>(null)

// Synchronous re-entrancy guard (independent of batched atom updates) so double-clicks
// or simultaneous button + Cmd+Enter presses in the same tick cannot dispatch two RPCs.
const inFlightSubmitUids = new Set<string>()

function resetPanelState(): void {
  inFlightSubmitUids.clear()
  set(snapshot, null)
  set(loadError, null)
  set(isRefreshing, false)
  set(draftsByUid, {})
  set(selectionsByUid, {})
  set(submittingByUid, {})
  set(submitErrorsByUid, {})
  set(actionNotice, null)
}

function toPanelError(err: unknown): PanelError {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const hostErr = err as HostError
    return {
      code: String(hostErr.code || 'action_failed'),
      message: hostErr.message || String(hostErr.code || '操作失败')
    }
  }
  if (err instanceof Error) {
    return { code: 'action_failed', message: err.message }
  }
  return { code: 'action_failed', message: '操作失败，请稍后重试。' }
}

function isPermissionOrUnavailable(err: PanelError | null, pollError: string | null): boolean {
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

function makeSubmissionId(): string {
  const cryptoObj = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : undefined
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID()
  }
  return `sub_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function getSelectedLabels(
  selections: Record<string, Record<number, string[]>>,
  uid: string,
  qIdx: number
): string[] {
  return selections[uid]?.[qIdx] ?? []
}

function hasAnySelectedOption(
  item: InboxItem,
  selections: Record<string, Record<number, string[]>>
): boolean {
  const byQ = selections[item.uid]
  if (!byQ) {
    return false
  }
  return item.questions.some((_, idx) => (byQ[idx]?.length ?? 0) > 0)
}

function buildAnswersFromSelections(
  item: InboxItem,
  selections: Record<string, Record<number, string[]>>
): SubmitAnswer[] {
  const byQ = selections[item.uid] ?? {}
  return item.questions.map((q, idx) => ({
    prompt: q.prompt,
    selectedLabels: byQ[idx] ?? []
  }))
}

function setDraft(uid: string, value: string): void {
  update(draftsByUid, (prev) => ({ ...prev, [uid]: value }))
}

function toggleMultiOption(uid: string, qIdx: number, label: string, checked: boolean): void {
  update(selectionsByUid, (prev) => {
    const itemSel = { ...(prev[uid] ?? {}) }
    const current = itemSel[qIdx] ?? []
    const next = checked
      ? current.includes(label)
        ? current
        : [...current, label]
      : current.filter((item) => item !== label)
    itemSel[qIdx] = next
    return { ...prev, [uid]: itemSel }
  })
}

function selectSingleOption(uid: string, qIdx: number, label: string): void {
  update(selectionsByUid, (prev) => {
    const itemSel = { ...(prev[uid] ?? {}) }
    const current = itemSel[qIdx] ?? []
    itemSel[qIdx] = current[0] === label ? [] : [label]
    return { ...prev, [uid]: itemSel }
  })
}

function clearCardDraftState(uid: string): void {
  update(draftsByUid, (prev) => {
    if (!(uid in prev)) {
      return prev
    }
    const next = { ...prev }
    delete next[uid]
    return next
  })
  update(selectionsByUid, (prev) => {
    if (!(uid in prev)) {
      return prev
    }
    const next = { ...prev }
    delete next[uid]
    return next
  })
  update(submitErrorsByUid, (prev) => {
    if (!(uid in prev)) {
      return prev
    }
    const next = { ...prev }
    delete next[uid]
    return next
  })
}

async function refreshInbox(options: { silent?: boolean } = {}): Promise<void> {
  if (read(isRefreshing)) {
    return
  }
  set(isRefreshing, true)
  if (!options.silent) {
    set(actionNotice, null)
  }
  try {
    const next = await plugin.request('inbox.refresh')
    set(snapshot, next)
    set(loadError, null)
  } catch (err) {
    if (!options.silent) {
      const parsed = toPanelError(err)
      if (read(snapshot) === null) {
        set(loadError, parsed)
      } else {
        set(actionNotice, { tone: 'warning', message: parsed.message })
      }
    }
  } finally {
    set(isRefreshing, false)
  }
}

async function submitCard(
  item: InboxItem,
  answers: SubmitAnswer[],
  rawCustomText: string
): Promise<void> {
  if (inFlightSubmitUids.has(item.uid) || read(submittingByUid)[item.uid]) {
    return
  }
  const customText = rawCustomText.trim()
  const hasAnswer = answers.some((ans) => ans.selectedLabels.length > 0)
  if (!hasAnswer && !customText) {
    update(submitErrorsByUid, (prev) => ({
      ...prev,
      [item.uid]: '请选择至少一个选项或填写自定义批复内容。'
    }))
    return
  }

  inFlightSubmitUids.add(item.uid)
  const submissionId = makeSubmissionId()
  update(submittingByUid, (prev) => ({ ...prev, [item.uid]: true }))
  update(submitErrorsByUid, (prev) => {
    const next = { ...prev }
    delete next[item.uid]
    return next
  })

  try {
    const res = await plugin.request('inbox.submitReply', {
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
    clearCardDraftState(item.uid)
    set(snapshot, res.snapshot)
    set(loadError, null)
    set(actionNotice, res.notice ? { tone: 'success', message: res.notice } : null)
  } catch (err) {
    const parsed = toPanelError(err)
    update(submitErrorsByUid, (prev) => ({
      ...prev,
      [item.uid]: parsed.message
    }))
    void refreshInbox({ silent: true })
  } finally {
    inFlightSubmitUids.delete(item.uid)
    update(submittingByUid, (prev) => {
      const next = { ...prev }
      delete next[item.uid]
      return next
    })
  }
}

function submitSelectedOrDraft(item: InboxItem, overrideText?: string): void {
  const selections = read(selectionsByUid)
  const answers = buildAnswersFromSelections(item, selections)
  const draft = overrideText !== undefined ? overrideText : (read(draftsByUid)[item.uid] ?? '')
  void submitCard(item, answers, draft)
}

async function handleOpenExternal(rawUrl: string): Promise<void> {
  const safeUrl = sanitizeExternalUrl(rawUrl)
  if (!safeUrl) {
    set(actionNotice, {
      tone: 'warning',
      message: '已拦截不安全的外部链接协议，仅允许 http/https 链接。'
    })
    return
  }
  set(actionNotice, null)
  try {
    const res = await shell.openExternal(safeUrl)
    if (!res.opened && res.reason === 'consent-unavailable') {
      set(actionNotice, {
        tone: 'warning',
        message: '当前窗口无法确认外链授权，请在桌面窗口激活后重试。'
      })
    }
  } catch (err) {
    set(actionNotice, { tone: 'warning', message: toPanelError(err).message })
  }
}

async function handleOpenChatTarget(botId: string, chatId: string): Promise<void> {
  set(actionNotice, null)
  try {
    await plugin.request('inbox.openChat', { botId, chatId })
  } catch (err) {
    set(actionNotice, { tone: 'warning', message: toPanelError(err).message })
  }
}

async function handleOpenChat(item: InboxItem): Promise<void> {
  await handleOpenChatTarget(item.botId, item.chatId)
}

async function handleFocusWorker(pod: WorkerPod): Promise<void> {
  set(actionNotice, null)
  try {
    await plugin.request('inbox.focusWorker', {
      terminalHandle: pod.terminalHandle,
      worktreeId: pod.worktreeId,
      workspaceKind: pod.workspaceKind
    })
  } catch (err) {
    set(actionNotice, { tone: 'warning', message: toPanelError(err).message })
  }
}

export function setup(ctx: PanelContext): void {
  resetPanelState()

  ctx.subscriptions.push(
    plugin.on('inbox.updated', (next) => {
      if (ctx.signal.aborted) {
        return
      }
      set(snapshot, next)
      set(loadError, null)
    })
  )

  void plugin
    .request('inbox.getState')
    .then((initial) => {
      if (ctx.signal.aborted) {
        return
      }
      set(snapshot, initial)
      set(loadError, null)
    })
    .catch((err) => {
      if (ctx.signal.aborted) {
        return
      }
      set(loadError, toPanelError(err))
    })
}

function renderRelayChain(chain: readonly RelayNode[], keyPrefix: string) {
  if (chain.length === 0) {
    return null
  }
  return (
    <Row gap="xs" align="center" wrap>
      {chain.flatMap((node, idx) => {
        const nodes = []
        if (idx > 0) {
          nodes.push(
            <Text key={`${keyPrefix}-arrow-${idx}`} muted size="xs">
              ➔
            </Text>
          )
        }
        const label = node.round > 1 ? `${node.displayName} R${node.round}` : node.displayName
        if (node.visualState === 'waiting_owner') {
          nodes.push(
            <Badge key={`${keyPrefix}-${node.nodeId}`} tone="warning">
              {`🟠 🫵 ${node.displayName}`}
            </Badge>
          )
        } else if (node.roleKind === 'owner') {
          nodes.push(
            <Badge key={`${keyPrefix}-${node.nodeId}`} tone="neutral">
              {node.displayName}
            </Badge>
          )
        } else if (node.visualState === 'active') {
          nodes.push(
            <Box
              key={`${keyPrefix}-${node.nodeId}`}
              direction="row"
              align="center"
              gap="xs"
              border="accent"
              radius="full"
              background="accent"
              paddingX="xs"
            >
              <Spinner label="执行中" labelHidden />
              <Button
                variant="ghost"
                tone="accent"
                size="xs"
                tooltip="点击打开该棒具体会话"
                onPress={() => void handleOpenChatTarget(node.botId ?? '', node.chatId ?? '')}
              >
                {label}
              </Button>
            </Box>
          )
        } else {
          nodes.push(
            <Button
              key={`${keyPrefix}-${node.nodeId}`}
              variant="ghost"
              tone="neutral"
              size="xs"
              icon="check"
              tooltip="点击打开该棒具体会话"
              onPress={() => void handleOpenChatTarget(node.botId ?? '', node.chatId ?? '')}
            >
              {label}
            </Button>
          )
        }
        return nodes
      })}
    </Row>
  )
}

function renderWorkerPods(pods: readonly WorkerPod[]) {
  if (pods.length === 0) {
    return null
  }
  return (
    <Stack gap="xs">
      {pods.map((pod) => (
        <Box
          key={pod.podId}
          border="accent"
          radius="md"
          background="muted"
          padding="sm"
          gap="xs"
        >
          <Row justify="between" align="center" gap="xs" wrap>
            <Row gap="xs" align="center">
              <Spinner label="Worker 运行中" labelHidden />
              <Text size="xs" weight="semibold">
                {`Worker · ${pod.agentName}`}
              </Text>
              {pod.branch ? <Badge tone="neutral">{pod.branch}</Badge> : null}
            </Row>
            <Row gap="xs" align="center">
              <RelativeTime at={pod.startedAt} format="duration" muted />
              <Button
                variant="outline"
                tone="accent"
                size="xs"
                icon="terminal"
                onPress={() => void handleFocusWorker(pod)}
              >
                聚焦
              </Button>
            </Row>
          </Row>
          <Text size="xs" muted truncate>
            {pod.taskSummary}
          </Text>
        </Box>
      ))}
    </Stack>
  )
}

function renderHopRecords(keyPrefix: string, chain: readonly RelayNode[]) {
  const hops = chain.filter((node) => node.visualState !== 'waiting_owner')
  if (hops.length === 0) {
    return null
  }
  return (
    <Collapsible title={`展开每棒记录 (${hops.length} 棒)`} defaultOpen={false}>
      <Stack gap="xs">
        {hops.map((hop, idx) => {
          const safeHopLinks = hop.links.filter((link) => sanitizeExternalUrl(link.url) !== null)
          return (
            <Box
              key={`${keyPrefix}-hop-${hop.nodeId}`}
              background="muted"
              radius="sm"
              padding="xs"
              gap="xs"
            >
              <Row justify="between" align="center" gap="xs">
                <Text size="xs" weight="medium">
                  {`#${idx + 1} ${hop.displayName}${hop.round > 1 ? ` (R${hop.round})` : ''}`}
                </Text>
                {hop.handedOffAt ? (
                  <RelativeTime at={hop.handedOffAt} format="short" muted />
                ) : (
                  <Text size="xs" muted>
                    --
                  </Text>
                )}
              </Row>
              <Text size="xs" muted>
                {hop.handoffSummary || '无交接摘要'}
              </Text>
              {safeHopLinks.length > 0 ? (
                <Row gap="xs" wrap>
                  {safeHopLinks.map((link) => (
                    <Link
                      key={`${keyPrefix}-hop-${hop.nodeId}-${link.url}`}
                      onPress={() => void handleOpenExternal(link.url)}
                    >
                      {link.label}
                    </Link>
                  ))}
                </Row>
              ) : null}
            </Box>
          )
        })}
      </Stack>
    </Collapsible>
  )
}

function renderSingleQuestionQuickOptions(
  item: InboxItem,
  question: InboxQuestion,
  draft: string,
  submitting: boolean
) {
  return (
    <Stack gap="xs">
      <Text size="sm" weight="medium">
        {question.prompt}
      </Text>
      {question.options.map((opt, idx) => {
        const isRecommended = question.recommended === idx
        return (
          <Stack gap="none" key={`${item.uid}-opt-${idx}`}>
            <Button
              variant={isRecommended ? 'solid' : 'outline'}
              tone={isRecommended ? 'accent' : 'neutral'}
              size="sm"
              disabled={submitting}
              onPress={() =>
                void submitCard(
                  item,
                  [{ prompt: question.prompt, selectedLabels: [opt.label] }],
                  draft
                )
              }
            >
              {isRecommended ? `★ 推荐 · ${opt.label}` : opt.label}
            </Button>
            {opt.detail ? (
              <Text size="xs" muted>
                {opt.detail}
              </Text>
            ) : null}
          </Stack>
        )
      })}
    </Stack>
  )
}

function renderMultiOrCompositeQuestions(
  item: InboxItem,
  selections: Record<string, Record<number, string[]>>,
  draft: string,
  submitting: boolean
) {
  const hasSelection = hasAnySelectedOption(item, selections)
  const isComposite = item.questions.length > 1

  return (
    <Stack gap="sm">
      {item.questions.map((q, qIdx) => {
        const chosen = getSelectedLabels(selections, item.uid, qIdx)
        return (
          <Stack gap="xs" key={`${item.uid}-q-${qIdx}`}>
            <Text size="sm" weight="medium">
              {isComposite ? `Q${qIdx + 1}. ${q.prompt}` : q.prompt}
            </Text>
            {q.multi
              ? q.options.map((opt, optIdx) => {
                  const isRecommended = q.recommended === optIdx
                  return (
                    <Checkbox
                      key={`${item.uid}-q-${qIdx}-chk-${optIdx}`}
                      label={isRecommended ? `${opt.label} (★ 推荐)` : opt.label}
                      description={opt.detail}
                      checked={chosen.includes(opt.label)}
                      disabled={submitting}
                      onChange={(checked) =>
                        toggleMultiOption(item.uid, qIdx, opt.label, checked)
                      }
                    />
                  )
                })
              : q.options.map((opt, optIdx) => {
                  const isRecommended = q.recommended === optIdx
                  const isSelected = chosen[0] === opt.label
                  return (
                    <Stack gap="none" key={`${item.uid}-q-${qIdx}-rad-${optIdx}`}>
                      <Button
                        variant={isSelected ? 'solid' : isRecommended ? 'outline' : 'ghost'}
                        tone={isSelected || isRecommended ? 'accent' : 'neutral'}
                        size="sm"
                        disabled={submitting}
                        onPress={() => selectSingleOption(item.uid, qIdx, opt.label)}
                      >
                        {isRecommended ? `★ 推荐 · ${opt.label}` : opt.label}
                      </Button>
                      {opt.detail ? (
                        <Text size="xs" muted>
                          {opt.detail}
                        </Text>
                      ) : null}
                    </Stack>
                  )
                })}
          </Stack>
        )
      })}
      <Button
        variant="solid"
        tone="accent"
        size="sm"
        disabled={submitting || (!hasSelection && !draft.trim())}
        onPress={() => submitSelectedOrDraft(item)}
      >
        提交已选
      </Button>
    </Stack>
  )
}

function renderCard(
  item: InboxItem,
  draft: string,
  selections: Record<string, Record<number, string[]>>,
  submitting: boolean,
  submitError: string | undefined
) {
  const safeLinks = item.externalLinks.filter((link) => sanitizeExternalUrl(link.url) !== null)
  const hasSelection = hasAnySelectedOption(item, selections)
  const isSingleQuickSelect = item.questions.length === 1 && !item.questions[0].multi
  const chain = item.relayChain ?? []
  const pods = item.workerPods ?? []

  return (
    <Card key={item.uid}>
      <Stack gap="sm">
        {renderRelayChain(chain, item.uid)}
        {renderWorkerPods(pods)}

        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center">
            {item.taskKey ? <Badge tone="neutral">{item.taskKey}</Badge> : null}
            <Badge tone="accent">{item.botName}</Badge>
            <Text size="xs" muted>
              #{item.number}
            </Text>
          </Row>
          <RelativeTime at={item.askedAt} format="duration" muted />
        </Row>

        {item.staleReplyWarning ? (
          <Callout tone="warning" icon="warning">
            {item.staleReplyWarning}
          </Callout>
        ) : null}

        <Heading level={3}>{item.title}</Heading>

        {item.context.trim() ? (
          item.context.length > 320 ? (
            <Collapsible title="查看完整上下文" defaultOpen={false}>
              <Markdown content={item.context} />
            </Collapsible>
          ) : (
            <Markdown content={item.context} />
          )
        ) : null}

        {safeLinks.length > 0 ? (
          <Row gap="xs" wrap>
            {safeLinks.map((link) => (
              <Button
                key={`${item.uid}-${link.url}`}
                variant="ghost"
                size="xs"
                icon="open-external"
                tooltip={link.url}
                disabled={submitting}
                onPress={() => void handleOpenExternal(link.url)}
              >
                {link.label}
              </Button>
            ))}
          </Row>
        ) : null}

        {item.questions.length > 0
          ? isSingleQuickSelect
            ? renderSingleQuestionQuickOptions(item, item.questions[0], draft, submitting)
            : renderMultiOrCompositeQuestions(item, selections, draft, submitting)
          : null}

        <Stack gap="xs">
          <Textarea
            label="自定义批复或补充说明"
            labelHidden
            placeholder="输入自定义批复或补充说明（Cmd+Enter 发送）"
            rows={2}
            value={draft}
            disabled={submitting}
            onChange={(val) => setDraft(item.uid, val)}
            onSubmit={(val) => submitSelectedOrDraft(item, val)}
          />
          <Row justify="between" align="center" wrap>
            <Row gap="xs" align="center">
              <Button
                variant="outline"
                size="sm"
                disabled={submitting || (!hasSelection && !draft.trim())}
                onPress={() => submitSelectedOrDraft(item)}
              >
                发送批复
              </Button>
              {submitting ? <Spinner label="正在提交批复" labelHidden /> : null}
            </Row>
            <Button
              variant="ghost"
              size="xs"
              icon="terminal"
              disabled={submitting}
              onPress={() => void handleOpenChat(item)}
            >
              打开原会话
            </Button>
          </Row>
        </Stack>

        {submitError ? (
          <Callout tone="danger" icon="error">
            {submitError}
          </Callout>
        ) : null}

        {renderHopRecords(item.uid, chain)}
      </Stack>
    </Card>
  )
}

function renderActivePipelineCard(pipe: ActivePipelineItem) {
  const safeLinks = pipe.externalLinks.filter((link) => sanitizeExternalUrl(link.url) !== null)
  return (
    <Card key={pipe.pipelineKey}>
      <Stack gap="sm">
        {renderRelayChain(pipe.relayChain, pipe.pipelineKey)}
        {renderWorkerPods(pipe.workerPods)}

        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center">
            {pipe.taskKey ? <Badge tone="accent">{pipe.taskKey}</Badge> : null}
            {pipe.itemNumber !== null ? (
              <Text size="xs" muted>
                #{pipe.itemNumber}
              </Text>
            ) : null}
          </Row>
          <RelativeTime at={pipe.updatedAt} format="duration" muted />
        </Row>

        <Heading level={3}>{pipe.title}</Heading>

        {pipe.waitingNote ? (
          <Text size="xs" muted>
            {`⏳ ${pipe.waitingNote}`}
          </Text>
        ) : null}

        {safeLinks.length > 0 ? (
          <Row gap="xs" wrap>
            {safeLinks.map((link) => (
              <Button
                key={`${pipe.pipelineKey}-${link.url}`}
                variant="ghost"
                size="xs"
                icon="open-external"
                tooltip={link.url}
                onPress={() => void handleOpenExternal(link.url)}
              >
                {link.label}
              </Button>
            ))}
          </Row>
        ) : null}

        {renderHopRecords(pipe.pipelineKey, pipe.relayChain)}
      </Stack>
    </Card>
  )
}

function renderTelemetryHeader(
  pendingCount: number,
  activeCount: number,
  refreshing: boolean,
  disableRefresh = false
) {
  return (
    <Row justify="between" align="center" gap="xs">
      <Row gap="xs" align="center">
        <Badge tone={pendingCount > 0 ? 'warning' : 'neutral'}>{`🟠 ${pendingCount} 待拍板`}</Badge>
        <Badge tone={activeCount > 0 ? 'accent' : 'neutral'}>{`🔵 ${activeCount} 链路运行`}</Badge>
      </Row>
      <Row gap="xs" align="center">
        {refreshing ? <Spinner label="正在刷新" labelHidden /> : null}
        <IconButton
          icon="refresh"
          label="手动刷新"
          tooltip="立即刷新收件箱"
          disabled={disableRefresh || refreshing}
          onPress={() => void refreshInbox()}
        />
      </Row>
    </Row>
  )
}

export default function Panel() {
  const snap = read(snapshot)
  const err = read(loadError)
  const refreshing = read(isRefreshing)
  const drafts = read(draftsByUid)
  const selections = read(selectionsByUid)
  const submittingMap = read(submittingByUid)
  const submitErrors = read(submitErrorsByUid)
  const notice = read(actionNotice)

  const isInitialUnsynced =
    snap !== null &&
    snap.lastSyncedAt === null &&
    snap.pollError === null &&
    snap.items.length === 0 &&
    (snap.activePipelines?.length ?? 0) === 0

  // State 1: Loading (initial RPC pending or fresh install awaiting first poll)
  if ((snap === null && err === null) || (isInitialUnsynced && err === null)) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center" gap="xs">
          <Skeleton shape="text" lines={1} label="正在加载态势栏" />
          <IconButton icon="refresh" label="刷新收件箱" disabled />
        </Row>
        <Card>
          <Skeleton shape="block" lines={3} label="正在加载待办事项" />
        </Card>
        <Card>
          <Skeleton shape="block" lines={3} label="正在加载运行链路" />
        </Card>
      </Stack>
    )
  }

  // State 2: No-Permission / Unavailable
  const permissionIssue = isPermissionOrUnavailable(err, snap?.pollError ?? null)
  if (permissionIssue) {
    const detail = err?.message ?? snap?.pollError ?? ''
    return (
      <Stack gap="md">
        {renderTelemetryHeader(0, 0, refreshing)}
        <Callout tone="danger" title="权限未就绪或环境受限" icon="error">
          <Stack gap="xs">
            <Text size="xs">
              请在 Settings → Plugins 中确认已启用 Needs You Inbox 并授权所需权限，同时确保本机
              orca CLI 可用。{detail ? `（${detail}）` : ''}
            </Text>
            <Row gap="xs">
              <Button
                size="xs"
                variant="outline"
                disabled={refreshing}
                onPress={() => void refreshInbox()}
              >
                重试
              </Button>
            </Row>
          </Stack>
        </Callout>
      </Stack>
    )
  }

  // State 3: Unrecoverable initial load error
  if (snap === null && err !== null) {
    return (
      <Stack gap="md">
        {renderTelemetryHeader(0, 0, refreshing)}
        <Callout tone="danger" title="收件箱加载失败" icon="error">
          <Stack gap="xs">
            <Text size="xs">{err.message}</Text>
            <Row gap="xs">
              <Button
                size="xs"
                variant="outline"
                disabled={refreshing}
                onPress={() => void refreshInbox()}
              >
                重试
              </Button>
            </Row>
          </Stack>
        </Callout>
      </Stack>
    )
  }

  const resolvedSnap = snap as InboxSnapshot
  const items = sortInboxItems(resolvedSnap.items)
  const activePipelines = [...(resolvedSnap.activePipelines ?? [])].sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) {
      return b.updatedAt - a.updatedAt
    }
    return a.pipelineKey.localeCompare(b.pipelineKey)
  })
  const partialWarnings = resolvedSnap.partialWarnings ?? []

  return (
    <Stack gap="md">
      {renderTelemetryHeader(items.length, activePipelines.length, refreshing)}

      {resolvedSnap.pollError ? (
        <Callout tone="warning" title="轮询异常" icon="warning">
          <Stack gap="xs">
            <Text size="xs">{resolvedSnap.pollError}</Text>
            <Row gap="xs">
              <Button
                size="xs"
                variant="outline"
                disabled={refreshing}
                onPress={() => void refreshInbox()}
              >
                重试
              </Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      {partialWarnings.length > 0 ? (
        <Callout tone="warning" title="局部数据源降级" icon="warning">
          <Stack gap="xs">
            {partialWarnings.map((warning, idx) => (
              <Text key={`pw-${idx}`} size="xs">
                {warning}
              </Text>
            ))}
          </Stack>
        </Callout>
      ) : null}

      {notice ? (
        <Callout
          tone={notice.tone}
          icon={notice.tone === 'success' ? 'check' : 'warning'}
        >
          {notice.message}
        </Callout>
      ) : null}

      {items.length === 0 && activePipelines.length === 0 && !resolvedSnap.pollError ? (
        <EmptyState
          icon="bot"
          title="全员待命"
          description={`暂无待你拍板的事项，也没有正在执行的跨 Bot 链路。后台每 ${resolvedSnap.pollIntervalSeconds} 秒自动巡检。`}
        >
          <Stack gap="xs" align="center">
            <Button
              size="xs"
              variant="outline"
              icon="refresh"
              disabled={refreshing}
              onPress={() => void refreshInbox()}
            >
              手动刷新
            </Button>
            <Text size="xs" muted>
              可在 Settings → Plugins → Needs You Inbox 调整轮询间隔与桌面通知。
            </Text>
          </Stack>
        </EmptyState>
      ) : null}

      {items.length > 0 ? (
        <Stack gap="sm">
          <Heading level={2}>{`🟠 待你拍板 (${items.length})`}</Heading>
          {items.map((item) =>
            renderCard(
              item,
              drafts[item.uid] ?? '',
              selections,
              Boolean(submittingMap[item.uid]),
              submitErrors[item.uid]
            )
          )}
        </Stack>
      ) : null}

      {activePipelines.length > 0 ? (
        <Stack gap="sm">
          <Heading level={2}>{`🔵 正在执行 (${activePipelines.length})`}</Heading>
          {activePipelines.map((pipe) => renderActivePipelineCard(pipe))}
        </Stack>
      ) : null}
    </Stack>
  )
}
