## Why

spekterm-server's change `agent-access` lets an agent outside spekterm (ChatGPT, Codex, Grok, Muse) hand work into its
own member's spekterm inbox through an MCP endpoint, authenticated by an agent key the server admin issues. The server
delivers such a handoff as an ordinary `handoff.incoming` whose `from` is the member **themselves**, plus a new
optional field `agent: { id, name }`. Today spekterm shows it as a teammate's handoff sent by the user's own display
name: "Teammate · Sam". If the key leaks, whoever holds it writes a body meant to persuade, and spekterm presents
it as the user's own words (spekterm-server design D13). The server's documentation will tell admins to issue keys
only to members whose spekterm shows the right label, so this change has to ship before keys are handed out
(spekterm-server design D14).

## What Changes

- **An offer carrying `agent` is read and kept.** Any `agent` field marks the offer as an agent's. The name is
  used only when it is a readable string, and an unreadable `agent` still marks it, without a name, so it is never
  lost and never shown as the member's own. The mark is stored with the hidden entry and survives a restart.
- **The inbox labels it "From your agent".** The row shows a "From your agent" badge instead of "Teammate", with
  the agent's name (the key's name, normalized as authored text) as the actor, and never the user's own name. The badge comes from a field only the
  receiving code sets (`fromAgent`, a verified fact), with the `teammate` adapter required. The origin kind and a
  file in the shared drop point cannot produce it, the same rule the teammate label follows.
- **The body stays third-party text.** The item goes through the acceptance gate, the full body is shown, the user
  confirms the folder, and the first prompt is filled in and **not sent** (`isFirstPartyBody` false), as for any
  teammate's handoff. Acknowledging, declining, reporting `taken` / `done`, and expiry are unchanged: the server
  answers the outside agent's `get_handoff` from them.
- **The notification says it too**: a single new item notifies as "<team> · your agent <name> — <title>", not as
  "<team> · <the user's own name> — <title>". The fixed copy of the "reports did not reach the sender" trace,
  notification and receipt stops saying "teammate".
- **The agent working on it is told where its reports go.** A session opened from such a handoff gets a report
  paragraph stating that reports go back to the outside agent that sent it, not to a teammate, and that a report
  must not carry credentials or secrets. The paragraph is no longer than the lineage variant (667 against 699
  characters), so the introduction's budget holds.
- **A paired phone can tell it apart**: `inbox.list`'s `Item` gains an optional `fromAgent: true`, which is additive,
  and the protocol stays version 1. The Android app showing it is a follow-up in that repository, not part of
  this change.
- **A self-sent handoff is an inbox item, never a Sent record.** No receiving rule drops or reclassifies an offer
  because `from` is the member themselves, and the Sent list stays fed only by `handoff.sync` / `handoff.status`,
  which never carry these handoffs. Tests pin both.
- Website docs (both languages) describe the label in the Teams page.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `teammate-handoff`: the receiving requirement gains the agent case. Its label, actor and notification change,
  and its third-party handling stays as before. Also: an offer from oneself is an inbox item.
- `handoff-completion`: the report paragraph gains the agent variant.
- `teammate-handoff-return`: the session's link records the agent mark, and the first-start scenario expects the
  paragraph for its kind. The Sent list never shows an agent's handoff.
- `remote-protocol`: `inbox.list` items carry `fromAgent` for an agent's handoff.

## Impact

- `src/main/teammate-inbox.ts` (read, store and deliver `agent`), `src/main/intake-schema.ts` (verified
  `fromAgent` from provenance only), `src/main/intake-projection.ts` (view field), `src/main/intake-notify.ts`
  (agent copy), `src/main/handoff-ticket.ts` / `session-store.ts` / `session-create.ts` / `handoff-injection.ts` /
  `handoff-intro.ts` (report paragraph variant), `src/main/agent-protocol-copy.ts` (receipt reasons without
  "teammate"), `src/main/remote-host.ts` (field passes to a device),
  `src/renderer/src/shell/intake/IntakeOverlay.tsx` (badge), `src/shared/i18n/en.json` / `zh-TW.json`.
- `docs/remote-protocol.md` (`Item.fromAgent`), `site/src/content/docs/docs/using/teams.md` and its `zh-tw` copy.
- Tests: `teammate-inbox.test.ts`, `intake-schema` / projection / notify tests, `handoff-intro` /
  `session-create` tests, `probe:team` (a new receiving section), `scripts/team-control-groups.mjs` mutations,
  `scripts/scenario-coverage.test.mjs` rows.
- Depends on spekterm-server's `agent-access`, still a proposal there: the stand-in's offer shape is checked against
  its implementation before this change is archived.
- No protocol version change, no new dependency, no new network surface. Works with servers that never send
  `agent`: their offers are handled exactly as today.
- Follow-up outside this repo: spekterm-android shows `fromAgent` (a handoff once this ships).
