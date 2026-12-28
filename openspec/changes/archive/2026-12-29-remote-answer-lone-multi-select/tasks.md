## 1. The answer

- [x] 1.1 `planKeys` in `src/main/remote-answer.ts`: a prompt of exactly one several-choice question gets Left, Tab, Up, Up, the digits, Tab, Enter, typed into or not; every other plan is unchanged and holds no Enter; `homingKeys` stays empty for it (design D1)
- [x] 1.2 `prompt-record.ts`: `consider` keeps a request's record index while that request is open and drops it when it closes (design D2)
- [x] 1.3 `writeAnswer`, when the plan ends with Enter: checks → read → refresh and checks → first key, with `ended` → `PROMPT_GONE` and `unknown`, a subagent's request or one without a call id → `NOT_ANSWERABLE`, nothing written and not marked answered; the same read, refresh and checks before **every** later key, else `partial` with the rest unwritten; nothing awaited between the last check and a write (design D2, D3)
- [x] 1.4 With no recorded answer within `CONFIRM_MS`, one more read: `open` → `partial`, the answered mark kept (design D4)
- [x] 1.5 Header comment of `remote-answer.ts`: the one plan with Enter, and why the record is read before it
- [x] 1.6 Unit tests. `remote-answer.test.ts`: the existing "none contains Enter" test changes for this one plan and still holds for all others; the exact keys; `confirmed`; each record state before the first key and before Enter; a key typed, a second request, and a closed request **during** a read, before the first key and before a later one → no further key; the record turning `ended` after Tab → no Up, no digit, no Enter; `open` after the last key → `partial`, not released. `prompt-record.test.ts`: a second read after `consider` scans only what was appended. Control groups: read only before Enter (red); no read before Enter (red); check the requests from before the read instead of refreshing (red); skip the read before the first key (red); drop the index in `consider` (red); drop the last read (red)
- [x] 1.7 `remote-host.test.ts`: the case over a real record file, answered with Enter while open and refused once the file holds the result

## 2. Acceptance

- [x] 2.1 `scripts/probe-remote.mjs`, `runAnswerRecord`: a lone several-choice question with its call in the record reaches the stub as the exact keys, one write each, and is confirmed; with its result in the record nothing is written and the answer is refused as gone. The stub's tty turns CR into LF, and Enter starts a turn that reports a submission and an end, which close the request: wait for that turn, then send the `PostToolUse` within the 3 s, then a `Stop`
- [x] 2.2 Register the change in `COVERED_CHANGES` and add rows for the new scenarios in `scripts/scenario-coverage.test.mjs`
- [x] 2.3 `npm run typecheck`, `npm run lint`, `npm test`, `npm run probe:remote`, all green

## 3. Docs

- [x] 3.1 `docs/remote-protocol.md`: the `answer` row of the key table; "No answer contains the submit key"; the refusals and `partial` of this prompt; "does not take" on a text row (no longer for this prompt: the text goes along as a choice); ticks, also by mouse and then without a warning; "Nothing is ever submitted" (except this prompt's Enter in the moment between the read and the key, which can send an earlier prompt with the digits). `scripts/remote-protocol-doc.test.mjs` checks the exception is stated, with its control
- [x] 3.2 `docs/lessons/transcript.md`: the table above, condensed, in place of "cannot be answered from a device"
- [x] 3.3 The website's remote access page in both languages ("never sends text or Enter"), and its build
- [x] 3.4 `CLAUDE.md`'s "never text or Enter" rule
