import '../../scripts/lib/test-tmp.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'

import { MAX_BODY_LENGTH } from './intake-schema'
import { deviceItems, listView } from './intake-projection'
import { IntakeService } from './intake-service'
import { IntakeStore } from './intake-store'
import type { Answer } from './team-connection'
import { type InboxTeamPort, readOffer, TEAMMATE_ADAPTER, TeammateInbox, teammateIntakeId } from './teammate-inbox'
import type { MembershipStamp } from './teammate-outbox'

const A: MembershipStamp = { server: 'wss://team-a.example:8443', memberId: 'm_me' }

class FakeTeam implements InboxTeamPort {
  stamp: MembershipStamp | null = A
  name = 'Acme'
  isConnected = true
  ops = ['handoff.send', 'handoff.received', 'handoff.update', 'team.members']
  device: string | null = 'd_laptop'
  acks: { id: string; storedAtAck: string | null }[] = []
  /** Pending acknowledgements, answered by the test. */
  pending: { id: string; resolve: (a: Answer) => void; reject: (e: Error) => void }[] = []
  file = ''
  autoAnswer: ((id: string) => Answer) | null = () => ({ ok: true, r: {} })

  membership(): MembershipStamp | null {
    return this.stamp
  }
  teamName(): string {
    return this.name
  }
  operations(): string[] {
    return this.ops
  }
  connected(): boolean {
    return this.isConnected
  }
  deviceId(): string | null {
    return this.device
  }
  /** Secondaries, and which servers are up (unset: the stamp's server alone, while `isConnected`). */
  serversUp: Set<string> | null = null
  /** The server of each acknowledgement, in order. */
  ackServers: string[] = []
  #up(server: string): boolean {
    return this.serversUp ? this.serversUp.has(server) : this.isConnected && server === this.stamp?.server
  }
  available(server: string, m: string): boolean {
    return this.#up(server) && this.ops.includes(m)
  }
  linkUp(server: string): boolean {
    return this.#up(server)
  }
  requestOn(server: string, _m: string, p: Record<string, unknown>): Promise<Answer> {
    const id = p.id as string
    this.ackServers.push(server)
    this.acks.push({ id, storedAtAck: fs.existsSync(this.file) ? fs.readFileSync(this.file, 'utf8') : null })
    if (this.autoAnswer) return Promise.resolve(this.autoAnswer(id))
    return new Promise((resolve, reject) => this.pending.push({ id, resolve, reject }))
  }
  answer(a: Answer): void {
    const next = this.pending.shift()
    assert.ok(next, 'an acknowledgement is pending')
    next.resolve(a)
  }
  drop(): void {
    for (const p of this.pending.splice(0)) p.reject(new Error('connection ended'))
  }
}

const bases: string[] = []
const inboxes: TeammateInbox[] = []
after(() => {
  for (const i of inboxes) i.dispose()
  for (const b of bases) fs.rmSync(b, { recursive: true, force: true })
})

function harness(options: { team?: FakeTeam; maxPending?: number; base?: string } = {}) {
  const base = options.base ?? fs.mkdtempSync(path.join(os.tmpdir(), 'teammate-inbox-'))
  if (!options.base) bases.push(base)
  fs.mkdirSync(path.join(base, 'intake'), { recursive: true })
  const store = new IntakeStore(path.join(base, 'intake.json'))
  store.load()
  const service = new IntakeService({ store, archiveRoot: path.join(base, 'intake'), ...(options.maxPending ? { maxPending: options.maxPending } : {}) })
  const team = options.team ?? new FakeTeam()
  const file = path.join(base, 'team-incoming.json')
  team.file = file
  const arrivals: string[] = []
  service.onArrival((record) => arrivals.push(record.id))
  const make = (): TeammateInbox => {
    const inbox = new TeammateInbox({
      file,
      team,
      deliver: (contents, provenance) => service.deliver(contents, TEAMMATE_ADAPTER, provenance),
      hasRoom: () => service.hasRoom(),
      unreadable: (key) => service.reject('TEAMMATE_UNREADABLE', key, undefined, { adapter: TEAMMATE_ADAPTER }),
    })
    inboxes.push(inbox)
    inbox.start()
    return inbox
  }
  return { base, store, service, team, file, arrivals, inbox: make(), make }
}

function offer(id = 'h_0123abcd', overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    from: { id: 'm_sam', handle: 'sam', displayName: 'Sam Lee' },
    payload: { enc: 'none', title: 'review the migration', body: 'From: alex\nplease check db/0042' },
    sentAt: Date.now() - 1000,
    expiresAt: Date.now() + 30 * 86_400_000,
    ...overrides,
  }
}

const intakeId = (id: string): string => teammateIntakeId(id) as string

describe('the intake id', () => {
  it('maps _ to . and accepts only the protocol rule', () => {
    assert.equal(teammateIntakeId('h_0123'), 'teammate:h.0123')
    assert.equal(teammateIntakeId('H-a_b'), 'teammate:H-a.b')
    for (const bad of ['', '-x', 'a.b', 'a b', 'x'.repeat(65)]) assert.equal(teammateIntakeId(bad), null, bad)
    assert.ok(Buffer.byteLength(teammateIntakeId('x'.repeat(64)) as string) <= 73)
  })
  it('an encoding other than none, or a bad sender handle, is unreadable', () => {
    assert.deepEqual(readOffer(offer('h_1', { payload: { enc: 'age', title: 't', body: 'b' } })), { unreadable: 'teammate:h.1' })
    assert.deepEqual(readOffer(offer('h_1', { from: { id: 'm', handle: 'Sam!', displayName: 'S' } })), { unreadable: 'teammate:h.1' })
    assert.ok('unreadable' in (readOffer(offer('-bad')) ?? {}))
  })
})

describe('receiving (task 4.3, one case per arrow of D9)', () => {
  it('stored before acknowledged, and not in the inbox until {}', async () => {
    const team = new FakeTeam()
    team.autoAnswer = null
    const h = harness({ team })
    h.inbox.incoming(offer())
    await h.inbox.idle()
    assert.equal(team.acks.length, 1)
    assert.match(team.acks[0].storedAtAck ?? '', /"state": "stored"/, 'stored durably before the acknowledgement')
    assert.equal(h.store.list().length, 0, 'hidden while unanswered')
    team.answer({ ok: true, r: {} })
    await h.inbox.idle()
    const record = h.store.get(TEAMMATE_ADAPTER, intakeId('h_0123abcd'))
    assert.equal(record?.state, 'pending')
    assert.deepEqual(h.arrivals, [intakeId('h_0123abcd')])
  })

  it('the item: the sender from the server, no folder, the third-party prompt, the handoff limit', async () => {
    const h = harness()
    h.inbox.incoming(offer('h_1', { payload: { enc: 'none', title: 't', body: 'x'.repeat(15_000) } }))
    await h.inbox.idle()
    const record = h.store.get(TEAMMATE_ADAPTER, intakeId('h_1'))
    const content = record?.content
    assert.ok(content)
    assert.equal(content.verified.adapter, TEAMMATE_ADAPTER)
    assert.equal(content.verified.originKind, 'teammate')
    assert.equal(content.verified.originId, 'sam')
    assert.equal(content.authored.actor, 'Sam Lee')
    assert.equal(content.authored.originLabel, 'Acme')
    assert.equal(content.verified.targetFolderId, undefined)
    assert.equal(content.verified.firstPartyBody, undefined)
    assert.equal(content.verified.handoffBodyLimit, true)
    assert.equal(content.authored.body.length, 15_000)
    assert.ok(15_000 > MAX_BODY_LENGTH)
  })

  it('the sender is the server’s, not the text’s', async () => {
    const h = harness()
    h.inbox.incoming(offer())
    await h.inbox.idle()
    const content = h.store.get(TEAMMATE_ADAPTER, intakeId('h_0123abcd'))?.content
    assert.equal(content?.verified.originId, 'sam')
    assert.doesNotMatch(`${content?.authored.actor} ${content?.verified.originId} ${content?.authored.originLabel}`, /alex/)
  })

  it('a repeat is acknowledged again and not shown twice', async () => {
    const h = harness()
    h.inbox.incoming(offer())
    await h.inbox.idle()
    h.inbox.incoming(offer())
    await h.inbox.idle()
    assert.equal(h.team.acks.length, 2)
    assert.equal(h.arrivals.length, 1)
  })

  it('a later offer with a changed display name does not change the item', async () => {
    const h = harness()
    h.inbox.incoming(offer())
    await h.inbox.idle()
    h.inbox.incoming(offer('h_0123abcd', { from: { id: 'm_sam', handle: 'sam', displayName: 'Samuel' } }))
    await h.inbox.idle()
    assert.equal(h.store.get(TEAMMATE_ADAPTER, intakeId('h_0123abcd'))?.content?.authored.actor, 'Sam Lee')
    assert.equal(h.service.notices().filter((n) => n.code === 'DUPLICATE').length, 0)
  })

  it('a reconnect re-acknowledges without a second acknowledgement in flight', async () => {
    const team = new FakeTeam()
    team.autoAnswer = null
    const h = harness({ team })
    h.inbox.incoming(offer())
    await h.inbox.idle()
    h.inbox.incoming(offer()) // in flight already: no second one
    h.inbox.connected()
    await h.inbox.idle()
    assert.equal(team.acks.length, 1)
    team.drop() // the connection ended before the answer
    await h.inbox.idle()
    h.inbox.connected()
    await h.inbox.idle()
    assert.equal(team.acks.length, 2, 'acknowledged again after reconnecting')
    team.answer({ ok: true, r: {} })
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 1)
  })

  it('an acknowledgement lost before it was sent: the reconnect sends it, and the inbox holds it once', async () => {
    const team = new FakeTeam()
    team.isConnected = false // the connection dropped right after the event: the acknowledgement was never sent
    const h = harness({ team })
    h.inbox.incoming(offer())
    await h.inbox.idle()
    assert.equal(team.acks.length, 0)
    assert.equal(h.inbox.entries()[0].state, 'stored')
    team.isConnected = true
    h.inbox.connected()
    await h.inbox.idle()
    assert.equal(team.acks.length, 1)
    assert.equal(h.arrivals.length, 1)
  })

  for (const code of ['HANDOFF_DELIVERED_ELSEWHERE', 'HANDOFF_EXPIRED']) {
    it(`${code}: never shown, the id kept`, async () => {
      const team = new FakeTeam()
      team.autoAnswer = () => ({ ok: false, e: { code, message: '' } })
      const h = harness({ team })
      h.inbox.incoming(offer())
      await h.inbox.idle()
      assert.equal(h.store.list().length, 0)
      const [entry] = h.inbox.entries()
      assert.equal(entry.state, 'gone')
      assert.equal(entry.body, undefined, 'its content is removed')
      h.inbox.incoming(offer())
      await h.inbox.idle()
      assert.equal(h.store.list().length, 0, 'a repeat is recognised')
    })
  }

  it('HANDOFF_UNKNOWN: shown', async () => {
    const team = new FakeTeam()
    team.autoAnswer = () => ({ ok: false, e: { code: 'HANDOFF_UNKNOWN', message: '' } })
    const h = harness({ team })
    h.inbox.incoming(offer())
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 1)
  })

  it('no handoff.received operation: shown', async () => {
    const team = new FakeTeam()
    team.ops = ['handoff.send']
    const h = harness({ team })
    h.inbox.incoming(offer())
    await h.inbox.idle()
    assert.equal(team.acks.length, 0)
    assert.equal(h.arrivals.length, 1)
  })

  it('{} to an entry not waiting for one changes nothing', async () => {
    const team = new FakeTeam()
    team.autoAnswer = null
    const h = harness({ team })
    h.inbox.incoming(offer())
    await h.inbox.idle()
    team.answer({ ok: true, r: {} })
    await h.inbox.idle()
    h.inbox.incoming(offer())
    await h.inbox.idle()
    team.answer({ ok: true, r: {} })
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 1)
    assert.equal(h.inbox.entries()[0].state, 'shown')
  })

  it('a discarded credential shows stored entries, marked possibly elsewhere, and keeps acked ones', async () => {
    const team = new FakeTeam()
    team.autoAnswer = null
    const h = harness({ team, maxPending: 1 })
    // One acked that cannot enter (the inbox is full), one stored with its acknowledgement unanswered.
    await h.service.deliver(JSON.stringify({ id: 'x1', origin: { kind: 'k', id: 'i', label: 'l' }, title: 't', body: 'b' }), 'file')
    h.inbox.incoming(offer('h_acked'))
    await h.inbox.idle()
    // Full inbox: kept in memory, not stored. Make room so it is stored, then fill again.
    assert.equal(team.acks.length, 0)
    h.store.setState('file', 'x1', 'accepted')
    await h.inbox.tick()
    await h.inbox.idle()
    assert.equal(team.acks.length, 1)
    team.answer({ ok: true, r: {} })
    await h.inbox.idle()
    assert.equal(h.store.get(TEAMMATE_ADAPTER, intakeId('h_acked'))?.state, 'pending')
    h.inbox.incoming(offer('h_stored'))
    await h.inbox.idle()
    // The inbox is full again (the first teammate item is pending); h_stored waits in memory.
    h.store.setState(TEAMMATE_ADAPTER, intakeId('h_acked'), 'accepted')
    await h.inbox.tick()
    await h.inbox.idle()
    assert.equal(h.inbox.entries().find((e) => e.id === 'h_stored')?.state, 'stored')
    // Revoked now.
    team.stamp = null
    team.isConnected = false
    team.drop()
    h.inbox.credentialDiscarded()
    await h.inbox.idle()
    const record = h.store.get(TEAMMATE_ADAPTER, intakeId('h_stored'))
    assert.equal(record?.state, 'pending')
    assert.equal(record?.content?.verified.possiblyElsewhere, true)
    assert.equal(record?.content?.authored.originLabel, 'Acme', 'built from the stored entry, which keeps the team name')
  })

  it('a full inbox neither stores nor acknowledges, then does both once there is room', async () => {
    const h = harness({ maxPending: 1 })
    await h.service.deliver(JSON.stringify({ id: 'x1', origin: { kind: 'k', id: 'i', label: 'l' }, title: 't', body: 'b' }), 'file')
    h.inbox.incoming(offer())
    await h.inbox.idle()
    assert.equal(h.team.acks.length, 0)
    assert.equal(h.inbox.entries().length, 0)
    h.store.setState('file', 'x1', 'accepted')
    await h.inbox.tick()
    await h.inbox.idle()
    assert.equal(h.team.acks.length, 1)
    assert.equal(h.store.get(TEAMMATE_ADAPTER, intakeId('h_0123abcd'))?.state, 'pending')
  })

  it('an offer kept in memory is dropped when its connection ends', async () => {
    const h = harness({ maxPending: 1 })
    await h.service.deliver(JSON.stringify({ id: 'x1', origin: { kind: 'k', id: 'i', label: 'l' }, title: 't', body: 'b' }), 'file')
    h.inbox.incoming(offer())
    await h.inbox.idle()
    h.inbox.disconnected()
    h.store.setState('file', 'x1', 'accepted')
    await h.inbox.tick()
    await h.inbox.idle()
    assert.equal(h.team.acks.length, 0)
  })

  it('an acked entry left by a crash reaches the inbox at the next start, without a connection', async () => {
    const team = new FakeTeam()
    const h = harness({ team, maxPending: 1 })
    await h.service.deliver(JSON.stringify({ id: 'x1', origin: { kind: 'k', id: 'i', label: 'l' }, title: 't', body: 'b' }), 'file')
    // Stored and acknowledged while there was room... simulate by writing the store directly.
    fs.writeFileSync(
      h.file,
      JSON.stringify({
        version: 1,
        entries: [{ id: 'h_crash', state: 'acked', membership: A, expiresAt: Date.now() + 1e9, from: { id: 'm_sam', handle: 'sam', displayName: 'Sam Lee' }, team: 'Acme', title: 't', body: 'b', sentAt: 1 }],
      }),
    )
    h.store.setState('file', 'x1', 'accepted')
    team.isConnected = false
    team.stamp = A
    h.make()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(h.store.get(TEAMMATE_ADAPTER, intakeId('h_crash'))?.state, 'pending')
  })

  it('an unreadable offer leaves one trace and no acknowledgement', async () => {
    const h = harness()
    h.inbox.incoming(offer('h_enc', { payload: { enc: 'x25519', title: 't', body: 'b' } }))
    h.inbox.incoming(offer('h_enc', { payload: { enc: 'x25519', title: 't', body: 'b' } }))
    await h.inbox.idle()
    assert.equal(h.team.acks.length, 0)
    assert.equal(h.inbox.entries().length, 0)
    const traces = h.service.notices().filter((n) => n.code === 'TEAMMATE_UNREADABLE')
    assert.equal(traces.length, 1)
    assert.equal(traces[0].count, 1)
    assert.equal(traces[0].permanent, false)
  })
})

describe('which handoffs may be reported on (teammate-handoff-return D8, task 3.1)', () => {
  it('an answered acknowledgement, this device, the current membership and handoff.update: reportable, also once shown', async () => {
    const h = harness()
    h.inbox.incoming(offer('h_r1'))
    await h.inbox.idle()
    const entry = h.inbox.entries().find((e) => e.id === 'h_r1')
    assert.equal(entry?.state, 'shown')
    assert.equal(entry?.answered?.deviceId, 'd_laptop')
    assert.deepEqual(h.inbox.reportable('h_r1'), { membership: A, deviceId: 'd_laptop' })
    // Kept across a restart.
    assert.ok(h.make().reportable('h_r1'))
  })

  it('HANDOFF_UNKNOWN: shown, not reportable', async () => {
    const team = new FakeTeam()
    team.autoAnswer = () => ({ ok: false, e: { code: 'HANDOFF_UNKNOWN', message: 'x' } })
    const h = harness({ team })
    h.inbox.incoming(offer('h_r2'))
    await h.inbox.idle()
    assert.equal(h.store.get(TEAMMATE_ADAPTER, intakeId('h_r2'))?.state, 'pending')
    assert.equal(h.inbox.reportable('h_r2'), null)
  })

  it('no handoff.received: shown, not reportable', async () => {
    const team = new FakeTeam()
    team.ops = ['handoff.send', 'handoff.update', 'team.members']
    const h = harness({ team })
    h.inbox.incoming(offer('h_r3'))
    await h.inbox.idle()
    assert.equal(h.store.get(TEAMMATE_ADAPTER, intakeId('h_r3'))?.state, 'pending')
    assert.equal(h.inbox.reportable('h_r3'), null)
  })

  it('a discarded credential: shown possibly elsewhere, not reportable', async () => {
    const team = new FakeTeam()
    team.autoAnswer = null
    const h = harness({ team })
    h.inbox.incoming(offer('h_r4'))
    await h.inbox.idle()
    team.stamp = null
    h.inbox.credentialDiscarded()
    await h.inbox.idle()
    team.stamp = A
    assert.equal(h.inbox.reportable('h_r4'), null)
  })

  it('another device of the same member, or a server without handoff.update: not reportable', async () => {
    const h = harness()
    h.inbox.incoming(offer('h_r5'))
    await h.inbox.idle()
    h.team.device = 'd_new'
    assert.equal(h.inbox.reportable('h_r5'), null)
    // Whether the server takes reports is read when the acknowledgement is answered (`team-server-failover` D8).
    const g = harness()
    g.team.ops = ['handoff.send', 'handoff.received']
    g.inbox.incoming(offer('h_r6'))
    await g.inbox.idle()
    assert.equal(g.inbox.reportable('h_r6'), null)
  })
})

describe('the phone does not see which items may be declined (teammate-handoff-return D9)', () => {
  it('a teammate item in the projection a paired device receives carries no decline mark', async () => {
    const h = harness()
    h.inbox.incoming(offer('h_p1'))
    await h.inbox.idle()
    const [item] = listView(h.store.list(), { rules: [], fallbackFolderId: null }, new Set())
    assert.equal(item.adapter, TEAMMATE_ADAPTER)
    for (const key of ['declinable', 'reportable', 'answered']) assert.ok(!(key in item), key)
  })
})


describe('more than one server (team-server-failover, design D8)', () => {
  const B = 'wss://team-b2.example:8443'
  const multi = (): FakeTeam => {
    const team = new FakeTeam()
    team.serversUp = new Set([A.server, B])
    return team
  }

  it('a copy offered by a secondary after the first was shown is acknowledged there and not shown', async () => {
    // Control: `#strip` dropping `clientId` and the sender → the second copy is not recognised and shows twice.
    const h = harness({ team: multi() })
    h.inbox.incoming(offer('h_p1', { clientId: 'c_1' }), A.server)
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 1)
    h.inbox.incoming(offer('h_s1', { clientId: 'c_1' }), B)
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 1, 'still one item')
    assert.deepEqual(h.team.ackServers, [A.server, B])
    assert.equal(h.inbox.entries().find((e) => e.id === 'h_s1')?.state, 'duplicate')
    assert.equal(h.inbox.reportable('h_s1'), null)
  })

  it("a copy whose acknowledgement hangs on a dead server does not hide the handoff", async () => {
    // Control: first stored wins → the secondary's copy is hidden and nothing is shown while the primary is dead.
    const team = multi()
    team.autoAnswer = null
    const h = harness({ team })
    h.inbox.incoming(offer('h_p2', { clientId: 'c_2' }), A.server)
    await h.inbox.idle()
    h.inbox.incoming(offer('h_s2', { clientId: 'c_2' }), B)
    await h.inbox.idle()
    // The secondary answers; the primary's acknowledgement never does.
    const pendingB = team.pending.findIndex((p) => p.id === 'h_s2')
    team.pending.splice(pendingB, 1)[0].resolve({ ok: true, r: {} })
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 1)
    assert.equal(h.arrivals[0], intakeId('h_s2'))
    assert.equal(h.inbox.reportable('h_s2')?.via, B, 'reports go to the secondary')
    // The primary answers later: its copy stays hidden.
    team.answer({ ok: true, r: {} })
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 1)
    assert.equal(h.inbox.entries().find((e) => e.id === 'h_p2')?.state, 'duplicate')
  })

  it('a copy shown because its server lost it keeps the later acknowledged copy hidden and unreported', async () => {
    // Control: show on `{}` regardless of the group → two items.
    const team = multi()
    team.autoAnswer = null
    const h = harness({ team })
    h.inbox.incoming(offer('h_p3', { clientId: 'c_3' }), A.server)
    await h.inbox.idle()
    h.inbox.incoming(offer('h_s3', { clientId: 'c_3' }), B)
    await h.inbox.idle()
    const pendingB = team.pending.findIndex((p) => p.id === 'h_s3')
    team.pending.splice(pendingB, 1)[0].resolve({ ok: false, e: { code: 'HANDOFF_UNKNOWN', message: '' } })
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 1)
    team.answer({ ok: true, r: {} })
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 1)
    assert.equal(h.inbox.entries().find((e) => e.id === 'h_p3')?.state, 'duplicate')
    assert.equal(h.inbox.reportable('h_p3'), null)
  })

  it('an offer without clientId is never a duplicate', async () => {
    const h = harness({ team: multi() })
    h.inbox.incoming(offer('h_p4'), A.server)
    h.inbox.incoming(offer('h_s4'), B)
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 2)
  })

  it('after a reconnect only the server that came back is acknowledged', async () => {
    // Control: resend every unanswered acknowledgement on the preferred server → the primary's goes to B too.
    const team = multi()
    team.serversUp = new Set()
    const h = harness({ team })
    h.inbox.incoming(offer('h_p5', { clientId: 'c_5' }), A.server)
    h.inbox.incoming(offer('h_s5', { clientId: 'c_6' }), B)
    await h.inbox.idle()
    assert.equal(team.acks.length, 0)
    team.serversUp = new Set([B])
    h.inbox.connected(B)
    await h.inbox.idle()
    assert.deepEqual(team.acks.map((a) => a.id), ['h_s5'])
    assert.deepEqual(team.ackServers, [B])
  })

  it('an entry stored by the previous version is acknowledged on the primary', async () => {
    const team = multi()
    team.serversUp = new Set()
    const h = harness({ team })
    h.inbox.incoming(offer('h_old'))
    await h.inbox.idle()
    assert.equal(h.inbox.entries()[0].via, undefined)
    team.serversUp = new Set([A.server, B])
    h.inbox.connected(A.server)
    await h.inbox.idle()
    assert.deepEqual(team.ackServers, [A.server])
  })

  it('a discard shows one entry per group', async () => {
    const team = multi()
    team.autoAnswer = null
    const h = harness({ team })
    h.inbox.incoming(offer('h_p6', { clientId: 'c_7' }), A.server)
    h.inbox.incoming(offer('h_s6', { clientId: 'c_7' }), B)
    await h.inbox.idle()
    team.stamp = null
    h.inbox.credentialDiscarded()
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 1)
    assert.equal(h.inbox.entries().filter((e) => e.state === 'duplicate').length, 1)
  })

  it('after a restart with the offering secondary down, its shown item is still reportable', async () => {
    // Control: read the current operations (the secondary's are unknown while it is down) → not reportable.
    const team = multi()
    const h = harness({ team })
    h.inbox.incoming(offer('h_s7', { clientId: 'c_8' }), B)
    await h.inbox.idle()
    team.serversUp = new Set([A.server])
    team.ops = ['handoff.send', 'handoff.received']
    const again = h.make()
    await again.idle()
    assert.equal(again.reportable('h_s7')?.via, B)
  })

  it('a single server writes no via', async () => {
    const h = harness()
    h.inbox.incoming(offer('h_x1', { clientId: 'c_9' }))
    await h.inbox.idle()
    assert.doesNotMatch(fs.readFileSync(h.file, 'utf8'), /"via"/)
  })
})

describe('a secondary unlisted for 30 days (team-server-failover, design D14)', () => {
  it('its unacknowledged handoff is shown, marked as possibly delivered elsewhere', async () => {
    const B = 'wss://team-b2.example:8443'
    const team = new FakeTeam()
    team.serversUp = new Set([A.server])
    const h = harness({ team })
    h.inbox.incoming(offer('h_u1', { clientId: 'c_u1' }), B)
    await h.inbox.idle()
    assert.equal(h.arrivals.length, 0, 'paused while unlisted')
    await h.inbox.settleServer(B)
    await h.inbox.tick()
    assert.equal(h.arrivals.length, 1)
    assert.equal(h.inbox.entries()[0].state, 'shown')
  })
})

describe('a handoff an outside agent sent (agent-sent-handoff, design D1–D2)', () => {
  /** An agent's handoff: the member is its sender (spekterm-server `agent-access`). */
  const self = { id: 'm_me', handle: 'kim', displayName: 'Kim Park' }
  const agentOffer = (id: string, agent: unknown): Record<string, unknown> => offer(id, { from: self, clientId: `a-${id.replace(/_/g, '').padEnd(32, 'b')}`, agent })

  it('an offer from the member with agent is stored, acknowledged and delivered once, as the agent’s', async () => {
    const h = harness()
    h.inbox.incoming(agentOffer('h_ag1', { id: 'k_1', name: 'Codex' }))
    await h.inbox.idle()
    assert.equal(h.team.acks.length, 1)
    assert.deepEqual(h.arrivals, [intakeId('h_ag1')])
    const content = h.store.get(TEAMMATE_ADAPTER, intakeId('h_ag1'))?.content
    assert.equal(content?.verified.fromAgent, true)
    assert.equal(content?.authored.actor, 'Codex')
    assert.equal(content?.verified.originId, 'kim')
    // Still third-party text: the gate, the folder and the filled-in prompt (teammate-handoff).
    assert.equal(content?.verified.firstPartyBody, undefined)
    assert.equal(content?.verified.targetFolderId, undefined)
  })

  it('the same offer from the member without agent is delivered as a teammate’s, not dropped', async () => {
    const h = harness()
    h.inbox.incoming(offer('h_self', { from: self }))
    await h.inbox.idle()
    const content = h.store.get(TEAMMATE_ADAPTER, intakeId('h_self'))?.content
    assert.equal(h.arrivals.length, 1)
    assert.equal(content?.verified.fromAgent, undefined)
    assert.equal(content?.authored.actor, 'Kim Park')
  })

  it('an agent without a readable name is still the agent’s, with no actor and never the member’s name', async () => {
    const cases: [string, unknown][] = [
      ['h_n1', { id: 'k_1' }],
      ['h_n2', { id: 'k_1', name: '​' }],
      ['h_n3', null],
      ['h_n4', []],
      ['h_n5', { name: 5 }],
      ['h_n6', 'Codex'],
    ]
    const h = harness()
    for (const [id, agent] of cases) h.inbox.incoming(agentOffer(id, agent))
    await h.inbox.idle()
    assert.equal(h.service.notices().filter((n) => n.code === 'TEAMMATE_UNREADABLE').length, 0, 'none is unreadable')
    for (const [id] of cases) {
      const content = h.store.get(TEAMMATE_ADAPTER, intakeId(id))?.content
      assert.equal(content?.verified.fromAgent, true, id)
      assert.equal(content?.authored.actor, '', id)
    }
  })

  it('the key id is kept only under the protocol id rule', () => {
    const good = readOffer(agentOffer('h_k1', { id: 'k_1', name: 'Codex' }))
    const bad = readOffer(agentOffer('h_k2', { id: 'k 1', name: 'Codex' }))
    assert.ok(good && 'offer' in good && good.offer.agentId === 'k_1')
    assert.ok(bad && 'offer' in bad && bad.offer.agentId === undefined && bad.offer.fromAgent === true)
  })

  it('the agent mark survives a restart before there is room', async () => {
    const team = new FakeTeam()
    team.autoAnswer = null
    const h = harness({ team, maxPending: 1 })
    h.inbox.incoming(agentOffer('h_wait', { id: 'k_1', name: 'Codex' }))
    await h.inbox.idle()
    // The inbox fills while the acknowledgement is unanswered: answered, the entry stays acked.
    await h.service.deliver(JSON.stringify({ id: 'x1', origin: { kind: 'k', id: 'i', label: 'l' }, title: 't', body: 'b' }), 'file')
    team.answer({ ok: true, r: {} })
    await h.inbox.idle()
    assert.equal(h.inbox.entries()[0].state, 'acked')
    h.inbox.dispose()
    const again = harness({ team, maxPending: 1, base: h.base })
    again.store.setState('file', 'x1', 'accepted')
    await again.inbox.tick()
    await again.inbox.idle()
    const content = again.store.get(TEAMMATE_ADAPTER, intakeId('h_wait'))?.content
    assert.equal(content?.verified.fromAgent, true)
    assert.equal(content?.authored.actor, 'Codex')
  })
  it('the view and a device\'s inbox list carry fromAgent for the agent\'s item only (D3, D5)', async () => {
    const h = harness()
    h.inbox.incoming(agentOffer('h_v1', { id: 'k_1', name: 'Codex' }))
    h.inbox.incoming(offer('h_v2'))
    await h.inbox.idle()
    const views = listView(h.store.list(), { rules: [], fallbackFolderId: null }, new Set())
    for (const items of [views, deviceItems(views)]) {
      const agent = items.find((i) => i.id === intakeId('h_v1'))
      const mate = items.find((i) => i.id === intakeId('h_v2'))
      assert.equal(agent?.fromAgent, true)
      assert.equal(agent?.actor, 'Codex')
      assert.ok(mate && !('fromAgent' in mate))
    }
  })
})
