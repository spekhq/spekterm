## Why

On 2026-11-27/28 the team's only server accepted TCP but never answered TLS. For two days teammate handoffs and the
phone relay were dead, and nothing on the desktop could route around it. spekterm-server 0.5.0 (its change
`server-failover`, archived 2026-11-30) lets a team run one **primary** and up to eight **secondaries** that all serve
at once and share only the membership, so one device credential works on every server. The server side is shipped
and its protocol fixed (spekterm-server `docs/protocol.md` §14, especially the ten client rules of §14.3; its design
D16 lists what the desktop must do). The servers do not fail over for the clients: **a team keeps working while a
server is down only if the desktop holds every server and chooses among them**. This change is that desktop side.

It must ship before any team adds a secondary (server design D18): a desktop that ignores `servers` uses the primary
only, and handoffs sent to it through a secondary never reach it.

## What Changes

- **The membership holds the team's servers.** Besides the server the device joined (the primary, with the pin from
  the invite), `team.json` keeps the secondaries the primary lists in its latest `join` / `hello` answer (`servers`),
  each with the pin from that list, and the team's id. A server is added only from the primary's list, and a
  secondary is used only while its own answer names the primary's team id. A list absent from the primary's answer
  (a single server, or an older one) means no secondaries.
- **One connection per server**, each with today's deadlines (20 s to authenticate, 15 s per request, 75 s without a
  ping) and its own backoff. The reconnect table gains `DEVICE_NOT_SYNCED` (keep the credential, retry with backoff),
  and splits by role: the credential is discarded only on `AUTH_FAILED` from the primary or close 4004 from any server.
  A secondary that answers `AUTH_FAILED` (on `/connect` or on a relay leg), names another team, fails its pin or
  speaks another protocol version is **set aside** — shown in Settings, the user told once — and tried again after a
  later primary answer still lists it, or every 30 minutes. A misconfigured secondary never makes the team join again.
- **Teammate handoffs are routed per server.** A new handoff goes to the first server in order (primary, then the
  secondaries as listed) whose connection is authenticated; a server earlier in the order that just came back is
  preferred again after 30 s up. A send whose answer was lost and whose server stays unreachable for 60 s is resent
  through the next server with the **same `clientId`**. An incoming handoff is acknowledged and reported only on the
  server that offered it; offers with the same sender and `clientId` from different servers are one handoff, shown
  once. The Sent list keeps one cursor and one reset state per server and shows records of one `clientId` as one
  row, with the most advanced status.
- **Events that arrive in the same read as the `hello` answer are kept**, not dropped: the server offers a pending
  handoff to a connection once, and today's connection discards events it receives before it is marked authenticated
  (measured in review). A secondary's first `hello` is when the most handoffs wait.
- **A secondary the primary stops listing is paused, not forgotten**: its connection ends, its records wait, and they
  resume when it is listed again (a primary restored from a backup lists it only after relinking); they are settled,
  visibly, after 30 days unlisted.
- **The phone relay holds one grant per phone per server**, accepts a tunnel from whichever server offers it and opens
  the leg to that same server. **The remote protocol gains `relays`** (the `hello` answer and `relay.changed`): every
  grant of the phone in server order, keeping the single `relay` (the first of them) for older phones. The Android
  app's change follows once this field is agreed.
- **`device.leave` goes to the primary**, or to a connected secondary when the primary cannot be reached; members,
  renames and the leave preview use the first authenticated server the same way.
- **Settings → Team lists every server** with its role, whether it is pinned, and its state (connected, connecting,
  reconnecting with when, set aside with why).
- **What the app states about itself**: the credential may now go to every server the primary lists; CLAUDE.md, the
  PRD, `docs/lessons/team.md`, the website's Teams and "Data and network" pages (both languages) say so.

Not in this change: the Android app's use of `relays` (spekterm-android, handed off once the field is agreed);
anything on the servers; upgrading the company's 0.4.0 server.

## Capabilities

### New Capabilities

- `team-servers`: holding more than one server of a team — learning the list from the primary, trusting it, one
  connection per server, setting a secondary aside and taking it back, which server each request goes to, and the
  per-server identity of everything stored about handoffs and grants.

### Modified Capabilities

- `team-membership`: the reconnect table splits by role and gains `DEVICE_NOT_SYNCED`; the credential goes to the
  servers the primary lists; leaving goes to the primary unless it cannot be reached; the Team section lists the
  servers.
- `teammate-handoff`: sending through the first available server and resending a lost answer through another;
  acknowledging on the offering server and showing a handoff resent through two servers once.
- `teammate-handoff-return`: one synchronization cursor and reset state per server; records of one `clientId`
  merged with the most advanced status; reports go to the server that offered the handoff.
- `phone-relay`: grants per phone per server; a tunnel accepted from any of the team's servers, its leg opened to
  the one that offered it; a secondary's `AUTH_FAILED` on a leg sets that server aside.
- `remote-protocol`: the `relays` field of the `hello` answer and `relay.changed`, and the protocol document.
- `secret-scope`: the device secret goes to the team's servers as the primary lists them, and to no other address.
- `project-website`: the data and network page states that the app may connect to several servers of one team.

## Impact

- `src/main/team-store.ts`, `team-outcome.ts`, `team-service.ts` (split into the team and a new per-server link
  module), `team-connection.ts` (unchanged on the wire; one instance per server), `team-projection.ts`,
  `ipc/team.ts`, the preload and `TeamSection.tsx`, dictionaries.
- `teammate-outbox.ts`, `teammate-inbox.ts`, `teammate-sent.ts`, `teammate-return.ts`, `relay-grants.ts`,
  `relay-service.ts`, `remote-server.ts` / `remote-service.ts` (the `relays` field), `index.ts` wiring.
- On-disk formats: `team.json` gains `servers` and `team.id`; `team-incoming.json`, `team-return.json`,
  `team-sent.json` and the `team.relay` secret gain a per-record server. Records written by an older version read as
  the primary's; nothing is migrated in place.
- Guards: `scripts/secret-scope.test.mjs` (a second writer of credential destinations), `team-outcome-exhaustive`,
  `scripts/scenario-coverage.test.mjs`, `scripts/remote-protocol-doc.test.mjs`.
- Probes and stand-ins: `scripts/lib/stub-team-server.mjs` runs as primary and secondary; `scripts/probe-team.mjs`
  gains failover sections; a live check against a real spekterm-server 0.5.0 primary and secondary.
- No new dependency, no new network module or import; the team connection may now dial several addresses.
- Compatible with spekterm-server 0.4.0 and earlier (no `servers`, no `team.id`, no `DEVICE_NOT_SYNCED`): behavior
  there is today's.
