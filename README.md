# Needs You Inbox

An Orca plugin (`needs-you-inbox`) that aggregates `needs_you` approval items across all local Orca bots into a unified right-sidebar panel (`src/panel.tsx`) with live status bar counts, deduplicated desktop notifications, and one-stop Owner reply delivery (`src/worker.ts`).

## Features

- **Cross-bot aggregation**: Polls all local bots via `orca bot list --json` and `orca bot item list --bot <id> --status needs-you --json` (including paused bots), sorted by `updatedAt DESC`.
- **Live status bar indicator**: Displays `Needs You: 0` (`neutral`), `Needs You: 1..4` (`warning`), `Needs You: >=5` (`danger`), or `Needs You: !` / `Needs You: N (!)` on poll errors. Clicking opens the sidebar panel.
- **Deduplicated desktop notifications**: Tracks notified `(uid, askEventId)` keys in `storage:own` (LRU-bounded to 500 entries) so restarts never re-notify for the same question, while new question rounds re-trigger.
- **One-stop decision replies**:
  - Single-select quick buttons (highlighting `recommended` options with `detail`)
  - Multi-select checkboxes (`multi: true`) and multi-question composite submissions
  - Custom reply textarea with `Cmd+Enter` submit and supplemental note merging
  - Pre-submit optimistic lock verification (`status === 'needs_you'`, matching `version` & `askEventId`), Pending-Ack anti-flicker suppression (120s TTL), `agent_unknown` auto-recovery via `orca bot chats open` with the same `--retry-request` key, and full draft preservation on conflict or failure
- **Safe external links**: Filters external links strictly to `http:` and `https:` and opens them via `shell.openExternal` only inside user button presses.
- **Hot-reloaded settings**: `pollIntervalSeconds` (`10 | 15 | 30 | 60`, default `15`) and `notificationsEnabled` (`true` by default) update without restarting the plugin.

## Capabilities

This plugin requests only the minimal 3 capabilities:

- `storage:own` — persist notification dedupe keys, Pending-Ack snapshots, and the latest cached inbox snapshot
- `settings:own` — read and watch `pollIntervalSeconds` and `notificationsEnabled`
- `notifications:show` — show desktop notifications for new or updated `needs_you` questions

## Architecture

- [orca-plugin.json](orca-plugin.json) — Manifest v2 declaration (panel, status bar item, commands, settings, capabilities)
- [src/protocol.ts](src/protocol.ts) — Typed `PluginRequests` / `PluginPanelEvents` contract, storage keys, and RPC error definitions
- [src/domain.ts](src/domain.ts) — Pure domain logic: settings parsing, URL sanitization, link extraction, question mapping, Pending-Ack reconciliation, notification dedupe, Owner reply formatting, and status bar mapping
- [src/cli.ts](src/cli.ts) — `execFile`-based `orca` CLI runner (`shell: false`), JSON envelope parser, and bounded concurrency helper
- [src/worker.ts](src/worker.ts) — Background polling worker, optimistic lock & reply delivery, settings hot reload, and lifecycle teardown
- [src/panel.tsx](src/panel.tsx) — Orca declarative components sidebar UI (`Loading`, `Empty`, `Normal`, `Error`, `No-Permission`)
- [src/panel.check.ts](src/panel.check.ts) — Deterministic render scenarios (`empty`, `pending`, `pollError`) for `orca plugin check`

## Develop & Verify

```sh
orca plugin types .          # Generate .orca/types/ typings matching your Orca installation
npx tsc -p .                 # Type-check all plugin and test sources
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
```

To load the plugin locally for interactive development:

```sh
orca plugin dev watch .
```
