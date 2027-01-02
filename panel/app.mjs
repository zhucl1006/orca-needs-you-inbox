// @ts-check

import { createPanelController } from './controller.mjs'

export function bootstrapPanel() {
  if (typeof document === 'undefined') {
    return
  }
  const root = document.getElementById('app')
  if (!root || typeof globalThis.orca === 'undefined') {
    return
  }

  let isComposing = false
  let pendingRenderAfterComposition = false
  /** @type {string | null} */
  let pendingRenderHtml = null
  /** @type {{ cardKey: string; metricKey: string } | null} */
  let pendingExplainerFocus = null

  /**
   * @param {string} raw
   * @returns {string}
   */
  const escapeCssAttr = (raw) =>
    typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
      ? CSS.escape(raw)
      : String(raw).replace(/["\\]/g, '\\$&')

  const syncStickyOffsets = () => {
    const barEl = root.querySelector('.telemetry-bar')
    const barHeight = barEl instanceof HTMLElement && barEl.offsetHeight > 0 ? Math.ceil(barEl.offsetHeight) : 0
    if (barHeight > 0) {
      root.style.setProperty('--ny-telemetry-height', `${barHeight}px`)
    }
    const searchEl = root.querySelector('.filter-search-sticky')
    const searchHeight =
      searchEl instanceof HTMLElement && searchEl.offsetHeight > 0 ? Math.ceil(searchEl.offsetHeight) : 0
    if (barHeight > 0 || searchHeight > 0) {
      root.style.setProperty('--ny-telemetry-offset', `${barHeight + searchHeight + 8}px`)
    }
  }

  /**
   * Updates the DOM while preserving active `<textarea>` or explainer-trigger focus, selection range,
   * and scroll offset across interactive toggles and background 15-second `inbox.updated` broadcasts.
   * @param {string} html
   */
  const renderToDom = (html) => {
    if (isComposing) {
      pendingRenderAfterComposition = true
      pendingRenderHtml = html
      return
    }
    pendingRenderAfterComposition = false
    pendingRenderHtml = null
    const prevScrollTop = window.scrollY
    const activeEl = document.activeElement
    /** @type {{ uid: string; start: number | null; end: number | null; scrollTop: number } | null} */
    let activeDraftState = null
    /** @type {{ start: number | null; end: number | null } | null} */
    let activeSearchState = null
    /** @type {{ cardKey: string; metricKey: string } | null} */
    let explainerFocusTarget = pendingExplainerFocus
    /** @type {{ action: string; cardKey: string } | null} */
    let foldFocusTarget = null
    let workerToggleFocusKey = null
    pendingExplainerFocus = null

    if (activeEl instanceof HTMLTextAreaElement && activeEl.dataset.draftUid) {
      activeDraftState = {
        uid: activeEl.dataset.draftUid,
        start: activeEl.selectionStart,
        end: activeEl.selectionEnd,
        scrollTop: activeEl.scrollTop
      }
    } else if (
      activeEl instanceof HTMLInputElement &&
      activeEl.dataset.action === 'search-input'
    ) {
      activeSearchState = {
        start: activeEl.selectionStart,
        end: activeEl.selectionEnd
      }
    } else if (
      !explainerFocusTarget &&
      activeEl instanceof HTMLElement &&
      activeEl.dataset?.action === 'toggle-metric-explainer' &&
      activeEl.dataset.cardKey &&
      activeEl.dataset.metricKey
    ) {
      explainerFocusTarget = {
        cardKey: activeEl.dataset.cardKey,
        metricKey: activeEl.dataset.metricKey
      }
    } else if (
      !explainerFocusTarget &&
      activeEl instanceof HTMLElement &&
      (activeEl.dataset?.action === 'toggle-healthy-metrics' ||
        activeEl.dataset?.action === 'toggle-bot-breakdown' ||
        activeEl.dataset?.action === 'toggle-prompt-preview') &&
      activeEl.dataset.cardKey
    ) {
      foldFocusTarget = {
        action: activeEl.dataset.action,
        cardKey: activeEl.dataset.cardKey
      }
    } else if (
      !explainerFocusTarget &&
      activeEl instanceof HTMLElement &&
      activeEl.dataset?.action === 'toggle-worker-pods' &&
      activeEl.dataset.workerScopeKey
    ) {
      workerToggleFocusKey = activeEl.dataset.workerScopeKey
    }

    root.innerHTML = html
    syncStickyOffsets()

    if (activeDraftState) {
      const selector = `textarea[data-draft-uid="${escapeCssAttr(activeDraftState.uid)}"]`
      const restored = root.querySelector(selector)
      if (restored instanceof HTMLTextAreaElement && !restored.disabled) {
        restored.focus({ preventScroll: true })
        if (activeDraftState.start !== null && activeDraftState.end !== null) {
          try {
            restored.setSelectionRange(activeDraftState.start, activeDraftState.end)
          } catch {
            // ignore selection restore failure
          }
        }
        restored.scrollTop = activeDraftState.scrollTop
      }
    } else if (activeSearchState) {
      const restoredSearch = root.querySelector('input[data-action="search-input"]')
      if (restoredSearch instanceof HTMLInputElement && !restoredSearch.disabled) {
        restoredSearch.focus({ preventScroll: true })
        if (activeSearchState.start !== null && activeSearchState.end !== null) {
          try {
            restoredSearch.setSelectionRange(activeSearchState.start, activeSearchState.end)
          } catch {
            // ignore selection restore failure
          }
        }
      }
    } else if (explainerFocusTarget) {
      const btnSelector = `button[data-action="toggle-metric-explainer"][data-card-key="${escapeCssAttr(explainerFocusTarget.cardKey)}"][data-metric-key="${escapeCssAttr(explainerFocusTarget.metricKey)}"]`
      const restoredBtn = root.querySelector(btnSelector)
      if (restoredBtn instanceof HTMLElement && !(/** @type {any} */ (restoredBtn).disabled)) {
        restoredBtn.focus({ preventScroll: true })
      }
    } else if (foldFocusTarget) {
      const foldSelector = `button[data-action="${escapeCssAttr(foldFocusTarget.action)}"][data-card-key="${escapeCssAttr(foldFocusTarget.cardKey)}"]`
      const restoredFoldBtn = root.querySelector(foldSelector)
      if (restoredFoldBtn instanceof HTMLElement && !(/** @type {any} */ (restoredFoldBtn).disabled)) {
        restoredFoldBtn.focus({ preventScroll: true })
      }
    } else if (workerToggleFocusKey) {
      const toggleSelector = `button[data-action="toggle-worker-pods"][data-worker-scope-key="${escapeCssAttr(workerToggleFocusKey)}"]`
      const restoredToggleBtn = root.querySelector(toggleSelector)
      if (restoredToggleBtn instanceof HTMLElement && !(/** @type {any} */ (restoredToggleBtn).disabled)) {
        restoredToggleBtn.focus({ preventScroll: true })
      }
    }

    window.scrollTo(0, prevScrollTop)
  }

  const ctrl = createPanelController({
    orcaApi: globalThis.orca,
    onRender: renderToDom,
    onScrollToZone: (zone, info) => {
      if (info.empty) {
        window.scrollTo({ top: 0, behavior: 'smooth' })
        return
      }
      syncStickyOffsets()
      const sectionEl = root.querySelector(`#zone-${CSS.escape(zone)}`)
      if (sectionEl instanceof HTMLElement) {
        sectionEl.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
    }
  })

  window.addEventListener('resize', syncStickyOffsets)

  root.addEventListener('compositionstart', () => {
    isComposing = true
  })

  root.addEventListener('compositionend', (ev) => {
    isComposing = false
    const target = ev.target
    if (target instanceof HTMLTextAreaElement && target.dataset.draftUid) {
      const uid = target.dataset.draftUid
      ctrl.setDraft(uid, target.value, { silentDom: true })
      syncSubmitButtonsForUid(root, uid, ctrl.canSubmitUid(uid))
      if (pendingRenderAfterComposition) {
        const htmlToFlush = pendingRenderHtml ?? ctrl.renderHtml()
        pendingRenderAfterComposition = false
        pendingRenderHtml = null
        renderToDom(htmlToFlush)
      }
      return
    }
    if (target instanceof HTMLInputElement && target.dataset.action === 'search-input') {
      const shouldForceFlush = pendingRenderAfterComposition
      ctrl.setSearchQuery(target.value, { forceRender: shouldForceFlush })
      if (pendingRenderAfterComposition) {
        const htmlToFlush = pendingRenderHtml ?? ctrl.renderHtml()
        pendingRenderAfterComposition = false
        pendingRenderHtml = null
        renderToDom(htmlToFlush)
      }
      return
    }
    if (pendingRenderAfterComposition) {
      const htmlToFlush = pendingRenderHtml ?? ctrl.renderHtml()
      pendingRenderAfterComposition = false
      pendingRenderHtml = null
      renderToDom(htmlToFlush)
    }
  })

  root.addEventListener('input', (ev) => {
    const target = ev.target
    if (target instanceof HTMLTextAreaElement && target.dataset.draftUid) {
      const uid = target.dataset.draftUid
      ctrl.setDraft(uid, target.value, { silentDom: true })
      syncSubmitButtonsForUid(root, uid, ctrl.canSubmitUid(uid))
      return
    }
    if (target instanceof HTMLInputElement && target.dataset.action === 'search-input') {
      if (!isComposing) {
        ctrl.setSearchQuery(target.value)
      }
    }
  })

  const captureOpenExplainerFocusTarget = () => {
    const openMap = ctrl.getState().openExplainerByCardKey ?? {}
    for (const [cardKey, metricKey] of Object.entries(openMap)) {
      if (cardKey && typeof metricKey === 'string' && metricKey) {
        return { cardKey, metricKey }
      }
    }
    return null
  }

  const onDocumentKeyDown = (/** @type {KeyboardEvent} */ ev) => {
    if (ev.key === 'Escape') {
      if (ctrl.getState().hasAgentsMdPreviewModal) {
        ev.preventDefault()
        ctrl.closeAgentsMdWritePreview()
        return
      }
      if (ctrl.getState().isAgentsMdModalOpen) {
        ev.preventDefault()
        ctrl.closeAgentsMdModal()
        return
      }
      if (ctrl.getState().isIntervalMenuOpen) {
        ev.preventDefault()
        ctrl.toggleIntervalMenu(false)
        return
      }
      if (ctrl.getState().hasOpenMetricExplainer) {
        ev.preventDefault()
        pendingExplainerFocus = captureOpenExplainerFocusTarget()
        ctrl.closeMetricExplainer()
      }
    }
  }
  document.addEventListener('keydown', onDocumentKeyDown)

  root.addEventListener('keydown', (ev) => {
    const target = ev.target
    if (
      target instanceof HTMLInputElement &&
      target.dataset.action === 'search-input' &&
      ev.key === 'Escape' &&
      !ev.isComposing &&
      target.value.length > 0
    ) {
      ev.preventDefault()
      ctrl.clearSearchQuery()
      return
    }
    if (
      target instanceof HTMLTextAreaElement &&
      target.dataset.draftUid &&
      ev.key === 'Enter' &&
      (ev.metaKey || ev.ctrlKey) &&
      !ev.isComposing
    ) {
      ev.preventDefault()
      const uid = target.dataset.draftUid
      void ctrl.submitSelectedOrDraft(uid, target.value)
    }
  })

  root.addEventListener('change', (ev) => {
    const target = ev.target
    if (
      target instanceof HTMLInputElement &&
      target.type === 'checkbox' &&
      target.dataset.action === 'toggle-multi'
    ) {
      const uid = target.dataset.uid ?? ''
      const qIdx = Number(target.dataset.qIdx)
      const optIdx = Number(target.dataset.optIdx)
      if (uid && Number.isInteger(qIdx) && Number.isInteger(optIdx)) {
        ctrl.toggleMultiOptionByIndex(uid, qIdx, optIdx, target.checked)
      }
      return
    }

    if (
      target instanceof HTMLSelectElement &&
      target.dataset.action === 'select-agents-repo'
    ) {
      const scopeKey = target.dataset.scopeKey ?? ''
      if (scopeKey) {
        ctrl.selectAgentsMdRepo(scopeKey, target.value)
      }
      return
    }

    if (
      target instanceof HTMLInputElement &&
      target.type === 'checkbox' &&
      target.dataset.action === 'toggle-agents-rule'
    ) {
      const scopeKey = target.dataset.scopeKey ?? ''
      const ruleId = target.dataset.ruleId ?? ''
      if (scopeKey && ruleId) {
        ctrl.toggleAgentsMdRule(scopeKey, ruleId, target.checked)
      }
      return
    }

    if (
      target instanceof HTMLInputElement &&
      target.type === 'checkbox' &&
      target.dataset.action === 'toggle-agents-dirty-ack'
    ) {
      ctrl.toggleAgentsMdDirtyAck(target.checked)
    }
  })

  document.addEventListener('click', (ev) => {
    const state = ctrl.getState()
    const rawTarget = ev.target
    if (state.isIntervalMenuOpen) {
      if (!(rawTarget instanceof Element && rawTarget.closest('.interval-control'))) {
        ctrl.toggleIntervalMenu(false)
      }
    }
    if (
      state.hasOpenMetricExplainer &&
      !state.isAgentsMdModalOpen &&
      !state.hasAgentsMdPreviewModal
    ) {
      const clickedInsideExplainerOrTrigger =
        rawTarget instanceof Element &&
        Boolean(
          rawTarget.closest('.explainer-popover') ||
            rawTarget.closest('[data-action="toggle-metric-explainer"]') ||
            rawTarget.closest('[data-action="close-metric-explainer"]')
        )
      if (!clickedInsideExplainerOrTrigger) {
        ctrl.closeMetricExplainer()
      }
    }
  })

  root.addEventListener('click', (ev) => {
    const rawTarget = ev.target
    if (!(rawTarget instanceof Element)) {
      return
    }
    const actionEl = rawTarget.closest('[data-action]')
    if (!(actionEl instanceof HTMLElement)) {
      return
    }
    const action = actionEl.dataset.action

    if (action === 'refresh') {
      ev.preventDefault()
      void ctrl.refresh()
      return
    }

    if (action === 'filter-bot') {
      ev.preventDefault()
      const botId = actionEl.dataset.botId ?? ''
      ctrl.setBotFilter(botId || null)
      return
    }

    if (action === 'clear-search') {
      ev.preventDefault()
      ctrl.clearSearchQuery()
      return
    }

    if (action === 'reset-filters') {
      ev.preventDefault()
      ctrl.resetFilters()
      return
    }

    if (action === 'toggle-bot-pills') {
      ev.preventDefault()
      ctrl.toggleBotPillsExpanded()
      return
    }

    if (action === 'toggle-zone') {
      ev.preventDefault()
      const zone = actionEl.dataset.zone
      if (zone === 'active' || zone === 'waiting' || zone === 'completed') {
        ctrl.toggleZone(zone)
      }
      return
    }

    if (action === 'jump-zone') {
      ev.preventDefault()
      const zone = actionEl.dataset.zone
      if (zone === 'needs' || zone === 'active' || zone === 'waiting' || zone === 'completed') {
        ctrl.jumpToZone(zone)
      }
      return
    }

    if (action === 'toggle-interval-menu') {
      ev.preventDefault()
      ctrl.toggleIntervalMenu()
      return
    }

    if (action === 'set-poll-interval') {
      ev.preventDefault()
      const sec = Number(actionEl.dataset.seconds)
      if (Number.isInteger(sec)) {
        void ctrl.setPollInterval(sec)
      }
      return
    }

    if (action === 'select-node') {
      ev.preventDefault()
      const cardKey = actionEl.dataset.cardKey ?? ''
      const nodeId = actionEl.dataset.nodeId ?? ''
      if (cardKey && nodeId) {
        ctrl.selectNode(cardKey, nodeId)
      }
      return
    }

    if (action === 'open-chat') {
      ev.preventDefault()
      const botId = actionEl.dataset.botId ?? ''
      const chatId = actionEl.dataset.chatId ?? ''
      const environment = actionEl.dataset.environment || undefined
      void ctrl.openChat(botId, chatId, environment)
      return
    }

    if (action === 'open-worker-coordinator') {
      ev.preventDefault()
      if (actionEl.hasAttribute('disabled') || actionEl.getAttribute('aria-disabled') === 'true') {
        return
      }
      const podId = actionEl.dataset.podId || null
      const agentName = actionEl.dataset.agentName || null
      const botId = actionEl.dataset.botId ?? ''
      const chatId = actionEl.dataset.chatId ?? ''
      const environment = actionEl.dataset.environment || undefined
      void ctrl.openWorkerCoordinator({
        podId,
        agentName,
        botId,
        chatId,
        ...(environment ? { environment } : {})
      })
      return
    }

    if (action === 'toggle-worker-pods') {
      ev.preventDefault()
      const scopeKey = actionEl.dataset.workerScopeKey ?? ''
      if (scopeKey) {
        ctrl.toggleWorkerPods(scopeKey)
      }
      return
    }

    if (action === 'focus-worker') {
      ev.preventDefault()
      if (actionEl.hasAttribute('disabled') || actionEl.getAttribute('aria-disabled') === 'true') {
        return
      }
      const podId = actionEl.dataset.podId || null
      const agentName = actionEl.dataset.agentName || null
      const terminalHandle = actionEl.dataset.terminalHandle || null
      const worktreeId = actionEl.dataset.worktreeId || null
      const workspaceKind =
        actionEl.dataset.workspaceKind === 'folder-workspace' ? 'folder-workspace' : 'worktree'
      void ctrl.focusWorker({ podId, agentName, terminalHandle, worktreeId, workspaceKind })
      return
    }

    if (action === 'dismiss-toast') {
      ev.preventDefault()
      ctrl.dismissToast()
      return
    }

    if (action === 'open-external') {
      ev.preventDefault()
      const url = actionEl.dataset.url ?? ''
      void ctrl.openExternal(url)
      return
    }

    if (action === 'quick-reply') {
      ev.preventDefault()
      const uid = actionEl.dataset.uid ?? ''
      const optIdx = Number(actionEl.dataset.optIdx)
      if (uid && Number.isInteger(optIdx)) {
        void ctrl.quickReplyByIndex(uid, optIdx)
      }
      return
    }

    if (action === 'select-single') {
      ev.preventDefault()
      const uid = actionEl.dataset.uid ?? ''
      const qIdx = Number(actionEl.dataset.qIdx)
      const optIdx = Number(actionEl.dataset.optIdx)
      if (uid && Number.isInteger(qIdx) && Number.isInteger(optIdx)) {
        ctrl.selectSingleOptionByIndex(uid, qIdx, optIdx)
      }
      return
    }

    if (action === 'submit-reply') {
      ev.preventDefault()
      const uid = actionEl.dataset.uid ?? ''
      if (uid) {
        void ctrl.submitSelectedOrDraft(uid)
      }
      return
    }

    if (action === 'toggle-token-drawer') {
      ev.preventDefault()
      const cardKey = actionEl.dataset.cardKey ?? ''
      const pipelineKey = actionEl.dataset.pipelineKey ?? ''
      if (cardKey && pipelineKey) {
        void ctrl.toggleTokenDrawer(cardKey, pipelineKey)
      }
      return
    }

    if (action === 'retry-token-diagnosis') {
      ev.preventDefault()
      const cardKey = actionEl.dataset.cardKey ?? ''
      const pipelineKey = actionEl.dataset.pipelineKey ?? ''
      if (cardKey && pipelineKey) {
        void ctrl.toggleTokenDrawer(cardKey, pipelineKey, { forceReload: true })
      }
      return
    }

    if (action === 'toggle-metric-explainer') {
      ev.preventDefault()
      const cardKey = actionEl.dataset.cardKey ?? ''
      const metricKey = actionEl.dataset.metricKey ?? ''
      if (cardKey && metricKey) {
        ctrl.toggleMetricExplainer(cardKey, metricKey)
      }
      return
    }

    if (action === 'close-metric-explainer') {
      ev.preventDefault()
      pendingExplainerFocus = captureOpenExplainerFocusTarget()
      ctrl.closeMetricExplainer()
      return
    }

    if (action === 'toggle-healthy-metrics') {
      ev.preventDefault()
      const cardKey = actionEl.dataset.cardKey ?? ''
      if (cardKey) {
        ctrl.toggleHealthyMetrics(cardKey)
      }
      return
    }

    if (action === 'toggle-bot-breakdown') {
      ev.preventDefault()
      const cardKey = actionEl.dataset.cardKey ?? ''
      if (cardKey) {
        ctrl.toggleBotBreakdown(cardKey)
      }
      return
    }

    if (action === 'toggle-prompt-preview') {
      ev.preventDefault()
      const cardKey = actionEl.dataset.cardKey ?? ''
      if (cardKey) {
        ctrl.togglePromptPreview(cardKey)
      }
      return
    }

    if (action === 'copy-token-prompt') {
      ev.preventDefault()
      const pipelineKey = actionEl.dataset.pipelineKey ?? ''
      if (pipelineKey) {
        void ctrl.copyDiagnosticPrompt(pipelineKey)
      }
      return
    }

    if (action === 'launch-opt-chat') {
      ev.preventDefault()
      const pipelineKey = actionEl.dataset.pipelineKey ?? ''
      if (pipelineKey) {
        void ctrl.launchOptimizationChat(pipelineKey)
      }
      return
    }

    if (action === 'open-agents-md-modal') {
      ev.preventDefault()
      const pipelineKey = actionEl.dataset.pipelineKey || null
      if (pipelineKey) {
        void ctrl.openAgentsMdModal(pipelineKey)
      }
      return
    }

    if (action === 'close-agents-md-modal') {
      ev.preventDefault()
      ctrl.closeAgentsMdModal()
      return
    }

    if (action === 'close-agents-md-modal-backdrop') {
      if (rawTarget === actionEl) {
        ev.preventDefault()
        ctrl.closeAgentsMdModal()
      }
      return
    }

    if (action === 'close-agents-write-preview-backdrop') {
      if (rawTarget === actionEl) {
        ev.preventDefault()
        ctrl.closeAgentsMdWritePreview()
      }
      return
    }

    if (action === 'select-manual-copy') {
      if (actionEl instanceof HTMLTextAreaElement) {
        actionEl.select()
      }
      return
    }

    if (action === 'copy-agents-rules') {
      ev.preventDefault()
      const scopeKey = actionEl.dataset.scopeKey ?? ''
      const pipelineKey = actionEl.dataset.pipelineKey || null
      if (scopeKey) {
        void ctrl.copyAgentsMdRules(scopeKey, { pipelineKey })
      }
      return
    }

    if (action === 'launch-agents-chat') {
      ev.preventDefault()
      const scopeKey = actionEl.dataset.scopeKey ?? ''
      const pipelineKey = actionEl.dataset.pipelineKey || null
      if (scopeKey) {
        void ctrl.launchAgentsMdChat(scopeKey, { pipelineKey })
      }
      return
    }

    if (action === 'open-agents-write-preview') {
      ev.preventDefault()
      const scopeKey = actionEl.dataset.scopeKey ?? ''
      const pipelineKey = actionEl.dataset.pipelineKey || null
      if (scopeKey) {
        void ctrl.openAgentsMdWritePreview(scopeKey, { pipelineKey })
      }
      return
    }

    if (action === 'confirm-agents-write') {
      ev.preventDefault()
      void ctrl.confirmAgentsMdWrite()
      return
    }

    if (action === 'close-agents-write-preview') {
      ev.preventDefault()
      ctrl.closeAgentsMdWritePreview()
    }
  })

  const panelInstanceId = `panel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  let lastActivityReportAt = 0
  /**
   * @param {boolean} visible
   * @param {boolean} [force]
   */
  const reportPanelActivity = (visible, force = false) => {
    const req = window.orca?.plugin?.request
    if (typeof req !== 'function') {
      return
    }
    const nowTs = Date.now()
    if (!force && visible && nowTs - lastActivityReportAt < 30_000) {
      return
    }
    lastActivityReportAt = nowTs
    try {
      const p = req.call(window.orca.plugin, 'inbox.reportPanelActivity', {
        panelId: panelInstanceId,
        visible: Boolean(visible),
        ...(visible ? { lastInteractionAt: nowTs } : {})
      })
      if (p && typeof p.catch === 'function') {
        p.catch(() => {})
      }
    } catch {
      // Non-fatal: older workers or check mode may not handle activity reports.
    }
  }

  const onUserActivity = () => {
    if (document.visibilityState === 'visible') {
      reportPanelActivity(true, false)
    }
  }
  document.addEventListener('pointerdown', onUserActivity, { passive: true })
  document.addEventListener('keydown', onUserActivity, { passive: true })

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      reportPanelActivity(true, true)
      void ctrl.resume()
    } else {
      reportPanelActivity(false, true)
    }
  })

  window.addEventListener('pageshow', (ev) => {
    reportPanelActivity(true, true)
    if (ev.persisted) {
      void ctrl.resume()
    }
  })

  window.addEventListener('pagehide', () => {
    reportPanelActivity(false, true)
    document.removeEventListener('keydown', onDocumentKeyDown)
    document.removeEventListener('keydown', onUserActivity)
    document.removeEventListener('pointerdown', onUserActivity)
    ctrl.dispose()
  })

  reportPanelActivity(document.visibilityState !== 'hidden', true)
  void ctrl.init()
}

/**
 * @param {HTMLElement} root
 * @param {string} uid
 * @param {boolean} canSubmit
 */
function syncSubmitButtonsForUid(root, uid, canSubmit) {
  const buttons = Array.from(
    root.querySelectorAll(`button[data-submit-btn-uid="${CSS.escape(uid)}"]`)
  )
  for (const btn of buttons) {
    if (btn instanceof HTMLButtonElement) {
      btn.disabled = !canSubmit
    }
  }
}

bootstrapPanel()
