## MODIFIED Requirements

### Requirement: A session opened from a teammate's handoff is linked to it before it starts

When the user accepts a teammate's handoff (adapter `teammate`), the session created for it SHALL be linked to the
server's handoff before its process starts, by the main process, through the same single-use mechanism that records a
session's source; the renderer SHALL NOT be able to link a session to a handoff by naming it. The link SHALL survive
restarts. The link SHALL also record whether the handoff carries the agent mark (`teammate-handoff`), taken from the
item when the link is written and kept with it. It SHALL NOT be a lineage: the session has no parent session, does not nest on the rail, and its relations
file has no parent.

#### Scenario: The link exists at the session's first start

- **WHEN** the user accepts a teammate's handoff into a folder
- **THEN** the introduction injected at the new session's first start already contains the report paragraph for
  its kind: the teammate one, or the agent one for a handoff an outside agent sent (`handoff-completion`)

#### Scenario: The link survives a restart

- **WHEN** spekterm restarts and the session is resumed
- **THEN** a report the agent delivers afterwards is sent for the same handoff

#### Scenario: A renderer cannot link an existing session

- **WHEN** the renderer creates a session naming a teammate item without a ticket the main process issued
- **THEN** the session has no link and its reports are refused as not from a handoff

## ADDED Requirements

### Requirement: The Sent list never shows a handoff an outside agent sent

The Sent list SHALL be built only from the server's sender records (`handoff.sync` and `handoff.status`). A handoff
spekterm received SHALL NOT enter it, even when its sender is the member themselves.

#### Scenario: An agent's handoff is in the inbox, not in Sent

- **WHEN** Sam's desktop receives a handoff Sam's agent sent
- **THEN** it appears in the inbox and the Sent list does not list it
