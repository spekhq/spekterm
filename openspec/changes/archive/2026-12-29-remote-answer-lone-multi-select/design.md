## Context

`planKeys` ends every multi-key question answer with `1` on the review. A prompt of one several-choice question no longer
reaches a review by Tab. "No answer includes the submit key" is a safety rule: text and Enter typed into a prompt approve
it, and Enter where no prompt is submits whatever the input box holds. `remote-answer-after-stray-key` added
`PromptRecord.read`, which tells from the agent's record whether a call's prompt is still open.

## Goals / Non-Goals

**Goals:** a phone answers a lone several-choice question; Enter never reaches anything but that prompt.

**Non-Goals:** Enter in any other answer; undoing options or text left on the desktop; a protocol change.

## Measurements (CLI 2.1.358, 2026-12-29)

A real `claude` (Haiku) in tmux, one question with three options unless noted, raw key bytes 250 ms apart. "Home" is Left,
Tab, Up, Up. Each row once; the reviewer reproduced the rows marked *.

| State the desktop left | Keys | Result |
|---|---|---|
| untouched | `1` `3` Tab Enter | `Apple, Cherry` (right), at Enter, with no review |
| untouched | the old plan, `1` `3` Tab `1` | nothing submitted, `Apple` untoggled |
| untouched*; cursor on an option*; on the Submit row*; on the empty review*; on the empty text row*; text row clicked* | Home, `1` `3` Tab Enter | right in all six |
| two options, cursor on the empty text row; four options, untouched | Home, two digits, Tab Enter | right |
| `hi` typed in the text row*; `h` typed there, then Up | Home, `1` `3` Tab Enter | `Apple, Cherry, hi` (or `h`): the text goes along as one more choice |
| option 1 ticked | Home, `1` `3` Tab Enter | **`Cherry`**: the digit unticked it |
| option 2 ticked | Home, `1` `3` Tab Enter | **`Banana, Apple, Cherry`** |
| option 1 ticked | Home, `1` Tab Enter | nothing chosen: the review opened with "Not answered", nothing submitted |
| text row visited* | Left Tab, `1` `3` Tab Enter | **the digits ticked nothing**: nothing submitted, or only the text |
| text row clicked, no Home* | `1` `3` Tab Enter | **`13` was submitted as the answer** |
| option 1 clicked, no Home* | `1` `3` Tab Enter | **`Cherry`** |
| Submit clicked* | — | pressed: a click can end the prompt |
| the transcript view open over it* | Home, `1` `3` Tab Enter | the view swallowed them; the prompt was unchanged |
| dismissed with Esc, nothing typed in the session before | Home, `1` `3` Tab Enter | **`13` was submitted to the agent as a message** |
| dismissed, after the prompts `say alpha` and `say beta`* | Home, `1` `3` Tab Enter | **`say alpha13` was submitted**: the Ups recalled an earlier prompt |

Left goes back from the review and does nothing elsewhere. Tab goes to the Submit row and stays there. Up from it is the
text row, Up again the last option. Digits tick options from the Submit row only when the cursor did not come there from
the text row, although the screen looks the same; hence the two Ups.

Not measured: older CLI versions with the new keys. In 2.1.325 Tab opened the review with "Submit answers" under the
cursor, where Enter should submit; that is inferred.

## Decisions

### D1. Home, digits, Tab, Enter, for this prompt only, always

`planKeys` gives a prompt of exactly one several-choice question Left, Tab, Up, Up, the digits, Tab, Enter. A prompt of
several questions still ends on the review's `1`, also when one of them is several-choice (measured, unchanged).

Home is part of the plan, not of `homingKeys`: a mouse click moves the cursor or ticks an option, and mouse reports are
not keystrokes, so the desktop cannot tell the client. It costs one second.

*Alternatives*: reach the review without Enter. Rejected: Space, Right and Tab do nothing on the Submit row. Count clicks
as typing, to get the warning. Rejected here: clicking the window to focus it is a click too, so every glance at a prompt
would raise a warning, and it would touch every prompt kind.

### D2. Every key of this answer is written only on fresh evidence that the prompt is open

Before each key, `writeAnswer` reads the agent's record, and only `open` (the call and no result) lets the key through. The
read is asynchronous, so the requests are **refreshed and all checks run again after it**, with nothing awaited between
them and the write.

Not only before Enter: once the prompt is gone, Up, Up recalls an earlier prompt into the input box and the digits join
it. Withholding Enter alone would leave that there for the next reply to send. A dismissal writes its result within 0.1 s
and keys are 250 ms apart, so normally no key follows the end. A key typed on the desktop withholds the rest whatever the
record says; the record covers an end without a key, a click.

The read must be short: a scan takes the file's size when it starts, and a full scan of a 187 MB record took 0.2 s, in
which a result was missed. `PromptRecord.consider` drops the record's index whenever no deciding key is due, so every
read was a full one. It now keeps the index while its request is open: the first read builds it, and the others read what
was appended (2 ms).

A withheld later key gives `partial`.

### D3. What the first read refuses

The order is: the
checks (refused `PROMPT_GONE`, as today) → the read → refresh and the checks again (`PROMPT_GONE`) → the first key.

- `ended` → `PROMPT_GONE`: the prompt was answered or dismissed.
- `unknown` → `NOT_ANSWERABLE`: nothing written, not marked answered, so it can be tried again.

A subagent's question, whose record is another file, and a request without a call id are refused `NOT_ANSWERABLE` too.
The desktop could say so beforehand, but no `blockedBy` value fits and the case was never seen.

### D4. A finished answer whose prompt is still open is `partial`

With no record of an answer within 3 s, the record is read once more; `open` gives `partial` instead of `sent`. It covers
the transcript view opened before the prompt, and a digit that unticked the only choice. The app reads `sent` as done and
shows the prompt as answered; it shows `partial` as "finish it on the desktop". The answered mark stays: options may have
been toggled, and a second answer would invert them.

### D5. Ticks and text left on the desktop are not undone

The submitted answer can then hold more or fewer choices than the user's, and `mismatch` says so after. After a keystroke
the client warns first. **After a mouse click it does not**: nothing tells it. Before this change such an answer was never
submitted, so this is a new way to submit a wrong one, and the user has to accept it.

## Risks / Trade-offs

- [The prompt ends between the record read and Enter, or less than 0.1 s before the read] → Only without a desktop key (a
  mouse click). Enter would submit what the box holds: at worst an earlier prompt with the digits. An earlier key in the
  same gap is left in the box, unsent, and the next reply would carry it.
- [A dismissal whose result is written later than 250 ms, on a loaded machine] → A desktop key withholds Enter whatever
  the record says; only a dismissal without a key is exposed.
- [An option ticked with the mouse gives a wrong answer without a warning (D5)] → `mismatch` afterwards.
- [A CLI upgrade changes the Submit row] → Re-measure, as for every key plan (`docs/lessons/transcript.md`).
- [The probe's stub has no Submit row] → The probe proves the bytes and the guard; that the keys submit rests on the
  measurements and on a try with a real phone.

## Migration Plan

None. Rollback is reverting the change.
