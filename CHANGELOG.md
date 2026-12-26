# Changelog

## 0.3.13

- Use local turn history when a loaded WSL Codex task has no readable rollout status, including tasks whose rollout still points to a Windows directory.

## 0.3.12

- Keep slow MCP calls in working status unless Codex reports a question or approval. Elapsed time no longer changes key order, waiting totals or the waiting shortcut.
- Add optional Status + slow MCP and Slow MCP sessions fields for latency hints.

## 0.3.11

- Clear the background question mark after context compaction or two hours, while keeping the initial 30-minute reminder and genuine blocking requests.

## 0.3.10

- Keep a long-running task in the working count when an asynchronous question is at least 30 minutes old and work continued after it. Show a question mark until the user answers.
- Preserve immediate waiting status for fresh questions, stalled tasks, synchronous input and approvals on macOS, Windows and WSL.

## 0.3.9

- Show an offline warning when HubDeck loses the plugin connection and a reconnecting warning until a fresh scan completes.
- Show when the HubDeck summary was last updated.

## 0.3.8

- Reconnect to HubDeck after a temporary plugin connection drop and resume updating existing tiles.

## 0.3.7

- Show confirmed waiting for structured Codex questions on macOS, Windows and WSL.
- Track unanswered questions across long-running turns and match replies by call ID and question index.

## 0.3.6

- Track outstanding MCP calls across Codex desktop, linked native CLI tasks and WSL desktop sessions. Distinguish confirmed prompts from slow tool calls.
- Apply Windows desktop approval notices after merging WSL tasks. Add Linux CI coverage for the WSL probe.

## 0.3.5

- Track MCP approval notices and replies separately from command approvals.
- Detect a pending Microsoft Edge access check when Codex desktop keeps reporting a running turn without a prompt notification.

## 0.3.4

- Filter WSL writer locks by Codex desktop task metadata before limiting the results, so active subagents cannot crowd out their parent tasks.

## 0.3.3

- Enlarge and recenter text on summary and session keys when rows are hidden or empty. The inspector preview uses the same sizing.
- Restore the English installation instructions in the README.

## 0.3.2

- Detect loaded Codex desktop tasks in running WSL distributions on Windows.

## 0.3.1 — Codex desktop approvals

- Show waiting while a desktop approval request is outstanding, even when turn history still says in progress.
- Match replies across log files, isolate app instances and simultaneous requests, and clear the override after a response.

## 0.3.0 — HubDeck fork

- Windows CLI discovery, terminal window focus and local Codex desktop tasks on Node 24.
- Per-key summary and session roles, four configurable lines, previews and overflow paging.
- Explicit prompts first. Completed turns no longer count as waiting. Rank by turn timestamps and omit stale desktop writers.
- Portable packaging and macOS / Windows CI.

## 0.2.6 — 2026-11-23

- Codex CLI sessions show "your turn" while Codex waits for an approval or an answer, detected from the `Action Required` terminal title, instead of "working".

## 0.2.5 — 2026-11-23

- Codex tasks that a scheduled automation (heartbeat) posts into show as idle after a run, not "your turn".
- Codex tasks whose result you have already read in the app show as idle, using the app's read receipts.
- Read the latest turn of long Codex tasks that are split into rollout segments.
- Read Codex databases after Codex closes them and removes the WAL side files; titles and statuses no longer fall back to rollout files.
- Add `scripts/update.sh` (`npm run update`) to pull, rebuild and restart a dev checkout, or `--release` to install the latest release.

## 0.2.4 — 2026-11-23

- Detect Codex desktop tasks again with current ChatGPT.app builds, which moved the Codex binary to `Resources/codex-cli/CodexCLI.app`.
- Ignore Claude Code helper processes without a terminal (such as `claude --chrome-native-host`), which showed up as phantom sessions.
- Verified with Claude Code 2.1.330 and Codex CLI 0.171.0.

## 0.2.3 — 2026-09-13

- Use transparent SVG icons in the Stream Deck action list and category.
- Improve public setup instructions, document local diagnostic data, and exclude credential and editor files.
- Add automated regression, type, and build checks for contributions.

## 0.2.2 — 2026-09-07

- Restored the manifest name `Claude Sessions` to match the existing Marketplace product, as required by Elgato's upload validation.
- Matched the category to the product name for validation. Retained agent labels and all Codex CLI and desktop support from 0.2.1.

## 0.2.1 — 2026-09-06

- Updated the bundled `ws` runtime dependency to address the memory-exhaustion denial-of-service advisory reported by GitHub.
- Includes all Claude and Codex support from 0.2.0.

## 0.2.0 — 2026-09-06

- Added support for Codex CLI and loaded local Codex desktop tasks alongside Claude Code.
- Added Claude, Codex CLI, and Codex app labels to session keys, plus per-agent counts in the Property Inspector.
- Desktop session keys open the matching Codex task. CLI session keys continue to focus iTerm2.
- Read Codex task metadata and turn status locally, with read-only SQLite access and a bounded rollout fallback.
- Excluded Codex service processes, duplicate npm launchers, archived tasks, and subagents.
- Preserved existing plugin/action IDs and the bundled Claude Sessions profile.
- Kept key presses attached to the displayed session when sessions reorder or exit.
- Added regression coverage for detection, status, local data formats, and key navigation.

Codex desktop support covers loaded local tasks. Approval/question prompts may remain marked working until the turn ends. Remote/cloud tasks and VS Code app-server sessions are not included.
