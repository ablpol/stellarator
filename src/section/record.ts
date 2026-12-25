// The laps as the session's log keeps them: a `rest` event when the checks first ran, a `lap` event as each lap ends.
// A rewind drops the laps after the place it goes to, and its undo brings them back, so the log alone says which stand.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Session } from '../session/session.js'
import type { Lap, Rest } from './laps.js'

export const saveRest = (session: Session, rest: Rest): Promise<void> =>
  session.event({ type: 'rest', rest })
export const saveLap = (session: Session, lap: Lap): Promise<void> =>
  session.event({ type: 'lap', turn: session.turn, lap })

/** The rest and the laps of the session in `dir` that still stand. */
export function readLaps(dir: string): { rest: Rest | null; laps: Lap[] } {
  let text = ''
  try {
    text = readFileSync(join(dir, 'events.jsonl'), 'utf8')
  } catch {
    // No log yet.
  }
  let rest: Rest | null = null
  let laps: { turn: number; lap: Lap }[] = []
  let undo = laps
  for (const line of text.split('\n')) {
    // Only these events' lines are parsed: the log holds one a model call and a step too.
    if (!/^\{"type":"(rest|lap|rewind|undo-rewind)"/.test(line)) continue
    try {
      const e = JSON.parse(line)
      if (e.type === 'rest' && Array.isArray(e.rest?.open)) rest = e.rest
      else if (e.type === 'lap' && Array.isArray(e.lap?.open)) laps = [...laps, e]
      else if (e.type === 'undo-rewind') laps = undo
      else if (e.type === 'rewind') {
        undo = laps
        // The place a lap marked is the state it left: a rewind to there keeps the lap itself.
        laps = laps.filter(({ turn, lap }) => (lap.point ?? turn + 1) <= e.turn)
      }
    } catch {
      // Cut short by a crash.
    }
  }
  return { rest, laps: laps.map((l) => l.lap) }
}
