import '../../scripts/lib/test-tmp.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { SecretStore } from './secret-store'
import type { SetAsideReason } from './team-outcome'
import { SECRET_NAME, TeamService } from './team-service'
import { type Handler, makeCert, startTestServer, type TestServer } from './team-server.testkit'
import { TeamStore } from './team-store'

/**
 * A team with more than one server (`team-server-failover`, `team-servers`): a primary and a secondary, each a real
 * TLS stand-in. Every test names the control that would turn it red.
 */

const CERT = makeCert()
const OTHER = makeCert()
const CODE = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
const TEAM_ID = 'team_0123456789abcdef0123456789abcdef'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const until = async (check: () => boolean, ms = 4000, what = 'condition'): Promise<void> => {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > ms) throw new Error(`${what} not met in time`)
    await sleep(10)
  }
}

interface ServerScript {
  /** Overrides one request; `undefined` falls back to the default answer. */
  respond?: Handler
  /** The `servers` field of `join` / `hello` answers. */
  servers?: () => unknown
  teamId?: () => string | undefined
}

function answers(script: ServerScript): Handler {
  return (m, p, socket) => {
    const custom = script.respond?.(m, p, socket)
    if (custom !== undefined) return custom
    const base = {
      protocol: 1,
      server: { name: 'spekterm-server', version: '0.5.0' },
      operations: ['device.rename', 'device.leave', 'team.members', 'handoff.send'],
      team: { name: 'Acme', ...(script.teamId?.() !== undefined ? { id: script.teamId?.() } : {}) },
      member: { id: 'm_1', handle: 'sam', displayName: 'Sam', deviceCount: 1 },
      device: { id: 'd_1', name: 'laptop' },
      ...(script.servers?.() !== undefined ? { servers: script.servers?.() } : {}),
    }
    switch (m) {
      case 'join':
        return { ok: true, r: { ...base, deviceId: 'd_1', deviceSecret: 'PLAINTEXT-SECRET' } }
      case 'hello':
        return { ok: true, r: base }
      case 'team.members':
        return { ok: true, r: { members: [{ id: 'm_1', handle: 'sam', displayName: 'Sam', deviceCount: 1 }] } }
      case 'device.leave':
        setTimeout(() => socket.close(4004), 10)
        return { ok: true, r: { memberRemoved: true } }
      case 'handoff.send':
        return { ok: true, r: {} }
      default:
        return { ok: false, e: { code: 'UNKNOWN_OPERATION' } }
    }
  }
}

interface Team {
  service: TeamService
  store: TeamStore
  secrets: SecretStore
  primary: TestServer
  secondary: TestServer
  primaryScript: ServerScript
  secondaryScript: ServerScript
  setAside: { server: string; reason: SetAsideReason }[]
  stops: string[]
  dir: string
  options: ConstructorParameters<typeof TeamService>[0]
  close: () => Promise<void>
}

const hellos = (server: TestServer): number => server.frames.filter((f) => f.m === 'hello').length

async function team(opts: { secondaryFp?: string; testing?: Record<string, unknown> } = {}): Promise<Team> {
  const secondaryScript: ServerScript = { teamId: () => TEAM_ID }
  const secondary = await startTestServer(CERT, answers(secondaryScript))
  const primaryScript: ServerScript = {
    teamId: () => TEAM_ID,
    servers: () => [
      { url: 'wss://placeholder.invalid', role: 'primary' },
      { url: secondary.server, role: 'secondary', fp: opts.secondaryFp ?? CERT.fingerprint },
    ],
  }
  const primary = await startTestServer(CERT, answers(primaryScript))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-servers-'))
  const store = new TeamStore(path.join(dir, 'team.json'))
  const secrets = new SecretStore(path.join(dir, 'secrets.json'))
  secrets.load()
  const setAside: Team['setAside'] = []
  const stops: string[] = []
  const options: Team['options'] = {
    store,
    secrets,
    appVersion: '1.0.0',
    notifyStop: (reason) => stops.push(reason),
    notifySetAside: (server, reason) => setAside.push({ server, reason }),
    testing: { baseDelayMs: 20, stableMs: 200, random: () => 0.5, preferAfterMs: 0, ...opts.testing },
  }
  const service = new TeamService(options)
  service.start()
  service.setEnabled(true)
  const link = `spekterm://join?v=1&s=${encodeURIComponent(primary.server)}&c=${CODE}&fp=${CERT.fingerprint}`
  assert.deepEqual(await service.joinTeam({ link, deviceName: 'laptop', handle: 'sam', displayName: 'Sam' }), { ok: true })
  const t: Team = {
    service,
    store,
    secrets,
    primary,
    secondary,
    primaryScript,
    secondaryScript,
    setAside,
    stops,
    dir,
    options,
    close: async () => {
      t.service.dispose()
      await Promise.all([primary.close(), secondary.close()])
    },
  }
  return t
}

const linkOf = (t: Team, server: string) => t.service.links().find((l) => l.server === server)

test('the secondary is learned from the join answer and connected', async () => {
  const t = await team()
  try {
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true, 4000, 'secondary connected')
    assert.deepEqual(t.store.get().membership?.servers, [{ address: t.secondary.server, fingerprint: CERT.fingerprint }])
    assert.equal(t.store.get().membership?.teamId, TEAM_ID)
    const servers = t.service.snapshot().servers ?? []
    assert.deepEqual(servers.map((s) => [s.role, s.state]), [['primary', 'connected'], ['secondary', 'connected']])
  } finally {
    await t.close()
  }
})

test("a secondary's answer with servers adds nothing", async () => {
  // Control: adopt `servers` from any link's answer → the third address is stored and dialed.
  const t = await team()
  const third = await startTestServer(CERT, answers({ teamId: () => TEAM_ID }))
  try {
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true, 4000, 'secondary connected first')
    t.secondaryScript.servers = () => [{ url: third.server, role: 'secondary', fp: CERT.fingerprint }]
    for (const socket of t.secondary.sockets) socket.terminate()
    await until(() => hellos(t.secondary) >= 2 && linkOf(t, t.secondary.server)?.authenticated === true, 4000, 'secondary back')
    await sleep(100)
    assert.equal(t.store.get().membership?.servers?.length, 1)
    assert.equal(hellos(third), 0)
  } finally {
    await t.close()
    await third.close()
  }
})

test('a server the primary stops listing is ended and never redialed', async () => {
  const t = await team()
  try {
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true)
    t.primaryScript.servers = () => undefined
    for (const socket of t.primary.sockets) socket.terminate()
    await until(() => t.service.links().length === 1, 4000, 'secondary removed')
    const count = hellos(t.secondary)
    await sleep(300)
    assert.equal(hellos(t.secondary), count)
    assert.equal(t.store.get().membership?.unlisted?.[0].address, t.secondary.server)
  } finally {
    await t.close()
  }
})

test('a restart with the primary down connects to the stored secondary', async () => {
  const t = await team()
  try {
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true)
    t.service.dispose()
    await t.primary.close()
    const again = new TeamService(t.options)
    t.service = again
    again.start()
    await until(() => again.links().find((l) => l.server === t.secondary.server)?.authenticated === true, 4000, 'secondary after restart')
    assert.equal(again.snapshot().status, 'connected')
  } finally {
    await t.close()
  }
})

test('a secondary of another team is set aside before any of its events is delivered', async () => {
  // Control: check the team id after `markAuthenticated` → the event written with the answer is delivered.
  const t = await team()
  const events: string[] = []
  t.service.onEvent('handoff.incoming', (_d, server) => events.push(server))
  try {
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true)
    t.secondaryScript.teamId = () => 'team_other'
    t.secondaryScript.respond = (m) =>
      m === 'hello'
        ? {
            ok: true,
            r: { protocol: 1, operations: [], team: { id: 'team_other', name: 'Other' } },
            events: [{ k: 'handoff.incoming', d: { id: 'h_x' } }],
          }
        : undefined as never
    for (const socket of t.secondary.sockets) socket.terminate()
    await until(() => linkOf(t, t.secondary.server)?.status === 'set-aside', 4000, 'set aside')
    await sleep(100)
    assert.deepEqual(events, [])
    assert.deepEqual(t.setAside, [{ server: t.secondary.server, reason: 'TEAM_MISMATCH' }])
    assert.equal(linkOf(t, t.primary.server)?.authenticated, true)
  } finally {
    await t.close()
  }
})

test("a secondary's AUTH_FAILED keeps the credential and the primary, and notifies once", async () => {
  // Control: the primary's table on every link (discard on `auth-failed`) → the membership is gone.
  const t = await team({ testing: { setAsideRetryMs: 150 } })
  try {
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true)
    t.secondaryScript.respond = (m) => (m === 'hello' ? { ok: false, e: { code: 'AUTH_FAILED' } } : undefined) as never
    for (const socket of t.secondary.sockets) socket.terminate()
    await until(() => linkOf(t, t.secondary.server)?.status === 'set-aside', 4000, 'set aside')
    assert.ok(t.store.get().membership, 'membership kept')
    assert.ok(t.secrets.has(SECRET_NAME), 'credential kept')
    assert.equal(linkOf(t, t.primary.server)?.authenticated, true)
    // Retried after the set-aside delay, refused again: still one notification for the episode.
    const before = hellos(t.secondary)
    await until(() => hellos(t.secondary) > before, 3000, 'retried after the delay')
    await until(() => linkOf(t, t.secondary.server)?.status === 'set-aside')
    assert.deepEqual(t.setAside.map((s) => s.reason), ['REFUSED'])
    assert.deepEqual(t.stops, [])
  } finally {
    await t.close()
  }
})

test('a set-aside secondary is tried again after the primary still lists it', async () => {
  const t = await team()
  try {
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true)
    t.secondaryScript.respond = (m) => (m === 'hello' ? { ok: false, e: { code: 'AUTH_FAILED' } } : undefined) as never
    for (const socket of t.secondary.sockets) socket.terminate()
    await until(() => linkOf(t, t.secondary.server)?.status === 'set-aside')
    t.secondaryScript.respond = undefined
    for (const socket of t.primary.sockets) socket.terminate()
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true, 4000, 'secondary back after the primary hello')
  } finally {
    await t.close()
  }
})

test('a 4004 from a secondary discards the credential', async () => {
  const t = await team()
  try {
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true)
    for (const socket of t.secondary.sockets) socket.close(4004)
    await until(() => t.store.get().membership === null, 4000, 'discarded')
    assert.equal(t.secrets.has(SECRET_NAME), false)
    assert.equal(t.service.links().length, 0)
  } finally {
    await t.close()
  }
})

test('a 4006 from a secondary stops the team', async () => {
  const t = await team()
  try {
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true)
    for (const socket of t.secondary.sockets) socket.close(4006)
    await until(() => t.service.snapshot().status === 'stopped', 4000, 'stopped')
    assert.equal(t.service.snapshot().reason, 'REPLACED')
    assert.ok(t.store.get().membership)
  } finally {
    await t.close()
  }
})

test('DEVICE_NOT_SYNCED is retried on both roles, keeping the credential', async () => {
  // Control: leave the code unknown (`other` → FAULT) → the primary stops the team, the secondary is set aside.
  const t = await team()
  try {
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true)
    let refusals = 0
    const notSynced: Handler = (m) => {
      if (m === 'hello' && refusals < 4) {
        refusals++
        return { ok: false, e: { code: 'DEVICE_NOT_SYNCED' } }
      }
      return undefined as never
    }
    t.secondaryScript.respond = notSynced
    t.primaryScript.respond = notSynced
    for (const socket of [...t.secondary.sockets, ...t.primary.sockets]) socket.terminate()
    await until(() => refusals >= 4, 4000, 'refused')
    await until(() => t.service.links().every((l) => l.authenticated), 4000, 'both back')
    assert.ok(t.secrets.has(SECRET_NAME))
    assert.deepEqual(t.stops, [])
    assert.deepEqual(t.setAside, [])
  } finally {
    await t.close()
  }
})

test("a secondary's mismatched pin sets only it aside", async () => {
  const t = await team({ secondaryFp: OTHER.fingerprint })
  try {
    await until(() => linkOf(t, t.secondary.server)?.status === 'set-aside', 4000, 'set aside')
    assert.equal(hellos(t.secondary), 0, 'nothing was sent to it')
    assert.equal(linkOf(t, t.primary.server)?.authenticated, true)
    assert.deepEqual(t.setAside.map((s) => s.reason), ['PIN_MISMATCH'])
    assert.equal(t.service.snapshot().status, 'connected')
  } finally {
    await t.close()
  }
})

test('a primary that hangs in TLS does not hold the secondary back', async () => {
  const t = await team()
  // A TCP server that accepts and never answers TLS, where the primary was.
  const held: net.Socket[] = []
  const hanging = net.createServer((socket) => void held.push(socket))
  try {
    await until(() => linkOf(t, t.secondary.server)?.authenticated === true)
    t.service.dispose()
    const port = Number(new URL(t.primary.server).port)
    await t.primary.close()
    await new Promise<void>((resolve) => hanging.listen(port, '127.0.0.1', resolve))
    const again = new TeamService(t.options)
    t.service = again
    const started = Date.now()
    again.start()
    await until(() => again.links().find((l) => l.server === t.secondary.server)?.authenticated === true, 4000, 'secondary')
    assert.ok(Date.now() - started < 3000, 'the secondary did not wait for the primary')
    assert.notEqual(again.links()[0].authenticated, true)
  } finally {
    await t.close()
    for (const socket of held) socket.destroy()
    hanging.close()
  }
})

test('the preferred server is the primary only once it has been up for the preference delay', async () => {
  let now = 1_000_000
  const t = await team({ testing: { preferAfterMs: 30_000, now: () => now } })
  try {
    await until(() => t.service.links().every((l) => l.authenticated))
    // Both came up at the same moment: neither has been up 30 s, so the first available (the primary) is preferred.
    assert.equal(t.service.preferredServer('handoff.send'), t.primary.server)
    now += 60_000
    for (const socket of t.primary.sockets) socket.terminate()
    await until(() => linkOf(t, t.primary.server)?.authenticated === false)
    assert.equal(t.service.preferredServer('handoff.send'), t.secondary.server)
    await until(() => linkOf(t, t.primary.server)?.authenticated === true, 4000, 'primary back')
    assert.equal(t.service.preferredServer('handoff.send'), t.secondary.server, 'within 30 s the secondary stays preferred')
    now += 30_000
    assert.equal(t.service.preferredServer('handoff.send'), t.primary.server)
  } finally {
    await t.close()
  }
})

test('leaving while the primary is down goes to the secondary', async () => {
  const t = await team()
  try {
    await until(() => t.service.links().every((l) => l.authenticated))
    t.primaryScript.respond = () => 'silent'
    t.primary.setHandler(() => 'silent')
    for (const socket of t.primary.sockets) socket.terminate()
    await until(() => linkOf(t, t.primary.server)?.authenticated === false)
    const result = await t.service.leave()
    assert.deepEqual(result, { ok: true, memberRemoved: true })
    assert.ok(t.secondary.frames.some((f) => f.m === 'device.leave'))
    assert.ok(!t.primary.frames.some((f) => f.m === 'device.leave'))
  } finally {
    await t.close()
  }
})

test('a late close of an abandoned connection on one link does not disturb the other', async () => {
  // Control: one generation counter shared by all links → the primary's old close reaches the secondary's state.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-servers-gen-'))
  const store = new TeamStore(path.join(dir, 'team.json'))
  store.load()
  store.setEnabled(true)
  store.setMembership({
    server: { address: 'wss://a.example.com' },
    team: { name: 'Acme' },
    member: { id: 'm_1', handle: 'sam', displayName: 'Sam', deviceCount: 1 },
    device: { id: 'd_1', name: 'laptop' },
    operations: [],
  })
  store.setServers({ teamId: TEAM_ID, servers: [{ address: 'wss://b.example.com' }] })
  const secrets = new SecretStore(path.join(dir, 'secrets.json'))
  secrets.load()
  const { Secret } = await import('./secret-store')
  secrets.setSecret(SECRET_NAME, new Secret('s'))
  const opened: { server: string; onEnd: (e: unknown) => void }[] = []
  const fake = (options: { server: string; onEnd: (e: unknown) => void }) => {
    opened.push(options)
    return Promise.resolve({
      // The primary keeps listing the secondary, or its answer would drop it (design D2).
      hello: async () => ({
        ok: true,
        r: { operations: [], team: { id: TEAM_ID, name: 'Acme' }, servers: [{ url: 'wss://b.example.com', role: 'secondary' }] },
      }),
      markAuthenticated: () => {},
      deliverQueued: () => {},
      request: async () => ({ ok: true, r: { members: [] } }),
      terminate: () => {},
    } as never)
  }
  const service = new TeamService({ store, secrets, appVersion: '1.0.0', notifyStop: () => {}, testing: { open: fake as never, baseDelayMs: 20, random: () => 0.5 } })
  service.start()
  try {
    await until(() => service.links().every((l) => l.authenticated))
    service.resume()
    await until(() => opened.length === 4 && service.links().every((l) => l.authenticated))
    const oldPrimary = opened.find((o) => o.server === 'wss://a.example.com')!
    oldPrimary.onEnd({ kind: 'closed', code: 1006 })
    await sleep(100)
    assert.ok(service.links().every((l) => l.authenticated))
    assert.equal(opened.length, 4, 'no further connection')
  } finally {
    service.dispose()
  }
})

test('against a server without servers and team id, exactly one connection', async () => {
  const server = await startTestServer(CERT, answers({}))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-servers-single-'))
  const store = new TeamStore(path.join(dir, 'team.json'))
  const secrets = new SecretStore(path.join(dir, 'secrets.json'))
  secrets.load()
  const service = new TeamService({ store, secrets, appVersion: '1.0.0', notifyStop: () => {}, testing: { baseDelayMs: 20, random: () => 0.5 } })
  service.start()
  service.setEnabled(true)
  try {
    const link = `spekterm://join?v=1&s=${encodeURIComponent(server.server)}&c=${CODE}&fp=${CERT.fingerprint}`
    assert.deepEqual(await service.joinTeam({ link, deviceName: 'laptop', handle: 'sam', displayName: 'Sam' }), { ok: true })
    await sleep(200)
    assert.equal(service.links().length, 1)
    assert.equal(server.sockets.length, 1)
    const m = store.get().membership
    assert.equal(m?.servers, undefined)
    assert.equal(m?.teamId, undefined)
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'team.json'), 'utf8')).membership).sort(), Object.keys(m ?? {}).sort())
  } finally {
    service.dispose()
    await server.close()
  }
})

test('a secondary unlisted for 30 days is settled, and not a day before', async () => {
  // Control: settle when it drops out → its records are settled during a primary's restore from a backup.
  let now = 1_000_000
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-servers-settle-'))
  const store = new TeamStore(path.join(dir, 'team.json'))
  store.load()
  store.setMembership({
    server: { address: 'wss://a.example.com' },
    team: { name: 'Acme' },
    member: { id: 'm_1', handle: 'sam', displayName: 'Sam', deviceCount: 1 },
    device: { id: 'd_1', name: 'laptop' },
    operations: [],
  })
  store.setServers({ teamId: TEAM_ID, servers: [{ address: 'wss://b.example.com' }] }, now)
  store.setServers({ teamId: TEAM_ID, servers: [] }, now)
  const secrets = new SecretStore(path.join(dir, 'secrets.json'))
  secrets.load()
  const service = new TeamService({ store, secrets, appVersion: '1.0.0', notifyStop: () => {}, testing: { now: () => now } })
  const settled: string[] = []
  service.onServerSettled((server) => settled.push(server))
  now += 29 * 86_400_000
  assert.deepEqual(service.settleUnlisted(), [])
  assert.equal(store.get().membership?.unlisted?.length, 1)
  now += 86_400_000
  assert.deepEqual(service.settleUnlisted(), ['wss://b.example.com'])
  assert.deepEqual(settled, ['wss://b.example.com'])
  assert.equal(store.get().membership?.unlisted, undefined)
})

test('an unlisted server counts as down since it dropped out of the list', () => {
  // The outbox moves a lost answer of a server the primary stopped listing after 60 s from then (design D7, D14).
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'team-servers-down-'))
  const store = new TeamStore(path.join(dir, 'team.json'))
  store.load()
  store.setMembership({
    server: { address: 'wss://a.example.com' },
    team: { name: 'Acme' },
    member: { id: 'm_1', handle: 'sam', displayName: 'Sam', deviceCount: 1 },
    device: { id: 'd_1', name: 'laptop' },
    operations: [],
  })
  store.setServers({ teamId: TEAM_ID, servers: [{ address: 'wss://b.example.com' }] }, 100)
  store.setServers({ teamId: TEAM_ID, servers: [] }, 5_000)
  const secrets = new SecretStore(path.join(dir, 'secrets.json'))
  secrets.load()
  const service = new TeamService({ store, secrets, appVersion: '1.0.0', notifyStop: () => {} })
  assert.equal(service.downSince('wss://b.example.com'), 5_000)
  assert.equal(service.downSince('wss://never.example.com'), 0)
})
