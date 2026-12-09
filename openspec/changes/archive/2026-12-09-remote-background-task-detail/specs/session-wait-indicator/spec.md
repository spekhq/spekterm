## MODIFIED Requirements

### Requirement: Looking at a session clears its waiting state, and the main process owns that mark

The main process SHALL hold, per agent session, a seen mark for the agent's last turn end. A turn end is the moment
the agent stops being in a turn — it reports the turn's completion, or a turn that was in progress is no longer, and
the agent waits for input. A turn end that no one is looking at SHALL make the mark **not seen**; a turn end while
someone is looking at the session SHALL be seen at once; looking at the session SHALL make it **seen**; and a new
turn in progress SHALL clear it. Work reported in the middle of a turn that leaves the turn in progress (an automatic
compaction) is not a turn end.

Someone is looking at a session when:

- it is the session a window displays, and that window has focus; or
- a paired device watches its conversation. A device holds that watch only while the conversation is on its screen.
  Watching a session's terminal output does not count, and neither does watching one of its background tasks
  (`remote-background-task-detail`): reading a task leaves the session's state as it was.

An agent that starts, resumes (including a wake from hibernation) or clears its conversation, and reports only its
start, has had no turn end, so it SHALL be seen: there is nothing new to see.

The mark SHALL NOT be persisted. After a restart every session's wait state starts unknown (`agent-event-bridge`), and
a session whose agent reports nothing new is not shown as waiting.

The renderer SHALL NOT decide the mark. It reports which session it displays (as it does today), and receives the
attention state of every running agent session from the main process — whether or not its conversation view is open —
as a complete projection whenever any of them changes.

#### Scenario: Turning to a session clears it

- **WHEN** an agent session states "waiting for you" after an unseen turn end, and the user makes it the displayed
  session in the focused window
- **THEN** its tooltips state "idle"

#### Scenario: Focusing the window clears the displayed session

- **WHEN** an agent session finishes a turn while it is the displayed session but the window does not have focus,
  and the window then gains focus
- **THEN** it states "waiting for you" until the window gains focus, and "idle" from then on

#### Scenario: A turn that ends while the user watches is seen

- **WHEN** an agent session is the displayed session in the focused window and its agent finishes a turn
- **THEN** it goes from "working" to "idle", never stating "waiting for you"

#### Scenario: A device watch clears it on the desktop

- **WHEN** an agent session states "waiting for you" on the desktop and a paired device starts watching its
  conversation
- **THEN** the desktop's tooltips for that session state "idle"

#### Scenario: A terminal watch does not clear it

- **WHEN** an agent session states "waiting for you" and a paired device watches its terminal output
- **THEN** it still states "waiting for you"

#### Scenario: A background task watch does not clear it

- **WHEN** an agent session states "waiting for you", and a paired device watches one of its background tasks and no conversation
- **THEN** it still states "waiting for you"; and a turn that ends while only that task watch is held leaves it "waiting for you"

#### Scenario: A started session is not waiting

- **WHEN** an agent session starts, is resumed after a restart, or is woken from hibernation while not displayed, and
  its agent reports its start and nothing more
- **THEN** it states "idle", not "waiting for you"

#### Scenario: A new turn end is unseen again

- **WHEN** a session was seen after one turn end, then is given a new prompt that finishes while the session is not
  displayed
- **THEN** it states "waiting for you" again
