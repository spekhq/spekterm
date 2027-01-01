import fs from 'node:fs'
import path from 'node:path'

/**
 * The Claude Code mod that lets a watching phone read an answer while it is written (`phone-live-text` D1–D4).
 *
 * ## Why a mod and not the `MessageDisplay` hook
 *
 * With that hook registered the terminal shows a paragraph only once the whole paragraph is written, `async` or not
 * (measured, CLI 2.1.358). `turn.step` is the model's response as a stream the hook passes on; the terminal draws what
 * is yielded, so **every chunk is yielded before anything else is done with it, and nothing here is awaited between
 * two chunks**. Breaking that rule delays the user's terminal, and no test of the phone would notice.
 *
 * ## What it writes
 *
 * One file per run of text, always the whole text so far, one write at a time per text: a lost, late or repeated write
 * costs nothing. No rename: `$.fs.rename` is missing in CLI 2.1.330 and older, and its absence is silent. A reader can
 * therefore meet a half-written file.
 *
 * - `done`: the text is complete — written as soon as anything else follows, since a tool call's arguments can stream
 *   for a long time after the sentence before it.
 * - `over`: the whole response is finished, also when the user interrupted it.
 * - `dropped`: the response was asked for anew inside the same stream (a lost connection), so the text is abandoned.
 *
 * It writes only while the gate file exists (`agent-live.ts`), and nothing for a subagent.
 */

/** The pty environment variable naming a session's place. Inherited by what the agent runs; harmless without the mod. */
export const LIVE_DIR_ENV = 'SPEKTERM_LIVE_DIR'

/** The gate file's name inside a session's place. Its content is the token every stored text carries. */
export const LIVE_GATE = 'on'

// No template literals inside: this is text in a template literal.
const REGISTER = String.raw`import type { Register } from 'claude-code'

// Written by spekterm: it shows an answer on your paired phone while it is being written. Edits are overwritten.

type Text = { name: string; text: string; done: boolean; over: boolean; dropped: boolean; dirty: boolean; writing: boolean }

const WRITE_EVERY_MS = 100
const LOOK_EVERY_MS = 500
const started = Date.now().toString(36)
let count = 0
let place: Promise<string> | undefined

export const register: Register = on => {
  on('turn.step', async function* ($, e, next) {
    const stream = next(e)
    if (e.agentId !== undefined) return yield* stream
    let dir = '', session = '', gate = '', looked = 0
    let now: Text | null = null
    let highest = -1, kind = ''
    const texts: Text[] = []

    const pump = (t: Text) => {
      if (t.writing || !t.dirty || gate === '' || t.text.trim() === '') return
      t.writing = true
      t.dirty = false
      const body = JSON.stringify({ gate, session, text: t.text, done: t.done, over: t.over, dropped: t.dropped })
      void $.fs.write(dir + '/' + t.name + '.json', body)
        .catch(() => {})
        .then(() => (t.done ? undefined : $.clock.sleep(WRITE_EVERY_MS)))
        .catch(() => {})
        .then(() => { t.writing = false; pump(t) })
    }
    const look = () => {
      looked = Date.now()
      void $.fs.read(dir + '/${LIVE_GATE}').catch(() => '').then(token => {
        if (token === gate) return
        gate = token
        // Ended texts too: the first answer's first sentence can be over before the place is known.
        for (const t of texts) if (!t.dropped) { t.dirty = true; pump(t) }
      })
    }
    const end = () => {
      if (!now) return
      now.done = true
      now.dirty = true
      pump(now)
      now = null
    }

    place ??= $.env.get('${LIVE_DIR_ENV}').then(d => d ?? '', () => '')
    void Promise.all([place, $.session.id()]).then(([d, id]) => {
      if (d === '') return
      dir = d
      session = id
      look()
    }).catch(() => {})

    try {
      for await (const c of stream) {
        yield c
        if (dir !== '' && Date.now() - looked > LOOK_EVERY_MS) look()
        const index = 'index' in c ? c.index : undefined
        if (index !== undefined) {
          const is = c.kind === 'input' ? 'tool' : c.kind
          // A block index that goes back, a block that changes its kind, or a text block that starts again after it
          // ended: the response was asked for anew, and what it wrote before is abandoned.
          if (index < highest || (index === highest && (is !== kind || (is === 'text' && !now)))) {
            end()
            for (const t of texts) if (!t.dropped) { t.dropped = true; t.dirty = true; pump(t) }
            highest = -1
          }
          highest = Math.max(highest, index)
          kind = is
        }
        if (c.kind !== 'text') { end(); continue }
        if (!now) {
          now = { name: started + '-' + String(count++).padStart(6, '0'), text: '', done: false, over: false, dropped: false, dirty: false, writing: false }
          texts.push(now)
        }
        now.text += c.text
        now.dirty = true
        pump(now)
      }
      return await stream.result
    } finally {
      end()
      for (const t of texts) { t.over = true; t.dirty = true; pump(t) }
    }
  })
}
`

/** The mod's files by their path in its folder. */
export const LIVE_MOD_FILES: Readonly<Record<string, string>> = {
  '.claude-plugin/plugin.json': `${JSON.stringify(
    {
      name: 'spekterm-live-text',
      version: '1.0.0',
      description: 'Added by spekterm while remote access is on: shows an answer on your paired phone as it is written.',
    },
    null,
    2,
  )}\n`,
  'hooks/hooks.json': `${JSON.stringify({ modules: ['./register.ts'] }, null, 2)}\n`,
  'hooks/register.ts': REGISTER,
}

/**
 * Writes the mod into `folder`, **only the files that differ**: a running agent reloads the mod when one of its files
 * is saved. `false` when it cannot be written; the caller then starts agents without it.
 */
export function writeLiveMod(folder: string): boolean {
  try {
    for (const [name, content] of Object.entries(LIVE_MOD_FILES)) {
      const file = path.join(folder, name)
      let current: string | null = null
      try {
        current = fs.readFileSync(file, 'utf8')
      } catch {
        // Not there yet.
      }
      if (current === content) continue
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content, 'utf8')
    }
    return true
  } catch (error) {
    console.error(`[live] the mod could not be written: ${String(error)}`)
    return false
  }
}
