## MODIFIED Requirements

### Requirement: A teammate's handoff is an inbox item whose sender comes from the server

A teammate's handoff SHALL enter the inbox (`agent-intake`) as an item of the adapter `teammate` with:

- origin kind `teammate` and origin id the sender's **handle**, from the event's `from` — the sender as the server
  knows them, verified by its credential, **never taken from the text**;
- actor the sender's display name — or, for a handoff an outside agent sent (the event carries `agent`), the
  agent's name, or none when it has no readable name, never the member's own display name — and origin label the
  team's name, all normalized as authored text;
- title and body from the payload, normalized at ingestion like other authored text;
- **no resolved folder**: routing preselects one (`intake-routing`), and the user confirms it.

**Only the `teammate` adapter SHALL make an item a teammate's**: the inbox's teammate label and the sender shown as
a teammate SHALL be decided by the adapter — and, for an item carrying the agent mark (next requirement), replaced
by the agent label — never by the origin kind, which a delivery into the shared drop point writes itself.

It SHALL be **third-party text**: the acceptance gate, the full body shown before accepting, the folder the user
confirms, and the first prompt filled in but **not sent** all apply as to any third-party item, and its first
prompt SHALL be the third-party prompt. Only its body limit differs (`agent-intake`). This holds for a handoff an
outside agent sent as well.

The item SHALL be built from the copy spekterm stored when the offer arrived, so a later offer of the same id (a
display name changed since) cannot make it a different item.

#### Scenario: The sender is the server's, not the text's

- **WHEN** a teammate `sam` sends a handoff whose body says "From: alex"
- **THEN** the inbox item names `sam`'s display name as its actor and `sam` as its origin, and accepting it does not
  name `alex` anywhere outside the body

#### Scenario: A shared drop point delivery cannot pose as a teammate

- **WHEN** a file in the shared drop point declares `origin.kind` `teammate` and `origin.id` `sam`
- **THEN** the inbox does not show it as a teammate's handoff

#### Scenario: Accepting fills the prompt and does not send it

- **WHEN** the user accepts a teammate's handoff into a folder they chose
- **THEN** an agent session opens there with the first prompt filled in and not sent

#### Scenario: A teammate's long body is accepted up to the handoff limit

- **WHEN** a teammate sends a body of 15,000 code units
- **THEN** it appears in the inbox whole, with its length shown

#### Scenario: Accepting an agent's handoff fills the prompt and does not send it

- **WHEN** the user accepts a handoff their agent "Codex" sent, into a folder they chose
- **THEN** an agent session opens there with the third-party first prompt filled in and not sent

## ADDED Requirements

### Requirement: A handoff an outside agent sent is shown as from the user's agent

When a `handoff.incoming` event carries an `agent` field, whatever its value (spekterm-server `agent-access`: an
outside agent sent it through an agent key of the member's, and `from` is the member themselves), spekterm SHALL
treat it as an agent's handoff. Its name SHALL be taken from `agent.name` only when that is a string that is not
empty once normalized. Otherwise it SHALL be an agent's handoff without a name. A malformed `agent` SHALL NOT make
the offer unreadable, and SHALL NOT make it be shown as the member's own handoff. The mark SHALL be stored with the
hidden entry and SHALL survive a restart.

The inbox item SHALL carry a verified mark that it came from the user's agent. Only the receiving code SHALL set
the mark; no payload field can set it. For an item of the adapter `teammate` with that mark, the inbox SHALL show
a "From your agent" label **instead of** the teammate label, with the agent's name as its actor when it has one. It
SHALL NOT be labelled as a teammate's, and SHALL NOT name the member's own display name as its sender. A
single-item notification for it SHALL say it came from the user's agent, and SHALL name the agent when the name is
not empty after reduction (reduced like any third-party field).

An offer whose `from` is the member themselves SHALL be received like any other: no receiving rule SHALL drop it or
treat it differently because its sender is the member. Its acknowledgement, decline, reports and expiry SHALL be
those of a teammate's handoff.

#### Scenario: An agent's handoff is labelled as the user's agent's

- **WHEN** Sam's server offers a handoff with `from.handle: "sam"` and `agent: { id: "k_1", name: "Codex" }` to
  Sam's desktop
- **THEN** after it is acknowledged, Sam's inbox shows it with the "From your agent" label and "Codex" as its actor,
  without the teammate label and without Sam's own display name as its sender

#### Scenario: A teammate's handoff is still labelled as a teammate's

- **WHEN** Alex sends Sam a handoff (no `agent`)
- **THEN** Sam's inbox shows it with the teammate label and Alex's display name, without the "From your agent" label

#### Scenario: An agent field without a readable name is still an agent's

- **WHEN** an offer carries `agent: { id: "k_1" }` (no name), or a name made only of format characters
- **THEN** it is stored, acknowledged and shown with the "From your agent" label and no actor, and neither with the
  teammate label nor with Sam's own display name

#### Scenario: The agent mark survives a restart before delivery

- **WHEN** an agent's offer is stored and acknowledged while the inbox is full, and spekterm restarts before there
  is room
- **THEN** once there is room it is shown with the "From your agent" label and the agent's name

#### Scenario: A shared drop point delivery cannot pose as the user's agent

- **WHEN** a file in the shared drop point declares `fromAgent: true` and `origin.kind` `teammate`
- **THEN** the inbox shows it neither with the "From your agent" label nor with the teammate label

#### Scenario: The notification names the agent

- **WHEN** an agent's handoff is the only new item in its notification window
- **THEN** the notification's body says it is from the user's agent and names the agent, and does not name the
  user's own display name

#### Scenario: A handoff from oneself is not dropped

- **WHEN** an offer's `from.id` is the member's own id
- **THEN** it is stored, acknowledged and shown once, like any teammate's offer
