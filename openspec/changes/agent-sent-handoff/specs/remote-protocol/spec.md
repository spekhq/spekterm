## ADDED Requirements

### Requirement: A device's inbox list marks a handoff an outside agent sent

An item of `inbox.list` (and `inbox.changed`) that came from the user's outside agent (`teammate-handoff`, "A
handoff an outside agent sent is shown as from the user's agent") SHALL carry `fromAgent: true`. No other item
SHALL carry the field. Its actor SHALL be the agent's name, or empty when it has none, as on the desktop; never the member's own display
name. The protocol document SHALL list the
field in `Item`. The protocol version SHALL stay 1: a client that does not know the field still does not see the
member's own name as the sender.

#### Scenario: A device sees the agent mark

- **WHEN** a paired device lists the inbox while it holds a handoff the user's agent "Codex" sent and a teammate's
  handoff
- **THEN** the agent's item carries `fromAgent: true` and actor "Codex", and the teammate's item has no `fromAgent`
