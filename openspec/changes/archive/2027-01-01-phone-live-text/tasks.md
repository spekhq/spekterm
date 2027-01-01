## 1. Obtaining the text at the desktop

- [x] 1.1 `src/main/agent-live-mod.ts`: the mod's three files as text (design D1, D3, D4; the measured form is the starting point) and the function that writes them to `<userData>/agent-live/mod/` only when they differ. Verify: unit tests that run the compiled `register` against a stand-in `$`: every chunk is yielded before anything is stored; all are yielded when storing or reading the environment rejects or never settles; nothing is stored while the gate is closed; a gate opened midway, and one closed and opened again, store from the text's beginning; a non-text chunk marks `done` at once; a block index that goes back, a block that changes its kind and a text block that starts again each mark the earlier texts `dropped` and start a new one, while a tool call's start and arguments do not; an abandoned generator marks `over`; a subagent's step and thinking store nothing; one write at a time per text
- [x] 1.2 `agent-injection.ts`: `flags` on a contribution, joined and quoted by the composer. Verify: unit tests, including a path with spaces and a quote, and that no `flags` gives today's command line byte for byte
- [x] 1.3 The contributor: `--plugin-dir` and `SPEKTERM_LIVE_DIR` while remote access and the event reports are on, registered in `terminal.ts`'s `#spawn` after the event bridge; the place made at spawn with the gate restored from the watch count, removed when the session's own process ends, all places cleared at startup. Verify: unit tests for each switch, for a self-heal while watched, and for a late exit of the replaced process
- [x] 1.4 `src/main/agent-live.ts`: the gate and its token counted per session, the 50 ms reader, files that do not parse, another token or another conversation ignored, names remembered after deletion, the sweep after closing (design D3, D4). Verify: unit tests over a temporary directory for each of these, and for text written after `/clear`
- [x] 1.5 Measure on the real CLI and record in design.md: whether `/bg` and `claude agents` write into the session's place, and that what they write is ignored; compaction; the stand-in API cases of the prototype (tool call, dropped connection with and without thinking first, overloaded, reopened gate, Esc) with the final mod; the same mod on the oldest supported version, on 2.1.150 and with `disableAllHooks`; the word-by-word terminal times with and without it. Verify: the numbers are in design.md, and the medians with and without differ by less than 50 ms

## 2. The stop point

- [x] 2.1 `docs/remote-protocol.md`: the event and the client obligations (design D7), marked as not final until 3.4; give them to the session working on it in the spekterm-android repository, or hand them off when none runs. Verify: the message is delivered, or the handoff's receipt is `accepted`
- [x] 2.2 `conversation.live` from `conversation.watch`, sending only, with per-watch positions. Verify: unit tests for the first three scenarios of the `remote-protocol` delta
- [x] 2.3 **Stop point** (design D8). Needs the app build from the spekterm-android repository. Pair the phone with the dev build on its own port, film both screens, five long answers on Wi-Fi and five away. Verify: the numbers are in design.md and the user has said to go on (done with two answers away from Wi-Fi, by the user's decision)

## 3. Ending and pace

- [x] 3.1 Which entry ends which text, per watch, and the ways a text ends without one (design D6). Verify: unit tests for every scenario of the requirement on endings, plus: a very short text, two equal sentences in a row, a text that begins like an earlier entry and grows past it, a reconnection with `afterUuid` during a tool call, a watch that starts after a text ended, `/clear` in the middle, the mod stopping in the middle
- [x] 3.2 The reader looks right before a transcript update is processed. Verify: a unit test where the last piece and the entry are on disk at the same look
- [x] 3.3 At most one piece under way per connection, by a ping with its own payload, on direct and relayed connections, without touching the liveness count's meaning (design D5). Verify: unit tests with a client that stops reading: one piece, then one piece with the rest; a client that answers only the latest ping; switching conversations with a piece under way; the liveness tests stay green
- [x] 3.4 The protocol text made final; tell the spekterm-android repository what changed since 2.1. Verify: `npm test`, with the document's test extended to look for the event

## 4. Acceptance

- [x] 4.1 `scripts/probe-remote.mjs`: the stand-in agent writes the mod's files while the gate exists. Check: pieces before the entry; the entry first, then no piece; an abandoned text followed by a new one; a second watch begins at 0; a reconnection in the middle begins at 0; the ending names the entry and precedes the update; unwatching closes the gate and empties the place; with remote access off the agent's arguments hold no `--plugin-dir`. Verify: `npm run probe:remote`
- [x] 4.2 Control groups, each shown to turn the named check red: store before yielding; gate always open; no memory of earlier entries; end after the update; number texts by block; send a late watch from the current position; do not wait for the pong
- [x] 4.3 Register the change in `COVERED_CHANGES` with a row per scenario; those only the real CLI can show are marked as carried by 1.5 and dogfooding. Verify: `npm test`
- [x] 4.4 `npm run typecheck`, `npm run lint`, `npm test`, `npm run probe:remote`, `npm run probe:agent-view`, all green

## 5. Docs

- [x] 5.1 `docs/lessons/transcript.md`: why not `MessageDisplay`, the measurements, the version notes, what to re-measure on a CLI upgrade. Verify: the section exists and CLAUDE.md's reading table names the new modules
- [x] 5.2 The website's remote access page in both languages: text appears as it is written, needs a recent Claude Code, sessions started before remote access was turned on need a restart, and what to do where a policy refuses added plugins. Verify: `(cd site && npm ci && npm run build)`
- [x] 5.3 `CLAUDE.md`: one bullet under Remote access with the rules that fail silently (yield before storing; never `MessageDisplay`; the flag, not the environment variable; `done` is not `over`). Verify: `npm test`
