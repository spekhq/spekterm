import type { SecretStore } from './secret-store'

/**
 * The relay grants this desktop holds for its paired phones (`phone-relay`, design D2): one per phone, made by the
 * team server (`relay.grant`), given to that phone over its authenticated remote connection.
 *
 * ## One secret entry, bound to the membership
 *
 * Kept in the secret store under one name, `team.relay` (a name per phone is ruled out by the store's name charset:
 * remote device ids are base64url), as JSON with the membership's server address and device id. A blob made for
 * another membership is discarded: that server deleted its grants with the old device.
 *
 * ## The only module that holds a grant secret in plain text
 *
 * The parsed records live in a private field and are read in exactly two places: `#serialize`, which rewrites the
 * whole blob on every change (it needs every grant's secret, not only the changed one), and `relayFor`, which builds
 * the phone's `relay` value. **Wrapping the stored secrets in `Secret` would write `"[redacted]"` to disk** through
 * `Secret.toJSON`, and after a restart the phone would be handed `[redacted]`, refused, and never given a new grant
 * (the same id is on both sides). `relay-grants.test.ts` round-trips a grant through the file to pin that.
 *
 * Every change is written first and taken after: a write that throws leaves the records as they were.
 *
 * ## One grant per phone per server (`team-server-failover`, design D10)
 *
 * A grant records the server that issued it (`via`, absent for the primary). The blob is written as version 2 only
 * while a secondary's grant is held; with every grant on the primary it stays version 1, exactly as before — an older
 * spekterm discards any blob whose `v` is not 1, and with it every grant, so a single-server team never gets one.
 */

export const RELAY_SECRET_NAME = 'team.relay'
const BLOB_VERSION = 1
/** Written only while a secondary's grant is held (design D10). */
const BLOB_VERSION_SERVERS = 2
const REDACTED = '[relay grants]'
const ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/

export type GrantState = 'active' | 'revoke'

/** A grant as other modules see it: never its secret. */
export interface GrantView {
  /** The remote device id of the phone it was made for. */
  phone: string
  /** The secondary that issued it (`team-servers`); `""` for the primary. */
  via: string
  id: string
  name: string
  state: GrantState
}

interface GrantRecord extends GrantView {
  secret: string
}

/** Which membership the grants belong to. */
export interface GrantBinding {
  server: string
  device: string
}

/** What a phone receives (`docs/remote-protocol.md` §4, `relay`). */
export interface RelayValue {
  url: string
  fp?: string
  grant: string
  secret: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseGrant(raw: unknown): GrantRecord | null {
  if (!isRecord(raw)) return null
  const { phone, id, secret, name, state, via } = raw
  if (typeof phone !== 'string' || phone === '' || typeof id !== 'string' || !ID.test(id)) return null
  if (typeof secret !== 'string' || secret === '' || typeof name !== 'string') return null
  if (state !== 'active' && state !== 'revoke') return null
  if (via !== undefined && typeof via !== 'string') return null
  return { phone, via: via ?? '', id, secret, name, state }
}

/** A server of the team, in the order the phone is given its grants. `via` is `""` for the primary. */
export interface GrantServer {
  via: string
  address: string
  fingerprint?: string
}

export class RelayGrants {
  readonly #secrets: SecretStore
  #binding: GrantBinding | null = null
  #records: GrantRecord[] = []

  constructor(secrets: SecretStore) {
    this.#secrets = secrets
  }

  /**
   * Reads the stored grants for this membership (`null`: none). A blob for another membership, or one that cannot
   * be read, is discarded.
   */
  load(binding: GrantBinding | null): void {
    this.#binding = binding
    this.#records = []
    const stored = this.#secrets.get(RELAY_SECRET_NAME)
    if (!stored) return
    let data: unknown
    try {
      data = JSON.parse(stored.reveal())
    } catch {
      data = null
    }
    const fits =
      binding !== null &&
      isRecord(data) &&
      (data.v === BLOB_VERSION || data.v === BLOB_VERSION_SERVERS) &&
      data.server === binding.server &&
      data.device === binding.device &&
      Array.isArray(data.grants)
    if (!fits) {
      this.#discardStored()
      return
    }
    const records = ((data as Record<string, unknown>).grants as unknown[]).map(parseGrant).filter((g): g is GrantRecord => g !== null)
    // One grant per phone per server and per id: a duplicate is the later write's leftover, kept to be revoked.
    const seenIds = new Set<string>()
    const activePhones = new Set<string>()
    for (const record of records) {
      const idKey = `${record.via}\u0000${record.id}`
      if (seenIds.has(idKey)) continue
      seenIds.add(idKey)
      if (record.state === 'active') {
        const phoneKey = `${record.via}\u0000${record.phone}`
        if (activePhones.has(phoneKey)) record.state = 'revoke'
        else activePhones.add(phoneKey)
      }
      this.#records.push(record)
    }
  }

  /** The membership changed (joined, left, discarded): grants of another binding are dropped. */
  bind(binding: GrantBinding | null): void {
    const same = binding !== null && this.#binding !== null && binding.server === this.#binding.server && binding.device === this.#binding.device
    if (same) return
    this.#binding = binding
    if (this.#records.length > 0 || this.#secrets.has(RELAY_SECRET_NAME)) this.#discardStored()
    this.#records = []
  }

  binding(): GrantBinding | null {
    return this.#binding ? { ...this.#binding } : null
  }

  list(): GrantView[] {
    return this.#records.map(({ phone, via, id, name, state }) => ({ phone, via, id, name, state }))
  }

  /** The phone's active grant from that server (`""`: the primary). */
  activeFor(phone: string, via = ''): GrantView | undefined {
    return this.list().find((g) => g.phone === phone && g.via === via && g.state === 'active')
  }

  /** A grant this server issued (`""`: the primary). */
  byId(id: string, via = ''): GrantView | undefined {
    return this.list().find((g) => g.id === id && g.via === via)
  }

  /** Stores a new active grant; an active grant the phone already had from that server is marked to be revoked. */
  add(grant: { phone: string; via?: string; id: string; secret: string; name: string }, state: GrantState = 'active'): void {
    if (!this.#binding) throw new Error('no membership to bind a grant to')
    if (!ID.test(grant.id) || grant.secret === '') throw new Error('not a grant')
    const via = grant.via ?? ''
    const next = this.#records
      .filter((r) => !(r.id === grant.id && r.via === via))
      .map((r) =>
        state === 'active' && r.phone === grant.phone && r.via === via && r.state === 'active' ? { ...r, state: 'revoke' as const } : { ...r },
      )
    next.push({ phone: grant.phone, via, id: grant.id, secret: grant.secret, name: grant.name, state })
    this.#commit(next)
  }

  markRevoke(id: string, via = ''): boolean {
    const record = this.#records.find((r) => r.id === id && r.via === via)
    if (!record || record.state === 'revoke') return false
    this.#commit(this.#records.map((r) => (r === record ? { ...r, state: 'revoke' as const } : { ...r })))
    return true
  }

  remove(id: string, via = ''): boolean {
    if (!this.#records.some((r) => r.id === id && r.via === via)) return false
    this.#commit(this.#records.filter((r) => !(r.id === id && r.via === via)).map((r) => ({ ...r })))
    return true
  }

  /** Forgets every grant a server issued (design D14: unlisted for 30 days). */
  forgetServer(via: string): boolean {
    if (!this.#records.some((r) => r.via === via)) return false
    this.#commit(this.#records.filter((r) => r.via !== via).map((r) => ({ ...r })))
    return true
  }

  /**
   * The phone's `relays` value (`docs/remote-protocol.md` §4): its active grants of the given servers, in their order
   * — a server not given (paused, design D14) is left out. **One of the two reads of a secret.**
   */
  relaysFor(phone: string, servers: readonly GrantServer[]): RelayValue[] {
    const out: RelayValue[] = []
    for (const server of servers) {
      const record = this.#records.find((r) => r.phone === phone && r.via === server.via && r.state === 'active')
      if (!record) continue
      out.push({
        url: server.address,
        ...(server.fingerprint ? { fp: server.fingerprint } : {}),
        grant: record.id,
        secret: record.secret,
      })
    }
    return out
  }

  #discardStored(): void {
    try {
      this.#secrets.clear(RELAY_SECRET_NAME)
    } catch (error) {
      console.error(`[relay] stored grants could not be removed: ${String((error as Error).message ?? error)}`)
    }
  }

  /** **The other read of a secret**: the whole blob, every grant's secret in it. */
  #serialize(records: GrantRecord[]): string {
    const binding = this.#binding as GrantBinding
    const servers = records.some((r) => r.via !== '')
    return JSON.stringify({
      v: servers ? BLOB_VERSION_SERVERS : BLOB_VERSION,
      server: binding.server,
      device: binding.device,
      grants: records.map(({ phone, via, id, secret, name, state }) => ({ phone, ...(via !== '' ? { via } : {}), id, secret, name, state })),
    })
  }

  #commit(next: GrantRecord[]): void {
    if (next.length === 0) this.#secrets.clear(RELAY_SECRET_NAME)
    else this.#secrets.set(RELAY_SECRET_NAME, this.#serialize(next))
    this.#records = next
  }

  toString(): string {
    return REDACTED
  }

  toJSON(): string {
    return REDACTED
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return REDACTED
  }
}
