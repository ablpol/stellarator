// The Section's side of the store: what it shows, and what each of its keys does. It follows the session's laps from
// the first time it is opened (section/follow.ts), holds a run that only goes round, and runs the race
// (section/race.ts). The view draws `State.section` and `State.race`; nothing here knows a colour or a width.

import { existsSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { RunCommand, ToolEvent } from '../run.js'
import type { Asker } from '../safety/ask.js'
import type { Containment, Crossing } from '../safety/containment.js'
import { type Check, checksIn } from '../section/checks.js'
import { type Followed, type Follower, follow } from '../section/follow.js'
import {
  closeAll,
  type Island,
  type LapStep,
  middle,
  openBySector,
  questionOf,
  type Sector,
  sectorOfLap,
  sectorsOf,
  surfaceOf,
  triedOf,
} from '../section/laps.js'
import {
  checked,
  MARKS,
  type Race,
  type RaceState,
  type RaceUsage,
  startRace,
} from '../section/race.js'
import { readLaps, saveLap, saveRest } from '../section/record.js'
import {
  bring,
  changesIn,
  forgetWorktree,
  leftWorktrees,
  patchOf,
  removeWorktree,
} from '../section/worktrees.js'
import { chooseModels, count, KEPT, rewindAsk } from './commands.js'
import { projectFiles } from './files.js'
import { branchOf } from './git.js'
import type { CommandContext, State } from './store.js'
import { saveTurn } from './turns.js'

export interface SectionState extends Followed {
  /** On the window now. */
  shown: boolean
  sectors: Sector[]
  /** The lap chosen, by its number. */
  at: number | null
  /** The chosen lap is unfolded in the line view, scrolled by `scroll` rows. */
  unfolded: boolean
  scroll: number
  /** The sector the next lap is aimed at. */
  aim: number | null
  /** The laps that go round, while the run holds for the person. */
  island: Island | null
}

/** A race as shown: the lap walked to on the picked line, and the difference laid open. */
export type RaceView = RaceState & {
  at: number | null
  diff: { title: string; lines: string[]; scroll: number } | null
  /** The line waited for. */
  waits: number | null
}

export type SectionAction =
  | { type: 'toggle' }
  | { type: 'walk'; by: -1 | 1 }
  | { type: 'scroll'; by: number }
  | { type: 'unfold' }
  /** One step out: a lap folded, then none chosen. */
  | { type: 'back' }
  | { type: 'rewind' }
  | { type: 'aim' }
  | { type: 'closeAll' }
  | { type: 'copy' }
  | { type: 'keep' }
  | { type: 'diff' }
  | { type: 'wait' }
  | { type: 'pick'; n: number }
  | { type: 'stopRace' }

/** What the store lends. */
export interface SectionHost {
  ctx: CommandContext
  /** Runs `job` as the work in progress. */
  start(job: (signal: AbortSignal) => Promise<boolean>): void
  /** Leaving waits for `work`; what goes wrong in it is said. */
  track(work: Promise<void>): void
  /** Runs a `/command` as typed here. */
  command(name: string): void
  /** Gives `work` a way to run commands between turns, under the rules of the next turn. */
  commands<T>(signal: AbortSignal, work: (run: RunCommand) => Promise<T>): Promise<T>
  /** A card with keys of its own: the key pressed, `said` when the person wrote something instead, null for a no. */
  choose(
    card: { title: string; details: string[]; choices: { key: string; words: string }[] },
    signal: AbortSignal,
  ): Promise<string | null>
  /** Stops the turn; `then` runs once it has. */
  stop(then?: () => Promise<void> | void): void
  /** Adds words the next message carries, unseen until then. */
  hold(text: string): void
  /** Takes it back, while it was not sent. */
  unhold(text: string): void
  /** A call a race's line made: it counts as this session's, against its budget too. */
  spent(model: string, u: RaceUsage): Promise<void>
  /** Every line of a race has ended: none asks any more. */
  raceEnded(): void
  /** A race's step, for the project's log of crossings. */
  crossed(crossings: readonly Crossing[], step: string): void
  asker: Asker
  contain(sessionDir: string, cwd: string): Promise<Containment | null>
  /** The hosts always open to this project. */
  hosts(): readonly string[]
}

export interface Section {
  act(action: SectionAction): void
  /** A turn's own events, while the laps are followed. */
  following(): boolean
  step(step: LapStep, change?: { path: string; added: number; removed: number }): void
  said(text: string): void
  used(u: { inputTokens: number; outputTokens: number; cost: number | undefined }): void
  crossed(to: string): void
  after(
    e: Extract<ToolEvent, { phase: 'end' }>,
    run: RunCommand,
    home: boolean,
    signal: AbortSignal,
    turn: number,
  ): Promise<void>
  /** At a turn's end: ends its last lap, or measures the start it left unmeasured. Undefined when there is neither. */
  finish(signal: AbortSignal): Promise<unknown> | undefined
  /** The session was rewound, or another one is open. */
  reload(another?: boolean): void
  race(args: string): Promise<void>
  /** At a start: names the worktrees an earlier race left, and asks whether they go. */
  askLeft(): Promise<void>
  /** Words for line `n` of the race, else for the line chosen; says so, and false when it does not run. */
  tell(text: string, n?: number): boolean
  /** Stops every line of a race, as an interrupt stops a turn. */
  halt(): void
  /** Before the person leaves: every line stopped; what is left on disk, in lines to print. */
  close(): Promise<string[]>
}

const WAIT = 'Wait for the turn to end, or press esc to stop it, then /race.'
/** Under this there is no room for the drawing and what stands beside it. */
export const SECTION_COLS = 100
export const SECTION_ROWS = 30
export const tooSmall = (cols: number, rows: number): string | null =>
  cols < SECTION_COLS || rows < SECTION_ROWS
    ? `The Section needs a window of ${SECTION_COLS} × ${SECTION_ROWS}; this one is ${cols} × ${rows}.`
    : null
export const NO_CHECKS =
  'No checks found here: no test, typecheck or lint in package.json, pyproject.toml, Cargo.toml or a Makefile. The Section draws what they hold open.'

/** A patch with each file named once: git's own header says it four times over. */
export function named(patch: string[]): string[] {
  let head = false
  return patch.filter((line) => {
    if (line.startsWith('diff --git ')) head = true
    else if (line.startsWith('@@')) head = false
    else if (head) return !/^(index |--- |\+\+\+ )/.test(line)
    return true
  })
}

export function createSection(o: SectionHost): Section {
  const { ctx } = o
  let follower: Follower | null = null
  let turn = 0
  let race: Race | null = null
  /** What each of its lines did, by its number, for the record of the one kept. */
  let did: { steps: number; crossings: Crossing[] }[] = []
  let full = false
  /** The worktrees of the next race are being made. */
  let opening = false
  let keeping = false

  const get = () => ctx.state().section
  const patch = (next: Partial<SectionState>) => {
    const was = get()
    if (was) ctx.set({ section: { ...was, ...next } })
  }
  const patchRace = (next: Partial<RaceView>) => {
    const was = ctx.state().race
    if (was) ctx.set({ race: { ...was, ...next } })
  }

  /** Begins to follow the session's laps, with those its log holds. */
  const begin = (checks: Check[]) => {
    const session = ctx.session()
    follower = follow({
      cwd: ctx.cwd,
      checks,
      now: ctx.now,
      async mark(n) {
        const point = await session.markLap(n).catch(() => undefined)
        return { turn, ...(point !== undefined && { point }) }
      },
      onLap: (lap) => saveLap(session, lap),
      onRest: (rest) => saveRest(session, rest),
      onChange: patch,
    })
    const { rest, laps } = readLaps(session.dir)
    follower.load(rest, laps)
    patch({ at: null, unfolded: false, island: null, aim: null })
  }

  const open = () => {
    const state = ctx.state()
    const found = checksIn(ctx.cwd)
    ctx.set({ checks: found })
    if (found.length === 0) return ctx.notice('info', NO_CHECKS)
    const first = follower === null
    if (first)
      ctx.set({
        section: {
          shown: true,
          sectors: [],
          at: null,
          unfolded: false,
          scroll: 0,
          aim: null,
          island: null,
          rest: null,
          open: [],
          laps: [],
          now: null,
          checking: null,
        },
      })
    else patch({ shown: true })
    void projectFiles(ctx.cwd, state.header.shell, ctx.home).then(
      (files) => patch({ sectors: sectorsOf(files) }),
      () => {},
    )
    if (first) begin(found)
    // Stopped the first time, they run again as it is opened again.
    else if (get()?.rest || get()?.checking || waiting) return
    // While the agent works the checks would read half an edit: they run once it stops.
    if (state.busy) {
      ctx.notice('info', 'The checks run once this turn ends; the laps are counted from there.')
      waiting = true
    } else measure()
  }
  /** The first measure waits for the turn to end. */
  let waiting = false
  const measure = () => {
    waiting = false
    checks(async (run) => follower?.measure(run))
  }
  /** Runs the checks as the work in progress; stopped, they say nothing more. */
  const checks = (work: (run: RunCommand) => Promise<unknown>) =>
    o.start(async (signal) => {
      try {
        await o.commands(signal, (run) => work(checked(run, signal)))
      } catch (error) {
        if (!signal.aborted) throw error
      }
      return !signal.aborted
    })

  /** Where the run is sent instead: the aimed sector, or the one with most open outside the island. */
  const elsewhere = (island: Island): string | null => {
    const s = get()
    if (!s) return null
    if (s.aim !== null) return s.sectors[s.aim]?.name ?? null
    const on = new Set(island.laps.map((lap) => sectorOfLap(s.sectors, lap)))
    const counts = openBySector(s.sectors, s.open)
    const best = counts
      .map((n, i) => ({ n, i }))
      .filter(({ n, i }) => n > 0 && !on.has(i))
      .sort((a, b) => b.n - a.n)[0]
    return best ? (s.sectors[best.i]?.name ?? null) : null
  }

  /** What the next message will say of a cut or a race, until a rewind makes it untrue. */
  let told = ''
  const hold = (text: string) => {
    told = text
    o.hold(text)
  }

  /** Goes back to the lap before the island, with what was tried for the next message and the question asked. */
  const cut = async (island: Island) => {
    const first = island.laps[0]
    const s = get()
    if (!first || !s) return
    const before = s.laps.find((lap) => lap.n === first.n - 1)
    const to = before?.point ?? first.turn
    if (to === undefined) {
      ctx.notice('warn', 'The lap before the island was not marked, so nothing was undone.')
      return
    }
    await rewindAsk(ctx, to, before?.n, () => {
      hold(`${triedOf(island)}\n\n`)
      ctx.notice('needsYou', questionOf(island))
    })
  }

  /** The run holds itself and asks, when its newest laps only go round. */
  const holdIsland = async (signal: AbortSignal) => {
    const island = follower?.island()
    if (!follower || !island) return
    const from = island.laps[0]?.n ?? 0
    const to = island.laps.at(-1)?.n ?? 0
    patch({ island, at: null, unfolded: false })
    const next = elsewhere(island)
    const usd = island.laps.reduce<number | null>(
      (sum, lap) => (sum === null || lap.usd === null ? null : sum + lap.usd),
      0,
    )
    let key: string | null
    try {
      key = await o.choose(
        {
          title: `It goes round and closes nothing: laps ${from} to ${to}`,
          details: [
            `${count(island.laps.length, 'lap')} on ${surfaceOf(island).join(', ')}, a round every ${count(island.period, 'lap')}`,
            `${count(island.laps.at(-1)?.open.length ?? 0, 'check')} open before and after${usd === null ? '' : `, $${usd.toFixed(3)} spent on it`}`,
            questionOf(island),
          ],
          choices: [
            { key: 'x', words: 'cut: back to the lap before it' },
            { key: 'k', words: next ? `kick: work on ${next}` : 'kick: try another way' },
            { key: 'm', words: 'another model' },
            { key: 'l', words: '2 more laps' },
          ],
        },
        signal,
      )
    } catch {
      // Stopped while it asked.
      return patch({ island: null })
    }
    patch({ island: null })
    if (key === 'l') return follower.letGo(2)
    follower.letGo()
    if (key === 'x') return o.stop(() => cut(island))
    if (key === 'm')
      return o.stop(async () => {
        ctx.set({
          draft: 'Go on with the open checks. Take a fresh look before you change anything.',
        })
        o.command('/model')
      })
    if (key === 'k') {
      const files = surfaceOf(island).join(', ')
      ctx.set({
        queue: [
          ...ctx.state().queue,
          {
            steer: true,
            text: `Leave ${files} for now: ${count(island.laps.length, 'lap')} there closed no check. ${next ? `Work on ${next} next.` : 'Try a different approach.'}`,
          },
        ],
      })
      return patch({ aim: null })
    }
    // What the person wrote is on its way as a steer; a plain no stops the run.
    if (key === null) o.stop()
  }

  // ---- the race ----
  const started = (r: Race) => {
    race = r
    ctx.set({ race: { ...r.get(), at: null, diff: null, waits: null } })
    void r.ended.then(() => {
      o.raceEnded()
      if (race !== r || keeping) return
      const on = r.get().lines.filter((l) => l.is === 'on axis')
      ctx.notice(
        on.length > 0 ? 'ok' : 'info',
        on.length > 0
          ? `The race is over: ${on.map((l) => `${l.mark} ${l.model}`).join(', ')} left nothing open. enter keeps the line chosen.`
          : 'The race is over and every line left checks open. enter keeps the line chosen, esc drops them all.',
      )
    })
  }
  /** Lets the lines in `gone` go, asked first where one holds work. False when the person said no. */
  const drop = async (r: Race, gone: number[], kept?: number): Promise<boolean> => {
    const work: string[] = []
    for (const n of gone) {
      const line = r.get().lines[n - 1]
      const files = await r.changes(n).catch(() => null)
      if (files === null || files.length > 0)
        work.push(
          `${line?.mark} ${line?.model}: ${files === null ? 'its changes cannot be listed' : `${count(files.length, 'file')} changed`}`,
        )
    }
    if (work.length > 0) {
      const yes = await ctx.confirm({
        title: kept
          ? `Drop the other ${gone.length === 1 ? 'line' : `${gone.length} lines`}, their work with them?`
          : 'Drop every line, its work with it?',
        details: [...work, 'Their worktrees are deleted. That cannot be undone.'],
        keys: 'y drop them · n keep the worktrees',
        piped: 'Nothing is dropped from piped input.',
      })
      if (!yes) return false
    }
    await remove(r, gone)
    return true
  }
  /** One that will not go is named, and stops nothing: what was decided holds. */
  const remove = async (r: Race, gone: number[]) => {
    const stay: number[] = []
    for (const n of gone) await r.remove(n).catch(() => stay.push(n))
    if (stay.length > 0)
      ctx.notice(
        'warn',
        `Could not delete ${left(r, stay)}. git worktree remove --force deletes one.`,
      )
  }
  const over = () => {
    race = null
    ctx.set({ race: null })
  }
  const others = (r: Race, n: number) =>
    r
      .get()
      .lines.map((l) => l.n)
      .filter((other) => other !== n)
  const left = (r: Race, lines: number[]) => lines.map((n) => r.tree(n).dir).join(', ')

  const keep = async () => {
    const r = race
    if (!r || keeping) return
    if (ctx.state().busy) return ctx.notice('info', 'Wait for the turn here to end, then keep it.')
    keeping = true
    try {
      const n = r.get().picked
      const line = r.get().lines[n - 1]
      if (!line) return
      await r.stop()
      const session = ctx.session()
      const where = { cwd: ctx.cwd, shellDir: ctx.state().header.shell, home: ctx.home }
      let begun = 0
      const files = await bring(
        where,
        r.tree(n),
        join(session.dir, 'race.patch'),
        async (paths) => {
          // A turn of its own, so /rewind takes the race's work out again as it takes any turn's.
          begun = await session.beginTurn(`${KEPT}${line.model}`)
          for (const path of paths) await session.snapshot(path)
        },
      )
      if (begun) {
        await session.save(session.state)
        // What it cost is counted with the race, beside the turns.
        const done = {
          steps: did[n]?.steps ?? 0,
          added: files.reduce((sum, f) => sum + f.added, 0),
          removed: files.reduce((sum, f) => sum + f.removed, 0),
          files: files.map((f) => f.path),
          usd: null,
          crossings: did[n]?.crossings ?? [],
          ...(full && { full: true as const }),
        }
        await saveTurn(session, begun, done).catch(() => {})
      }
      ctx.notice(
        'ok',
        files.length > 0
          ? `Kept ${line.mark} ${line.model}: ${count(files.length, 'file')} changed here, not committed. /rewind undoes it.`
          : `${line.mark} ${line.model} changed nothing, so nothing was brought in.`,
      )
      await remove(r, [n])
      const rest = others(r, n)
      if (!(await drop(r, rest, n))) {
        for (const other of rest) {
          await r.leave(other)
          await forgetWorktree(where, r.tree(other))
        }
        ctx.notice(
          'info',
          `The other worktrees stay: ${left(r, rest)}. git worktree remove deletes one.`,
        )
      }
      await ctx.turnsChanged()
      over()
      if (files.length === 0) return
      hold(
        `I raced other models on this: "${r.get().task.split('\n')[0]}". I kept the work of ${line.model}, which changed ${files.map((f) => f.path).join(', ')}. Read them again before you change them.\n\n`,
      )
      // A lap here, as the checks find it now: a rewind takes it back as it takes the files.
      turn = begun
      follower?.take(line.laps, files, `Kept ${line.mark} ${line.model} from the race.`)
      checks(async (run) => follower?.finish(run))
    } catch (error) {
      ctx.notice('needsYou', error instanceof Error ? error.message : String(error))
    } finally {
      keeping = false
    }
  }

  const stopRace = async () => {
    const r = race
    if (!r || keeping) return
    keeping = true
    try {
      const running = r.get().lines.some((l) => l.is === 'running')
      await r.stop()
      // The first esc only stops: what the lines made can still be kept.
      if (running)
        return ctx.notice(
          'info',
          'The race is stopped. enter keeps the line chosen, esc drops them all.',
        )
      const all = r.get().lines.map((l) => l.n)
      if (!(await drop(r, all))) return
      over()
      ctx.notice('info', 'The race is dropped; your files are as they were.')
    } finally {
      keeping = false
    }
  }

  const diff = async () => {
    const r = race
    if (!r) return
    const { lines, picked } = r.get()
    const one = lines[picked - 1]
    // Against the best of the others: the one with least open.
    const other = lines
      .filter((l) => l.n !== picked)
      .sort((a, b) => a.open.length - b.open.length)[0]
    if (!one || !other) return
    const where = { cwd: ctx.cwd, shellDir: ctx.state().header.shell, home: ctx.home }
    const text = (await patchOf(where, r.tree(one.n), r.tree(other.n))).toString('utf8')
    patchRace({
      diff: {
        title: `${one.mark} ${one.model} against ${other.mark} ${other.model}`,
        lines: text ? named(text.trimEnd().split('\n')) : ['The two lines hold the same files.'],
        scroll: 0,
      },
    })
  }

  const runRace = async (models: string[], task: string) => {
    const s = get()
    if (!s?.rest) return
    // A turn began while the models were chosen.
    if (ctx.state().busy) return ctx.notice('info', WAIT)
    const rest = { open: s.open, ms: s.rest.ms }
    const budget = ctx.budget()
    const spent = ctx.usage().usd
    const share = budget === undefined ? undefined : budget - spent
    if (share !== undefined && share <= 0)
      return ctx.notice('warn', 'The budget is spent, so no race runs. Raise it with /budget.')
    // Every line starts from the files as they are: how they stand now is where each begins.
    let view: RaceState | null = null
    let due = false
    const draw = () => {
      due = false
      const now = ctx.state().race
      if (!now || !view) return
      const landed = now.waits !== null && view.lines[now.waits - 1]?.is !== 'running'
      if (landed) race?.pick(now.waits as number)
      ctx.set({
        race: {
          ...now,
          ...view,
          ...(landed && { waits: null, picked: now.waits as number, at: null }),
        },
      })
      if (landed) {
        const line = view.lines[(now.waits as number) - 1]
        ctx.notice(
          'info',
          `${line?.mark} ${line?.model} has landed: ${count(line?.open.length ?? 0, 'check')} open.`,
        )
      }
    }
    did = []
    full = ctx.state().status.full === true
    opening = true
    // As the work in progress, so nothing else begins before the race does.
    o.start(async (signal) => {
      try {
        started(
          await startRace({
            cwd: ctx.cwd,
            home: ctx.home,
            shellDir: ctx.state().header.shell,
            models,
            task,
            checks: ctx.state().checks,
            rest,
            folderFiles: ctx.state().folder.trusted,
            effort: ctx.session().meta.effort,
            budgetUsd: share,
            secrets: ctx.secrets(),
            sendFor: ctx.sendFor,
            contain: o.contain,
            hosts: o.hosts,
            spent: o.spent,
            asker: o.asker,
            now: ctx.now,
            signal,
            onStep(n, crossings, step) {
              const was = did[n] ?? { steps: 0, crossings: [] }
              did[n] = { steps: was.steps + 1, crossings: [...was.crossings, ...crossings] }
              o.crossed(crossings, step)
            },
            // Three lines' events at once: drawn a few times a second, not each.
            onChange(next) {
              view = next
              if (due) return
              due = true
              setTimeout(draw, 125)
            },
          }),
        )
      } catch (error) {
        if (!signal.aborted) throw error
        ctx.notice('info', 'The race was stopped before it began.')
      } finally {
        opening = false
      }
      // What was typed meanwhile goes back to the input: it is no turn beside the race.
      return false
    })
  }

  const raceFor = async (args: string) => {
    if (ctx.origin === 'remote' || ctx.plain || ctx.piped)
      return ctx.notice('info', '/race runs in the Section, in a terminal window.')
    if (race) return ctx.notice('info', 'A race runs already: enter keeps a line, esc stops it.')
    if (opening) return ctx.notice('info', 'A race is about to begin.')
    if (ctx.state().busy) return ctx.notice('info', WAIT)
    if (ctx.state().status.plan)
      return ctx.notice('info', 'Plan mode writes nothing, so nothing can race. /plan leaves it.')
    const m = /^(\d+)?\s*([\s\S]*)$/.exec(args)
    const lines = m?.[1] === undefined ? 3 : Number(m[1])
    if (lines < 2 || lines > MARKS.length)
      return ctx.notice('info', `/race takes 2 or 3 lines: /race 3 makes the totals right.`)
    if (!get()?.rest) {
      open()
      if (!get()) return
      ctx.notice('info', 'The checks run first, to know where the lines start; then /race again.')
      return
    }
    patch({ shown: true })
    const s = get() as SectionState
    const aim = s.aim === null ? undefined : s.sectors[s.aim]?.name
    const task = m?.[2]?.trim()
      ? `${m[2].trim()}\n\nCheck it with: ${ctx
          .state()
          .checks.map((c) => c.command)
          .join(', ')}.`
      : s.open.length > 0
        ? closeAll(ctx.state().checks, s.open, aim)
        : ''
    if (!task)
      return ctx.notice(
        'info',
        'Nothing is open. Say what should be true: /race 3 add a discount code.',
      )
    await chooseModels(ctx, lines, (models) => runRace(models, task))
  }

  const askLeft = async () => {
    const { cwd, home } = ctx
    const all = await leftWorktrees({ home, cwd, session: basename(ctx.session().dir) })
    // One with a branch checked out has become the person's: a race's never has one.
    const found = all.filter(({ tree }) => /^(@|$)/.test(branchOf(tree.dir) ?? ''))
    if (found.length === 0) return
    const body: string[] = []
    for (const { where, tree } of found) {
      const files = tree.base ? await changesIn(where, tree).catch(() => null) : []
      const holds =
        files === null ? 'its changes cannot be listed' : `${count(files.length, 'file')} changed`
      body.push(`${tree.dir}   ${tree.base ? holds : 'never finished, no work in it'}`)
    }
    const title = `A race here left ${count(found.length, 'worktree')}`
    const { busy, picker, card } = ctx.state()
    // Work has begun meanwhile: named now, asked at the next start.
    if (busy || picker || card) return ctx.notice('info', [`${title}:`, ...body].join('\n'))
    const dirs = (left: typeof found) => left.map(({ tree }) => tree.dir).join(', ')
    await new Promise<void>((done) => {
      ctx.picker(
        {
          kind: 'left',
          title: `${title}. Remove ${found.length === 1 ? 'it' : 'them'}?`,
          body,
          rows: [
            { id: 'keep', label: 'Keep', detail: 'not asked again' },
            { id: 'remove', label: 'Remove', detail: 'with the work in it; asks once more' },
          ],
        },
        async (id) => {
          const stay: typeof found = []
          try {
            // Words typed as the list opened can choose a row: what cannot be undone asks on a card of its own.
            const sure =
              id !== 'remove' ||
              (await ctx.confirm({
                title: `Delete ${count(found.length, 'worktree')}, the work in ${found.length === 1 ? 'it' : 'them'} too?`,
                details: [...body, 'That cannot be undone.'],
                keys: 'y delete · n not now',
                piped: 'Nothing is deleted from piped input.',
              }))
            if (!sure) return
            for (const one of found) {
              if (id !== 'remove') await forgetWorktree(one.where, one.tree)
              else await removeWorktree(one.where, one.tree).catch(() => stay.push(one))
            }
            if (id !== 'remove')
              ctx.notice('info', `Kept ${dirs(found)}. git worktree remove deletes one.`)
            else if (stay.length > 0)
              ctx.notice(
                'warn',
                `Could not delete ${dirs(stay)}. git worktree remove --force deletes one.`,
              )
            else ctx.notice('ok', `Removed ${dirs(found)}.`)
          } finally {
            done()
          }
        },
        // esc is no answer: asked again at the next start.
        done,
      )
    })
  }

  return {
    following: () => follower !== null,
    step: (step, change) => follower?.step(step, change),
    said: (text) => follower?.said(text),
    used: (u) => follower?.used(u),
    crossed: (to) => follower?.crossed(to),
    async after(e, run, home, signal, n) {
      turn = n
      if (!follower || waiting) return
      if (await follower.after(e, checked(run, signal), home)) await holdIsland(signal)
    },
    finish(signal) {
      const f = follower
      if (!f || signal.aborted) return undefined
      if (waiting) {
        waiting = false
        f.drop()
        return o.commands(signal, (run) => f.measure(checked(run, signal)))
      }
      if (f.get().now) {
        // An ended turn goes round no more, so nothing is held here: only the lap is counted.
        return o.commands(signal, (run) => f.finish(checked(run, signal)))
      }
      return undefined
    },
    halt() {
      void race?.stop()
    },
    reload(another) {
      if (!follower) return
      if (another) {
        const shown = get()?.shown === true
        follower = null
        ctx.set({ section: null })
        if (shown) open()
        return
      }
      if (told) o.unhold(told)
      told = ''
      const { rest, laps } = readLaps(ctx.session().dir)
      follower.load(rest, laps)
      patch({ at: null, unfolded: false, island: null })
    },
    race: raceFor,
    askLeft,
    tell(text, n) {
      if (!race) return false
      const { lines, picked } = race.get()
      const line = lines[(n ?? picked) - 1]
      const told = race.tell(n ?? picked, text)
      ctx.notice(
        'info',
        told
          ? `Told ${line?.mark} ${line?.model}, after its next step.`
          : `${line?.mark} ${line?.model} does not run any more. enter keeps it, 1 2 3 choose another.`,
      )
      return told
    },
    act(action) {
      const s = get()
      const view = ctx.state().race
      const line = view?.lines[view.picked - 1]
      const laps = line ? line.laps : (s?.laps ?? [])
      const at = view ? view.at : (s?.at ?? null)
      switch (action.type) {
        case 'toggle':
          return s?.shown ? patch({ shown: false }) : open()
        case 'walk': {
          if (laps.length === 0) return
          const i = laps.findIndex((lap) => lap.n === at)
          // The first step back lands on the newest lap; one past it is the run as it goes.
          const next = i < 0 ? (action.by < 0 ? laps.length - 1 : 0) : i + action.by
          const n = laps[next]?.n ?? (next >= laps.length && !s?.unfolded ? null : at)
          return view ? patchRace({ at: n }) : patch({ at: n, scroll: 0 })
        }
        case 'scroll':
          if (view?.diff)
            return patchRace({
              diff: {
                ...view.diff,
                scroll: Math.max(
                  0,
                  Math.min(view.diff.lines.length - 1, view.diff.scroll + action.by),
                ),
              },
            })
          return s && patch({ scroll: Math.max(0, s.scroll + action.by) })
        case 'unfold':
          return patch({ unfolded: true, scroll: 0 })
        case 'back':
          if (view?.diff) return patchRace({ diff: null })
          if (view && view.at !== null) return patchRace({ at: null })
          if (s?.unfolded) return patch({ unfolded: false })
          if (s?.at != null) return patch({ at: null })
          return patch({ aim: null })
        case 'rewind': {
          const lap = s?.laps.find((l) => l.n === s.at)
          if (!lap) return
          const { point } = lap
          if (point === undefined)
            return ctx.notice(
              'info',
              `Lap ${lap.n} was not marked, so there is no going back to it.`,
            )
          if (ctx.session().turn < point)
            return ctx.notice('info', `The files are as lap ${lap.n} left them already.`)
          return o.track(rewindAsk(ctx, point, lap.n))
        }
        case 'aim': {
          if (!s || s.sectors.length === 0) return
          // Round the rim by the clock's own way back: the next arc counterclockwise that holds a check open, or
          // simply the next while none does.
          const counts = openBySector(s.sectors, s.open)
          const order = s.sectors
            .map((sector, i) => ({ i, at: middle(sector) }))
            .filter(({ i }) => s.open.length === 0 || (counts[i] ?? 0) > 0)
            .sort((a, b) => a.at - b.at)
          const now = order.findIndex((x) => x.i === s.aim)
          return patch({ aim: order[(now + 1) % order.length]?.i ?? null })
        }
        case 'closeAll': {
          if (!s) return
          const aim = s.aim === null ? undefined : s.sectors[s.aim]?.name
          patch({ aim: null })
          if (ctx.state().busy) {
            if (!aim) return
            const text = `Work on ${aim} next.`
            return ctx.set({ queue: [...ctx.state().queue, { text, steer: true }] })
          }
          if (s.open.length > 0) ctx.send(closeAll(ctx.state().checks, s.open, aim))
          return
        }
        case 'copy': {
          const lap = s?.laps.find((l) => l.n === s.at)
          const text = (lap?.steps ?? [])
            .flatMap((step) =>
              step.diff
                ? [
                    `${step.name} ${step.summary}`,
                    ...step.diff.lines.map((l) =>
                      l.kind === 'gap'
                        ? '…'
                        : `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${l.text}`,
                    ),
                    '',
                  ]
                : [],
            )
            .join('\n')
          if (!lap || !text) return ctx.notice('info', 'That lap kept no change to copy.')
          return o.track(
            ctx
              .copy(text)
              .then((how) =>
                ctx.notice(
                  how ? 'ok' : 'warn',
                  how
                    ? `Copied the changes of lap ${lap.n} (${how}).`
                    : 'The clipboard could not be reached.',
                ),
              ),
          )
        }
        case 'keep':
          return o.track(keep())
        case 'diff':
          return o.track(diff())
        case 'wait': {
          const other = view?.lines.find((l) => l.n !== view.picked && l.is === 'running')
          return other
            ? patchRace({ waits: other.n })
            : ctx.notice('info', 'No other line runs any more.')
        }
        case 'pick':
          race?.pick(action.n)
          return patchRace({ picked: race?.get().picked ?? 1, at: null, diff: null })
        case 'stopRace':
          return o.track(stopRace())
      }
    },
    async close() {
      const r = race
      if (!r) return []
      keeping = true
      await r.stop()
      const kept: number[] = []
      for (const { n } of r.get().lines) {
        const files = await r.changes(n).catch(() => null)
        // Nobody is there to ask any more: what holds work stays.
        if (files === null || files.length > 0) {
          kept.push(n)
          await r.leave(n).catch(() => {})
        } else await r.remove(n).catch(() => kept.push(n))
      }
      race = null
      return kept.length > 0
        ? [
            `The race left ${count(kept.length, 'worktree')} with changes: ${left(r, kept)}. git worktree remove deletes one.`,
          ]
        : []
    },
  }
}

/** The file a lap changed most, with the line its last change there begins on; null when it is gone. */
export function placeOfLap(state: State): { path: string; line: number } | null {
  const lap = state.section?.laps.find((l) => l.n === state.section?.at)
  const path = lap?.files[0]?.path
  if (!lap || !path) return null
  const full = join(state.header.cwd, path)
  if (!existsSync(full)) return null
  const diff = lap.steps.findLast((x) => x.diff && x.summary.endsWith(path))?.diff
  let line = diff?.startLine ?? 1
  for (const l of diff?.lines ?? []) {
    if (l.kind === 'add' || l.kind === 'del') break
    line += l.kind === 'gap' ? l.skip : 1
  }
  return { path: full, line }
}
