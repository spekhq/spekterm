## 1. Where a task's content is (main process)

- [x] 1.1 `src/main/agent-events.ts`: `AgentEvent.taskReport` (design D1) — white-listed from a `PostToolUse` with
      `tool_response.backgroundTaskId` (+ `backgroundOutputPath`), a `Monitor` `PostToolUse` (`tool_response.taskId`),
      an `Agent` `PostToolUse` with `isAsync === true` and `agentId` (location derived from the event's
      `transcript_path`), a `SubagentStop`'s `agent_transcript_path`, and any event's `agent_id` (location derived from
      its `transcript_path`); also the reported tasks directory (from a shell path or an `Agent` `outputFile`).
      `DrainResult` carries the batch's reports and the reporting event's transcript location. Update `parseEvent`'s
      path comment to name these as the internal locations kept besides the transcript's
- [x] 1.2 `agent-events.test.ts`: each report shape (fixtures copied from the measured payloads, paths rewritten to
      `/home/me/...`), including a user-backgrounded `Bash` (`backgroundedByUser`) and a subagent's own event; a
      `PostToolUse` of a foreground `Bash` and a synchronous `Agent` yields no shell/agent launch report; a non-string
      field yields none; no report field appears in `BackgroundTask`
- [x] 1.3 `src/main/agent-wait.ts`: the per-session task table (D1) — folded in `foldDrain` (reports, a derived
      location for an `agent_id` first seen, then `held` for kept tasks of kind `agent`/`shell`, and the last-resort
      location from the listing report's transcript location; a stated location never replaced by a derived one), the
      process tasks directory (the latest reported), a `Monitor` entry recording the tasks directory known at report time
      or completed by the next one (its path built only by `heldTaskOf`, after the held and pattern checks), the
      500-entry bound that never drops a kept task; reset in
      `forgetRequests`, `clearWait` and a new reset called from `ipc/terminal.ts`'s `spawned` sink (a heal goes through
      it, not through `exit`); export `heldTaskOf(sessionId, taskId)` → `{ kind, location } | null`
- [x] 1.4 `agent-wait.test.ts`: a report then a `Stop` listing it → held with its location; a later `Stop` without it →
      still held; a `SessionStart` (`source: clear`) between → unchanged; a `SubagentStop` path replaces a derived one;
      a subagent listed with only its own events → located from them, and with none → from the listing; a `Monitor`
      before and after the tasks directory is known; an id reported but never listed → not held; the bound;
      `forgetRequests` / `clearWait` / the spawn reset → empty; a derived location does not replace a stated one. Controls:
      reset the table on `SessionStart` (the `/clear` assertion turns red); make the spawn reset a no-op (its assertion
      turns red). `terminal.test.ts`'s heal test: assert a heal calls `sink.spawned` again (the wiring from `spawned` to
      the reset itself is checked by reading — no automatic carrier; say so in 4.4's row)

## 2. Reading a task's content

- [x] 2.1 `src/main/transcript-follow.ts`: `project(raw, { sidechain })` (D4) — sidechain records projected, every
      `user` entry (string record and `queuedEntry`) `meta: true`, `resultImagesOf` unchanged (no `images`); update the
      "subagents are not here" comment to say where they are presented. `transcript-follow-service.ts`: a `sidechain`
      follower option passed to `project` (as `(r) => project(r, opts)` — not `flatMap(project)`, which would pass the
      index), and a callback for "unreadable" (an `unavailable` update, no size on the first read, or a size that cannot
      be read after attaching)
- [x] 2.2 `transcript-follow.test.ts` / `transcript-follow-service.test.ts`: the default projection still drops a
      sidechain record; with the option, an assistant text, a tool call with its selected input and a tool result are
      delivered; a plain user prompt and a queued task notification are `meta: true`; a result with an image names
      none; a removed file after attaching calls the unreadable callback. Control: drop the option's `meta` override
      (the prompt assertion turns red)
- [x] 2.3 New `src/main/task-output.ts` (pure, D5): the open start (last 64 KiB, line start with bytes after it, else a
      character boundary), the resume decision (past the end or > 64 KiB behind → open), `cutAtBoundary(chunk)` (end
      moved back over an incomplete sequence), `decode(chunk)` (invalid bytes → U+FFFD, positions unchanged), 64 KiB
      windows, the "replaced or shrank" decision
- [x] 2.4 `task-output.test.ts`: a multi-byte character split across two reads arrives whole; invalid bytes keep
      positions (`next` − `offset` = bytes read), a stray continuation byte included; open over 300 KiB starts at a line
      start within the last 64 KiB with `truncated`; open with no line end, and with the window's only `\n` at the end,
      starts at a boundary and is not empty; resume past the end and more than 64 KiB behind → open with `reset`; a
      resume within bounds → no reset; a backlog over 64 KiB is cut into events of at most 64 KiB; `\r` and escapes pass
      through
- [x] 2.5 New `src/main/remote-tasks.ts` (D3, D5, D6): locate and check (`^[A-Za-z0-9_-]{1,64}$`; shell basename
      `<id>.output` under `tasks`; agent basename `agent-<id>.jsonl` under `subagents`, `realpath` containment, regular file — checked once at watch time, then read by the follower); a shell's
      output read the non-blocking way (`stat` the location itself — not its `realpath` —, async open of that path with
      `READ_FLAGS`, `O_NONBLOCK` included, `fstat` the same regular file); follow a shell file (watcher via `createWatcher`, poll on the session's wait ticks,
      inode and size checks, first event always sent, `gone` on disappearance); follow a subagent transcript with the
      sidechain follower and `resumeFrom`, its unreadable callback → `gone`
- [x] 2.6 `remote-tasks.test.ts` (temp directories): a symlinked `.output` is refused; a FIFO named `<id>.output` is
      refused without blocking; a wrong basename or parent is refused; an agent path whose `realpath` leaves `subagents`
      is refused; appended bytes arrive in order; truncation and replacement send an open with `reset`; a removed shell
      file and a removed subagent transcript each end `gone`; a subagent follow resumes after a uuid

## 3. The protocol operation

- [x] 3.1 `src/main/remote-frames.ts`: `NO_TASK` in `ERROR_CODES`
- [x] 3.2 `src/main/remote-protocol.ts`: `tasks.watch` / `tasks.unwatch` (D2) — parameter checks, `RemoteHost.watchTask`,
      **all checks before the earlier task watch is replaced**, per-connection `task` state, `setWatched('remote:<id>:task',
      …)`, `tasks.ended` from `sessionEnded` and `windowGone` and from the follow (`gone`), disposal; the conversation
      watch untouched. `src/main/remote-host.ts`: `watchTask` in D2's order (`NOT_FOUND` no session, `NO_CONVERSATION` a
      shell session running or not, `NOT_FOUND` no process, `NO_TASK`), answering the kind
- [x] 3.3 `remote-protocol.test.ts` / `remote-host.test.ts`: each error, `kind: monitor` and `kind: other` → `NO_TASK`,
      a dormant shell session → `NO_CONVERSATION`; the answer's `kind`; an event before the answer is delivered;
      watching a second task stops the first without an `ended`; a refused watch leaves the earlier one running;
      unwatching the task leaves the conversation watch; `sessionEnded` ends the task watch with its reason and
      withdraws the watch key; `windowGone` → `window`; a heal does not end it, and a re-watch after it is `NO_TASK`
- [x] 3.4 `hibernation.test.ts` / `looked-at.test.ts`: a `:task` key counts as displayed, is not `conversationWatched`
      (so `isLookedAt` is false), and starting it does not call `onLooked`. Two controls, each turning its own
      assertion red: `remoteWatched` accepting any key; `conversationWatched` accepting any remote key

## 4. Acceptance

- [x] 4.1 `scripts/probe-remote.mjs`, a new section driven by fired hook events and fixture files (no real agent):
      `hello.operations` includes `tasks.watch` and `tasks.unwatch`; a `PostToolUse` reporting a background shell whose
      `backgroundOutputPath` is a fixture `tasks/<id>.output`, a `Stop` listing it; the phone stand-in watches it →
      `kind: shell`, the first `tasks.output`; appending a line arrives with `offset` = the previous `next`; a character
      split across two appends arrives whole; a `Stop` with `[]` → no `tasks.ended`, and the `[exited with code 0]` line
      arrives; a reconnect resumes with `afterOffset` after the task finished; in the same `tasks/` directory, an
      `<id>.output` whose id was never reported nor listed, and one reported but never listed → both `NO_TASK`; a task
      listed with kind `monitor` → `NO_TASK`; a symlinked output → `NO_TASK`; a subagent: an `Agent` `PostToolUse`
      (`isAsync`) and a `SubagentStop` with `agent_transcript_path` to a fixture transcript of sidechain lines → its
      entries, the prompt `meta: true`; S's conversation watch does not receive them; a `SessionStart` with `source:
      clear` and a new `transcript_path` → the shell still opens
- [x] 4.2 Same section: S waiting (`seen: false`), the device starts watching only a task → S still `seen: false`; a turn
      end while only the task watch is held → `seen: false`; with a short hibernation threshold S stays running while
      the task is watched and hibernates after `tasks.unwatch`; hibernating S ends the task watch `hibernated`; removing
      the output file ends it `gone`
- [x] 4.3 Controls for 4.1/4.2, each naming the assertion that turns red, recorded in the section's comment: serve
      watches from the kept list only ("finished task still opens"); serve any reported id ("reported but never listed");
      locate every id as `<tasks directory>/<id>.output` ("never reported nor listed"); `remoteWatched` accepting the
      `:task` key ("starts watching only a task"); `conversationWatched` accepting it ("turn end while only the task
      watch"); drop the boundary cut ("split character")
- [x] 4.4 `scripts/scenario-coverage.test.mjs`: register `remote-background-task-detail` in `COVERED_CHANGES` and add one
      row per new scenario of the deltas (carrier, `greenIfAbsent`, mutation), each checked against the assertion it
      names; re-check that the MODIFIED requirements' existing rows still discriminate. The "desktop restarts the agent"
      half of the table-reset scenario: carrier = 1.4's unit assertion plus the heal test, with the `spawned` → reset
      wiring marked as read, not machine-checked
- [x] 4.5 `npm run typecheck`, `npm run lint`, `npm test`, `npm run probe:remote`

## 5. Documents

- [x] 5.1 `docs/remote-protocol.md`: §5 `tasks.watch` / `tasks.unwatch` and the three events (D7), §5's opening
      paragraph (the reads a device makes now include a held background task's content, by id), §3 `NO_TASK`, §9 the
      client obligation; `scripts/remote-protocol-doc.test.mjs` passes
- [x] 5.2 `docs/lessons/transcript.md`, "Background tasks": the measured layout and hook fields of the design's Context
      table (CLI 2.1.339), what `/clear`, resume and a worktree do, the "still to measure" line's `/clear` half answered
      (`/clear` does not stop background tasks; whether `pending` appears stays open), and what to re-measure on a CLI
      upgrade
- [x] 5.3 Website, `site/src/content/docs/docs/using/remote-access.md` and its `zh-tw` page: "What a paired phone can
      do" — the files the phone can read now include a background task's output or transcript; "Background work" —
      opening a background subagent or shell from the phone, that it follows live, keeps a finished task readable while
      the session runs, and does not mark the session as seen; the site build passes
- [x] 5.4 CLAUDE.md's remote access paragraph: rewrite the "A device reads a file only as one an agent's `SendUserFile`
      call lists" rule to include a held background task's content (addressed by ids the process held, locations from
      the agent's own reports), and state that a task watch is not looking but is in use
