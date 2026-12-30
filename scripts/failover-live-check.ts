/**
 * A live check of a team with more than one server (`team-server-failover`, task 12.1) against a real spekterm-server
 * checkout (0.5.0 or later) — not part of `npm test`: it needs that checkout and takes about a minute and a half; its
 * result is recorded by hand in `docs/lessons/team.md`.
 *
 *   SPEKTERM_SERVER_DIR=../spekterm-server node --import tsx scripts/failover-live-check.ts
 *
 * What runs: a primary and a secondary on temporary data directories with self-signed certificates and a peer secret
 * (spekterm-server `docs/self-hosting.md` §8), both with the relay on; two of spekterm's own `TeamService`s (two
 * members) on temporary profiles, joined through real invites; one of them with a `RelayService` and a remote access
 * listener, and a phone stand-in that pairs directly and then comes through the secondary's `/relay`. Never the
 * company's server: everything listens on 127.0.0.1.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'

import WebSocket, { createWebSocketStream } from 'ws'

// @ts-expect-error — the probe's phone stand-in is plain JavaScript.
import { normalizeFingerprint, pairRemote } from './lib/remote-client.mjs'
import { resultFrame } from '../src/main/remote-frames'
import { AddressThrottle, PairingCodes } from '../src/main/remote-pairing'
import { RemoteServer } from '../src/main/remote-server'
import { RemoteStore } from '../src/main/remote-store'
import { RelayService } from '../src/main/relay-service'
import { SecretStore } from '../src/main/secret-store'
import { cutAndTerminate } from '../src/main/team-connection'
import { TeamService } from '../src/main/team-service'
import { TeamStore } from '../src/main/team-store'
import { removeOnExit } from './lib/temp-cleanup.mjs'

const serverDir = process.env.SPEKTERM_SERVER_DIR
if (!serverDir) {
  console.error('SPEKTERM_SERVER_DIR is not set: point it at a spekterm-server checkout (0.5.0 or later).')
  process.exit(2)
}

const results: { name: string; ok: boolean; detail: string }[] = []
function check(name: string, ok: boolean, detail = ''): void {
  results.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`)
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(read: () => boolean, ms: number): Promise<boolean> {
  const start = Date.now()
  while (!read()) {
    if (Date.now() - start > ms) return false
    await sleep(100)
  }
  return true
}

async function freePort(): Promise<number> {
  const probe = net.createServer()
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()))
  const { port } = probe.address() as net.AddressInfo
  await new Promise((resolve) => probe.close(resolve))
  return port
}

// ---- Two servers ----

const work = removeOnExit(fs.mkdtempSync(path.join(os.tmpdir(), 'failover-live-')))
const cleanups: (() => Promise<void> | void)[] = []

function makeCert(name: string): { key: string; cert: string; fp: string } {
  const key = path.join(work, `${name}-key.pem`)
  const cert = path.join(work, `${name}-cert.pem`)
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' })
  const fp = createHash('sha256').update(new X509Certificate(fs.readFileSync(cert)).raw).digest('hex').toUpperCase()
  return { key, cert, fp }
}

const admin = (env: NodeJS.ProcessEnv, ...args: string[]): string =>
  execFileSync('node', ['--disable-warning=ExperimentalWarning', 'src/admin.ts', ...args], { cwd: serverDir, env }).toString()

const peerSecret = admin(process.env, 'peer', 'secret').trim().split('\n').pop() as string
const primaryCert = makeCert('primary')
const secondaryCert = makeCert('secondary')
const primaryPort = await freePort()
const secondaryPort = await freePort()
const primaryUrl = `wss://localhost:${primaryPort}`
const secondaryUrl = `wss://localhost:${secondaryPort}`

const primaryEnv: NodeJS.ProcessEnv = {
  ...process.env,
  RELAY: 'on',
  DATA_DIR: path.join(work, 'primary-data'),
  PUBLIC_URL: primaryUrl,
  PORT: String(primaryPort),
  TLS_CERT: primaryCert.cert,
  TLS_KEY: primaryCert.key,
  PEER_ROLE: 'primary',
  PEER_1_URL: secondaryUrl,
  PEER_1_FP: secondaryCert.fp,
  PEER_1_SECRET: peerSecret,
}
const secondaryEnv: NodeJS.ProcessEnv = {
  ...process.env,
  RELAY: 'on',
  DATA_DIR: path.join(work, 'secondary-data'),
  PUBLIC_URL: secondaryUrl,
  PORT: String(secondaryPort),
  TLS_CERT: secondaryCert.cert,
  TLS_KEY: secondaryCert.key,
  PEER_ROLE: 'secondary',
  PEER_URL: primaryUrl,
  PEER_FP: primaryCert.fp,
  PEER_SECRET: peerSecret,
}
for (const env of [primaryEnv, secondaryEnv]) fs.mkdirSync(env.DATA_DIR as string, { recursive: true })

const logs: Record<string, string> = { primary: '', secondary: '' }
async function startServer(name: 'primary' | 'secondary'): Promise<ChildProcess> {
  const env = name === 'primary' ? primaryEnv : secondaryEnv
  const child = spawn('node', ['--disable-warning=ExperimentalWarning', 'src/server.ts'], { cwd: serverDir, env, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout?.on('data', (chunk) => (logs[name] += chunk))
  child.stderr?.on('data', (chunk) => (logs[name] += chunk))
  const port = Number(env.PORT)
  const up = await (async () => {
    for (let i = 0; i < 150; i++) {
      const ok = await new Promise<boolean>((resolve) => {
        const socket = net.connect(port, '127.0.0.1', () => {
          socket.destroy()
          resolve(true)
        })
        socket.on('error', () => resolve(false))
      })
      if (ok) return true
      await sleep(100)
    }
    return false
  })()
  if (!up) throw new Error(`the ${name} did not start:\n${logs[name]}`)
  return child
}
async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return
  const exited = new Promise((resolve) => child.once('exit', resolve))
  child.kill()
  await exited
}

async function finish(): Promise<never> {
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup()
    } catch {
      // Best effort.
    }
  }
  fs.rmSync(work, { recursive: true, force: true })
  const failed = results.filter((r) => !r.ok)
  console.log(`\n${results.length - failed.length}/${results.length} passed`)
  process.exit(failed.length > 0 ? 1 : 0)
}

let primary = await startServer('primary')
const secondary = await startServer('secondary')
cleanups.push(() => stopServer(secondary))
cleanups.push(() => stopServer(primary))
const linked = await until(() => admin(primaryEnv, 'peer', 'status').includes(`${secondaryUrl}: linked`), 30_000)
check('the secondary links to the primary', linked, admin(primaryEnv, 'peer', 'status').split('\n').slice(0, 2).join(' | '))

const invite = (): string => {
  const line = admin(primaryEnv, 'invite', 'create').split('\n').find((l) => l.startsWith('spekterm://join'))
  if (!line) throw new Error('no invite link')
  return line
}

// ---- Two desktops ----

function desktop(name: string): { team: TeamService; teamStore: TeamStore; secrets: SecretStore; profile: string } {
  const profile = path.join(work, `profile-${name}`)
  fs.mkdirSync(profile)
  const secrets = new SecretStore(path.join(profile, 'secrets.json'))
  secrets.load()
  const teamStore = new TeamStore(path.join(profile, 'team.json'))
  const team = new TeamService({ store: teamStore, secrets, appVersion: 'live-check', notifyStop: () => undefined })
  team.start()
  team.setEnabled(true)
  cleanups.push(() => team.dispose())
  return { team, teamStore, secrets, profile }
}

const sam = desktop('sam')
const alex = desktop('alex')
const joinedSam = await sam.team.joinTeam({ link: invite(), deviceName: 'sam desktop', handle: 'sam', displayName: 'Sam' })
const joinedAlex = await alex.team.joinTeam({ link: invite(), deviceName: 'alex desktop', handle: 'alex', displayName: 'Alex' })
check('two members join through the primary', joinedSam.ok && joinedAlex.ok, JSON.stringify([joinedSam, joinedAlex]))

const bothUp = (t: TeamService): boolean => t.links().length === 2 && t.links().every((l) => l.authenticated)
const learned = await until(() => bothUp(sam.team) && bothUp(alex.team), 40_000)
check(
  'each desktop learns the secondary from the primary and connects to both',
  learned,
  JSON.stringify(sam.team.links().map((l) => [l.role, l.server, l.authenticated])),
)
check('the secondary is stored with its pin and the team id', sam.teamStore.get().membership?.servers?.[0]?.fingerprint === secondaryCert.fp && Boolean(sam.teamStore.get().membership?.teamId))

// ---- The primary down: a handoff through the secondary ----

const transitions: string[] = []
const t0 = Date.now()
sam.team.onLinkState((server, state) => transitions.push(`${Date.now() - t0}ms ${server === primaryUrl ? 'primary' : 'secondary'} ${state}`))
const offers: { data: Record<string, unknown>; server: string }[] = []
alex.team.onEvent('handoff.incoming', (data, server) => offers.push({ data: data as Record<string, unknown>, server }))

await stopServer(primary)
const primaryDown = await until(() => sam.team.links()[0]?.authenticated === false && alex.team.links()[0]?.authenticated === false, 20_000)
check('with the primary stopped, both desktops still read connected', primaryDown && sam.team.snapshot().status === 'connected', sam.team.snapshot().status)
const via = sam.team.preferredServer('handoff.send')
check('a new handoff would go to the secondary', via === secondaryUrl, String(via))
const clientId = randomUUID().replace(/-/g, '')
const sent = await sam.team.requestOn(via as string, 'handoff.send', { clientId, to: 'alex', payload: { enc: 'none', title: 'through the secondary', body: 'live check' } })
check('the secondary accepts the handoff', sent.ok, JSON.stringify(sent).slice(0, 200))
const offered = await until(() => offers.some((o) => (o.data.payload as { title?: string })?.title === 'through the secondary'), 15_000)
const offer = offers.find((o) => (o.data.payload as { title?: string })?.title === 'through the secondary')
check('the recipient is offered it by the secondary, with the clientId', offered && offer?.server === secondaryUrl && offer?.data.clientId === clientId, `${offer?.server} ${String(offer?.data.clientId)}`)
if (offer) {
  const ack = await alex.team.requestOn(offer.server, 'handoff.received', { id: offer.data.id })
  const taken = await alex.team.requestOn(offer.server, 'handoff.update', { id: offer.data.id, status: 'taken' })
  check('it is acknowledged and taken on the secondary', ack.ok && taken.ok, JSON.stringify([ack, taken]).slice(0, 200))
  const sync = await sam.team.requestOn(secondaryUrl, 'handoff.sync', { after: 0 })
  const records = ((sync.ok ? (sync.r as { records?: Record<string, unknown>[] }).records : []) ?? []) as Record<string, unknown>[]
  check('the sender’s Sent list on the secondary shows it taken', records.some((r) => r.clientId === clientId && r.status === 'taken'), JSON.stringify(records.map((r) => [r.clientId, r.status])))
}

// ---- The primary back: preferred again after 30 s ----

// The rule compares with a server that has itself been up 30 s: let the secondary settle first (design D6).
const secondaryUp = sam.team.links()[1]?.upSince ?? Date.now()
await sleep(Math.max(0, secondaryUp + 31_000 - Date.now()))
primary = await startServer('primary')
const back = await until(() => sam.team.links()[0]?.authenticated === true, 40_000)
check('the primary comes back', back)
check(
  'right after it is back, the secondary stays preferred',
  sam.team.preferredServer('handoff.send') === secondaryUrl,
  `${String(sam.team.preferredServer('handoff.send'))} ${JSON.stringify(sam.team.links().map((l) => [l.role, l.authenticated, l.upSince ? Date.now() - l.upSince : null]))}`,
)
console.log(`  link transitions: ${transitions.join(' | ')}`)
await sleep(31_000)
check('after 30 s up, the primary is preferred again', sam.team.preferredServer('handoff.send') === primaryUrl, String(sam.team.preferredServer('handoff.send')))

// ---- A phone through the secondary ----

const remoteStore = new RemoteStore(path.join(sam.profile, 'remote.json'), sam.secrets)
remoteStore.load()
const listenerPort = await freePort()
remoteStore.setPort(listenerPort)
remoteStore.setEnabled(true)
const throttle = new AddressThrottle()
const pairing = new PairingCodes()
let relayProvider: ((id: string) => unknown[]) | null = null
const listener = new RemoteServer({
  store: remoteStore,
  pairing,
  throttle,
  serverInfo: () => ({ name: 'spekterm', version: 'live-check' }),
  addresses: () => ['127.0.0.1'],
  operations: () => ['terminal.watch'],
  authExtras: (deviceId) => {
    const relays = relayProvider?.(deviceId) ?? []
    return { relays, ...(relays.length > 0 ? { relay: relays[0] } : {}) }
  },
  openSession: (connection) => ({ onRequest: (frame) => connection.send(resultFrame(frame.id, { echo: frame.m })), dispose: () => undefined }),
})
await listener.apply()
cleanups.push(() => listener.stop())
const relay = new RelayService({
  team: sam.team,
  teamStore: sam.teamStore,
  secrets: sam.secrets,
  remote: {
    pairedDevices: () => remoteStore.projectDevices().map(({ id, name }) => ({ id, name })),
    enabled: () => remoteStore.get().enabled,
    listening: () => listener.state().status === 'listening',
    relayThrottled: (grant) => throttle.blocked(`relay:${grant}`),
    acceptRelayed: (s, grant, phone) => listener.acceptRelayed(s, grant, phone),
    relayChanged: () => undefined,
    setRelayProvider: (provider) => (relayProvider = provider),
    onRelayInputs: () => () => undefined,
  },
})
relay.start()
cleanups.push(() => relay.dispose())

const listenerFp = normalizeFingerprint(remoteStore.identity().fingerprint)
const { code } = pairing.start()
const paired = await pairRemote({ port: listenerPort, fingerprint: listenerFp }, { code, deviceName: 'Live Pixel' })
paired.client.close()
const phone = { deviceId: paired.response.r.deviceId as string, deviceSecret: paired.response.r.deviceSecret as string }
relay.setOn(true)
await relay.reconcile()
const grants = relay.relaysFor(phone.deviceId)
check('the phone gets a grant from each server, the primary’s first', grants.length === 2 && grants[0].url === primaryUrl && grants[1].url === secondaryUrl, JSON.stringify(grants.map((g) => g.url)))
const viaSecondary = grants.find((g) => g.url === secondaryUrl)

if (viaSecondary) {
  try {
    const outer = new WebSocket(`${viaSecondary.url}/relay`, { perMessageDeflate: false, rejectUnauthorized: false, checkServerIdentity: () => undefined })
    await new Promise((resolve, reject) => {
      outer.once('open', resolve)
      outer.once('error', reject)
    })
    outer.send(JSON.stringify({ t: 'req', id: 1, m: 'relay.open', p: { protocol: [1], grant: viaSecondary.grant, secret: viaSecondary.secret } }))
    const answer = await new Promise<Record<string, unknown>>((resolve) => outer.once('message', (data) => resolve(JSON.parse(String(data)))))
    if (answer.ok !== true) throw new Error(`relay.open refused: ${JSON.stringify(answer)}`)
    const bytes = cutAndTerminate(createWebSocketStream(outer), outer)
    const socket = tls.connect({ socket: bytes, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] })
    await new Promise<void>((resolve, reject) => {
      socket.once('secureConnect', () => {
        const der = socket.getPeerX509Certificate()?.raw
        const fp = der ? createHash('sha256').update(der).digest('hex').toUpperCase() : ''
        if (fp !== listenerFp) reject(new Error('inner pin mismatch'))
        else resolve()
      })
      socket.once('error', reject)
    })
    const inner = new WebSocket('wss://desktop/v1', { createConnection: () => socket, perMessageDeflate: false })
    await new Promise((resolve, reject) => {
      inner.once('open', resolve)
      inner.once('error', reject)
    })
    const hello = new Promise<Record<string, unknown>>((resolve) => inner.once('message', (data) => resolve(JSON.parse(String(data)))))
    inner.send(JSON.stringify({ t: 'req', id: 1, m: 'hello', p: { protocol: [1], ...phone } }))
    const answered = await hello
    const r = (answered.r ?? {}) as { relays?: { url: string }[] }
    check('through the secondary, the phone authenticates with hello and is told both grants', answered.ok === true && r.relays?.length === 2, JSON.stringify(r.relays?.map((g) => g.url)))
    inner.terminate()
    outer.terminate()
  } catch (error) {
    check('through the secondary, the phone authenticates with hello and is told both grants', false, String(error))
  }
}

await finish()
