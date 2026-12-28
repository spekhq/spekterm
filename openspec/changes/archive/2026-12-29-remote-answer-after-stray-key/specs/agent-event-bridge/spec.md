## MODIFIED Requirements

### Requirement: A denied permission prompt is a known blind spot

When the user denies a permission prompt of the agent itself, by dismissing it or by choosing to refuse, the
agent reports no event at all (measured, CLI 2.1.300: none within 70 seconds, no turn end and no idle
notice). That request therefore SHALL stay open until the agent's next turn event, typically the user's next
submitted prompt. This is a known limitation of the agent's event reporting. The state SHALL NOT
be inferred from the terminal screen.

Two cases are not blind:

- a denied subagent prompt ends when the subagent reports its end (measured);
- a denial the desktop itself writes for a paired device (`remote-protocol`) ends the request at once, and
  for the agent's own prompt sets the state to ready. Dismissing the agent's own prompt ended its turn in
  every measured case. The request SHALL instead stay open when the agent's record shows the prompt still open
  (`remote-protocol`), because the dismiss key may have closed something shown over it.

#### Scenario: Typing after a denied prompt recovers the state

- **WHEN** the user denies a permission prompt and then submits a prompt in the terminal
- **THEN** the wait state leaves awaiting-choice

#### Scenario: A denial written for a device makes the agent ready

- **WHEN** a paired device denies the agent's only open prompt, and the desktop writes the denial
- **THEN** the request is no longer open and the wait state is ready

#### Scenario: A denial written for a device that did not close the prompt keeps the agent waiting

- **WHEN** a paired device denies the agent's only open prompt, and for three seconds the agent's record holds the prompt's tool call and no result
- **THEN** the request is still open and the wait state is awaiting-choice
