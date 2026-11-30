import type { Secret } from './secret-store'
import { type Answer, type ConnectionEnd, type ConnectionOptions, TeamConnection } from './team-connection'
import { backoffDelay, type Outcome, outcomeOf, outcomeOfPreAuthError, preAuthErrorOf, type RetryReason, type SetAsideReason } from './team-outcome'

/**
 * One server of the team (`team-servers`, design D3): what one connection owned before the team could have several
 * servers. Electron-free; no network code here (`team-connection.ts` holds it).
 *
 * - **Its own generation** (`docs/lessons/team.md` §2): bumped before every `terminate()` this link decides, and every
 *   event or end of an older generation of **this** link is dropped. A late close of an abandoned connection of one link
 *   can never touch another link.
 * - **It decides nothing about the credential.** The end of a connection is reported to the team (`onEnd`) as the
 *   primary's outcome table says; the team maps it by role. The link only retries, sets itself aside or stops when told.
 * - **Events are delivered only after the team adopted the answer**: `TeamConnection` holds them until
 *   `deliverQueued()`, which the link calls after `onConnected` returned.
 */

export type LinkRole = 'primary' | 'secondary'

export type LinkStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'set-aside'

export interface LinkDeps {
  role: LinkRole
  server: string
  fingerprint?: string
  /** The device id and secret now; `null` stops the attempt (the team handles a missing secret). */
  credential: () => { deviceId: string; secret: Secret } | null
  open: (options: ConnectionOptions) => Promise<TeamConnection>
  /**
   * The `hello` answer, before the connection is marked authenticated. Return `false` to refuse it — a secondary of
   * another team; the team then sets the link aside, which ends the connection and discards the events that came
   * with it.
   */
  accept: (link: ServerLink, r: unknown) => boolean
  /** Authenticated and adopted: status, operations and `upSince` are set. */
  onConnected: (link: ServerLink, r: unknown) => void
  /** An end (or a refused `hello`) of the current generation: the team decides what it means. */
  onEnd: (link: ServerLink, outcome: Outcome, info: { wasConnected: boolean; preAuthError?: string; supported?: unknown }) => void
  onEvent: (link: ServerLink, kind: string, data: unknown) => void
  /** Any change worth showing (status, next attempt). */
  onChange: () => void
  baseDelayMs?: number
  stableMs?: number
  setAsideRetryMs?: number
  random?: () => number
  now?: () => number
}

/** What the team keeps of one link, for ports and the Team section. */
export interface LinkView {
  server: string
  role: LinkRole
  authenticated: boolean
  status: LinkStatus
  /** When the current connection authenticated. */
  upSince?: number
  /** When the link last stopped being authenticated, or when this run started it. */
  downSince?: number
  operations: string[]
  reason?: RetryReason | SetAsideReason
  nextAt?: number
  olderSide?: 'spekterm' | 'server'
}

/** A secondary set aside is tried again after this long, if the primary has not listed it again sooner (design D4). */
export const SET_ASIDE_RETRY_MS = 30 * 60_000

export class ServerLink {
  readonly #deps: LinkDeps
  #generation = 0
  #connection: TeamConnection | null = null
  #status: LinkStatus = 'idle'
  #attempt = 0
  #retryTimer: NodeJS.Timeout | null = null
  #stableTimer: NodeJS.Timeout | null = null
  #setAsideTimer: NodeJS.Timeout | null = null
  #operations: string[] = []
  #upSince: number | undefined
  #downSince: number
  #reason: LinkView['reason']
  #nextAt: number | undefined
  #olderSide: LinkView['olderSide']

  constructor(deps: LinkDeps) {
    this.#deps = deps
    this.#downSince = this.#now()
  }

  get server(): string {
    return this.#deps.server
  }

  get fingerprint(): string | undefined {
    return this.#deps.fingerprint
  }

  get role(): LinkRole {
    return this.#deps.role
  }

  get status(): LinkStatus {
    return this.#status
  }

  get authenticated(): boolean {
    return this.#status === 'connected'
  }

  get operations(): string[] {
    return [...this.#operations]
  }

  /** Tests: the generation of the connection currently held. */
  get generation(): number {
    return this.#generation
  }

  view(): LinkView {
    return {
      server: this.#deps.server,
      role: this.#deps.role,
      authenticated: this.authenticated,
      status: this.#status,
      ...(this.#upSince !== undefined ? { upSince: this.#upSince } : {}),
      ...(this.authenticated ? {} : { downSince: this.#downSince }),
      operations: [...this.#operations],
      ...(this.#reason !== undefined ? { reason: this.#reason } : {}),
      ...(this.#nextAt !== undefined ? { nextAt: this.#nextAt } : {}),
      ...(this.#olderSide !== undefined ? { olderSide: this.#olderSide } : {}),
    }
  }

  /** Connects now, starting the backoff over; a set-aside link is taken back. `downSince` starts again (design D7). */
  restart(): void {
    this.#abandon()
    this.#attempt = 0
    this.#reason = undefined
    this.#olderSide = undefined
    this.#downSince = this.#now()
    void this.#connect()
  }

  /** Connects if idle (a new link); does nothing to a link that is connecting, connected, retrying or set aside. */
  start(): void {
    if (this.#status === 'idle') void this.#connect()
  }

  /** Ends the link; it stays idle until started again. */
  stop(): void {
    const wasConnected = this.authenticated
    this.#abandon()
    this.#status = 'idle'
    this.#reason = undefined
    if (wasConnected) this.#downSince = this.#now()
  }

  scheduleRetry(reason: RetryReason): void {
    this.#clearTimers()
    const delay = backoffDelay(this.#attempt++, this.#deps.baseDelayMs ?? 1000, this.#deps.random)
    this.#status = 'reconnecting'
    this.#reason = reason
    this.#nextAt = this.#now() + delay
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null
      void this.#connect()
    }, delay)
    // Timers never keep the process alive: quitting must not wait for a reconnect.
    this.#retryTimer.unref()
    this.#deps.onChange()
  }

  /** Sets this link aside (a secondary's own refusal, design D4): no connection, retried after 30 minutes. */
  setAside(reason: SetAsideReason, olderSide?: 'spekterm' | 'server'): void {
    const wasConnected = this.authenticated
    this.#abandon()
    if (wasConnected) this.#downSince = this.#now()
    this.#status = 'set-aside'
    this.#reason = reason
    this.#olderSide = olderSide
    const delay = this.#deps.setAsideRetryMs ?? SET_ASIDE_RETRY_MS
    this.#nextAt = this.#now() + delay
    this.#setAsideTimer = setTimeout(() => {
      this.#setAsideTimer = null
      this.restart()
    }, delay)
    this.#setAsideTimer.unref()
    this.#deps.onChange()
  }

  /** An operation on this link's connection, only when this server lists it. */
  async request(m: string, p?: Record<string, unknown>): Promise<Answer> {
    if (!this.#operations.includes(m)) return { ok: false, e: { code: 'UNKNOWN_OPERATION', message: 'not offered by this server' } }
    const connection = this.#connection
    if (!connection || !this.authenticated) throw new Error('not connected')
    return connection.request(m, p)
  }

  /**
   * Takes over a connection the team authenticated itself (the join's), as this link's current one. Returns the
   * handlers the connection's events and end must be forwarded to from now on.
   */
  adopt(connection: TeamConnection, r: unknown): { onEvent: (kind: string, data: unknown) => void; onEnd: (end: ConnectionEnd) => void } {
    this.#abandon()
    const generation = ++this.#generation
    this.#connection = connection
    this.#attempt = 0
    const handlers = {
      onEvent: (kind: string, data: unknown) => {
        if (generation === this.#generation) this.#deps.onEvent(this, kind, data)
      },
      onEnd: (end: ConnectionEnd) => this.#onEnd(end, generation),
    }
    this.#authenticate(connection, r)
    return handlers
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)()
  }

  #abandon(): void {
    this.#generation++
    this.#clearTimers()
    const connection = this.#connection
    this.#connection = null
    this.#upSince = undefined
    connection?.terminate()
  }

  #clearTimers(): void {
    for (const timer of [this.#retryTimer, this.#stableTimer, this.#setAsideTimer]) if (timer) clearTimeout(timer)
    this.#retryTimer = this.#stableTimer = this.#setAsideTimer = null
    this.#nextAt = undefined
  }

  async #connect(): Promise<void> {
    const credential = this.#deps.credential()
    if (!credential) return
    const generation = ++this.#generation
    this.#status = 'connecting'
    this.#nextAt = undefined
    this.#deps.onChange()
    let connection: TeamConnection
    try {
      connection = await this.#deps.open({
        server: this.#deps.server,
        ...(this.#deps.fingerprint ? { fingerprint: this.#deps.fingerprint } : {}),
        onEvent: (kind, data) => {
          if (generation === this.#generation) this.#deps.onEvent(this, kind, data)
        },
        onEnd: (end) => this.#onEnd(end, generation),
      })
    } catch {
      return // reported through onEnd
    }
    if (generation !== this.#generation) {
      connection.terminate()
      return
    }
    this.#connection = connection
    let answer: Answer
    try {
      answer = await connection.hello(credential.deviceId, credential.secret)
    } catch {
      return // the connection ended; onEnd decides
    }
    if (generation !== this.#generation) return
    if (!answer.ok) {
      // **The recorded pre-auth error decides by itself** — not the 4003 a second later.
      const outcome = outcomeOfPreAuthError(preAuthErrorOf(answer.e.code))
      this.#abandon()
      this.#deps.onEnd(this, outcome, { wasConnected: false, preAuthError: answer.e.code, supported: answer.e.detail?.supported })
      return
    }
    if (!this.#deps.accept(this, answer.r)) {
      // The team set the link aside (or should have): make sure the connection and its held events are gone.
      if (generation === this.#generation) this.#abandon()
      return
    }
    if (generation !== this.#generation) return
    this.#authenticate(connection, answer.r)
  }

  #authenticate(connection: TeamConnection, r: unknown): void {
    const generation = this.#generation
    connection.markAuthenticated()
    const ops = (r as { operations?: unknown } | null)?.operations
    this.#operations = Array.isArray(ops) ? ops.filter((o): o is string => typeof o === 'string') : []
    this.#status = 'connected'
    this.#reason = undefined
    this.#olderSide = undefined
    this.#nextAt = undefined
    this.#upSince = this.#now()
    this.#stableTimer = setTimeout(() => (this.#attempt = 0), this.#deps.stableMs ?? 60_000)
    this.#stableTimer.unref()
    this.#deps.onConnected(this, r)
    // After the team adopted the answer (operations, team id, status), never inside `markAuthenticated()`.
    if (generation === this.#generation && this.#connection === connection) connection.deliverQueued()
  }

  #onEnd(end: ConnectionEnd, generation: number): void {
    if (generation !== this.#generation) return
    const wasConnected = this.authenticated
    this.#connection = null
    this.#upSince = undefined
    if (wasConnected) this.#downSince = this.#now()
    this.#status = 'reconnecting'
    this.#deps.onEnd(this, outcomeOf(end), { wasConnected })
  }
}
