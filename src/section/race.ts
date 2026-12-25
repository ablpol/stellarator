// `/race N`: the same work given to N models at once, each in a git worktree of its own (worktrees.ts), with a session,
// a sandbox and a budget of its own. Every line obeys what a turn here obeys: the same questions go to the same
// person, the hosts already open to this project are open to it, and what it may spend is its share of what is left.

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { Send } from '../providers/shared.js'
import {
  type CommandEnd,
  type LeftJob,
  type RunCommand,
  runTurn,
  type ToolEvent,
  type TurnOptions,
  withCommands,
} from '../run.js'
import type { Asker } from '../safety/ask.js'
import { type Containment, type Crossing, gateOf, unguarded } from '../safety/containment.js'
import { openSession, type Session } from '../session/session.js'
import { groupLives, shellCwd, startedAfter, stopLeft } from '../tools/shell.js'
import type { Check, OpenCheck } from './checks.js'
import { type Followed, type Follower, follow } from './follow.js'
import type { Island, Rest } from './laps.js'
import { changeOf, lapStep } from './steps.js'
import { changesIn, openWorktrees, removeWorktree, type Worktree } from './worktrees.js'

export const MARKS = ['●', '○', '◇'] as const
/** A line that closed nothing in this many turns has said its last word. */
const EMPTY_TURNS = 1

export interface RaceLine extends Followed {
  /** 1, 2 or 3: the key that picks it. */
  n: number
  mark: (typeof MARKS)[number]
  /** `provider/model`. */
  model: string
  /** The worktree's folder. */
  dir: string
  /** `running`; or how it ended: nothing left open, going round, its own end, or stopped here. */
  is: 'running' | 'on axis' | 'island' | 'done' | 'stopped' | 'failed'
  /** Why it ended, in words, when that says more. */
  why?: string
  island: Island | null
  usd: number | null
  end?: number
}

export interface RaceState {
  startedAt: number
  /** What every line was asked. */
  task: string
  rest: Rest
  lines: RaceLine[]
  /** The line the keys act on. */
  picked: number
}

export interface Race {
  get(): RaceState
  pick(n: number): void
  /** A message for one line, taken after its next step. */
  tell(n: number, text: string): boolean
  /** Stops every line, and settles once none runs. */
  stop(): Promise<void>
  /** The files a line changed. */
  changes(n: number): Promise<string[]>
  tree(n: number): Worktree
  /** Closes a line's session and sandbox; its worktree stays on disk. */
  leave(n: number): Promise<void>
  /** The same, and removes its worktree. */
  remove(n: number): Promise<void>
  /** Settles once no line runs. */
  ended: Promise<void>
}

/** What a model's call used, as `runTurn` tells it. */
export type RaceUsage = Parameters<NonNullable<TurnOptions['onUsage']>>[0]

export interface RaceOptions {
  cwd: string
  home: string
  /** The shell folder of the session here, where its trusted repository is remembered. */
  shellDir: string
  models: string[]
  task: string
  checks: readonly Check[]
  /** How the checks stand here now: every line starts from the same files. */
  rest: Rest
  /** Settings a turn here runs with. */
  folderFiles: boolean
  effort?: string | undefined
  budgetUsd?: number | undefined
  secrets: readonly string[]
  sendFor(model: string): Send | Promise<Send>
  /** The sandbox for a line's session; null in Full access, which a line then has too. */
  contain(sessionDir: string, cwd: string): Promise<Containment | null>
  /** The hosts always open to this project. */
  hosts(): readonly string[]
  /** Asks the person (or Auto) as a turn here does. */
  asker: Asker
  now(): number
  /** Stops the race before it begins, while its worktrees are made; `Race.stop` does after. */
  signal: AbortSignal
  /** Each call's use, as it ends. */
  spent(model: string, u: RaceUsage): Promise<void>
  /** A step of line `n` ended: where it went past the sandbox or was held, and the step as its row says it. */
  onStep(n: number, crossings: Crossing[], step: string): void
  onChange(state: RaceState): void
}

/** The person's rules here, for a line: what this project always allows is not asked again; the card says who asks. */
export function lineAsker(
  asker: Asker,
  line: number,
  who: string,
  hosts: () => readonly string[],
): Asker {
  return {
    get auto() {
      return asker.auto === true
    },
    async ask(request, signal) {
      if (request.kind === 'network_host' && request.target && request.options.includes('once')) {
        const gate = gateOf(request.target)
        if (hosts().some((host) => gateOf(host) === gate)) return 'once'
      }
      // "Always" would be remembered for a worktree that goes, so it is not offered.
      const options = request.options.filter((answer) => answer !== 'always')
      return asker.ask(
        {
          ...request,
          id: `${who}: ${request.id}`,
          line,
          options,
          details: [...(request.details ?? []), `asked by ${who}`],
        },
        signal,
      )
    },
    refusal: (id) => asker.refusal?.(`${who}: ${id}`) ?? asker.refusal?.(id),
    permitted: (id) => asker.permitted?.(`${who}: ${id}`) ?? false,
    refused: (what, path, why) => asker.refused?.(what, path, why),
  }
}

/** Tells whether a job's group still runs. Once its command ended, its pid may name a process that started later. */
const livesOf = (job: LeftJob) => {
  let done = false
  const end = () => {
    done = true
  }
  void job.ended.then(end, end)
  return () => groupLives(job.pid) && !(done && startedAfter(job.pid, job.started))
}

const readOr = (path: string) => {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

export async function startRace(o: RaceOptions): Promise<Race> {
  const where = { cwd: o.cwd, shellDir: o.shellDir, home: o.home }
  mkdirSync(o.shellDir, { recursive: true, mode: 0o700 })
  const trees = await openWorktrees({ ...where, count: o.models.length })
  if (o.signal.aborted) {
    for (const tree of trees) await removeWorktree(where, tree)
    throw o.signal.reason
  }
  const stop = new AbortController()
  const startedAt = o.now()
  let state: RaceState = {
    startedAt,
    task: o.task,
    rest: o.rest,
    picked: 1,
    lines: o.models.map((model, i) => ({
      n: i + 1,
      mark: MARKS[i] ?? '●',
      model,
      dir: trees[i]?.dir ?? '',
      is: 'running',
      island: null,
      usd: 0,
      rest: o.rest,
      open: o.rest.open,
      laps: [],
      now: null,
      checking: null,
    })),
  }
  const set = (patch: Partial<RaceState>) => {
    state = { ...state, ...patch }
    o.onChange(state)
  }
  const line = (n: number, patch: Partial<RaceLine>) =>
    set({ lines: state.lines.map((l) => (l.n === n ? { ...l, ...patch } : l)) })
  const told = o.models.map((): string[] => [])
  const opened: { session?: Session; containment?: Containment | null }[] = o.models.map(() => ({}))
  /** What ends the jobs each line left running (a server it started). */
  const ends = o.models.map((): (() => Promise<void>)[] => [])
  const share = o.budgetUsd === undefined ? undefined : o.budgetUsd / o.models.length

  const run = async (n: number): Promise<void> => {
    const tree = trees[n - 1] as Worktree
    const model = o.models[n - 1] as string
    const mine = opened[n - 1] as (typeof opened)[number]
    const session = await openSession({ home: o.home, cwd: tree.cwd, local: true })
    mine.session = session
    await session.setModel(model, { effort: o.effort })
    const containment = await o.contain(session.dir, tree.cwd)
    mine.containment = containment
    const signal = stop.signal
    const who = `${MARKS[n - 1]} ${model.slice(model.indexOf('/') + 1)}, in ${relative(o.cwd, tree.dir) || tree.dir}`
    const asker = lineAsker(o.asker, n, who, o.hosts)
    const halt = new AbortController()
    const laps: Follower = follow({
      cwd: tree.cwd,
      checks: o.checks,
      now: o.now,
      onChange: (followed) => line(n, followed),
    })
    laps.load(o.rest, [])
    let usd: number | null = 0
    const before = new Map<string, string | null>()
    const pathOf = (args: Record<string, unknown>) =>
      typeof args.path === 'string'
        ? resolve(shellCwd(join(session.dir, 'shell'), tree.cwd), args.path)
        : null
    const send = await o.sendFor(model)
    /** The line holds itself when its laps only go round. */
    const looped = () => {
      const island = laps.island()
      if (!island) return false
      line(n, { island, is: 'island', why: `period ${island.period}` })
      halt.abort(new DOMException('It went round without closing a check.', 'AbortError'))
      return true
    }
    let text = ''
    let prompt = o.task
    let empty = 0
    /** Those of the step under way. */
    let crossings: Crossing[] = []
    while (!signal.aborted) {
      const at = laps.get().open.length
      const left = share === undefined || usd === null ? undefined : share - usd
      if (left !== undefined && left <= 0)
        return line(n, { is: 'done', why: 'its budget is spent' })
      await session.beginTurn(prompt)
      const all = AbortSignal.any([signal, halt.signal])
      const result = await runTurn({
        prompt,
        model: model.slice(model.indexOf('/') + 1),
        send,
        session,
        home: o.home,
        cwd: tree.cwd,
        folderFiles: o.folderFiles,
        effort: o.effort,
        budgetUsd: left,
        secrets: o.secrets,
        signal: all,
        asker,
        containment,
        onLeftRunning(jobs) {
          for (const job of jobs) {
            const lives = livesOf(job)
            ends[n - 1]?.push(() => stopLeft(job, lives))
          }
        },
        steer: () => (told[n - 1] as string[]).splice(0),
        onEvent(e) {
          if (e.type === 'response.output_text.delta') text += String(e.delta ?? '')
        },
        onUsage(u) {
          usd = usd === null || u.cost === undefined ? null : usd + u.cost
          laps.used(u)
          void o.spent(model, u).catch(() => {})
          line(n, { usd })
        },
        onCrossing(c) {
          crossings.push(c)
          if (c.open) laps.crossed(c.to)
        },
        onTool(e) {
          const path = pathOf(e.args)
          if (e.phase === 'start') {
            laps.said(text)
            text = ''
            if (e.name === 'write' && path) before.set(e.callId, readOr(path))
            return
          }
          const past = !containment && unguarded(e, path, [tree.cwd], join(session.dir, 'shell'))
          if (past) crossings.push(past)
          o.onStep(n, crossings, e.summary)
          crossings = []
          const change = changeOf(e, before.get(e.callId) ?? null)
          before.delete(e.callId)
          const file = path && relative(tree.cwd, path)
          laps.step(
            lapStep(e, change),
            change && file && !file.startsWith('..') ? { path: file, ...change } : undefined,
          )
        },
        async afterTool(e: Extract<ToolEvent, { phase: 'end' }>, runCheck: RunCommand, home) {
          if (await laps.after(e, checked(runCheck, all), home)) looped()
        },
      })
      laps.said(text)
      text = ''
      if (all.aborted) break
      if (result.reason === 'max_usd') return line(n, { is: 'done', why: 'its budget is spent' })
      if (laps.get().now)
        await withCommands(
          { cwd: tree.cwd, home: o.home, session, asker, secrets: o.secrets, signal, containment },
          (runCheck) => laps.finish(checked(runCheck, signal)),
        )
      if (looped() || signal.aborted) break
      const { open } = laps.get()
      if (open.length === 0) return line(n, { is: 'on axis' })
      empty = open.length < at ? 0 : empty + 1
      if (empty >= EMPTY_TURNS) return line(n, { is: 'done', why: 'it says it is done' })
      prompt = `${open.length} checks are still open:\n${named(open)}\nGo on until none is.`
    }
  }

  const ended = Promise.all(
    state.lines.map(async ({ n }) => {
      try {
        await run(n)
      } catch (error) {
        if (!stop.signal.aborted)
          line(n, { is: 'failed', why: error instanceof Error ? error.message : String(error) })
      }
      const at = state.lines[n - 1] as RaceLine
      line(n, {
        end: o.now(),
        now: null,
        checking: null,
        ...(at.is === 'running' && { is: 'stopped' }),
      })
    }),
  ).then(() => {})

  const leave = async (n: number) => {
    const mine = opened[n - 1]
    opened[n - 1] = {}
    // Nothing lists them once the line is gone.
    await Promise.all((ends[n - 1] ?? []).splice(0).map((end) => end()))
    await mine?.session?.close()
    await mine?.containment?.close()
  }

  return {
    get: () => state,
    pick(n) {
      if (state.lines.some((l) => l.n === n)) set({ picked: n })
    },
    tell(n, text) {
      if (state.lines[n - 1]?.is !== 'running') return false
      told[n - 1]?.push(text)
      return true
    },
    async stop() {
      stop.abort(new DOMException('The person stopped the race.', 'AbortError'))
      await ended
    },
    changes: (n) => changesIn(where, trees[n - 1] as Worktree),
    tree: (n) => trees[n - 1] as Worktree,
    leave,
    async remove(n) {
      await leave(n)
      const tree = trees[n - 1] as Worktree
      if (existsSync(tree.dir)) await removeWorktree(where, tree)
    },
    ended,
  }
}

/** A check stopped with its line says nothing about the project: the lap it would end is not one. */
export const checked =
  (run: RunCommand, signal: AbortSignal): RunCommand =>
  async (command): Promise<CommandEnd> => {
    signal.throwIfAborted()
    const end = await run(command)
    signal.throwIfAborted()
    return end
  }

const named = (open: readonly OpenCheck[]) =>
  open
    .slice(0, 40)
    .map((c) => `- ${c.check}: ${c.name}${c.file ? ` (${c.file})` : ''}`)
    .join('\n')
