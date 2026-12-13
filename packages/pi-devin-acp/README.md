# @tian.zuo/pi-devin-acp (deprecated)

> **Deprecated:** no longer recommended or actively developed. The source
> remains here for historical reference; deprecation does not introduce a
> replacement extension. It is excluded from the pnpm workspace, so CI does not
> install, check, test, pack, or publish it.

## Remove it

```bash
pi remove npm:@tian.zuo/pi-devin-acp
```

Restart Pi or run `/reload` to unload it. Remove any explicit local extension paths and `devin/*` model defaults from your own settings or scripts.

## Historical behavior

Use [Devin](https://devin.ai) models inside [pi](https://pi.dev) by driving the
Devin CLI as an ACP (Agent Client Protocol) server.

```bash
pi -e ./extensions/pi-devin-acp.ts --model devin/swe-2
```

Devin runs its own agent loop server-side — this extension keeps that loop
intact and surfaces it in pi: streamed text and thinking, tool cards, usage,
permissions, modes, and persistent sessions.

## Requirements

- `devin` CLI ≥ `3000.10.0` on `PATH` (or `DEVIN_BINARY=/path/to/devin`)
- Authenticated once via `devin auth login` (or `WINDSURF_API_KEY`)

## Models

Run `devin models list` to see the catalog. The extension registers one pi
model per Devin model family (plus `-1m` context variants where a family has
them); pi's thinking level selects the Devin effort:

| pi model                      | runs as (examples)             |
| ----------------------------- | ------------------------------ |
| `devin/adaptive`              | Devin's auto model selection   |
| `devin/swe-2`                 | SWE-2 (no thinking requested)  |
| `devin/swe-2:max`             | SWE-2 Max                      |
| `devin/claude-opus-5:high`    | Claude Opus 5 High             |
| `devin/gpt-5.6-sol:off`       | GPT-5.6 Sol No Thinking        |
| `devin/claude-sonnet-4.6-1m`  | Claude Sonnet 4.6 1M           |

Requested thinking levels resolve to the highest available Devin effort at or
below that level (e.g. `:xhigh` on a family without xhigh picks `high`).
Without a `:level` suffix pi requests no thinking: `off` uses the family's
`none` variant where it has one, else its lowest effort (some families always
reason). Fast/priority serving is a session toggle, not a model — see
`/devin-fast` below.

Devin's ACP surface addresses `model` at family granularity and carries the
variant dimensions in separate `thought_level` and `speed` config options
(devin 3000.11+), so a resolved row is written as the closest triple the
session advertises: family anchor + clamped effort + speed. Builds that accept
concrete row ids directly keep the single-write behavior.

Model discovery runs `devin models list`, caches the parsed catalog in
`~/.pi/devin-acp/models.json`, and falls back to a bundled snapshot when the CLI is
unavailable. Live catalogs are cached for 24 hours (fallback catalogs for 5
minutes). An expired cache refreshes in the background at session startup,
even when another provider is selected, so newly shipped families appear in the
model picker without running `/devin models` by hand. Selecting a Devin model
also refreshes an expired cache, reusing any automatic refresh already in flight.
Rows without pricing or context metadata are still registered (with zero cost
and the default context window). A catalog cached by an older release is
refreshed on the next session start.

## Commands

- `/devin` — current session, model, mode, fast tier, and turn stats
- `/devin reset` — drop the Devin session binding (next turn starts fresh)
- `/devin sessions` — list Devin sessions; attach or delete one
- `/devin-tasks` — list Devin operations still in flight (slow execs,
  detached background shells) in a /ps-style overlay: `enter` opens a
  read-only detail view (invocation info + live streamed output with tabs and
  scrolling), `x` asks Devin to stop a background shell, `d` drops a stale
  entry (it reappears on the op's next update if it is genuinely still
  running)
- `/devin-usage` — account quota plus session usage: daily/weekly quota
  windows with reset times and the extra-usage balance (the same
  `GetUserStatus` data Devin CLI's `/usage` shows), then the ACP-reported
  session view — context-window bar, cumulative tokens/cost (credits/ACUs
  when billed), and last-turn stats. While a Devin model is selected the
  footer status line also shows the compact quota (`devin 100% day 81% wk`,
  remaining percents, refreshed on session start, model select, and turns
  with a 60s cache)
- `/devin mode [ask|plan|accept-edits|bypass]` — get/set Devin's permission mode
- `/devin yolo [on|off]` — persistently pin Devin to `bypass` mode
  (`~/.pi/devin-acp/settings.json`); while on, `/devin mode` stays bypass and
  any permission request that still arrives is auto-approved
- `/devin-fast [on|off]` — standalone command: no argument toggles Devin's
  fast/priority serving tier, `on`/`off` sets it explicitly (the ACP `speed`
  option; persisted in `~/.pi/devin-acp/settings.json`); the footer shows
  `fast:on|off|n/a` (n/a when the family has no priority
  tier). Changes apply to the next ACP turn; an in-flight turn keeps its
  original serving tier and pricing across all tool-replay segments.
  Also available as `/devin fast [on|off]`
- `/devin models` — re-discover models and re-register the picker
- `/devin login` — trigger Devin's browser authentication
- `/devin doctor` — binary, auth, catalog, and runtime diagnostics
- `/devin-<sub>` — the hyphenated aliases (`/devin-sessions`, `/devin-reset`,
  `/devin-models`, `/devin-mode`, `/devin-yolo`,
  `/devin-login`, `/devin-doctor`) run the matching `/devin <sub>` command
  inline
- `/devin-<name>` — run Devin's own slash commands and skills-as-commands
  (e.g. `/devin-compact`). Only exists while a Devin model is selected;
  forwards `/<name> args` into the ACP session
- `/compact` under a Devin model runs *Devin's* compaction instead — every pi
  compaction pass is vetoed (`session_before_compact`), and a manual
  `/compact [instructions]` is forwarded into the ACP session. Auto triggers
  (the context threshold, overflow recovery) are vetoed silently: Devin
  compacts itself internally and reports it via `compaction_update`.
  `/skill:<name>` under a Devin model runs Devin's same-named skill-command;
  pi's own skill never expands.

## How it works

- One `devin acp` child process (stdio NDJSON/JSON-RPC) hosts ACP sessions.
- Each pi session branch binds to one Devin session id; the binding persists in
  pi's session file (`pi-devin-acp-session-state` entries) so reloading pi resumes
  the same Devin session via `session/load`.
- Streamed `session/update` notifications become pi thinking/text blocks,
  tool-card placeholders, and usage. Devin's `todo_write` task list (ACP
  `plan` updates) is not written into the transcript; it renders as a live
  checklist widget above the editor (`todo_write 2/5`, ✓ done / ◉ in progress /
  ○ pending) that each update replaces and that clears when the Devin
  session binding resets. Pi persists the latest task list with its binding, so
  reopening that Pi session restores the checklist even though Devin's
  `session/load` does not replay ACP `plan` updates. Attaching a Devin session
  from outside the Pi binding starts with no known tasks until its next update.
  Billable tokens and estimated cost are
  delta-billed: each pi assistant message of a turn (replay segment or
  terminal) persists only the share not already billed, so pi's footer fills
  live while the session log sums to the observed per-request usage. Devin's
  `turn_stats` dimensions cover only the main chain, not Fusion sidekick
  requests, so they are displayed but never used to replace billable totals.
  Pi's `↑` counter excludes cache writes (`W`); Devin's `/session-stats`
  Input includes them. Without overflow rebucketing, compare `↑ + W`
  against Devin's Input.
  `usage.totalTokens` separately reports Devin's context occupancy
  (`usage_update.used` scaled into the model window) rather than the billed
  sums, so pi's context gauge and auto-compaction threshold see the real
  fill level — summed internal requests would otherwise read as a bogus
  context overflow. Pi also treats `input + cacheRead` as a single request's
  prompt size: when aggregated billing exceeds the model window, the excess
  is stored in `cacheWrite` as a synthetic overflow bucket (including
  uncached input if necessary). Token totals are preserved; costs are
  calculated **before** this adaptation from the original token classes,
  so the synthetic counters must not be used to recalculate costs.
  `/devin-usage` shows live usage; failed or aborted
  streams record their latest observed turn usage, and successful summaries
  record their own usage.
- Devin tool calls appear as display-only `devin` tool calls; pi "executes"
  them by replaying the recorded Devin result, then re-enters the provider.
- `session/request_permission` prompts through pi's select UI and reports
  `agent:input_required` (plus the legacy `herdr:blocked` alias) on pi's event
  bus while it waits, so integrations such as Herdr can flag the session as
  blocked. Headless runs deny by default; set
  `PI_DEVIN_HEADLESS_PERMISSION=allow` to auto-allow.
- Pi-side compaction is vetoed for Devin models (`session_before_compact`).
  Devin compacts its context server-side on its own — only a manual
  `/compact` is routed to Devin's `/compact`. Branch-summary prompts still
  run in disposable ACP sessions, synced to the selected model, so they
  never pollute the real Devin session's history.
- Switching between Devin models keeps the live session — the new model is
  applied via `session/set_config_option`. Switching to or from another
  provider re-bootstraps the next turn from pi's transcript.
- A message that arrives while a Devin turn is still running (steering text, a
  `/devin-tasks` shell stop) becomes the next prompt in the same session: the
  ACP channel takes one prompt at a time, so the in-flight turn is cancelled
  and the new prompt is issued once Devin acknowledges the cancel.
- Long-running Devin operations (foreground `sleep`-style execs, shells
  detached to the background via `_meta["cognition.ai/background"]`) are
  tracked as live ops: a status-bar widget shows `devin: N running — …` while
  any are in flight, and `/devin-tasks` lists them. A backgrounded shell that
  outlives its turn replays as a neutral note (with its shell id) instead of
  a failure card; it drops off the list when its `terminal_exit` arrives.
  In the picker, `x` asks Devin to stop a background shell and `d` drops an
  entry that was stranded without a terminal update (a genuinely running op
  re-adds itself on its next update). A cancelled prompt sweeps its in-turn
  ops automatically after a short grace window (swept ids are tombstoned
  against late updates); detached background shells stay listed until their
  `terminal_exit`. Closing the runtime (`/new`, `/quit`,
  `/reload`) kills detached background shells together with the `devin acp`
  child — their process groups are signalled before the child dies, so
  nothing is orphaned.
- Backend reconnects surface in the same status-bar widget: devin reports
  `_cognition.ai/connection_retry` (`attempt`, `maxAttempts`, `isStreamRetry`)
  per attempt while a prompt waits on the stream, and pi shows
  `devin: connection failed (attempt N/M), retrying…` — or
  `connection lost` for mid-stream drops — until updates resume, the turn
  settles, or the state goes stale.

## Environment variables

| Variable                        | Purpose                                       |
| ------------------------------- | --------------------------------------------- |
| `DEVIN_BINARY`                  | Path to the devin binary (default: PATH)      |
| `PI_DEVIN_DEBUG=1`              | Log devin-acp stderr lines to pi's stderr     |
| `PI_DEVIN_HEADLESS_PERMISSION`  | `allow` auto-approves prompts without a UI    |
| `DEVIN_MODEL`                   | Devin-side default model for new sessions     |

## Notes and limits

- Devin ACP does not implement `session/resume`, `session/fork`, or
  `session/close` — the extension uses `session/load`/`session/new` only.
- Empty Devin sessions are not persisted server-side; the binding falls back to
  `session/new` if a stored session is gone.
- MCP servers cannot be attached through ACP (`mcpCapabilities` accepts stdio
  only, unused here); Devin's own MCP config applies.
- Devin's slash commands and skills-as-commands arrive via
  `available_commands_update` (counted in `/devin` status); `/devin-<name>`
  is intercepted and forwards `/<name> args` to Devin, which runs it
  server-side.
- `before_provider_request` fires for devin turns with the ACP prompt request
  (`{ sessionId, prompt }`); returning an object with a replacement `prompt`
  swaps the outgoing content blocks. `after_provider_response` never fires:
  it reports an HTTP status and headers, and ACP over stdio has neither.

## Development

The package is excluded from the workspace and declares no `test` script. Its
archived tests under `test/` are reference source only.
