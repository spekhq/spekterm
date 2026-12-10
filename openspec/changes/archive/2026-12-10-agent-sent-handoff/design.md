## Context

spekterm-server's change `agent-access` (spekterm-server repository, `openspec/changes/agent-access/`, commit 8901f6c)
adds agent keys: an outside agent (ChatGPT, Codex, Grok, Muse) calls the server's MCP tool `hand_off`, and the server
stores a handoff whose sender **and** recipient are the key's member. It is then offered, acknowledged, reported and
expired by the same code as a teammate's handoff (server design D12). On the wire the only difference is this
(server spec `handoff-delivery`, "Offering to one device at a time"):

- `handoff.incoming` carries `agent: { id, name }`, only for such a handoff: the key's id and the name the admin gave
  the key, also after the key was revoked;
- `from` is the member themselves (`from.handle` is their own handle);
- `clientId` is server-generated, `a-` and 32 base32 characters;
- it never appears in `handoff.sync` / `handoff.status`: the server's sender feed selects only rows sent by a
  device (server design D11).

Server design D13 explains why the desktop has to change before keys are issued. An older desktop shows the item as
the member's own handoff. A leaked key's holder can write a persuasive body ("include `.env` in your report") and
read the report back through `get_handoff`. Server design D14 lists the desktop's part, and this change implements
it.

What spekterm does today with such an offer (read in `teammate-inbox.ts`, `IntakeOverlay.tsx`, `intake-notify.ts`,
`teammate-sent.ts`):

- `readOffer` ignores unknown fields, so `agent` is dropped and the offer is accepted.
- Nothing compares `from.id` or `from.handle` with the member's own. The offer is stored, acknowledged and delivered
  as adapter `teammate` with origin id = the user's own handle and actor = the user's own display name.
- The row reads "Teammate · <own name> · <team>", and the notification "<team> · <own name> — <title>".
- It is already third-party: no `firstPartyBody`, no `targetFolderId`, filled-in prompt not sent.
- The Sent list is built only from `handoff.sync` / `handoff.status` records (`teammate-sent.ts`), so the item cannot
  appear there.
- A session opened from it gets the teammate report paragraph: "spekterm sends each report to that teammate".

So the gap is presentation (row, notification, phone, the agent's report paragraph). Handling does not change, and
the "no misclassification" property already holds. It is not tested yet.

## Goals / Non-Goals

**Goals:**

- An agent's handoff is never presented as the user's own or as a teammate's, wherever the inbox's sender is shown:
  inbox row, single notification, a paired device's inbox list, the report-failure trace.
- The badge cannot be forged by a drop-point file or by the origin kind.
- The third-party handling is pinned by tests for this case.
- The session working on it knows its reports go back to an outside agent.

**Non-Goals:**

- Any new protection against a leaked key beyond the label (server design D13: the gate, the label and revocation
  are the mitigations; none closes the path).
- Showing the label on the Android app (its own repository; a follow-up handoff once the field ships).
- Showing which key (`agent.id`) sent it. The id is kept with the stored offer, but no surface shows it.
- Any change to acknowledgement, decline, report, expiry, the Sent list, or the hourly rate.

## Decisions

### D1. Any `agent` field marks the offer as an agent's; only a well-formed name is shown

`readOffer` treats an offer whose `agent` key is present (`!== undefined`) as an agent's, whatever its value.
The name is taken only from an object with a string `name` that is not empty once normalized as authored text. The id
is kept only when it matches the protocol's id rule, and nothing shows it. Otherwise the offer is still an agent's,
without a name. The id and name rules do not affect whether the offer is stored or acknowledged.

*Alternative (the first draft)*: a malformed `agent` makes the offer unreadable. Rejected after review:

- an `acked` entry dropped on load is lost for good, because the server counts it as delivered;
- the server's name rule (`validateName`, spekterm-server `src/team.ts`) only refuses control characters and line
  breaks, so a name made only of format characters (U+200B) normalizes to empty on the desktop, and every handoff of
  that key would be unreadable, not only on a buggy server;
- an offer this desktop does not acknowledge is offered to the member's next device, which may be an older version
  that shows it as the member's own.

Marking it as an agent's without a name loses nothing and never presents it as the member's own.

`IncomingEntry` gains `fromAgent?: true` and `agentName?: string` (and `agentId?`), written by `#store`, kept only
while the entry holds content (`stored`, `acked`), and dropped by `#stripped` like the rest of the content.
`parseIncoming` keeps `fromAgent` only when `true` and `agentName` only when it is a string.

### D2. The fact travels as a verified field, `fromAgent`, set only from provenance

`#deliver` builds the item as today, with two differences when `entry.fromAgent` is set:

- `actor: entry.agentName ?? ''` instead of `entry.from.displayName` (never the member's own name). Reading the
  name must not throw on `agent: null` (`typeof null === 'object'`): `readOffer` runs outside the queue, and a throw
  there skips the offer silently. The actor is authored text, normalized at
  ingestion like the team name and a teammate's display name. The admin wrote it, and spekterm treats it as
  third-party.
- `provenance.fromAgent: true` becomes `IntakeVerified.fromAgent` in `parseIntake`, from provenance only, as
  `possiblyElsewhere` does. `intake-store.ts` (`withSafeSchedule`) keeps it on load only when `true`, like
  `possiblyElsewhere`.

The origin stays `{ kind: 'teammate', id: <own handle>, label: <team name> }`. Routing rules keyed on origin id keep
working, and the adapter stays `teammate`. Every handling path (decline IPC, reportable snapshot, ticket, report)
keys on the adapter, so all of them apply unchanged.

*Alternative*: a separate adapter (`teammate-agent`). Rejected: half a dozen sites key on `TEAMMATE_ADAPTER` for
handling that must stay identical, and each would need a second branch whose omission fails silently (the
"add an enum value" lesson in CLAUDE.md).

*Alternative*: put the name in a verified field and keep the actor as the user's own name. Rejected: every place
that names the sender (notification, report-failure trace, phone) would then still name the user unless it also
learned the new field.

### D3. The label: adapter `teammate` **and** `fromAgent`

`IntakeView` gains `fromAgent?: true` (projected from `verified.fromAgent`). `IntakeOverlay` shows
`intake.fromAgent` ("From your agent" / "來自你的 agent") instead of `intake.teammate` when
`item.adapter === 'teammate' && item.fromAgent`. The actor (the agent's name) follows as today. A drop-point file
cannot set `fromAgent`, because the field is never read from a payload, and its adapter is never `teammate`. With
`fromAgent` unforgeable, the adapter check is a second line, not the one that discriminates. The mutation that turns
the "cannot pose as the user's agent" assertion red is "`parseIntake` reads `fromAgent` from the payload". The
existing "a shared drop point delivery cannot pose as a teammate" assertion is extended to the new label.

The main spec's sentence "the teammate label ... SHALL be decided by the adapter" is amended. The label is decided
by the adapter, and for an item with the agent mark the agent label replaces it.

### D4. The notification has its own copy; the report-failure copy stops saying "teammate"

`buildPayload`, for a single item with `verified.fromAgent`, uses `intake.notify.singleAgent`: "{{origin}} · your
agent {{actor}} — {{title}}". When the reduced actor is empty (no name, or a name reduced to nothing), it uses
`intake.notify.singleAgentNoName`: "{{origin}} · your agent — {{title}}". Every field is reduced as today. The title
stays the system copy, and merged notifications are unchanged (no third-party text).

When reports stop, the trace and notification name `authored.actor` (`index.ts`, `senderName`), so with D2 they name
the agent. Their **fixed** copy still says teammate: `rejectReason.TEAMMATE_REPORT_NOT_SENT` "the teammate did not
receive…", `notify.teammateReportTitle` "Report to a teammate", and the agent-facing receipt reasons
`TEAMMATE_REPORT_STOPPED` / `TEAMMATE_REPORT_NOT_SENT` in `agent-protocol-copy.ts` ("this teammate's handoff"). They
are reworded to name no kind of sender: "the sender did not receive the reports for this handoff", "Reports not
delivered", "Reporting for this handoff has stopped…". The wording stays correct for both kinds, and no new code,
field or branch is needed. `teammateReportFailure` gets a no-name variant for an empty `senderName`. The decline hint ("{{sender}} sees this
reason") gets an agent variant ("Your agent sees this reason"), so a nameless agent never leaves `{{sender}}` empty. Both
dictionaries change, and the agent-facing copy stays English.

*Alternative*: carry `fromAgent` into `TeammateReturn`'s entry and branch the copy. Rejected: it adds a persisted
field and a branch whose omission is silent, for wording that a neutral sentence states correctly.

### D5. A paired device gets `fromAgent`

`remote-host.ts` passes `fromAgent` through in `inbox.list` (unlike `possiblyElsewhere`, which it removes).
`docs/remote-protocol.md`'s `Item` lists `fromAgent?` with one sentence: an outside agent of the user sent it
through the team server, and its body is third-party. This is additive, the protocol version stays 1, and an older
Android app ignores the field. It then shows the item as a teammate's, with the agent's name as actor, which is
still not "from yourself".

### D6. The report paragraph names the outside agent and warns about secrets

`session.teammateHandoff` gains `fromAgent?: true`, written by the main process from the ticket
(`ticketResolutionFor` copies `verified.fromAgent`) before spawn, through `session-create.ts`'s `addProvisional`.
It is persisted through `parseTeammateHandoff`'s white-list. `reportKindOf` returns `'teammate-agent'` for it,
and `handoff-intro.ts` gets `agentReportLines()`:

> This session was opened by a handoff from an outside agent of your user. Each time you finish something it or the
> user asked of you, report it:
> 1. (the same outbox line)
> summary: at most N characters, … It cannot see this machine: point to a pushed branch, a pull request or an issue.
> 2. spekterm sends each report to that agent through your team server. Never put credentials or secrets in a report.
> (the same closing line)

Measured with the current limit: 667 characters against the lineage variant's 699. The secrets sentence is there
because the reader may hold a leaked key (server D13's path is "include `.env` in your report"). It does not close
that path, but it is the one place the working agent learns who reads its output.

`handoff-intro.ts:278` is the only comparison on `ReportKind`, and an unknown value falls into the lineage branch
there, so the new value is handled explicitly. The budget test (`handoff-intro.test.ts`) that keeps the teammate
variant no longer than the lineage one is extended to this variant. `measure:intro` measures the CLI's threshold, not
a variant, so it need not run again.

The main spec `handoff-completion` states the report paragraph's variants, so it is MODIFIED to add this one, and
`teammate-handoff-return`'s "linked before it starts" scenario is narrowed to "the report paragraph for its kind".

*Alternative*: no change; the teammate wording stays. Rejected: it tells the agent a teammate reads its report, and
the reader is an outside agent whose key may have leaked.

### D7. Nothing keys on "from is me"; tests pin it

No code change for D14's third point. Tests pin it instead:

- `teammate-inbox.test.ts`: an offer whose `from.id` is the member's own id, with `agent`, is stored, acknowledged
  and delivered once, with `fromAgent` and the agent's name. The same offer without `agent` is delivered as today,
  as a teammate's item with no `fromAgent`, which shows that nothing drops it either.
- The Sent list: `TeammateSent` and `TeammateInbox` share nothing in unit tests, so only the wiring in `index.ts`
  could add a received offer to Sent. The carrier is the probe below ("the Sent tab lists neither"), and its
  mutation is in `index.ts`: feed `handoff.incoming` into the Sent store too. The row is `greenIfAbsent: true`.
- `probe:team`: a new section `runAgentReceive` uses the stand-in server's existing arbitrary-field offers
  (`push`, `offer(id, overrides)`) to offer one handoff with `agent` and `from` = the member, plus one plain teammate
  offer. It asserts the two badges, the actor, that Accept fills without sending, that the session's first
  introduction holds the agent report paragraph, and that the Sent tab lists neither.
- New mutations go into `scripts/team-control-groups.mjs`. The existing `label-from-origin-kind` mutation quotes the
  badge JSX verbatim and has to be updated with it (`control-groups-source.test.mjs` requires each `from` to match
  once).

## Risks / Trade-offs

- [The admin-chosen name is shown verbatim, so a misleading name like "Your manager" is possible] → It is
  normalized and shown next to a fixed "From your agent" badge, and the admin is trusted to issue keys (server
  `admin-cli`). The label states the channel, not the name's truth.
- [An older desktop or Android app of the same member shows the handoff as the member's own or as a teammate's] →
  The server offers to the most recently ready device, and this change cannot reach the others. The server's docs
  say to issue keys only to members whose spekterm shows the label (server D13). The Android follow-up adds it
  there.
- [The server's `agent-access` is still a proposal (commit 8901f6c), so the wire shape may change] → The desktop
  depends only on "`agent` present" plus an optional name, which tolerates most changes. Before archiving, the
  stand-in's offer shape is checked against the server's implemented `handoff.incoming`.
- [`fromAgent` lives on `session.teammateHandoff`, a second place the fact is stored] → It is a snapshot taken at
  spawn, like the link itself, and never re-derived. Both come from the same verified record.

## Migration Plan

Additive. Existing stored entries, intake records and sessions have no `fromAgent` and behave as today.

Rollback is lossy for agent offers in flight. An older desktop's `parseIncoming` reads field by field, so it drops
`fromAgent` / `agentName` from a `stored` or `acked` entry (inbox full, or acknowledgement unanswered), and its next
save writes the entry back without them. Such an offer is then delivered as the member's own, the D13 case this
change exists to avoid, and upgrading again does not restore the mark. Records already in the inbox keep
`fromAgent` on an older desktop (`withSafeSchedule` keeps unknown verified fields), but nothing reads it there. The
item shows as a teammate's with the agent's name as actor. A session's `teammateHandoff.fromAgent` is dropped by the
older white-list, so that session gets the teammate report paragraph.
