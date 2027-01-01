import type { LiveText } from './agent-live'

/**
 * What one watch is told of the texts being written (`phone-live-text` D5, D6).
 *
 * Each watch has its own positions and its own endings: two watches see the same entry at different moments, because
 * each has its own transcript follower.
 *
 * ## Which entry ends which text
 *
 * An entry *fits* a text when, trimmed, they are equal, or the text is unfinished and the entry begins with it. Either
 * can come first: a sentence before a tool call is often in the transcript before its text was read here. So entries
 * that ended nothing are remembered, and **a text that fits one is held back** — the device has the message already, and
 * would show it twice. It is sent from its beginning once it grows past that entry.
 *
 * ## Pace
 *
 * One piece at a time per connection: the next goes out when the device has confirmed the one before (`LivePace`), with
 * everything written meanwhile. `bufferedAmount` cannot do this: megabytes fit in the kernel before it moves.
 */

/** One `conversation.live` event, without its session (`docs/remote-protocol.md`). */
export type LiveEvent =
  | {
      id: string
      /** Where `text` begins in the whole text, in UTF-16 code units. */
      offset: number
      text: string
    }
  | { id: string; ended: true; /** The `uuid` of the entry that holds the whole message and follows. */ entry?: string }

/** A `text` entry of the conversation. */
export interface TextEntry {
  uuid: string
  text: string
}

const REMEMBERED_ENTRIES = 20

/** One connection's pace, kept across its watches: switching conversations must not put a second piece under way. */
export class LivePace {
  readonly #confirm: (received: () => void) => void
  #underWay = false
  /** The current watch, told when it may send again. */
  onReady: (() => void) | null = null

  /** `confirm` calls back once the device has received everything sent before the call. */
  constructor(confirm: (received: () => void) => void) {
    this.#confirm = confirm
  }

  get ready(): boolean {
    return !this.#underWay
  }

  /** A piece was sent. */
  sent(): void {
    this.#underWay = true
    this.#confirm(() => {
      this.#underWay = false
      this.onReady?.()
    })
  }
}

function fits(entry: TextEntry, text: LiveText): boolean {
  const whole = entry.text.trim()
  const written = text.text.trim()
  return written !== '' && (whole === written || (!text.done && whole.startsWith(written)))
}

export class LiveSender {
  readonly #send: (event: LiveEvent) => void
  readonly #pace: LivePace
  readonly #sent = new Map<string, number>()
  readonly #ended = new Set<string>()
  #texts: readonly LiveText[] = []
  /** Text entries that ended no text, oldest first. */
  #unclaimed: TextEntry[] = []
  /** Nothing goes out before the watch's first update: its `reset` would make the device drop it. */
  #started = false

  constructor(send: (event: LiveEvent) => void, pace: LivePace) {
    this.#send = send
    this.#pace = pace
  }

  /**
   * After a replacing update, the watch's first included: the device dropped every live text (obligation 24), so what
   * is still current is sent from its beginning. `entries` are the update's own, **before** it was shortened for a
   * device that resumes: those it already holds are the ones that matter.
   */
  replaced(entries: readonly TextEntry[]): void {
    this.#started = true
    this.#sent.clear()
    this.#unclaimed = entries.slice(-REMEMBERED_ENTRIES)
    this.#flush()
  }

  /** Right before an update that adds `entries`. */
  entries(entries: readonly TextEntry[]): void {
    for (const entry of entries) {
      const open = this.#texts.filter((text) => !this.#ended.has(text.id) && !text.dropped && fits(entry, text))
      const text = open.find((candidate) => candidate.text.trim() === entry.text.trim()) ?? open[0]
      if (text) this.#end(text.id, entry.uuid)
      else this.#unclaimed = [...this.#unclaimed, entry].slice(-REMEMBERED_ENTRIES)
    }
  }

  /** The session's current texts changed. */
  texts(texts: readonly LiveText[]): void {
    this.#texts = texts
    this.#flush()
  }

  /** Sends what may go out now: on a change, and when the device confirmed the piece before. */
  flush(): void {
    this.#flush()
  }

  #flush(): void {
    if (!this.#started) return
    const current = new Set(this.#texts.map((text) => text.id))
    for (const id of [...this.#sent.keys()]) {
      // Given up: no entry came in time, or it belonged to another conversation.
      if (!current.has(id)) this.#end(id)
    }
    for (const id of [...this.#ended]) if (!current.has(id)) this.#ended.delete(id)
    for (const text of this.#texts) {
      if (this.#ended.has(text.id)) continue
      if (text.dropped) {
        this.#end(text.id)
        continue
      }
      const claimed = this.#unclaimed.findIndex((entry) => fits(entry, text))
      if (claimed >= 0) {
        if (!text.done) continue
        this.#unclaimed = this.#unclaimed.filter((_, index) => index !== claimed)
        this.#end(text.id)
        continue
      }
      const offset = this.#sent.get(text.id) ?? 0
      if (!this.#pace.ready || text.text.length <= offset || text.text.trim() === '') continue
      this.#sent.set(text.id, text.text.length)
      this.#send({ id: text.id, offset, text: text.text.slice(offset) })
      this.#pace.sent()
    }
  }

  /** Not held back by the pace. A text the device was sent nothing of ends without an event. */
  #end(id: string, entry?: string): void {
    this.#ended.add(id)
    if (this.#sent.delete(id)) this.#send({ id, ended: true, ...(entry === undefined ? {} : { entry }) })
  }
}
