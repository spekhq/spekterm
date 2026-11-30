# team-servers Specification

## Purpose
Holding more than one server of a team (spekterm-server 0.5.0's primary and secondaries): learning the servers from
the primary only, one connection per server, setting a secondary that refuses the device aside instead of discarding
the credential, which server each request goes to, and the server each stored handoff record and relay grant belongs
to — so a team keeps working while one of its servers is down.

## Requirements

### Requirement: The team's servers are learned from the primary only

The server the device joined SHALL be the team's **primary**, kept with the address and pin from the invite. The
other servers (**secondaries**) SHALL be taken only from the `servers` field of the primary's latest successful
`join` or `hello` answer, in that answer's order, each with the pin of its entry. spekterm SHALL keep them with the
membership, together with the team id of the primary's answer, so they are used after a restart while the primary
cannot be reached.

An entry SHALL be taken only when its role is `secondary`, its address is `wss://` with a host, an optional port and
no path, and its pin, when present, is 64 upper-case hex digits. An entry naming the joined address or an address
already taken SHALL be skipped, and at most eight SHALL be kept. An entry that fails these rules SHALL be dropped
without dropping the others. The primary's own entry SHALL NOT replace the address or pin the device joined with.

A primary answer without `servers` SHALL leave the team with no secondaries. A secondary's answer SHALL NOT add,
remove or change any server. Nothing else — a handoff, an inbox delivery, an agent's outbox file, an event — SHALL
add a server.

#### Scenario: The secondaries come from the primary's hello

- **WHEN** the primary answers `hello` with `servers` listing itself and one secondary with a pin
- **THEN** the membership keeps that secondary with its pin, and spekterm connects to it

#### Scenario: A secondary cannot add a server

- **WHEN** a secondary answers `hello` with `servers` naming a third address
- **THEN** no connection is made to that address and the stored list is unchanged

#### Scenario: The primary keeps the pin of the invite

- **WHEN** the primary's `servers` lists the primary with another pin than the invite's
- **THEN** the primary is still checked with the invite's pin

#### Scenario: A server the primary stops listing is no longer used

- **WHEN** the primary answers a later `hello` without the secondary it listed before
- **THEN** spekterm ends its connection to that secondary and makes no further one

#### Scenario: The list survives a restart while the primary is down

- **WHEN** spekterm learned a secondary, is restarted, and the primary does not answer
- **THEN** spekterm connects to the secondary from the stored list

#### Scenario: A malformed entry is dropped alone

- **WHEN** the primary's `servers` lists one secondary with an `http://` address and one with a valid address
- **THEN** only the valid secondary is kept

### Requirement: Every server of the team has its own connection

While the feature is on and a credential is held, spekterm SHALL hold one connection to each of the team's servers,
each authenticating with `hello` with the same device credential, each with the deadlines of the team connection
(`team-membership`), its own reconnect backoff, and its own generation, so that a connection spekterm gave up on never
affects another server's. A server whose connection is down SHALL NOT delay requests to the others. While any server's connection is
authenticated, a request that can go to an authenticated server SHALL NOT be reported as waiting for a connection.

A secondary SHALL be used only while its `hello` answer names the same team id as the primary's stored one. A
secondary answering another team id, or none, SHALL be ended before anything is delivered from it and set aside.

Waking from sleep SHALL end and remake every connection; turning the feature off SHALL end them all; Reconnect SHALL
remake them all.

#### Scenario: Both servers are connected

- **WHEN** the team has a primary and a secondary, both up
- **THEN** spekterm holds an authenticated connection to each, and the Team section shows both connected

#### Scenario: A secondary of another team is not used

- **WHEN** a secondary answers `hello` with a team id other than the primary's
- **THEN** spekterm ends that connection, delivers no event from it, and shows the secondary as set aside

#### Scenario: A down primary does not hold the secondary back

- **WHEN** the primary accepts TCP and never answers TLS, and the secondary is up
- **THEN** the secondary's connection authenticates without waiting for the primary's attempt to time out

### Requirement: A secondary's refusal sets that secondary aside and keeps the credential

A secondary's connection SHALL end as follows:

| Ended by | spekterm |
|---|---|
| `DEVICE_NOT_SYNCED` before 4003, and every end the team connection retries | retries that secondary with backoff, keeps the credential |
| close 4004 | discards the credential and the membership (`team-membership`) |
| close 4006 | stops the team, as on the primary |
| `AUTH_FAILED` before 4003, or on a relay leg to it | sets that secondary aside (refused this device) |
| a team id other than the primary's | sets that secondary aside (another team) |
| a pinned certificate that does not match | sets that secondary aside (its certificate changed) |
| `UNSUPPORTED_VERSION` before 4003 | sets that secondary aside (another protocol version) |
| a fault (close 1003 or 1009, an oversize frame, `BAD_FRAME` and the other client faults) | sets that secondary aside (a fault) |

A set-aside secondary SHALL have no connection. It SHALL be tried again after the primary's next successful `hello`
whose `servers` still lists it, or 30 minutes after it was set aside, whichever comes first.

For a secondary set aside because it refused the device, named another team or its certificate changed, spekterm
SHALL raise one desktop notification saying that a team server refused this device and the team still works through
the others, and SHALL NOT raise another for that secondary until it has authenticated again.

#### Scenario: A misconfigured secondary does not cost the credential

- **WHEN** a secondary answers `hello` with `AUTH_FAILED` while the primary accepts the device
- **THEN** spekterm keeps the credential and the membership, stays connected to the primary, shows the secondary as
  set aside, and notifies once

#### Scenario: A set-aside secondary is tried again after the primary still lists it

- **WHEN** a secondary was set aside and the primary's next `hello` answer still lists it
- **THEN** spekterm connects to that secondary again without waiting 30 minutes

#### Scenario: A device not yet known to a secondary waits for it

- **WHEN** a secondary answers `hello` with `DEVICE_NOT_SYNCED`, and a few seconds later accepts it
- **THEN** spekterm keeps the credential, retries with backoff, and the secondary ends up connected

#### Scenario: A revocation closed by a secondary discards the credential

- **WHEN** the device is revoked and a secondary closes its authenticated connection with 4004
- **THEN** spekterm discards the credential and the membership and ends every connection

### Requirement: Requests go to the server the protocol names

The team's servers SHALL be ordered: the primary, then the secondaries in the primary's order. A server SHALL be
**available** for a request when its connection is authenticated and its last `hello` answer's operations list the
request. The **preferred** server SHALL be the first available server in order whose connection has been
authenticated for 30 seconds, or, when none has, the first available server.

- `handoff.received` and `handoff.update` for a handoff SHALL go only to the server that offered it.
- `handoff.sync` SHALL go to every server, each from its own cursor (`teammate-handoff-return`).
- relay grants SHALL be requested, listed and revoked on every server for its own grants, and a tunnel's leg and
  `relay.refuse` SHALL go to the server that offered the tunnel (`phone-relay`).
- `device.leave`, `team.members` and `device.rename` SHALL go to the primary while it is authenticated, otherwise to
  the preferred server.
- a new teammate handoff SHALL go to the preferred server (`teammate-handoff`).

A feature SHALL be offered when the primary's stored operations list it or an authenticated server's do; a request
SHALL be sent to a server only when that server's own operations list it.

#### Scenario: A primary that came back is preferred again after 30 seconds

- **WHEN** the primary was down, handoffs went to the secondary, and the primary's connection authenticates again
- **THEN** a handoff sent within 30 seconds of that goes to the secondary, and one sent after it goes to the primary

#### Scenario: Leaving while the primary is down goes to a secondary

- **WHEN** the primary cannot be reached, a secondary is connected, and the user confirms Leave team
- **THEN** `device.leave` is sent to the secondary

### Requirement: What is stored about a handoff or a grant names the server it lives on

Every stored inbox entry, report entry, Sent record and synchronization cursor, outgoing attempt and relay grant
SHALL record the server it belongs to, and SHALL be acted on only with that server. A record of the server the device
joined SHALL name no server, so that against a single server every file keeps its present form; a record that names
no server — among them every record written before this requirement existed — SHALL be read as that server's.

When the primary stops listing a secondary, spekterm SHALL end its connection at once and SHALL keep its records
unchanged, paused: its grants SHALL NOT be given to phones, and nothing SHALL be sent for its records — except that an
outgoing handoff whose answer it lost is resent through another server 60 seconds after it dropped out, as
`teammate-handoff` states, that server still counted as possibly holding it. When the primary
lists it again, they SHALL resume. Only when it has gone unlisted for 30 days (the longest a handoff waits on a
server) SHALL its records be settled, never silently: unacknowledged incoming handoffs shown marked as possibly also
delivered elsewhere, waiting reports stopped with the existing not-sent trace, its relay grants forgotten with their
phones told; its Sent records stay.

#### Scenario: A record from before the upgrade still reaches the primary

- **WHEN** an incoming handoff was stored by the previous version and its acknowledgement is still unanswered
- **THEN** after the upgrade spekterm sends `handoff.received` for it to the primary

#### Scenario: A secondary missing from the list for a while loses nothing

- **WHEN** a report waits for a secondary, the primary (restored from a backup) answers one `hello` without that
  secondary, and lists it again an hour later
- **THEN** the report is sent to the secondary once it is connected again, and no not-sent trace is raised

#### Scenario: A secondary unlisted for 30 days shows what it held

- **WHEN** a handoff offered by a secondary is stored with its acknowledgement unanswered, and the primary has not
  listed that secondary for 30 days
- **THEN** the handoff is shown in the inbox marked as possibly also delivered elsewhere

#### Scenario: Against a single server the files keep their form

- **WHEN** the team has one server and spekterm stores an incoming handoff, a Sent record and a relay grant
- **THEN** none of them names a server, and the relay grants are stored in the same version as before

### Requirement: Against a single server nothing changes

With a team server that sends no `servers` — a team with one server, or a server older than spekterm-server 0.5.0
that sends no team id either — spekterm SHALL hold one connection, apply the team connection's reconnect table as it
stands, and keep every store as before.

#### Scenario: An older server behaves as before

- **WHEN** the device is on a team whose server answers `hello` without `servers` and without a team id
- **THEN** spekterm holds exactly one connection, and sending, receiving, the Sent list and the relay work as they did
  before this change
