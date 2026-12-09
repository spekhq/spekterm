## ADDED Requirements

### Requirement: A background subagent's transcript is projected with the conversation's white-lists, only for its own watch

A session's conversation SHALL NOT present a subagent's records: records marked as a subagent's are left out of it.
A background subagent's own transcript, followed for a device's watch of that task (`remote-background-task-detail`),
SHALL be projected by the same code and the same record, block and tool-input white-lists as a conversation, with three
differences:

- records marked as a subagent's SHALL be projected;
- every user entry — a user message, and a queued message delivered to the subagent — SHALL be marked as not typed
  by the user, whatever the record says: no one types into a subagent's transcript, and its prompt is recorded as a
  plain user message;
- a tool result SHALL NOT name the images it holds: reading a result's image addresses the session's current
  conversation (`remote-result-images`), which a subagent's transcript is not.

Such a follow SHALL stay on the one transcript it was given and SHALL NOT move when the session's conversation moves.

#### Scenario: The conversation still leaves subagent records out

- **WHEN** a session's conversation transcript holds a record marked as a subagent's
- **THEN** the conversation does not present it

#### Scenario: A subagent's records are presented in its own follow

- **WHEN** a subagent's transcript holds an assistant reply and a tool call, each marked as a subagent's, and it is followed for a task watch
- **THEN** the follow delivers the reply and the tool call, with the tool's selected input

#### Scenario: A subagent's prompt is marked as not typed by the user

- **WHEN** a subagent's transcript begins with a plain user message with no marker
- **THEN** its follow delivers that message marked as not typed by the user

#### Scenario: A subagent's result names no images

- **WHEN** a subagent's tool result holds an image
- **THEN** its follow delivers the result without naming any image

## MODIFIED Requirements

### Requirement: A user record that the user did not type is marked as such

A user record SHALL be marked as not typed by the user when any of these holds:

- the record says it is a meta record;
- the record says its prompt came from the system;
- the record names an origin that is not a human;
- the record is the summary the agent writes when it compacts a conversation.

A record that carries none of these markers SHALL be presented as typed by the user, as before. That keeps
records from agent versions that do not write these fields unchanged. This applies to a session's conversation; in
a background subagent's own transcript every user entry is marked as not typed by the user ("A background subagent's
transcript is projected with the conversation's white-lists, only for its own watch").

**Reason**: the agent writes background-task completion notices, and conversation summaries, as user records
with no meta flag (measured, CLI 2.1.300). Deciding by the meta flag alone shows them as the user's own words.

#### Scenario: A background-task notice is not the user's message

- **WHEN** the transcript holds a user record that the agent wrote as a background-task completion notice, with no meta flag and a system prompt source
- **THEN** the conversation marks it as not typed by the user

#### Scenario: A compacted conversation's summary is not the user's message

- **WHEN** the transcript holds the summary record the agent wrote when compacting the conversation
- **THEN** the conversation marks it as not typed by the user

#### Scenario: A typed prompt is still the user's message

- **WHEN** the transcript holds a user record the user typed, whose origin is human
- **THEN** the conversation shows it as the user's message

#### Scenario: A record without origin fields keeps the meta flag's verdict

- **WHEN** the transcript holds a user record with no prompt source, no origin and no meta flag
- **THEN** the conversation shows it as the user's message

### Requirement: A tool result names the images it holds, without their bytes

A tool result event SHALL carry, when the result holds at least one image, the list of those images in the order
the result holds them, each with its media type and its size in bytes. Only images whose bytes are recorded in the
result as unwrapped standard base64 and whose media type is PNG, JPEG, GIF or WebP SHALL be listed, and the listed
size SHALL equal the decoded image's size; any other content block SHALL NOT be listed.
A result holding no such image SHALL carry no list. The event SHALL NOT carry an image's bytes. This applies to a
session's conversation; a result in a background subagent's own transcript carries no list (same exception).

The result's text SHALL stay the text the result holds, empty when it holds only images; no text SHALL be
written in place of an image.

**Reason**: a result of reading an image holds no text, so without the list the result reaches the presentation
layer as an empty one and the image is lost; the bytes stay out because a conversation can hold dozens of
screenshots and the list is sent to every watcher.

#### Scenario: An image the agent read is listed

- **WHEN** the transcript holds a tool result whose content is one PNG image
- **THEN** the result event lists one image with media type `image/png` and the image's size in bytes, and its text is empty

#### Scenario: A screenshot with text lists the image and keeps the text

- **WHEN** the transcript holds a tool result whose content is two text blocks and one JPEG image
- **THEN** the result event's text is the two texts, and it lists one image with media type `image/jpeg`

#### Scenario: A result without images lists none

- **WHEN** the transcript holds a tool result with only text
- **THEN** the result event carries no list of images

#### Scenario: Other blocks are not listed

- **WHEN** a tool result holds an image of another media type, an image without recorded bytes, an image whose bytes are line-wrapped, or a document block, besides one PNG image
- **THEN** the result event lists only the PNG image

#### Scenario: No image bytes reach the presentation layer

- **WHEN** the transcript holds a tool result with an image
- **THEN** no event carries any part of the image's recorded bytes
