## ADDED Requirements

### Requirement: A watched conversation carries the text being written

While a client watches an agent session's conversation, and the desktop obtains the session's text as it is written, the client SHALL receive it as `conversation.live` events. Each event SHALL carry the session, an identifier of the text, the position in the text at which its piece begins, and the piece. Pieces of one text SHALL be sent in order and without gaps. A client that starts watching in the middle of a text SHALL receive that text from its beginning. The identifier SHALL NOT be an entry's identifier.

The first event of a watch SHALL be sent after the watch's first update. After any later update that replaces what the client holds, a text still being written SHALL be sent again from position 0.

The event SHALL be sent only to clients that watch that conversation. It SHALL NOT be part of the conversation's entries: entries, their order, completeness flags and resuming SHALL be unchanged, and a client that ignores the event SHALL see what it saw before. It SHALL NOT be replayed after a reconnection; the new watch starts as any other.

#### Scenario: The text arrives before the message is whole

- **WHEN** a client watches a conversation and the agent is writing a long message
- **THEN** the client receives the beginning of the text before the entry for that message

#### Scenario: A client joins in the middle

- **WHEN** a second client starts watching while a text is being written
- **THEN** its first piece of that text begins at position 0 and holds everything written so far

#### Scenario: The conversation is replaced while a text is being written

- **WHEN** a watching client receives an update that replaces what it holds while a text is being written
- **THEN** the next piece of that text begins at position 0 and holds everything written so far

#### Scenario: A client that only lists sessions

- **WHEN** a client is connected and watches no conversation
- **THEN** it receives no `conversation.live` event

### Requirement: The client is told when a text being written ends and which entry replaces it

Every text a client was sent any piece of SHALL be ended by one event naming it. When the whole message arrives as an entry, that event SHALL name the entry and SHALL be sent before the update that carries the entry, with no other event for that text after it. When the text ends without an entry, the event SHALL name none.

A text whose response was abandoned SHALL be ended at once without an entry. Any other text SHALL be ended without an entry two seconds after its response has finished, interrupted responses included, and is over without an event when an update replaces what the client holds, as it is when the conversation moves to another transcript. When the watch itself ends, its texts end with it and no event is required.

An entry SHALL be taken as the whole of a text only when it equals the text, or, while the text is unfinished, begins with it; white space at both ends is not compared. An entry SHALL end at most one text. **A text whose entry the client already has SHALL NOT be sent.**

Each client's texts SHALL be ended by what that client was sent, independent of other clients.

#### Scenario: The message completes

- **WHEN** the agent finishes a message whose text a client was receiving
- **THEN** the client receives the end of that text naming the message's entry, and then the entry
- **AND** receives no further piece of that text

#### Scenario: The entry arrives first

- **WHEN** the agent writes one sentence and calls a tool, and the sentence's entry reaches the client before any piece of it
- **THEN** the client receives no piece of that sentence

#### Scenario: A client starts watching while a tool call is being written

- **WHEN** the client already holds the entry of the sentence before the tool call, from the watch's first update or from before a reconnection it resumes from
- **THEN** the client receives no piece of that sentence

#### Scenario: A client starts watching after a text has ended

- **WHEN** a second client starts watching after a text was ended or abandoned
- **THEN** it receives no piece of that text

#### Scenario: Two clients watch the same conversation

- **WHEN** two clients receive a text and its message completes
- **THEN** each receives the end of the text before the entry, and no piece after it

#### Scenario: The user interrupts the agent

- **WHEN** the user interrupts an answer while a client receives its text
- **THEN** the text is ended, naming the entry when the agent recorded what it had written, and naming none otherwise

#### Scenario: The response is retried

- **WHEN** a response fails halfway and the agent requests it again
- **THEN** the abandoned text is ended without an entry, and the new text begins at position 0 under another identifier

### Requirement: A slow connection receives the text less often, not late

The desktop SHALL have at most one `conversation.live` piece under way on a connection: the next SHALL be sent only once the client's side has confirmed receiving the one before, without the application on the client having to do anything for it. Text written meanwhile SHALL be held and sent as one piece. The same SHALL hold for a connection through the relay. Text being written SHALL NOT delay other messages on the connection by more than one such piece, and SHALL NOT cause a connection to be closed.

#### Scenario: The connection stops taking data for a while

- **WHEN** a client's connection takes no data while the agent writes ten pieces, and then recovers
- **THEN** at most one piece was sent in the meantime
- **AND** the rest arrives as one piece, with nothing missing
