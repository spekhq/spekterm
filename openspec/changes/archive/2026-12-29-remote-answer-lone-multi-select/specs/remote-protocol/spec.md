## MODIFIED Requirements

### Requirement: A device's answer reaches only the prompt it was given and never submits text

Answering SHALL be accepted only for the conversation the connection watches, and only with the identity of
the open request. The answer SHALL be one of:

- allow once, where offered;
- for a plan approval, one of the approvals it offers;
- deny (for a question, decline; for a plan approval, keep planning);
- for an answerable question, one choice per single-choice question and one or more distinct choices per
  several-choice question.

Anything else SHALL be refused, and nothing SHALL be written.

The desktop SHALL write the answer to the session as the keys a user would press, one key at a time, with a
pause between keys. Immediately before each key, it SHALL read the agent's events again. It SHALL write the
key only while:

- exactly one request is open;
- it has the answer's identity;
- no keystroke was written to the session since that request's tool call started;
- the request's agent reported no other tool start or finish since then;
- no other answer was written to it.

A client MAY send an answer **despite earlier typing**, for any decision. For that answer, the keystroke
condition SHALL instead be: no deciding keystroke that is not cleared was written to the session since that request's
tool call started, and no keystroke of any kind since the desktop received the answer. Moving and cleared keystrokes
written before it SHALL NOT withhold any of its keys; keystrokes written after it, including while
it waits behind another write to the same session, SHALL. Every other condition SHALL apply unchanged, so an
answer withheld for any other reason SHALL be refused or reported partial exactly as without it. An answer
despite earlier typing SHALL be confirmed or reported as differing exactly as any other. A value other than yes
or no for it SHALL be refused as a bad parameter, and nothing SHALL be written.

When such an answer is a question's choices and a keystroke was written since the request's tool call started, its
keys SHALL begin with keys that return the prompt to its first question. When every question takes one choice, they
SHALL also move the cursor off a text row onto a listed option. These keys are the answer's own: the conditions above
SHALL be checked before each of them, and none SHALL be the submit key. When such an answer approves a plan that has
text, its keys SHALL likewise begin with keys that move the cursor off the feedback row. Any other answer's keys SHALL be
unchanged.

Then:

- When the first key is withheld, the answer SHALL be refused with an error stating the prompt is gone.
- When a later key is withheld, the remaining keys SHALL NOT be written, and the answer SHALL be reported as
  partial.
- For a question, the desktop SHALL compare the answers the agent records with the choices sent. For a plan
  approval, it SHALL compare the permission mode the agent reports next with the one chosen. It SHALL report
  either as confirmed or as differing. With no record within three seconds, it SHALL report the keys as sent.
- After a denial the desktop writes, the request SHALL no longer be open (`agent-event-bridge`), unless it is the
  agent's own and the agent's record holds its tool call and, for three seconds, no result for it. The request SHALL
  then stay open, and the denial SHALL be reported as partial. A denial so reported SHALL NOT count as an answer
  written to the request in any condition of this specification, and the client SHALL be sent the changed prompt.
  When a keystroke was written to the session after the denial's key, a result SHALL NOT be taken as the denial's:
  the desktop SHALL leave the request to the agent's events and report the denial as partial.

No answer SHALL include the submit key, with one exception: the choices for a prompt of exactly one several-choice
question SHALL end with it, as their last key, because the agent submits that prompt with nothing else. For that answer:

- its keys SHALL begin with keys that move the cursor onto a listed option, whether or not a keystroke was written since
  the request's tool call started;
- immediately before each of its keys, the desktop SHALL read the agent's record, and then read the agent's events and
  check the conditions above again;
- before its first key, a result for the request's
  tool call in the record SHALL refuse the answer as gone. A record that does not hold the call, or cannot be read, SHALL refuse it as
  not answerable from a device. Either way nothing SHALL be written, and the request SHALL NOT count as answered;
- a later key, the submit key included, SHALL be written only when the record holds the call and no result. Otherwise
  the remaining keys SHALL NOT be written, and the answer SHALL be reported as partial;
- when every key was written, no answer was recorded within three seconds, and the record still holds the call and no
  result, the answer SHALL be reported as partial.

Answers and replies to one session SHALL be written one at a time.

**Reason**: text and the submit key typed into an open prompt approve it (`companion-test-fixes`), so an
answer must not be text.

The desktop cannot see what a keystroke did to a prompt, because that is only on the screen. Measured (CLI
2.1.325):

- after a deciding key answered the prompt on the desktop, a device's dismiss key interrupted the tool the desktop
  had allowed, and its option key stayed in the agent's input box for the next reply. So a deciding key that is not
  cleared stays a block that no client can lift;
- after moving keys, a device's keys landed right, were typed as text into a field and submitted nothing, or
  submitted choices the user did not make. So the desktop does not decide that moving keys were harmless, and the
  user, warned by the client, does.

Measured (CLI 2.1.358):

- after a digit answered the first of two questions on the desktop, a device's keys would answer the second. The
  returning keys made them land right from every position measured in prompts of single-choice questions;
- an option of a several-choice question toggled on the desktop stays toggled, and a device's key for it untoggles it.
  The record then differs from the choice, which the comparison above reports;
- after a stray digit moved a plan approval's cursor to its feedback row, the approving key became text there;
- the dismiss key closed a transcript view, opened over the prompt or before it appeared, and left the prompt open. A
  reply's text and submit key then answered it;
- a prompt of one several-choice question has a row that only the submit key presses. Once its text row was visited, by
  key or by click, the option digits ticked nothing from that row, so the cursor is first moved onto an option. Written
  after the prompt was dismissed, the same keys recalled an earlier prompt and submitted it with the digits, so each key
  needs the record's word.

The protocol document SHALL state these outcomes, and that the reason and the answer despite earlier typing are
offered together.

- The agent waits for its tool-start event before showing any prompt. It reports each queued request before
  that request's own prompt is shown, and shows queued prompts in the order reported (measured, CLI 2.1.300).
  A prompt that replaced the one being answered, or one queued behind it, is therefore known before the next
  key.
- A prompt answered or dismissed on the desktop reports no event until its tool ends, or none at all. For a permission
  prompt, the key the user pressed is what tells it; for a question or a plan approval, the agent's record does.
- A request dismissed in some other way can still be answered. The keys then reach the agent's input box,
  where none of them submits anything, or interrupt a working agent (Esc). The one answer with a submit key is withheld
  by the record, except when the prompt ended in the moment before a key was written. The protocol document SHALL state
  this.

#### Scenario: Allowing a command from a device

- **WHEN** a client answers the open command prompt of its watched agent with allow once
- **THEN** the session receives that prompt's first-option key and no submit key, and the answer is reported as sent

#### Scenario: An answer to a prompt that was replaced is refused

- **WHEN** the agent's prompt is answered on the desktop, the agent then asks permission for another tool, and a client answers the first prompt's identity
- **THEN** the answer is refused as gone, and nothing is written to the session

#### Scenario: An answer after the desktop typed is refused

- **WHEN** a permission request is open, a key is typed into the session on the desktop, and a client answers that request
- **THEN** the answer is refused as gone, and nothing is written to the session

#### Scenario: An answer despite earlier typing is written

- **WHEN** a permission request is open, an arrow key is typed into the session on the desktop, and a client allows it once despite earlier typing
- **THEN** the session receives that prompt's first-option key and no submit key, and the answer is reported as sent

#### Scenario: Typing after an answer despite earlier typing arrived withholds the rest

- **WHEN** a client answers a two-question prompt despite earlier typing and, before its last key, a key is typed into the session on the desktop
- **THEN** the remaining keys are not written, and the answer is reported as partial

#### Scenario: Typing while the answer waits behind another write withholds it

- **WHEN** a client's answer despite earlier typing arrives while another write to the same session is being carried out, and a key is typed into the session before the answer's first key
- **THEN** the answer is refused as gone, and nothing of it is written

#### Scenario: Despite earlier typing does not lift a deciding key

- **WHEN** a permission request is open, the dismiss key is typed into the session on the desktop, and a client denies it despite earlier typing
- **THEN** the answer is refused as gone, and nothing is written to the session

#### Scenario: A question is answered after a stray digit on the desktop

- **WHEN** a prompt of two single-choice questions is open, a digit typed into the session on the desktop was cleared, and a client answers both questions despite earlier typing
- **THEN** the session receives, one key at a time, the keys that return to the first question, each question's option key and the confirmation key, and no submit key

#### Scenario: An answer to an untouched question has no returning keys

- **WHEN** a client answers a two-question prompt despite earlier typing, and nothing was typed since it was raised
- **THEN** the session receives only the option keys and the confirmation key

#### Scenario: A plan is approved after a stray digit on the desktop

- **WHEN** a plan approval with text is open, a digit typed into the session on the desktop was cleared, and a client approves it despite earlier typing
- **THEN** the session receives the keys that move off the feedback row and the approval's key, and no submit key

#### Scenario: A denial that did not close the prompt leaves the request open

- **WHEN** nothing was typed since a question was raised, a client denies it, and for three seconds the agent's record holds the question's call and no result
- **THEN** the denial is reported as partial, the request is still open, a reply from the client is refused, the client receives an update that the prompt is answerable, and a second denial is written

#### Scenario: A key typed after a denial is not mistaken for it

- **WHEN** a client denies a plan approval, a key is then typed into the session on the desktop, and the agent's record afterwards holds the call's result
- **THEN** the denial is reported as partial, and the desktop does not set the wait state to ready because of it

#### Scenario: A denial with no record to read closes the request

- **WHEN** a client denies the agent's only open prompt and the agent's record does not hold the prompt's tool call
- **THEN** the request is no longer open at once, and the wait state is ready

#### Scenario: Despite earlier typing does not lift another reason

- **WHEN** two permission requests are open, a key was typed, and a client answers the first one's identity despite earlier typing
- **THEN** the answer is refused as gone, and nothing is written to the session

#### Scenario: A second answer to the same prompt is refused

- **WHEN** a client allowed a command whose tool is still running, and an answer to the same prompt arrives
- **THEN** it is refused as gone, and nothing is written to the session

#### Scenario: An answer while two requests are open is refused

- **WHEN** two permission requests are open and a client answers the first one's identity
- **THEN** the answer is refused as gone, and nothing is written to the session

#### Scenario: A question is answered with the option keys

- **WHEN** a client answers a two-question prompt, choosing the second option of a single-choice question and the first and third of a several-choice question
- **THEN** the session receives, one key at a time, the second option's key, the first and third options' keys, the key that moves past the question, and the confirmation key, and no submit key

#### Scenario: A prompt of one several-choice question is submitted

- **WHEN** a client answers a prompt of one several-choice question with its first and third options, and the agent's record holds the question's call and no result
- **THEN** the session receives, one key at a time, the keys that move the cursor onto an option, the first and third options' keys, the key that moves past the question, and the submit key

#### Scenario: The rest of an answer is withheld when the prompt ended meanwhile

- **WHEN** a client's answer to a prompt of one several-choice question is being written and, before one of its keys, the agent's record holds the question's result
- **THEN** neither that key nor any after it is written, the submit key included, and the answer is reported as partial

#### Scenario: One several-choice question that already ended is refused as gone

- **WHEN** a client answers a prompt of one several-choice question and the agent's record already holds its result
- **THEN** the answer is refused as gone, and nothing is written

#### Scenario: A submit key that did not submit is reported

- **WHEN** every key of a client's answer to a prompt of one several-choice question was written, and three seconds later the agent's record holds the question's call and no result
- **THEN** the answer is reported as partial

#### Scenario: One several-choice question without a record to read is refused

- **WHEN** a client answers a prompt of one several-choice question and the agent's record does not hold the question's call
- **THEN** the answer is refused as not answerable from a device, nothing is written, and the prompt can still be answered

#### Scenario: A question's answer is confirmed against the agent's record

- **WHEN** a client answers a question and the agent records the chosen labels as the answer
- **THEN** the answer is reported as confirmed

#### Scenario: An answer interrupted by the prompt ending is partial

- **WHEN** a client's multi-key answer is being written and, before the last key, the agent reports another permission request
- **THEN** the remaining keys are not written, and the answer is reported as partial

#### Scenario: Allowing where it is not offered is refused

- **WHEN** a client answers the plan approval with allow once
- **THEN** the answer is refused as not answerable from a device, and nothing is written

#### Scenario: Approving a plan from a device asks before each edit

- **WHEN** a client approves its watched agent's plan with the approval that asks before each edit
- **THEN** the session receives that option's key and no submit key, and when the agent next reports the default permission mode the answer is reported as confirmed

#### Scenario: A plan approval that lands in another mode is reported

- **WHEN** a client approves a plan with auto mode, and the agent next reports a mode other than auto
- **THEN** the answer is reported as differing

#### Scenario: After a device's denial the agent takes a reply

- **WHEN** a client denies the agent's only open prompt
- **THEN** the session receives the dismiss key, the wait state becomes ready, and a reply from the client is accepted
