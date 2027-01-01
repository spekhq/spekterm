import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import type { InjectionContribution } from './agent-injection'
import { LIVE_DIR_ENV, LIVE_GATE, writeLiveMod } from './agent-live-mod'

/**
 * The text an agent is writing, for a phone that watches the conversation (`phone-live-text`).
 *
 * The mod (`agent-live-mod.ts`) stores it in the session's place while the gate file exists; this keeps the gate,
 * reads the place and holds the current texts.
 *
 * ## The gate
 *
 * It exists while at least one device watches the conversation, and holds a token that is new every time it is
 * created. A new token makes the mod store its current text again, whole; a file with another token is a write that was
 * already under way when an earlier gate closed.
 *
 * **The gate is restored from the count at spawn.** A session that heals is spawned again under the same id while
 * its watches stand: nothing else would ever open it again, and the phone would silently get whole messages only.
 *
 * ## Reading
 *
 * A timer, no watcher: the place holds a few files, and a silent watcher is this repository's oldest trap. A file that
 * does not parse is being written. A file of another conversation is left: `/clear` is known here up to 400 ms after
 * the agent, and a background agent that inherited the mod writes here too. Removed files are remembered by name while
 * the gate is open, because an abandoned text is stored once more when its response finishes.
 */

const LOOK_MS = 50
const SWEEP_MS = 1000
/** How long a finished text waits for its entry before it is given up. */
export const ENTRY_WAIT_MS = 2000

export interface LiveText {
  readonly id: string
  readonly text: string
  readonly done: boolean
  readonly over: boolean
  readonly dropped: boolean
}

interface Held extends LiveText {
  /** The conversation that wrote it. */
  conversation: string
  overAt: number | null
  changedAt: number
}

interface Place {
  token: string
  timer: NodeJS.Timeout
  texts: Map<string, Held>
  removed: Set<string>
}

export interface AgentLiveDeps {
  /** `<userData>/agent-live`. */
  root: string
  /** Remote access and the event reports are both on; read at each spawn. */
  enabled: () => boolean
  /** The id of the conversation the session's agent is in **now** (not the one it was spawned with). */
  conversationOf: (sessionId: string) => string | null
  /** The session's agent is at work; only for a text whose writer stopped without saying so. */
  busy?: (sessionId: string) => boolean
  now?: () => number
}

interface Stored {
  gate: string
  session: string
  text: string
  done: boolean
  over: boolean
  dropped: boolean
}

function parseStored(raw: string): Stored | null {
  try {
    const value = JSON.parse(raw) as Partial<Stored> | null
    if (!value || typeof value !== 'object') return null
    if (typeof value.gate !== 'string' || typeof value.session !== 'string' || typeof value.text !== 'string') return null
    return {
      gate: value.gate,
      session: value.session,
      text: value.text,
      done: value.done === true,
      over: value.over === true,
      dropped: value.dropped === true,
    }
  } catch {
    return null
  }
}

export class AgentLive {
  readonly #deps: AgentLiveDeps
  readonly #modReady: boolean
  /** Watch key → session. One connection has at most one conversation watch. */
  readonly #watches = new Map<string, string>()
  readonly #open = new Map<string, Place>()
  readonly #listeners = new Map<string, Set<() => void>>()
  readonly #sweeps = new Map<string, NodeJS.Timeout>()

  /** Clears what an earlier run left and writes the mod. */
  constructor(deps: AgentLiveDeps) {
    this.#deps = deps
    try {
      fs.rmSync(path.join(deps.root, 'sessions'), { recursive: true, force: true })
    } catch {
      // Each place is emptied again before its gate opens.
    }
    this.#modReady = writeLiveMod(this.#modFolder())
  }

  #modFolder(): string {
    return path.join(this.#deps.root, 'mod')
  }

  #placeOf(sessionId: string): string {
    return path.join(this.#deps.root, 'sessions', sessionId)
  }

  /** The contribution for a spawn of `sessionId`, or `null` for an agent started as without this capability. */
  prepare(sessionId: string): InjectionContribution | null {
    this.#close(sessionId)
    if (!this.#modReady || !this.#deps.enabled()) return null
    const place = this.#placeOf(sessionId)
    try {
      fs.rmSync(place, { recursive: true, force: true })
      fs.mkdirSync(place, { recursive: true, mode: 0o700 })
    } catch {
      return null
    }
    if (this.#watched(sessionId)) this.#openGate(sessionId)
    return { settings: {}, flags: [['--plugin-dir', this.#modFolder()]], env: { [LIVE_DIR_ENV]: place } }
  }

  /** The session's process ended. Not called for a process another one already replaced. */
  ended(sessionId: string): void {
    this.#close(sessionId)
    this.#cancelSweep(sessionId)
    try {
      fs.rmSync(this.#placeOf(sessionId), { recursive: true, force: true })
    } catch {
      // Cleared at the next start.
    }
  }

  /** A device's conversation watch began (`sessionId`) or ended (`null`). */
  setWatch(key: string, sessionId: string | null): void {
    const before = this.#watches.get(key)
    if (before === (sessionId ?? undefined)) return
    if (sessionId === null) this.#watches.delete(key)
    else this.#watches.set(key, sessionId)
    if (before !== undefined && !this.#watched(before)) this.#closeAndSweep(before)
    if (sessionId !== null) this.#openGate(sessionId)
  }

  /** The texts being written or still waiting for their entry, in the order they began. */
  textsOf(sessionId: string): LiveText[] {
    return [...(this.#open.get(sessionId)?.texts.values() ?? [])]
  }

  /** Told after a look that changed a text. */
  subscribe(sessionId: string, listener: () => void): () => void {
    const set = this.#listeners.get(sessionId) ?? new Set()
    this.#listeners.set(sessionId, set)
    set.add(listener)
    return () => {
      set.delete(listener)
      if (set.size === 0 && this.#listeners.get(sessionId) === set) this.#listeners.delete(sessionId)
    }
  }

  dispose(): void {
    for (const sessionId of [...this.#open.keys()]) this.#close(sessionId)
    for (const sessionId of [...this.#sweeps.keys()]) this.#cancelSweep(sessionId)
  }

  #watched(sessionId: string): boolean {
    for (const watched of this.#watches.values()) if (watched === sessionId) return true
    return false
  }

  #openGate(sessionId: string): void {
    if (this.#open.has(sessionId)) return
    const place = this.#placeOf(sessionId)
    // No place: the session was started without the mod.
    if (!fs.existsSync(place)) return
    this.#cancelSweep(sessionId)
    this.#empty(place)
    const token = randomUUID()
    try {
      fs.writeFileSync(path.join(place, LIVE_GATE), token, 'utf8')
    } catch {
      return
    }
    const timer = setInterval(() => this.look(sessionId), LOOK_MS)
    timer.unref()
    this.#open.set(sessionId, { token, timer, texts: new Map(), removed: new Set() })
  }

  #close(sessionId: string): void {
    const open = this.#open.get(sessionId)
    if (!open) return
    clearInterval(open.timer)
    this.#open.delete(sessionId)
    const place = this.#placeOf(sessionId)
    fs.rmSync(path.join(place, LIVE_GATE), { force: true })
    this.#empty(place)
  }

  /** The mod sees a closed gate up to half a second later, and only once more text comes: sweep again. */
  #closeAndSweep(sessionId: string): void {
    if (!this.#open.has(sessionId)) return
    this.#close(sessionId)
    const timer = setTimeout(() => {
      this.#sweeps.delete(sessionId)
      this.#empty(this.#placeOf(sessionId))
    }, SWEEP_MS)
    timer.unref()
    this.#sweeps.set(sessionId, timer)
  }

  #cancelSweep(sessionId: string): void {
    clearTimeout(this.#sweeps.get(sessionId))
    this.#sweeps.delete(sessionId)
  }

  #empty(place: string): void {
    for (const name of this.#filesIn(place)) fs.rmSync(path.join(place, name), { force: true })
  }

  #filesIn(place: string): string[] {
    try {
      return fs.readdirSync(place).filter((name) => name.endsWith('.json')).sort()
    } catch {
      return []
    }
  }

  /** Reads the place now: on the timer, and right before a transcript update is handled. */
  look(sessionId: string): void {
    const open = this.#open.get(sessionId)
    if (!open) return
    const place = this.#placeOf(sessionId)
    const now = (this.#deps.now ?? Date.now)()
    let changed = false
    const names = this.#filesIn(place)
    const conversation = names.length > 0 || open.texts.size > 0 ? this.#deps.conversationOf(sessionId) : null
    for (const [id, text] of open.texts) {
      const waited = text.overAt !== null && now - text.overAt >= ENTRY_WAIT_MS
      // The mod was unloaded in the middle: nothing will mark this one.
      const abandoned = text.overAt === null && now - text.changedAt >= ENTRY_WAIT_MS && this.#deps.busy?.(sessionId) === false
      if (text.dropped || waited || abandoned || text.conversation !== conversation) {
        open.texts.delete(id)
        open.removed.add(`${id}.json`)
        changed = true
      }
    }
    for (const name of names) {
      const file = path.join(place, name)
      if (open.removed.has(name)) {
        fs.rmSync(file, { force: true })
        continue
      }
      let raw: string
      try {
        raw = fs.readFileSync(file, 'utf8')
      } catch {
        continue
      }
      const stored = parseStored(raw)
      if (!stored) continue
      if (stored.gate !== open.token) {
        fs.rmSync(file, { force: true })
        continue
      }
      if (stored.session !== conversation) continue
      const id = name.slice(0, -'.json'.length)
      const held = open.texts.get(id)
      if (!held || held.text !== stored.text || held.done !== stored.done || held.over !== stored.over || held.dropped !== stored.dropped) {
        open.texts.set(id, {
          id,
          text: stored.text,
          done: stored.done,
          over: stored.over,
          dropped: stored.dropped,
          conversation: stored.session,
          overAt: stored.over ? (held?.overAt ?? now) : null,
          changedAt: now,
        })
        changed = true
      }
      // Its name is remembered once the text is given up, above.
      if (stored.over || stored.dropped) fs.rmSync(file, { force: true })
    }
    if (changed) for (const listener of [...(this.#listeners.get(sessionId) ?? [])]) listener()
  }
}
