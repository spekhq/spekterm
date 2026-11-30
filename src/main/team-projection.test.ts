import assert from 'node:assert/strict'
import test from 'node:test'

import { projectTeam } from './team-projection'
import type { TeamSnapshot } from './team-service'

const SNAPSHOT: TeamSnapshot = {
  enabled: true,
  status: 'connected',
  membership: {
    server: { address: 'wss://team.example.com', fingerprint: 'A'.repeat(64) },
    team: { name: 'Acme' },
    member: { id: 'm_1', handle: 'sam', displayName: 'Sam', deviceCount: 2 },
    device: { id: 'd_SECRET_ID', name: 'laptop' },
    operations: ['team.members'],
    members: { list: [{ id: 'm_1', handle: 'sam', displayName: 'Sam' }], fetchedAt: 1 },
  },
}

test('the projection carries no device id and marks the member itself', () => {
  const view = projectTeam(SNAPSHOT)
  assert.doesNotMatch(JSON.stringify(view), /d_SECRET_ID|m_1/)
  assert.deepEqual(view.membership?.members, [{ handle: 'sam', displayName: 'Sam', you: true }])
  assert.equal(view.membership?.pinned, true)
})

test('control: a field added to the snapshot does not reach the projection', () => {
  const extended = { ...SNAPSHOT, membership: { ...SNAPSHOT.membership!, deviceSecret: 'PLAINTEXT' } } as unknown as TeamSnapshot
  assert.doesNotMatch(JSON.stringify(projectTeam(extended)), /PLAINTEXT/)
})

test('the relay part carries counts and reasons only, and only with a membership (phone-relay)', () => {
  const relay = { on: true, available: false, blocked: 'remote-off' as const, phones: { withGrant: 1, paired: 2 }, limitReached: false }
  const view = projectTeam(SNAPSHOT, { ...relay, grant: 'g_SECRET', secret: 'PLAINTEXT' } as typeof relay)
  assert.deepEqual(view.relay, relay)
  assert.doesNotMatch(JSON.stringify(view), /g_SECRET|PLAINTEXT/)
  assert.equal(projectTeam({ ...SNAPSHOT, membership: null }, relay).relay, undefined)
})

test('the servers carry address, role, pinned and state — never the team id or a pin value (team-servers)', () => {
  const snapshot: TeamSnapshot = {
    ...SNAPSHOT,
    membership: { ...SNAPSHOT.membership!, teamId: 'team_SECRET', servers: [{ address: 'wss://b.example.com', fingerprint: 'F'.repeat(64) }] },
    servers: [
      { address: 'wss://team.example.com', role: 'primary', pinned: true, state: 'reconnecting', reason: 'TIMEOUT', nextAt: 5 },
      { address: 'wss://b.example.com', role: 'secondary', pinned: true, state: 'set-aside', reason: 'REFUSED' },
    ],
  }
  const view = projectTeam(snapshot)
  assert.deepEqual(view.servers?.map((s) => [s.role, s.state, s.reason]), [
    ['primary', 'reconnecting', 'TIMEOUT'],
    ['secondary', 'set-aside', 'REFUSED'],
  ])
  assert.doesNotMatch(JSON.stringify(view), /team_SECRET|FFFFFFFF|AAAAAAAA/)
})
