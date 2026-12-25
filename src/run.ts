import { constants } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  type CompactionReport,
  compactSaved,
  HALTED_SUMMARY,
  JOB_FINISH_CHECK,
  JOB_MAX_STEPS,
  JOB_WRAP_UP,
  jobNote,
  type LoopCall,
  type LoopEnd,
  type LoopIo,
  type LoopSpec,
  REPEATED_CALL_SUMMARY,
  type ResponseEvent,
  ResponsesError,
  type ResponsesPart,
  requestLimitMs,
  runLoop,
  type ToolEnd,
  compactAt as windowCompactAt,
} from './engine/index.js'
import { type FunctionTool, ImageResult, ToolError } from './engine/tool.js'
import {
  instructionFiles,
  machineFacts,
  projectInstructions,
  stellaratorHome,
  systemPrompt,
} from './prompt.js'
import { KNOWN_MODELS, priceOf, shortModel } from './providers/prices.js'
import type { Send } from './providers/shared.js'
import { type Asker, headlessAsker } from './safety/ask.js'
import {
  type Containment,
  type Crossing,
  type Guard,
  openContainment,
} from './safety/containment.js'
import { hands } from './safety/hands.js'
import { redactor, secretValues } from './safety/redact.js'
import { type Session, writeAtomic } from './session/session.js'
import { openSources } from './session/sources.js'
import type { ToolEnv } from './tools/env.js'
import { fileTools } from './tools/files.js'
import { firstLine, type JobEnd, shellTools } from './tools/shell.js'

export interface TurnResult {
  status: 'done' | 'cancelled'
  reason: string
  text: string
  steps: number
  usage: { inputTokens: number; cachedTokens: number; outputTokens: number }
  costUsd: number | null
  durationMs: number
  sessionId: string
}

export interface Step {
  name: string
  summary: string
  durationMs: number
  ok: boolean
}

const STEPS = 200
/** Room for a provider's rate-limit waits, which only data frames, not waits, count against. */
const REQUEST_TIMEOUT_MS = 180_000
/** The address the loop posts to: the provider's `send` answers it and goes where it is set to. */
const LOOP_URL = 'https://provider.local'

/**
 * The most one reply may write: 64,000 tokens on a current model asked of Anthropic's API (the id
 * as Anthropic spells it), which all write that many (the claude-api skill's model table, read
 * 2026-11-28), else 32,000: Polytrope's gateway takes no more, and another endpoint refuses more
 * than its model writes. Haiku 4.5 keeps 32,000: its 200,000-token
 * window does not hold the 160,000 compaction waits for and 64,000 more. A reply the limit cuts in
 * the middle of a call loses the call. In a run of 89 Terminal-Bench tasks (2026-11-28, Haiku 5.5,
 * the limit not applied) six of 1,703 replies passed 32,000 tokens and none 64,000.
 */
export const maxOutputOf = (model: string): number =>
  KNOWN_MODELS.includes(model) && model !== 'claude-haiku-4-5' ? 64_000 : 32_000

/**
 * Compaction at 90,000 tokens for a model whose price steps up at 100,000, else at 160,000; with
 * a known context window (the gateway's list gives one), at most 60% of it.
 */
export const compactAt = (id: string, contextLength?: number | null): number => {
  // The gateway spells Anthropic's ids its own way (`anthropic/claude-haiku-5.5`).
  const model = id.replace(/^anthropic\//, '').replace(/\./g, '-')
  const step = priceOf(model, 0)?.inPerM !== priceOf(model, 100_001)?.inPerM ? 90_000 : 160_000
  return windowCompactAt(step, { contextLength: contextLength ?? null })
}

/** One line saying what a call worked on: the command's first line, the path or the job. */
export function summaryOf(call: LoopCall, redact = (text: string) => text): string {
  const args = (call.args ?? {}) as Record<string, unknown>
  const what = args.command ?? args.path ?? (args.job !== undefined ? `job ${args.job}` : '')
  // Redacted whole, then cut: a key cut first would no longer have its shape.
  return firstLine(redact(String(what)), 80)
}

/** The fields of a call both of its tool events carry: its summary redacted at its start as at its end. */
const toolFields = (call: LoopCall, redact: (text: string) => string) => ({
  callId: call.callId,
  name: call.name,
  summary: summaryOf(call, redact),
  args: (call.args ?? {}) as Record<string, unknown>,
})

/** The text of a response's messages. */
function textOf(output: Record<string, unknown>[]): string {
  return output
    .filter((item) => item.type === 'message' && Array.isArray(item.content))
    .flatMap((item) => item.content as { type?: string; text?: string }[])
    .filter((part) => part.type === 'output_text')
    .map((part) => part.text ?? '')
    .join('')
}

/** A call as it starts and as it ends, with what the interface needs to draw it. */
export type ToolEvent =
  | { phase: 'start'; callId: string; name: string; summary: string; args: Record<string, unknown> }
  | {
      phase: 'end'
      callId: string
      name: string
      summary: string
      args: Record<string, unknown>
      durationMs: number
      ok: boolean
      /** The tool's result as text, or the error's message. */
      output: string
    }

/** How a command the interface asked for ended, with all it printed; `code` is null when it was stopped. */
export interface CommandEnd {
  code: number | null
  output: string
}
export type RunCommand = (command: string) => Promise<CommandEnd>

/** What of a command's log is read back: the end of it, where a check says what failed. */
const CHECK_LOG_MAX = 4 * 1024 * 1024

/** Runs commands with the bash tool of `shell`, from the project's folder whatever folder the agent went to. */
function commandRunner(
  shell: ReturnType<typeof shellTools>,
  cwd: string,
  redact: (text: string) => string,
  signal: AbortSignal,
): RunCommand {
  const bash = shell.tools.find((tool) => tool.function.name === 'bash')?.function.execute
  let ran = 0
  return async (command) => {
    // In a shell of its own, so the agent's next command starts where its last one left it.
    const here = resolve(shell.cwd()) === resolve(cwd)
    const line = here ? command : `(cd '${cwd.replaceAll("'", `'\\''`)}' && ${command})`
    let said: string
    try {
      said = String(
        await bash?.({ command: line, wait_sec: 600 }, { callId: `check-${++ran}`, signal }),
      )
    } catch (error) {
      // Refused, or it could not start: that is what it says.
      return { code: null, output: redact(messageOf(error)) }
    }
    const code = /^exit code: (\d+)/.exec(said)?.[1]
    const job = Number(/^still running as job (\d+)/.exec(said)?.[1])
    if (job) {
      const stop = shell.tools.find((tool) => tool.function.name === 'bash_output')?.function
        .execute
      await stop?.({ job, stop: true }, { callId: `check-${ran}-stop`, signal })
    }
    // The result is cut for the model; the log has it all.
    const log = code === undefined ? undefined : shell.endedLogs().at(-1)
    const whole = log === undefined ? null : await endOf(log, CHECK_LOG_MAX)
    return {
      code: code === undefined ? null : Number(code),
      output: redact(whole ?? said.split('\n').slice(1).join('\n')),
    }
  }
}
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The last `max` bytes of a file that is only a file; null when it cannot be read. */
async function endOf(path: string, max: number): Promise<string | null> {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile()) return null
      const from = Math.max(0, info.size - max)
      const bytes = Buffer.alloc(info.size - from)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, from)
      return bytes.subarray(0, bytesRead).toString('utf8')
    } finally {
      await file.close()
    }
  } catch {
    return null
  }
}

/** What a call's end gives the interface to show: its result or its error, as text. */
function outputOf(ended: ToolEnd): string {
  if ('blocked' in ended) return ended.blocked.summary
  if ('deferred' in ended) return ''
  const value = 'error' in ended ? ended.error : ended.output
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.message
  const result = (value as { result?: unknown } | null)?.result
  return typeof result === 'string' ? result : (JSON.stringify(value) ?? '')
}

/** A job the turn left running, for the command to name. */
export interface LeftJob {
  number: number
  pid: number
  command: string
  /** Where its output goes on being written. */
  log: string
  /** Settles when its command ends, with how. */
  ended: Promise<JobEnd>
  /** When it started, in ms since the epoch. */
  started: number
  /** It runs in the sandbox, whose init ignores SIGTERM: it is stopped with SIGKILL (`stopCommand`). */
  sandboxed: boolean
}

/**
 * The ends that leave the agent's jobs running: its reply, and the time or money running out, since
 * in a job what is in place when the time ends is the result (a server the person asked for). Every
 * other end (an interrupt, an error, a doom loop, the output cap, the step limit) ends them.
 */
const KEEPS_JOBS = new Set(['reply', 'max_time', 'max_usd'])

/** What a turn had spent when it threw, by the error it threw. */
const spentBy = new WeakMap<object, TurnResult>()
/**
 * What the turn that threw `error` had spent (reason `error`), when it had counted a model call;
 * undefined for anything else, so the command can show the receipt after the error.
 */
export const turnOf = (error: unknown): TurnResult | undefined =>
  typeof error === 'object' && error !== null ? spentBy.get(error) : undefined

export interface TurnOptions {
  prompt: string | ResponsesPart[]
  model: string
  send: Send
  session: Session
  /** Stellarator's folder, which holds the session's: `<home>/sessions/<project>/<id>`. */
  home: string
  cwd: string
  /**
   * Whether the folder's instruction files load (the person trusts it, or nobody could be asked): false loads only
   * `<home>/AGENTS.md`, and takes the folder's files out of instructions stored with them.
   */
  folderFiles: boolean
  effort?: string
  timeMs?: number
  budgetUsd?: number
  /**
   * What the session spent elsewhere since this turn began (`/btw` calls beside it), read at each
   * budget check, so `budgetUsd` holds for the session and not only for this turn's own calls.
   */
  spentElsewhere?(): number
  maxSteps?: number
  signal: AbortSignal
  /** Who answers what the sandbox refuses; headless (every request refused) when left out. */
  asker?: Asker
  /**
   * Secrets that are not in the environment (the Polytrope device token), redacted by value as the
   * secret variables are.
   */
  secrets?: readonly string[]
  /**
   * The session's containment, which the caller closes; null runs commands without the sandbox, as
   * `--no-sandbox` asks. Left out, the turn opens one for itself and closes it when it ends.
   */
  containment?: Containment | null
  onEvent?(e: ResponseEvent): void
  onStep?(step: Step): void
  /** Passed to the loop: see LoopSpec.steer. */
  steer?(): string[]
  /** A call as it starts and as it ends, with what the interface needs to draw it. */
  onTool?(e: ToolEvent): void
  /**
   * After a call has ended and before anything else happens in the turn, which waits for it. `run` runs a command of
   * the interface's (a project's check) exactly as the agent's would run: through the turn's own bash tool, so the
   * same sandbox, cards and hidden values. `home`: the agent's own commands run in the project's folder now.
   */
  afterTool?(e: Extract<ToolEvent, { phase: 'end' }>, run: RunCommand, home: boolean): Promise<void>
  /** Each model call's size, compaction's own requests left out: the interface's context meter. */
  onUsage?(u: {
    inputTokens: number
    cachedTokens: number
    outputTokens: number
    cost: number | undefined
  }): void
  /** A crossing of the sandbox's edge, or a refusal of one, as the containment tells it. */
  onCrossing?(c: Crossing): void
  onLeftRunning?(jobs: LeftJob[]): void
  onJobs?(jobs: { kill(): void; current(): { log: string } | null }): void
  /** A warning the loop logged (a dropped stream asked again), as it happens. */
  onWarn?(message: string): void
  /** A compaction ran, or tried to: its sizes and whether it worked. */
  onCompacted?(report: CompactionReport): void
  /**
   * `/compact`: instead of a turn, the conversation is summarized now, keeping above all what this
   * names ('' for nothing in particular); `prompt` is not sent. Its end is `compacted` when it was,
   * `nothing` when nothing older than the newest turn would go.
   */
  compact?: string
  /** The model's context window, when known (a Polytrope model's, from the gateway's list). */
  contextLength?: number | null
  /**
   * `/compact`: called once the summary is in hand, just before the conversation it makes is saved;
   * a compaction that fails or is stopped never calls it.
   */
  onSummary?(): Promise<void>
  /**
   * `/btw`: a side question, asked while a turn may be at work. It runs on the conversation as saved,
   * with the same instructions and tools (so the cached prefix holds), and saves nothing: no state, and
   * no turn opened in the sandbox, which would close the turn at work. No tool runs: the loop stops at
   * its first call (`max_steps`). Its model call is recorded with `side: true`.
   */
  side?: boolean
  /**
   * Plan mode: the agent investigates and proposes, and changes no file. `edit` and `write` are not offered,
   * the guard refuses every write, and commands run only in the sandbox with the project read-only, reaching
   * only hosts already allowed (a new host is refused without asking); without the sandbox no command runs,
   * and `bash` is not offered either.
   */
  readOnly?: boolean
  /**
   * Files the person named with `@` in the message (`as`, as typed), read before the first call by
   * the turn's own `read` tool, through its guard: a secret file asks, a refused one stays a path. Each
   * one read goes after the message, as `read` gives it; lines `from` to `to` when given.
   */
  attach?: { path: string; from?: number; to?: number; as: string }[]
  /** What became of each file in `attach`: `reason` says why one was not attached. */
  onAttached?(results: { as: string; reason?: string }[]): void
}

/** The tools plan mode never offers. */
const planOmits = new Set(['edit', 'write'])

/** The note a plan-mode turn carries after the person's message. */
const planNote = (commands: boolean) =>
  `Plan mode: the person wants a plan, not changes. The project is read-only for this turn: edit and write are not offered${
    commands
      ? ', and commands run in the sandbox with the project mounted read-only, reaching only hosts already allowed (a new host is refused without asking)'
      : ', and without the sandbox no command runs'
  }. Investigate, then propose the plan as one numbered list, a step a line, each ending with the file it changes as (\`path\`); after it, a line "Would reach outside: ..." naming the hosts a step needs, or nothing, and a line "Not in this plan: ..." where something is left out. The person approves it, or leaves plan mode with /plan.`

/**
 * A side question's or a `/compact`'s guard: the tools are described as the turn's are, so the prefix stays the
 * cached one, and none of them may run (the loop never starts one; this refuses should it try). It opens no turn
 * in the containment, so a job left running is still judged by no open turn: it is never asked about.
 */
function sideGuard(containment: Containment): Guard {
  const refuse = (): never => {
    throw new ToolError('Not run:', 'a side question or a /compact runs no tools.')
  }
  return {
    sandboxed: 'platform' in containment.sandbox,
    writable: () => [],
    command: async () => refuse(),
    spec: refuse,
    callStarted() {},
    notes: () => [],
    read: async () => refuse(),
    write: async () => refuse(),
    trustRepo: async () => 'no',
  }
}

/**
 * One turn of a session: the person's prompt through the loop to a reply, a stop or an abort. A
 * new session's system prompt is built here and stored; a resumed one keeps what it stored, so the
 * cached prefix holds. Each model call's usage and each tool's end go to the session's events.
 * Jobs still running after an end in `KEEPS_JOBS` go to `onLeftRunning`; any other end ends them.
 * `onJobs` gets a way to kill every job at once, for a second interrupt that cannot wait, and the
 * log of the job a bash call waits on, for the interface's live tail. Every
 * tool's result, step and `tool_end` event has the values of secret-named variables redacted, and
 * with the sandbox on the known shapes of keys too.
 */
export async function runTurn(o: TurnOptions): Promise<TurnResult> {
  // The session's folder must be <home>/sessions/<project>/<id>: the guard keeps the project's trusted repo under
  // <home>, and a folder elsewhere would have it read another's records, or none.
  const home = resolve(o.home)
  if (dirname(dirname(resolve(o.session.dir))) !== join(home, 'sessions')) {
    throw new Error(`${o.session.dir} is not a session folder of ${home}`)
  }
  if (o.containment !== undefined) return turnWith(o, Promise.resolve(o.containment))
  // Opened while the system prompt is built.
  const opening = openContainment({ cwd: o.cwd, home, sessionDir: o.session.dir })
  // A failure to open is the turn's error, thrown where the turn awaits it.
  opening.catch(() => {})
  try {
    return await turnWith(o, opening)
  } finally {
    await opening.then(
      (containment) => containment.close(),
      () => {},
    )
  }
}

/** `value` with `redact` applied to every string in it; a picture's text too, never its bytes. */
function cleaned(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value)
  if (value instanceof ImageResult)
    return new ImageResult(cleaned(value.output, redact), value.images)
  if (Array.isArray(value)) return value.map((item) => cleaned(item, redact))
  if (value && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, cleaned(item, redact)]),
    )
  }
  return value
}

/** A tool whose results and errors pass through `redact`. */
function redacted(tool: FunctionTool, redact: (text: string) => string): FunctionTool {
  const { execute } = tool.function
  if (!execute) return tool
  return {
    ...tool,
    function: {
      ...tool.function,
      async execute(input, context) {
        try {
          return cleaned(await execute(input, context), redact)
        } catch (error) {
          if (error instanceof ToolError) {
            const next = error.message.slice(error.summary.length + 1)
            throw new ToolError(redact(error.summary), redact(next))
          }
          if (error instanceof Error) throw new Error(redact(error.message))
          throw cleaned(error, redact)
        }
      },
    },
  }
}

/** Starts each attached file's text in the message, so a replay can leave it out. */
export const ATTACHED = '<attached_file '

/**
 * The prompt with each of `o.attach` after it, read by `files`' own `read` (redacted, through the
 * turn's guard), so an attachment is what the model would have got by reading the file itself.
 */
async function attached(
  o: TurnOptions,
  files: FunctionTool[],
  redact: (text: string) => string,
): Promise<TurnOptions['prompt']> {
  if (!o.attach?.length) return o.prompt
  const read = files.find((tool) => tool.function.name === 'read')?.function.execute
  const results: { as: string; reason?: string }[] = []
  const texts: string[] = []
  for (const file of o.attach) {
    // Stopped while a card asked: nothing more is read, and the turn ends at once.
    if (o.signal.aborted || !read) break
    try {
      const output = await read(
        {
          path: file.path,
          ...(file.from !== undefined && { offset: file.from }),
          ...(file.to !== undefined && { limit: file.to - (file.from ?? 1) + 1 }),
        },
        { callId: `attach-${results.length}`, signal: o.signal },
      )
      if (typeof output !== 'string') {
        results.push({
          as: file.as,
          reason: 'a picture is sent with ctrl+v, or by pasting its path',
        })
        continue
      }
      texts.push(
        `${ATTACHED}path="${redact(file.as).replace(/["<>]/g, '')}">\n${output}\n</attached_file>`,
      )
      results.push({ as: file.as })
    } catch (error) {
      if (o.signal.aborted) break
      // What the read tool found, without its hint to the model.
      const reason =
        error instanceof ToolError
          ? error.summary
          : error instanceof Error
            ? error.message
            : String(error)
      results.push({ as: file.as, reason })
    }
  }
  o.onAttached?.(results)
  if (texts.length === 0) return o.prompt
  const parts = texts.map((text) => ({ type: 'input_text' as const, text }))
  return typeof o.prompt === 'string'
    ? [{ type: 'input_text', text: o.prompt }, ...parts]
    : [...o.prompt, ...parts]
}

/** The largest log redacted at a turn's end: a bigger one is not read into memory, and stays as it is. */
const REDACT_MAX = 64 * 1024 * 1024

/**
 * Rewrites the log at `path` through `redact`, by a private copy renamed over it; untouched when clean. Never
 * throws: a log it cannot read, or one too big, gives `warn` the reason it was not redacted (one that is gone
 * needs none).
 */
async function redactFile(
  path: string,
  redact: (text: string) => string,
  warn: (message: string) => Promise<void>,
): Promise<void> {
  try {
    const size = (await stat(path).catch(() => undefined))?.size
    if (size === undefined) return
    if (size > REDACT_MAX) return warn(`${path} was not redacted: it is larger than 64 MB.`)
    const text = await readFile(path, 'utf8')
    const clean = redact(text)
    if (clean !== text) await writeAtomic(path, clean)
  } catch (error) {
    await warn(`${path} was not redacted: ${(error as Error).message}`)
  }
}

/** What the tools of a turn, or of a command run between turns (`withCommands`), work with. */
async function toolEnv(
  o: Pick<TurnOptions, 'cwd' | 'home' | 'session'>,
  containment: Containment | null,
  guard: Guard | undefined,
  { deadlineMs, record }: { deadlineMs?: number | undefined; record: Session['event'] },
): Promise<ToolEnv> {
  const { session } = o
  // Without the sandbox the files a turn reads from outside are still recorded, should it be resumed with it.
  const sources = containment ? undefined : await openSources(session.dir)
  return {
    cwd: o.cwd,
    stateDir: join(session.dir, 'shell'),
    deadlineMs,
    // The snapshot keys on the path: one spelling per file.
    beforeWrite: (path, from, command) => session.snapshot(resolve(path), from, command),
    personChanged: (event) => record({ type: 'person_files', ...event }),
    ...(guard && {
      guard,
      // The person's uncommitted work, which sandboxed commands may not change (in a git project). The guard keeps
      // its own record of the agent's writes in <session>/shell/wrote.jsonl, written by edit and write at the
      // moment of each write. The rewind ledger is <session>/files/ (index.jsonl and written.jsonl), written by the
      // session at each save. Neither reads the other, and a rewind changes only its ledger: the guard needs
      // every write the agent made, the rewind only those of turns not yet undone.
      hands: hands({
        project: o.cwd,
        stateDir: join(session.dir, 'shell'),
        home: resolve(o.home),
      }),
    }),
    ...(sources && { sourced: (path: string) => sources.add(`file: ${path}`) }),
  }
}

/**
 * Between turns: opens a turn of the containment, gives `work` a way to run commands in it as the agent's would run
 * (`RunCommand`), and closes it. Nothing is said to a model. Without the sandbox (`containment` null, Full access) they
 * run as the agent's would then.
 */
export async function withCommands<T>(
  o: Pick<
    TurnOptions,
    | 'cwd'
    | 'home'
    | 'session'
    | 'asker'
    | 'secrets'
    | 'signal'
    | 'readOnly'
    | 'onCrossing'
    | 'onJobs'
  > & { containment: Containment | null },
  work: (run: RunCommand) => Promise<T>,
): Promise<T> {
  const ended = new AbortController()
  const guard = o.containment?.turn({
    asker: o.asker ?? headlessAsker(new Set()),
    signal: AbortSignal.any([o.signal, ended.signal]),
    ...(o.readOnly && { readOnly: true }),
    ...(o.onCrossing && { onCrossing: (c) => o.onCrossing?.(c) }),
  })
  const redact = redactor({
    values: [...secretValues(process.env), ...(o.secrets ?? [])],
    patterns: o.containment !== null,
  })
  const record: Session['event'] = (e) => o.session.event(e)
  const shell = shellTools(await toolEnv(o, o.containment, guard, { record }))
  o.onJobs?.({ kill: shell.kill, current: shell.current })
  try {
    return await work(commandRunner(shell, o.cwd, redact, o.signal))
  } finally {
    try {
      await shell.close()
      const warn = (message: string) => record({ type: 'warn', message }).catch(() => {})
      await Promise.all(shell.endedLogs().map((log) => redactFile(log, redact, warn)))
    } finally {
      ended.abort()
    }
  }
}

async function turnWith(o: TurnOptions, opening: Promise<Containment | null>): Promise<TurnResult> {
  const started = Date.now()
  const { session } = o
  // A call that leaves it out (an untyped one) is the safe side.
  const folder = o.folderFiles === true
  const home = stellaratorHome()
  let instructions = session.instructions
  // Instructions stored with a file of the folder (a run made them before the person said no) are made again.
  const stale =
    instructions !== null &&
    !folder &&
    instructionFiles(instructions).some((f) => f.path !== join(home, 'AGENTS.md'))
  if (instructions === null || stale) {
    const [facts, project] = await Promise.all([
      machineFacts(o.cwd),
      projectInstructions(home, o.cwd, { folder }),
    ])
    instructions = systemPrompt({ cwd: o.cwd, facts, projectInstructions: project })
    await session.setInstructions(instructions, { replace: stale })
  }

  // A side question leaves no trace in the session but its model call, which /cost and /budget count.
  const record: Session['event'] = o.side ? async () => {} : (e) => session.event(e)
  const job = o.timeMs !== undefined || o.budgetUsd !== undefined
  const deadlineMs = o.timeMs !== undefined ? started + o.timeMs : undefined
  const containment = await opening
  const redact = redactor({
    values: [...secretValues(process.env), ...(o.secrets ?? [])],
    patterns: containment !== null,
  })
  // The turn's guard asks only while the turn is open: a job it leaves running cannot ask after it.
  const ended = new AbortController()
  const guard =
    containment && (o.side || o.compact !== undefined)
      ? sideGuard(containment)
      : containment?.turn({
          asker: o.asker ?? headlessAsker(new Set()),
          signal: AbortSignal.any([o.signal, ended.signal]),
          ...(o.readOnly && { readOnly: true }),
          ...(o.onCrossing && { onCrossing: (c) => o.onCrossing?.(c) }),
        })
  const env = await toolEnv(o, containment, guard, { deadlineMs, record })
  const shell = shellTools(env)
  // In plan mode commands run only where the sandbox holds the project read-only.
  const commands = guard?.sandboxed === true
  o.onJobs?.({ kill: shell.kill, current: shell.current })
  const run = commandRunner(shell, o.cwd, redact, o.signal)

  const usage = { inputTokens: 0, cachedTokens: 0, outputTokens: 0 }
  let spent = 0
  let costKnown = true
  let steps = 0
  let text = ''
  let repeated: LoopCall | undefined
  let calls = 0
  /** Marks `error` with what the turn spent so far (`turnOf`), when it counted a call. */
  const carry = (error: unknown) => {
    if (calls > 0 && typeof error === 'object' && error !== null)
      spentBy.set(error, {
        status: 'done',
        reason: 'error',
        text,
        steps,
        usage: { ...usage },
        costUsd: costKnown ? spent : null,
        durationMs: Date.now() - started,
        sessionId: session.id,
      })
    return error
  }

  const files = fileTools(env, shell.cwd).map((tool) => redacted(tool, redact))
  const input = await attached(o, files, redact)

  const spec: LoopSpec = {
    apiKey: '',
    baseUrl: LOOP_URL,
    user: 'stellarator',
    sessionId: session.id,
    instructions,
    tools: [...shell.tools.map((tool) => redacted(tool, redact)), ...files].filter(
      ({ function: { name } }) =>
        !o.readOnly || !(planOmits.has(name) || (name === 'bash' && !commands)),
    ),
    state: {
      loaded: session.state,
      save: o.side
        ? async () => {}
        : async (next) => {
            await o.onSummary?.()
            await session.save(next)
          },
    },
    input,
    note:
      [
        o.timeMs !== undefined && jobNote(Math.max(1, Math.floor(o.timeMs / 60_000))),
        o.readOnly && planNote(commands),
      ]
        .filter(Boolean)
        .join('\n\n') || undefined,
    request: () => ({
      model: o.model,
      ...(o.effort && { reasoning: { effort: o.effort } }),
      maxOutputTokens: maxOutputOf(o.model),
    }),
    send: o.send,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    // No 360 s bound here: a reply of 64,000 tokens took 278 s in that run, and slower models write.
    requestLimitMs: requestLimitMs(
      REQUEST_TIMEOUT_MS,
      maxOutputOf(o.model),
      Number.POSITIVE_INFINITY,
    ),
    maxSteps: o.side ? 0 : (o.maxSteps ?? (job ? JOB_MAX_STEPS : STEPS)),
    capUsd: o.budgetUsd,
    spentUsd: () => spent + (o.spentElsewhere?.() ?? 0),
    deadlineMs,
    steer: o.steer,
    wrapUpNote: job ? JOB_WRAP_UP : undefined,
    finishCheck: job ? JOB_FINISH_CHECK : undefined,
    finalAnswer: !o.side,
    concurrency: 1,
    cache: true,
    compaction: {
      atTokens: compactAt(o.model, o.contextLength),
      fallbackRequest: () => null,
      onCompacted: async (report) => {
        await record({ type: 'compaction', ...report })
        o.onCompacted?.(report)
      },
    },
    signal: o.signal,
    // A retry or a failed compaction leaves its trace in the session; a failed write of it is lost.
    log: {
      info() {},
      warn(fields, message) {
        const detail = fields && typeof fields === 'object' ? fields : { detail: fields }
        record({ ...detail, type: 'warn', message }).catch(() => {})
        o.onWarn?.(message ?? '')
      },
    },
  }

  let end: LoopEnd | undefined
  let compacted: string | undefined
  try {
    const io: LoopIo = {
      onEvent: async (event) => o.onEvent?.(event),
      onModelCall: async (call) => {
        calls += 1
        usage.inputTokens += call.usage.inputTokens
        usage.cachedTokens += call.usage.cachedTokens
        usage.outputTokens += call.usage.outputTokens
        if (call.usage.cost === undefined) {
          // Before the throw, so the receipt after the error says cost unknown.
          costKnown = false
          // A cap on money that cannot be counted would protect nothing.
          if (o.budgetUsd !== undefined) {
            throw new Error(
              `${o.model} reported no cost for a call, so --budget cannot hold; use --time or --max-steps instead.`,
            )
          }
        } else spent += call.usage.cost
        if (!call.quiet) {
          o.onUsage?.({
            inputTokens: call.usage.inputTokens,
            cachedTokens: call.usage.cachedTokens,
            outputTokens: call.usage.outputTokens,
            cost: call.usage.cost,
          })
          if (call.response.output.some((item) => item.type === 'function_call')) steps += 1
          text = textOf(call.response.output)
        }
        await session.event({
          type: 'model_call',
          ...call.usage,
          durationMs: call.durationMs,
          final: call.final,
          ...(call.quiet && { quiet: true }),
          ...(o.side && { side: true }),
          ...(call.response.thinking_dropped !== undefined && {
            thinkingDropped: call.response.thinking_dropped,
          }),
        })
      },
      ask: async () => 'run',
      onToolCall: async (call) => {
        o.onTool?.({ phase: 'start', ...toolFields(call, redact) })
      },
      onToolEnd: async (call, ended) => {
        const blocked = 'blocked' in ended ? ended.blocked.summary : undefined
        if (blocked === REPEATED_CALL_SUMMARY || blocked === HALTED_SUMMARY) repeated = call
        const step = {
          name: call.name,
          summary: blocked === undefined ? summaryOf(call, redact) : redact(blocked),
          durationMs: ended.durationMs,
          ok: ended.ok,
        }
        await record({ type: 'tool_end', callId: call.callId, ...step })
        o.onStep?.(step)
        const event = {
          phase: 'end' as const,
          ...toolFields(call, redact),
          summary: step.summary,
          durationMs: ended.durationMs,
          ok: ended.ok,
          output: outputOf(ended),
        }
        o.onTool?.(event)
        await o.afterTool?.(event, run, resolve(shell.cwd()) === resolve(o.cwd))
      },
    }
    if (o.compact === undefined) end = await runLoop(spec, io)
    else {
      const report = await compactSaved(spec, io, o.compact)
      compacted = report ? 'compacted' : 'nothing'
      end = { status: 'done', reason: 'reply', state: session.state }
    }
  } catch (error) {
    // An abort mid-request throws its own reason; what the loop saved before it stays. Anything
    // else, a failed save during the abort too, is the error it is.
    if (!o.signal.aborted || error !== o.signal.reason) throw carry(error)
  } finally {
    try {
      if (end?.status === 'done' && KEEPS_JOBS.has(end.reason)) {
        const left = shell.running().map((job) => ({ ...job, command: redact(job.command) }))
        if (left.length > 0) o.onLeftRunning?.(left)
      } else {
        await shell.close()
      }
      // Only ended jobs' logs: a job still running goes on writing its log, which a rewrite would cut.
      const warn = (message: string) => record({ type: 'warn', message }).catch(() => {})
      await Promise.all(shell.endedLogs().map((log) => redactFile(log, redact, warn)))
    } finally {
      ended.abort()
    }
  }
  if (end?.status === 'done' && end.reason === 'doom_loop') {
    await record({
      type: 'doom_loop',
      tool: repeated?.name,
      ...(repeated && { call: summaryOf(repeated, redact) }),
    })
  }
  if (end && end.status !== 'done' && end.status !== 'cancelled') {
    throw carry(
      new Error(`The run stopped in a state this command cannot go on from: ${end.status}`),
    )
  }
  return {
    status: end?.status === 'done' ? 'done' : 'cancelled',
    reason: end?.status === 'done' ? (compacted ?? end.reason) : 'interrupted',
    text,
    steps,
    usage,
    costUsd: costKnown ? spent : null,
    durationMs: Date.now() - started,
    sessionId: session.id,
  }
}

/** A token count as people read it: 950, 41.8k, 1.2M. */
export const tokens = (n: number): string =>
  n < 1000 ? String(n) : n < 1e6 ? `${(n / 1e3).toFixed(1)}k` : `${(n / 1e6).toFixed(1)}M`

/** `41.8k in, 88% cached · 1.2k out`: the receipt's tokens, for anything that reads like one. */
export function usageText(u: TurnResult['usage']): string {
  const cached = u.inputTokens > 0 ? u.cachedTokens / u.inputTokens : 0
  return `${tokens(u.inputTokens)} in, ${Math.round(cached * 100)}% cached · ${tokens(u.outputTokens)} out`
}

/** `$0.006`, `<$0.001`, `$1.20` or `cost unknown`: the receipt's cost. */
export function costText(usd: number | null): string {
  if (usd === null) return 'cost unknown'
  return usd > 0 && usd < 0.001 ? '<$0.001' : `$${usd.toFixed(usd >= 1 ? 2 : 3)}`
}

/** `haiku-5.5 · 6 steps · 41.8k in, 88% cached · 1.2k out · $0.006 · 19 s` */
export function receipt(r: TurnResult, model: string): string {
  const name = shortModel(model)
  const seconds = Math.round(r.durationMs / 1000)
  const time = seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`
  return [
    name,
    `${r.steps} ${r.steps === 1 ? 'step' : 'steps'}`,
    usageText(r.usage),
    costText(r.costUsd),
    time,
  ].join(' · ')
}

/** The HTTP status a provider answered with, which `reasonOf` leaves out. */
export function statusOf(error: unknown): number | undefined {
  return error instanceof ResponsesError ? error.statusCode : undefined
}

/** A provider's own words for its refusal: `error.message` of its answer, never the request. */
export function reasonOf(error: unknown): string | undefined {
  if (!(error instanceof ResponsesError) || error.statusCode === undefined || !error.body) return
  try {
    const body: unknown = JSON.parse(error.body)
    const inner = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined
    const message =
      inner && typeof inner === 'object' ? (inner as { message?: unknown }).message : undefined
    if (typeof message !== 'string' || !message.trim()) return undefined
    const line = message.trim().split('\n')[0] ?? ''
    return line.length <= 300 ? line : `${line.slice(0, 297)}...`
  } catch {
    return undefined
  }
}
