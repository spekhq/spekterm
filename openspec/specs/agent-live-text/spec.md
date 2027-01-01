# agent-live-text Specification

## Purpose
Lets the desktop read the text an agent is writing before the message is whole, so that a phone watching the conversation can show it, without changing anything the user sees at the desktop.

## Requirements

### Requirement: Reading the text being written never changes what the terminal shows

The means by which the system obtains an agent's text while it is written SHALL pass the agent's response through unchanged and SHALL NOT delay it. Text in the terminal SHALL appear as it does without it, including the part of a paragraph written so far. What the agent records in its transcript SHALL be the same with and without it. A failure to store the text SHALL NOT affect the agent's response.

The system SHALL NOT use a mechanism that makes the terminal wait for a complete line or paragraph, and SHALL NOT read the text from the terminal's screen.

#### Scenario: A long paragraph still grows in the terminal

- **WHEN** an agent writes a paragraph without line breaks while a device watches the conversation
- **THEN** the terminal shows the beginning of the paragraph before its end has been written

#### Scenario: The text cannot be stored

- **WHEN** the place the text is written to does not exist or cannot be written
- **THEN** the agent's answer appears in the terminal and in the transcript in full

### Requirement: The text is obtained only for sessions a device can watch, and only while one does

An agent session SHALL be started with the means to obtain its text only while remote access is turned on and the agent event reports are on. With either off, the agent's command line SHALL be the same as before this capability.

The text SHALL be stored only while an authenticated device watches that session's conversation. When the last device stops watching, storing SHALL stop within one second of response time, and what was stored SHALL be removed. Watching a terminal, a background task or the session list SHALL NOT start it.

When a device starts watching while the agent is in the middle of a message, the text written so far in that message SHALL be included, also when a device had watched the same message before and stopped.

#### Scenario: Remote access is off

- **WHEN** the user creates an agent session with remote access turned off
- **THEN** the agent is started without the means to obtain its text

#### Scenario: Nobody watches

- **WHEN** an agent session writes an answer, remote access is on and no device watches its conversation
- **THEN** no text of the answer is stored in the session's place

#### Scenario: A device starts watching in the middle of a message

- **WHEN** an agent has written half of a message and a device starts watching its conversation
- **THEN** the text obtained begins with the beginning of that message

#### Scenario: The phone reconnects during one message

- **WHEN** the only device watching loses its connection in the middle of a message and watches again before the message ends
- **THEN** the text obtained begins with the beginning of that message

#### Scenario: The agent's process is started again by itself

- **WHEN** resuming a session fails, the system starts the agent anew under the same session, and a device is watching the conversation
- **THEN** the text of the new process is obtained

#### Scenario: The last device stops watching

- **WHEN** the only device watching a conversation stops
- **THEN** the stored text is removed
- **AND** later text of the same answer is not stored

### Requirement: Only the session's own answer text is obtained

The text obtained SHALL be the visible answer text of the session's own agent. Thinking, tool calls, their arguments and the text of subagents SHALL NOT be obtained. Each text SHALL have an identity of its own, so that two messages are never joined into one, and neither are a response that was cut off and the one requested in its place. The end of a text SHALL be known as soon as the agent goes on to something else, and the end of a response also when the user interrupts it.

Text written by another agent process that inherited the session's configuration SHALL NOT be taken as the session's.

#### Scenario: A subagent writes

- **WHEN** a subagent of the watched session writes text
- **THEN** none of it is obtained

#### Scenario: Text before and after a tool call

- **WHEN** an agent writes a sentence, calls a tool, and writes another sentence
- **THEN** the two sentences are obtained as two separate texts

#### Scenario: The connection to the model drops and the response is requested again

- **WHEN** a response is cut off after some text and the agent requests it again within the same turn
- **THEN** the two are obtained as separate texts, and the first is known to be abandoned

#### Scenario: A sentence is followed by a long tool call

- **WHEN** an agent writes a sentence and then a tool call whose arguments take seconds to arrive
- **THEN** the whole sentence is obtained before the arguments are complete

### Requirement: Without support for it, everything else works as before

When the agent's CLI cannot provide the text, or the user's configuration keeps it from doing so, the session SHALL start and work as it does without this capability, with no added question or warning in the terminal, and a device SHALL receive each message when it is whole.

The stored text SHALL be kept in the application's own data directory, one place per session, and SHALL be removed when the session's process ends and when the application starts.

#### Scenario: An older CLI

- **WHEN** a session is started with a CLI version that does not support the mechanism
- **THEN** the session starts without a dialog
- **AND** a device watching it receives whole messages

#### Scenario: The user turned hooks off

- **WHEN** a session is started while the user's configuration turns hooks off
- **THEN** the session starts and answers normally
- **AND** a device watching it receives whole messages

#### Scenario: The application crashed while a device was watching

- **WHEN** the application starts after ending abnormally while text was being stored
- **THEN** no stored text from before remains
