# Claude & Codex Sessions for MasterHUB and Stream Deck

Customizable keys for **Claude Code**, **Codex CLI** and **Codex desktop**. This is [wangyinz's fork](https://github.com/wangyinz/streamdeck-claude-sessions) of [Alexander Salikov's plugin](https://github.com/SalikovAlex/streamdeck-claude-sessions). Unofficial, not affiliated with Anthropic, OpenAI or the hardware vendors.

[Download 0.3.13 for macOS and Windows](https://github.com/wangyinz/streamdeck-claude-sessions/raw/refs/heads/main/dist/com.salikov.claude-sessions.streamDeckPlugin) · [CI](https://github.com/wangyinz/streamdeck-claude-sessions/actions) · [Changes](CHANGELOG.md)

## Install

**MasterHUB:** Drop the package on the HubDeck window or import it via **Settings → Plugins**. Assign **Claude Sessions → Agent Session** to a key, then select that key to customize its layout. If you still see the old settings, quit and reopen HubDeck. The plugin automatically reconnects after a temporary connection drop. On compatible HubDeck hosts, the keys show Offline while the connection is down and Reconnecting until a fresh scan completes. If HubDeck itself is unavailable, the last update time on the summary shows when the displayed data was current.

**Elgato Stream Deck:** Open the package and optionally import the bundled Stream Deck + profile.

The UUIDs match upstream, so this **replaces** the original rather than creating a second action. To roll back, reinstall the [original package](https://github.com/SalikovAlex/streamdeck-claude-sessions/releases/tag/v0.2.6). Upstream updates can replace this fork.

- **macOS 12+:** CLI title detection and navigation use iTerm2. Grant the host Automation access to iTerm if prompted. Desktop tasks do not need iTerm.
- **Windows 10/11 (native):** use **Node 24** with HubDeck for Codex desktop SQLite support. On Node 20 only CLI discovery is supported on Windows. Requires Windows PowerShell with CIM; desktop discovery also uses Add-Type and Windows Restart Manager. The app must register `codex://` for task navigation.
- Windows CLI titles and focus use a visible ancestor terminal window, not tab or pane selection. Use one terminal window per session. Shared or unidentified windows do not receive focus. A project comes from Claude's PID metadata when available, Codex metadata or a CLI working-directory flag. Missing metadata falls back to agent name and PID. WSL CLI processes are not scanned.
- **Windows with Codex desktop in WSL:** the plugin checks running distributions using their default user and `/usr/bin/python3` (Python 3.9+ with SQLite). Loaded Codex desktop tasks are detected through held writer locks. WSL status uses the rollout lifecycle and read receipts when available. If the rollout has no usable lifecycle markers, the latest turn in Codex’s local history supplies the status.
- Windows desktop matching uses up to 32 UUID writer lock files under the host's `CODEX_HOME` or `%USERPROFILE%\.codex`; only files actually held by a recognized Codex process qualify. macOS discovers homes via open files. Older Codex versions without locks may work only on Mac. No history-wide search. These requirements apply to native Windows desktop discovery.

## Customize each key

Keys are ordered by row and column per device. Automatic mode makes the first key a summary. Set it to **Session** to use every key for a session. Set any other key to **Summary** to move the summary there. Multiple explicit summaries are allowed. Only session keys consume positions. In Automatic mode, use the two layout tabs to edit what this key shows in either role.

Choose up to four lines in any order. Select **Hide line** to enlarge and recenter the remaining lines automatically. Short labels and counts grow the most. Longer titles stay on one line and scale to fit the key's width. **Custom text…** combines fields and labels. The preview shows sample data. **Reset layout** affects only the selected layout. Keep at least one line visible.

| Layout | Available fields | Example |
| --- | --- | --- |
| Summary | `{total} {waiting} {working} {done} {idle} {slow} {projects} {hidden} {page} {pages}` | `{waiting} waiting` |
| Agent counts | `{claude} {codex} {cli} {app}` (CLI and app counts are Codex only) | `C{claude} X{codex}` |
| Session | `{agent} {provider} {source} {project} {title} {status} {activity} {pid} {terminal} {thread} {index} {total}` | `#{index} {project}` |

**Press:** HubDeck's automatic summary cycles pages if there is overflow, or focuses the first waiting session. A lone Elgato summary opens the bundled profile; the deck summary returns to the previous profile. You can override these actions or disable them. Profile switching requires an Elgato host with the profile installed. Session keys always revalidate the displayed ID before navigating.

## What counts as active

1. **Waiting** (green): an explicit input or approval signal such as an Action Required terminal title. Only requests with a prompt signal count as waiting or move ahead of running tasks.
2. **Working** (amber): a turn in progress, spinner or terminal activity. An open Codex desktop approval overrides this status when its notification is available.
3. **Done** (blue): a completed turn, final answer or Claude's ready glyph, never counted as a request for input. The glyph alone cannot prove a permission prompt.
4. **Idle** (grey): no active signal, stopped turns, or already-read/scheduled completions.

Codex desktop can keep a turn marked as running throughout an approval. The plugin matches local approval notices to replies for the same desktop launch, request ID and request type. Only open prompts on the current working turn count. A reply (accept or decline) clears the override; completion never signals waiting. If logs are unavailable, rotated away, or use a different format, the plugin falls back to the turn state. Unmatched notices expire after six hours. The plugin never answers a request.

**Codex questions:** New questions immediately count as **waiting**. If Codex continues work after asking an asynchronous question, the tile switches to amber **working ?** after 30 minutes and counts as working. After those first 30 minutes, a context compaction since the question or a total age of two hours clears the question mark. These are local display rules, not an indication that Codex dismissed or answered the question. A new question, blocking input request or approval still takes priority. A matching reply or the end of the turn clears the reminder immediately.

Delivery is not an answer. Replies are matched by call ID and question index. The plugin reads the latest open question's time, progress and compaction flags from the active turn, never returning question or answer text. When history is unavailable, it uses recent rollout events. An unknown question time or no subsequent work keeps the normal reminder.

**MCP tools:** A slow call stays **working**. Its duration alone cannot move it to the front, increase the waiting count or make it the target of the waiting shortcut. Explicit questions and approval notices still show **waiting** on macOS, Windows and WSL.

For a separate latency hint, choose **Status + slow MCP** (`{activity}`) instead of **Status** on a session line, or **Slow MCP sessions** (`{slow}`) on a summary line. After eight seconds without a result or progress, the optional field shows **slow MCP** in amber for up to ten minutes. This can help when a tool shows a permission dialog but Codex records no request. New progress restarts the timer and a result or turn boundary clears it.

The plugin recognizes MCP names and namespaces, direct code-mode tool invocations, Computer Use state wrappers, and structured MCP lifecycle events. It cannot infer a hidden tool that leaves no recognizable marker. It inspects up to 64 KiB of the active native rollout. The WSL probe filters its 256 KiB tail locally and sends at most 128 lifecycle markers with timestamps and per-scan aliases, not tool arguments, names or results. Windows desktop prompts are matched to WSL tasks by thread ID, not Linux PID. Tool code is never executed, saved or logged.

Within a status, recent turns come first. Reloading a writer changes file timestamps but does not count as dialogue. Desktop tasks with known activity older than 24 hours are omitted unless working, waiting or explicitly unread. CLI sessions and tasks without reliable timestamps are retained. Only local loaded desktop tasks count; archived tasks and subagents are excluded. Internal metadata formats can change.

## Development

Use Node 24 on Windows or Node 20+ on Mac. The WSL probe also works on Node 20. Run `npm ci`, `npm test`, `npm run typecheck` and `npm run package`. The last command builds both entry points, the bundled profile and a local `.streamDeckPlugin` at the repository root. No system zip utility is required. Release packages in `dist/` are snapshots; rebuilding does not overwrite them.

Local data: process names/arguments, terminal titles, Claude PID metadata and Codex task metadata. Reads use local SQLite and bounded rollout fallback. For active desktop tasks the plugin also tails local Codex desktop logs (up to 512 KiB per file per poll, at most 16 files). It caches only file positions, timestamps and identifiers for matching approvals, never command text or decision contents. Settings and key images travel to the host over loopback. To display Offline after a WebSocket drop, the plugin reads the local HubDeck API port and access token and uses that API to check the active profile and update its Claude Sessions keys. The token and profile settings stay local and are never logged. There is no telemetry. Protect logs, screenshots and your installed plugin directory when sharing diagnostics.

[MIT](LICENSE) © Alexander Salikov. See [AGENTS.md](AGENTS.md) for development notes.
