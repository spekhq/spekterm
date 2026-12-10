## 1. Receiving `agent` (main process)

- [x] 1.1 `src/main/teammate-inbox.ts`: `readOffer` marks an offer whose `agent` key is present as an agent's
      (D1); the name only from a string `agent.name` non-empty after `normalizeAuthored`, the id only when it matches
      `SERVER_ID`. `Offer` and `IncomingEntry` gain `fromAgent?: true`, `agentName?`, `agentId?`, written by `#store`
      and dropped by `#stripped`; `parseIncoming` keeps `fromAgent` only when `true` and the others only as strings
- [x] 1.2 `#deliver`: with `entry.fromAgent`, `actor` is `entry.agentName ?? ''` (never `from.displayName`) and
      the provenance carries `fromAgent: true` (D2); without it, unchanged
- [x] 1.3 `src/main/intake-schema.ts`: `DeliveryProvenance.fromAgent` → `IntakeVerified.fromAgent`, from
      provenance only; `src/main/intake-store.ts` `withSafeSchedule` keeps it only when `true`
- [x] 1.4 `teammate-inbox.test.ts`: an offer from the member themselves with `agent` is stored, acknowledged and
      delivered once with `fromAgent` and the agent's name as actor; the same offer without `agent` is delivered as
      today, with no `fromAgent`; `agent` without a name, with a name of only U+200B, `agent: null`, `agent: []` and `agent: { name: 5 }` → delivered with
      `fromAgent` and an empty actor, never the member's display name; an `acked` entry with `fromAgent` survives a
      reload while the inbox is full and is delivered with it later
- [x] 1.5 Intake schema / store tests: a payload field `fromAgent: true` in a drop-point delivery does not reach
      `verified`; `fromAgent` other than `true` on disk is dropped on load

## 2. Presentation

- [x] 2.1 `src/main/intake-projection.ts`: `IntakeView.fromAgent?: true` from `verified.fromAgent` (D3);
      projection test
- [x] 2.2 `src/renderer/src/shell/intake/IntakeOverlay.tsx`: `intake.fromAgent` badge instead of `intake.teammate`
      when `adapter === 'teammate' && fromAgent`; dictionary keys in `en.json` / `zh-TW.json`
- [x] 2.3 `src/main/intake-notify.ts` `buildPayload`: `intake.notify.singleAgent`, and `singleAgentNoName` when
      the reduced actor is empty, for a single item with `verified.fromAgent` (D4); both dictionaries;
      `intake-notify` test (an agent item names the agent and not the user's name, a nameless one uses the no-name
      copy, a teammate item keeps `single`)
- [x] 2.4 Report-failure copy without "teammate" (D4): `rejectReason.TEAMMATE_REPORT_STOPPED` (its "a teammate's
      handoff" half) / `TEAMMATE_REPORT_NOT_SENT` and `notify.teammateReportTitle` in both dictionaries; a no-name variant of
      `notify.teammateReportFailure` used when `senderName` is empty; the agent-facing reasons of
      `TEAMMATE_REPORT_STOPPED` / `TEAMMATE_REPORT_NOT_SENT` in `src/main/agent-protocol-copy.ts`; update tests that
      pin the old wording
- [x] 2.5 Decline hint: for an item with `fromAgent`, `intake.declineReasonHint` names "your agent" (an agent
      variant of the hint, never an empty `{{sender}}`); both dictionaries
- [x] 2.6 `src/main/remote-host.ts`: `fromAgent` passes through in `inbox.list` (D5); test that the agent item
      carries it and others do not. `docs/remote-protocol.md`: `Item` lists `fromAgent?` with its meaning (actor: the agent's
      name or empty, never the member's own)

## 3. The report paragraph

- [x] 3.1 `src/main/handoff-ticket.ts` `ticketResolutionFor`: the teammate link carries `fromAgent: true` from
      `verified.fromAgent`; `session-store.ts` `PersistedSession.teammateHandoff.fromAgent?`, kept by
      `parseTeammateHandoff` only when `true`; `session-create.ts` passes it to `addProvisional` unchanged
- [x] 3.2 `src/main/handoff-injection.ts` `reportKindOf` → `'teammate-agent'` for such a link with reports open;
      `src/main/handoff-intro.ts` `ReportKind` and `agentReportLines()` (D6 wording, the limit from the constant),
      handled explicitly in `reportLines`
- [x] 3.3 Tests: `handoff-intro.test.ts` — the agent variant is no longer than the lineage variant, names neither a
      teammate nor a parent, and carries the secrets sentence; `reportKindOf` returns it only with `fromAgent` and
      open reports; `session-store` round-trips `fromAgent`; `handoff-ticket` copies it;
      `session-create.test.ts` — a ticket with `fromAgent` gives a provisional record with `fromAgent` at spawn
      (next to the existing teammate case)

## 4. Acceptance

- [x] 4.1 `scripts/probe-team.mjs` `runAgentReceive` (the stand-in's `offer(id, overrides)`): one agent offer
      (`from` = the member) and one teammate offer; the agent row shows `intake.fromAgent` and the agent's name and
      not `intake.teammate`, the teammate row the reverse; a drop-point file declaring `fromAgent: true` shows
      neither label; Accept into a chosen folder fills the prompt and does not send it; the session's first
      introduction holds the agent report paragraph; the Sent tab lists neither
- [x] 4.2 `scripts/team-control-groups.mjs`: update `label-from-origin-kind` to the new badge JSX; add mutations —
      `readOffer` ignores `agent` (1.4 and the probe's label turn red), `parseIntake` reads `fromAgent` from the
      payload (the drop-point assertions turn red), `reportKindOf` ignores `fromAgent` (3.3 and the probe's
      introduction assertion turn red), `index.ts` feeds `handoff.incoming` into the Sent store (the probe's Sent
      assertion turns red); run each and record the result
- [x] 4.3 `scripts/scenario-coverage.test.mjs`: register `agent-sent-handoff`; one row per **new** scenario (the
      scenarios copied unchanged into the MODIFIED requirements keep their existing rows), with `greenIfAbsent` and
      `mutation` from 4.2 (the Sent row `greenIfAbsent: true`); re-read the existing rows of the modified scenarios
      against their assertions
- [x] 4.4 Check the stand-in's offer shape against spekterm-server's implemented `handoff.incoming` (once
      `agent-access` is implemented there) and align it — checked against spekterm-server f4e596c
      (`test/agent-handoffs.test.ts`): `agent: { id: a_<32 hex>, name }`, `from` the member, `clientId` `a-` + 32
      base32; the probe's `agentOffer` uses that shape. Agent handoffs skip `seq`s in the sender feed: `teammate-sent.ts`
      only compares `seq`s, never assumes them contiguous
- [x] 4.5 `npm run typecheck`, `npm run lint`, `npm test`, and `probe:team` (the receiving sections)

## 5. Documentation

- [x] 5.1 `site/src/content/docs/docs/using/teams.md` and `site/src/content/docs/zh-tw/docs/using/teams.md`: a
      handoff from your own agent (through the team server) is labelled "From your agent", is third-party text, never
      appears in Sent, and its session's agent is told its reports go back to that agent (the line saying reports go
      to your teammate covers only a teammate's handoff)
- [x] 5.2 `CLAUDE.md` Teams paragraph: one sentence on the agent label (adapter **and** a verified mark, never a
      payload field; actor never the member's own name)
