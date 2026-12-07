import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Collapsible,
  Checkbox,
  EmptyState,
  Heading,
  IconButton,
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
import type { InboxItem, InboxQuestion, InboxSnapshot, SubmitAnswer } from './protocol.ts'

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

async function handleOpenChat(item: InboxItem): Promise<void> {
  set(actionNotice, null)
  try {
    await plugin.request('inbox.openChat', {
      botId: item.botId,
      chatId: item.chatId
    })
  } catch (err) {
    update(submitErrorsByUid, (prev) => ({
      ...prev,
      [item.uid]: toPanelError(err).message
    }))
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

  return (
    <Card key={item.uid}>
      <Stack gap="sm">
        <Row justify="between" align="center" wrap>
          <Row gap="xs" align="center">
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
      </Stack>
    </Card>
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
    snap.items.length === 0

  // State 1: Loading (initial RPC pending or fresh install awaiting first poll)
  if ((snap === null && err === null) || (isInitialUnsynced && err === null)) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>Needs You Inbox</Heading>
          <IconButton icon="refresh" label="刷新收件箱" disabled />
        </Row>
        <Card>
          <Skeleton shape="text" lines={3} label="正在加载待办事项" />
        </Card>
        <Card>
          <Skeleton shape="text" lines={3} label="正在加载待办事项" />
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
        <Row justify="between" align="center">
          <Heading level={2}>Needs You Inbox</Heading>
          <IconButton
            icon="refresh"
            label="手动刷新"
            disabled={refreshing}
            onPress={() => void refreshInbox()}
          />
        </Row>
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
        <Row justify="between" align="center">
          <Heading level={2}>Needs You Inbox</Heading>
          <IconButton
            icon="refresh"
            label="手动刷新"
            disabled={refreshing}
            onPress={() => void refreshInbox()}
          />
        </Row>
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
  const countTone = items.length >= 5 ? 'danger' : items.length > 0 ? 'warning' : 'neutral'

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Row gap="xs" align="center">
          <Heading level={2}>Needs You Inbox</Heading>
          <Badge tone={countTone}>{items.length}</Badge>
        </Row>
        <Row gap="xs" align="center">
          {refreshing ? <Spinner label="正在刷新" labelHidden /> : null}
          <IconButton
            icon="refresh"
            label="手动刷新"
            tooltip="立即刷新收件箱"
            disabled={refreshing}
            onPress={() => void refreshInbox()}
          />
        </Row>
      </Row>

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

      {notice ? (
        <Callout
          tone={notice.tone}
          icon={notice.tone === 'success' ? 'check' : 'warning'}
        >
          {notice.message}
        </Callout>
      ) : null}

      {items.length === 0 && !resolvedSnap.pollError ? (
        <EmptyState
          icon="check"
          title="当前无待确认事项"
          description={`所有本机 Bot 均未阻塞；后台每 ${resolvedSnap.pollIntervalSeconds} 秒自动巡检。`}
        />
      ) : null}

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
  )
}
