## Why

A phone watching an agent session sees each message only once it is whole: the desktop follows the transcript, and the agent writes a message there when it is done. On a long answer the phone shows nothing for many seconds while the terminal is already filling up. The user wants the phone to show the text as it is written when the connection is fast enough, and **the desktop to behave exactly as it does today**.

The obvious source, Claude Code's `MessageDisplay` hook, fails that condition: once registered, the terminal shows a paragraph only when the whole paragraph is complete (measured, CLI 2.1.358; `async` does not help, and the injected settings file is not re-read while a session runs, so it cannot be turned on only for a phone). A Claude Code mod that listens to the model's response (`turn.step`) gets the same text without touching what the terminal shows (measured on the same version).

## What Changes

- While remote access is on, each agent session spekterm starts carries a small mod of spekterm's own. It passes the model's response through unchanged and, **only while a device watches that session's conversation**, also writes the text so far to a place only that session uses.
- A device watching a conversation receives the text being written as a new event, `conversation.live`, a few times a second. When the whole message arrives, the desktop says which entry replaces it.
- On a slow connection the desktop sends less often, never a growing queue; with no mod (an older CLI, a session started before remote access was turned on, a policy that turns mods off) the phone works as it does today.
- Early, before the rest is built, the delay is measured on a real phone. If it is not clearly better than waiting for the whole message, the change stops there.
- Nothing changes on the desktop: not the terminal, not the conversation view, no new setting.

## Capabilities

### New Capabilities

- `agent-live-text`: how the desktop obtains the text an agent is writing, when it does, and what that must never change.

### Modified Capabilities

- `remote-protocol`: a device watching a conversation receives the text being written, and learns when a whole entry replaces it.

## Impact

- `src/main/`: a new module for the mod's files and the per-session place, one for reading it, `agent-injection.ts` (a contributor can add a CLI flag), `terminal.ts`, `remote-host.ts`, `remote-protocol.ts`, `remote-service.ts`.
- `docs/remote-protocol.md`: the event and a client obligation. Additive within protocol version 1; no new operation.
- The companion Android app (its own repository) must show the event. An app that does not know it ignores it.
- No new dependency, no new network API. Each agent process uses about 20 MB more memory while remote access is on (measured, four against four).
- Out of scope: the desktop's conversation view, subagents' text, thinking, tool calls as they are written.
