// Follows a run and counts its laps: what was edited since the checks last ran, and what they hold open once they ran
// again. It runs no command itself: it is given a way to (`RunCommand`), which obeys the rules every command of the
// agent's does. One for the session, and one for each line of a race.

import type { CommandEnd, RunCommand, ToolEvent } from '../run.js'
import { type Check, isCheck, type OpenCheck, openOf, runsCheck } from './checks.js'
import { type Island, islandOf, type Lap, type LapStep, type Rest } from './laps.js'

/** What is kept of a step to show the lap again later. */
const DIFF_LINES = 300
const OUTPUT_CHARS = 6_000

/** The lap under way: nothing of it counts until the checks run. */
export interface Going {
  n: number
  at: number
  files: Lap['files']
  /** Its last step, as it is told: `edit src/tax/rates.js`. */
  step?: string
}

export interface Followed {
  rest: Rest | null
  /** What is open now, as the checks last ran. */
  open: OpenCheck[]
  laps: Lap[]
  now: Going | null
  /** The check running for this now, and since when. */
  checking: { name: string; since: number } | null
}

export interface Follower {
  get(): Followed
  /** Runs every check once: what stands open before the first lap, or how it stands now. */
  measure(run: RunCommand): Promise<void>
  /** A finished step, with the lines it changed in a file of the project. */
  step(step: LapStep, change?: { path: string; added: number; removed: number }): void
  said(text: string): void
  used(u: { inputTokens: number; outputTokens: number; cost: number | undefined }): void
  crossed(to: string): void
  /** Another line's laps and what it brought in, as one lap of this run's: `finish` ends it as the checks find it. */
  take(laps: readonly Lap[], files: Lap['files'], said: string): void
  /**
   * After a call: ends the lap when files changed since the last one and the call ran a check. True when it did. The
   * checks the call did not run whole, from the project's folder (`home`), are run here, so every number is of all.
   */
  after(e: Extract<ToolEvent, { phase: 'end' }>, run: RunCommand, home: boolean): Promise<boolean>
  /** Ends the lap at a turn's end, when files changed and no check ran since. */
  finish(run: RunCommand): Promise<boolean>
  /** The newest laps when they only go round, unless the person let them. */
  island(): Island | null
  /** Lets the laps up to now be: only those after them, and `more` on, are looked at for an island. */
  letGo(more?: number): void
  /** Takes the laps as they were saved, or as a rewind left them. */
  load(rest: Rest | null, laps: Lap[]): void
  /** The lap under way is given up: its files went back. */
  drop(): void
}

export function follow(o: {
  cwd: string
  checks: readonly Check[]
  now(): number
  /** Marks the session's place after a lap: the place, and the turn it was in. */
  mark?(n: number): Promise<{ point?: number; turn: number }>
  onLap?(lap: Lap): Promise<void>
  onRest?(rest: Rest): Promise<void>
  onChange(state: Followed): void
}): Follower {
  let state: Followed = { rest: null, open: [], laps: [], now: null, checking: null }
  const set = (patch: Partial<Followed>) => {
    state = { ...state, ...patch }
    o.onChange(state)
  }
  /** What the lap under way gathers besides its files. */
  let steps: LapStep[] = []
  let words: string[] = []
  let usd: number | null = 0
  let tokensIn = 0
  let tokensOut = 0
  let crossedTo: string | undefined
  let began: number | undefined
  /** Laps up to this one are not an island, and no lap is until `quiet`. */
  let after = 0
  let quiet = 0
  const clear = () => {
    steps = []
    words = []
    usd = 0
    tokensIn = 0
    tokensOut = 0
    crossedTo = undefined
    began = undefined
  }

  const runAll = async (run: RunCommand, had?: { command: string; end: CommandEnd }) => {
    const from = o.now()
    const open: OpenCheck[] = []
    try {
      for (const check of o.checks) {
        let end = had && isCheck(had.command, check) ? had.end : undefined
        if (!end) {
          set({ checking: { name: check.name, since: o.now() } })
          end = await run(check.command)
        }
        open.push(...openOf(check, end, o.cwd))
      }
    } finally {
      set({ checking: null })
    }
    return { open, ms: o.now() - from }
  }

  const close = async (run: RunCommand, had?: { command: string; end: CommandEnd }) => {
    const { now } = state
    if (!now) return false
    const { open } = await runAll(run, had)
    const lap: Lap = {
      n: now.n,
      at: now.at,
      end: o.now(),
      files: [...now.files].sort((a, b) => b.added + b.removed - (a.added + a.removed)),
      was: state.open.length,
      open,
      usd,
      tokensIn,
      tokensOut,
      steps,
      said: words.join('\n\n').trim(),
      ...(crossedTo !== undefined && { crossed: crossedTo }),
    }
    // A place that cannot be marked costs only the rewind to it.
    Object.assign(lap, await o.mark?.(lap.n).catch(() => undefined))
    clear()
    set({ laps: [...state.laps, lap], open, now: null })
    await o.onLap?.(lap)
    return true
  }

  return {
    get: () => state,
    async measure(run) {
      const rest = await runAll(run)
      if (state.laps.length > 0) return set({ open: rest.open })
      set({ rest, open: rest.open })
      await o.onRest?.(rest)
    },
    step(step, change) {
      began ??= o.now() - step.ms
      steps.push({
        ...step,
        ...(step.diff && { diff: { ...step.diff, lines: step.diff.lines.slice(0, DIFF_LINES) } }),
        ...(step.output !== undefined && { output: step.output.slice(-OUTPUT_CHARS) }),
      })
      const told = `${step.name} ${step.summary}`
      if (!change) {
        if (state.now) set({ now: { ...state.now, step: told } })
        return
      }
      const was = state.now?.files ?? []
      const files = was.some((f) => f.path === change.path)
        ? was.map((f) =>
            f.path === change.path
              ? { ...f, added: f.added + change.added, removed: f.removed + change.removed }
              : f,
          )
        : [...was, change]
      set({
        now: {
          n: state.now?.n ?? (state.laps.at(-1)?.n ?? 0) + 1,
          at: state.now?.at ?? began,
          files,
          step: told,
        },
      })
    },
    said(text) {
      if (text.trim()) words.push(text.trim())
    },
    used(u) {
      usd = usd === null || u.cost === undefined ? null : usd + u.cost
      tokensIn += u.inputTokens
      tokensOut += u.outputTokens
    },
    crossed(to) {
      crossedTo = to
    },
    take(laps, files, said) {
      clear()
      steps = laps.flatMap((lap) => lap.steps.filter((step) => step.diff))
      words = [said]
      for (const lap of laps) {
        usd = usd === null || lap.usd === null ? null : usd + lap.usd
        tokensIn += lap.tokensIn
        tokensOut += lap.tokensOut
      }
      set({
        now: {
          n: (state.laps.at(-1)?.n ?? 0) + 1,
          at: o.now(),
          files: files.filter((f) => !f.path.startsWith('..')),
        },
      })
    },
    async after(e, run, home) {
      const command = e.args.command
      if (!state.now || e.name !== 'bash' || typeof command !== 'string') return false
      if (!runsCheck(command, o.checks)) return false
      const code = /^exit code: (\d+)\n/.exec(e.output)
      // Output cut for the model says less than the check did: the check is run again whole.
      const whole = home && code && !/^\[\.\.\. .*\.\.\.\]$/m.test(e.output)
      return close(
        run,
        whole
          ? {
              command,
              end: { code: Number(code[1]), output: e.output.slice(code[0].length) },
            }
          : undefined,
      )
    },
    finish: (run) => close(run),
    island() {
      const n = state.laps.at(-1)?.n ?? 0
      return n < quiet ? null : islandOf(state.laps, after)
    },
    letGo(more) {
      const n = state.laps.at(-1)?.n ?? 0
      if (more === undefined) after = n
      else quiet = n + more
    },
    load(rest, laps) {
      clear()
      after = 0
      quiet = 0
      set({ rest, laps, open: laps.at(-1)?.open ?? rest?.open ?? [], now: null })
    },
    drop() {
      clear()
      set({ now: null })
    },
  }
}
