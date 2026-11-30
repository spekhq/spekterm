import assert from 'node:assert/strict'
import test from 'node:test'

import { readServers, teamIdOf } from './team-servers'

const JOINED = 'wss://a.example.com:8443'
const FP_A = 'A'.repeat(64)
const FP_B = 'B'.repeat(64)

test('the secondaries are taken in order, the primary entry skipped', () => {
  const r = readServers(
    {
      team: { id: 'team_0123', name: 'Acme' },
      servers: [
        { url: JOINED, role: 'primary', fp: FP_A },
        { url: 'wss://b.example.com', role: 'secondary', fp: FP_B },
        { url: 'wss://c.example.com:9443', role: 'secondary' },
      ],
    },
    JOINED,
  )
  assert.equal(r.teamId, 'team_0123')
  assert.deepEqual(r.servers, [{ address: 'wss://b.example.com', fingerprint: FP_B }, { address: 'wss://c.example.com:9443' }])
})

test('no servers field means no secondaries', () => {
  assert.deepEqual(readServers({ team: { name: 'Acme' } }, JOINED), { servers: [] })
})

test("the primary's entry with another pin or spelling is ignored", () => {
  const r = readServers({ servers: [{ url: 'wss://primary.example.com', role: 'primary', fp: FP_B }] }, JOINED)
  assert.deepEqual(r.servers, [])
})

test('a bad entry is dropped alone', () => {
  const r = readServers(
    {
      servers: [
        { url: 'https://b.example.com', role: 'secondary' },
        { url: 'wss://user:pw@b.example.com', role: 'secondary' },
        { url: 'wss://b.example.com/path', role: 'secondary' },
        { url: 'wss://b.example.com', role: 'secondary', fp: 'b'.repeat(64) },
        { url: 'wss://b.example.com', role: 'other' },
        { url: 'wss://d.example.com', role: 'secondary' },
      ],
    },
    JOINED,
  )
  assert.deepEqual(r.servers, [{ address: 'wss://d.example.com' }])
})

test('the joined address and repeats are skipped, compared normalized', () => {
  const r = readServers(
    {
      servers: [
        { url: `${JOINED}/`, role: 'secondary' },
        { url: 'wss://b.example.com/', role: 'secondary' },
        { url: 'wss://b.example.com', role: 'secondary' },
      ],
    },
    JOINED,
  )
  assert.deepEqual(r.servers, [{ address: 'wss://b.example.com' }])
})

test('at most eight are kept', () => {
  const servers = Array.from({ length: 10 }, (_, i) => ({ url: `wss://s${i}.example.com`, role: 'secondary' }))
  assert.equal(readServers({ servers }, JOINED).servers.length, 8)
})

test('a team id outside the id rule is not taken', () => {
  assert.equal(teamIdOf({ team: { id: '-bad' } }), undefined)
  assert.equal(teamIdOf({ team: { id: 'x'.repeat(65) } }), undefined)
  assert.equal(teamIdOf(null), undefined)
})
