## ADDED Requirements

### Requirement: A teammate handoff goes through the preferred server, and a lost answer may be resent through another

On a team with more than one server (`team-servers`), each request of "A confirmed handoff is sent once, and resent
safely" SHALL go to the preferred server at the moment it is made. Every server a request went to SHALL be recorded
on disk together with the mark that it was attempted, before the request is made.

A request timeout ends the connection and is a lost answer. After a lost answer, the handoff SHALL be sent again
**with the same `clientId`**: to the server it last went to while that server's connection is authenticated;
otherwise, once that server's connection has been continuously unauthenticated for 60 seconds — counted in this run
of spekterm, from the loss, from the start of the attempt to reconnect after a start or a wake, or from the moment the
primary stopped listing that server, never from the time on disk — to the preferred server, that server added to the
record first. A handoff waiting for a lost answer SHALL
NOT hold back other confirmed handoffs, which go to the preferred server meanwhile.

`RATE_LIMITED`, `INTERNAL` and the refusals SHALL keep their outcomes on the server that answered them; none of them
SHALL move the handoff to another server. Each server a request goes to SHALL be recorded as unanswered when the
request is recorded, also when it answered "not stored" before. While a server it was sent to stays unanswered, an
answer from another server that it did not store the handoff SHALL NOT clear the mark that it may have been
delivered: a refusal SHALL be shown with its reason while the handoff stays confirmed, Discard and dismissal are not
offered, its receipt stays `held`, and the handoff SHALL be sent again with the same `clientId` only to the
unanswered servers, as they come back; a rate limit SHALL be waited out as usual. Once every server it was sent to
has answered, the outcome SHALL be "sent" when any stored it, otherwise the last answer's.

#### Scenario: A handoff confirmed while the primary is down goes through the secondary

- **WHEN** the primary cannot be reached, the secondary is connected, and the user presses Send
- **THEN** `handoff.send` goes to the secondary, and the handoff leaves the Outgoing tab when it answers

#### Scenario: A lost answer is resent through another server after 60 seconds

- **WHEN** a send to the primary loses its answer, the primary stays unreachable, and the secondary is connected
- **THEN** after 60 seconds `handoff.send` goes to the secondary with the same `clientId`, and not before

#### Scenario: A restart does not resend through another server at once

- **WHEN** a send to the primary lost its answer an hour ago, spekterm starts, and the secondary authenticates a
  moment before the primary
- **THEN** `handoff.send` goes to the primary once it authenticates, and nothing is sent to the secondary

#### Scenario: A refusal from the second server keeps the handoff uncertain

- **WHEN** a send to the primary lost its answer, the resend through the secondary is answered `RATE_LIMITED`
- **THEN** Discard is not offered, and the handoff is still resent with the same `clientId`

#### Scenario: A refused resend still says it may have been delivered

- **WHEN** a send to the primary lost its answer, the secondary refuses the resend with `RECIPIENT_UNKNOWN`, and the
  device is then revoked
- **THEN** the handoff is refused with `SEND_UNCERTAIN`, permanent

#### Scenario: A server unlisted after a lost answer does not hold the handoff for 30 days

- **WHEN** a send to a secondary lost its answer and the primary then stops listing that secondary
- **THEN** 60 seconds later the handoff is sent to the preferred server with the same `clientId`

#### Scenario: A lost answer is resent to the same server when it is back in time

- **WHEN** a send to the primary loses its answer and the primary's connection authenticates again within 60 seconds
- **THEN** `handoff.send` goes to the primary again with the same `clientId`, and nothing is sent to the secondary

#### Scenario: A rate limit does not move a handoff

- **WHEN** the primary answers `RATE_LIMITED` and the secondary is connected
- **THEN** the handoff waits for `retryAt` and is sent to the preferred server then, not to the secondary at once

### Requirement: An incoming handoff is acknowledged where it was offered, and one resent through two servers is shown once

Every stored incoming handoff SHALL record the server that offered it and the sender's `clientId` when the offer
carries one. `handoff.received` for it SHALL be sent only to that server, and after a server's connection
authenticates, spekterm SHALL resend `handoff.received` for that server's stored handoffs whose acknowledgement was
not answered.

Offers whose sender id and `clientId` are equal, from different servers or under different ids, SHALL be **one
handoff** (a group). spekterm SHALL keep the sender id and `clientId` of every stored offer, shown or not, for as long
as it keeps the offer's id. Each such offer SHALL be stored hidden and acknowledged on the server that offered it.
**An offer of a group SHALL be shown only while no other offer of that group is acknowledged `{}` or shown**: the
first offer whose acknowledgement is answered `{}`, or that rule 5 or 6 of the receiving requirement shows, is the one
shown, notified and reported on; once one is, every other offer of the group SHALL stay hidden, never be shown or
notified, and never be reported on — also when its own acknowledgement is answered `{}` later, and also when it was
stored first. An offer without `clientId` SHALL NOT be treated as the same as any other.

#### Scenario: A handoff resent through a second server is shown once

- **WHEN** the same teammate's handoff with one `clientId` is offered by the primary, acknowledged and shown, and a
  minute later offered by a secondary
- **THEN** the inbox still shows one item, and the secondary receives `handoff.received` for its copy

#### Scenario: A copy whose acknowledgement hangs on a dead server does not hide the handoff

- **WHEN** a handoff offered by the primary is stored and its acknowledgement unanswered when the primary goes down,
  and the same handoff resent through a secondary is acknowledged there
- **THEN** the secondary's copy is shown, and reports go to the secondary only

#### Scenario: A copy shown because its server lost it keeps the other hidden

- **WHEN** the primary's copy is stored with its acknowledgement hanging, the secondary's copy is answered
  `HANDOFF_UNKNOWN` and shown, and the primary later answers the first acknowledgement `{}`
- **THEN** the inbox still shows one item, and no report is sent for the primary's copy

#### Scenario: Acknowledgements after a reconnect go to their own server

- **WHEN** handoffs offered by the primary and by a secondary are stored with unanswered acknowledgements, and only
  the secondary's connection comes back
- **THEN** spekterm resends `handoff.received` to the secondary for its handoff only

## MODIFIED Requirements

### Requirement: An incoming handoff is stored hidden, acknowledged, and shown only after the acknowledgement is answered

On `handoff.incoming` (protocol §10), spekterm SHALL follow the receiving rules the server's delivery rests on
(protocol §11):

1. a handoff whose id it has not stored SHALL be **stored durably, hidden from the inbox**, then acknowledged
   (`handoff.received`). It SHALL be shown in the inbox, and notified, only once the acknowledgement is answered `{}`;
2. a handoff whose id is already stored SHALL NOT be shown again, and **SHALL be acknowledged again**;
3. after reconnecting to a server, every stored handoff that server offered whose acknowledgement was not answered
   SHALL be acknowledged again;
4. on `HANDOFF_DELIVERED_ELSEWHERE` or `HANDOFF_EXPIRED`, the stored handoff SHALL be removed without having been
   shown; its id SHALL be kept to recognise a repeat;
5. on `HANDOFF_UNKNOWN` for a stored handoff, or when the server's operations no longer list `handoff.received`,
   it SHALL be shown: spekterm's copy is the only one left;
6. when the credential is discarded, stored handoffs whose acknowledgement was never answered `{}` SHALL be **shown,
   marked as possibly delivered to the member's other device too** — not removed: the acknowledgement may have
   reached the server with its answer lost, and a duplicate the user can recognise is better than a handoff lost
   (spekterm-server `protocol-clarifications`, §11 rule 6);
7. while the inbox has no room for another pending item, an offer SHALL be kept in memory only, **not stored and not
   acknowledged**, and SHALL be stored and acknowledged once there is room. An offer kept in memory is dropped when
   its connection ends; the server offers it again.

On a team with more than one server (`team-servers`), each rule applies on the server that offered the handoff, and
an offer that is the same handoff as another stored offer (the same sender and `clientId`) follows "An incoming
handoff is acknowledged where it was offered, and one resent through two servers is shown once": rules 1, 5 and 6
show at most one of such offers.

A handoff acknowledged `{}` that cannot enter the inbox at that moment SHALL stay stored and enter it when it can —
also at the next start, with or without a connection: it is this device's now. An answer `{}` for a handoff not
waiting for one SHALL change nothing. At most one acknowledgement per handoff SHALL be in flight.

**An offer spekterm cannot read** — an id outside the character set and length it can key, a payload encoding other
than `"none"`, or a sender handle that breaks the protocol's handle rule — SHALL NOT be stored or acknowledged (it
stays with the server, which can offer it to the member's other device), and SHALL leave **one visible trace** in the
inbox per handoff id, saying a teammate's handoff arrived that this version of spekterm cannot read. Not
acknowledging alone would be silent: for a member with one device, the handoff would wait unseen until it expires.

#### Scenario: An offer is acknowledged after it is stored

- **WHEN** a teammate's handoff arrives while spekterm is connected
- **THEN** it is in spekterm's hidden store before the acknowledgement is sent, and it appears in the inbox only after
  the acknowledgement is answered

#### Scenario: An acknowledgement lost before it was sent

- **WHEN** the member's other device is not connected, a handoff is stored and the connection drops before its
  acknowledgement is sent, and spekterm reconnects
- **THEN** the inbox holds that handoff once, and the server records it as delivered to this device

#### Scenario: An unreadable offer leaves a trace and no acknowledgement

- **WHEN** the server offers a handoff whose `payload.enc` is not `"none"`
- **THEN** spekterm does not acknowledge it, and the inbox shows one trace saying a teammate's handoff arrived that
  this version cannot read

#### Scenario: A repeat is acknowledged again, not shown twice

- **WHEN** the server offers a handoff whose id spekterm already stored and showed
- **THEN** spekterm acknowledges it again, and the inbox still holds it once

#### Scenario: A handoff delivered elsewhere never appears

- **WHEN** a stored handoff's acknowledgement is answered `HANDOFF_DELIVERED_ELSEWHERE`
- **THEN** it never appears in this device's inbox

#### Scenario: A full inbox does not take the offer

- **WHEN** the inbox has no room and a teammate's handoff is offered
- **THEN** spekterm neither stores nor acknowledges it, and once the user makes room it is stored, acknowledged and
  shown

#### Scenario: A revoked device shows what it never had confirmed, marked

- **WHEN** a handoff is stored, its acknowledgement unanswered, and the device is revoked
- **THEN** the handoff appears in the inbox, marked as possibly also delivered to the member's other device

### Requirement: A confirmed handoff is sent once, and resent safely

When the user presses Send, the handoff SHALL be recorded as confirmed **before** any request is made, with a
`clientId` chosen once for it. Recording, sending and Discard SHALL be applied in one order, so a Discard that the
user made before the request was recorded as made means the request is never made. spekterm SHALL then send `handoff.send` with that `clientId`, the recipient's handle
and the payload `{enc: "none", title, body}`:

- at once when connected and the server's operations list `handoff.send`;
- otherwise when the connection is next up, the confirmation kept across restarts;
- after a lost answer (the connection ended before the answer), again **with the same `clientId`**, so the server
  answers with the handoff it already stored instead of storing a second (protocol §5);
- after `RATE_LIMITED`, again at `detail.retryAt`, without asking the user again;
- after `INTERNAL`, again after a backoff, with the same `clientId`. A request timeout ends the connection and is a
  lost answer. A handoff waiting for its retry SHALL NOT hold back other confirmed handoffs.

The answer SHALL decide the outcome:

| Answer | Outcome |
|---|---|
| `ok` (with or without `duplicate`) | sent: the handoff leaves the Outgoing tab |
| `RATE_LIMITED` | waits until `retryAt`, shown with that time |
| `RECIPIENT_UNKNOWN`, `RECIPIENT_IS_SELF`, `BAD_PARAMS`, `HANDOFF_ID_REUSED` | refused: shown in the Outgoing tab with the reason until the user dismisses it |
| `INTERNAL` | retried after a backoff, with the same `clientId` |
| no answer: the connection ended, or a request timeout ended it | a lost answer: resent with the same `clientId` |

A sent handoff whose recipient has no device (`recipient.deviceCount` is 0) SHALL say so in its receipt, and the
Outgoing tab SHALL show it as sent and waiting until the recipient adds a device, until the user dismisses that
line. While a request is in flight, its answer was lost, or it was answered `INTERNAL` or timed out, Discard SHALL NOT be
offered: the server may already hold the handoff. An answer that says the server did not store it (`RATE_LIMITED`, a
refusal) SHALL make Discard available again — on a team with more than one server, only once every server the
handoff was sent to has answered so (`team-servers`); until then the answering server's outcome is shown and the
handoff stays one that may have been delivered.

When the credential is discarded (`team-membership`):

- a confirmed handoff never requested SHALL be refused with `TEAM_UNAVAILABLE` (temporary: nothing was sent);
- a confirmed handoff whose request may have reached a server (unanswered, lost, `INTERNAL`, timed out — on any of
  the servers it was sent to) SHALL be refused with `SEND_UNCERTAIN`, **permanent**, with a reason saying it may have been delivered and must not be
  written again without asking the user. Its `clientId` belonged to that membership, so a resend under another one
  could deliver it twice.

#### Scenario: A lost answer is resent with the same clientId

- **WHEN** the user presses Send and the connection drops before the answer, then comes back
- **THEN** spekterm sends `handoff.send` again with the same `clientId`, and the server holds one handoff

#### Scenario: Confirmed while offline, sent when connected

- **WHEN** the device is not connected, the user presses Send, quits and reopens spekterm, and the connection comes up
- **THEN** the handoff is sent once, and it leaves the Outgoing tab

#### Scenario: A rate limit is waited out

- **WHEN** the server answers `RATE_LIMITED` with a `retryAt` one minute ahead
- **THEN** the Outgoing tab shows the handoff waiting until that time, and spekterm sends it again then without the
  user pressing Send again

#### Scenario: A rate-limited handoff can still be discarded

- **WHEN** the server answers `RATE_LIMITED` and the user presses Discard before `retryAt`
- **THEN** the handoff leaves the Outgoing tab and is not sent at `retryAt`

#### Scenario: A send that may have arrived is not offered for a retry

- **WHEN** the answer to a send is lost and the device is then revoked
- **THEN** the handoff is refused as possibly delivered, and its receipt states `rejected`, permanent

#### Scenario: A refused send stays visible with its reason

- **WHEN** the server answers `RECIPIENT_UNKNOWN` because the teammate left the team
- **THEN** the Outgoing tab shows the handoff as refused with a reason saying the recipient is no longer on the team
