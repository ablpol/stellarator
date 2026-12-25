// Every time a session of a project left it, or was held: one JSON line a crossing, in the project's folder beside
// its prompt history, for `/wall` to say when a gate was opened, how often it was used and by which command. It is
// the containment's own word (`Crossing`), never a guess; the permissions file stays the only thing that opens a gate.

import { readFileSync } from 'node:fs'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Crossing } from '../safety/containment.js'
import { projectDir, writeAtomic } from './session.js'

export interface CrossingRecord extends Omit<Crossing, 'how'> {
  /** ms since the epoch. */
  at: number
  /** `hand`: the person opened the gate in `/wall`; nothing crossed then. */
  how: Crossing['how'] | 'hand'
  /** The step that crossed, as its row says it, keys masked. */
  command: string
  session: string
}

/** The newest kept: a year of daily work, and a file read in a few ms. */
const KEPT = 2000

const fileOf = (home: string, cwd: string) => join(projectDir(home, cwd), 'crossings.jsonl')

/** What a project's log holds, oldest first; none when there is no log, and a torn or strange line is skipped. */
export function readCrossings(home: string, cwd: string): CrossingRecord[] {
  let text: string
  try {
    text = readFileSync(fileOf(home, cwd), 'utf8')
  } catch {
    return []
  }
  const out: CrossingRecord[] = []
  for (const line of text.split('\n')) {
    try {
      const r = JSON.parse(line) as CrossingRecord
      if (typeof r.at === 'number' && typeof r.to === 'string' && typeof r.command === 'string')
        out.push(r)
    } catch {
      // A line cut short by a crash.
    }
  }
  return out.slice(-KEPT)
}

/** Adds records; past twice what is kept, the file is written again with the newest. */
export async function addCrossings(
  home: string,
  cwd: string,
  records: CrossingRecord[],
): Promise<void> {
  if (records.length === 0) return
  const file = fileOf(home, cwd)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await appendFile(file, records.map((r) => `${JSON.stringify(r)}\n`).join(''), { mode: 0o600 })
  const lines = readFileSync(file, 'utf8').split('\n')
  // The last of them is the empty one after the file's own line break.
  if (lines.length > KEPT * 2) await writeAtomic(file, lines.slice(-KEPT - 1).join('\n'))
}

/** What the log says of one gate: when it was opened for good, how often it was crossed, the last command. */
export function gateUse(
  log: readonly CrossingRecord[],
  to: string,
): { since?: number; crossings: number; last?: CrossingRecord } {
  const of = log.filter((r) => r.to === to)
  const crossed = of.filter((r) => r.open && r.how !== 'hand')
  // The newest opening: a gate closed and opened again counts from then.
  const since = of.findLast((r) => r.how === 'hand' || (r.open && r.how === 'always'))?.at
  const last = crossed.at(-1)
  return { ...(since !== undefined && { since }), crossings: crossed.length, ...(last && { last }) }
}
