## Context

See proposal.md for the motivation. What matters for the approach:

- A device's conversation comes from the transcript (`conversation-follow.ts`, `transcript-follow-service.ts`), where a message appears when it is whole.
- spekterm already injects into each agent at spawn: one settings file shared by all sessions plus per-session environment variables (`agent-injection.ts`, composed in `terminal.ts`'s `#spawn`).
- `conversation.watch` already knows exactly which session a device looks at.

### Measured (2027-01-01, Linux, CLI 2.1.358 unless stated; `sonnet` unless stated)

Seconds from the prompt's submission to a marker appearing in the terminal: "start" and "middle" of a ~180-word paragraph written as one line.

| | start | middle |
|---|---|---|
| nothing registered (3 runs) | 1.5–2.0 | 2.8–3.5 |
| `MessageDisplay` hook, command or http (4 runs) | 3.6–4.2 | the same moment as the start |
| `turn.step` mod, storing (1 run; word by word below) | 1.65 | 3.25 |

- **Word by word, with a stand-in API that sends one word every 100 ms, from the word being sent to it being in the terminal**: median 1,263 ms with the mod storing, 1,266 ms without it; maximum 2,422 and 2,431 ms (70 words each). The review measured the same with an earlier form of the mod (three runs each, medians 1,212–1,261 ms).
- With the mod, a piece is stored about every 100 ms, before or within 0.02 s of the terminal showing it.
- Eight sessions writing at once: the second paragraph's start at 3.5–4.0 s with the mod and 3.9–4.4 s without. No slowdown visible.
- The stored text equals the transcript's text block, compared after trimming both ends, an answer interrupted with Esc included.
- **The entry and the last piece arrive in either order.** A sentence followed by a tool call: the entry was seen 4 s after the sentence was complete in one setup, and before its last piece in another (an earlier form of the mod).
- **A dropped connection is retried inside the same `turn.step` stream**, with the same turn, step and block index, and only opaque chunks between the two attempts. An overloaded error in the middle of a stream is followed by a whole answer that never streamed.
- With the form below and the stand-in API: a sentence before a long tool call is stored whole at once; a retried answer, also one that thinks first, is a new text and the old one is marked abandoned; a gate closed and opened again gives the text from its beginning; Esc marks the response finished 0.1 s before the entry.
- **An interrupted turn reports no hook event** (`agent-events.ts`); the mod's `finally` does run.
- `bufferedAmount` says nothing about a slow phone: over a loopback connection whose reader had stopped, it passed 16 KB only after 2.6 MB had been sent (the review's measurement). The answer to a WebSocket ping does wait for the reader (measured with a paused one).
- `MessageDisplay`'s `message_id` is in no transcript record; a turn's last `MessageDisplay` event can be written after the `Stop` event. Neither matters here; recorded so nobody tries it again.
- `--settings` with a file changed while the session runs: not re-read (4 runs). A hook added to the project's `settings.local.json` is picked up, but that file is the user's.
- Versions: the form below works on 2.1.290, 2.1.300, 2.1.330 and 2.1.358; an earlier form also did on 2.1.345 and 2.1.356. On 2.1.265 the hook is skipped with a line in the debug log; on 2.1.150 the plugin's hooks file is refused, in the log only. **Neither shows a dialog** (an unknown hook name in the settings file does, and waits for Enter). One 2.1.290 run with the mod showed its first word after 25 s; two more with it and two without were normal, so it is taken as the API's delay.
- With `disableAllHooks`, and with `--safe-mode`, the mod is not loaded, with a line in the debug log only; the session starts and answers normally.
- Text a subagent wrote was not stored (the subagent wrote a marked paragraph; the main agent's three texts were all that was stored).
- `$.fs.rename` is missing in 2.1.330 and older: a write to a temporary name followed by a rename stored nothing there, silently.
- Process memory (RSS) 224–241 MB with the mod, 203–225 MB without, four sessions each (average 22 MB more).
- The CLI writes generated type files into the plugin folder's `.claude-plugin/types/` when it loads it. Four sessions sharing one folder did so without a reload.

### Measured with the shipped form (task 1.5, CLI 2.1.358 unless stated)

- Word by word, stand-in API to terminal: median 1,311 ms and maximum 2,426 ms, with the mod and without it (70 words each).
- **The whole application, the real CLI, and the probe's client on the same machine as the phone**: from the API sending a word to the client holding it, median 107 ms, maximum 171 ms (70 words, 69 pieces). The same word in the terminal's output: median 712 ms. The whole entry came 7.2 s after the first word.
- Tool call, dropped connection with and without thinking first, overloaded, reopened gate, Esc: as designed. 2.1.290: works. 2.1.150 and `disableAllHooks`: nothing stored, the session answers normally.
- **Found here:** the first answer's first sentence can end before the mod knows its place; it was then stored only after the tool call's arguments. A newly seen token now stores every text of the response again, ended ones included.
- `/compact`: its summary is not stored. `/clear`: the next answer carries the new conversation's id. `/bg`: the background agent **does** write into the session's place, under its own conversation id, so it is ignored. `claude agents` was not tried; it loads the mod the same way and would be told apart the same way.

## Goals / Non-Goals

**Goals:** the phone shows text while it is written; the terminal is untouched; no cost beyond the mod itself when nobody watches.

**Non-Goals:** a live view at the desktop; streaming thinking, tool input or subagents; replaying live text after a reconnection; a setting.

## Decisions

### D1. A mod with a `turn.step` hook, not `MessageDisplay`

`turn.step` is a stream the hook passes on piece by piece. The hook yields each piece first and stores afterwards without waiting, so the terminal never waits for storage. `MessageDisplay` makes the terminal batch by whole lines for as long as it is registered, which is the one thing the user ruled out. Reading the terminal's screen is ruled out by `agent-event-bridge`.

The mod returns the stream untouched at once for a subagent's step (`e.agentId` set). It looks up its environment variable without holding back the first piece.

### D2. Delivered with `--plugin-dir`, only while remote access is on

The mod's three files are written to `<userData>/agent-live/mod/` at startup, from text in `src/main` (the CLI cannot read inside the asar), and only when their content differs: a rewrite would make running sessions reload it. `--plugin-dir <folder>` is added to the agent's command line when remote access and the event reports are both on at spawn. A session started before remote access was turned on has no live text until it is started again; the phone then works as today.

`InjectionContribution` gains an optional `flags` list, joined after `--settings` by the composer, shell-quoted there.

*Alternative:* `CLAUDE_CODE_PLUGIN_DIRS`. An environment variable is inherited by every `claude` the agent itself runs, whose text would land in this session's place. The flag is not. `SPEKTERM_LIVE_DIR` is inherited, and harmless without the mod. The exception is `/bg` and `claude agents`, which keep `--plugin-dir` (changelog 2.1.142, 2.1.143): each file therefore names the conversation that wrote it (`$.session.id()`, read per response because `/clear` changes it), and the desktop uses only what the session's current conversation wrote. Current means the transcript the agent last reported (`currentTranscriptOf()`), **not** the id it was spawned with, which stays the same after `/clear`. A file that does not match is left for a later look and removed with the place, because that report is read every 400 ms.

### D3. The gate is a file holding a token

`<userData>/agent-live/sessions/<sessionId>/on` exists while at least one device watches the conversation, and holds a token that is new each time it is created. The mod reads it at the start of each response and at most every 500 ms while the response arrives. A new token makes it store the current text again, whole.

Every stored file carries the token. The desktop empties the place before it opens the gate, ignores files with another token, and sweeps the place once more a second after closing it: a piece after a long pause can still be written on an old look at the gate.

Watches are counted per session in the main process, where a conversation watch starts and stops, so a lost connection, a second device and a reloaded window are covered by the existing teardown. **The place is made at spawn and the gate restored from the count**: the self-heal spawns again under the same session id without any watch noticing. Removal at the end of a process happens only when that process is still the session's.

### D4. One file per text, holding all of it so far

A *text* is one run of text chunks; any other chunk ends it. The mod numbers texts for as long as it lives and writes each to its own file: `{ gate, session, text, done, over, dropped }`, always the whole text so far. At most one write per text is under way, and the next starts 100 ms later with whatever is there by then. So a lost, late or repeated write costs nothing, a gate opened again needs no special case, and there is no rename (missing in older versions).

- `done`: the text is complete. Written at once when the next chunk is not text, because tool arguments can stream for a long time after a sentence.
- `over`: the whole response is finished, also by an interruption (`finally`).
- `dropped`: the response was asked for anew, so every text it wrote before is abandoned. Recognized from every chunk that has a block index, not only text: the index goes back, the same block changes its kind (the second attempt thinks first), or a text block that had ended starts again.

*Before the review* each piece was a file of its own, numbered by turn, step and block. That joined a retried answer to the abandoned one, lost the beginning when a phone reconnected, and held back the end of a sentence until the tool call's arguments had streamed.

The reader looks every 50 ms while the gate is open and, in addition, right before a transcript update is processed. A file that does not parse is being written and is left for the next look. Files are deleted once `over` or `dropped`, and **their names are remembered while the gate is open**: an abandoned text is written once more when its response finishes, and must not come back as a new one. A timer and no watcher: the place holds a few files, and silent watchers have cost this repository two incidents.

### D5. Each watch has its own positions and its own endings

`agent-live.ts` holds the current texts of a session. A text leaves it when it is `dropped`, or two seconds after `over`; a watch that starts later never gets it, and a dropped text is never sent to a watch that was sent none of it. Every watch keeps, for itself, which ids it was sent, how far, and which it has ended, because each watch has its own transcript follower and two watches see the same entry at different moments. An event is `text.slice(sent)` with `offset: sent`; joining late and catching up are the same operation. Whitespace alone is not sent.

**Pace.** After a `conversation.live` event the connection sends a WebSocket ping and sends nothing live until a pong comes back for that ping **or any ping sent after it** (a client may answer only the latest of several pings, and the liveness check sends its own); then everything gathered meanwhile goes out as one event. The state belongs to the connection, not to the watch, so switching conversations does not start a second one. So a connection carries at most one live event at a time and the phone gets text as fast as it takes it, whatever the path: the pong comes from the phone through the relay too. The phone's WebSocket library answers pings by itself, which the existing liveness check already relies on. `RemoteConnection` gains this as one method. Endings are not held back.

*Rejected:* `bufferedAmount` (measured above).

**Recommendation on networks: no limit to the same network.** The text is small (a few hundred bytes per event) and the pace rule adapts it, down to whole messages on a very slow line. A limit would need a rule for what "same network" means over VPN and relay and would take the feature away exactly where waiting hurts. The user decides at the review of this change.

### D6. Which entry ends which text

Per watch, an entry *fits* a text when, both trimmed, they are equal, or the text is not `done` and the entry begins with it. Each entry ends at most one text and the other way round, oldest first.

- **The entry comes second:** the ending (`entry: <uuid>`) goes out just before the update.
- **The entry came first:** the watch remembers the text entries of its last updates, up to 20, that ended no text. They are taken from the update **before** `resumeFrom` shortens it: a phone that reconnects with `afterUuid` is not sent the entries it holds, and those are the ones that matter. A text that fits one is held back. Once it is `done` and still fits, it is taken as that entry's and never sent; when it grows past it, it is sent from position 0.
- **No entry comes:** `dropped` ends the text at once; otherwise two seconds after `over`. Counting from `done` would be wrong, since the entry can wait for the tool arguments. If the mod stops in the middle, the wait state leaving `busy` plus two seconds is the fallback; the process's end is covered by `conversation.ended`.
- **The follower moves to another transcript or resets:** the device drops every live text on a replacing update (D7), so finished texts are forgotten, a text still being written is sent again from position 0 after the update, and the remembered entries are replaced by that update's own. For the same reason nothing live is sent before a watch's first update.

### D7. The protocol: one event, no operation

`conversation.live`: `{ sessionId, id, offset, text }` or `{ sessionId, id, ended: true, entry? }`.

- `id` is opaque and is **not** an entry's `uuid`: it must never be used as `afterUuid`. `entry` is the `uuid` of the `text` entry that follows.
- `offset` counts UTF-16 code units. An event whose `offset` is not the length held for that id: drop that id's text and ignore it until an event with `offset: 0`. An ending for an unknown id is ignored.
- Live texts are shown after the entries, in the order their ids first appeared.

**Support is not announced in `operations`**, which lists operations only. The app needs no announcement: without the event it shows whole messages, which is also what it shows when a supporting desktop has no live text for that session, so "supported" would promise nothing. An older app ignores the event.

The client's obligations: keep a text on screen until its named entry has been applied, then show only the entry; drop all live texts when the watch ends, the connection is lost or a `reset: true` update arrives; never store them; show unfinished Markdown safely and treat the text as untrusted, like an entry.

### D8. Measure on the real phone as early as possible

The stop point comes after the mod, the reader and a plain sending of the event, before the ending rules, the pace, the acceptance and the docs. It needs a build of the app that shows the event; that is work in the app's repository, handed over with the event's format. The dev build has its own data directory, so the phone is paired with it separately, and its port must not be the running app's.

Measured by filming both screens, five long answers (at least 10 s of writing) each on the same Wi-Fi and away from it (mobile network, relay or VPN, whichever the user uses):

For this build the app drops every live text when a `text` entry arrives, because the desktop does not send endings yet, and the numbers away from Wi-Fi are taken without the pace rule.

- from the first words in the terminal to the first words on the phone: median at most 1 s on Wi-Fi, 2 s away;
- from the first words on the phone to the whole entry on the phone: the gain. Median at least 5 s.

If one fails, the change stops and the user decides.

**Outcome (2027-01-01): passed, the user said to go on.** Measured by the app's repository on the user's phone, away from home over a direct VPN connection, before the pace and the ending rules: two answers of about 1,900 characters. First words on the phone 0.06 s after and 0.08 s before the terminal (clock error up to 0.35 s); the whole entry 25.8 s and 27.0 s after the first words. Two answers instead of five, from logs instead of film, and **not on Wi-Fi**: the user went on knowing this.

## Risks / Trade-offs

- [The mod API is young and may change] → every failure found so far degrades to whole messages; the lessons file says what to re-measure on a CLI upgrade; a unit test runs `register` against a stand-in for `$`, and the acceptance probe's stand-in agent does not run mods, so **the real CLI is covered by dogfooding only**, stated in the spec coverage table.
- [A managed policy refuses `--plugin-dir` and the agent does not start] → the changelog shows such a policy exists (`disableSideloadFlags`), not measured here. Only users with remote access on are affected, and turning it off is the way out; documented.
- [spekterm's mod appears in the agent's `/plugin` list] → named and described so it explains itself.
- [Text on disk] → the same text is in the transcript already; the place is in `userData`, removed as described in the spec.
- [About 20 MB per agent] → only with remote access on.
- [A text is written again in full every 100 ms] → a 20 KB answer is a few MB of small writes over its length, only while a phone watches.
- [A chunk the mod cannot read inside one text, such as a citation] → it splits the text and the first half counts as abandoned; the entry is whole. Not expected in an agent's own answers.
- [`$.env.get` never settling] → the text is then never stored; the response is not waited on it.
- [A short text equal to an earlier unmatched entry] → it is held back and the entry is already on the phone; nothing is lost.
- [Saving the mod's files while sessions run reloads them] → only when an update of spekterm changed them, at startup, when no session of ours is running.

## Migration Plan

Additive. An older app ignores the event; an older desktop never sends it. Rollback: remove the contributor; nothing stored outlives a start.
