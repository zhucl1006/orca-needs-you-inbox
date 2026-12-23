import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, describe, test } from 'orca/testing'

import {
  AGENTS_MD_MAX_GUARDRAILS,
  AGENTS_MD_MAX_LINES,
  applyAgentsMdWrite,
  BEST_PRACTICE_GUARDRAIL_RULES,
  buildAgentsMdMergePrompt,
  computeGuardrailFingerprint,
  deriveDiagnosticGuardrailRules,
  formatGuardrailRulesMarkdown,
  inspectGitDirtyStatus,
  isGuardrailEquivalent,
  previewAgentsMdWrite,
  resolveRegisteredRepoTarget
} from './agents-md-rules.ts'
import { InboxRpcError, type AgentsMdGuardrailRule, type RegisteredRepoOption } from './protocol.ts'

describe('ORCA-27 AGENTS.md rule extraction, deduplication & safe direct write engine', () => {
  test('AC-01 & AC-04: maps diagnostic alerts to anti-pattern guardrails and exposes 4+ core best-practice rules', () => {
    assert.ok(
      BEST_PRACTICE_GUARDRAIL_RULES.length >= 4,
      'Must expose at least 4 core Token best-practice guardrail rules'
    )
    const bpCombined = BEST_PRACTICE_GUARDRAIL_RULES.map((r) => `${r.title} ${r.line}`).join('\n')
    assert.match(bpCombined, /rg -n/)
    assert.match(bpCombined, /<=120/)
    assert.match(bpCombined, /flash/)
    assert.match(bpCombined, /1-Call/)
    assert.match(bpCombined, /25\s*步|100k/)

    const derived = deriveDiagnosticGuardrailRules({
      badge: {
        pipelineKey: 'task:PROJ-42',
        tone: 'danger',
        llmCalls: 38,
        totalInputTokens: 640_000,
        totalOutputTokens: 18_000,
        peakContextTokens: 245_000,
        over200kCalls: 4,
        cacheHitRate: 42,
        spikeCount: 2,
        isEstimated: false,
        alerts: ['over_200k', 'context_spike', 'high_calls', 'low_cache'],
        hotCacheBreakCount: 2
      },
      spikes: [
        {
          nodeLabel: 'dev-bot',
          toolName: 'read_file',
          argsSummary: 'src/large-module.ts (1..1600)',
          deltaTokens: 48_000,
          stepTokens: 162_000,
          timestampMs: 1_700_000_000_000
        }
      ],
      cacheBreakpoints: [],
      nodeCallsBreakdown: [
        {
          nodeLabel: 'dev-bot',
          llmCalls: 38,
          peakSessionCalls: 38,
          baselineLimit: 25,
          tone: 'danger'
        }
      ],
      nodeModels: []
    })

    assert.equal(derived.length, 4)
    const alertCodes = derived.map((r) => r.alertCode)
    assert.ok(alertCodes.includes('over_200k'))
    assert.ok(alertCodes.includes('context_spike'))
    assert.ok(alertCodes.includes('high_calls'))
    assert.ok(alertCodes.includes('low_cache'))

    const md = formatGuardrailRulesMarkdown(derived)
    assert.ok(md.includes('- [防复发]'))
    assert.equal(/\$|¥|USD|RMB/i.test(md), false, 'Must contain zero currency or pricing references')

    const mergePrompt = buildAgentsMdMergePrompt({
      repoDisplayName: 'demo-service',
      targetAgentsMdPath: '/workspace/demo-service/AGENTS.md',
      rules: derived,
      pipelineTitle: 'PROJ-42 订单对账优化'
    })
    assert.ok(mergePrompt.includes('/workspace/demo-service/AGENTS.md'))
    assert.ok(mergePrompt.includes('<=120') || mergePrompt.includes('≤120'))
    assert.ok(mergePrompt.includes('<=15') || mergePrompt.includes('≤15'))
    assert.ok(mergePrompt.includes('docs/harness/lessons.md'))
    assert.equal(/\$|¥|USD|RMB/i.test(mergePrompt), false)
  })

  test('AC-03 (dedup): fingerprint & semantic equivalence detects duplicate or rephrased equivalent guardrails', () => {
    const ruleA =
      '- [防复发] 禁止对 >250 行源码或长日志执行全量读取与连续 >150 行伪分页线性通读 → 必须先用 rg -n 定位行号再按 <=120 行切片读取。'
    const ruleExactVariant =
      '* [防复发]  禁止对 >250 行源码或长日志执行全量读取与连续 >150 行伪分页线性通读 -> 必须先用 rg -n 定位行号再按 <=120 行切片读取！'
    const ruleSemanticVariant =
      '- [防复发] 严禁对 >250 行大文件做线性通读 → 一律先 rg -n 查行号，再按 <=120 行窗口切片。'
    const ruleUnrelated =
      '- [防复发] 禁止拼接 Shell 命令 → 所有 CLI 调用必须使用 execFile({ shell: false })。'

    assert.equal(computeGuardrailFingerprint(ruleA), computeGuardrailFingerprint(ruleExactVariant))
    assert.equal(isGuardrailEquivalent(ruleA, ruleExactVariant), true)
    assert.equal(isGuardrailEquivalent(ruleA, ruleSemanticVariant), true)
    assert.equal(isGuardrailEquivalent(ruleA, ruleUnrelated), false)
  })

  test('AC-03 (skeleton & section 4 insertion): initializes 4-layer skeleton when AGENTS.md is missing and deduplicates on second write', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orca27-skeleton-'))
    try {
      const repoDir = path.join(tmpRoot, 'alpha-repo')
      await fs.mkdir(repoDir, { recursive: true })
      const repos: RegisteredRepoOption[] = [
        { repoId: 'repo-alpha', displayName: 'alpha-repo', repoPath: repoDir }
      ]
      const cleanGit = async () => ({ code: 0, stdout: '', stderr: '' })
      const selectedRules = BEST_PRACTICE_GUARDRAIL_RULES.slice(0, 2)

      const preview1 = await previewAgentsMdWrite({
        repoId: 'repo-alpha',
        rules: selectedRules,
        registeredRepos: repos,
        gitExec: cleanGit
      })

      assert.equal(preview1.fileExists, false)
      assert.equal(preview1.mode, 'initialize_skeleton')
      assert.equal(preview1.canDirectWrite, true)
      assert.equal(preview1.baseSha256, null)
      assert.ok(preview1.proposedContent.includes('## 1. Context Router'))
      assert.ok(preview1.proposedContent.includes('## 2. Hard Gates'))
      assert.ok(preview1.proposedContent.includes('## 3. Product & Domain Soft Constraints'))
      assert.ok(preview1.proposedContent.includes('## 4. Anti-Patterns & Guardrails'))
      assert.equal(preview1.items.filter((i) => i.status === 'to_add').length, 2)
      assert.ok(preview1.afterLineCount <= AGENTS_MD_MAX_LINES)
      assert.equal(preview1.afterGuardrailCount, 2)

      const applied1 = await applyAgentsMdWrite({
        repoId: 'repo-alpha',
        rules: selectedRules,
        expectedBaseSha256: preview1.baseSha256,
        acknowledgeDirty: false,
        registeredRepos: repos,
        gitExec: cleanGit
      })
      assert.equal(applied1.ok, true)
      assert.equal(applied1.addedCount, 2)
      assert.equal(applied1.mode, 'initialize_skeleton')

      const diskContent1 = await fs.readFile(path.join(repoDir, 'AGENTS.md'), 'utf8')
      assert.equal(diskContent1, preview1.proposedContent)

      // Second preview with 1 existing + 1 new rule must skip the existing one and insert into ## 4.
      const nextRules = BEST_PRACTICE_GUARDRAIL_RULES.slice(1, 3)
      const preview2 = await previewAgentsMdWrite({
        repoId: 'repo-alpha',
        rules: nextRules,
        registeredRepos: repos,
        gitExec: cleanGit
      })
      assert.equal(preview2.fileExists, true)
      assert.equal(preview2.mode, 'insert_section_4')
      assert.equal(preview2.canDirectWrite, true)
      assert.equal(preview2.items[0].status, 'skipped_duplicate')
      assert.equal(preview2.items[1].status, 'to_add')
      assert.equal(preview2.beforeGuardrailCount, 2)
      assert.equal(preview2.afterGuardrailCount, 3)

      // Stale baseSha256 must fail with conflict
      await assert.rejects(
        () =>
          applyAgentsMdWrite({
            repoId: 'repo-alpha',
            rules: nextRules,
            expectedBaseSha256: 'stale-sha256-mismatch',
            acknowledgeDirty: false,
            registeredRepos: repos,
            gitExec: cleanGit
          }),
        (err: unknown) => err instanceof InboxRpcError && err.code === 'conflict'
      )

      const applied2 = await applyAgentsMdWrite({
        repoId: 'repo-alpha',
        rules: nextRules,
        expectedBaseSha256: preview2.baseSha256,
        acknowledgeDirty: false,
        registeredRepos: repos,
        gitExec: cleanGit
      })
      assert.equal(applied2.addedCount, 1)
      assert.equal(applied2.skippedDuplicateCount, 1)
      assert.equal(applied2.afterGuardrailCount, 3)
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('AC-03 (guardrail limits & missing anchor): blocks direct write when missing ## 4., >15 guardrails, or >120 total lines', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orca27-limits-'))
    try {
      const repoDir = path.join(tmpRoot, 'beta-repo')
      await fs.mkdir(repoDir, { recursive: true })
      const repos: RegisteredRepoOption[] = [
        { repoId: 'repo-beta', displayName: 'beta-repo', repoPath: repoDir }
      ]
      const cleanGit = async () => ({ code: 0, stdout: '', stderr: '' })
      const rule: AgentsMdGuardrailRule = BEST_PRACTICE_GUARDRAIL_RULES[0]

      // Case 1: Custom AGENTS.md missing ## 4. section
      await fs.writeFile(
        path.join(repoDir, 'AGENTS.md'),
        '# Custom Guide\n\n## Overview\n- Custom structure without section 4.\n',
        'utf8'
      )
      const missingSec4 = await previewAgentsMdWrite({
        repoId: 'repo-beta',
        rules: [rule],
        registeredRepos: repos,
        gitExec: cleanGit
      })
      assert.equal(missingSec4.canDirectWrite, false)
      assert.equal(missingSec4.mode, 'blocked')
      assert.equal(missingSec4.blockReason, 'missing_section_4')

      // Case 2: Existing AGENTS.md already has 15 guardrails in ## 4.
      const fifteenItems = Array.from(
        { length: AGENTS_MD_MAX_GUARDRAILS },
        (_, idx) => `- [防复发] 既有护栏规则条目编号 #${idx + 1}（独立语义不重复）。`
      ).join('\n')
      await fs.writeFile(
        path.join(repoDir, 'AGENTS.md'),
        `# AGENTS.md\n\n## 1. Context Router\n- src/\n\n## 4. Anti-Patterns & Guardrails\n${fifteenItems}\n`,
        'utf8'
      )
      const over15 = await previewAgentsMdWrite({
        repoId: 'repo-beta',
        rules: [rule],
        registeredRepos: repos,
        gitExec: cleanGit
      })
      assert.equal(over15.canDirectWrite, false)
      assert.equal(over15.blockReason, 'exceeds_max_guardrails')
      assert.equal(over15.beforeGuardrailCount, 15)
      assert.equal(over15.afterGuardrailCount, 16)

      await assert.rejects(
        () =>
          applyAgentsMdWrite({
            repoId: 'repo-beta',
            rules: [rule],
            expectedBaseSha256: over15.baseSha256,
            acknowledgeDirty: false,
            registeredRepos: repos,
            gitExec: cleanGit
          }),
        (err: unknown) => err instanceof InboxRpcError && err.code === 'invalid_params'
      )

      // Case 3: Existing AGENTS.md has 120 lines total, adding 1 line exceeds 120
      const fillerLines = Array.from({ length: 114 }, (_, idx) => `- doc-router-line-${idx + 1}`).join('\n')
      const exact120 = `# AGENTS.md\n\n## 1. Context Router\n${fillerLines}\n\n## 4. Anti-Patterns & Guardrails\n- [防复发] 单条既有护栏。\n`
      await fs.writeFile(path.join(repoDir, 'AGENTS.md'), exact120, 'utf8')
      const over120 = await previewAgentsMdWrite({
        repoId: 'repo-beta',
        rules: [rule],
        registeredRepos: repos,
        gitExec: cleanGit
      })
      assert.equal(over120.beforeLineCount, 120)
      assert.equal(over120.canDirectWrite, false)
      assert.equal(over120.blockReason, 'exceeds_max_lines')
      assert.equal(over120.afterLineCount, 121)
      assert.ok(over120.afterLineCount > AGENTS_MD_MAX_LINES)
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('AC-03 (security & dirty git check): blocks unregistered repos, symlink escape on AGENTS.md, and enforces dirty AGENTS.md acknowledgment', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orca27-sec-'))
    try {
      const safeRepoDir = path.join(tmpRoot, 'safe-repo')
      const outsideDir = path.join(tmpRoot, 'outside-secret')
      await fs.mkdir(safeRepoDir, { recursive: true })
      await fs.mkdir(outsideDir, { recursive: true })
      const outsideFile = path.join(outsideDir, 'target.md')
      await fs.writeFile(outsideFile, '# Secret File\n', 'utf8')

      const repos: RegisteredRepoOption[] = [
        { repoId: 'repo-safe', displayName: 'safe-repo', repoPath: safeRepoDir }
      ]

      // 1. Unregistered repoId or path traversal attempt must be rejected
      await assert.rejects(
        () =>
          resolveRegisteredRepoTarget({
            repoId: '../outside-secret',
            registeredRepos: repos
          }),
        (err: unknown) => err instanceof InboxRpcError && err.code === 'invalid_params'
      )

      // 2. Symlinked AGENTS.md pointing outside repo root must be rejected
      await fs.symlink(outsideFile, path.join(safeRepoDir, 'AGENTS.md'))
      await assert.rejects(
        () =>
          previewAgentsMdWrite({
            repoId: 'repo-safe',
            rules: [BEST_PRACTICE_GUARDRAIL_RULES[0]],
            registeredRepos: repos,
            gitExec: async () => ({ code: 0, stdout: '', stderr: '' })
          }),
        (err: unknown) => err instanceof InboxRpcError && err.code === 'invalid_params'
      )
      await fs.unlink(path.join(safeRepoDir, 'AGENTS.md'))

      // 3. Dirty git status detection & acknowledgeDirty gate when AGENTS.md itself has uncommitted edits
      await fs.writeFile(
        path.join(safeRepoDir, 'AGENTS.md'),
        '# AGENTS.md\n\n## 4. Anti-Patterns & Guardrails\n- [防复发] 既有规则 1。\n',
        'utf8'
      )
      const dirtyGit = async () => ({
        code: 0,
        stdout: ' M AGENTS.md\n?? scratch.txt\n',
        stderr: ''
      })
      const dirtyStatus = await inspectGitDirtyStatus(safeRepoDir, dirtyGit)
      assert.equal(dirtyStatus.isGitRepo, true)
      assert.equal(dirtyStatus.repoDirty, true)
      assert.equal(dirtyStatus.agentsMdDirty, true)
      assert.equal(dirtyStatus.dirtyFilesCount, 2)
      assert.ok(dirtyStatus.warningMessage && dirtyStatus.warningMessage.includes('AGENTS.md'))

      const dirtyPreview = await previewAgentsMdWrite({
        repoId: 'repo-safe',
        rules: [BEST_PRACTICE_GUARDRAIL_RULES[0]],
        registeredRepos: repos,
        gitExec: dirtyGit
      })
      assert.equal(dirtyPreview.dirtyStatus.agentsMdDirty, true)

      // Without acknowledgeDirty: true, applyAgentsMdWrite must refuse to overwrite dirty AGENTS.md
      await assert.rejects(
        () =>
          applyAgentsMdWrite({
            repoId: 'repo-safe',
            rules: [BEST_PRACTICE_GUARDRAIL_RULES[0]],
            expectedBaseSha256: dirtyPreview.baseSha256,
            acknowledgeDirty: false,
            registeredRepos: repos,
            gitExec: dirtyGit
          }),
        (err: unknown) => err instanceof InboxRpcError && err.code === 'conflict'
      )

      // With acknowledgeDirty: true, atomic write succeeds cleanly
      const dirtyApplied = await applyAgentsMdWrite({
        repoId: 'repo-safe',
        rules: [BEST_PRACTICE_GUARDRAIL_RULES[0]],
        expectedBaseSha256: dirtyPreview.baseSha256,
        acknowledgeDirty: true,
        registeredRepos: repos,
        gitExec: dirtyGit
      })
      assert.equal(dirtyApplied.ok, true)
      assert.equal(dirtyApplied.addedCount, 1)
    } finally {
      await fs.rm(tmpRoot, { recursive: true, force: true })
    }
  })

  test('AC-05: repository root AGENTS.md includes symbol routers, new guardrails, stays <=120 lines & <=15 guardrails, and deduplicates equivalent best practices', async () => {
    const repoRoot = path.resolve(process.cwd())
    const agentsMdContent = await fs.readFile(path.join(repoRoot, 'AGENTS.md'), 'utf8')
    assert.ok(agentsMdContent.includes('src/domain.ts'))
    assert.ok(agentsMdContent.includes('aggregateThreeZoneState'))
    assert.ok(agentsMdContent.includes('src/token-diagnostics.ts'))
    assert.ok(agentsMdContent.includes('createTokenDiagnosticsEngine'))
    assert.ok(agentsMdContent.includes('src/agents-md-rules.ts'))
    assert.ok(agentsMdContent.includes('previewAgentsMdWrite'))

    const previewSelf = await previewAgentsMdWrite({
      repoId: 'self-repo',
      rules: [BEST_PRACTICE_GUARDRAIL_RULES[0], BEST_PRACTICE_GUARDRAIL_RULES[2]],
      registeredRepos: [
        { repoId: 'self-repo', displayName: 'orca-needs-you-inbox', repoPath: repoRoot }
      ],
      gitExec: async () => ({ code: 0, stdout: '', stderr: '' })
    })

    assert.ok(
      previewSelf.beforeLineCount <= AGENTS_MD_MAX_LINES,
      `Expected AGENTS.md <= ${AGENTS_MD_MAX_LINES} lines, got ${previewSelf.beforeLineCount}`
    )
    assert.ok(
      previewSelf.beforeGuardrailCount <= AGENTS_MD_MAX_GUARDRAILS,
      `Expected ## 4. guardrails <= ${AGENTS_MD_MAX_GUARDRAILS}, got ${previewSelf.beforeGuardrailCount}`
    )
    assert.equal(previewSelf.mode, 'noop_all_duplicates')
    assert.equal(
      previewSelf.items.every((it) => it.status === 'skipped_duplicate'),
      true,
      'Both slice-read and 1-Call gate guardrails in repo AGENTS.md must match best-practice semantic fingerprints'
    )
  })
})
