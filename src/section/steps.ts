// What an edit or a write changed, from the call itself: the lines for the lap it belongs to.

import type { ToolEvent } from '../run.js'
import { type DiffLine, diffLines, diffStat, hunks, marked } from '../tui/diff.js'
import type { LapStep } from './laps.js'

type Ended = Extract<ToolEvent, { phase: 'end' }>
export interface Change {
  added: number
  removed: number
  diff: { startLine?: number; lines: DiffLine[] }
}

/**
 * How many matches an edit changed: replace_all changes each one, which its diff of one match does not show. The tool
 * says the lines it changed, each match's lines times the matches.
 */
const matchesOf = (e: Ended) => {
  const old = e.args.old_string
  if (e.args.replace_all !== true || typeof old !== 'string' || !old) return 1
  const lines = old.split('\n').length - (old.endsWith('\n') ? 1 : 0)
  try {
    const { removed } = JSON.parse(e.output) as { removed?: unknown }
    return typeof removed === 'number' && lines > 0 ? Math.max(1, Math.round(removed / lines)) : 1
  } catch {
    return 1
  }
}

/** The change a finished edit or write made; `before` is the text a write replaced. */
export function changeOf(e: Ended, before: string | null): Change | undefined {
  const { args } = e
  if (!e.ok) return undefined
  if (e.name === 'edit' && typeof args.new_string === 'string') {
    const lines = diffLines(String(args.old_string ?? ''), args.new_string)
    const { added, removed } = diffStat(lines)
    const n = matchesOf(e)
    return { added: added * n, removed: removed * n, diff: { lines: marked(lines) } }
  }
  if (e.name === 'write' && typeof args.content === 'string') {
    const lines = diffLines(before ?? '', args.content)
    return { ...diffStat(lines), diff: hunks(marked(lines)) }
  }
  return undefined
}

/** The step as its lap keeps it. */
export function lapStep(e: Ended, change: Change | undefined): LapStep {
  const code = e.name === 'bash' ? /^exit code: (\d+)/.exec(e.output)?.[1] : undefined
  return {
    name: e.name,
    summary: e.summary,
    ms: e.durationMs,
    ok: e.ok,
    result: change
      ? `+${change.added}${change.removed > 0 || e.name === 'edit' ? ` −${change.removed}` : ''}`
      : code === undefined
        ? ''
        : `exit ${code}`,
    ...(change && { diff: change.diff }),
    ...(e.name === 'bash' && { output: e.output }),
  }
}
