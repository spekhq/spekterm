## ADDED Requirements

### Requirement: Where a held background task's content is, is kept from the agent's own reports, inside the main process

For each running agent session the system SHALL keep a table of the background tasks its current process has kept as
in flight with the kind subagent or shell, each with where its content is, so that such a task can still be found after
it leaves the kept tasks. Where a task's content is SHALL be taken only from what the agent itself reports, at the
moment it reports it:

- a shell sent to the background: the output location its tool result reports;
- the agent's Monitor tool: its task identifier, located in the directory the same process reported for its other
  tasks' output — the directory known when the task is reported, or, if none was known then, the first one reported
  after;
- a background subagent: its transcript, derived from the transcript location of the event that reports its launch —
  or, for a subagent kept as in flight with no launch reported (one the user sent to the background), of the first
  event that names it: one of its own events, or the report whose list first holds it — and replaced by the transcript
  location the subagent's completion states.

The location SHALL NOT be derived later from the session's current conversation: clearing the conversation SHALL NOT
change or clear the table, because the agent keeps running and listing the earlier tasks, whose content stays where it
was reported. The table SHALL be cleared when the session's process ends, whatever ended it, and when a new process
starts for the session — a restart by the desktop after a failed resume included —, and SHALL hold a bounded number of
tasks, never dropping one currently kept as in flight.

These locations are internal, like the transcript location: they SHALL NOT be sent to the presentation layer or to a
device, and SHALL NOT appear in a background task's fields.

#### Scenario: A shell's reported output location is kept

- **WHEN** the agent reports a shell sent to the background with its output location, and its next turn completion lists that shell
- **THEN** the table holds the shell with that location, and the session list's background task carries only its identifier, kind and label

#### Scenario: A finished task stays in the table

- **WHEN** the table holds a shell T, and the agent's next turn completion no longer lists T
- **THEN** the table still holds T with its location

#### Scenario: Clearing the conversation keeps the table

- **WHEN** the table holds a shell T reported before the agent cleared its conversation, and the agent reports a new conversation start
- **THEN** the table still holds T with the location reported before

#### Scenario: A subagent's completion states its transcript

- **WHEN** the agent reports launching a background subagent C, and C's completion states its transcript location
- **THEN** the table holds C with the location C's completion states

#### Scenario: A subagent sent to the background without a launch report is located

- **WHEN** the agent's turn completion lists a running subagent C for which no launch and no event of its own was reported
- **THEN** the table holds C with a location derived from that turn completion's transcript location

#### Scenario: A process end clears the table

- **WHEN** the table is not empty and the session's process ends, or the desktop restarts the agent after a failed resume
- **THEN** the table is empty, and stays empty after the session is woken until the agent reports again
