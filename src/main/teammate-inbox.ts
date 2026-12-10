import fs from 'node:fs'
import path from 'node:path'

import { isPermanentRejection } from './intake-rejection'
import { normalizeAuthored, type DeliveryProvenance } from './intake-schema'
import type { DeliverOutcome } from './intake-service'
import type { Answer } from './team-connection'
import type { MembershipStamp } from './teammate-outbox'

/**
 * Receiving a teammate's handoff (`teammate-handoff`, design D9–D10): the hidden store
 * `<userData>/team-incoming.json` in front of the inbox, and the receiving rules the team server's delivery rests on
 * (spekterm-server protocol §11).
 *
 * ## Hidden, then acknowledged, then shown
 *
 * An offer is written to this store (`stored`) **before** `handoff.received` is sent, and enters the inbox only once
 * the acknowledgement is answered `{}` (`acked`, then `shown`). The inbox never sees a `stored` entry. Acknowledging
 * first would let a crash lose a handoff the server counts as delivered here.
 *
 * ## The item is built from the stored entry
 *
 * Never from a later event: a repeat with a changed display name would otherwise change the inbox item's digest and
 * raise a false "identifier taken" warning.
 *
 * ## The sender comes from the server
 *
 * The event's `from` is the sender as the server knows them, verified by its credential. It becomes the item's
 * origin and actor; nothing in the text is parsed for it. The adapter `teammate` is what makes an item a teammate's:
 * a file in the shared drop point can declare the same origin kind.
 *
 * ## More than one server (`team-server-failover`, design D8)
 *
 * An entry records the server that offered it (`via`, absent for the primary) and is acknowledged and reported only
 * there. Offers with the same sender and `clientId` are **one handoff** (a group): each is stored hidden and
 * acknowledged on its own server, and **an offer is shown only while no other offer of its group is acknowledged
 * `{}` or shown** — so the first acknowledged is the one shown, and the rest become `duplicate` (hidden, never
 * reported on). "First stored wins" would hide the handoff for a whole outage: the primary's copy stored with its
 * acknowledgement hanging when the primary died, the resend through the secondary then hidden. The sender id and
 * `clientId` are kept in every state, so a copy arriving after the first was shown is still recognised.
 */

export const INCOMING_FILE_VERSION = 1

/** The adapter of a teammate's handoff in the inbox. Only this adapter makes an item a teammate's. */
export const TEAMMATE_ADAPTER = 'teammate'

/** The origin kind of a teammate's handoff. A file in the shared drop point can declare it too. */
export const TEAMMATE_ORIGIN_KIND = 'teammate'

/** The tick that delivers acknowledged entries and stores offers kept in memory. */
export const INCOMING_TICK_MS = 30_000

/** `shown` and `gone` entries keep their id this long past `expiresAt`, to recognise a repeat. */
const PRUNE_AFTER_MS = 24 * 60 * 60 * 1000

/**
 * An entry whose acknowledgement was answered is kept this long past the answer (`teammate-handoff-return` D8): a
 * delivered handoff does not expire, and it may be reported on for as long as the server keeps its record.
 */
export const ANSWERED_KEEP_MS = 90 * 24 * 60 * 60 * 1000

/** The protocol's id rule (§5): 1–64 of `[A-Za-z0-9_-]`, not starting with `-`. Case-sensitive. */
const SERVER_ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/

/** The protocol's handle rule (§5 `join`): 1–32 of `[a-z0-9-]`, starting with a letter or digit. */
const HANDLE = /^[a-z0-9][a-z0-9-]{0,31}$/

export type IncomingState = 'stored' | 'acked' | 'shown' | 'gone' | 'duplicate'

export interface IncomingEntry {
  id: string
  state: IncomingState
  membership: MembershipStamp
  /** The secondary that offered it (`team-servers`); absent for the primary. */
  via?: string
  /** The sender's id and `clientId`, kept in every state: what makes two offers one handoff (design D8). */
  senderId?: string
  clientId?: string
  /** The offering server listed `handoff.update` when the acknowledgement was answered (design D8). */
  updatable?: true
  expiresAt: number
  /** The content, while it may still enter the inbox (`stored`, `acked`). */
  from?: { id: string; handle: string; displayName: string }
  team?: string
  title?: string
  body?: string
  sentAt?: number
  /** Shown after the credential was discarded with its acknowledgement unanswered (protocol §11 rule 6). */
  possiblyElsewhere?: true
  /**
   * An outside agent of the member sent it through an agent key (spekterm-server `agent-access`, `agent-sent-handoff`
   * D1): the event carried `agent`. Its name and the key's id only when readable. Kept while the entry holds content.
   */
  fromAgent?: true
  agentName?: string
  agentId?: string
  /**
   * `handoff.received` was answered `{}` (protocol §12 receiving rule 1): when, and by which device. Only such an entry
   * may be reported on, and only from that device (`teammate-handoff-return` D8). Kept through `shown`.
   */
  answered?: { at: number; deviceId: string }
}

/** A `handoff.incoming` event, as read. */
interface Offer {
  id: string
  /** The sender's id for the handoff (spekterm-server 0.5.0 and later). */
  clientId?: string
  from: { id: string; handle: string; displayName: string }
  title: string
  body: string
  sentAt: number
  expiresAt: number
  /** The event carried `agent` (any value): an outside agent of the member sent it (`agent-sent-handoff` D1). */
  fromAgent?: true
  agentName?: string
  agentId?: string
}

/**
 * Reads `handoff.incoming`'s `agent` (`agent-sent-handoff` D1). **Any value present marks the offer as an agent's**:
 * a malformed one must neither make the offer unreadable (an acknowledged entry would be lost, and the next device
 * offered it may be an older one showing it as the member's own) nor be dropped (which shows it as the member's own).
 * The name only when it is a string that normalization leaves non-empty; the id only under the protocol's id rule.
 * `typeof null === 'object'`: this runs outside the queue, and a throw here would skip the offer silently.
 */
function readAgent(value: unknown): Pick<Offer, 'fromAgent' | 'agentName' | 'agentId'> {
  if (value === undefined) return {}
  const a = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const name = typeof a.name === 'string' ? normalizeAuthored(a.name) : ''
  return {
    fromAgent: true,
    ...(name !== '' ? { agentName: name } : {}),
    ...(typeof a.id === 'string' && SERVER_ID.test(a.id) ? { agentId: a.id } : {}),
  }
}

/** The team as the receiving side sees it. Adapted from `TeamService` in `index.ts`; tests fake it. */
export interface InboxTeamPort {
  membership(): MembershipStamp | null
  /** The team's name now (kept with the entry at arrival). */
  teamName(): string
  operations(): string[]
  connected(): boolean
  /** This device's id; absent in tests that do not report. */
  deviceId?(): string | null
  /** Whether that server's connection is authenticated and offers `m` (`team-servers`). */
  available(server: string, m: string): boolean
  /** Whether that server's connection is authenticated (its operations known). */
  linkUp(server: string): boolean
  requestOn(server: string, m: string, p: Record<string, unknown>): Promise<Answer>
}

export interface TeammateInboxDeps {
  /** `<userData>/team-incoming.json`. */
  file: string
  team: InboxTeamPort
  /** `IntakeService.deliver(contents, 'teammate', provenance)`. */
  deliver: (contents: string, provenance: DeliveryProvenance) => Promise<DeliverOutcome>
  /** Whether the inbox has room for one more pending item. */
  hasRoom: () => boolean
  /** One visible trace for an offer this version cannot read, keyed by its intake id. */
  unreadable: (key: string) => void
  now?: () => number
}

/**
 * The intake id of a teammate's handoff: `teammate:` + the server's id with `_` mapped to `.`. Reversible (`.` is
 * not in the server's set, `_` not in the inbox's), and at most 73 bytes. `null` for an id outside the protocol's
 * rule: an offer spekterm cannot key.
 */
export function teammateIntakeId(serverId: string): string | null {
  if (!SERVER_ID.test(serverId)) return null
  return `teammate:${serverId.replace(/_/g, '.')}`
}

/** The server's handoff id of a teammate intake id (the inverse of `teammateIntakeId`); `null` for any other id. */
export function handoffIdOfIntake(intakeId: string): string | null {
  if (!intakeId.startsWith('teammate:')) return null
  const serverId = intakeId.slice('teammate:'.length).replace(/\./g, '_')
  return SERVER_ID.test(serverId) ? serverId : null
}

/** Reads an event's data. `{ unreadable }` names the intake key for the trace (or the raw id when it has none). */
export function readOffer(data: unknown): { offer: Offer } | { unreadable: string } | null {
  if (typeof data !== 'object' || data === null) return null
  const d = data as Record<string, unknown>
  const rawId = typeof d.id === 'string' ? d.id : ''
  const key = teammateIntakeId(rawId)
  const traceKey = key ?? `teammate:(unreadable)`
  if (!key) return { unreadable: traceKey }
  const from = d.from as Record<string, unknown> | undefined
  const payload = d.payload as Record<string, unknown> | undefined
  if (!payload || payload.enc !== 'none') return { unreadable: key }
  if (!from || typeof from.handle !== 'string' || !HANDLE.test(from.handle)) return { unreadable: key }
  if (typeof from.id !== 'string' || typeof from.displayName !== 'string') return { unreadable: key }
  if (typeof payload.title !== 'string' || typeof payload.body !== 'string') return { unreadable: key }
  if (typeof d.expiresAt !== 'number' || typeof d.sentAt !== 'number') return { unreadable: key }
  return {
    offer: {
      id: rawId,
      ...(typeof d.clientId === 'string' && SERVER_ID.test(d.clientId) ? { clientId: d.clientId } : {}),
      from: { id: from.id, handle: from.handle, displayName: from.displayName },
      title: payload.title,
      body: payload.body,
      sentAt: d.sentAt,
      expiresAt: d.expiresAt,
      ...readAgent(d.agent),
    },
  }
}

function sameStamp(a: MembershipStamp, b: MembershipStamp | null): boolean {
  return b !== null && a.server === b.server && a.memberId === b.memberId
}

/** The entry's server key: `""` for the primary. */
function viaOf(entry: { via?: string }): string {
  return entry.via ?? ''
}

/** Two entries are one handoff: the same sender and `clientId` (design D8). */
function sameGroup(a: IncomingEntry, b: { senderId?: string; clientId?: string }): boolean {
  return a.clientId !== undefined && a.senderId !== undefined && a.clientId === b.clientId && a.senderId === b.senderId
}

/** An offer of the group is acknowledged `{}` or shown: no other may be shown. */
function taken(entry: IncomingEntry): boolean {
  return entry.state === 'acked' || entry.state === 'shown'
}

export class TeammateInbox {
  readonly #deps: TeammateInboxDeps
  #entries: IncomingEntry[] = []
  /** Offers kept in memory while the inbox is full (rule 7), for the connection they came on, keyed by server and id. */
  #memory = new Map<string, { offer: Offer; via: string }>()
  #inflight = new Set<string>()
  #traced = new Set<string>()
  #timer: NodeJS.Timeout | null = null
  #queue: Promise<unknown> = Promise.resolve()

  constructor(deps: TeammateInboxDeps) {
    this.#deps = deps
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)()
  }

  // ---- Lifecycle ----

  start(): void {
    this.#load()
    this.#timer = setInterval(() => void this.tick(), INCOMING_TICK_MS)
    this.#timer.unref()
    void this.#run(() => this.#sweepOtherMembership())
    void this.tick()
  }

  dispose(): void {
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = null
  }

  /** Waits for every queued step (tests). */
  async idle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await this.#queue
      await new Promise((resolve) => setImmediate(resolve))
    }
  }

  /** The entries, for tests. */
  entries(): IncomingEntry[] {
    return this.#entries.map((entry) => ({ ...entry }))
  }

  /**
   * Whether this device may report on a handoff (`teammate-handoff-return` D7–D9): its acknowledgement was answered
   * `{}`, under the current membership, by this device, and the server offers `handoff.update`. A handoff shown
   * without an answered acknowledgement (`HANDOFF_UNKNOWN`, no `handoff.received`, a discarded credential) is not.
   */
  reportable(handoffId: string): { membership: MembershipStamp; deviceId: string; via?: string } | null {
    const entry = this.#entries.find((e) => e.id === handoffId && taken(e))
    if (!entry?.answered) return null
    if (!sameStamp(entry.membership, this.#deps.team.membership())) return null
    if (entry.answered.deviceId !== (this.#deps.team.deviceId?.() ?? null)) return null
    // Recorded when the acknowledgement was answered (design D8): a secondary's operations live in memory only, so
    // after a restart or while it is down they could not be read. An entry from before that record: the stored list.
    if (!(entry.updatable === true || (entry.updatable === undefined && this.#deps.team.operations().includes('handoff.update')))) return null
    return { membership: { ...entry.membership }, deviceId: entry.answered.deviceId, ...(entry.via ? { via: entry.via } : {}) }
  }

  /** The address of a server key. */
  #address(via: string): string | null {
    return via === '' ? (this.#deps.team.membership()?.server ?? null) : via
  }

  #key(server: string | undefined): string {
    return server === undefined || server === this.#deps.team.membership()?.server ? '' : server
  }

  // ---- Events ----

  /** `handoff.incoming`, from the server that sent it (absent: the primary). */
  incoming(data: unknown, server?: string): void {
    const read = readOffer(data)
    if (!read) return
    if ('unreadable' in read) {
      // Not stored, not acknowledged: the server keeps it for the member's other device. One trace per id.
      if (!this.#traced.has(read.unreadable)) {
        this.#traced.add(read.unreadable)
        this.#deps.unreadable(read.unreadable)
      }
      return
    }
    const offer = read.offer
    const via = this.#key(server)
    void this.#run(async () => {
      const known = this.#entries.find((entry) => entry.id === offer.id && viaOf(entry) === via)
      if (known) {
        // Rule 2: acknowledge again, show nothing.
        this.#acknowledge(known)
        return
      }
      const sameId = this.#entries.find((entry) => entry.id === offer.id)
      if (sameId && !sameGroup(sameId, { senderId: offer.from.id, clientId: offer.clientId })) {
        // Another server's handoff under the same id (ids are 128 random bits per server: not in practice). Its inbox
        // id would collide, so it is not taken — the server keeps it for the member's other device.
        const key = teammateIntakeId(offer.id) ?? 'teammate:(unreadable)'
        if (!this.#traced.has(key)) {
          this.#traced.add(key)
          this.#deps.unreadable(key)
        }
        return
      }
      if (!this.#deps.hasRoom()) {
        // Rule 7: kept in memory only, not stored and not acknowledged.
        this.#memory.set(`${via}\u0000${offer.id}`, { offer, via })
        return
      }
      await this.#store(offer, via)
    })
  }

  /**
   * A server's connection is (back) up (absent: the primary): rule 3 and rule 5 (no `handoff.received`) for the
   * entries that server offered, then what memory and the store hold.
   */
  connected(server?: string): void {
    const via = this.#key(server)
    void this.#run(() => {
      const current = this.#deps.team.membership()
      const address = this.#address(via)
      if (!address) return
      const mine = (entry: IncomingEntry): boolean => entry.state === 'stored' && viaOf(entry) === via && sameStamp(entry.membership, current)
      if (this.#deps.team.available(address, 'handoff.received')) {
        for (const entry of this.#entries) if (mine(entry)) this.#acknowledge(entry)
        return
      }
      if (!this.#deps.team.linkUp(address)) return
      // Rule 5: that server no longer offers the acknowledgement — one per group is shown.
      for (const entry of this.#entries.filter(mine)) this.#showOrDuplicate(entry)
    })
    void this.tick()
  }

  /** A server's connection ended (absent: every one): offers kept in memory for it are dropped; it offers them again. */
  disconnected(server?: string): void {
    if (server === undefined) {
      this.#memory.clear()
      return
    }
    const via = this.#key(server)
    for (const [key, held] of this.#memory) if (held.via === via) this.#memory.delete(key)
  }

  /**
   * A secondary unlisted for 30 days (design D14): its entries whose acknowledgement was never answered are shown,
   * marked as possibly delivered elsewhere — one per group, as at a discard.
   */
  settleServer(server: string): Promise<void> {
    const via = this.#key(server)
    return this.#run(() => this.#showOrphans((entry) => entry.state === 'stored' && viaOf(entry) === via))
  }

  /**
   * The credential was discarded (rule 6, as changed upstream): stored entries whose acknowledgement was never
   * answered are shown, marked as possibly delivered to the member's other device too. `acked` ones are kept.
   */
  credentialDiscarded(): void {
    this.#memory.clear()
    void this.#run(() => this.#sweepOtherMembership())
    void this.tick()
  }

  /** The membership may have changed (a discard not observed): the same rule for entries of another membership. */
  membershipChanged(): void {
    void this.#run(() => this.#sweepOtherMembership())
    void this.tick()
  }

  #sweepOtherMembership(): void {
    const current = this.#deps.team.membership()
    this.#showOrphans((entry) => entry.state === 'stored' && !sameStamp(entry.membership, current))
  }

  /**
   * Rule 6 per group: the earliest stored orphan of a group none of whose offers is acknowledged `{}` or shown becomes
   * `acked`, marked as possibly delivered elsewhere; every other orphan of its group becomes a duplicate.
   */
  #showOrphans(orphan: (entry: IncomingEntry) => boolean): void {
    if (!this.#entries.some(orphan)) return
    const next = [...this.#entries]
    for (let i = 0; i < next.length; i++) {
      const entry = next[i]
      if (!orphan(entry)) continue
      const groupTaken = next.some((other, j) => j !== i && sameGroup(other, entry) && taken(other))
      next[i] = groupTaken ? this.#stripped(entry, 'duplicate') : { ...entry, state: 'acked', possiblyElsewhere: true }
    }
    this.#save(next)
  }

  /** Delivers every `acked` entry while the inbox has room, stores and acknowledges what memory holds, prunes. */
  tick(): Promise<void> {
    return this.#run(async () => {
      for (const entry of this.#entries.filter((e) => e.state === 'acked')) {
        if (!this.#deps.hasRoom()) break
        await this.#deliver(entry)
      }
      for (const [key, { offer, via }] of [...this.#memory]) {
        if (!this.#deps.hasRoom()) break
        const address = this.#address(via)
        if (!address || !this.#deps.team.linkUp(address)) continue
        this.#memory.delete(key)
        if (!this.#entries.some((entry) => entry.id === offer.id && viaOf(entry) === via)) await this.#store(offer, via)
      }
      this.#prune()
    })
  }

  // ---- Steps ----

  /** Rule 1: written first (the file, then memory), then acknowledged on the server that offered it. */
  async #store(offer: Offer, via: string): Promise<void> {
    const membership = this.#deps.team.membership()
    const address = this.#address(via)
    if (!membership || !address) return
    const entry: IncomingEntry = {
      id: offer.id,
      state: 'stored',
      membership: { ...membership },
      ...(via !== '' ? { via } : {}),
      senderId: offer.from.id,
      ...(offer.clientId ? { clientId: offer.clientId } : {}),
      expiresAt: offer.expiresAt,
      from: offer.from,
      team: this.#deps.team.teamName(),
      title: offer.title,
      body: offer.body,
      sentAt: offer.sentAt,
      ...(offer.fromAgent ? { fromAgent: true as const } : {}),
      ...(offer.agentName !== undefined ? { agentName: offer.agentName } : {}),
      ...(offer.agentId !== undefined ? { agentId: offer.agentId } : {}),
    }
    this.#save([...this.#entries, entry])
    if (this.#deps.team.available(address, 'handoff.received')) {
      this.#acknowledge(entry)
      return
    }
    // Not connected now: acknowledged after reconnecting (rule 3).
    if (!this.#deps.team.linkUp(address)) return
    // Rule 5: a server that does not offer the acknowledgement leaves spekterm's copy the only one (one per group).
    await this.#showOrDuplicate(entry)
  }

  /** At most one acknowledgement per handoff in flight, on its own server. Its answer is applied through the queue. */
  #acknowledge(entry: IncomingEntry): void {
    const via = viaOf(entry)
    const address = this.#address(via)
    const key = `${via}\u0000${entry.id}`
    if (!address || this.#inflight.has(key)) return
    if (!this.#deps.team.available(address, 'handoff.received')) return
    this.#inflight.add(key)
    const id = entry.id
    const updatable = this.#deps.team.available(address, 'handoff.update')
    void this.#deps.team
      .requestOn(address, 'handoff.received', { id })
      .then(
        (answer) => this.#run(() => this.#answered(id, via, answer, updatable)),
        () => undefined, // the connection ended: acknowledged again after reconnecting (rule 3)
      )
      .finally(() => this.#inflight.delete(key))
  }

  async #answered(id: string, via: string, answer: Answer, updatable: boolean): Promise<void> {
    const entry = this.#entries.find((e) => e.id === id && viaOf(e) === via)
    if (!entry) return
    if (answer.ok) {
      // `{}` for an entry not waiting for one changes nothing.
      if (entry.state !== 'stored') return
      if (this.#groupTaken(entry)) {
        // Another offer of this handoff was acknowledged or shown first: this one stays hidden (design D8).
        this.#strip(entry, 'duplicate')
        return
      }
      const deviceId = this.#deps.team.deviceId?.() ?? null
      const acked = this.#acked(entry, deviceId ? { at: this.#now(), deviceId } : undefined, updatable)
      if (this.#deps.hasRoom()) await this.#deliver(acked)
      return
    }
    switch (answer.e.code) {
      case 'HANDOFF_DELIVERED_ELSEWHERE':
      case 'HANDOFF_EXPIRED':
        // Rule 4: removed without having been shown; the id is kept to recognise a repeat.
        if (entry.state === 'stored') this.#strip(entry, 'gone')
        return
      case 'HANDOFF_UNKNOWN':
        // Rule 5: spekterm's copy is the only one left — unless another offer of the handoff is already taken.
        if (entry.state === 'stored') await this.#showOrDuplicate(entry)
        return
      default:
        // Left stored: acknowledged again at the next connection.
        return
    }
  }

  #groupTaken(entry: IncomingEntry): boolean {
    return this.#entries.some((other) => other !== entry && sameGroup(other, entry) && taken(other))
  }

  /** Rule 5 per group: shown, unless another offer of the handoff is taken — then a duplicate. */
  async #showOrDuplicate(entry: IncomingEntry): Promise<void> {
    if (this.#groupTaken(entry)) {
      this.#strip(entry, 'duplicate')
      return
    }
    const acked = this.#acked(entry)
    if (this.#deps.hasRoom()) await this.#deliver(acked)
  }

  #acked(entry: IncomingEntry, answered?: IncomingEntry['answered'], updatable?: boolean): IncomingEntry {
    const acked: IncomingEntry = { ...entry, state: 'acked', ...(answered ? { answered } : {}), ...(answered && updatable ? { updatable: true as const } : {}) }
    this.#save(this.#entries.map((e) => (e === entry ? acked : e)))
    return acked
  }

  /** Into the inbox, built from the stored entry only. */
  async #deliver(entry: IncomingEntry): Promise<void> {
    if (entry.state !== 'acked' || !entry.from || entry.title === undefined || entry.body === undefined) return
    const id = teammateIntakeId(entry.id)
    if (!id) return
    // An agent's handoff (`agent-sent-handoff` D2): the agent's name, or none — never `from`, which is the member.
    const actor = entry.fromAgent ? (entry.agentName ?? '') : entry.from.displayName
    const contents = JSON.stringify({ id, title: entry.title, body: entry.body, actor })
    const provenance: DeliveryProvenance = {
      origin: { kind: TEAMMATE_ORIGIN_KIND, id: entry.from.handle, label: entry.team ?? '' },
      handoffBodyLimit: true,
      ...(entry.possiblyElsewhere ? { possiblyElsewhere: true } : {}),
      ...(entry.fromAgent ? { fromAgent: true } : {}),
    }
    let outcome: DeliverOutcome
    try {
      outcome = await this.#deps.deliver(contents, provenance)
    } catch (error) {
      console.error(`[team] could not deliver a teammate's handoff: ${String(error)}`)
      return
    }
    if (outcome.ok || (outcome.code === 'DUPLICATE' && !outcome.notify)) {
      this.#strip(entry, 'shown')
      return
    }
    if (outcome.code === 'CAPACITY') return
    // A permanent refusal: its trace in the inbox is the visible outcome, and the entry must not loop.
    if (outcome.code && isPermanentRejection({ code: outcome.code, notify: outcome.notify })) this.#strip(entry, 'shown')
  }

  /** Keeps the id, state, server and group only (never the content). */
  #strip(entry: IncomingEntry, state: 'shown' | 'gone' | 'duplicate'): void {
    const kept = this.#stripped(entry, state)
    this.#save(this.#entries.map((e) => (e === entry ? kept : e)))
  }

  #stripped(entry: IncomingEntry, state: 'shown' | 'gone' | 'duplicate'): IncomingEntry {
    return {
      id: entry.id,
      state,
      membership: entry.membership,
      ...(entry.via ? { via: entry.via } : {}),
      ...(entry.senderId ? { senderId: entry.senderId } : {}),
      ...(entry.clientId ? { clientId: entry.clientId } : {}),
      expiresAt: entry.expiresAt,
      ...(entry.answered && state === 'shown' ? { answered: entry.answered } : {}),
      ...(entry.updatable && state === 'shown' ? { updatable: true as const } : {}),
    }
  }

  #prune(): void {
    const now = this.#now()
    const keepUntil = (e: IncomingEntry): number =>
      Math.max(e.expiresAt + PRUNE_AFTER_MS, e.answered ? e.answered.at + ANSWERED_KEEP_MS : 0)
    const kept = this.#entries.filter((e) => !((e.state === 'shown' || e.state === 'gone' || e.state === 'duplicate') && now > keepUntil(e)))
    if (kept.length !== this.#entries.length) this.#save(kept)
  }

  // ---- The store ----

  #run<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = this.#queue.then(fn, fn)
    this.#queue = next.catch((error: unknown) => console.error(`[team] receiving failed: ${String(error)}`))
    return next
  }

  /** Whole-file, synchronous: the file, then memory. */
  #save(entries: IncomingEntry[] = this.#entries): void {
    fs.mkdirSync(path.dirname(this.#deps.file), { recursive: true })
    const tmp = `${this.#deps.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify({ version: INCOMING_FILE_VERSION, entries }, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, this.#deps.file)
    this.#entries = entries
  }

  #load(): void {
    let text: string
    try {
      text = fs.readFileSync(this.#deps.file, 'utf8')
    } catch {
      return
    }
    const entries = parseIncoming(text)
    if (entries === null) {
      // A damaged store is set aside; its handoffs are offered again by the server where it still holds them.
      try {
        fs.renameSync(this.#deps.file, `${this.#deps.file}.damaged-${this.#now()}`)
      } catch {
        // Replaced by the next write.
      }
      return
    }
    this.#entries = entries
  }
}

const STATES: ReadonlySet<string> = new Set(['stored', 'acked', 'shown', 'gone', 'duplicate'])

function readAnswered(value: unknown): { answered: { at: number; deviceId: string } } | null {
  if (typeof value !== 'object' || value === null) return null
  const a = value as Record<string, unknown>
  return typeof a.at === 'number' && typeof a.deviceId === 'string' ? { answered: { at: a.at, deviceId: a.deviceId } } : null
}

/** Field by field; `null` for a file that is not this shape. An unreadable entry is dropped. */
export function parseIncoming(text: string): IncomingEntry[] | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const file = raw as Record<string, unknown>
  if (file.version !== INCOMING_FILE_VERSION || !Array.isArray(file.entries)) return null
  const out: IncomingEntry[] = []
  for (const value of file.entries) {
    if (typeof value !== 'object' || value === null) continue
    const e = value as Record<string, unknown>
    const m = e.membership as Record<string, unknown> | undefined
    if (typeof e.id !== 'string' || !SERVER_ID.test(e.id) || typeof e.state !== 'string' || !STATES.has(e.state)) continue
    if (!m || typeof m.server !== 'string' || typeof m.memberId !== 'string' || typeof e.expiresAt !== 'number') continue
    const f = e.from as Record<string, unknown> | undefined
    const from =
      f && typeof f.id === 'string' && typeof f.handle === 'string' && HANDLE.test(f.handle) && typeof f.displayName === 'string'
        ? { id: f.id, handle: f.handle, displayName: f.displayName }
        : undefined
    const entry: IncomingEntry = {
      id: e.id,
      state: e.state as IncomingState,
      membership: { server: m.server, memberId: m.memberId },
      ...(typeof e.via === 'string' && e.via !== '' ? { via: e.via } : {}),
      ...(typeof e.senderId === 'string' ? { senderId: e.senderId } : {}),
      ...(typeof e.clientId === 'string' ? { clientId: e.clientId } : {}),
      ...(e.updatable === true ? { updatable: true as const } : {}),
      expiresAt: e.expiresAt,
      ...(from ? { from } : {}),
      ...(typeof e.team === 'string' ? { team: normalizeAuthored(e.team) } : {}),
      ...(typeof e.title === 'string' ? { title: e.title } : {}),
      ...(typeof e.body === 'string' ? { body: e.body } : {}),
      ...(typeof e.sentAt === 'number' ? { sentAt: e.sentAt } : {}),
      ...(e.possiblyElsewhere === true ? { possiblyElsewhere: true as const } : {}),
      ...(e.fromAgent === true ? { fromAgent: true as const } : {}),
      ...(typeof e.agentName === 'string' ? { agentName: normalizeAuthored(e.agentName) } : {}),
      ...(typeof e.agentId === 'string' && SERVER_ID.test(e.agentId) ? { agentId: e.agentId } : {}),
      ...(readAnswered(e.answered) ?? {}),
    }
    // An entry that still has to enter the inbox needs its content; one without it cannot.
    if ((entry.state === 'stored' || entry.state === 'acked') && (!entry.from || entry.title === undefined || entry.body === undefined)) continue
    out.push(entry)
  }
  return out
}
