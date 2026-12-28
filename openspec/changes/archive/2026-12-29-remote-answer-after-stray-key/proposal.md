## Why

One stray key on the desktop locks a phone out of an agent's question for good. A digit, Enter, Esc, a Chinese
character or any key not measured counts as **deciding**, because it may have answered or dismissed the prompt, and
`blockedBy: "decisive"` is a block no override lifts. The maintainer hit it on a two-question prompt that stayed open
for five hours: the phone showed it read-only although nothing had been answered on the computer.

The block exists because the desktop could not tell whether the prompt was still there. For a question and a plan
approval it can: the agent writes the call's result to its conversation record as soon as the prompt is answered **or
dismissed** (measured, CLI 2.1.358: 0.05–0.10 s after the key). A record that holds the call and no result a second
after the key means the prompt is still open.

## What Changes

- For a **question** or a **plan approval** of the agent itself, a deciding key stops being a hard block once the
  conversation record shows the prompt survived it: one second after the key, the record holds the call and no result.
  The prompt is then stated as `blockedBy: "typed"`, the existing reason a client may override after warning its user.
  Within that second, or when the record shows a result or cannot be read, it stays `decisive`.
- **Permission prompts keep the hard block.** An allowed command has no result until it ends, so a record without one
  does not mean the prompt is open. The case the block was built for (a phone's Esc interrupting a command the desktop
  just allowed) is untouched.
- An answer to a question sent despite earlier typing **first returns to the first question**, so a digit that answered
  question 1 on the desktop no longer shifts the phone's choices onto the wrong questions. For prompts of single-choice
  questions this lands right from every cursor position measured, text rows included. With a several-choice question
  it only switches back to the first question: options toggled on the desktop stay toggled, and the outcome is
  `mismatch` when the recorded answer differs.
- An approval of a plan sent despite earlier typing first moves the cursor off the plan's feedback row, where a stray `3`
  leaves it and the approval would become text.
- A denial closes the request only when the record does not contradict it. Esc can close a screen opened over the prompt
  (measured: the transcript view, also one opened before the prompt appeared) and leave the prompt open; today the desktop
  then reads ready, and a reply's text and Enter **answer the prompt** (measured). Such a denial is now reported `partial`
  and the prompt can be answered again.
- **No protocol field, value or parameter is added** (`partial` gains the meaning above; the app already shows it as a
  warning and offers the prompt again). The shipped Android app already offers a `typed` prompt with a
  warning and a confirmation, so it gains this without an update.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `remote-protocol`: when a deciding keystroke stops blocking a device's answer, the keys an answer despite earlier
  typing starts with, and when a denial closes the request.
- `agent-event-bridge`: a denial written for a device closes the request unless the agent's record shows its prompt still open.

## Impact

- `src/main/remote-answer.ts` (`blockOf`, `promptView`, `planKeys`, `writeAnswer`), `src/main/remote-host.ts`,
  `src/main/agent-wait.ts` (a request can be marked unanswered again), `src/main/index.ts` (wiring), a new `src/main/prompt-record.ts` (reads the record through `TranscriptLineIndex`).
  No network, no new dependency, no terminal-screen reading.
- Tests: `prompt-record.test.ts`, `remote-answer.test.ts`, `remote-host.test.ts`, `scripts/remote-protocol-doc.test.mjs`,
  `scripts/scenario-coverage.test.mjs`, the prompt section of `scripts/probe-remote.mjs`.
- Docs: `docs/remote-protocol.md`, `docs/lessons/transcript.md`, the website's remote access page in both languages,
  `CLAUDE.md`.
- The Android app is not changed here. It gets a handoff once this ships: no required work, wording suggestions only.
