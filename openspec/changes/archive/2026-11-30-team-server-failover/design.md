## Context

The desktop's team side was built for one server: `TeamService` holds one `TeamConnection`, `team.json` holds one
`server` (address and pin), and every store that remembers something about a handoff or a grant stamps it with that
address (`MembershipStamp { server, memberId }` in `teammate-outbox.ts`, `teammate-inbox.ts`, `teammate-sent.ts`;
`ReportStamp` in `teammate-return.ts`; `GrantBinding` in `relay-grants.ts`) and drops it when the stamp no longer
matches. The consumers reach the server through small ports adapted in `index.ts` (`request`, `connected`,
`membership`, `onState`, `onEvent`).

spekterm-server 0.5.0 adds secondaries (its design D1–D19, protocol §14). What the desktop must honor is fixed there and
not reopened here: the list comes from the primary (`servers`, primary first), only the membership is shared, a
handoff lives on the server it was sent to with that server's own `seq`, grants are per server, `handoff.incoming`
carries `clientId`, `DEVICE_NOT_SYNCED` means "retry, keep the credential", and only the primary's `AUTH_FAILED` or a
4004 discards the credential. The server design's D16 lists suggestions for this client and leaves three numbers to
settle here (the 60 s resend, the 30 s preference, the relay stagger — the last is the phone's).

The rules that fail silently on this side are in `docs/lessons/team.md` (generations and `terminate()`, nothing before
the pin, a missing secret is not a revocation, the relay leg's stream defaults). They hold per connection and carry
over unchanged; what is new is that there are several connections and several places a record can live.

## Goals / Non-Goals

**Goals:**

- A team whose primary is down keeps sending, receiving, reporting, syncing the Sent list and relaying through its
  secondaries, with no action from the user, including after a restart while the primary is still down.
- A broken secondary (wrong or missing configuration, another team, a changed certificate, an older version) costs
  only that secondary, never the credential.
- Against a single server (any version, the company's 0.4.0 among them) everything behaves exactly as today.
- Records written by the current version keep working after the upgrade, with no migration step.
- The remote protocol field the Android app needs is fixed by this change.

**Non-Goals:**

- The Android app's change (it follows the field defined here, D12).
- Health checks, server-to-server failover, or anything that needs the servers to change.
- Moving a pending handoff from a server that is down to another (server D10: it waits).
- Treating a changed pin of the primary as anything but today's stop (D4).

## Decisions

### D1. The membership stamp stays the membership's identity; a record's server is a separate field

Today's stamp mixes two things: which membership a record belongs to (so a re-join or another account never acts on
it) and where it lives (the one server). With several servers these split.

- **The stamp keeps meaning "this membership"**: `{ server: <the joined server's address>, memberId }`, unchanged, so
  every `sameStamp` keeps working and every record on disk today stays valid.
- **Each record that lives on a secondary gains `via`**: that secondary's address — an inbox entry (the server that
  offered it), a report entry (the same), a Sent record and its cursor (the server whose `seq` it carries), an
  outgoing item's attempts (the servers the request went to), a relay grant (the server that issued it). **A record of
  the primary carries no `via`, and absent means the primary** — which is exactly where every record written before
  this change lives, and which keeps every file of a single-server team in today's form (so a downgrade there loses
  nothing).

The handoff suggested instead letting the stamp accept any of the team's servers. That makes "which membership" and
"which server" one comparison again, so a record could never tell which server to acknowledge on, and a secondary
leaving the list would silently orphan or revive records. Keeping them apart costs one field and no migration.

### D2. The servers are learned from the primary only, and written by one path

`team.json`'s membership gains:

- `teamId` — the team id from the **primary's** `join` / `hello` answer (absent from servers older than 0.5.0). It is
  a field of its own, **not under `team`**: `#adoptAuthAnswer` replaces `team` whole on every `hello`
  (`updateMembership({ team: { name } })`), which would erase it and set every secondary aside as `TEAM_MISMATCH`;
- `servers` — the secondaries from the primary's latest answer, in its order: `[{ address, fingerprint? }]`;
- `unlisted` — secondaries the primary listed before and no longer lists, with when they dropped out:
  `[{ address, fingerprint?, since }]` (D14).

`TeamStore.setServers({ teamId, servers })` is the only writer of the three (it moves dropped entries to `unlisted`
and listed-again ones back), and its only caller is the primary link's adoption of a `join` or `hello` answer (D3);
`MembershipPatch` cannot name any of them, so a cast patch through `updateMembership` writes nothing (a unit test, as
for `server`). The entries are read strictly: `role: "secondary"` only (the primary's own entry is skipped — the
device keeps the address and pin it joined with, protocol §2, even when the list spells the primary differently);
`url` goes through `team-invite.ts`'s `serverAddressOf` — the invite's own rule (`wss:` only, no userinfo, which `ws`
would turn into an `Authorization` header, no path) — and its normalized value is what is compared with the joined
address and earlier entries; `fp`, when present, 64 upper-case hex digits; an entry equal to the joined address or to
an earlier entry is skipped; at most eight are kept (protocol §14). An entry that fails these is dropped, not the
whole list. **A primary answer without `servers` empties the list** — a single server, an older server, or an
operator who removed the secondaries — so a secondary stops being used once the primary stops listing it (server
D18's removal order relies on this); its records are paused, not dropped (D14).

The list is kept on disk because a restart while the primary is down must still reach the secondaries; a secondary's
own `servers` is never read (protocol §14.3 rule 1).

A secondary's address is a credential destination like the primary's. `scripts/secret-scope.test.mjs` gains
`setServers` beside `setMembership`, allowed only from `team-service.ts`, and a unit test proves that a secondary's
answer carrying `servers` changes nothing (control: adopt `servers` from any link's answer → red).

**Trust** follows server D9: the primary already holds every credential's hash and every handoff, so its list is
trusted as the primary is. What the desktop adds is the team-id check (D4) and "add only from the primary's list".

### D3. One link per server, under one team

`team-service.ts` keeps the membership's lifecycle (join, discard, stops that need the user, leave, members) and gains
`ServerLink` (new module `src/main/team-link.ts`, Electron-free): one per server — the primary's always, a secondary's
while the stored list names it. Each link owns what one connection owned before: its generation counter, its
`TeamConnection`, its attempt count and backoff, its timers (retry, the one-minute stable reset), its status, the
`operations` of its last successful `hello`, `upSince` (when its connection authenticated) and `downSince` (when it
last stopped being authenticated, or when this run started it), all in memory.

**`TeamConnection` changes in one place.** It forwards events only once marked authenticated, and drops the rest —
but a server may write its `hello` answer and the first `handoff.incoming` in one write (spekterm-server's
`connection.ts` calls `ready` → `delivery.onReady` synchronously after answering), and `ws` 8 dispatches both
messages synchronously, before `markAuthenticated()` runs. Measured in review: answer and event in one write, 3/3
times no event delivered; written apart, 3/3 delivered. Protocol §11 offers a handoff to a connection once, so the
dropped one stays assigned to that connection, unseen, until it ends. This is today's code too, but it bites hardest
on a secondary's first `hello`, when the most handoffs are waiting. So events that arrive before authentication are
**queued** in the connection, and `terminate()` discards them. They are delivered by a separate `deliverQueued()`,
which the link calls **after** it has adopted the answer (operations, team id check, `setServers`), set its status to
authenticated and emitted `onLinkState` — not inside `markAuthenticated()`, which today runs before all of that: a
queued `relay.incoming` would meet the old `RELAY_DISABLED` flag (reset only on the connected state) and a
`request()` that throws while the status is not yet connected.

- **Every rule of `docs/lessons/team.md` §2 holds per link**: a link bumps its own generation before it terminates
  its connection, and events of an older generation of that link are dropped.
- **Links are reconciled with the stored list** after every write of it: a link is created for a new entry, ended
  (with `terminate()`) for an entry no longer listed, and restarted when an entry's pin changed.
- `resume()` (wake from sleep) restarts every link; turning the feature off ends them all; Reconnect clears the stop
  and restarts them all.
- **The team's status**, shown and used where one value is asked for (`TeamSnapshot.status`, the ports'
  `connected()`): `connected` while **any** link is authenticated; `stopped` for a team-wide stop; otherwise the
  primary's link's status (`connecting`, `reconnecting` with its next attempt). The per-link states are a new list
  in the snapshot (D11).

The ports change shape once, for every consumer: `links()` returns `[{ server, role, authenticated, upSince?,
operations }]` in order (primary first, then the list); `requestOn(server, m, p)` sends on that link (refused locally
with `UNKNOWN_OPERATION` when that link's `operations` lack `m`, as `request` does today); events reach listeners as
`(data, server)`; `onLinkState((server, status))` tells "this link authenticated / dropped", while `onState` keeps
telling the team as a whole entering and leaving the connected state.
`request(m, p)` stays for requests that may go to any server, sent on the **preferred** link (D6).

### D4. Which outcome a link's end has: the table splits by role

`team-outcome.ts` keeps one exhaustive mapping (`scripts/team-outcome-exhaustive.test.mjs`) and changes in two
places:

- `DEVICE_NOT_SYNCED` becomes a known pre-auth error → **retry with backoff** (new `RetryReason` `NOT_SYNCED`), on
  any link. Today it would fall into `other` → `FAULT`, a sticky stop: a desktop joined minutes ago would stop on its
  first look at a secondary, and a primary restored from a backup would stop the whole team.
- `discard` carries where it came from: `{ kind: 'discard', by: 'auth-failed' | 'revoked-close' }`.

The primary's link applies the table as today. A secondary's link maps it through one more exhaustive function:

| The primary's outcome | On a secondary |
|---|---|
| retry (any reason, `NOT_SYNCED` included) | retry, with that link's backoff |
| discard by `revoked-close` (4004) | **discard the credential** (team-wide) |
| discard by `auth-failed` | **set aside** (`REFUSED`) |
| stop `REPLACED` (4006) | **stop the team** (`REPLACED`): another process holds this credential, whichever server says so |
| stop `UNSUPPORTED_VERSION` | set aside (`UNSUPPORTED_VERSION`) |
| stop `PIN_MISMATCH` | set aside (`PIN_MISMATCH`) |
| stop `FAULT` | set aside (`FAULT`) |
| none | none |

and one check of its own: a `hello` answer whose `team.id` differs from the stored primary's (or with none, or with no
primary team id stored) → the link terminates before marking the connection authenticated and is **set aside**
(`TEAM_MISMATCH`). The events queued with the answer are discarded with the connection (D3), so nothing from another
team is delivered.

**A set-aside secondary** has no connection and no timer of its own; it is tried again (its backoff reset) after the
primary's next successful `hello` whose list still names it, or 30 minutes after it was set aside, whichever comes
first. The state is kept in memory: a restart tries every secondary once, which costs one refused `hello`.

**The primary's stops stay team-wide and sticky as today** — `PIN_MISMATCH`, `UNSUPPORTED_VERSION`, `FAULT`,
`REPLACED` end every link. A changed primary pin is either a new certificate (the device has to join again, protocol
§2) or an attack on the address it joined, and in both cases its list can no longer be trusted; keeping the
secondaries in use would trust a list from a server spekterm can no longer verify. (The user's decision, 2026-11-30.)

A **leave in progress** completes on the primary's `AUTH_FAILED` or a 4004 from any link, as today; a secondary's
`AUTH_FAILED` while leaving only sets it aside.

### D5. Telling the user about a set-aside server

Settings → Team shows each server's state (D11). A secondary set aside for `REFUSED`, `TEAM_MISMATCH` or
`PIN_MISMATCH` — a configuration problem only the operator can fix — also raises **one** desktop notification ("a
team server refused this device; the team still works through the others"), not repeated for that server until it has
been authenticated again. Network trouble and `UNSUPPORTED_VERSION` / `FAULT` notify nothing (the first is ordinary,
the other two are shown in the section). The notification goes through `team-notify.ts` like today's stop
notification. (The user's decision, 2026-11-30.)

### D6. Which server a request goes to

**Order** is the primary, then the stored list. **A link is available** when it is authenticated and its `operations`
list the request. **The preferred link** is the first available link in order whose connection has been up for 30 s,
or, when none has been up that long, the first available link. So a primary that just came back takes over again
after 30 s, and a flapping server does not take every send (server D16's suggestion, adopted as is).

| Request | Goes to |
|---|---|
| `handoff.send` | the preferred link (D7) |
| `handoff.received`, `handoff.update` | the item's `via` only; while that link is not authenticated, it waits |
| `handoff.sync` | every link, each from its own cursor (D9) |
| `relay.grants` / `relay.grant` / `relay.revoke` | every link, for its own grants (D10) |
| `relay.refuse`, the relay leg | the link whose `relay.incoming` offered the tunnel |
| `device.leave`, `team.members`, `device.rename` | the primary when authenticated, else the preferred link |

`team.members` keeps its throttle (once a minute, team-wide) and is fetched after each link's successful `hello` and
every 15 minutes, as today; the membership is shared, so any server answers it. `device.rename`'s answer is the same
everywhere after the next exchange between servers.

**A feature is shown** when the primary's stored `operations` list it, or any authenticated link's do; a request is
sent to a link only when that link's own list has it.

**"Waiting for a connection"** — the outbox's `held` / `NOT_CONNECTED` receipt, its `waiting-connection` phase, the
inbox's and reports' waits — means that no link a request could go to is authenticated, not that the primary is down.
With the primary reconnecting and a secondary connected, a new send is `sending`, and the receipt is not `held`.

### D7. Sending, and resending a lost answer through another server

The outbox keeps its one serial queue and its rule "`attempted` on disk before the request". An item gains
`attemptedVia: string[]` — every server a request for it went to, in order, the primary written as `""`, and absent
on an item attempted only on the primary — written in the same write as `attempted`, before the request.

- A confirmed item never attempted is sent on the preferred link.
- **A request timeout is a lost answer** (`team-connection.ts` ends the connection on it; `docs/lessons/team.md` §8),
  as is a connection that ends before the answer.
- An item whose answer was lost is resent with its **same `clientId`**: on the last server of `attemptedVia` when that
  link is authenticated; otherwise, **once that link's `downSince` is 60 s old**, on the preferred link, that server
  appended to `attemptedVia` before the request. `downSince` is in memory and set when the link drops and when this
  run starts or restarts it (start, wake, Reconnect), never read from disk: after a restart or a wake every link is
  down until it reconnects, and a clock from the time of the attempt would send through whichever secondary
  authenticated a moment before a healthy primary (protocol §14.3 rule 8: "once the first has stayed unreachable for a
  while").
- A lost answer no longer stops the queue: the next item is sent on whatever link is preferred then. The item waits
  only for its own retry.
- A server the primary stops listing (D14) counts as down from that moment, so a lost answer there is resent elsewhere
  60 s later; it stays in `attemptedVia` as unanswered (it may hold the handoff) until it answers, if it ever comes
  back, or the item is settled.
- `RATE_LIMITED`, `INTERNAL` and the refusals keep today's outcomes on the server that answered; none of them moves
  the item to another server (the limit is per server and stops a looping agent, server D13; `INTERNAL` is retried with
  backoff where it was answered — the server answered, so it is not down).
- **Every request marks its server unanswered**, in the same write as `attempted`, also a server that answered "not
  stored" before (a retry after `RATE_LIMITED` may then store it, and its answer may be lost).
- **An answer that the server did not store it clears `attempted` only when it holds for every server in
  `attemptedVia`.** Today `#apply` deletes `attempted` on `RATE_LIMITED` (Discard comes back), on a refusal, and after
  `AUTH_FAILED` (so the sweep says `TEAM_UNAVAILABLE`). After a resend through a second server, the first may hold the
  handoff: a `RATE_LIMITED` from the second must not offer Discard, a refusal from the second must not mark it refused
  for good, and a discard of the credential must say `SEND_UNCERTAIN`. The item keeps, per server, whether that server
  answered "not stored"; until all have, the answering server's outcome is shown (waiting for `retryAt`, or the
  refusal reason) with Discard withheld, and a later resend keeps the same `clientId`. **A refusal** while another
  server is unanswered keeps the item `confirmed` (not today's `refused`, which offers dismissal, is skipped by the
  discard sweep and writes a permanent `rejected` receipt that would make the agent write the handoff again), shows the
  reason, keeps its receipt `held`, and resends — same `clientId` — only to the unanswered servers as they come back.
  When every server has answered: `sent` if any stored it, else the last answer's outcome (`refused`, or the rate
  limit's wait).
- The answer's `handoff.seq` is recorded in the Sent list with `via` = the link that answered (D9).

Resending through another server may leave the handoff stored on both (the first stored it, its answer was lost).
That is what `clientId` in `handoff.incoming` exists for: the recipient shows it once (D8) and the sender's Sent list
shows one row (D9).

The outbox's 30 s tick already exists (`SEND_TICK_MS`); it also re-runs the queue so the 60 s and 30 s windows are
noticed without a link event.

### D8. Receiving per server, and one handoff offered by two servers

`team-incoming.json`'s entries gain `via` and keep the offer's `from.id` and `clientId` (absent from older servers)
**in every state**: today `#strip()` reduces an entry that became `shown` or `gone` to `id / state / membership /
expiresAt / answered`, which would leave nothing to compare a later copy with — and the typical case is exactly that:
the primary's copy is acknowledged and shown, the secondary's arrives a minute later.

- **Acknowledgement and reports go to `via`** (protocol §14.3 rule 6). After a link authenticates, the inbox resends
  `handoff.received` for that link's unacknowledged entries only (rule 3, per server).
- **One handoff offered twice** (rule 9): offers with equal `from.id` and `clientId` form a group. Every offer is
  stored hidden and acknowledged on its own server. **The first offer of the group whose acknowledgement is answered
  `{}` is the one shown** (delivered to the inbox, notified, reported on); every other offer of the group is
  `duplicate` — hidden, never shown, never reported on — whether it arrived before or after. The decidable form: **an
  offer is shown only while no other offer of its group is acknowledged `{}` or shown**; once one is (by its `{}`, or by
  rule 5 or 6), every other stays `duplicate` even when its own `{}` comes later. "First stored is shown"
  would hide the handoff for the whole outage in the case this change exists for: the primary's copy stored, its
  acknowledgement unanswered when the primary died, the resend through the secondary then hidden as a duplicate.
  Rules 4–6 act on a group: rule 4 removes only that offer; rules 5 and 6 show an offer only while no other offer of
  its group is acknowledged `{}` or shown (rule 6 at a discard shows at most one per group, the earliest stored).
- `duplicate` joins `parseIncoming`'s states and `#prune` (removed with the group's shown entry, or at its expiry), or
  duplicates would pile up forever.
- **Whether the offering server takes reports** (`handoff.update` in its operations) is stored with the entry when its
  acknowledgement is answered `{}` (`updatable`), and `reportable()` reads that instead of the current operations: a
  secondary's operations live in memory only, so after a restart, or while that secondary is down, Accept would
  silently issue no ticket, link no report and offer no Decline — exactly during a failover. An offer without
  `clientId` is a group of its own.
- An offer whose `id` equals a stored entry's from the same server is today's rule 2 (acknowledge again, do not show).
  Ids are `h_` and 32 random hex digits per server (spekterm-server `newId`), so two servers never share one in
  practice; the entry key is still `(via, id)`, and the inbox id stays `teammate:<id>`. Should a second server offer an
  id already shown from another server with a different `clientId`, it is refused with the existing unreadable trace
  rather than overwriting an item.
- **A server leaving the list** (D14): its entries are paused; once it has been unlisted for 30 days, its entries
  whose acknowledgement was never answered are shown (rule 6's treatment, per group), and its waiting reports stop
  through the existing `TEAMMATE_REPORT_NOT_SENT` trace.
- The discard rules (rule 6) apply to every server's entries at once.

### D9. The Sent list per server

`team-sent.json`'s records and cursors gain `via`.

- **One cursor and one reset flag per `(membership, via)`** (rule 7). Each link, after its `hello`, syncs from its own
  cursor; its `handoff.status` events apply to its own records; a 1011 on a link resyncs that link. A reset on one
  server touches only that server's records.
- A record is matched by `(via, id)`, and, for the answer of a send, by `(via, clientId)`.
- **The view merges records of one `clientId`** into one row (rule 9): the status shown is the most advanced by rank
  `expired` < `pending` < `delivered` < `taken` < `done` = `declined` (a copy still pending
  can still be delivered, so an expired twin does not hide it), ties broken by the later `changedAt`; title and
  report come from the record that carries them. A resent handoff's copy that the recipient only acknowledged (D8)
  stays `delivered`, so the row shows what the copy the recipient took says.
- **Notifications follow the merged row**: done, declined and expired are notified when the merged status changes to
  one of them, **or when the merged row's report count grows** (a newer report on a done handoff notifies again, as
  today), on the device named by `sentFrom` (unchanged rule). So one `expired` copy beside a `pending` or `delivered` one notifies
  nothing, and a copy reported `delivered` after its twin became done notifies nothing.
- The merged row's id (`SentView.id`, used to dismiss and to open) is that of the copy sent first (lowest `sentAt`,
  then the primary's); it does not change when another copy advances.
- The relations file (`teammateHandoffs`) and `bySession()` read the merged rows.
- Records of a server no longer listed stay, as records the server no longer has are kept after a reset; its cursor is
  kept too, and used again if the server is listed again (D14).

### D10. Relay grants per server, and the phone's list

The `team.relay` secret entry gains version 2: `{ v: 2, server: <joined address>, device, grants: [{ phone,
via?, id, secret, name, state }] }` (the same keys as version 1, plus `via`), `via` absent for the primary's grants. **It is written only while a secondary's
grant is held**; with every grant on the primary the blob is written as version 1, exactly as today — an older
spekterm's `load()` discards any blob whose `v` is not 1 (and with it every grant), so a single-server team must
never get a version-2 blob. A version-1 blob reads as the primary's grants. A blob for another membership or device is
discarded as today.

- **One grant per phone per server.** The reconciliation round (`relay-service.ts`, today's steps and its re-reads
  after every await) runs per authenticated link offering the relay, for that link's grants; `TOO_MANY_GRANTS` and
  `RELAY_DISABLED` are kept per server, so one server at its limit or with relaying off does not stop the others.
- Grants of a server no longer listed are paused: kept, not given to phones (their phones are told the list without
  them), resumed when it is listed again, and forgotten only after 30 days unlisted (D14). A grant the desktop no longer wants on a link that is
  down is marked `revoke` and revoked when that link next authenticates, as today.
- **A tunnel** from link S is checked as today, plus: S is one of the team's links; then the leg is opened to S's
  address with S's pin (the stored list, or the joined server's for the primary) — never an address from the event.
  `relay.refuse` goes to S.
- **A leg answered `AUTH_FAILED`** by a secondary sets that link aside (`REFUSED`, D4); by the primary it is
  ignored as today — the primary's own connection finds out.
- **The phone's value**: `relays`, the phone's active grants of servers the primary currently lists (paused ones
  excluded, D14), in server order, each `{ url, fp?, grant, secret }`;
  and `relay`, the first of them, for phones that predate the list (D12).

### D11. Settings → Team

`TeamSnapshot` gains `servers: [{ address, role, pinned, state, reason?, nextAt? }]` with `state` one of `connected`,
`connecting`, `reconnecting`, `set-aside`; `team-projection.ts` copies it field by field (no team id, no pin value —
only `pinned`). The relay lines count the paired phones holding a grant from at least one server, and the limit note names the server
that refused a grant for the limit (`TOO_MANY_GRANTS` is per server, D10). The section shows, under the server address
of today, one line per secondary with its state; the
primary's line gets the same state marker. A set-aside line says why (refused this device / another team / its
certificate changed / an older or newer protocol / a fault) and that the team still works through the others. With
no secondaries the section is today's. Copy comes from the dictionaries (`en.json`, `zh-TW.json`), `aria-label`s
included.

### D12. The remote protocol: `relays`

`docs/remote-protocol.md` §4 (`hello` answer) and §6 (`relay.changed`):

- `relays?: [Relay]` — every grant the desktop holds for this phone, in the team's server order (the primary's first
  when it has one). Sent by a desktop that knows the list, always alongside `relay`, `[]` when there is none.
- `relay` keeps its meaning for older phones and is now **the first element of `relays`**, absent when the list is
  empty.
- `relay.changed` carries `{ relay: Relay | null, relays: [Relay] }`; it is sent when either would change.
- A phone that knows `relays` uses it and ignores `relay`; a phone that finds no `relays` (an older desktop) uses
  `relay` as before. Client obligation 21 ("keep a relay grant only as the desktop last stated it") is rewritten for
  the list — store `relays`, discard what a `hello` answer or `relay.changed` no longer lists, use each grant only with
  the server it names — rather than a second obligation beside it, and §1's opening paragraph speaks of grants, not one
  grant.

This is additive to protocol version 1 (no new operation, so `scripts/remote-protocol-doc.test.mjs` is untouched in
kind). What the phone does with the list (try relays in order about a second apart, `RelayGate` per grant) is
spekterm-android's change (server D17); this change hands it off once the field is agreed.

### D13. Testing

- **Unit tests** with the existing fake-connection factory (`testing.open`), now keyed by address, cover every row of
  D4's secondary table, the team-id check, the list's parsing (D2), link reconciliation, the preferred link's 30 s
  rule, the 60 s resend, duplicates, per-server cursors and the merged view, grants per server, and the `relays`
  field. Each carries the control group that turns it red (repo rule).
- **`scripts/lib/stub-team-server.mjs`** runs as a primary that lists a second stub instance, which answers as a
  secondary (`DEVICE_NOT_SYNCED` until told otherwise, `AUTH_FAILED` on demand, another `team.id` on demand). It
  also runs without `servers` and `team.id`, as a 0.4.0 server, and can write a `hello` answer and a
  `handoff.incoming` in one write (D3) — today it only pushes events afterwards, which cannot show the loss.
- **`scripts/team-control-groups.mjs`**: its `generation-check-removed` mutation is anchored on `team-service.ts`'s
  `#onEnd(end: ConnectionEnd, generation: number)`, which moves into `team-link.ts`; it is re-anchored there and run
  to see it turn red (`scripts/control-groups-source.test.mjs` fails until then).
- **`scripts/probe-team.mjs`** gains sections in the built app: the list learned and shown; the primary stopped →
  a handoff sent through the secondary arrives; a restart with the primary down still connects to the secondary; a
  refusing secondary is set aside while the primary keeps the credential; a single 0.4.0-shaped server behaves as
  today.
- **A live check** (`scripts/failover-live-check.ts`, like `relay-live-check.ts`, not in `npm test`) against a real
  spekterm-server 0.5.0 primary and secondary started from `SPEKTERM_SERVER_DIR` on temporary data directories:
  join, list learned, primary stopped, a handoff between two devices through the secondary, primary back and
  preferred again after 30 s, a relay tunnel through the secondary. The company's 0.4.0 server is not touched.

### D14. A secondary the primary stops listing

The primary lists only secondaries it has `linked` with, a flag kept in its database (server `peer.ts`). A primary
restored from a backup older than a secondary's first link leaves that secondary out of its lists until it links again
(and then closes every connection with 1001 so clients relearn it) — exactly during a recovery. Settling a server's
records the moment it drops out of the list would stop its reports for good and forget its grants then.

So a dropped secondary's link ends at once (nothing is sent to a server the primary no longer vouches for), but its
records are **paused**: kept unchanged, nothing sent for them, grants withheld from phones. `setServers` keeps it in
`unlisted` with the time it dropped out; listed again, it moves back and its records resume. After **30 days**
unlisted — the longest a handoff waits on a server, so nothing there can still reach this device — its records are
settled as D8–D10 say and it leaves `unlisted`. Outgoing items are the exception (D7): a server that drops out counts
as down at once, so a send whose answer it lost moves to another server after 60 s, not 30 days. The check runs at start and on the outbox's existing tick.

## Risks / Trade-offs

- **A handoff stored on two servers.** Possible after a resend through another server (D7). Mitigated by
  `clientId` on both sides (D8, D9); the cost is one hidden duplicate on the recipient and one merged row on the
  sender. Against a recipient on an older desktop (no dedupe), the duplicate would be shown twice — but such a
  recipient cannot reach a secondary at all, so the copy there only expires (server D18's rollout order).
- **Two devices of one member may each show a copy.** When copies of one handoff from two servers are offered to two
  different devices of the recipient, each device shows its own: delivery picks a device per server, and the devices
  do not talk to each other. A protocol limit, not one this change can close.
- **More connections and more `hello`s.** n+1 connections per desktop instead of one, and a burst of reconnects when
  a secondary first links (the primary closes every connection with 1001). Each link backs off on its own; nothing
  synchronizes them.
- **A secondary set aside for 30 minutes** may be the only server up during that time. Accepted: a server that
  refused this device's credential would refuse it again; the primary's next `hello` brings it back sooner.
- **The primary's changed pin stops the whole team** (D4), even while secondaries would answer. Accepted as the safe
  reading; open question 3.
- **Records keyed by a server that leaves the list.** Paused, resumed when it is listed again, settled after 30 days
  with a visible trace (D14), never silently dropped. The cost: a secondary truly retired keeps a waiting report
  waiting for 30 days before the user hears of it.
- **The team's status reads `connected` while the primary is down.** True for what the user can do (send, receive);
  the per-server lines say which.
- **Old records without `via`** are read as the primary's. True for every record written before this change; a
  record written after it always carries `via`, so the default never misroutes a new one.

## Migration Plan

No migration step. `team.json` without `servers` / `teamId`, store records without `via`, and the version-1 relay
blob all read as "the primary, no secondaries". Records of the primary are never given a `via`, so on a single server
every file keeps today's form.

**Downgrading.** On a single server it loses nothing: no file changed form. With secondaries it is not supported, and
the release notes say so: the older version's parsers build their results field by field (`parseMembership`,
`parseOutgoing`, `parseIncoming`, `parseSent` — checked in review), so the new fields are dropped rather than the files
refused, but its first whole-file write strips `via`; after upgrading again, a secondary's records read as the
primary's (acknowledgements and reports to the wrong server, refused there; Sent cursors mixed — the older `#cursorOf`
takes the first cursor of the membership, which may be a secondary's). The version-2 relay blob is discarded by the
older version (its phones get new grants). The release that carries this change must reach the team before a secondary is added (server D18); the
release notes and the self-hosting guide's ordering already say so on the server side.

## Decisions recorded

The user's decisions, 2026-11-30:

1. **A set-aside secondary notifies once per episode**, for configuration problems only (D5); network trouble,
   `UNSUPPORTED_VERSION` and `FAULT` are shown in the Team section without a notification.
2. **The 60 s resend and the 30 s preference stay as server D16 suggested** (D6, D7).
3. **A changed primary pin stops the whole team**, as today (D4), rather than keeping the secondaries of the last
   trusted list in use.
4. **The event lost with the `hello` answer is fixed in this change** (D3, task 4.1), not split into an earlier fix.

## Open Questions

None.
