/**
 * A background shell's output, by byte position (`remote-background-task-detail` D5). Pure: the reading is
 * `remote-tasks.ts`'s.
 *
 * Positions are the output file's bytes, so a client resumes exactly where it stopped. Text is cut only at UTF-8
 * character boundaries: an incomplete character at the end of what was written waits for the next read, and a byte
 * that is not valid UTF-8 is delivered as U+FFFD while the positions still count it. Escape sequences and carriage
 * returns pass through: the output is delivered as written.
 */

/** At most this many of the file's bytes per delivery, and the span an opening reaches back. */
export const TASK_OUTPUT_WINDOW = 64 * 1024

const NEWLINE = 0x0a

function isContinuation(byte: number): boolean {
  return (byte & 0xc0) === 0x80
}

/** The byte length a lead byte announces; 0 for a continuation or an invalid byte. */
function sequenceLength(byte: number): number {
  if (byte < 0x80) return 1
  if (byte >= 0xc2 && byte <= 0xdf) return 2
  if (byte >= 0xe0 && byte <= 0xef) return 3
  if (byte >= 0xf0 && byte <= 0xf4) return 4
  return 0
}

/**
 * How many leading bytes of `chunk` end at a character boundary: the end moved back over an incomplete trailing
 * sequence (a valid lead byte followed by fewer continuation bytes than it announces). Anything else — invalid
 * bytes included — is kept: it will never become a character, and holding it back would hold the output forever.
 */
export function boundaryLength(chunk: Uint8Array): number {
  const end = chunk.length
  for (let back = 1; back <= Math.min(3, end); back += 1) {
    const at = end - back
    const byte = chunk[at]
    if (isContinuation(byte)) continue
    const needed = sequenceLength(byte)
    return needed > back ? at : end
  }
  return end
}

/** The text of `chunk`, invalid bytes as U+FFFD (one per maximal invalid subpart, positions unchanged). */
export function decodeOutput(chunk: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(chunk)
}

/**
 * Where an opening starts, given the file's last bytes `tail` (at most `TASK_OUTPUT_WINDOW`) that begin at byte
 * `tailStart`: the start of the file when the tail is all of it; else just after the first `\n` that has output
 * after it; else the first character boundary. `truncated` when it is not the start of the file.
 */
export function openingStart(tail: Uint8Array, tailStart: number): { start: number; truncated: boolean } {
  if (tailStart === 0) return { start: 0, truncated: false }
  for (let i = 0; i < tail.length - 1; i += 1) {
    if (tail[i] === NEWLINE) return { start: tailStart + i + 1, truncated: true }
  }
  let skip = 0
  while (skip < 3 && skip < tail.length && isContinuation(tail[skip])) skip += 1
  return { start: tailStart + skip, truncated: true }
}

/** The tail an opening reads: the file's last `TASK_OUTPUT_WINDOW` bytes. */
export function tailStartOf(size: number): number {
  return Math.max(0, size - TASK_OUTPUT_WINDOW)
}

/**
 * A resume from `after` (a position the client holds): continue unless it is past the end or more than a window
 * behind — then the watch is answered as an opening. A position inside a character is not detected (the client
 * resumes only from a position the desktop sent, `docs/remote-protocol.md` §9).
 */
export function resumeIsOpening(after: number, size: number): boolean {
  return after > size || size - after > TASK_OUTPUT_WINDOW
}

/** The file was replaced (another inode) or shrank since the last read: the next delivery is an opening. */
export function isReplaced(previous: { ino: number; size: number }, now: { ino: number; size: number }): boolean {
  return previous.ino !== now.ino || now.size < previous.size
}

export interface OutputSlice {
  offset: number
  next: number
  data: string
}

/**
 * `bytes` (read from byte `from`) cut into deliveries of at most `TASK_OUTPUT_WINDOW` bytes, each ending at a
 * character boundary; the bytes after the last boundary are left for the next read (`consumed` says how many were
 * used). A window whose boundary cut leaves nothing (no character ends in 64 KiB — not UTF-8 at all) is sent whole.
 */
export function sliceOutput(bytes: Uint8Array, from: number): { slices: OutputSlice[]; consumed: number } {
  const slices: OutputSlice[] = []
  let at = 0
  while (at < bytes.length) {
    const window = bytes.subarray(at, Math.min(bytes.length, at + TASK_OUTPUT_WINDOW))
    let length = boundaryLength(window)
    if (length === 0) {
      if (window.length < TASK_OUTPUT_WINDOW) break
      length = window.length
    }
    slices.push({ offset: from + at, next: from + at + length, data: decodeOutput(window.subarray(0, length)) })
    at += length
    if (length < window.length && at + (window.length - length) >= bytes.length) break
  }
  return { slices, consumed: at }
}
