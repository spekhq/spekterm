## Context

`pty-input.ts` classes every keystroke as moving (arrows, Tab, ASCII letters, Space) or deciding (all else).
`blockOf` in `remote-answer.ts` states `decisive` when a deciding key came after the request's tool call started, and
`writeAnswer` repeats the check before every key. `remote-answer-despite-typed` D4 made it a block no override lifts:
after the desktop allowed a command, a device's Esc interrupted it, and its `1` stayed in the agent's input box.

That argument needs "the prompt may be gone, and nothing says so". `docs/lessons/transcript.md` records that a dismissed
prompt reports no **event**. It does leave a **record**, which had not been looked at.

## Goals / Non-Goals

**Goals:**

- A stray key on the desktop no longer locks a device out of a question that is still open.
- The device's answer lands on the questions it names wherever that can be made to happen.
- The shipped Android app benefits without an update.

**Non-Goals:**

- Permission prompts (D2).
- Closing a request the desktop user dismissed. The record would allow it, but a plan rejected **with feedback** leaves
  the same error result while the agent's turn goes on, so "dismissed → ready" would be wrong there. The known blind
  spot stays, and such a prompt stays `decisive`, as today.
- A subagent's request, whose record is another file.
- Undoing options toggled on the desktop (D4).
- A prompt with one several-choice question and nothing else. See "Found on the way".
- Adding keys to the moving class. For questions and plans it no longer matters; for permission prompts it needs its
  own measurements.

## Measurements (CLI 2.1.358, 2026-12-28)

A real `claude` (Haiku) in tmux, 130×45, `--setting-sources project`, `default` or `plan` mode, hooks logging payloads
with their time. Keys 250–300 ms apart. Each row was run once or twice; the reviewer reproduced several with a harness of
its own. The harness is not part of the change.

**What the conversation record says** (times after the key; "result" = the `tool_result` line of that call):

| Prompt, desktop did | Record | Event |
|---|---|---|
| any question or plan, untouched | the call's `tool_use` line, no result | — |
| one question: `1` or Enter | result at 0.05–0.06 s | `PostToolUse` at 0.05 s |
| one question: Esc | error result at 0.06 s | none |
| one question: `4`, text, Esc | error result | none |
| one question: Ctrl+D twice | error result | none |
| two questions: `1` `1`, then `2` ("Cancel") or Esc on the review | error result | none |
| two questions: `1`; `1` `2` (on the review) | no result; the prompt is open | none |
| plan: `2` | result at 0.10 s | `PostToolUse` at 0.09 s |
| plan: Esc | error result at 0.10 s | none |
| plan: `3`, text, Enter | error result, **and the turn goes on** | `Stop` later |
| question: Ctrl+C once, PageUp/PageDown, Home/End, `?`, a Chinese character, Backspace, Shift+Tab, Ctrl+A/E/L/P/N/U/K/W, a paste, Ctrl+G | no result; the prompt is open (text goes to the "Type something else" row) | none |
| question: Ctrl+O (transcript view) | no result; the prompt is open behind the view, a digit does nothing | none |
| Bash permission: `1`, a command of 8 s | **no result while it runs** | none |
| Bash permission: Esc | error result at 0.06 s | none |

Two questions in parallel calls: Esc on the first ended both; answering the first left the second open, and the record
agreed each time. A question in one batch with a Bash call showed the same.

After a dismissal, a device's `2` stayed in the agent's input box, unsent.

**Where a device's keys land after the desktop typed:**

| State the desktop left | Keys | Result |
|---|---|---|
| two questions, `1` answered the first | Left, then `2` `3` `1` | `Banana` / `Blue` (right) |
| two questions, both answered, on the review | Left Left, `3` `3` `1` | right |
| second question, cursor on the text row, empty or `hi` | Left (any number) | nothing: Left does not leave a text row |
| the same | End Up, Left, End Up, Left, End Up, then `2` `3` `1` | right; `hi` went along as a note |
| one question, `x` in the text row | the homing keys, `2` | right, with the note `x` |
| first question answered with free text `kiwi` | the homing keys, `2` `3` `1` | right, with the note `kiwi` |
| three questions on the review; four questions, text row of the third | the homing keys, digits, `1` | right |
| untouched, one and two questions | the homing keys, digits | right |
| single-choice then several-choice, `Red` toggled, on the review | Left Left, `2` `1` `3` Tab `1` | **submitted `Blue` instead of `Red, Blue`**: the digit untoggled `Red` |
| several-choice then single-choice, on the review with `Apple` toggled | Left Left, `2` Tab `3` `1` | **submitted `Apple, Banana`** |
| several-choice first, cursor on its Next row | Left Left | moved to its text row; the digits became text, nothing submitted |
| the transcript view open (question, plan, Bash permission) | Esc | **closed the view; the prompt stayed open** |
| the transcript view opened before the question appeared | Esc, then `hello there` Enter | **recorded as the question's answer** |
| plan, `3` (the feedback row) | `2` | became text there, nothing approved |
| plan, `3` and `hi` | End Up, `2` | approved, asking before edits; `hi` was then sent as a message |
| plan, untouched | End Up, `2` | right |

Why End, then Up: End puts the cursor on the last row (the text row) from any option, and leaves it there when it already
is. Up from the text row goes to the last option. Up alone wraps from the first option to the text row, Home does not
leave a text row, and Left works only from an option. The raw bytes `ESC [ F`, `ESC [ A`, `ESC [ D` were used in the
two-, three-, and four-question rows. In a **several-choice** question End does nothing, so End, Up can reach the text
row there.

Not measured: a session under heavy load (how late a result line can be), a mouse click on a prompt, the external editor
opened by Ctrl+G on a text row, a resumed agent (Ctrl+Z), questions of a subagent.

## Decisions

### D1. The conversation record clears a deciding key

A deciding key at time K is **cleared** for a request when all hold:

- the request is a question or a plan approval of the agent itself (`agentId === null`), with a known `toolUseId`;
- a read of the session's current conversation record that started at least `SETTLE_MS` (1000) after K finds the line
  with that call's `tool_use` **and** no `tool_result` for it;
- no later deciding key was typed (its own check is then due).

The `tool_use` line is the positive control. A wrong or stale path (after `/clear`), an unreadable file or a format
change finds neither line, and "no result" would then mean nothing. Without the control, every such failure would
unlock the prompt.

1000 ms is ten times the slowest result measured. A result later than that is a window in which the prompt is offered
although it was answered. For an answered prompt the `PostToolUse` event also closes the request, and the check before
every key reads events first. For a dismissed one, a digit stays unsent in the input box and Esc reaches an idle agent.

*Alternatives*: **let `despiteTyped` lift `decisive` for questions with no evidence** (the handoff's first direction).
Rejected: it needs an app update, and an Esc after the desktop answered interrupts the working agent. **Classify more
keys as moving.** Rejected as the main fix: the likeliest stray keys, a digit and Enter, really are deciding.

### D2. Questions and plans, not permission prompts

A question's or plan's call ends when its prompt does, so "no result" means "still open". A permission prompt's call ends
when the tool does: a running command and an open prompt look the same in the record. Permission prompts keep D4 of
`remote-answer-despite-typed` as it is. Plans are included because the same evidence was measured for them, and the rule
is the same code.

### D3. A cleared key is stated as `typed`, with no new value

`blockOf` treats a cleared deciding key as ordinary typing: `typed` when nothing else blocks. The shipped app offers
exactly that value, warns ("the answer may land as chosen, have no effect, or record a different answer"), confirms, and
sends `despiteTyped`. Every word stays true for a cleared key. A new value would be a hard block to that app (the
protocol tells clients to treat unknown values so).

The meaning of `typed` widens from "only moving keys" to "keys were typed, and the prompt is known not to have been
answered or dismissed by them". A client never needed the narrower one.

`decisive` becomes transitional for these prompts: a client sees it for about a second, then `typed`, or it stays when
the prompt is gone. The change is pushed (`pokeWait`), as every reason change is.

### D4. An answer despite typing starts by returning to the first question

When a question is answered with `despiteTyped` and a key was typed since the call started, the plan is prefixed:

- **every question single-choice** (N questions): N > 1: (End, Up, Left) × N, then End, Up. N = 1: End, Up. The cursor
  is then on a listed option of the first question, from every state measured.
- **any several-choice question**, N > 1: Left × N. It returns to the first question when the cursor is on an option or
  the review, and does nothing from a text row (the answer then does not take, as today). N = 1: nothing.

Left N times covers the review tab, one past the last question. Left on the first question does nothing.

A **plan approval** (`approve`, `approve-auto`) of a plan with text gets End, Up under the same condition: a stray `3`
leaves the cursor on the feedback row, where the approving digit is text. The prompt without plan text has no such row and
was not measured, so it gets none. Text left in the feedback row is sent to the agent as a message after the approval.

The prefix is written as the answer's own keys, 250 ms apart, each with the full check, and never holds Enter. The longest
plan is four several-choice questions with all eight options chosen: 37 keys today, 41 with the prefix, about 10 s plus
up to 3 s of confirmation, within the app's 30 s limit for an answer. Without earlier typing, or without the flag, the keys are exactly today's.

A several-choice option toggled on the desktop inverts the device's digit and submits a wrong choice. The desktop cannot
see toggles. It is offered all the same, because the user is warned and asked, and `mismatch` reports the difference.
This was already reachable: Space, a moving key, toggles an option in this CLI version.

Text the desktop left in a text row is sent along as a note to that question. The recorded answer is still the option's
label, so the outcome is `confirmed`. The protocol document says so.

### D5. A denial closes the request unless the record says the prompt is still open

`writeAnswer` calls `dismiss` right after Esc, which makes the wait state ready and lets a reply through. With the
transcript view open, Esc closes only the view. Measured with the view opened **before** the question appeared: one Esc,
the question still open, and then `hello there` with Enter was recorded as its answer. No key came after the request
started, so no keystroke rule can see this case, and the device got no warning. It is an existing defect.

So after the Esc of **every** denial of the agent's own request, permission prompts included, the desktop reads the record:

- a result for the call → dismiss, as today (measured at 0.06–0.10 s for questions, plans and Bash);
- the call and no result, for 3 s → do not dismiss. The request's answered mark is removed **and the followers are poked**
  (no event would tell the phone, which would stay on `answered`), so the device may try again; the outcome is `partial`;
- a key typed on the desktop after the Esc (`keystrokeSeq`) → a result may be that key's: Esc closed the view, and the user
  then answered, or rejected a plan with feedback while the turn goes on. The request is left to the agent's events, with
  the mark removed, and the outcome is `partial`;
- no record or no such call → dismiss at once, as today. Refusing on missing evidence would leave a denied prompt open.

A subagent's request is dismissed as today: its record is another file. Here a missing result does mean "open" for a
permission prompt too: a device's denial is only written while no deciding key could have allowed the tool.

`partial` and not `sent`: the shipped app reads a denial's `sent` as done and stops offering the prompt, so the user
would believe it was denied. It shows `partial` as a warning and offers the prompt again.

### D6. One module owns the check, driven by keystrokes and batches

`src/main/prompt-record.ts` holds, per session, the request id and the deciding key's time last checked and the time
cleared. `consider(sessionId)` is called from `observeWaits` alone: a key typed into an open prompt already pokes the wait
state, which reaches the observers, and a key can come before the drain (400 ms) that reports its request. It does nothing unless the first open request is eligible, a deciding key
follows its start, and that pair was not checked. Then it sets one timer for K + `SETTLE_MS`. At the timer it reads again
which request and key are current, scans, stores the result, and pokes. "Open" and "ended" settle a pair. "Unknown" (the
file cannot be read, or the call's line is not there yet) does not: it is read again every 2 s, five times at most, while
the same pair is current. One failed read would otherwise bring the original lock back.

A process end does not publish through `observeWaits`, so the module's state is dropped from `onSessionEnded`.

The scan is a `TranscriptLineIndex` whose needle is the call's id, one per request, dropped with it. It reads a large
record once per request that got a deciding key, asynchronously in 1 MB blocks. The path is the one `files.read` uses
(`lastTranscriptPathOf`, else the computed one), shared rather than copied. No path or content leaves the module.

`blockOf`, `promptView` and `writeAnswer` take the cleared time as an argument and stay pure or injected. `writeAnswer`
reads it again before every key. A deciding key typed during the answer is newer than the cleared time and newer than
the baseline, so it withholds the rest as today.

## Found on the way

**A prompt with one several-choice question cannot be answered from a device at all in CLI 2.1.358**, typed into or not:
Tab now stops on a Submit row that takes only Enter, and the plan's last `1` toggles the first option instead. Nothing is
submitted. It needs Enter in a device's answer, which the spec forbids, so it is a decision of its own and not part of
this change.

## Risks / Trade-offs

- [A result written later than 1 s after a dismissal] → The homing keys would reach the agent's input box: Up recalls an
  earlier prompt and the digits join it. Nothing submits it, but the next reply from the device would carry it.

- [The CLI writes the result later, or stops writing one for dismissed prompts] → A dismissed prompt would be offered
  after 1 s; what follows is an unsent digit or an Esc to an idle agent. Recorded in `docs/lessons/transcript.md` under
  the re-measure rule.
- [An `answer` or `approve` sent while the transcript view is open] → The view swallows the keys, the outcome is `sent`, and
  the prompt stays `answered` until the desktop ends it. Only denials are given back: after an answer the prompt may be half
  filled in. When the view was opened before the prompt appeared, the shipped app shows no warning. Known limitation.
- [The prompt is answered with the mouse] → Not a keystroke, so not `decisive` today either. Unchanged.
- [A wrong several-choice answer is submitted (D4)] → Warned before, `mismatch` after.
- [The rows were run once each] → The rule rests on the record rows, which agree across ten dismissals and answers of
  both kinds; homing was run in eight states.
- [The probe's stub agent has no real prompt] → The probe proves the reason, the bytes and the timing. That the keys land
  right rests on the measurements, re-run on a CLI upgrade.

## Migration Plan

None. Rollback is reverting the change; clients see `decisive` again.
