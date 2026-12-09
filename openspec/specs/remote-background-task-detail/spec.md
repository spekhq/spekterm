# remote-background-task-detail Specification

## Purpose
A paired device opens the content of one background task of a running agent session — a background subagent's
conversation or a background shell's output — addressed by the session and the task's id, live and resumable, while
the session's process runs. The content is found from the agent's own reports; no device parameter is a path.

## Requirements

### Requirement: A device watches a background task the session's process held, by ids only

A connected paired device SHALL be able to watch the content of one background task of a running agent session, named
by the session's identifier and the task's identifier. The watch SHALL be served only for a task that the session's
current process has kept as in flight at some point (`agent-event-bridge`), whose kind is a subagent or a shell, and
whose content the desktop found from the agent's own reports. That includes a task that has since finished and a
subagent that paused. The answer SHALL state the task's kind.

The desktop SHALL refuse the watch, without effect:

- with a not-found code when the session does not exist, or is an agent session with no running process;
- with the no-conversation code when the session is a shell session, running or not;
- with a no-task code when the task was never kept by this process, is of another kind, has an identifier outside
  letters, digits, `_` and `-` up to 64 characters, or its content was not found or failed the desktop's checks.

No parameter of the watch SHALL be a path or a directory, and nothing a device sends SHALL be used to build a path.
The location is looked up by the task's identifier in what the session's process held; only for a held task whose
identifier passed that pattern MAY a location be completed from a directory the agent reported plus that identifier
(`agent-event-bridge`). The locations of a task's content SHALL NOT be sent to the device.

A connection SHALL hold at most one task watch; watching another task SHALL end the previous task watch. A task watch
SHALL be independent of the connection's conversation watch: both may be held at once, and ending either SHALL NOT end
the other. Events of a watch MAY arrive before its answer.

The authentication answer SHALL list the operations to watch and stop watching a task.

#### Scenario: A listed background shell opens

- **WHEN** a client is connected, and agent session S's last turn completion listed a running background shell T whose output the agent reported
- **THEN** watching T in S is answered with kind shell, and the client receives T's output

#### Scenario: A task that finished can still be opened

- **WHEN** S's background list held a shell T, a later turn completion no longer lists it because it finished, and S's process still runs
- **THEN** watching T in S is answered with kind shell, and the client receives T's output including its last line

#### Scenario: An id the process never held is refused

- **WHEN** a client watches a task id that S's background list never held, even one whose output file exists on disk
- **THEN** the answer is the no-task error and nothing is read

#### Scenario: A monitor is refused

- **WHEN** S's background list holds a task of kind monitor and a client watches it
- **THEN** the answer is the no-task error

#### Scenario: A shell session has no tasks

- **WHEN** a client watches a task in a shell session
- **THEN** the answer is the no-conversation error

#### Scenario: A task watch and a conversation watch coexist

- **WHEN** a client watches S's conversation and then one of S's background tasks, and then stops watching the task
- **THEN** the client keeps receiving S's conversation entries

### Requirement: A background subagent's watch delivers its conversation, resumable by entry

For a subagent task, the watch SHALL deliver the entries of the subagent's own transcript in the conversation's entry
shape, selected by the same white-list as a conversation (`agent-transcript-stream`), and SHALL follow the transcript
as it grows. The first delivery SHALL replace what the client holds and carry at most as many entries as a
conversation's first delivery, stating when older entries were not loaded. A watch that names an entry the client
already holds SHALL deliver only the entries after it, without replacing; one that names an entry not in the first
delivery SHALL replace.

Every user entry of a subagent's transcript SHALL be marked as not typed by the user. Its entries SHALL NOT name
images a tool result holds.

#### Scenario: The subagent's entries arrive

- **WHEN** a client watches a running background subagent C of S, and C's transcript gains an assistant reply
- **THEN** the client receives that reply as an entry of C's watch, and nothing of C appears in S's conversation watch

#### Scenario: The subagent's prompt is not the user's

- **WHEN** a client watches subagent C whose transcript begins with its prompt as a plain user record
- **THEN** that entry is marked as not typed by the user

#### Scenario: A resume delivers only what is new

- **WHEN** a client watched C, received entries up to E, disconnected, and watches C again naming E after C wrote two more entries
- **THEN** the first delivery of the new watch holds exactly those two entries and does not replace

### Requirement: A background shell's watch delivers its output by byte position, cut at character boundaries

For a shell task, the watch SHALL deliver the output's text with the byte positions in the output file where it begins
and ends, and SHALL follow the file as it grows. Every position SHALL be a UTF-8 character boundary: an incomplete
character at the end of what was written SHALL wait for the next delivery, and bytes that are not valid UTF-8 SHALL be
delivered as the replacement character while the positions still count the file's bytes. One delivery SHALL hold at
most 64 KiB of the file's bytes. The first delivery of a watch SHALL be sent even when it holds no text.

- **Opening** SHALL start at most 64 KiB before the file's end, moved forward to the next line start in that span that
  has output after it, or, with none, to the next character boundary; the delivery SHALL replace what the client
  holds, and SHALL state that earlier output was not loaded when it does not start at the beginning.
- **Resuming** from a position the client names SHALL continue from it without replacing, unless the position is past
  the end or lies more than 64 KiB before the end: then the watch SHALL be answered as an opening.
- **When the file shrinks or is replaced** while watched, the next delivery SHALL be an opening.

A resume across a dropped connection can detect a shrunk file but not a replaced one that grew past the named
position: the desktop keeps nothing per device. This is the one exception to "Streams resume from the client's last
position when the server still holds it" (`remote-protocol`) not presenting a gap as continuous; the agent's CLI
appends to a task's output and does not replace it (measured).

The output SHALL be delivered as written, escape sequences and carriage returns included.

#### Scenario: Output that grows arrives in order

- **WHEN** a client watches a running shell T and T writes two more lines
- **THEN** the client receives them in a delivery whose start is the previous delivery's end

#### Scenario: A character split across writes is never split across deliveries

- **WHEN** T's output ends in the middle of a multi-byte character, and the rest of it is written later
- **THEN** no delivery ends inside that character, and the character arrives whole in one delivery

#### Scenario: A long output opens at its end

- **WHEN** a client watches a shell whose output is 300 KiB of lines
- **THEN** the first delivery starts at a line start within the last 64 KiB, replaces, and states that earlier output was not loaded

#### Scenario: A resume far behind starts over at the end

- **WHEN** a client resumes a shell watch from a position more than 64 KiB before the end
- **THEN** the delivery is an opening at the end, replacing, and stating that earlier output was not loaded

#### Scenario: Invalid bytes keep their positions

- **WHEN** T's output contains bytes that are not valid UTF-8
- **THEN** they arrive as replacement characters, and the next delivery's start equals the previous delivery's end

### Requirement: A task watch ends with its session's process, the window or its content — not with the task

A task watch SHALL last while the session's process runs. It SHALL end, with the reason told to the client, when:

- the session's process ends — the process exited on its own, the session was hibernated, or the session was closed,
  whoever ended it (the conversation watch's reasons);
- the window's interface reloads or closes;
- the task's content goes away or can no longer be read.

**A task that finishes, or a subagent that pauses, SHALL NOT end its watch**: its last output stays readable and is
delivered. A restart of the agent by the desktop after a failed resume SHALL NOT end the task watch. A watch that ends
SHALL stop counting the session as displayed for automatic hibernation.

A client SHALL be told the reason as a value it may not know yet.

#### Scenario: A finished shell keeps its watch and delivers its last line

- **WHEN** a client watches a running shell T, and T finishes and the agent's next turn completion no longer lists it
- **THEN** the client receives T's last output line and no end of the watch

#### Scenario: Hibernating the session ends the task watch

- **WHEN** a client watches a background task of S, and S is hibernated
- **THEN** the client is told the task watch ended because the session was hibernated

#### Scenario: Removed content ends the watch as gone

- **WHEN** a client watches a shell T, and T's output file is removed; or watches a subagent C, and C's transcript is removed
- **THEN** the client is told the task watch ended because its content is gone

### Requirement: The protocol document describes the task watch

The protocol document SHALL describe the operations to watch and stop watching a task, their parameters, answer,
events and errors, the opening and resuming rules, that a finished task keeps its watch, that a task's user entries
are all marked as not typed by the user and name no images, and the new error code. It SHALL add a client obligation to
show a task's output and a subagent's text as plain text and to resume a shell only from a position the desktop sent.
The protocol version SHALL stay 1.

#### Scenario: The document lists the operations

- **WHEN** the protocol document check runs
- **THEN** it finds the task watch operations described, as the operation list requires
