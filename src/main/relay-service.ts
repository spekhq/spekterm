import { type GrantBinding, type GrantServer, type GrantView, RelayGrants, type RelayValue } from './relay-grants'
import type { RelayedStream } from './remote-server'
import type { SecretStore } from './secret-store'
import { type RelayLeg, type RelayLegEnd, type RelayLegOptions, openRelayLeg } from './team-connection'
import type { Answer } from './team-connection'
import { SECRET_NAME } from './team-service'
import type { TeamStatus } from './team-service'
import type { TeamStore } from './team-store'

/**
 * Reaching this desktop from its paired phones through the team server (`phone-relay`). Electron-free.
 *
 * - **The setting** lives on the membership (`TeamStore`, design D1).
 * - **Grants** (design D2–D3): one per paired phone while the setting is on, requested from the team server, stored in
 *   `RelayGrants`, revoked when unwanted. One reconcile at a time; after every awaited answer it re-reads the world.
 * - **Tunnels** (design D5–D6): `relay.incoming` is refused unless everything holds; otherwise the leg is opened to the
 *   server that announced it, at its stored address and pin, and handed to the remote access listener.
 * - **Per server** (`team-server-failover`, design D10): grants, the grant limit and `RELAY_DISABLED` are kept per
 *   server; the phone is given its grants in server order (`relays`).
 * - **Phones are told** through `RemoteService.relayChanged`, which compares with what each connection was told.
 */

/** The parts of `TeamService` the relay uses. */
export interface RelayTeam {
  snapshot(): { enabled: boolean; status: TeamStatus }
  /** The primary's stored operations and every authenticated server's (`team-servers`, design D6). */
  operations(): string[]
  /** The team's servers in order, with their state (`team-servers`). */
  links(): { server: string; authenticated: boolean; operations: string[] }[]
  requestOn(server: string, m: string, p?: Record<string, unknown>): Promise<Answer>
  onLinkState(listener: (server: string, state: 'connected' | 'disconnected') => void): () => void
  onEvent(kind: string, listener: (data: unknown, server: string) => void): () => void
  onChange(listener: (snapshot: { enabled: boolean }) => void): () => void
  onCredentialDiscarded(listener: (value: { server: string; memberId: string }) => void): () => void
  /** A secondary refused this device on a relay leg: set it aside (design D4). */
  secondaryRefused(server: string): void
}

/** The parts of `RemoteService` the relay uses. */
export interface RelayRemote {
  pairedDevices(): { id: string; name: string }[]
  enabled(): boolean
  listening(): boolean
  relayThrottled(grant: string): boolean
  acceptRelayed(stream: RelayedStream, grant: string, phone: string): boolean
  relayChanged(deviceId?: string): void
  setRelayProvider(provider: (deviceId: string) => RelayValue[]): void
  onRelayInputs(listener: () => void): () => void
}

export interface RelayServiceDeps {
  team: RelayTeam
  teamStore: TeamStore
  secrets: SecretStore
  remote: RelayRemote
  /** Tests: the leg opener. */
  openLeg?: (options: RelayLegOptions) => Promise<RelayLeg>
}

/** What the Team section shows of the relay (design D1, and D11 of `team-server-failover`). No grant id or secret. */
export interface RelayView {
  /** The setting. */
  on: boolean
  /** Some server lists the relay and remote access is on: the switch can be used. */
  available: boolean
  /** Why a switch that is on cannot be used now. */
  blocked?: 'remote-off' | 'server'
  /** Paired phones holding an active grant from at least one listed server, of all paired phones. */
  phones: { withGrant: number; paired: number }
  /** Some server refused a grant: the device holds the most it allows there. */
  limitReached: boolean
  /** The servers that refused a grant for that limit (their addresses). */
  limitServers?: string[]
}

const GRANT_NAME_MAX = 64
const ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/

/** The phone's name as a grant name: control characters out, 1–64 code points. */
export function grantName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = [...name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').trim()].slice(0, GRANT_NAME_MAX).join('').trim()
  return clean === '' ? 'phone' : clean
}

export class RelayService {
  readonly #deps: RelayServiceDeps
  readonly #grants: RelayGrants
  #queue: Promise<void> = Promise.resolve()
  /** Servers (`""` is the primary) that answered `TOO_MANY_GRANTS`. */
  readonly #limitReached = new Set<string>()
  /** Servers that answered `RELAY_DISABLED` on a leg since their last `hello` listing the relay (server §13.6). */
  readonly #relayDisabled = new Set<string>()
  readonly #legs = new Set<RelayLeg>()
  readonly #listeners = new Set<() => void>()
  readonly #offs: (() => void)[] = []

  constructor(deps: RelayServiceDeps) {
    this.#deps = deps
    this.#grants = new RelayGrants(deps.secrets)
  }

  /** Loads the grants and subscribes. Call before remote access starts listening (design D4). */
  start(): void {
    const { team, remote } = this.#deps
    this.#grants.load(this.#binding())
    remote.setRelayProvider((deviceId) => this.relaysFor(deviceId))
    this.#offs.push(
      team.onLinkState((server, state) => {
        if (state !== 'connected') return
        const link = team.links().find((l) => l.server === server)
        if (link?.operations.includes('relay.grant')) this.#relayDisabled.delete(this.#key(server))
        void this.reconcile()
      }),
      team.onEvent('relay.incoming', (data, server) => this.#incoming(data, server)),
      team.onChange((snapshot) => {
        if (!snapshot.enabled) this.#endLegs()
        this.#local()
      }),
      team.onCredentialDiscarded(() => {
        // The servers deleted the grants with the device; open legs end there too (4004).
        this.#local()
      }),
      remote.onRelayInputs(() => void this.reconcile()),
    )
    this.#local()
  }

  dispose(): void {
    for (const off of this.#offs.splice(0)) off()
    this.#endLegs()
  }

  // ---- The team's servers ----

  /** The listed servers in order: the primary (`via` `""`), then the secondaries the primary lists. */
  #servers(): GrantServer[] {
    const membership = this.#deps.teamStore.get().membership
    if (!membership) return []
    return [
      { via: '', address: membership.server.address, ...(membership.server.fingerprint ? { fingerprint: membership.server.fingerprint } : {}) },
      ...(membership.servers ?? []).map((s) => ({ via: s.address, address: s.address, ...(s.fingerprint ? { fingerprint: s.fingerprint } : {}) })),
    ]
  }

  #key(server: string): string {
    return server === this.#deps.teamStore.get().membership?.server.address ? '' : server
  }

  // ---- The setting and the view ----

  setOn(on: boolean): void {
    this.#deps.teamStore.updateMembership({ relay: on })
    if (!on) this.#limitReached.clear()
    void this.reconcile()
  }

  view(): RelayView {
    const membership = this.#deps.teamStore.get().membership
    const on = membership?.relay === true
    const offered = this.#deps.team.operations().includes('relay.grant')
    const remoteOn = this.#deps.remote.enabled()
    const paired = this.#deps.remote.pairedDevices()
    const servers = this.#servers()
    const withGrant = paired.filter((device) => servers.some((s) => this.#grants.activeFor(device.id, s.via))).length
    const limitServers = servers.filter((s) => this.#limitReached.has(s.via)).map((s) => s.address)
    return {
      on,
      available: offered && remoteOn,
      ...(on && !remoteOn ? { blocked: 'remote-off' as const } : on && !offered ? { blocked: 'server' as const } : {}),
      phones: { withGrant, paired: paired.length },
      limitReached: on && limitServers.length > 0,
      ...(on && limitServers.length > 0 ? { limitServers } : {}),
    }
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * The phone's grants (`relays`, in server order): only with the Team feature and the setting on, active grants of
   * listed servers — a paused (unlisted) server's are left out (design D10, D14).
   */
  relaysFor(deviceId: string): RelayValue[] {
    const state = this.#deps.teamStore.get()
    const membership = state.membership
    if (!state.enabled || !membership || membership.relay !== true) return []
    return this.#grants.relaysFor(deviceId, this.#servers())
  }

  /** A secondary unlisted for 30 days (design D14): its grants are forgotten and their phones told. */
  settleServer(server: string): void {
    if (this.#grants.forgetServer(server)) this.#local()
  }

  // ---- Grants ----

  #binding(): GrantBinding | null {
    const membership = this.#deps.teamStore.get().membership
    return membership ? { server: membership.server.address, device: membership.device.id } : null
  }

  #wanted(): Set<string> {
    const membership = this.#deps.teamStore.get().membership
    if (!membership || membership.relay !== true) return new Set()
    return new Set(this.#deps.remote.pairedDevices().map((device) => device.id))
  }

  /**
   * What needs no server (design D3): rebind to the current membership, mark unwanted grants to be revoked, forget the
   * grants of a server the team no longer knows at all, tell phones whatever changed, tell the Team view.
   */
  #local(): void {
    try {
      this.#grants.bind(this.#binding())
      const wanted = this.#wanted()
      const membership = this.#deps.teamStore.get().membership
      const known = new Set(['', ...(membership?.servers ?? []).map((s) => s.address), ...(membership?.unlisted ?? []).map((s) => s.address)])
      for (const grant of this.#grants.list()) {
        if (!known.has(grant.via)) this.#grants.forgetServer(grant.via)
        else if (grant.state === 'active' && !wanted.has(grant.phone)) this.#grants.markRevoke(grant.id, grant.via)
      }
    } catch (error) {
      console.error(`[relay] grants could not be updated: ${String((error as Error).message ?? error)}`)
    }
    this.#deps.remote.relayChanged()
    this.#emit()
  }

  /** One round at a time; every trigger enqueues one. */
  reconcile(): Promise<void> {
    const run = this.#queue.then(() => this.#round())
    this.#queue = run.catch((error) => {
      console.error(`[relay] reconcile stopped: ${String((error as Error).message ?? error)}`)
    })
    return this.#queue
  }

  /** Each authenticated, listed server that offers the relay, for its own grants (design D10). */
  async #round(): Promise<void> {
    this.#local()
    const { team } = this.#deps
    for (const server of this.#servers()) {
      const link = team.links().find((l) => l.server === server.address)
      if (!link?.authenticated || !link.operations.includes('relay.grants')) continue
      try {
        await this.#roundOn(server)
      } catch (error) {
        // The connection ended mid-round: that server's next `hello` reconciles again; the others go on.
        console.error(`[relay] reconcile on a server stopped: ${String((error as Error).message ?? error)}`)
      }
    }
    this.#emit()
  }

  async #roundOn(server: GrantServer): Promise<void> {
    const { team, remote } = this.#deps
    const via = server.via
    const binding = this.#binding()
    if (!binding) return
    const sameBinding = (): boolean => {
      const now = this.#binding()
      return now !== null && now.server === binding.server && now.device === binding.device
    }
    const request = (m: string, p: Record<string, unknown>): Promise<Answer> => team.requestOn(server.address, m, p)

    // 1. What the server holds for this device.
    const listed = await request('relay.grants', {})
    if (!listed.ok || !sameBinding()) return
    const serverIds = new Set(
      (((listed.r as { grants?: unknown[] })?.grants ?? []) as Record<string, unknown>[])
        .map((g) => g.id)
        .filter((id): id is string => typeof id === 'string'),
    )
    const mine = (): GrantView[] => this.#grants.list().filter((g) => g.via === via)

    // 2. Held here, gone there: forgotten, its phone told.
    for (const grant of mine()) {
      if (!serverIds.has(grant.id)) this.#grants.remove(grant.id, via)
    }
    this.#local()

    // 3. Held there, unknown here (a lost answer, a damaged store): revoked.
    const known = new Set(mine().map((g) => g.id))
    for (const id of serverIds) {
      if (known.has(id)) continue
      await request('relay.revoke', { id })
      if (!sameBinding()) return
    }

    // 4–5. Unwanted grants (marked by `#local`): revoked, then removed.
    for (const grant of mine()) {
      if (grant.state !== 'revoke') continue
      const answer = await request('relay.revoke', { id: grant.id })
      if (!sameBinding()) return
      if (answer.ok) this.#grants.remove(grant.id, via)
    }

    // 6. A wanted phone without a grant from this server, only while remote access is on.
    if (!remote.enabled()) return
    this.#limitReached.delete(via)
    for (const device of remote.pairedDevices()) {
      if (!this.#wanted().has(device.id) || this.#grants.activeFor(device.id, via)) continue
      let name = grantName(device.name)
      let answer = await request('relay.grant', { name })
      if (!answer.ok && answer.e.code === 'BAD_PARAMS' && name !== 'phone') {
        name = 'phone'
        answer = await request('relay.grant', { name })
      }
      if (!answer.ok) {
        if (answer.e.code === 'TOO_MANY_GRANTS') {
          this.#limitReached.add(via)
          break
        }
        continue
      }
      const r = (answer.r ?? {}) as { grant?: { id?: unknown }; secret?: unknown }
      const id = r.grant?.id
      const secret = r.secret
      if (typeof id !== 'string' || !ID.test(id) || typeof secret !== 'string' || secret === '') continue
      // The world may have moved while the answer was on its way (design D3).
      if (!sameBinding()) return
      if (this.#wanted().has(device.id)) {
        this.#grants.add({ phone: device.id, via, id, secret, name })
        remote.relayChanged(device.id)
      } else {
        this.#grants.add({ phone: device.id, via, id, secret, name }, 'revoke')
        const revoked = await request('relay.revoke', { id })
        if (!sameBinding()) return
        if (revoked.ok) this.#grants.remove(id, via)
      }
    }
  }

  // ---- Tunnels ----

  /** `relay.incoming` from one of the team's servers: refused, or its leg opened to **that** server (design D10). */
  #incoming(data: unknown, server: string): void {
    const d = (data ?? {}) as Record<string, unknown>
    const tunnel = d.tunnel
    const grant = d.grant
    if (typeof tunnel !== 'string' || !ID.test(tunnel) || typeof grant !== 'string' || !ID.test(grant)) return
    const refuse = (why: string): void => {
      console.log(`[relay] tunnel refused: ${why}`)
      this.#deps.team.requestOn(server, 'relay.refuse', { tunnel }).catch(() => undefined)
    }
    const { remote, teamStore, secrets } = this.#deps
    const state = teamStore.get()
    const membership = state.membership
    // 1. The setting, the Team feature, remote access and its listener.
    if (!state.enabled || !membership || membership.relay !== true || !remote.enabled() || !remote.listening()) {
      refuse('off')
      return
    }
    // 2. A listed server of the team — the leg goes to its stored address and pin, never one from the event.
    const via = this.#key(server)
    const target = this.#servers().find((s) => s.via === via)
    if (!target) {
      refuse('not a listed server')
      return
    }
    // 3. A grant that server issued to this desktop, given to a phone that is still paired.
    const held = this.#grants.byId(grant, via)
    if (!held || held.state !== 'active' || !remote.pairedDevices().some((device) => device.id === held.phone)) {
      refuse('unknown grant')
      return
    }
    // 4. Not throttled.
    if (remote.relayThrottled(grant)) {
      refuse('throttled')
      return
    }
    // 5. That server did not say its relay is off since its last hello.
    if (this.#relayDisabled.has(via)) {
      refuse('relay disabled')
      return
    }
    const secret = secrets.get(SECRET_NAME)
    if (!secret) {
      refuse('no credential')
      return
    }
    const open = this.#deps.openLeg ?? openRelayLeg
    let leg: RelayLeg | null = null
    open({
      server: target.address,
      ...(target.fingerprint ? { fingerprint: target.fingerprint } : {}),
      deviceId: membership.device.id,
      secret,
      tunnel,
      onEnd: (end) => this.#legEnded(end, leg, via, target.address),
    }).then(
      (opened) => {
        leg = opened
        this.#legs.add(opened)
        // Phone fixed now (design D8), from the check above.
        if (!remote.acceptRelayed(opened.stream, grant, held.phone)) opened.terminate()
      },
      () => undefined, // reported through onEnd
    )
  }

  #legEnded(end: RelayLegEnd, leg: RelayLeg | null, via: string, server: string): void {
    if (leg) this.#legs.delete(leg)
    if (end.kind === 'refused') {
      if (end.code === 'RELAY_DISABLED') this.#relayDisabled.add(via)
      // A secondary refusing this device sets it aside; the primary's own connection decides for the primary.
      if (end.code === 'AUTH_FAILED' && via !== '') this.#deps.team.secondaryRefused(server)
      console.log(`[relay] leg refused: ${end.code}`)
    }
  }

  #endLegs(): void {
    for (const leg of [...this.#legs]) leg.terminate()
    this.#legs.clear()
  }

  /** Tests: open legs. */
  get openLegs(): number {
    return this.#legs.size
  }

  #emit(): void {
    for (const listener of this.#listeners) {
      try {
        listener()
      } catch (error) {
        console.error(`[relay] change listener failed: ${String(error)}`)
      }
    }
  }
}
