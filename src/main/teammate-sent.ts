import fs from 'node:fs'
import path from 'node:path'

import type { Answer } from './team-connection'
import type { MembershipStamp } from './teammate-outbox'

/**
 * The Sent list (`teammate-handoff-return`, design D1–D6): the handoffs this member sent to teammates, as the team
 * server reports them (spekterm-server protocol §5 `handoff.sync`, §10 `handoff.status`, §12 sending rules).
 *
 * ## One write per page
 *
 * A page's records and the cursor they raise go to disk in one synchronous whole-file write, so a record is durable no
 * later than its sequence number (rule 2). Every mutation is synchronous over the current memory; only the paging loop
 * awaits, and it applies each answer through those mutations. `recordSend` is therefore complete when it returns,
 * which is what lets the outbox remove its item afterwards without a window that loses the title.
 *
 * ## A reset (rule 3)
 *
 * A server restored from an older backup numbers from an older counter: while a reset is in progress, a record
 * replaces the stored one whatever its `seq`, and the cursor is set, not raised. The flag is on disk, so an interrupted
 * reset is finished by a sync from 0 whose answers do not say `reset`.
 *
 * ## Notifications (rule 5)
 *
 * Only on the device that sent the handoff, only for a change the stored copy did not have, never during a reset. A
 * record of this device's own with no stored copy notifies only when its `clientId` is a send still waiting for its
 * answer; any other such record comes from before this list existed, and notifying would replay old results.
 */

export const SENT_FILE_VERSION = 1

/** Records are kept this long after their last change (the server's own period, protocol §8). */
export const SENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000

/** Backoff after `INTERNAL`: 5 s doubling, capped at 5 minutes (the outbox's). */
const BACKOFF_BASE_MS = 5_000
const BACKOFF_CAP_MS = 5 * 60_000

export type SentStatus = 'pending' | 'delivered' | 'taken' | 'declined' | 'done' | 'expired'

const STATUSES: ReadonlySet<string> = new Set(['pending', 'delivered', 'taken', 'declined', 'done', 'expired'])

/** The statuses that end a handoff for its sender; the sending device is notified of them. */
const NOTIFIED: ReadonlySet<SentStatus> = new Set(['done', 'declined', 'expired'])

export interface SentRecord {
  membership: MembershipStamp
  /** The secondary whose record this is (`team-servers`); absent for the primary. A `seq` means nothing elsewhere. */
  via?: string
  id: string
  clientId: string
  seq: number
  to: { id?: string; handle: string; displayName: string; removed: boolean }
  sentFrom: string
  status: SentStatus
  sentAt: number
  expiresAt: number
  changedAt?: number
  deliveredAt?: number
  reports?: number
  /** The decline reason or the latest report: written by the teammate or their agent (third-party text). */
  text?: string
  /** Only for handoffs this device sent: the title as confirmed. */
  title?: string
  /** Only for handoffs this device sent: the session whose agent wrote it. */
  sourceSessionId?: string
  /** A reset of the server's list did not include it. */
  unknownToServer?: true
}

interface Cursor {
  membership: MembershipStamp
  /** The secondary this cursor follows; absent for the primary (design D9: one cursor and reset state per server). */
  via?: string
  lastSeq: number
  resetInProgress?: true
}

/** What the renderer gets: no `clientId`, no `sentFrom`, no stamp. */
export interface SentView {
  id: string
  to: { handle: string; displayName: string; removed: boolean }
  status: SentStatus
  sentAt: number
  changedAt: number
  title?: string
  text?: string
  reports?: number
  unknownToServer?: true
}

/** A sending session's view of one of its teammate handoffs (its relations file). No text, no display name. */
export interface TeammateHandoffView {
  to: string
  title: string
  status: SentStatus
  changedAt: string
  recipientLeft?: true
}

/** One ended handoff to tell the user about. */
export interface SentNotice {
  id: string
  status: 'done' | 'declined' | 'expired'
  title?: string
  recipientName: string
  text?: string
}

export interface SentTeamPort {
  membership(): MembershipStamp | null
  /** This device's id (`team.json`'s `membership.device.id`). */
  deviceId(): string | null
  operations(): string[]
  /** Whether that server's connection is authenticated and offers `m` (`team-servers`). */
  available(server: string, m: string): boolean
  requestOn(server: string, m: string, p: Record<string, unknown>): Promise<Answer>
}

export interface TeammateSentDeps {
  /** `<userData>/team-sent.json`. */
  file: string
  team: SentTeamPort
  /** The store changed: the inbox re-lists, relations files are rewritten. */
  onChange: () => void
  /** An ended handoff the sending device should be told about. */
  notify: (notice: SentNotice) => void
  /** Whether a `clientId` is a send of this device still in the outgoing store (waiting for its answer). */
  pendingSend: (clientId: string) => boolean
  now?: () => number
  /** Tests: the retry timer. */
  setTimer?: (fn: () => void, ms: number) => void
}

/** What `TeammateOutbox` knows when the server answers a send. */
export interface SendRecord {
  membership: MembershipStamp
  /** The secondary that answered (`team-servers`); absent for the primary. */
  via?: string
  clientId: string
  handoffId: string
  /** The answer's `handoff.seq` (0 for a server that does not send it). */
  seq: number
  status: string
  sentAt: number
  expiresAt: number
  to: { id?: string; handle: string; displayName: string }
  title: string
  sourceSessionId: string
}

function sameStamp(a: MembershipStamp, b: MembershipStamp | null): boolean {
  return b !== null && a.server === b.server && a.memberId === b.memberId
}

function str(value: unknown): value is string {
  return typeof value === 'string'
}

function viaOf(value: { via?: string }): string {
  return value.via ?? ''
}

/** How far a handoff got, for merging its copies on several servers (design D9): a pending copy may still arrive. */
const RANK: Record<SentStatus, number> = { expired: 0, pending: 1, delivered: 2, taken: 3, done: 4, declined: 4 }

/** The copy whose status the merged row shows: the most advanced, the later change winning a tie. */
function representative(copies: SentRecord[]): SentRecord {
  return copies.reduce((best, r) => {
    const a = RANK[r.status]
    const b = RANK[best.status]
    if (a !== b) return a > b ? r : best
    return (r.changedAt ?? r.sentAt) > (best.changedAt ?? best.sentAt) ? r : best
  })
}

/** The copy whose id names the merged row: the one sent first, then the primary's (stable as copies advance). */
function firstSent(copies: SentRecord[]): SentRecord {
  return copies.reduce((first, r) =>
    r.sentAt < first.sentAt || (r.sentAt === first.sentAt && r.via === undefined && first.via !== undefined) ? r : first,
  )
}

/** The records of one membership grouped by `clientId` (design D9), in first-seen order. */
function groups(records: SentRecord[], current: MembershipStamp | null): SentRecord[][] {
  const out = new Map<string, SentRecord[]>()
  for (const record of records) {
    if (!sameStamp(record.membership, current)) continue
    const list = out.get(record.clientId) ?? []
    list.push(record)
    out.set(record.clientId, list)
  }
  return [...out.values()]
}

function num(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/** A StatusRecord from the server, field by field. `null`: unreadable (skipped). */
export function readStatusRecord(data: unknown, membership: MembershipStamp, via?: string): SentRecord | null {
  if (typeof data !== 'object' || data === null) return null
  const d = data as Record<string, unknown>
  const to = d.to as Record<string, unknown> | undefined
  if (!num(d.seq) || !str(d.id) || !str(d.clientId) || !str(d.sentFrom)) return null
  if (!str(d.status) || !STATUSES.has(d.status)) return null
  if (!to || !str(to.handle) || !str(to.displayName)) return null
  if (!num(d.sentAt) || !num(d.expiresAt)) return null
  const payload = d.payload as Record<string, unknown> | undefined
  const text = payload && payload.enc === 'none' && str(payload.text) && payload.text !== '' ? payload.text : undefined
  return {
    membership,
    ...(via ? { via } : {}),
    id: d.id,
    clientId: d.clientId,
    seq: d.seq,
    to: { ...(str(to.id) ? { id: to.id } : {}), handle: to.handle, displayName: to.displayName, removed: to.removed === true },
    sentFrom: d.sentFrom,
    status: d.status as SentStatus,
    sentAt: d.sentAt,
    expiresAt: d.expiresAt,
    ...(num(d.changedAt) ? { changedAt: d.changedAt } : {}),
    ...(num(d.deliveredAt) ? { deliveredAt: d.deliveredAt } : {}),
    ...(num(d.reports) ? { reports: d.reports } : {}),
    ...(text !== undefined ? { text } : {}),
  }
}

export class TeammateSent {
  readonly #deps: TeammateSentDeps
  #records: SentRecord[] = []
  #cursors: Cursor[] = []
  #loadIssue: 'damaged' | null = null
  /** Per server key (`""` is the primary): one sync run at a time, a call during a run reruns. */
  #syncing = new Set<string>()
  #again = new Set<string>()
  #retries = 0
  #retryPending = new Set<string>()

  constructor(deps: TeammateSentDeps) {
    this.#deps = deps
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)()
  }

  // ---- Lifecycle ----

  start(): void {
    this.#load()
    this.#prune()
  }

  /**
   * A server's connection authenticated (after every `hello` and `join`): sync that server from its own cursor
   * (rule 1, per server). Absent: the primary.
   */
  connected(server?: string): void {
    void this.sync(server)
  }

  #key(server: string | undefined): string {
    return server === undefined || server === this.#deps.team.membership()?.server ? '' : server
  }

  #address(via: string): string | null {
    return via === '' ? (this.#deps.team.membership()?.server ?? null) : via
  }

  loadIssue(): 'damaged' | null {
    return this.#loadIssue
  }

  /** Whether the server offers the Sent list. */
  supported(): boolean {
    return this.#deps.team.operations().includes('handoff.sync')
  }

  // ---- Views ----

  /** One row per handoff: the copies of one `clientId` on several servers merged (design D9). */
  list(): SentView[] {
    const current = this.#deps.team.membership()
    return groups(this.#records, current)
      .map((copies) => {
        const record = representative(copies)
        const title = copies.find((c) => c.title !== undefined)?.title
        return {
          id: firstSent(copies).id,
          to: { handle: record.to.handle, displayName: record.to.displayName, removed: record.to.removed },
          status: record.status,
          sentAt: firstSent(copies).sentAt,
          changedAt: record.changedAt ?? record.sentAt,
          ...(title !== undefined ? { title } : {}),
          ...(record.text !== undefined ? { text: record.text } : {}),
          ...(record.reports !== undefined ? { reports: record.reports } : {}),
          ...(record.unknownToServer ? { unknownToServer: true as const } : {}),
        }
      })
      .sort((a, b) => b.changedAt - a.changedAt)
  }

  /** The current membership's handoffs by the session that sent them (relations files, design D6). */
  bySession(): Map<string, TeammateHandoffView[]> {
    const current = this.#deps.team.membership()
    const out = new Map<string, TeammateHandoffView[]>()
    for (const copies of groups(this.#records, current)) {
      const local = copies.find((c) => c.sourceSessionId !== undefined && c.title !== undefined)
      if (!local?.sourceSessionId || local.title === undefined) continue
      const record = representative(copies)
      const views = out.get(local.sourceSessionId) ?? []
      views.push({
        to: record.to.handle,
        title: local.title,
        status: record.status,
        changedAt: new Date(record.changedAt ?? record.sentAt).toISOString(),
        ...(record.to.removed ? { recipientLeft: true as const } : {}),
      })
      out.set(local.sourceSessionId, views)
    }
    return out
  }

  /** Tests and diagnostics: a server's cursor (absent: the primary's). */
  cursor(server?: string): { lastSeq: number; resetInProgress: boolean } | null {
    const current = this.#deps.team.membership()
    const via = this.#key(server)
    const cursor = current ? this.#cursors.find((c) => sameStamp(c.membership, current) && viaOf(c) === via) : undefined
    return cursor ? { lastSeq: cursor.lastSeq, resetInProgress: cursor.resetInProgress === true } : null
  }

  // ---- This device's sends (design D3) ----

  /**
   * The server answered a send. **Synchronous**: when it returns, the record with its title is on disk, so the
   * outbox may then remove its item. Never moves the sync cursor (protocol §5: other handoffs may have changed).
   */
  recordSend(send: SendRecord): void {
    const status: SentStatus = STATUSES.has(send.status) ? (send.status as SentStatus) : 'pending'
    const deviceId = this.#deps.team.deviceId() ?? ''
    const via = send.via ?? ''
    const existing = this.#find(send.membership, via, send.handoffId, send.clientId)
    if (existing && existing.seq >= send.seq && existing.seq > 0) {
      // A status record came first: it is newer or the same. Only the local fields are added.
      this.#write(
        this.#records.map((r) => (r === existing ? { ...r, title: send.title, sourceSessionId: send.sourceSessionId } : r)),
        this.#cursors,
      )
      return
    }
    const record: SentRecord = {
      membership: send.membership,
      ...(via !== '' ? { via } : {}),
      id: send.handoffId,
      clientId: send.clientId,
      seq: send.seq,
      to: { ...(send.to.id ? { id: send.to.id } : {}), handle: send.to.handle, displayName: send.to.displayName, removed: false },
      sentFrom: deviceId,
      status,
      sentAt: send.sentAt,
      expiresAt: send.expiresAt,
      changedAt: this.#now(),
      title: send.title,
      sourceSessionId: send.sourceSessionId,
    }
    const after = existing ? this.#records.map((r) => (r === existing ? record : r)) : [...this.#records, record]
    const notice = this.#noticeFor(record, this.#records, after, { reset: false, pendingSend: true })
    this.#write(after, this.#cursors)
    if (notice) this.#deps.notify(notice)
  }

  // ---- Events ----

  /** A `handoff.status` event (only after a `more: false` answer), from the server that sent it (absent: primary). */
  status(data: unknown, server?: string): void {
    const current = this.#deps.team.membership()
    if (!current) return
    const via = this.#key(server)
    const record = readStatusRecord(data, current, via || undefined)
    if (!record) return
    const notices: SentNotice[] = []
    const records = this.#applyAll([record], current, via, false, notices)
    const cursor = this.#cursorOf(current, via)
    const cursors = this.#withCursor(current, via, { ...cursor, lastSeq: Math.max(cursor.lastSeq, record.seq) })
    this.#write(records, cursors)
    for (const notice of notices) this.#deps.notify(notice)
  }

  // ---- Sync (design D2) ----

  /**
   * Pages `handoff.sync` from a server's stored cursor until `more: false` (absent: the primary). One run per server
   * at a time; a call during a run reruns.
   */
  async sync(server?: string): Promise<void> {
    const via = this.#key(server)
    if (this.#syncing.has(via)) {
      this.#again.add(via)
      return
    }
    this.#syncing.add(via)
    try {
      do {
        this.#again.delete(via)
        await this.#syncOnce(via)
      } while (this.#again.has(via))
    } finally {
      this.#syncing.delete(via)
    }
  }

  async #syncOnce(via: string): Promise<void> {
    const stamp = this.#deps.team.membership()
    const address = this.#address(via)
    if (!stamp || !address || !this.#deps.team.available(address, 'handoff.sync')) return
    let resetting = this.#cursorOf(stamp, via).resetInProgress === true
    let after = resetting ? 0 : this.#cursorOf(stamp, via).lastSeq
    const seen = new Set<string>()
    for (;;) {
      let answer: Answer
      try {
        answer = await this.#deps.team.requestOn(address, 'handoff.sync', { after })
      } catch {
        // The connection ended (a timeout ends it too): the next `connected` syncs again.
        return
      }
      if (!sameStamp(stamp, this.#deps.team.membership())) return
      if (!answer.ok) {
        if (answer.e.code === 'INTERNAL') this.#scheduleRetry(via)
        return
      }
      this.#retries = 0
      const r = (answer.r ?? {}) as Record<string, unknown>
      const page = (Array.isArray(r.records) ? r.records : [])
        .map((entry) => readStatusRecord(entry, stamp, via || undefined))
        .filter((entry): entry is SentRecord => entry !== null)
      if (r.reset === true) resetting = true
      const more = r.more === true
      const notices: SentNotice[] = []
      let records = this.#applyAll(page, stamp, via, resetting, notices)
      for (const record of page) seen.add(record.id)
      const cursor = this.#cursorOf(stamp, via)
      const last = page.length > 0 ? page[page.length - 1].seq : after
      const at = via !== '' ? { via } : {}
      let next: Cursor
      if (resetting) {
        next = { membership: stamp, ...at, lastSeq: last, resetInProgress: true }
        if (!more) {
          // The reset is finished: what this server no longer has is marked, and the flag is cleared.
          records = records.map((record) =>
            sameStamp(record.membership, stamp) && viaOf(record) === via && !seen.has(record.id) && record.seq > 0
              ? { ...record, unknownToServer: true as const }
              : record,
          )
          next = { membership: stamp, ...at, lastSeq: last }
        }
      } else {
        next = { membership: stamp, ...at, lastSeq: Math.max(cursor.lastSeq, last) }
      }
      this.#write(records, this.#withCursor(stamp, via, next))
      for (const notice of notices) this.#deps.notify(notice)
      if (!more) return
      after = last
    }
  }

  #scheduleRetry(via: string): void {
    if (this.#retryPending.has(via)) return
    this.#retries++
    const delay = Math.min(BACKOFF_BASE_MS * 2 ** (this.#retries - 1), BACKOFF_CAP_MS)
    this.#retryPending.add(via)
    const timer = this.#deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms).unref())
    timer(() => {
      this.#retryPending.delete(via)
      void this.sync(this.#address(via) ?? undefined)
    }, delay)
  }

  // ---- Applying records ----

  #find(membership: MembershipStamp, via: string, id: string, clientId: string): SentRecord | undefined {
    const mine = (r: SentRecord): boolean => sameStamp(r.membership, membership) && viaOf(r) === via
    return this.#records.find((r) => mine(r) && r.id === id) ?? this.#records.find((r) => mine(r) && r.clientId === clientId)
  }

  /** Applies one server's records to a copy of the list; pushes the notices they raise. */
  #applyAll(incoming: SentRecord[], stamp: MembershipStamp, via: string, reset: boolean, notices: SentNotice[]): SentRecord[] {
    let records = this.#records
    const mine = (r: SentRecord): boolean => sameStamp(r.membership, stamp) && viaOf(r) === via
    for (const record of incoming) {
      const existing = records.find((r) => mine(r) && r.id === record.id) ?? records.find((r) => mine(r) && r.clientId === record.clientId)
      // Outside a reset a record replaces only a lower `seq` (rule 2); during one, whatever its `seq` (rule 3).
      if (existing && !reset && record.seq <= existing.seq) continue
      const merged: SentRecord = {
        ...record,
        ...(existing?.title !== undefined ? { title: existing.title } : {}),
        ...(existing?.sourceSessionId !== undefined ? { sourceSessionId: existing.sourceSessionId } : {}),
      }
      const after = existing ? records.map((r) => (r === existing ? merged : r)) : [...records, merged]
      const notice = this.#noticeFor(merged, records, after, { reset, pendingSend: this.#deps.pendingSend(record.clientId) })
      if (notice) notices.push(notice)
      records = after
    }
    return records
  }

  /**
   * Whether a record raises a notification. **The handoff is the merged row of its `clientId`** (design D9): its status
   * and report count before and after the record are those of the most advanced copy, so a copy on another server that
   * advances less notifies nothing, and a newer report on the row notifies again. Against one server, the row is the
   * record and this is the rule as it always was.
   */
  #noticeFor(record: SentRecord, before: SentRecord[], after: SentRecord[], context: { reset: boolean; pendingSend: boolean }): SentNotice | null {
    if (context.reset) return null
    const deviceId = this.#deps.team.deviceId()
    if (!deviceId || record.sentFrom !== deviceId) return null
    const group = (records: SentRecord[]): SentRecord[] =>
      records.filter((r) => sameStamp(r.membership, record.membership) && r.clientId === record.clientId)
    const now = group(after)
    if (now.length === 0) return null
    const row = representative(now)
    if (!NOTIFIED.has(row.status)) return null
    const earlier = group(before)
    if (earlier.length > 0) {
      const was = representative(earlier)
      if (was.status === row.status && (was.reports ?? 0) >= (row.reports ?? 0)) return null
    } else if (!context.pendingSend) {
      return null
    }
    const title = now.find((c) => c.title !== undefined)?.title
    return {
      id: firstSent(now).id,
      status: row.status as SentNotice['status'],
      ...(title !== undefined ? { title } : {}),
      recipientName: row.to.displayName,
      ...(row.text !== undefined ? { text: row.text } : {}),
    }
  }

  #cursorOf(stamp: MembershipStamp, via: string): Cursor {
    return (
      this.#cursors.find((c) => sameStamp(c.membership, stamp) && viaOf(c) === via) ??
      { membership: stamp, ...(via !== '' ? { via } : {}), lastSeq: 0 }
    )
  }

  #withCursor(stamp: MembershipStamp, via: string, next: Cursor): Cursor[] {
    return [...this.#cursors.filter((c) => !(sameStamp(c.membership, stamp) && viaOf(c) === via)), next]
  }

  #prune(): void {
    const cutoff = this.#now() - SENT_RETENTION_MS
    const kept = this.#records.filter((record) => (record.changedAt ?? record.sentAt) > cutoff)
    if (kept.length !== this.#records.length) this.#write(kept, this.#cursors)
  }

  // ---- The store ----

  /** Whole-file, synchronous: the file, then memory. A write that throws leaves memory as it was. */
  #write(records: SentRecord[], cursors: Cursor[]): void {
    fs.mkdirSync(path.dirname(this.#deps.file), { recursive: true })
    const tmp = `${this.#deps.file}.${process.pid}.tmp`
    fs.writeFileSync(tmp, `${JSON.stringify({ version: SENT_FILE_VERSION, cursors, records }, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, this.#deps.file)
    this.#records = records
    this.#cursors = cursors
    this.#deps.onChange()
  }

  #load(): void {
    let text: string
    try {
      text = fs.readFileSync(this.#deps.file, 'utf8')
    } catch {
      return
    }
    const parsed = parseSent(text)
    if (parsed === null) {
      try {
        fs.renameSync(this.#deps.file, `${this.#deps.file}.damaged-${this.#now()}`)
      } catch {
        // Left in place: the next write replaces it.
      }
      this.#loadIssue = 'damaged'
      return
    }
    this.#records = parsed.records
    this.#cursors = parsed.cursors
  }
}

function readStamp(value: unknown): MembershipStamp | null {
  if (typeof value !== 'object' || value === null) return null
  const m = value as Record<string, unknown>
  return str(m.server) && str(m.memberId) ? { server: m.server, memberId: m.memberId } : null
}

/** Field by field. `null`: not this file's shape (damaged, or a newer version). An unreadable entry is dropped. */
export function parseSent(text: string): { records: SentRecord[]; cursors: Cursor[] } | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const file = raw as Record<string, unknown>
  if (file.version !== SENT_FILE_VERSION || !Array.isArray(file.records) || !Array.isArray(file.cursors)) return null
  const cursors: Cursor[] = []
  for (const entry of file.cursors) {
    if (typeof entry !== 'object' || entry === null) continue
    const e = entry as Record<string, unknown>
    const membership = readStamp(e.membership)
    if (!membership || !num(e.lastSeq)) continue
    cursors.push({
      membership,
      ...(str(e.via) && e.via !== '' ? { via: e.via } : {}),
      lastSeq: e.lastSeq,
      ...(e.resetInProgress === true ? { resetInProgress: true as const } : {}),
    })
  }
  const records: SentRecord[] = []
  for (const entry of file.records) {
    if (typeof entry !== 'object' || entry === null) continue
    const e = entry as Record<string, unknown>
    const membership = readStamp(e.membership)
    if (!membership) continue
    const base = readStatusRecord(
      { ...e, ...(str(e.text) ? { payload: { enc: 'none', text: e.text } } : {}) },
      membership,
      str(e.via) && e.via !== '' ? e.via : undefined,
    )
    if (!base) continue
    records.push({
      ...base,
      ...(str(e.title) ? { title: e.title } : {}),
      ...(str(e.sourceSessionId) ? { sourceSessionId: e.sourceSessionId } : {}),
      ...(e.unknownToServer === true ? { unknownToServer: true as const } : {}),
    })
  }
  return { records, cursors }
}
