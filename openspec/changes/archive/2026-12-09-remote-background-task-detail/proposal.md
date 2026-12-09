## Why

A paired phone lists an agent session's background tasks (`remote-background-tasks`) but cannot open one: the desktop
sends only each task's id, kind and label, and no operation reads a task's content. The user who sees "1 subagent, 1
shell running in background" on the phone cannot tell how the subagent is doing or whether the test run passed without
walking to the computer. The companion app's change `background-task-detail` (spekterm-android) makes the rows
clickable and needs the desktop half: an operation that streams a background subagent's conversation or a background
shell's output, addressed by ids only.

## What Changes

- **The desktop remembers where each background task's content is**, from the agent's own hook reports, when they are
  reported: a background shell's output file (`tool_response.backgroundOutputPath`), a `Monitor` task's (the directory
  the same process reported for its other tasks), a background subagent's transcript (derived from the reporting
  event's transcript location; a subagent completion's `agent_transcript_path` wins). Kept per session process, in the
  main process only, cleared when the process ends — **not** by `/clear`, after which the CLI keeps running and listing
  the earlier tasks and keeps their files where they were (measured).
- **A new remote operation pair, `tasks.watch` / `tasks.unwatch`**, offered in `hello`'s `operations`:
  - addressed by `sessionId` + `taskId`; served only for a task of kind `agent` or `shell` that the session's current
    process has held in its background list at some point — so a task that has since finished, or a subagent that
    paused, can still be opened and resumed while the process runs;
  - a subagent streams `tasks.update` events: the conversation's `Entry` shape and white-list, from the subagent's own
    transcript, resumable by `afterUuid`;
  - a shell streams `tasks.output` events: text of the output file's bytes between two byte positions, cut only at UTF-8
    character boundaries, starting from the last 64 KiB (aligned to a line start), resumable by `afterOffset`;
  - `tasks.ended` with the conversation watch's reasons plus `gone`; **a task that finishes does not end its watch**;
  - errors `NOT_FOUND`, `NO_TASK` (new), `NO_CONVERSATION`;
  - one task watch per connection, independent of the conversation watch.
- **A task watch is not looking at the session** (the maintainer's decision, 2026-12-08): it never makes the seen mark
  true. **It does count as the session being in use** for automatic hibernation, as a conversation watch does.
- **The transcript projection gains a sidechain variant** used only for a subagent's transcript: same white-list,
  every user record marked as not typed by the user, no result images listed. The session's own conversation still
  drops sidechain records.
- `docs/remote-protocol.md` states the operation, its events, the new error code and a client obligation; protocol
  version stays 1 (an additive operation, gated on `operations`).
- `docs/lessons/transcript.md` records the measured layout: where the content lives, what `/clear`, resume and a
  worktree do to it, and which hook fields report it (CLI 2.1.339).

## Capabilities

### New Capabilities

- `remote-background-task-detail`: a paired device watches one background task's content — a subagent's conversation
  or a shell's output — addressed by ids the desktop held, live, with resume, until the session's process ends.

### Modified Capabilities

- `remote-protocol`: the operation allow-list gains watching a background task's content.
- `agent-event-bridge`: the system keeps, inside the main process, where each held background task's content is, from
  the agent's own reports.
- `agent-transcript-stream`: a background subagent's transcript is projected with the same white-list, its user entries
  marked as not typed by the user and its results naming no images; the two requirements on "not typed by the user" and
  result images are scoped to the session's conversation.
- `session-wait-indicator`: watching a background task does not count as looking at the session.
- `session-hibernation`: a background task a device watches keeps its session counted as displayed.

## Impact

- Main process: `src/main/agent-events.ts` (white-listed task reports from `PostToolUse`, `SubagentStop` and any
  event's `agent_id`),
  `src/main/agent-wait.ts` (the per-process task table, reset with the held wait and on every spawn, a heal included —
  `src/main/ipc/terminal.ts`), a new `src/main/task-output.ts`
  (pure: byte windows, UTF-8 boundaries, tail alignment) and `src/main/remote-tasks.ts` (locating, checking and
  following a task's content; a shell's output read with `remote-sent-files`' non-blocking flags on the location
  itself, a subagent's transcript checked once and then read by the transcript follower), `src/main/transcript-follow.ts` / `transcript-follow-service.ts` (the sidechain
  projection option), `src/main/remote-protocol.ts` (`tasks.watch`, `tasks.unwatch`, per-connection state, endings),
  `src/main/remote-frames.ts` (`NO_TASK`), `src/main/remote-host.ts` (the host methods), `src/main/hibernation.ts` /
  `src/main/looked-at.ts` (the `:task` watch key counts as displayed and not as looking — checked, likely unchanged).
- Documents: `docs/remote-protocol.md`, `docs/lessons/transcript.md`, the website's remote access page in both
  languages, CLAUDE.md's remote access paragraph (one sentence).
- Tests: unit tests for each new module and changed function; a `probe:remote` section driven by fired hook events
  and fixture files; the scenario coverage table.
- The companion Android app consumes it (its own change); an older desktop simply does not list the operation.
- No new dependency.
