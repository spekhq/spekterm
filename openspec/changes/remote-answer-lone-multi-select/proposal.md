## Why

A phone cannot answer a prompt that is one several-choice question, touched or not. In Claude Code 2.1.358 such a
question has its own Submit row, which only Enter presses. The desktop still writes the older plan (the option digits,
Tab, `1`): the last `1` toggles the first option, nothing is submitted, and the phone shows the prompt as answered.

## What Changes

- An answer to a prompt of exactly one several-choice question ends with **Enter on its Submit row** instead of `1`:
  keys that put the cursor on a listed option, the option digits, Tab, Enter.
- This is the only answer that may hold the submit key, only as its last key, and **only while the agent's conversation
  record says at that moment that the prompt is open**. If the prompt is gone, the same keys would recall an earlier prompt
  and send it again with the digits (measured). So the record is read before every key of this answer. A prompt whose record cannot be read is refused before the first key.
- It always starts with Left, Tab, Up, Up, typed into or not: a mouse click moves the cursor too, and is not a keystroke.
- When every key was written and the record still shows the prompt open, the outcome is `partial`, not `sent`.
- No protocol field, value or parameter changes. The shipped Android app already offers this prompt.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `remote-protocol`: the one answer that ends with the submit key, and when that key may be written.

## Impact

- `src/main/remote-answer.ts` (`planKeys`, `writeAnswer`), `src/main/prompt-record.ts` (an open prompt's
  record keeps its place, so each read covers only what was appended).
- Tests: `remote-answer.test.ts`, `remote-host.test.ts`, `scripts/probe-remote.mjs`, `scripts/scenario-coverage.test.mjs`,
  `scripts/remote-protocol-doc.test.mjs`.
- Docs: `docs/remote-protocol.md`, `docs/lessons/transcript.md`, the website's remote access page in both languages,
  `CLAUDE.md`.
