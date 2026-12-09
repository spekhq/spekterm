## Context

**What exists.** The main process keeps each running agent session's background tasks in flight from the agent's
`Stop` / `SubagentStop` hook payloads (`agent-events.ts`, `backgroundTasks()`; `agent-wait.ts`, `backgroundOf()`),
white-listed to `{ id, kind, label }` and sent to devices as `SessionView.background` (`remote-background-tasks`). A
task leaves that list the moment it finishes, the moment its own `SubagentStop` arrives (paused or done), or when a
`Stop` no longer lists it (`agent-events.ts` 360–375, 711–728). No operation reads a task's content.

**What the phone asks for** (spekterm-android, change `background-task-detail`, design D1/D5/D6, written against a
proposal handed off on 2026-12-08): `tasks.watch { sessionId, taskId, afterUuid?, afterOffset? }` → `{ sessionId,
taskId, kind }`, then `tasks.update` (a subagent's entries), `tasks.output` (a shell's text by byte positions) and
`tasks.ended`; ids only; one task watch per connection; not looking at the session but in use for hibernation. **This
change is the authority on the final shape** (`docs/remote-protocol.md`); the phone's net layer follows it.

**Measured on this machine (CLI 2.1.339, 2026-12-08)** — undocumented CLI layout, recorded in
`docs/lessons/transcript.md` by this change:

| Fact | Measurement |
|---|---|
| A background shell's output | `<tmp>/claude-<uid>/<slug>/<sid>/tasks/<task id>.output`, plain text, appended while it runs; the CLI adds a line end after an unterminated tail and then `[exited with code N]`, or `[killed]` when the CLI process exits under it. The file **stays** after the task finishes and after the process exits. |
| Where that is reported | the `Bash` call's `PostToolUse` `tool_response` carries `backgroundTaskId` and **`backgroundOutputPath`** (the transcript's `toolUseResult` too). Since **2.1.334**; 2.1.301–2.1.333 carried only the id (machine-wide transcripts: 0 of ~1,700 with a path before 2.1.334, all after). A subagent's own background shell is reported the same way, with `agent_id`. |
| A `Monitor` tool's task | a `.output` in the same `tasks/` directory (`taskId` from its `PostToolUse` `tool_response: { taskId, persistent, timeoutMs }` — **no path**). Its background-list kind is `shell`. |
| A background subagent's transcript | `<transcript dir>/<sid>/subagents/agent-<agent id>.jsonl` (+ `.meta.json`); `SubagentStop` carries it as **`agent_transcript_path`**; the `Agent` call's `PostToolUse` carries `agentId` and `outputFile` (a symlink in `tasks/` pointing at that transcript). Every user and assistant line `isSidechain: true` (book-keeping records such as `api-request` carry no such field and are not projected anyway); its first user line is a plain string with no `isMeta`. A subagent's own hook events carry its `agent_id` and the **main session's** `transcript_path`; nested subagents' transcripts lie flat in the main session's `subagents/`. |
| A foreground task sent to the background | a `Bash` the user backgrounds (`backgroundedByUser`) or the CLI backgrounds on a timeout (`timedOutAfterMs`) reports `backgroundTaskId` like `run_in_background` (all 587 such results since 2.1.334 carry `backgroundOutputPath`); **no backgrounded `Agent` result was observed** — only `async_launched` and `completed`. |
| `/clear` | the CLI gets a new session id and transcript, **keeps running the earlier background shell and keeps listing it in the new conversation's `Stop`**; its output stays under the **first** session id's `tasks/`, and a background shell started **after** `/clear` also goes there (the directory is the process's, not the conversation's). A subagent launched after `/clear` writes its transcript under the **new** session id's `subagents/`, while its `outputFile` symlink sits in the process's `tasks/`. |
| `--resume <id>` (a new process) | its tasks directory is `<slug>/<id>/tasks/`. |
| A worktree (`EnterWorktree`) | the transcript moves to the worktree's project directory; the tasks directory keeps the starting directory's slug (2 reported paths, machine-wide). |
| The hook base payload | `session_id`, `transcript_path`, `cwd`, `scratchpad_dir` (a different per-session directory), … — no tasks directory. |
| Foreground calls | also write `tasks/<id>.output` and delete it soon after; they are never in the background list. |
| Content shape (the phone's reviewer's count) | of 1,734 `.output` files: 38 with SGR escapes, 1 with a carriage return, 3 not valid UTF-8, largest 296 KB; a dev server's grows without bound. |

So **a location must be recorded when the agent reports it**, never derived later from the current session id: after
`/clear` the current id names a directory the earlier tasks are not in, and after a worktree the transcript's directory
is not the tasks' slug.

**Rules this lives under.** No device operation takes a path (`remote-protocol`, "Operations are an allow-list"); the
transcript location never leaves the main process and fields sent are selected by white-list (`agent-event-bridge`,
`agent-transcript-stream`); `transcript-follow.ts`'s `project()` drops `isSidechain` records by a deliberate scope
decision ("subagents are not presented"), which this change narrows rather than removes.

## Goals / Non-Goals

**Goals:** a device opens a background subagent's conversation or a background shell's output by ids, follows it live,
and resumes it after a reconnect — including after the task finished, while the session's process runs; the desktop
finds the content from the agent's own reports; the protocol document is the phone's authority.

**Non-Goals:** showing task content on the desktop's own screen; a task of kind `monitor` or `other`; content after the
session's process ended (the table is gone; the files may remain on disk); stopping or answering a task; reading a
task's result images or sent files (`images.read` / `files.read` stay addressed by the session's current
conversation); finding the output of a background shell started by a CLI older than 2.1.334 (answered `NO_TASK`).

## Decisions

### D1. The task table: ids the process held, with where their content was reported

`agent-events.ts` `parseEvent` gains one white-listed field, **`taskReport`**, read only from:

- a `PostToolUse` whose `tool_response.backgroundTaskId` is a string → `{ id, kind: 'shell', location:
  tool_response.backgroundOutputPath ?? null }` (a `Bash` call sent to the background, by the agent or by the user);
- a `PostToolUse` of the `Monitor` tool whose `tool_response.taskId` is a string → `{ id, kind: 'shell', location:
  null }`;
- a `PostToolUse` of the `Agent` tool whose `tool_response.isAsync === true` and `agentId` is a string → `{ id: agentId,
  kind: 'agent', location: <subagent path derived from this event's transcript_path> }`, where the derivation is
  `<transcript_path without .jsonl>/subagents/agent-<id>.jsonl` (the measured layout; the event's own transcript
  location is the one current when the subagent was launched, which is where its transcript goes, `/clear` included);
- a `SubagentStop` whose `agent_transcript_path` is a string → `{ id: agent_id, kind: 'agent', location:
  agent_transcript_path }` (the CLI's own statement; it replaces a derived one);
- any event carrying an `agent_id` not yet in the table → `{ id: agent_id, kind: 'agent', location: <derived from this
  event's transcript_path> }` (a subagent's own events carry the main session's transcript location, measured) — so a
  subagent the user sent to the background, which has no `isAsync` launch result, is located from its first own event;
  and, as a last resort, a kept `agent` task with no location gets one derived from the transcript location of the
  report whose list first holds it.

The tool-output directory a shell report names is also recorded per process as **the tasks directory** (the latest
one reported — a process has one, measured; a different one was never seen). An `Agent` report's `outputFile` is
**not** used as a location (it is a symlink, D3) but its directory counts as the tasks directory too. A `Monitor`
entry records **the tasks directory known when it is reported** (or, with none known then, takes the first one
reported after); the path `<that directory>/<id>.output` is built **only at watch time**, after the entry is found
held and its id passed the identifier pattern (D2). That is the only path ever built from an id, and nothing a device
sends is joined to anything (the spec's rule).

`agent-wait.ts` keeps, per session, a **task table** `Map<taskId, { kind, location, held }>`, folded in `foldDrain`:
reports set `kind`/`location` (a location the CLI states — `backgroundOutputPath`, `agent_transcript_path` — is never
replaced by a derived one; a stated one replaces a derived or an earlier stated one), and after the batch every id in
the kept background list with kind `agent` or `shell` gets `held: true` (creating the entry with no location if no
report came). The table is **reset where the kept background list is reset for a process end** (`forgetRequests`,
`clearWait`) **and when a new process is spawned for the session** (`ipc/terminal.ts`'s `spawned` sink, which a heal
also goes through — a heal returns before `sink.exit`, `terminal.ts` ~654, so `forgetRequests` does not run for it),
and nowhere else — not by `SessionStart` (start, resume or `/clear`), which is the measured point: after `/clear` the
earlier tasks run on and stay listed. At most 500 entries per session; past that the oldest entry that is
not currently in the kept list goes (a long session's many short background calls; an id the phone still shows is
never the one dropped).

**Only `held` entries are watchable**: an id the agent reported but never listed was never shown to a device, and an id
a device sends that the process never held is refused (`NO_TASK`). A held id without a location (an older CLI's shell,
a `Monitor` while no tasks directory is known) is `NO_TASK` too, and so is a subagent whose derived location is wrong
(the file is not there) until its first `SubagentStop` states the real one.

The locations are internal: they are never part of `BackgroundTask`, the session list, the renderer's IPC or any
device frame (the existing rule of `agent-event-bridge` for the transcript location, extended by name to these).

*Alternatives:* (a) **derive the location at watch time** from `<tmp>/claude-<uid>/<slug>/<current session id>/tasks/` —
rejected: measured wrong after `/clear` (the current id's directory does not hold the tasks) and after a worktree (the
slug is not the transcript's), and `<tmp>` depends on `CLAUDE_CODE_TMPDIR` / `TMPDIR` in the agent's environment. (b)
**read the location from the transcript's `toolUseResult`** — rejected: the follow is only running while someone views
the conversation, and the hook events are already drained for every running session (`session-hibernation`), so the
table fills whether or not anything is watched. (c) **only the current background list** (the hand-off's warning) —
rejected: a task leaves it as it finishes, exactly when "did it pass?" is asked.

### D2. `tasks.watch`: ids in, kind out; one per connection

`p`: `{ sessionId, taskId, afterUuid?, afterOffset? }` → `r`: `{ sessionId, taskId, kind: "agent"|"shell" }`. Checks, in
order: parameters (`sessionId`, `taskId` non-empty strings, `afterUuid` a string if present, `afterOffset` a
non-negative safe integer if present → else `BAD_PARAMS`); the session exists (else `NOT_FOUND`); it is an agent
session (a shell session → `NO_CONVERSATION`, running or not — the conversation watch's order, `followConversation`);
it has a running process (else `NOT_FOUND`); `taskId` matches
`^[A-Za-z0-9_-]{1,64}$` and its table entry is held, of kind `agent` or `shell`, with a location that passes D3 (else
`NO_TASK`). `afterUuid` is read only for an agent task and `afterOffset` only for a shell task; the other is ignored.

Watching again replaces the connection's task watch (the earlier one stops silently, as `conversation.watch` does) —
**but only once the new watch is accepted**: every check above runs first, so a refused watch leaves the earlier one
running ("refused without effect"; unlike `conversation.watch`, which stops first, `remote-protocol.ts` ~281).
The task watch is independent of the conversation watch: both may be held at once, and ending one never ends the
other. The first event of a watch may arrive **before** the answer (as a conversation's): the follow starts, then the
answer is sent.

The watch registers `remote:<connection>:task` with `setWatched` — counted as displayed by `HibernationTracker`
(any remote watch key) and **not** as looking: `HibernationTracker.conversationWatched` and `LookedAt.remoteWatched`
read only keys ending in `:conversation` (checked; a unit test pins it so a later "any remote watch" generalisation
turns red).

### D3. Checking a location before reading it — defence in depth, not a boundary

The locations come from event files under the desktop's `agent-events/` directory, which the session's own agent could
write (it has a shell). That agent can already put any file it can read into its conversation, which a device watches;
so a forged location grants the agent nothing new, and **this is not a security boundary**. What must hold is that a
**device** never names a location: the table is keyed by ids, a device's string is only ever compared with table keys,
and only a held entry's own id (from the agent's report, matching the pattern) is joined to a reported directory
(D1's `Monitor` rule). Still, cheap checks keep a forged or mistaken report from turning into a read of something odd
— or from hanging the main process:

- **a shell's output is read the non-blocking way `remote-sent-files` measured**: `stat` the location **itself** (not
  its `realpath` — `remote-sent-files` opens the resolved path, which would let a symlink through), then open that
  same path asynchronously with `READ_FLAGS` (`O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_NOCTTY`), and the descriptor's
  `fstat` must be the regular file that was `stat`ed (same `dev`/`ino`). Without `O_NONBLOCK` a location naming a FIFO
  blocks the open forever — a synchronous one would freeze the main process and every pty with it;
- a shell location must be absolute, its basename exactly `<taskId>.output` and its parent directory named `tasks`;
  a symlink — the subagent's `outputFile` shape — fails `O_NOFOLLOW`;
- an agent location must be absolute, its basename exactly `agent-<taskId>.jsonl` and its parent directory named
  `subagents`; its `realpath` must stay inside the `realpath` of that `subagents` directory, and it must be a regular
  file. These are checked **once, at watch time**; the reads after that are `TranscriptFollower`'s own (synchronous,
  unchanged — the session's conversation follow reads its agent-reported location the same way). A FIFO or device
  file reports size 0, so the follower never opens it (`planRead` → idle, `readRange` returns early when `to <= from`).

A location that fails a check is `NO_TASK` at watch time.

### D4. A subagent: the transcript follower with a sidechain projection

`TranscriptFollower` gains an option `sidechain: true`; `project()` gains an options argument. With it:

- `isSidechain: true` records are projected (they are dropped otherwise — the session's own follow is unchanged);
- every `user` entry — from a string `user` record and from a queued `attachment` (`queuedEntry`; subagent transcripts
  hold task-notification, coordinator and peer deliveries, measured) — is delivered with `meta: true`, whatever its
  fields say: no one types into a subagent's transcript, and its first user line (the subagent's prompt) is recorded
  with no `isMeta` (measured 760 of 762; the two others, forks, start with a copied call and result). `origin` is
  selected as today when present;
- result images are **not** listed (`resultImagesOf` keeps excluding sidechain records): `images.read` addresses the
  session's current conversation, so an `images` field here would name pictures no read can return. The phone shows
  no picture on a task screen and says where to see them (its D6);
- everything else — record and block white-lists, tool input selection, slash command and paste unwrapping — is the
  same code.

The follower is pointed once at the task's location (`relocate`), never relocated by wait snapshots (a subagent's
transcript does not move). It is polled on the session's wait ticks, as the conversation's follow is, so a missed
watcher event cannot freeze it. Its first update is the last 400 entries, replacing (`INITIAL_ATTACH_LIMIT`, the
conversation's bound); `afterUuid` is applied with the conversation's `resumeFrom` (only the events after the last
event carrying that uuid; an unknown uuid replaces). Events go out as **`tasks.update { sessionId, taskId, events,
truncated, reset }`** — `FollowUpdate` without `status`: a task that cannot be read is an ending (`gone`), not a status.
The follower as it is would **not** say so — `#pump` returns silently when the file's size cannot be read after the
first read, and reports "no content yet" when it cannot on the first — so the sidechain follower reports every case
(an `unavailable` update, no size on the first read — the file went between the watch's check and `relocate` —, and a
file gone after it attached) through a callback, which `remote-tasks.ts` turns into `gone`.

*Alternative:* a separate subagent projector — rejected: two projections of the same record format drift, and the
white-lists are the security-relevant part (`agent-transcript-stream`).

### D5. A shell: byte windows cut at UTF-8 boundaries

A pure module `task-output.ts` plans every read; `remote-tasks.ts` does the I/O. Positions are **byte offsets in the
file**; `data` is the UTF-8 decoding of the bytes `[offset, next)`.

- **Cut only at character boundaries.** A window's end is moved back over an incomplete trailing sequence (a lead byte
  whose continuation bytes are not all present); those bytes wait for the next read. A byte that cannot start or
  continue a valid sequence is decoded as U+FFFD and counted as one byte. So `next` is never inside a **valid**
  character (it may sit before a stray continuation byte of invalid output, which then decodes as U+FFFD), and the phone
  never derives a position from text.
- **Open** (no `afterOffset`): start at `max(0, size − 64 KiB)`; if not 0, move forward to just after the next `\n` in
  that window **that has bytes after it**, or — with none (one long line, a progress bar drawn with `\r`, or the
  window's only `\n` at the very end) — to the next character boundary; `truncated: true` when the start is not 0.
- **Resume** (`afterOffset`): if `afterOffset > size` or `size − afterOffset > 64 KiB`: answer as an **open** with
  `reset: true`. Otherwise read from `afterOffset`, `reset: false`, `truncated: false`. A position the desktop did not
  send (a client bug) is not detected: at worst it decodes a partial character as U+FFFD. An inode change cannot be
  seen across a reconnect (the desktop keeps nothing per device), so only the size tests apply there.
- **Each event holds at most 64 KiB of the file's bytes**. Its JSON is at most 6 × that (a control byte is escaped as
  `\u00XX`), 384 KiB — under the 1 MiB frame cap. A backlog larger than that is sent as several events in order.
- **The first event of a watch is always sent**, even with no new bytes (`offset == next`, `data: ""`), so the phone
  knows where it stands.
- **While watching**: the file is followed by a watcher (`createWatcher`) and polled on the session's wait ticks. A
  smaller size, or another inode, sends an open with `reset: true` (the phone replaces what it holds). The file
  disappearing, or failing to open, ends the watch `gone`.

`tasks.output { sessionId, taskId, offset, next, data, truncated, reset }`.

Escape sequences and carriage returns are passed through unchanged; the phone strips and folds them (its D5). The
desktop does not rewrite a command's output.

### D6. Endings

`tasks.ended { sessionId, taskId, reason }`:

- `"exited"` / `"hibernated"` / `"closed"` — the session's process ended (`sessionEnded`, the conversation's reasons and
  path);
- `"window"` — the window's interface went away (`windowGone`), as the conversation's;
- `"gone"` — the content went away or became unreadable while watched.

**A task that finishes does not end its watch** — its last lines (`[exited with code N]`) and a subagent's final report
are the point of looking. A subagent that pauses, and resumes, keeps writing the same transcript; the watch follows it.

**A restart after a failed resume** (the desktop restarts the agent on its own): the conversation watch continues
(`remote-protocol`), and so does a task watch — it already holds its file. The new process's table starts empty (D1's
reset on spawn), so a later `tasks.watch` of that id (a resume after a reconnect) is `NO_TASK`. Accepted: rare, and the
phone keeps what it holds and says it can no longer be read.

**After `"window"`** the session's process is gone too (a reload kills the ptys, a close ends them), so watching again
is `NOT_FOUND` or, once the session runs again, `NO_TASK`.

An ended watch withdraws its `setWatched` key, as `stopConversation` does.

### D7. The protocol document

`docs/remote-protocol.md` §5 gains `tasks.watch` and `tasks.unwatch`, with the events, the start and resume rules, the
`kind` answer, "events may arrive before the answer", "a finished task keeps its watch", and that a task's user entries
are all marked `meta: true` and carry no `images`. §3 gains `NO_TASK`. §9 gains a client obligation: show a task's
output and a subagent's text as plain text (they are the agent's and its commands'), and never derive a position from
text length. §5's opening paragraph names the new read: content of a background task the session's process held,
addressed by its id. Version stays 1.

Differences from the proposal the phone was written against (to send to the phone's session once the document is
final): the desktop marks every task user entry `meta: true` itself; task entries carry no `images`; the first event
is always sent; a resume whose `afterOffset` is past the end is answered as an open with `reset`; a `Monitor` task
opens only once the process reported a tasks directory, an older CLI's (< 2.1.334) shell not at all, and a subagent the
user sent to the background possibly only after its first stop (`NO_TASK` until then); a task watch survives a
restart after a failed resume, but a re-watch after one is `NO_TASK`; after `tasks.ended` `"window"` a re-watch is
`NOT_FOUND` or `NO_TASK`; a shell session answers `NO_CONVERSATION` even when not running. None changes a name or a
field.

## Risks / Trade-offs

- **The CLI layout and the hook fields are undocumented** → the locations come from what the CLI itself reports
  (`backgroundOutputPath`, `agent_transcript_path`), with one derivation (a subagent's path from its launch event,
  replaced by the CLI's own statement at its first stop) and one inference (a `Monitor` task's directory). A CLI that
  moves them makes the task `NO_TASK`, which the phone states. `docs/lessons/transcript.md` lists what to re-measure on
  an upgrade.
- **A subagent watched before its first stop uses a derived path.** If the derivation is wrong, the file is absent →
  `NO_TASK` (D3 requires a regular file), never another file.
- **Forged locations** → D3; the agent already has the power a forged location would give.
- **Long-running output** → 64 KiB on open and on a far resume; 64 KiB per event; the follower reads only appended
  bytes.
- **Memory**: one table per running agent session, ≤ 500 small entries; one task watch per connection (≤ 16).
- **The background list is the agent's last report** — a task started in the current turn cannot be opened until it
  is listed. Accepted (the phone's change says so); making the list fresher is `remote-background-tasks`' matter.

## Migration Plan

Additive: a new operation listed in `hello`'s `operations`; an older phone never calls it, and the phone hides the
control against an older desktop. Rollback is removing the two operations and the table.

## Open Questions

None blocking. Whether a `Monitor` task should also be locatable before any other report (from a derived directory)
is left for a measured need.
