import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assert, describe, test } from 'orca/testing'

const REPO_ROOT = process.cwd()

function stripFencedCodeBlocks(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, '')
}

function slugifyGitHubHeading(headingText: string): string {
  return headingText
    .trim()
    .replace(/`([^`]*)`/g, '$1')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .trim()
    .replace(/\s+/g, '-')
}

function collectMarkdownHeadingSlugs(markdown: string): Set<string> {
  const slugs = new Set<string>()
  const clean = stripFencedCodeBlocks(markdown)
  for (const line of clean.split(/\r?\n/)) {
    const match = /^(#{1,6})\s+(.+)$/.exec(line)
    if (match) {
      slugs.add(slugifyGitHubHeading(match[2]))
    }
  }
  return slugs
}

function extractMarkdownTargets(markdown: string): string[] {
  const clean = stripFencedCodeBlocks(markdown)
  const targets: string[] = []
  const linkRe = /!?\[[^\]]*]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
  let match: RegExpExecArray | null
  while ((match = linkRe.exec(clean)) !== null) {
    targets.push(match[1])
  }
  return targets
}

describe('REQ-31 marketplace manifest & README metadata consistency', () => {
  test('AC-02: orca-plugin.json covers all 4 core pillars up to v0.8.1, preserves minimal capabilities, and references valid assets', async () => {
    const rawManifest = await fs.readFile(path.join(REPO_ROOT, 'orca-plugin.json'), 'utf8')
    const manifest = JSON.parse(rawManifest) as Record<string, unknown>

    assert.equal(manifest.manifestVersion, 2)
    assert.equal(manifest.id, 'needs-you-inbox')
    assert.equal(manifest.name, 'Needs You Inbox')
    assert.equal(manifest.version, '0.8.1')
    assert.equal(manifest.execution, 'trusted-worker')
    assert.equal((manifest.engines as Record<string, unknown>)?.orca, '>=1.4.248')

    const capabilities = ((manifest.capabilities as Array<{ kind: string }>) ?? []).map((c) => c.kind)
    assert.deepEqual(capabilities, ['storage:own', 'settings:own', 'notifications:show'])

    const description = String(manifest.description ?? '')
    // 4 core pillars up to v0.8.1:
    // 1) Needs You aggregation inbox & 3-zone telemetry
    assert.ok(description.includes('审批收件箱') && description.includes('三区'), 'manifest description must cover Needs You 3-zone inbox')
    // 2) Pipeline Token panoramic attribution diagnostics
    assert.ok(
      description.includes('Antigravity') &&
        description.includes('Claude Code') &&
        description.includes('Codex') &&
        description.includes('Token'),
      'manifest description must cover 3-source Token attribution diagnostics'
    )
    // 3) Dynamic attribution guardrail crystallization & 1-click write to AGENTS.md
    assert.ok(
      description.includes('动态') && description.includes('AGENTS.md') && description.includes('Diff'),
      'manifest description must cover dynamic guardrail crystallization & safe write to AGENTS.md'
    )
    // 4) macOS / Windows cross-platform support
    assert.ok(
      description.includes('macOS') && description.includes('Windows'),
      'manifest description must explicitly state macOS / Windows cross-platform support'
    )

    // Never include retired preset feature or currency pricing symbols
    assert.equal(rawManifest.includes('导入最佳实践'), false, 'manifest must not mention retired 导入最佳实践')
    assert.equal(rawManifest.includes('其他通用最佳实践补充'), false)
    assert.equal(/[$¥]|\b(?:USD|RMB)\b/.test(description), false, 'manifest description must remain zero-currency')

    // All referenced asset & entry files must exist on disk
    const assetPaths: string[] = [
      String(manifest.main ?? ''),
      String(manifest.icon ?? ''),
      String((manifest.cover as Record<string, unknown>)?.path ?? '')
    ]
    for (const shot of (manifest.screenshots as Array<{ path: string }>) ?? []) {
      assetPaths.push(shot.path)
    }
    const contributes = manifest.contributes as Record<string, unknown>
    for (const panel of (contributes?.panels as Array<{ entry: string }>) ?? []) {
      assetPaths.push(panel.entry)
    }

    for (const relPath of assetPaths) {
      assert.ok(relPath.length > 0, 'asset path in orca-plugin.json must be non-empty')
      const stat = await fs.stat(path.join(REPO_ROOT, relPath))
      assert.ok(stat.isFile() && stat.size > 0, `Asset or entry file must exist and be non-empty: ${relPath}`)
    }
  })

  test('AC-01 & AC-03: README.md and docs/README.md cover all v0.8.1 capabilities, omit retired features, and have zero dead links or leaked local paths', async () => {
    const readmePath = path.join(REPO_ROOT, 'README.md')
    const docsReadmePath = path.join(REPO_ROOT, 'docs', 'README.md')
    const readme = await fs.readFile(readmePath, 'utf8')
    const docsReadme = await fs.readFile(docsReadmePath, 'utf8')

    // 4 core pillars in README.md:
    for (const requiredKeyword of [
      'Needs You Inbox',
      '待拍板',
      '正在执行',
      '已完成',
      'Toast',
      'Antigravity',
      'Claude Code',
      'Codex',
      'transcript.jsonl',
      'cacheRead',
      '分 Bot',
      '>200k',
      'AGENTS.md',
      'Diff',
      'macOS',
      'Windows',
      'ELECTRON_RUN_AS_NODE',
      'src/agents-md-rules.ts',
      'src/agents-md-rules.test.ts',
      'src/manifest-docs.test.ts',
      'orca-community-plugins'
    ]) {
      assert.ok(readme.includes(requiredKeyword), `README.md must include core v0.8.1 capability / module reference: ${requiredKeyword}`)
    }

    // Zero retired "导入最佳实践" feature descriptions in README.md
    for (const retiredTerm of ['导入最佳实践', '其他通用最佳实践补充', 'BEST_PRACTICE_GUARDRAIL_RULES']) {
      assert.equal(readme.includes(retiredTerm), false, `README.md must not mention retired feature: ${retiredTerm}`)
    }

    // Validate all Markdown links & image targets in README.md and docs/README.md
    for (const [docFile, content] of [
      [readmePath, readme],
      [docsReadmePath, docsReadme]
    ] as const) {
      const targets = extractMarkdownTargets(content)
      assert.ok(targets.length > 0, `Expected markdown links/images in ${path.relative(REPO_ROOT, docFile)}`)
      for (const rawTarget of targets) {
        if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget)) {
          assert.ok(
            rawTarget.startsWith('https://'),
            `External URL in ${path.relative(REPO_ROOT, docFile)} must use https://: ${rawTarget}`
          )
          continue
        }

        const [filePart, anchorPart] = rawTarget.split('#')
        const resolvedFile = filePart ? path.resolve(path.dirname(docFile), filePart) : docFile
        const stat = await fs.stat(resolvedFile).catch(() => null)
        assert.ok(
          stat !== null && (stat.isFile() || stat.isDirectory()),
          `Broken relative link "${rawTarget}" in ${path.relative(REPO_ROOT, docFile)}`
        )

        if (anchorPart && stat?.isFile() && resolvedFile.endsWith('.md')) {
          const targetMd = await fs.readFile(resolvedFile, 'utf8')
          const slugs = collectMarkdownHeadingSlugs(targetMd)
          assert.ok(
            slugs.has(decodeURIComponent(anchorPart).toLowerCase()),
            `Broken anchor "#${anchorPart}" targeting ${path.relative(REPO_ROOT, resolvedFile)} from ${path.relative(REPO_ROOT, docFile)}`
          )
        }
      }
    }

    // Public repo sanitization guard: no current machine user home path or credential prefixes
    const currentHome = os.homedir()
    const currentUsername = path.basename(currentHome)
    const forbiddenHomePosix = `/Users/${currentUsername}`
    const forbiddenHomeWin = `C:\\Users\\${currentUsername}`
    for (const [label, text] of [
      ['README.md', readme],
      ['docs/README.md', docsReadme],
      ['orca-plugin.json', await fs.readFile(path.join(REPO_ROOT, 'orca-plugin.json'), 'utf8')]
    ] as const) {
      if (currentUsername && currentUsername.length >= 3) {
        assert.equal(text.includes(forbiddenHomePosix), false, `${label} must not leak local macOS home path`)
        assert.equal(text.includes(forbiddenHomeWin), false, `${label} must not leak local Windows home path`)
      }
      assert.equal(
        /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,})\b/.test(text),
        false,
        `${label} must not contain raw secret tokens`
      )
    }
  })

  test('REQ-68 CI Hardening: every bot/item/chats/agent-session CLI invocation in src/worker.ts must wrap args with withEnvironmentArgs', async () => {
    const workerSrc = await fs.readFile(path.join(REPO_ROOT, 'src', 'worker.ts'), 'utf8')

    // Forbid bare array literals passed directly to runOrcaJson for bot item / bot chats / agent send / agent read
    const bareRemoteCapableCallRe =
      /runOrcaJson<[^>]*>\(\s*cliRunner\s*,\s*\[\s*(?:'bot'\s*,\s*'(?:item|chats)'|'agent'\s*,\s*'(?:send|read)')/g
    const bareMatches = workerSrc.match(bareRemoteCapableCallRe) ?? []
    assert.deepEqual(
      bareMatches,
      [],
      'All bot item / bot chats / agent send / agent read CLI calls in src/worker.ts must use withEnvironmentArgs(...) so paired remote Orca servers never regress to No bot named <uuid>'
    )

    // Verify all 8 remote-capable call sites in src/worker.ts are wired through withEnvironmentArgs
    const wrappedMatches = workerSrc.match(/withEnvironmentArgs\(/g) ?? []
    assert.ok(
      wrappedMatches.length >= 8,
      `Expected >= 8 withEnvironmentArgs(...) call sites in src/worker.ts (item list, item show x3, bot chats, bot chats open x2, agent send x2, agent read), found ${wrappedMatches.length}`
    )
  })

  test('BUG-72 CI Hardening & AC-04: enforces getBotScopeKey in succeededBotIds.has, 4-zone resolveRemoteServerMeta parity, and Waiting zone selectors in docs/feature-map.md', async () => {
    const workerSrc = await fs.readFile(path.join(REPO_ROOT, 'src', 'worker.ts'), 'utf8')
    const controllerSrc = await fs.readFile(path.join(REPO_ROOT, 'panel', 'controller.mjs'), 'utf8')
    const featureMap = await fs.readFile(path.join(REPO_ROOT, 'docs', 'feature-map.md'), 'utf8')

    // 1) Every succeededBotIds.has(...) in src/worker.ts MUST wrap its argument with getBotScopeKey(...)
    const succeededHasCalls = workerSrc.match(/succeededBotIds\.has\([^)]+\)/g) ?? []
    assert.ok(
      succeededHasCalls.length >= 4,
      `Expected >= 4 succeededBotIds.has(...) checks across 4 zones in src/worker.ts, found ${succeededHasCalls.length}`
    )
    for (const callExpr of succeededHasCalls) {
      assert.ok(
        callExpr.includes('getBotScopeKey('),
        `Bare botId passed to succeededBotIds.has is forbidden (breaks paired remote same-ID bots): ${callExpr}`
      )
    }

    // 2) All 4 zone card renderers and collectBotIdsFromSnapshot in panel/controller.mjs must invoke resolveRemoteServerMeta
    for (const fnName of [
      'collectBotIdsFromSnapshot',
      'renderNeedsYouCardHtml',
      'renderActiveCardHtml',
      'renderWaitingCardHtml',
      'renderCompletedCardHtml'
    ]) {
      const startIdx = controllerSrc.indexOf(`function ${fnName}(`)
      assert.ok(startIdx >= 0, `Expected function ${fnName} in panel/controller.mjs`)
      const nextFnIdx = controllerSrc.indexOf('\n  function ', startIdx + 1)
      const fnBody = controllerSrc.slice(startIdx, nextFnIdx > startIdx ? nextFnIdx : startIdx + 3000)
      if (fnName === 'collectBotIdsFromSnapshot') {
        const count = (fnBody.match(/resolveRemoteServerMeta\(/g) ?? []).length
        assert.ok(
          count >= 8,
          `collectBotIdsFromSnapshot must guard all 4 zones (card + relayChain nodes = 8 checks) with resolveRemoteServerMeta, found ${count}`
        )
      } else {
        assert.ok(
          fnBody.includes('resolveRemoteServerMeta(') && fnBody.includes('server-badge'),
          `${fnName} must render remote .server-badge via resolveRemoteServerMeta(...)`
        )
      }
    }

    // 3) AC-04: docs/feature-map.md must document Waiting zone and all required selectors
    for (const selector of [
      '#zone-waiting',
      '#zone-cards-waiting',
      '.card-waiting',
      'data-zone="waiting"'
    ]) {
      assert.ok(
        featureMap.includes(selector),
        `docs/feature-map.md must document Waiting zone selector: ${selector}`
      )
    }
  })
})
