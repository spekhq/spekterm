## MODIFIED Requirements

### Requirement: A phone learns its relay grant over its own authenticated connection

When a phone authenticates with `hello`, the answer SHALL carry `relays`: every active relay grant the desktop holds for
that phone from a server the primary currently lists, with the setting on (`phone-relay`), in the team's server order (`team-servers`: the primary first, then the
secondaries in the primary's order), each with the issuing server's address and pin as stored, the grant id and the
grant secret — an empty list when there is none. The answer SHALL also carry `relay`, **the first element of
`relays`**, for phones that know only one grant, and SHALL NOT carry `relay` when `relays` is empty; a phone SHALL
treat the absence of `relay` as having no grant. A phone that finds `relays` SHALL use it and ignore `relay`, and
SHALL use each grant only with the server it names. The `pair` answer SHALL carry neither.

While a phone is connected, the desktop SHALL send that phone's connections — and no other device's — a
`relay.changed` event carrying the complete current `relays` and `relay` (`null` when `relays` is empty) whenever
either value it would put in a `hello` answer changes. A connection that has not authenticated SHALL receive neither.

This is an addition to protocol version 1. A client that ignores the fields and the event SHALL keep working as
before, reaching the desktop directly; a client that knows only `relay` SHALL keep working with the first grant. The
protocol document SHALL state both fields, their order, that `relay` is the first of `relays`, the event, the meaning
of absence, of an empty list and of `null`, that `pair` is refused on a relayed connection, and that a relayed
connection's failures are throttled per grant.

**Reason**: the phone needs a grant, the server's address and its pin to open the relay, and only the desktop holds
them. Giving them over the phone's own authenticated connection keeps them off the pairing link (server design D11)
and lets the desktop take them back.

#### Scenario: The hello answer carries the phone's grant

- **WHEN** the setting is on, the team has one server, a phone holds a grant, and it authenticates with `hello`
- **THEN** the answer's `relays` holds one entry naming the membership's server address, its pin, and that phone's
  grant id and secret, and `relay` is that same entry

#### Scenario: The hello answer lists the grants in server order

- **WHEN** a phone holds a grant from the primary and one from a secondary, and authenticates with `hello`
- **THEN** `relays` lists the primary's grant then the secondary's, each with its own server's address and pin, and
  `relay` is the primary's

#### Scenario: Without the primary's grant, relay is the secondary's

- **WHEN** a phone holds only a secondary's grant
- **THEN** `relays` holds that grant and `relay` is that same grant

#### Scenario: A phone without a grant gets no field

- **WHEN** the setting is off and a paired phone authenticates
- **THEN** the answer has no `relay` field and its `relays` is empty

#### Scenario: A new grant reaches the connected phone only

- **WHEN** two phones are connected and a grant is created for one of them
- **THEN** that phone's connection receives `relay.changed` with its grant, and the other receives no `relay.changed`

#### Scenario: A revoked grant is announced as null

- **WHEN** a connected phone holds a grant and the user turns the setting off
- **THEN** that phone's connection receives `relay.changed` with `relay: null` and `relays: []`

#### Scenario: A secondary's grant appearing is announced

- **WHEN** a connected phone holds the primary's grant and a secondary then issues one for it
- **THEN** that phone's connection receives `relay.changed` with both grants in `relays` and the primary's as `relay`

#### Scenario: The protocol document states the relay field

- **WHEN** `docs/remote-protocol.md` is read
- **THEN** it states the `relays` and `relay` fields of the `hello` answer and their relation, the `relay.changed`
  event, what absence, an empty list and `null` mean, that `pair` is refused through the relay, and the per-grant
  throttle
