// The record of a session's turns: what each was asked, did, changed, cost and crossed. It is what a view that draws
// the whole session reads (the rewind screen, the counts in the status band). A turn that ends writes one `turn`
// event to the session's log; the list is that joined with the session's own turns, so a rewind drops the ones it
// drops, and a turn from before this record, or cut off by a crash, says only what it was asked.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Crossing } from '../safety/containment.js'
import type { Session } from '../session/session.js'

/** How a turn ended up, as its `turn` event keeps it. */
export interface TurnDone {
  steps: number
  added: number
  removed: number
  /** The files its edits and writes changed, by their path from the start folder. */
  files: string[]
  /** null: a call reported no cost. */
  usd: number | null
  crossings: Crossing[]
  /** It ran with the project sealed (plan mode, /review). */
  plan?: true
  /** It ran in Full access, where nothing sees what a command reaches. */
  full?: true
}

export interface TurnRecord {
  n: number
  prompt: string
  /** When it began, ms since the epoch. */
  at: number
  done?: TurnDone
}

export const saveTurn = (session: Session, n: number, done: TurnDone): Promise<void> =>
  session.event({ type: 'turn', n, ...done })

/** The session's turns, oldest first. A turn number is used again after a rewind: the event after its start counts. */
export async function turnRecords(session: Session): Promise<TurnRecord[]> {
  const turns = await session.turns()
  if (turns.length === 0) return []
  const done = new Map<number, TurnDone & { at: number }>()
  let text = ''
  try {
    text = readFileSync(join(session.dir, 'events.jsonl'), 'utf8')
  } catch {
    // No log: the turns still say what they were asked.
  }
  for (const line of text.split('\n')) {
    // Only this event's lines are parsed: the log holds a line a model call and a step too.
    if (!line.startsWith('{"type":"turn"')) continue
    try {
      const e = JSON.parse(line) as TurnDone & { n: number; at: number }
      if (Array.isArray(e.files) && Array.isArray(e.crossings)) done.set(e.n, e)
    } catch {
      // Cut short by a crash.
    }
  }
  return turns.map(({ n, prompt, at }) => {
    const e = done.get(n)
    if (!e || e.at < at) return { n, prompt, at }
    const { steps, added, removed, files, usd, crossings, plan, full } = e
    return {
      n,
      prompt,
      at,
      done: {
        steps,
        added,
        removed,
        files,
        usd,
        crossings,
        ...(plan && { plan }),
        ...(full && { full }),
      },
    }
  })
}

/** The files the turns changed, each once. */
export const filesOf = (turns: readonly TurnRecord[]): string[] => [
  ...new Set(turns.flatMap((t) => t.done?.files ?? [])),
]
