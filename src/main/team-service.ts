import { normalizeAuthored } from './intake-schema'
import { Secret, type SecretStore } from './secret-store'
import { type Answer, type ConnectionEnd, type ConnectionOptions, PROTOCOL_VERSIONS, TeamConnection } from './team-connection'
import { parseInvite, type InviteRefusal, type TeamInvite } from './team-invite'
import { type LinkView, ServerLink } from './team-link'
import {
  olderSide,
  type Outcome,
  type RetryReason,
  secondaryOutcome,
  type SetAsideReason,
  type StopReason,
} from './team-outcome'
import { readServers, teamIdOf } from './team-servers'
import type { Membership, TeamMember, TeamState, TeamStop, TeamStore } from './team-store'

/**
 * Being on a team (`team-membership`, `team-servers`): the membership's lifecycle, the reconnect table by role, and the
 * operations of the Team section. One `ServerLink` per server of the team (`team-link.ts`); no network code here —
 * `team-connection.ts` holds it.
 *
 * ## Links and roles (`team-server-failover`, design D3, D4)
 *
 * The primary (the server the device joined) and each secondary the primary lists have a link of their own, with its
 * own generation and backoff. The primary's ends follow the reconnect table as before; a secondary's go through
 * `secondaryOutcome`, so only a 4004 discards the credential and its own refusals set only it aside. **The secondaries
 * are written only here, from the primary's own answer** (`#adoptPrimary` → `TeamStore.setServers`): a secondary's
 * answer never adds a server (`scripts/secret-scope.test.mjs`, and a behavior test).
 *
 * ## The secret's order (design D4 of `team-membership`)
 *
 * Join writes the secret, then the membership. Discarding writes the membership file first (the membership removed,
 * the stop and the device's name recorded), then removes the secret, then tells the extension points. A secret left
 * by an interruption has no address and is removed at the next start. A membership whose secret cannot be found is a
 * stop that **keeps** the membership (`CREDENTIAL_UNAVAILABLE`): a `hello` without a secret would be answered
 * `AUTH_FAILED` and read as a revocation.
 */

export const SECRET_NAME = 'team.deviceSecret'

/** The stops that outlive a restart and keep spekterm from connecting until the user acts. */
const STICKY: ReadonlySet<string> = new Set<StopReason>(['REPLACED', 'UNSUPPORTED_VERSION', 'FAULT', 'PIN_MISMATCH'])

/** A server that came back is preferred again once its connection has been up this long (design D6). */
export const PREFER_AFTER_MS = 30_000

/**
 * A secondary the primary stopped listing is settled after this long (design D14): the longest a handoff waits on a
 * server, so nothing it holds can still reach this device.
 */
export const UNLISTED_SETTLE_MS = 30 * 24 * 60 * 60_000

/** How often the unlisted secondaries are checked while spekterm runs (and once at start). */
const UNLISTED_CHECK_MS = 60 * 60_000

/** The set-aside reasons only the operator can fix: notified once per episode (design D5). */
const NOTIFIED_SET_ASIDE: ReadonlySet<SetAsideReason> = new Set<SetAsideReason>(['REFUSED', 'TEAM_MISMATCH', 'PIN_MISMATCH'])

export type TeamStatus = 'off' | 'unjoined' | 'connecting' | 'connected' | 'reconnecting' | 'stopped'

/** One server of the team as the Team section shows it (design D11). */
export interface ServerState {
  address: string
  role: 'primary' | 'secondary'
  pinned: boolean
  state: 'connected' | 'connecting' | 'reconnecting' | 'set-aside'
  reason?: RetryReason | SetAsideReason
  nextAt?: number
  olderSide?: 'spekterm' | 'server'
}

export interface TeamSnapshot {
  enabled: boolean
  status: TeamStatus
  /** The stop's reason (status `stopped`), or the primary's last retry reason (status `reconnecting`). */
  reason?: StopReason | RetryReason | 'LEFT'
  /** When the primary's next attempt is made (status `reconnecting`). */
  nextAt?: number
  /** `UNSUPPORTED_VERSION`: which side needs updating, when the server said. */
  olderSide?: 'spekterm' | 'server'
  /** Why no membership was found although a file existed. */
  loadIssue?: 'damaged' | 'unreadable'
  /** The device's name after its membership was discarded or when its credential cannot be found. */
  deviceName?: string
  membership: Membership | null
  /** Every server of the team, the primary first, while the team is running (design D11). */
  servers?: ServerState[]
}

export type InspectResult =
  | { ok: true; invite: TeamInvite; kind: 'member' | 'device'; team: string; expiresAt: number; member?: { handle: string; displayName: string } }
  | { ok: false; error: InviteRefusal | 'INVALID_LINK' | JoinFailure }

export type JoinFailure =
  | 'INVITE_UNKNOWN'
  | 'INVITE_EXPIRED'
  | 'INVITE_USED'
  | 'HANDLE_TAKEN'
  | 'BAD_PARAMS'
  | 'UNSUPPORTED_VERSION'
  | 'INTERNAL'
  | 'NETWORK'
  | 'PIN_MISMATCH'
  | 'LOST_ANSWER'
  | 'NOT_STORED'

export type JoinResult = { ok: true } | { ok: false; error: JoinFailure; field?: string; deviceName?: string; olderSide?: 'spekterm' | 'server' }

export interface TeamServiceDeps {
  store: TeamStore
  secrets: SecretStore
  appVersion: string
  /** One desktop notification for a stop that needs the user (design D10). */
  notifyStop: (reason: StopReason, teamName: string) => void
  /** One desktop notification for a secondary set aside for a reason only its operator can fix (design D5). */
  notifySetAside?: (server: string, reason: SetAsideReason, teamName: string) => void
  /** Tests: the connection factory, the clock's scale, and the jitter. */
  testing?: {
    open?: (options: ConnectionOptions) => Promise<TeamConnection>
    baseDelayMs?: number
    stableMs?: number
    membersIntervalMs?: number
    random?: () => number
    preferAfterMs?: number
    setAsideRetryMs?: number
    now?: () => number
  }
}

type Listener<T> = (value: T) => void
type EventListener = (data: unknown, server: string) => void
type LinkStateListener = (server: string, state: 'connected' | 'disconnected') => void

export class TeamService {
  readonly #deps: TeamServiceDeps
  /** The team's links, the primary first, then the secondaries in the primary's order. */
  #links: ServerLink[] = []
  /** `off`, `unjoined` and `stopped` hold the team; `null` runs it. */
  #mode: 'off' | 'unjoined' | 'stopped' | null = 'off'
  #reason: StopReason | 'LEFT' | undefined
  #olderSide: TeamSnapshot['olderSide']
  #teamConnected = false
  #joinGeneration = 0
  #membersTimer: NodeJS.Timeout | null = null
  #lastMembersRefresh = 0
  readonly #notifiedSetAside = new Set<string>()
  readonly #changes = new Set<Listener<TeamSnapshot>>()
  readonly #events = new Map<string, Set<EventListener>>()
  readonly #states = new Set<Listener<TeamStatus>>()
  readonly #linkStates = new Set<LinkStateListener>()
  readonly #members = new Set<Listener<TeamMember[]>>()
  readonly #discarded = new Set<Listener<{ server: string; memberId: string }>>()
  readonly #settled = new Set<Listener<string>>()
  #unlistedTimer: NodeJS.Timeout | null = null

  constructor(deps: TeamServiceDeps) {
    this.#deps = deps
  }

  /**
   * Settles every secondary unlisted for 30 days (design D14): the listeners settle its records (inbox, reports,
   * grants), then it leaves `unlisted`. Returns the addresses settled. At start, hourly, and on demand (tests).
   */
  settleUnlisted(): string[] {
    const membership = this.#deps.store.get().membership
    if (!membership?.unlisted) return []
    const now = this.#now()
    const due = membership.unlisted.filter((u) => now - u.since >= UNLISTED_SETTLE_MS).map((u) => u.address)
    if (due.length === 0) return []
    for (const address of due) {
      for (const listener of this.#settled) {
        try {
          listener(address)
        } catch (error) {
          console.error(`[team] settling an unlisted server failed: ${String(error)}`)
        }
      }
    }
    this.#deps.store.forgetUnlisted(due)
    return due
  }

  /** A secondary unlisted for 30 days is being settled (design D14). */
  onServerSettled(listener: Listener<string>): () => void {
    this.#settled.add(listener)
    return () => this.#settled.delete(listener)
  }

  // ---- Lifecycle ----

  start(): void {
    const { store, secrets } = this.#deps
    store.load()
    if (!this.#unlistedTimer) {
      this.#unlistedTimer = setInterval(() => this.settleUnlisted(), UNLISTED_CHECK_MS)
      this.#unlistedTimer.unref()
      // Once at start, after the listeners had a chance to subscribe (they are wired right after `start`).
      setImmediate(() => this.settleUnlisted()).unref()
    }
    const state = store.get()
    const membership = state.membership
    // A secret with no membership has no address: it can never be sent, so it is removed.
    if (!membership && secrets.has(SECRET_NAME)) secrets.clear(SECRET_NAME)
    if (membership && !secrets.has(SECRET_NAME)) {
      if (membership.leaving) {
        this.#completeLeave()
        return
      }
      this.#enterStop('CREDENTIAL_UNAVAILABLE', { persist: false, notify: false })
      return
    }
    const stop = state.stop
    if (membership && stop && STICKY.has(stop.reason)) {
      // A version mismatch lasts until spekterm's version changes.
      if (!(stop.reason === 'UNSUPPORTED_VERSION' && stop.appVersion !== this.#deps.appVersion)) {
        this.#mode = 'stopped'
        this.#reason = stop.reason as StopReason
        this.#emit()
        return
      }
      store.setStop(undefined)
    }
    this.#settle()
  }

  dispose(): void {
    this.#joinGeneration++
    this.#stopLinks()
    this.#clearMembersTimer()
    if (this.#unlistedTimer) clearInterval(this.#unlistedTimer)
    this.#unlistedTimer = null
  }

  /** From `powerMonitor`'s `resume`: a connection that existed before sleep is not evidence of a live socket. */
  resume(): void {
    if (this.#mode !== null) return
    for (const link of this.#links) {
      if (link.status === 'set-aside') continue
      this.#leaving(link)
      link.restart()
    }
    this.#emit()
  }

  setEnabled(enabled: boolean): void {
    this.#deps.store.setEnabled(enabled)
    if (!enabled) {
      this.#joinGeneration++
      this.#stopLinks()
      this.#mode = 'off'
      this.#reason = undefined
      this.#emit()
      return
    }
    this.#settle()
  }

  /** The user's Reconnect: clears a stop, reads the secret store again, connects every server again. */
  reconnect(): void {
    const { store, secrets } = this.#deps
    secrets.load()
    if (store.get().stop) store.setStop(undefined)
    this.#stopLinks()
    this.#reason = undefined
    this.#olderSide = undefined
    this.#settle()
  }

  /** Decides from the stored state whether to connect. */
  #settle(): void {
    const state = this.#deps.store.get()
    if (!state.enabled) {
      this.#stopLinks()
      this.#mode = 'off'
      this.#emit()
      return
    }
    if (!state.membership) {
      this.#stopLinks()
      this.#mode = 'unjoined'
      this.#emit()
      return
    }
    if (!this.#deps.secrets.has(SECRET_NAME)) {
      this.#enterStop('CREDENTIAL_UNAVAILABLE', { persist: false, notify: false })
      return
    }
    this.#mode = null
    this.#reconcileLinks()
    for (const link of this.#links) link.start()
    this.#emit()
  }

  // ---- Links ----

  /**
   * Makes the links match the stored membership: the primary, then each listed secondary. A link no longer listed is
   * ended (its records are paused, design D14); one whose pin changed is replaced. New links are started when
   * `start` is set and the team runs.
   */
  #reconcileLinks(start = false): void {
    const membership = this.#deps.store.get().membership
    if (!membership) {
      this.#stopLinks()
      return
    }
    const wanted: { role: 'primary' | 'secondary'; address: string; fingerprint?: string }[] = [
      { role: 'primary', address: membership.server.address, ...(membership.server.fingerprint ? { fingerprint: membership.server.fingerprint } : {}) },
      ...(membership.servers ?? []).map((s) => ({ role: 'secondary' as const, ...s })),
    ]
    const next: ServerLink[] = []
    for (const want of wanted) {
      const existing = this.#links.find((l) => l.server === want.address && l.role === want.role && l.fingerprint === want.fingerprint)
      if (existing) {
        next.push(existing)
        continue
      }
      const link = this.#makeLink(want.role, want.address, want.fingerprint)
      next.push(link)
    }
    for (const old of this.#links) {
      if (next.includes(old)) continue
      this.#leaving(old)
      old.stop()
    }
    this.#links = next
    if (start && this.#mode === null) for (const link of next) link.start()
  }

  #makeLink(role: 'primary' | 'secondary', server: string, fingerprint: string | undefined): ServerLink {
    const testing = this.#deps.testing
    return new ServerLink({
      role,
      server,
      ...(fingerprint ? { fingerprint } : {}),
      credential: () => {
        const state = this.#deps.store.get()
        const secret = this.#deps.secrets.get(SECRET_NAME)
        if (!state.enabled || !state.membership || !secret || this.#mode !== null) return null
        return { deviceId: state.membership.device.id, secret }
      },
      open: testing?.open ?? TeamConnection.open,
      accept: (link, r) => this.#accept(link, r),
      onConnected: (link, r) => this.#onConnected(link, r),
      onEnd: (link, outcome, info) => this.#onLinkEnd(link, outcome, info),
      onEvent: (link, kind, data) => {
        for (const listener of this.#events.get(kind) ?? []) listener(data, link.server)
      },
      onChange: () => this.#emit(),
      ...(testing?.baseDelayMs !== undefined ? { baseDelayMs: testing.baseDelayMs } : {}),
      ...(testing?.stableMs !== undefined ? { stableMs: testing.stableMs } : {}),
      ...(testing?.setAsideRetryMs !== undefined ? { setAsideRetryMs: testing.setAsideRetryMs } : {}),
      ...(testing?.random ? { random: testing.random } : {}),
      ...(testing?.now ? { now: testing.now } : {}),
    })
  }

  /** A secondary is used only while it names the primary's team id (design D4). */
  #accept(link: ServerLink, r: unknown): boolean {
    if (link.role === 'primary') return true
    const stored = this.#deps.store.get().membership?.teamId
    const id = teamIdOf(r)
    if (stored !== undefined && id === stored) return true
    this.#setAside(link, 'TEAM_MISMATCH')
    return false
  }

  #onConnected(link: ServerLink, r: unknown): void {
    if (link.role === 'primary') this.#adoptPrimary(r)
    this.#notifiedSetAside.delete(link.server)
    for (const listener of this.#linkStates) listener(link.server, 'connected')
    if (!this.#teamConnected) {
      this.#teamConnected = true
      for (const listener of this.#states) listener('connected')
      this.#scheduleMembers()
    }
    void this.refreshMembers()
    this.#emit()
  }

  #onLinkEnd(link: ServerLink, outcome: Outcome, info: { wasConnected: boolean; preAuthError?: string; supported?: unknown }): void {
    if (info.wasConnected) this.#announceDown(link)
    if (link.role === 'primary') {
      this.#applyPrimary(link, outcome, info)
    } else {
      const mapped = secondaryOutcome(outcome)
      switch (mapped.kind) {
        case 'none':
          this.#emit()
          break
        case 'retry':
          link.scheduleRetry(mapped.reason)
          break
        case 'set-aside':
          this.#setAside(link, mapped.reason, mapped.reason === 'UNSUPPORTED_VERSION' ? olderSide(info.supported, PROTOCOL_VERSIONS) ?? undefined : undefined)
          break
        case 'stop':
        case 'discard':
          this.#applyPrimary(link, mapped, info)
          break
      }
    }
    // Every branch has emitted (the link's retry or set-aside, a stop, a discard), once: a listener counting attempts
    // sees one change per attempt.
  }

  #applyPrimary(link: ServerLink, outcome: Outcome, info: { supported?: unknown }): void {
    switch (outcome.kind) {
      case 'none':
        this.#emit()
        return
      case 'retry':
        link.scheduleRetry(outcome.reason)
        return
      case 'stop':
        if (outcome.reason === 'UNSUPPORTED_VERSION') this.#olderSide = olderSide(info.supported, PROTOCOL_VERSIONS) ?? undefined
        this.#enterStop(outcome.reason, { persist: true, notify: true })
        return
      case 'discard':
        if (this.#deps.store.get().membership?.leaving) this.#completeLeave()
        else this.#discard('REVOKED', true)
        return
    }
  }

  #setAside(link: ServerLink, reason: SetAsideReason, older?: 'spekterm' | 'server'): void {
    if (link.authenticated) this.#announceDown(link)
    link.setAside(reason, older)
    if (NOTIFIED_SET_ASIDE.has(reason) && !this.#notifiedSetAside.has(link.server)) {
      this.#notifiedSetAside.add(link.server)
      this.#deps.notifySetAside?.(link.server, reason, this.#deps.store.get().membership?.team.name ?? '')
    }
  }

  /** A link leaves the connected state by spekterm's own decision (restart, removal, set aside). */
  #leaving(link: ServerLink): void {
    if (link.authenticated) this.#announceDown(link)
  }

  #announceDown(link: ServerLink): void {
    for (const listener of this.#linkStates) listener(link.server, 'disconnected')
    if (this.#teamConnected && !this.#links.some((l) => l !== link && l.authenticated)) {
      this.#teamConnected = false
      this.#clearMembersTimer()
      for (const listener of this.#states) listener('reconnecting')
    }
  }

  #stopLinks(): void {
    for (const link of this.#links) link.stop()
    this.#links = []
    this.#teamConnected = false
    this.#clearMembersTimer()
  }

  #clearMembersTimer(): void {
    if (this.#membersTimer) clearTimeout(this.#membersTimer)
    this.#membersTimer = null
  }

  #enterStop(reason: StopReason, { persist, notify }: { persist: boolean; notify: boolean }): void {
    this.#joinGeneration++
    this.#stopLinks()
    this.#mode = 'stopped'
    this.#reason = reason
    const state = this.#deps.store.get()
    if (persist) {
      const already = state.stop?.reason === reason && state.stop.notified
      this.#deps.store.setStop({ reason, appVersion: this.#deps.appVersion, notified: notify || already })
      if (notify && !already) this.#deps.notifyStop(reason, state.membership?.team.name ?? '')
    }
    this.#emit()
  }

  /** Design D4's order: the membership file, then the secret, then the extension points. */
  #discard(reason: StopReason | 'LEFT', notify: boolean): void {
    const { store, secrets } = this.#deps
    const membership = store.get().membership
    this.#joinGeneration++
    this.#stopLinks()
    const stop: TeamStop | undefined =
      reason === 'LEFT'
        ? undefined
        : { reason, appVersion: this.#deps.appVersion, notified: notify, ...(membership ? { deviceName: membership.device.name } : {}) }
    store.clearMembership(stop)
    secrets.clear(SECRET_NAME)
    this.#mode = store.get().enabled ? 'unjoined' : 'off'
    this.#reason = reason === 'LEFT' ? undefined : reason
    this.#notifiedSetAside.clear()
    if (notify && membership) this.#deps.notifyStop('REVOKED', membership.team.name)
    if (membership) for (const listener of this.#discarded) listener({ server: membership.server.address, memberId: membership.member.id })
    this.#emit()
  }

  #completeLeave(): void {
    this.#discard('LEFT', false)
  }

  /**
   * **The primary's answer** (design D2): the member, device and team fields as before, then the team id and the
   * secondaries — written here and nowhere else. A secondary set aside that the primary still lists is tried again.
   */
  #adoptPrimary(r: unknown): void {
    const a = (r ?? {}) as Record<string, unknown>
    const member = a.member as Record<string, unknown> | undefined
    const device = a.device as Record<string, unknown> | undefined
    const team = a.team as Record<string, unknown> | undefined
    const current = this.#deps.store.get().membership
    if (!current) return
    this.#deps.store.updateMembership({
      ...(Array.isArray(a.operations) ? { operations: a.operations.filter((o): o is string => typeof o === 'string') } : {}),
      ...(member && typeof member.handle === 'string'
        ? {
            member: {
              id: typeof member.id === 'string' ? member.id : current.member.id,
              handle: normalizeAuthored(member.handle),
              displayName: normalizeAuthored(typeof member.displayName === 'string' ? member.displayName : current.member.displayName),
              deviceCount: typeof member.deviceCount === 'number' ? member.deviceCount : current.member.deviceCount,
            },
          }
        : {}),
      ...(device && typeof device.name === 'string' ? { device: { id: current.device.id, name: normalizeAuthored(device.name) } } : {}),
      ...(team && typeof team.name === 'string' ? { team: { name: normalizeAuthored(team.name) } } : {}),
    })
    const listed = readServers(r, current.server.address)
    this.#deps.store.setServers(listed, this.#now())
    this.#reconcileLinks(true)
    for (const link of this.#links) if (link.role === 'secondary' && link.status === 'set-aside') link.restart()
  }

  #scheduleMembers(): void {
    this.#clearMembersTimer()
    const every = this.#deps.testing?.membersIntervalMs ?? 15 * 60_000
    this.#membersTimer = setTimeout(() => {
      this.#membersTimer = null
      void this.refreshMembers().finally(() => {
        if (this.#teamConnected) this.#scheduleMembers()
      })
    }, every)
    this.#membersTimer.unref()
  }

  #now(): number {
    return (this.#deps.testing?.now ?? Date.now)()
  }

  // ---- Which server a request goes to (design D6) ----

  /** The links in order with their state: the primary first, then the secondaries as listed. */
  links(): LinkView[] {
    return this.#links.map((link) => link.view())
  }

  /** The first available link for `m` whose connection has been up 30 s, else the first available one. */
  #preferred(m: string): ServerLink | null {
    const available = this.#links.filter((l) => l.authenticated && l.operations.includes(m))
    const settled = this.#deps.testing?.preferAfterMs ?? PREFER_AFTER_MS
    const now = this.#now()
    return available.find((l) => now - (l.view().upSince ?? now) >= settled) ?? available[0] ?? null
  }

  /** `device.leave`, `team.members`, `device.rename`: the primary while it can take it, else the preferred link. */
  #adminLink(m: string): ServerLink | null {
    const primary = this.#links[0]
    if (primary?.authenticated && primary.operations.includes(m)) return primary
    return this.#preferred(m)
  }

  /** The server a request for `m` would go to now, or `null` when none can take it. */
  preferredServer(m: string): string | null {
    return this.#preferred(m)?.server ?? null
  }

  /** Whether that server's connection is authenticated and offers `m`. */
  available(server: string, m: string): boolean {
    const link = this.#links.find((l) => l.server === server)
    return link !== undefined && link.authenticated && link.operations.includes(m)
  }

  /**
   * Since when that server has been unreachable: its link's `downSince` (in memory, set at start, wake and Reconnect),
   * or, for a secondary the primary stopped listing, when it dropped out (design D7, D14). `null` while connected; 0
   * for a server the team no longer knows at all.
   */
  downSince(server: string): number | null {
    const link = this.#links.find((l) => l.server === server)
    if (link) return link.authenticated ? null : (link.view().downSince ?? this.#now())
    const unlisted = this.#deps.store.get().membership?.unlisted?.find((u) => u.address === server)
    return unlisted ? unlisted.since : 0
  }

  #anyConnected(): boolean {
    return this.#links.some((l) => l.authenticated)
  }

  // ---- Operations ----

  /** A feature is offered when the primary's stored operations, or any authenticated server's, list it (design D6). */
  operations(): string[] {
    const stored = this.#deps.store.get().membership?.operations ?? []
    const all = new Set(stored)
    for (const link of this.#links) if (link.authenticated) for (const op of link.operations) all.add(op)
    return [...all]
  }

  membership(): { server: string; memberId: string } | null {
    const m = this.#deps.store.get().membership
    return m ? { server: m.server.address, memberId: m.member.id } : null
  }

  /** An operation on the preferred server's connection, only when some server offers it. */
  async request(m: string, p?: Record<string, unknown>): Promise<Answer> {
    if (!this.operations().includes(m)) return { ok: false, e: { code: 'UNKNOWN_OPERATION', message: 'not offered by this server' } }
    const link = this.#preferred(m)
    if (!link) throw new Error('not connected')
    return link.request(m, p)
  }

  /** An operation on one server's connection (design D6): acknowledgements, reports, sync, grants, tunnels. */
  async requestOn(server: string, m: string, p?: Record<string, unknown>): Promise<Answer> {
    const link = this.#links.find((l) => l.server === server)
    if (!link || !link.authenticated) throw new Error('not connected')
    return link.request(m, p)
  }

  /** A secondary refused this device on a relay leg (`phone-relay`): set it aside like a refused `hello`. */
  secondaryRefused(server: string): void {
    const link = this.#links.find((l) => l.server === server && l.role === 'secondary')
    if (!link) return
    this.#setAside(link, 'REFUSED')
    this.#emit()
  }

  /**
   * Fetches the members (`team.members`), normalizes and keeps them. Throttled to once a minute unless forced;
   * `maxWaitMs` bounds how long a caller on a read path waits.
   */
  async refreshMembers(options: { force?: boolean; maxWaitMs?: number } = {}): Promise<TeamMember[] | null> {
    if (!this.#anyConnected()) return null
    if (!options.force && Date.now() - this.#lastMembersRefresh < 60_000 && this.#lastMembersRefresh !== 0) {
      return this.#deps.store.get().membership?.members?.list ?? null
    }
    const link = this.#adminLink('team.members')
    if (!link) return null
    this.#lastMembersRefresh = Date.now()
    const fetching = (async () => {
      const answer = await link.request('team.members', {})
      if (!answer.ok) return null
      const raw = ((answer.r as { members?: unknown[] })?.members ?? []) as Record<string, unknown>[]
      const list: TeamMember[] = raw
        .filter((m) => typeof m.id === 'string' && typeof m.handle === 'string' && typeof m.displayName === 'string')
        .map((m) => ({
          id: m.id as string,
          handle: normalizeAuthored(m.handle as string),
          displayName: normalizeAuthored(m.displayName as string).replace(/\n+/g, ' '),
          ...(typeof m.deviceCount === 'number' ? { deviceCount: m.deviceCount } : {}),
        }))
      this.#deps.store.updateMembership({ members: { list, fetchedAt: Date.now() } })
      for (const listener of this.#members) listener(list)
      this.#emit()
      return list
    })().catch(() => null)
    if (options.maxWaitMs === undefined) return fetching
    return Promise.race([fetching, new Promise<null>((resolve) => setTimeout(() => resolve(null), options.maxWaitMs))])
  }

  async rename(name: string): Promise<{ ok: true } | { ok: false; error: 'NOT_CONNECTED' | 'BAD_PARAMS' | 'NOT_OFFERED' | 'FAILED' }> {
    if (!this.operations().includes('device.rename')) return { ok: false, error: 'NOT_OFFERED' }
    const link = this.#adminLink('device.rename')
    if (!link) return { ok: false, error: 'NOT_CONNECTED' }
    try {
      const answer = await link.request('device.rename', { name })
      if (!answer.ok) return { ok: false, error: answer.e.code === 'BAD_PARAMS' ? 'BAD_PARAMS' : 'FAILED' }
      const device = (answer.r as { device?: { name?: unknown } }).device
      const current = this.#deps.store.get().membership
      if (current && typeof device?.name === 'string') {
        this.#deps.store.updateMembership({ device: { id: current.device.id, name: normalizeAuthored(device.name) } })
      }
      this.#emit()
      return { ok: true }
    } catch {
      return { ok: false, error: 'FAILED' }
    }
  }

  /** The member's device count from a list fetched now (design D6), or `null` when it cannot be fetched. */
  async leavePreview(): Promise<{ deviceCount: number } | null> {
    const list = await this.refreshMembers({ force: true })
    const me = this.#deps.store.get().membership?.member.id
    const count = list?.find((m) => m.id === me)?.deviceCount
    return typeof count === 'number' ? { deviceCount: count } : null
  }

  /** Leaves through the primary, or a connected secondary when the primary cannot be reached (`team-servers`). */
  async leave(): Promise<{ ok: true; memberRemoved: boolean } | { ok: false; error: 'NOT_CONNECTED' | 'NOT_OFFERED' | 'FAILED' }> {
    if (!this.operations().includes('device.leave')) return { ok: false, error: 'NOT_OFFERED' }
    const link = this.#adminLink('device.leave')
    if (!link) return { ok: false, error: 'NOT_CONNECTED' }
    // Recorded before the request: a lost answer, a timeout or a restart completes the leave quietly (D6).
    this.#deps.store.updateMembership({ leaving: true })
    try {
      const answer = await link.request('device.leave', {})
      if (!answer.ok) {
        this.#deps.store.updateMembership({ leaving: false })
        return { ok: false, error: 'FAILED' }
      }
      this.#completeLeave()
      return { ok: true, memberRemoved: (answer.r as { memberRemoved?: unknown }).memberRemoved === true }
    } catch {
      // The connection ended before the answer: the reconnect's 4004 or AUTH_FAILED completes the leave.
      return { ok: false, error: 'FAILED' }
    }
  }

  /** Remove from this computer: discards locally; the server keeps the device until the admin revokes it. */
  removeLocally(): void {
    this.#discard('LEFT', false)
  }

  // ---- Invite ----

  async inspect(link: string): Promise<InspectResult> {
    const parsed = parseInvite(link)
    if (!parsed.ok) return { ok: false, error: 'INVALID_LINK' }
    const invite = parsed.invite
    let connection: TeamConnection | null = null
    let end = null as ConnectionEnd | null
    try {
      connection = await (this.#deps.testing?.open ?? TeamConnection.open)({
        server: invite.server,
        ...(invite.fingerprint ? { fingerprint: invite.fingerprint } : {}),
        onEvent: () => {},
        onEnd: (e) => (end = e),
      })
      const answer = await connection.request('invite.inspect', { protocol: PROTOCOL_VERSIONS, code: invite.code })
      if (!answer.ok) return { ok: false, error: joinFailureOf(answer.e.code) }
      const r = answer.r as Record<string, unknown>
      const member = r.member as { handle?: unknown; displayName?: unknown } | undefined
      return {
        ok: true,
        invite,
        kind: r.kind === 'device' ? 'device' : 'member',
        team: normalizeAuthored(String((r.team as { name?: unknown })?.name ?? '')),
        expiresAt: typeof r.expiresAt === 'number' ? r.expiresAt : 0,
        ...(member && typeof member.handle === 'string'
          ? { member: { handle: normalizeAuthored(member.handle), displayName: normalizeAuthored(String(member.displayName ?? '')) } }
          : {}),
      }
    } catch {
      return { ok: false, error: failureOfEnd(end) }
    } finally {
      connection?.terminate()
    }
  }

  /**
   * Joins (design D5): its own connection, which becomes the primary link's on success. Writes the secret, then the
   * membership; a failed write leaves the device on the server's list, so it sends `device.leave` on that connection.
   */
  async joinTeam(input: { link: string; deviceName: string; handle?: string; displayName?: string }): Promise<JoinResult> {
    const parsed = parseInvite(input.link)
    if (!parsed.ok) return { ok: false, error: 'BAD_PARAMS', field: 'link' }
    const invite = parsed.invite
    this.#stopLinks()
    const generation = ++this.#joinGeneration
    let connection: TeamConnection
    let end = null as ConnectionEnd | null
    // Until the join succeeds, an end is the join's failure, not the device's: it must not reach the reconnect table
    // (an `INVITE_USED` there would read as a fault and stop the device's own membership). After it, the primary link
    // takes the connection's events and end.
    let forward: { onEvent: (kind: string, data: unknown) => void; onEnd: (end: ConnectionEnd) => void } | null = null
    try {
      connection = await (this.#deps.testing?.open ?? TeamConnection.open)({
        server: invite.server,
        ...(invite.fingerprint ? { fingerprint: invite.fingerprint } : {}),
        onEvent: (kind, data) => forward?.onEvent(kind, data),
        onEnd: (e) => {
          end = e
          forward?.onEnd(e)
        },
      })
    } catch {
      this.#settleAfterFailedJoin()
      return { ok: false, error: failureOfEnd(end) }
    }
    let answer: Answer
    try {
      answer = await connection.join(
        {
          code: invite.code,
          deviceName: input.deviceName,
          ...(input.handle !== undefined ? { handle: input.handle } : {}),
          ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        },
        (value) => new Secret(value),
      )
    } catch {
      // The connection ended after `join` was sent: the invite may have been used, and the secret is gone.
      this.#settleAfterFailedJoin()
      return { ok: false, error: 'LOST_ANSWER', deviceName: input.deviceName }
    }
    if (!answer.ok) {
      connection.terminate()
      this.#settleAfterFailedJoin()
      const error = joinFailureOf(answer.e.code)
      const detail = answer.e.detail ?? {}
      return {
        ok: false,
        error,
        ...(typeof detail.field === 'string' ? { field: detail.field } : {}),
        ...(error === 'UNSUPPORTED_VERSION' ? { olderSide: olderSide(detail.supported, PROTOCOL_VERSIONS) ?? undefined } : {}),
      } as JoinResult
    }
    const r = answer.r as Record<string, unknown>
    const secret = r.deviceSecret
    const member = (r.member ?? {}) as Record<string, unknown>
    const device = (r.device ?? {}) as Record<string, unknown>
    const membership: Membership = {
      server: { address: invite.server, ...(invite.fingerprint ? { fingerprint: invite.fingerprint } : {}) },
      team: { name: normalizeAuthored(String((r.team as { name?: unknown })?.name ?? '')) },
      member: {
        id: String(member.id ?? ''),
        handle: normalizeAuthored(String(member.handle ?? '')),
        displayName: normalizeAuthored(String(member.displayName ?? '')),
        deviceCount: typeof member.deviceCount === 'number' ? member.deviceCount : 1,
      },
      device: { id: String(r.deviceId ?? device.id ?? ''), name: normalizeAuthored(String(device.name ?? input.deviceName)) },
      operations: Array.isArray(r.operations) ? r.operations.filter((o): o is string => typeof o === 'string') : [],
    }
    try {
      if (!(secret instanceof Secret)) throw new Error('no secret in the join answer')
      this.#deps.secrets.setSecret(SECRET_NAME, secret)
      this.#deps.store.setMembership(membership)
      if (!this.#deps.store.get().enabled) this.#deps.store.setEnabled(true)
    } catch {
      // Undo what was written, and do not leave an orphan device on the server.
      try {
        this.#deps.secrets.clear(SECRET_NAME)
      } catch {
        // Nothing more to undo.
      }
      const left = await (async () => {
        try {
          connection.markAuthenticated()
          return (await connection.request('device.leave', {})).ok
        } catch {
          return false
        }
      })()
      connection.terminate()
      this.#settleAfterFailedJoin()
      return { ok: false, error: 'NOT_STORED', ...(left ? {} : { deviceName: membership.device.name }) }
    }
    if (generation !== this.#joinGeneration) {
      connection.terminate()
      return { ok: true }
    }
    this.#mode = null
    this.#reason = undefined
    this.#olderSide = undefined
    this.#notifiedSetAside.clear()
    this.#reconcileLinks()
    const primary = this.#links[0]
    // The primary link takes the join's connection; its adoption writes the join answer's servers and starts them.
    forward = primary.adopt(connection, r)
    void this.refreshMembers({ force: true })
    this.#emit()
    return { ok: true }
  }

  #settleAfterFailedJoin(): void {
    this.#stopLinks()
    const state = this.#deps.store.get()
    if (state.membership && state.stop && STICKY.has(state.stop.reason)) {
      this.#mode = 'stopped'
      this.#reason = state.stop.reason as StopReason
      this.#emit()
      return
    }
    this.#settle()
  }

  // ---- State and extension points ----

  #status(): { status: TeamStatus; reason?: TeamSnapshot['reason']; nextAt?: number } {
    if (this.#mode !== null) return { status: this.#mode, ...(this.#reason ? { reason: this.#reason } : {}) }
    if (this.#anyConnected()) return { status: 'connected' }
    const primary = this.#links[0]?.view()
    if (!primary || primary.status !== 'reconnecting') return { status: 'connecting' }
    return {
      status: 'reconnecting',
      ...(primary.reason ? { reason: primary.reason as RetryReason } : {}),
      ...(primary.nextAt !== undefined ? { nextAt: primary.nextAt } : {}),
    }
  }

  #servers(membership: Membership): ServerState[] | undefined {
    if (this.#mode !== null || this.#links.length === 0) return undefined
    return this.#links.map((link) => {
      const view = link.view()
      const state: ServerState['state'] =
        view.status === 'connected' ? 'connected' : view.status === 'set-aside' ? 'set-aside' : view.status === 'reconnecting' ? 'reconnecting' : 'connecting'
      return {
        address: link.server,
        role: link.role,
        pinned: (link.role === 'primary' ? membership.server.fingerprint : link.fingerprint) !== undefined,
        state,
        ...(view.reason !== undefined ? { reason: view.reason } : {}),
        ...(view.nextAt !== undefined && state !== 'connected' ? { nextAt: view.nextAt } : {}),
        ...(view.olderSide ? { olderSide: view.olderSide } : {}),
      }
    })
  }

  snapshot(): TeamSnapshot {
    const state: TeamState = this.#deps.store.get()
    const loadIssue = this.#deps.store.loadIssue()
    const status = this.#status()
    const servers = state.membership ? this.#servers(state.membership) : undefined
    return {
      enabled: state.enabled,
      status: status.status,
      ...(status.reason ? { reason: status.reason } : state.stop && !state.membership ? { reason: state.stop.reason as StopReason } : {}),
      ...(status.nextAt !== undefined ? { nextAt: status.nextAt } : {}),
      ...(this.#olderSide ? { olderSide: this.#olderSide } : {}),
      ...(loadIssue ? { loadIssue } : {}),
      ...(state.membership ? { deviceName: state.membership.device.name } : state.stop?.deviceName ? { deviceName: state.stop.deviceName } : {}),
      membership: state.membership,
      ...(servers ? { servers } : {}),
    }
  }

  onChange(listener: Listener<TeamSnapshot>): () => void {
    this.#changes.add(listener)
    return () => this.#changes.delete(listener)
  }

  /** Events of every server, with the server that sent them. */
  onEvent(kind: string, listener: EventListener): () => void {
    const set = this.#events.get(kind) ?? new Set()
    set.add(listener)
    this.#events.set(kind, set)
    return () => set.delete(listener)
  }

  /** The team entering (`connected`: some server is) and leaving (`reconnecting`: none is) the connected state. */
  onState(listener: Listener<TeamStatus>): () => void {
    this.#states.add(listener)
    return () => this.#states.delete(listener)
  }

  /** One server's connection authenticating or ending. */
  onLinkState(listener: LinkStateListener): () => void {
    this.#linkStates.add(listener)
    return () => this.#linkStates.delete(listener)
  }

  onMembers(listener: Listener<TeamMember[]>): () => void {
    this.#members.add(listener)
    return () => this.#members.delete(listener)
  }

  onCredentialDiscarded(listener: Listener<{ server: string; memberId: string }>): () => void {
    this.#discarded.add(listener)
    return () => this.#discarded.delete(listener)
  }

  #emit(): void {
    const snapshot = this.snapshot()
    for (const listener of this.#changes) listener(snapshot)
  }

  /** Tests: the generation of the primary's connection currently held. */
  get connectionGeneration(): number {
    return this.#links[0]?.generation ?? -1
  }
}

function joinFailureOf(code: string): JoinFailure {
  switch (code) {
    case 'INVITE_UNKNOWN':
    case 'INVITE_EXPIRED':
    case 'INVITE_USED':
    case 'HANDLE_TAKEN':
    case 'BAD_PARAMS':
    case 'UNSUPPORTED_VERSION':
      return code
    default:
      return 'INTERNAL'
  }
}

function failureOfEnd(end: ConnectionEnd | null): JoinFailure {
  if (end && end.kind === 'tls' && end.pinMismatch) return 'PIN_MISMATCH'
  return 'NETWORK'
}
