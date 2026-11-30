## ADDED Requirements

### Requirement: The Sent list is kept per server and shows one row per handoff

On a team with more than one server (`team-servers`), the stored sequence number, the record that a reset is in
progress and every rule of "The Sent list is synchronized from the last stored sequence number" SHALL apply **per
server**: after each server's connection authenticates, spekterm SHALL synchronize that server from its own stored
sequence number; a `handoff.status` event SHALL apply to that server's records only; a reset on one server SHALL
replace and mark only that server's records; a close 1011 SHALL resynchronize only that server. A record SHALL be
stored with the server it came from and matched by that server and its id.

The Sent list, the sending session's view of its teammate handoffs and the notifications SHALL treat the records of
one `clientId` from different servers as **one handoff**: shown in one row whose status is the most advanced — in the
order expired, pending, delivered, taken, then done or declined, the later change winning a tie — and notified as "The
sending device is notified when a handoff ends" states for the merged row: when its status becomes done, declined or
expired, or its report count grows.

#### Scenario: Each server is synchronized from its own sequence number

- **WHEN** the stored sequence numbers are 120 for the primary and 7 for the secondary, and both connect
- **THEN** spekterm requests `handoff.sync` after 120 from the primary and after 7 from the secondary

#### Scenario: A handoff stored on two servers is one row with the advanced status

- **WHEN** a handoff resent through the secondary is `delivered` on the primary and `done` on the secondary
- **THEN** the Sent list shows one row with status done, and the sending device is notified once

#### Scenario: An expired copy beside a pending one notifies nothing

- **WHEN** a handoff's first copy expires on the primary while its resent copy still waits on the secondary
- **THEN** the row shows pending and no expiry notification is raised

#### Scenario: An expired copy beside a delivered one notifies nothing

- **WHEN** one copy of a handoff expires on a server while the other copy is delivered
- **THEN** the row shows delivered and no expiry notification is raised

### Requirement: Reports go to the server that offered the handoff

Reports on a teammate's handoff (`taken`, `declined`, `done`) SHALL be sent only to the server that offered the
handoff shown, as recorded with it, and SHALL wait while that server's connection is not authenticated. A report entry
stored before this requirement existed SHALL go to the primary. When the primary stops listing that server, its
waiting reports SHALL be paused, and SHALL stop with the not-sent trace and notification only after it has gone
unlisted for 30 days (`team-servers`).

#### Scenario: A report waits for its own server

- **WHEN** a handoff offered by the secondary is taken, the secondary is down and the primary is connected
- **THEN** no `handoff.update` is sent to the primary, and `taken` is sent to the secondary once it is back

## MODIFIED Requirements

### Requirement: The sending device is notified when a handoff ends

When a record of status done, declined or expired is applied, the device that sent it (`sentFrom`) is this device,
and either a stored copy of it exists with another status or report count, or it is a send of this device still
waiting for its answer, spekterm SHALL raise a desktop notification. The answer to a send SHALL count as such a
record (a resend after a lost answer may already be final). Every handoff this device sends SHALL have a stored copy
from the moment the server answers the send. Any other record with no stored copy SHALL NOT notify, and no record
applied while a reset is in progress SHALL notify. Other devices of the member SHALL
update their list without notifying.

On a team with more than one server (`team-servers`), a handoff's records of one `clientId` from different servers
are one handoff: the record's status and report count above are those of the merged row (its most advanced status
and the report count of the record that carries it), so a record notifies only when it changes the merged row's status
to done, declined or expired, or raises the merged row's report count.

The notification SHALL use fixed copy, the local title (or the recipient's display name when there is none) and,
for done and for a declined handoff with a reason, the beginning of the text, each non-fixed field reduced as
third-party text is before it enters a notification (`agent-intake`). Notifications SHALL coalesce with the inbox's
others; activating one made only of Sent items SHALL open the Sent tab.

#### Scenario: Done notifies the sending device only

- **WHEN** the member's laptop sent a handoff and both the laptop and the desktop are connected, and the handoff
  becomes done
- **THEN** the laptop raises one notification and the desktop raises none, and both list it as done

#### Scenario: A newer report notifies again

- **WHEN** a done handoff receives a second report
- **THEN** the sending device raises one more notification

#### Scenario: A resent send that is already done notifies once

- **WHEN** this device's send was stored by the server but its answer was lost, the handoff became done meanwhile,
  and the resend is answered with status done
- **THEN** the device raises one notification for it

#### Scenario: Upgrading does not notify old results

- **WHEN** a member who sent handoffs with an earlier spekterm synchronizes for the first time
- **THEN** the Sent list shows them and no notification is raised

#### Scenario: Activating the notification opens the Sent tab

- **WHEN** the user activates a notification about a done handoff
- **THEN** the window comes forward with the inbox open on the Sent tab

#### Scenario: A copy on another server does not notify twice

- **WHEN** a handoff resent through a secondary becomes done there, and later its copy on the primary is reported
  delivered
- **THEN** the sending device raises one notification, for done
