import { serverAddressOf } from './team-invite'
import type { TeamServer } from './team-store'

/**
 * Reading a team's other servers from the primary's `join` / `hello` answer (`team-servers`, design D2;
 * spekterm-server protocol §14.1, §14.3 rule 1). Pure: the caller decides that the answer is the primary's.
 *
 * Each entry is read on its own and a bad one is dropped alone: `role: "secondary"` only (the primary's own entry never
 * replaces the address and pin the device joined with, protocol §2), the address through the invite's own rule
 * (`serverAddressOf`: `wss:` only, no userinfo — `ws` would send it as an `Authorization` header — no path), compared
 * normalized with the joined address and earlier entries, `fp` as 64 upper-case hex digits, at most eight.
 */

export const MAX_SECONDARIES = 8

const FINGERPRINT = /^[0-9A-F]{64}$/
const ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/

export interface ServersAnswer {
  /** The team id the answer names; absent from servers older than 0.5.0. */
  teamId?: string
  /** The secondaries, in the answer's order; empty when the answer has no `servers`. */
  servers: TeamServer[]
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

/** The team id of an authentication answer (`r.team.id`), or `undefined`. */
export function teamIdOf(answer: unknown): string | undefined {
  const id = record(record(answer)?.team)?.id
  return typeof id === 'string' && ID.test(id) ? id : undefined
}

export function readServers(answer: unknown, joinedAddress: string): ServersAnswer {
  const teamId = teamIdOf(answer)
  const raw = record(answer)?.servers
  const servers: TeamServer[] = []
  if (Array.isArray(raw)) {
    const seen = new Set<string>([joinedAddress])
    for (const entry of raw) {
      if (servers.length >= MAX_SECONDARIES) break
      const e = record(entry)
      if (!e || e.role !== 'secondary' || typeof e.url !== 'string') continue
      const address = serverAddressOf(e.url)
      if (!address || seen.has(address)) continue
      if (e.fp !== undefined && !(typeof e.fp === 'string' && FINGERPRINT.test(e.fp))) continue
      seen.add(address)
      servers.push({ address, ...(typeof e.fp === 'string' ? { fingerprint: e.fp } : {}) })
    }
  }
  return { ...(teamId !== undefined ? { teamId } : {}), servers }
}
