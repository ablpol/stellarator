import { spawn } from 'node:child_process'
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs'
import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import {
  asFunctionCall,
  type CompactionReport,
  kept as carried,
  danglingCalls,
  isPersonMessage,
  outputCallId,
  type ResponsesPart,
  type SavedState,
} from '../engine/index.js'
import { type Agent, answersHere, type Card, type RunEvent, sameCard } from '../polytrope/agents.js'
import { PolytropeError } from '../polytrope/api.js'
import {
  CUT_OFF,
  type Model,
  NO_ANSWER,
  OVER_LIMIT,
  PAYG_MARKUP,
  RESTARTED,
  receiptNotes,
  refusalLine,
  SPENT,
  shrunkLine,
  TIMED_OUT,
  TOP_UP,
} from '../providers/polytrope.js'
import {
  type Funding,
  plainText,
  refusalOf,
  type Send,
  type SendHooks,
} from '../providers/shared.js'
import {
  ATTACHED,
  compactAt,
  costText,
  type LeftJob,
  reasonOf,
  receipt,
  runTurn,
  summaryOf,
  type ToolEvent,
  tokens,
  turnOf,
} from '../run.js'
import type { AskAnswer, Asker, AskRequest } from '../safety/ask.js'
import type { Containment } from '../safety/containment.js'
import { outsideRun } from '../safety/programs.js'
import { SYSTEM_DIRS } from '../safety/sandbox.js'
import { redact } from '../session/redact.js'
import { projectDir, type Session, writeAtomic } from '../session/session.js'
import {
  firstLine,
  groupExists,
  groupLives,
  shellCwd,
  startedAfter,
  stopCommand,
} from '../tools/shell.js'
import { canOsc52, copyText } from './clipboard.js'
import { count, isCommand, runCommand, unknownCommand } from './commands.js'
import { type DiffLine, diffLines, diffStat, hunks, marked } from './diff.js'
import type { Check, DoctorLive } from './doctor.js'
import { FENCE, isClose } from './markdown.js'
import { inert, stripInvisible } from './text.js'

export type NoticeTone = 'info' | 'ok' | 'warn' | 'needsYou'

/**
 * A card: the sandbox's, or a hosted Polytrope agent's (`agent`), whose send or post is approved
 * (`once`) or denied (`no`) through Polytrope's decide route, and which takes no note.
 */
export type CardRequest = Omit<AskRequest, 'kind'> & { kind: AskRequest['kind'] | 'agent' }

/** What names a card's target on its row: the real file, folder, host or repo the answer is about. */
const TARGET_LABEL: Record<CardRequest['kind'], string> = {
  write_outside: 'file',
  read_secret: 'file',
  unsandboxed: 'in',
  network_host: 'host',
  mcp_server: 'server',
  git_repo: 'repo',
  person_files: 'in',
  agent: 'for',
}

/**
 * A card's rows under its title, whole: its target, what the answer depends on (`details`), then its command. Both
 * views draw them, and ctrl+o prints them all when the full-screen card had to cut some.
 */
export const cardRows = (card: CardRequest): string[] => [
  ...(card.target ? [`${TARGET_LABEL[card.kind]}  ${card.target}`] : []),
  ...(card.details ?? []),
  ...(card.command ? [card.command] : []),
]

/** The person's hosted Polytrope agents, as the interface reaches them; none in the demo. */
export interface HostedAgents {
  /** Throws a PolytropeError `not_signed_in` when no one is signed in. */
  list(): Promise<Agent[]>
  send(agentId: string, text: string): Promise<{ runId: string }>
  /** `followRun` on this account. */
  follow(o: {
    runId: string
    onEvent(e: RunEvent): void | Promise<void>
    onPause(pending: RunEvent[]): Promise<boolean>
    signal: AbortSignal
  }): Promise<'finished' | 'failed' | 'cancelled' | 'waiting' | 'parked'>
  cardNow(approvalId: string): Promise<Card | 'decided' | null>
  decide(approvalId: string, decision: 'approve' | 'deny'): Promise<'decided' | 'already_decided'>
  receipt(runId: string): Promise<string>
  /** The line for a run parked at the plan's line: it waits, until the refill when known. */
  parkedLine(refillsAt?: string): Promise<string>
}

/** One printed thing; it never changes once emitted. */
export type Item =
  | { kind: 'user'; text: string; images: number; steered?: true }
  /** A finished block of the reply. */
  | { kind: 'text'; markdown: string }
  | { kind: 'step'; step: StepView }
  /** ctrl+o: the step's whole output. */
  | { kind: 'expanded'; step: StepView }
  | { kind: 'receipt'; line: string }
  | { kind: 'notice'; tone: NoticeTone; text: string }
  /** `kept`: a `!!command`, whose output stays out of what the model is sent. */
  | { kind: 'shell'; command: string; output: string; code: number | null; kept?: true }
  /** The card as answered, for the record; `note` is what the person said to do instead. */
  | { kind: 'card'; request: CardRequest; answer: AskAnswer; note?: string }
  /** The model reasoned for `ms`; `text` is what it showed, empty when the provider hid it. */
  | { kind: 'thought'; ms: number; text: string }
  /** `/btw`: a side question and its answer, shown dim and never part of the conversation. */
  | { kind: 'aside'; question: string; text: string }

export interface StepView {
  callId: string
  name: string
  summary: string
  /** 0 for a step replayed from a saved session, whose time was not kept. */
  durationMs: number
  ok: boolean
  /** bash: `exit 0`; edit: `+1 −1`; write: `+12`; read: ''. */
  result: string
  /** edit and write: the change, with the line number of its first line when known. */
  diff?: { startLine?: number; lines: DiffLine[] }
  output: string
}

export interface Picker {
  kind:
    | 'resume'
    | 'rewind'
    | 'fork'
    | 'model'
    | 'theme'
    | 'steps'
    | 'copy'
    | 'sandbox'
    | 'diff'
    | 'login'
    | 'agents'
    | 'jobs'
    | 'job'
  title: string
  /** `search`: what typing matches besides the label (every prompt of a session), as whole words in it. */
  rows: { id: string; label: string; detail: string; search?: string[] }[]
}

export type Theme = 'night' | 'day' | 'auto'

/** A picture sent with a message. */
export interface Picture {
  path: string
  mediaType: string
  base64: string
  /** The stand-in the input showed for it, so a picture handed back finds its place again. */
  stand?: string
}

export interface State {
  /** Append-only; views print items[printed..]. */
  items: Item[]
  header: {
    version: string
    cwd: string
    /** The shown session's shell folder, where its guard remembers the repo git may be run on (`repoOf`). */
    shell: string
    /** Stellarator's folder, where the project's trusted repo is recorded. */
    home: string
    /** `starting` while the sandbox is being opened; `unavailable` when it cannot run here. */
    sandbox: 'starting' | 'on' | 'off' | 'unavailable'
    model: string
    demo: boolean
  }
  busy: boolean
  /** The `/btw` questions being answered, which esc stops though no turn is busy. */
  asides: number
  /** The reply's unfinished block, as Markdown. */
  streaming: string
  /** Which block `streaming` is: a new number each time one starts, so a view can keep work per block. */
  streamBlock?: number
  running: { callId: string; name: string; summary: string; startedAt: number } | null
  /**
   * Why nothing is coming in: `rate limited (429)`, `anthropic is busy (529)`, a dropped stream
   * asked again. `until` is when the next try goes (null: now), `attempt` which try of how many.
   * Cleared by the next event or step.
   */
  waiting: { reason: string; until: number | null; attempt: string | null } | null
  /** When the model began reasoning, while it does; null otherwise. */
  thinking: number | null
  /**
   * `readOnly`: a `/review`, whose turn runs in plan mode. `typed` is the command that made it: it
   * goes back to the input in place of `text`, so sending it again runs it read-only again.
   */
  queue: { text: string; steer: boolean; images?: Picture[]; readOnly?: true; typed?: string }[]
  card: CardRequest | null
  picker: Picker | null
  /** `contextPct` is null when unknown: after a rewind or a fork, until the next call measures it. */
  status: {
    model: string
    contextPct: number | null
    costUsd: number | null
    budgetUsd: number | null
    /** The session's effort, when one is set: the status line shows it after the model. */
    effort?: string
    /**
     * On a polytrope/* model, what pays its calls: the credits left (`leftUsd`, null when unknown),
     * `low` when they cover fewer than 10 turns like the last one at the markup, or `planPct`, the
     * plan's meter, when the plan pays. Null on other models, or when it could not be read.
     */
    balance: { leftUsd: number | null; low: boolean; planPct?: number } | null
    /** Plan mode (/plan): each turn runs read-only, the sandbox holding the project read-only. */
    plan?: boolean
    /** The jobs turns left running that still run: the status line counts them. */
    jobs?: number
  }
  theme: Theme
  /** `"reducedMotion": true` in config.json: the spinner stands still, its seconds still count. */
  reducedMotion: boolean
  /** Text to put back into the input (a rewind's prompt, a queue an interrupt kept); `takeDraft` takes it. */
  draft: string | null
  /** The pictures that go with the draft; `takeDraft` clears them with it. */
  draftImages: Picture[]
  /**
   * True when the draft is a rewound prompt: its turn was undone on purpose, so plain mode, which
   * sends a given-back draft again at the end of its input, only prints this one.
   */
  rewound: boolean
  /**
   * True when the draft is a queue an interrupt handed back: the person stopped it, so plain mode
   * only prints it and never sends it on its own.
   */
  stopped: boolean
  /** True once the person has left (`quit`, `/exit`): the view unmounts. */
  exited: boolean
}

/** A step's time for a list: `4.2 s`, none for one under a second or replayed without it. */
const stepTime = (ms: number) =>
  ms < 1000 ? '' : ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 1000)} s`

/** Why it waits, as words: `rate limited (429) · trying again in 12 s · 2 of 6`. */
export function waitLine(waiting: NonNullable<State['waiting']>, now: number): string {
  const parts = [waiting.reason]
  if (waiting.until !== null) {
    parts.push(`trying again in ${Math.max(0, Math.ceil((waiting.until - now) / 1000))} s`)
  }
  if (waiting.attempt) parts.push(waiting.attempt)
  return parts.join(' · ')
}

/**
 * A queued message enter can still turn into a steer: not one already, with no picture, and not a
 * read-only one, which the running turn, writable as it may be, must not take.
 */
export const steerable = (q: State['queue'][number]): boolean =>
  !q.steer && !q.images?.length && !q.readOnly

export interface Store {
  get(): State
  subscribe(listener: () => void): () => void
  /** A message, a `/command` or a `!command`. Busy: a message is queued. */
  submit(text: string, images?: Picture[]): void
  /**
   * Turns every queued message without a picture into a steer, in order; false when none is left
   * to turn. A steer is text, so a message with a picture waits for the next turn.
   */
  steerQueued(): boolean
  /** Every queued message and steer, oldest first, taken out of the queue as typed: ↑ edits them. */
  takeQueue(): State['queue']
  /**
   * Stops the turn, asking its commands to end. Again while it is stopping, it kills them at once,
   * unless `kill` is false (esc, whose second press may be meant for rewind).
   */
  interrupt(kill?: boolean): void
  /**
   * The card's answer; one it did not offer is ignored. A `note` with no says what to do instead:
   * it goes to the model first, as a steer, so it arrives with the refusal.
   */
  answer(answer: AskAnswer, note?: string): void
  /** The picker's choice; null closes it. */
  pick(id: string | null): void
  /** ctrl+o */
  expandStep(): void
  /** Runs a command over the input, which stays as it is: esc esc (/rewind), alt+p (/model). */
  command(name: string): void
  asker: Asker
  /** What was typed here before, oldest first. */
  history(): string[]
  /** The draft, once: it is cleared as it is taken, and its pictures with it. */
  takeDraft(): string | null
  /** `text` with every key in use as ****: for a view printing what the store did not draw. */
  mask(text: string): string
  /** The hosted agents for the @ finder, kept for a minute; none when they cannot be listed. */
  agents(): Promise<Agent[]>
  /** A line from the view itself (a clipboard tool missing), masked as every notice is. */
  notice(tone: NoticeTone, text: string): void
  /** Resolves when the person leaves; closes the session, kills jobs on a forced exit. */
  quit(force?: boolean): Promise<void>
  /** Names a still-running job and how to resume: the lines to print on the way out. */
  farewell(): string[]
  /**
   * The last lines the running step or `!command` printed, masked; none when nothing runs. Read
   * on demand (the view asks every half second), so a fast printer never redraws the screen.
   */
  tail(): string[]
}

/**
 * /login and /logout: the CLI's own sign-in and sign-out, their lines given to `say`. The code
 * goes to `onCode` only, never to `say`; an abort of `signal` ends the sign-in at once.
 */
export interface Account {
  /** The credential in use, and what the environment sets, in a line. */
  active(model: string): Promise<string>
  /** The exit code the CLI would give; a refusal throws. */
  login(o: {
    signal: AbortSignal
    onCode(c: { userCode: string; verificationUri: string; expiresIn: number }): void
    say(text: string): void
  }): Promise<number>
  logout(say: (text: string) => void): Promise<number>
}

/** What `runCommand` reaches the store through. */
export interface CommandContext {
  home: string
  cwd: string
  now(): number
  session(): Session
  model(): string
  state(): State
  set(patch: Partial<State>): void
  notice(tone: NoticeTone, text: string): void
  /** Prints an item, masked as every item is. */
  print(item: Item): void
  /** Every key the interface masks, long enough to mask: what a turn and an export redact too. */
  secrets(): string[]
  /** Settles once every secret still being read at start (the device token) is among them. */
  secretsReady(): Promise<unknown>
  /** `text` with each of those keys replaced by ****. */
  mask(text: string): string
  sendFor(model: string): Send | Promise<Send>
  /** The address a turn of `model` is sent to: the one recorded for its provider, or none. */
  urlFor(model: string): string | undefined
  /** The models the person's Polytrope account may use; null when not signed in. */
  accountModels(): Promise<Model[] | null>
  /** The current model's context window, when known (a Polytrope model's, from that list). */
  contextLength(): number | undefined
  /** The person's hosted Polytrope agents, kept for a minute; none in the demo. */
  agents?(): Promise<Agent[]>
  /** The jobs turns left running that still run, oldest first; `id` names one to the two below. */
  jobs(): (LeftJob & { id: string })[]
  /** The last `n` lines a job printed, masked; none for a job not listed. */
  jobTail(id: string, n: number): string[]
  /**
   * Stops a job as an interrupt stops commands: its group is asked to end (killed at once in the sandbox,
   * whose init ignores the ask), then killed after a grace. False when it had already ended.
   */
  stopJob(id: string): Promise<boolean>
  /** Shows the picker; `onPick` gets the id chosen, once; `onClose` is told when it closes unpicked. */
  picker(picker: Picker, onPick: (id: string) => Promise<void>, onClose?: () => void): void
  /** Polytrope's sign-in and sign-out; none in the demo or under an agent's command. */
  account?: Account
  /** Reads the Polytrope balance again (after a sign-in or sign-out), on a polytrope/* model. */
  refreshBalance(): void
  /** /doctor's checks, from what is in use; none where it cannot run. */
  doctor?(live: DoctorLive): Promise<Check[]>
  setModel(model: string): Promise<void>
  /** The effort from the next turn on, saved with the session; undefined is the provider's default. */
  setEffort(effort: string | undefined): Promise<void>
  budget(): number | undefined
  setBudget(usd: number | undefined): void
  usage(): Usage
  /** Moves to `next`, closing the session in use; `replay` shows `next`'s conversation. */
  switchTo(next: Session, note: string, replay: boolean): Promise<void>
  /** The session's containment; null with --no-sandbox. */
  containment(): Promise<Containment | null>
  /**
   * Sends `text` to the agent as the person's message, queued while busy; `readOnly` runs its turn
   * in plan mode. `typed`, the command that made `text`, is what goes back to the input if it is
   * not sent. Text still to be made (`/review` running git) is the work in progress while it is
   * made, so what is typed meanwhile queues behind it; made as null, nothing is sent.
   */
  send(
    text: string | (() => Promise<string | null>),
    o?: { readOnly?: boolean; typed?: string },
  ): void
  /** `/compact`: summarizes the conversation now, as the work in progress; `focus` is what to keep. */
  compact(focus: string): void
  /** `/btw`: answers `question` beside the work in progress, which goes on; nothing of it is saved. */
  side(question: string): void
  /** Puts `text` on the clipboard: how it went (a tool's name, `OSC 52`), or null when it could not. */
  copy(text: string): Promise<string | null>
  /** True where `copy` may send OSC 52 (the Ink view, a terminal that takes it); never in plain mode. */
  osc52: boolean
  quit(): Promise<void>
}

/** `anthropic/claude-haiku-5-5` → `claude-haiku-5-5`: what the loop, prices and receipts take. */
/** What pays a Polytrope account's calls: credits left, or the plan's meter when the plan pays. */
export interface Funds {
  leftUsd: number | null
  planPct: number | null
  /** The plan is at its line: credits at $0 beside it are worth a warning. */
  planSpent?: boolean
}

export function bareModel(model: string): string {
  return model.slice(model.indexOf('/') + 1)
}

export interface Usage {
  usd: number
  /** False once any call reported no cost. */
  known: boolean
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  /**
   * The newest call that was not compaction's own: how full the conversation was then. None when a
   * rewind or a compaction came after it, since the conversation it measured is gone.
   */
  last?: { inputTokens: number; outputTokens: number }
}

/** What a session's model calls added up to, from its events. Read whole: it is kept small. */
export function usageOf(dir: string): Usage {
  const usage: Usage = { usd: 0, known: true, inputTokens: 0, cachedTokens: 0, outputTokens: 0 }
  for (const line of (readOrNull(join(dir, 'events.jsonl')) ?? '').split('\n')) {
    let e: Record<string, unknown>
    try {
      e = JSON.parse(line)
    } catch {
      // A blank or torn last line: the session's own reader mends it.
      continue
    }
    if (e?.type === 'rewind' || e?.type === 'undo-rewind' || e?.type === 'compaction')
      usage.last = undefined
    if (e?.type !== 'model_call') continue
    usage.inputTokens += Number(e.inputTokens) || 0
    usage.cachedTokens += Number(e.cachedTokens) || 0
    usage.outputTokens += Number(e.outputTokens) || 0
    if (!e.quiet && !e.side) {
      usage.last = {
        inputTokens: Number(e.inputTokens) || 0,
        outputTokens: Number(e.outputTokens) || 0,
      }
    }
    if (typeof e.cost === 'number') usage.usd += e.cost
    else usage.known = false
  }
  return usage
}

const AGAIN = 'The work so far is saved; say go on to continue.'
/** Before a `/btw` question, in the message the model reads; never saved. */
const SIDE_LEAD =
  'A side question, asked while you work. Answer it briefly from what you already know, without calling tools; the work goes on separately and this exchange is not kept. The question: '
const SIDE_TOOLS = 'It asked to use a tool; /btw answers without tools.'
const SIDE_CUT = 'The answer was cut at the output limit.'

/** The notice for how a turn ended; null for a reply. */
export function endNotice(
  reason: string,
  budgetUsd: number | undefined,
): { tone: NoticeTone; text: string } | null {
  const warn = (text: string) => ({ tone: 'warn' as const, text })
  switch (reason) {
    case 'reply':
      return null
    case 'interrupted':
      return {
        tone: 'info',
        text: 'Interrupted. The run is saved; say go on, or type something else.',
      }
    case 'max_steps':
      return warn(`Stopped at the step limit. ${AGAIN}`)
    case 'max_usd':
      return warn(
        `The budget of $${(budgetUsd ?? 0).toFixed(2)} is spent. Raise it with /budget, then say go on.`,
      )
    case 'max_time':
      return warn(`Stopped at the time limit. ${AGAIN}`)
    case 'doom_loop':
      return warn('Stopped: the same call kept repeating. Say what to try differently.')
    case 'output_cap':
      return warn(
        'Stopped: the reply kept running past the output limit. Say go on, or ask for it in smaller pieces.',
      )
    default:
      return warn(`Stopped: ${reason}. ${AGAIN}`)
  }
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** A line ending as a sentence does. */
/** Polytrope's lines for a call cut off or stopped, which another try may get through. */
const TRANSIENT = new Set([CUT_OFF, TIMED_OUT, OVER_LIMIT, NO_ANSWER, RESTARTED])

const sentence = (line: string) => (/[.?]$/.test(line) ? line : `${line}.`)

/**
 * A call on Polytrope the gateway refused, as its own one line; a spent balance or a reached cap
 * adds where to top up, and that another model may still run. Undefined for any other error.
 */
const refusedLine = (provider: string, error: unknown): string | undefined => {
  const refusal = provider === 'polytrope' ? refusalLine(error) : undefined
  return refusal === undefined ? undefined : withTopUp(sentence(refusal), error)
}

/** `line`, and where to top up when the refusal is a spent balance or a reached cap. */
const withTopUp = (line: string, error: unknown): string =>
  SPENT.has(String(refusalOf(error)?.code))
    ? `${line} Polytrope's top-up page: ${TOP_UP}; /model picks another model.`
    : line

/** Said before a replay when the device token could not be read to mask it. */
const UNREAD_KEYCHAIN =
  "The keychain did not answer, so the Polytrope device token is not masked in this session's earlier text, if it is there."

/** The longest a turn waits on the gateway's model list for its model's window. */
const WINDOW_WAIT_MS = 5_000

const LOST =
  'A command was still running when this session last stopped. Its result is lost; the agent is told so.'
const SHELL_LIMIT_MS = 120_000
const SHELL_HALF = 5_000
/** The live tail: how much of a running command's output is read, and how many lines it shows. */
const TAIL_BYTES = 8 * 1024
const TAIL_LINES = 5
/** What `/jobs` reads of a job's log to show its last lines. */
const JOB_TAIL_BYTES = 32 * 1024

/**
 * What a window that starts inside a private key shows of it: its cut first line, the body's lines (base64, an
 * encrypted key's header lines, blank ones) and its END line. Without its BEGIN line no shape knows it is a key.
 * Each repetition takes a whole line, so it stays linear.
 */
const CUT_KEY_BODY =
  /^[^\r\n]*\r?\n(?:(?:[A-Za-z0-9+/=]{16,}|(?:Proc-Type|DEK-Info|Version|Comment): [^\r\n]*)?\r?\n)*(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[^\r\n]*\r?\n)?/

const KEY_END_LINE = /-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----/

/**
 * The last lines of a running command's output, for the live tail: masked, each line as a
 * terminal would leave it (what follows its last carriage return, so a progress bar reads right),
 * blank ones left out. Only whole lines show, as the step's results do (shell.ts): a key printed in
 * pieces is masked whole once its line ends. `partial`: the text starts inside the output, so its
 * first line may be cut and is dropped, with a private key's body should the cut have taken its
 * BEGIN line. The end that could be a key still being written is held back.
 */
export function tailLines(
  text: string,
  partial: boolean,
  mask: (text: string) => string,
  keys: string[],
  lines = TAIL_LINES,
): string[] {
  let whole = text.slice(0, Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1)
  if (partial) {
    whole = whole.replace(CUT_KEY_BODY, '')
    // An END line with no BEGIN before it in the window ends a key the cut began inside: all before it is the
    // key's body, whose last line can be shorter than CUT_KEY_BODY's body lines.
    const end = whole.search(KEY_END_LINE)
    if (end >= 0 && !whole.slice(0, end).includes('-----BEGIN ')) {
      const after = whole.indexOf('\n', end)
      whole = after < 0 ? '' : whole.slice(after + 1)
    }
  }
  const masked = mask(whole)
  return masked
    .slice(0, masked.length - keyPrefix(masked, keys))
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .map((line) => line.slice(line.lastIndexOf('\r') + 1))
    .filter((line) => line.trim())
    .slice(-lines)
}

/**
 * The last `bytes` of a file, and whether there was more before them; none for a missing file or
 * one that is not a regular file. The command can replace its log with a FIFO or a device, which a
 * plain open would wait on, freezing the interface: it opens without waiting, then checks.
 */
export function readEnd(path: string, bytes: number): { text: string; partial: boolean } {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK)
  } catch {
    return { text: '', partial: false }
  }
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) return { text: '', partial: false }
    const size = stat.size
    const from = Math.max(0, size - bytes)
    const buffer = Buffer.alloc(size - from)
    readSync(fd, buffer, 0, buffer.length, from)
    return { text: buffer.toString('utf8'), partial: from > 0 }
  } finally {
    closeSync(fd)
  }
}
/** How long a !command's pipes may stay open after it ended: what it wrote is read by then. */
const SHELL_DRAIN_MS = 200
/** How long an interrupted !command has to end on SIGTERM before it is killed; as the agent's jobs. */
const SHELL_GRACE_MS = 2_000
/** What an item keeps of a step: its items live as long as the process. */
const STEP_OUTPUT_MAX = 100_000
const STEP_DIFF_MAX = 500
const HISTORY = 500
const REPLAY = 20

/** Shorter keys are stand-ins (EMPTY, ollama): masking them would garble ordinary words. */
/** The loop's warning (engine/loop.ts) when a reply stream dropped before its text and is asked again. */
const STREAM_RETRY_WARNING = 'the model stream failed before its reply; asking again'

const KEY_MIN = 16
/** How long the hosted agents' list is kept: the @ finder asks on every @. */
const AGENTS_KEEP_MS = 60_000
/** How often the jobs left running are counted again while there are any. */
const JOBS_RECOUNT_MS = 5_000
/** `@agent:name` names only a hosted agent, for a name that is also a file here. */
export const AGENT_PREFIX = 'agent:'
/** How long an @ typed while the agent works waits for a list of the agents. */
const AGENTS_WAIT_MS = 3_000

// The farewell is written to the terminal after the view has gone, so nothing renders it inert:
// the model wrote the command, and a raw escape in it would act on the terminal.
const jobLine = (job: LeftJob) =>
  `Job ${job.number} is still running (pid ${job.pid}): ${inert(firstLine(job.command, 60))}. ` +
  `Its output goes on into ${inert(job.log)}. Stop it with: ${stopCommand(job)}`

/** A folder as the shell reads it back: quoted unless it is plain, and inert, as the farewell is. */
export const shellWord = (text: string) =>
  inert(/^[\w./@:+,=%-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`)

/** The most files one message attaches with `@`. */
const ATTACH_MAX = 10

/**
 * The files a message names with `@path` or `@path#20-45` (a line, or lines, of it): those that are
 * files under `cwd`'s view, at most ATTACH_MAX. Any other `@` word (a folder, a name, an address) is
 * the person's own text. A full stop or a bracket after a path is not part of it.
 */
export function attachmentsOf(
  text: string,
  cwd: string,
): { path: string; from?: number; to?: number; as: string }[] {
  const found: { path: string; from?: number; to?: number; as: string }[] = []
  for (const [, word = ''] of text.matchAll(/(?:^|\s)@([^\s@]+)/g)) {
    for (const as of new Set([word, word.replace(/[.,;:!?)\]'"]+$/, '')])) {
      const range = /^(.+)#(\d+)(?:-(\d+))?$/.exec(as)
      const name = range?.[1] ?? as
      const from = range ? Number(range[2]) : undefined
      const to = range ? Number(range[3] ?? range[2]) : undefined
      if (from !== undefined && (from < 1 || (to as number) < from)) continue
      const path = resolve(cwd, name)
      let file = false
      try {
        file = statSync(path).isFile()
      } catch {
        // No such file: the word is text.
      }
      if (!file) continue
      if (!found.some((f) => f.as === as)) found.push({ path, from, to, as })
      break
    }
  }
  return found.slice(0, ATTACH_MAX)
}

/** The text and the number of pictures of a message's content, a string or a list of parts. */
function contentOf(content: unknown): { text: string; images: number } {
  if (typeof content === 'string') return { text: content, images: 0 }
  const parts = Array.isArray(content) ? (content as { type?: string; text?: unknown }[]) : []
  return {
    // An attached file is the model's to read, not part of what the person said.
    text: parts
      .map((p) => (typeof p.text === 'string' && !p.text.startsWith(ATTACHED) ? p.text : ''))
      .join(''),
    images: parts.filter((p) => p.type === 'input_image').length,
  }
}

/** A saved conversation as items: the last REPLAY messages, with the calls among them as steps. */
function replayOf(saved: SavedState): { items: Item[]; lost: boolean } {
  const messages: unknown[] =
    typeof saved.messages === 'string'
      ? [{ role: 'user', content: saved.messages }]
      : saved.messages
  const outputs = new Map<string, string>()
  for (const m of messages) {
    const id = outputCallId(m)
    const output = (m as { output?: unknown }).output
    if (id) outputs.set(id, typeof output === 'string' ? plainText(output) : JSON.stringify(output))
  }
  const items: Item[] = []
  const said: number[] = []
  for (const m of messages) {
    const call = asFunctionCall(m)
    if (call) {
      let args: unknown = {}
      try {
        args = JSON.parse(call.args)
      } catch {
        // A call whose arguments were cut off: it is still named.
      }
      items.push({
        kind: 'step',
        step: kept({
          callId: call.callId,
          name: call.name,
          summary: summaryOf({ callId: call.callId, name: call.name, args }),
          durationMs: 0,
          ok: true,
          result: '',
          output: outputs.get(call.callId) ?? '',
        }),
      })
      continue
    }
    const record = m as { role?: unknown; content?: unknown }
    if (isPersonMessage(m)) {
      said.push(items.length)
      items.push({ kind: 'user', ...contentOf(record.content) })
    } else if (record.role === 'assistant') {
      const text = contentOf(record.content).text.trim()
      if (!text) continue
      said.push(items.length)
      items.push({ kind: 'text', markdown: text })
    }
  }
  // A result the loop kept to send with the next request is not lost.
  const unsent = new Set(saved.unsentToolResults?.map((r) => r.callId))
  const lost = danglingCalls(saved.messages).some((call) => !unsent.has(call.callId))
  return { items: items.slice(said.at(-REPLAY) ?? 0), lost }
}

/** A file's text, or null when it cannot be read. */
function readOrNull(file: string): string | null {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/**
 * The line in `file` where `text` begins, 1-based; undefined when there is no text (a deletion),
 * or it is not there or there more than once, so the number could be wrong.
 */
function lineOf(file: string, text: string): number | undefined {
  const body = text ? readOrNull(file) : null
  const at = body?.indexOf(text) ?? -1
  if (!body || at < 0 || body.includes(text, at + 1)) return undefined
  return body.slice(0, at).split('\n').length
}

/** `text` cut to its first and last `max / 2` characters, with a line saying how much went. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text
  const cut = (text.length - max).toLocaleString('en-US')
  return `${text.slice(0, max / 2)}\n[... ${cut} characters cut ...]\n${text.slice(-max / 2)}`
}

/** A step as an item keeps it: its output and its diff cut down, saying how much went. */
function kept(step: StepView): StepView {
  const lines = step.diff?.lines ?? []
  if (step.diff && lines.length > STEP_DIFF_MAX) {
    const more = (lines.length - STEP_DIFF_MAX).toLocaleString('en-US')
    const end: DiffLine = { kind: 'same', text: `[... ${more} more lines]` }
    return {
      ...step,
      output: clip(step.output, STEP_OUTPUT_MAX),
      diff: { ...step.diff, lines: [...lines.slice(0, STEP_DIFF_MAX), end] },
    }
  }
  return { ...step, output: clip(step.output, STEP_OUTPUT_MAX) }
}

// A reply is cut into finished blocks at a blank line outside a fence, by the renderer's own fence
// rules, and scanned once as it streams rather than whole on every delta.
/** How much of a line's start is kept to tell a fence by. */
const LINE_PEEK = 256

/** A finished block without the blank lines at either end; indentation inside it is kept. */
const blockOf = (text: string) => text.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, '')

/** How much of the end of `text` could be the start of a key still arriving: it is held back. */
function keyPrefix(text: string, keys: string[]): number {
  let longest = 0
  for (const key of keys) {
    if (!key) continue
    for (let i = Math.max(0, text.length - key.length + 1); i < text.length - longest; i++) {
      if (text.charCodeAt(i) === key.charCodeAt(0) && key.startsWith(text.slice(i))) {
        longest = text.length - i
        break
      }
    }
  }
  return longest
}

/** ` · 3 files +40 −12`: what the turn's edits and writes changed; nothing when none. */
function filesLine(changed: Map<string, { added: number; removed: number }>): string {
  if (changed.size === 0) return ''
  let added = 0
  let removed = 0
  for (const c of changed.values()) {
    added += c.added
    removed += c.removed
  }
  return ` · ${changed.size} ${changed.size === 1 ? 'file' : 'files'} +${added} −${removed}`
}

const statOf = (lines: DiffLine[]) => {
  const { added, removed } = diffStat(lines)
  return `+${added} −${removed}`
}

/**
 * `command` under bash in `cwd`, with no key in its environment, for at most SHELL_LIMIT_MS or
 * until `signal`; its output (stdout and stderr together) kept to its first and last SHELL_HALF
 * characters as it arrives, so a command that prints without end cannot fill the memory.
 */
function runShell(
  command: string,
  cwd: string,
  signal: AbortSignal,
  /** Each piece of output as it arrives, for the live tail. */
  onData?: (text: string) => void,
  /** Given the kill at once, for a second interrupt while the command ends. */
  onKill?: (kill: () => void) => void,
): Promise<{ output: string; code: number | null }> {
  return new Promise((done) => {
    let head = ''
    let tail = ''
    let cut = 0
    let late = false
    const take = (text: string) => {
      onData?.(text)
      const room = SHELL_HALF - head.length
      if (room > 0) {
        head += text.slice(0, room)
        text = text.slice(room)
      }
      tail += text
      if (tail.length > SHELL_HALF) {
        cut += tail.length - SHELL_HALF
        tail = tail.slice(-SHELL_HALF)
      }
    }
    // The person's command, run as they asked but outside the sandbox: the system's bash, the person's PATH without
    // a folder a sandboxed command could have planted a program in, and no key or token in its environment.
    const bash = outsideRun('bash', cwd, { personPath: true })
    if (!bash) {
      done({ output: `bash is not in ${SYSTEM_DIRS.join(', ')}`, code: null })
      return
    }
    // Its own process group, so a pipeline or anything it starts is stopped with it.
    const child = spawn(bash.file, ['-c', command], {
      cwd,
      env: bash.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // A child that left the group (setsid) can hold the pipes open for ever: they are let go.
    const letGo = () => {
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
      letGo()
    }
    let drain: NodeJS.Timeout | undefined
    let grace: NodeJS.Timeout | undefined
    const timer = setTimeout(() => {
      late = true
      kill()
    }, SHELL_LIMIT_MS)
    // As the agent's own commands are stopped: asked to end first, so a migration can clean up,
    // and killed after a grace, or at once by a second ctrl+c.
    const stop = () => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM')
      } catch {
        // Already gone.
      }
      grace = setTimeout(kill, SHELL_GRACE_MS)
    }
    onKill?.(kill)
    signal.addEventListener('abort', stop, { once: true })
    child.stdout.setEncoding('utf8').on('data', take)
    child.stderr.setEncoding('utf8').on('data', take)
    const finish = (code: number | null) => {
      clearTimeout(timer)
      clearTimeout(drain)
      clearTimeout(grace)
      signal.removeEventListener('abort', stop)
      const middle = cut ? `\n[... ${cut.toLocaleString('en-US')} characters cut ...]\n` : ''
      const note = late ? `\n[stopped after ${SHELL_LIMIT_MS / 1000} s]` : ''
      done({ output: `${head}${middle}${tail}${note}`, code })
    }
    child.on('error', (error) => {
      take(error.message)
      finish(null)
    })
    child.on('exit', () => {
      drain = setTimeout(letGo, SHELL_DRAIN_MS)
    })
    child.on('close', (code) => finish(code))
  })
}

/** The last HISTORY entries, and how many lines the file holds. */
function readHistory(file: string): { entries: string[]; lines: number } {
  const lines = (readOrNull(file) ?? '').split('\n').filter(Boolean)
  const entries = lines.flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line)
      return typeof value === 'string' ? [value] : []
    } catch {
      return []
    }
  })
  return { entries: entries.slice(-HISTORY), lines: lines.length }
}

/** What `~/.stellarator/config.json` sets: the theme, and whether to keep the spinner still. */
function readConfig(home: string): Pick<State, 'theme' | 'reducedMotion'> {
  try {
    const config = JSON.parse(readOrNull(join(home, 'config.json')) ?? '{}')
    const theme = config?.theme
    return {
      theme: theme === 'night' || theme === 'day' ? theme : 'auto',
      reducedMotion: config?.reducedMotion === true,
    }
  } catch {
    return { theme: 'auto', reducedMotion: false }
  }
}

/** What a sandbox that cannot run means, and what fixes it. */
export function unavailableLine(reason: string): string {
  const line = `The sandbox cannot run here: ${reason}. Every command asks first.`
  // The advice is for what bubblewrap itself reports; a reason about the project says what to do already.
  return /bwrap|bubblewrap|namespace|uid map/i.test(reason)
    ? `${line} On Linux, install bubblewrap; where AppArmor restricts user namespaces (Ubuntu 24.04 and later), allow them for bwrap.`
    : line
}

export function createStore(o: {
  version: string
  home: string
  cwd: string
  session: Session
  /** `provider/model`. */
  model: string
  /** The address given at start (--base-url, or the resumed session's own), for `model`'s provider. */
  baseUrl?: string
  budgetUsd?: number
  demo?: boolean
  /** The session goes when the process leaves (a plain --demo): no line says how to resume it. */
  throwaway?: boolean
  /**
   * Builds the provider for a `provider/model` at `baseUrl` (none: the provider's default), or
   * throws the line to show (no key, no base URL).
   */
  sendFor(model: string, baseUrl: string | undefined, hooks?: SendHooks): Send | Promise<Send>
  /** The models the person's Polytrope account may use, for /model (null: not signed in); none when left out. */
  accountModels?(): Promise<Model[] | null>
  /** What pays a polytrope/* model's calls; null when unknown. */
  balance?(): Promise<Funds | null>
  /** /login and /logout; none in the demo. */
  account?: Account
  /** `@name message` and /agents; none in the demo or under an agent's command. */
  agents?: HostedAgents
  /** /doctor's checks; left out, /doctor says it is not available. */
  doctor?(live: DoctorLive): Promise<Check[]>
  /** Every key in use; `mask` replaces each with ****. */
  secrets(): string[]
  /**
   * Settles once a secret still being read at start (the device token) is among `secrets`: an
   * export, a `!command` and a resumed session's replay wait for it. `unreadable`: the keychain did
   * not answer, so that secret is not known.
   */
  secretsReady?(): Promise<{ unreadable?: boolean } | undefined>
  /** Raw bytes to the terminal, for OSC 52: given by the Ink view only, never in plain mode. */
  write?(raw: string): void
  now?(): number
  /**
   * Opens the sandbox and its rules for the session in `sessionDir`; left out, commands run without it
   * (--no-sandbox). Each session the store moves to gets its own, since what it has read decides what is
   * remembered; all of them close when the person leaves.
   */
  contain?(sessionDir: string): Promise<Containment>
}): Store {
  const now = o.now ?? Date.now
  let session = o.session
  let model = o.model
  let budgetUsd = o.budgetUsd
  const historyFile = join(projectDir(o.home, o.cwd), 'history.jsonl')
  const read = readHistory(historyFile)
  let history = read.entries
  /** Lines in the file: it is appended to, and cut back to `history` once it passes twice HISTORY. */
  let historyLines = read.lines
  let historyWrites: Promise<unknown> = Promise.resolve()

  let state: State = {
    items: [],
    header: {
      version: o.version,
      cwd: o.cwd,
      shell: join(session.dir, 'shell'),
      home: o.home,
      sandbox: o.contain ? 'starting' : 'off',
      model,
      demo: o.demo === true,
    },
    busy: false,
    asides: 0,
    streaming: '',
    running: null,
    waiting: null,
    thinking: null,
    queue: [],
    card: null,
    picker: null,
    status: {
      model,
      contextPct: 0,
      costUsd: null,
      budgetUsd: budgetUsd ?? null,
      effort: session.meta.effort,
      balance: null,
      ...(session.meta.plan && { plan: true }),
    },
    ...readConfig(o.home),
    draft: null,
    draftImages: [],
    rewound: false,
    stopped: false,
    exited: false,
  }
  const listeners = new Set<() => void>()
  const set = (patch: Partial<State>) => {
    state = { ...state, ...patch }
    for (const listener of [...listeners]) listener()
  }

  const keys = () => o.secrets().filter((key) => key.length >= KEY_MIN)
  const mask = (text: string): string => {
    let out = text
    for (const key of keys()) out = out.split(key).join('****')
    return out
  }
  const scrub = (value: unknown): unknown =>
    typeof value === 'string'
      ? mask(value)
      : Array.isArray(value)
        ? value.map(scrub)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              // An id is never drawn and is given back as it was (a picker's row names what to forget).
              Object.entries(value).map(([k, v]) => [k, k === 'id' ? v : scrub(v)]),
            )
          : value
  // Every item passes the mask whole, so no field of one can carry a key to the screen.
  const emit = (item: Item) => {
    state.items.push(scrub(item) as Item)
    set({})
  }
  const notice = (tone: NoticeTone, text: string) => emit({ kind: 'notice', tone, text })

  const providerOf = (m: string) => m.split('/')[0] ?? m
  /**
   * The address each provider was last used at in this run, from the one given at start: a model
   * moved to another provider and back, or a session from before meta.json, still finds it.
   */
  const urls = new Map([[providerOf(o.model), o.baseUrl]])
  /**
   * Where `next` is sent: the session's recorded address when it was recorded for the same
   * provider, since the address is where the provider's key goes; else the one this run used for
   * that provider; else the provider's default. As cli.ts's baseUrlFor, and per session, so a
   * resumed or forked one keeps its own ahead of the one given at start.
   */
  const urlFor = (next: string) => {
    const own =
      providerOf(next) === providerOf(session.model ?? model) ? session.meta.baseUrl : undefined
    return own ?? urls.get(providerOf(next))
  }

  /** The context windows the gateway's list gives the account's Polytrope models, by id. */
  const windows = new Map<string, number>()
  const noteWindows = (list: Model[]) => {
    // A listed model whose window the list does not know is noted as 0, so it is not read again.
    for (const m of list)
      windows.set(
        m.id,
        typeof m.contextLength === 'number' && m.contextLength > 0 ? m.contextLength : 0,
      )
    return list
  }
  /** The model's context window, when known: a Polytrope model's, from the gateway's list. */
  const windowOf = (m = model) =>
    providerOf(m) === 'polytrope' ? windows.get(bareModel(m)) || undefined : undefined
  /** The reads of the gateway's list under way, by model: a switch during one reads for the new one. */
  const windowReads = new Map<string, Promise<void>>()
  /**
   * Reads the gateway's list for a polytrope/* model whose window is not known yet: again after a
   * read that failed or found no one signed in, but once a session for a model the list does not
   * have. A turn waits for it at most `WINDOW_WAIT_MS`, or until `signal` stops it, then goes on
   * with the window unknown; the read goes on and counts for the next one.
   */
  const loadWindow = async (signal?: AbortSignal) => {
    const id = bareModel(model)
    if (providerOf(model) !== 'polytrope' || windows.has(id) || !o.accountModels) return
    let read = windowReads.get(id)
    read ??= o
      .accountModels()
      .then(
        (list) => {
          if (!list) return
          noteWindows(list)
          // Not on the list: looked up once.
          if (!windows.has(id)) windows.set(id, 0)
          if (windows.get(bareModel(model))) refreshCost(true)
        },
        () => {},
      )
      .finally(() => {
        windowReads.delete(id)
      })
    windowReads.set(id, read)
    let timer: NodeJS.Timeout | undefined
    let stop = () => {}
    await Promise.race([
      read,
      new Promise<void>((done) => {
        stop = () => done()
        timer = setTimeout(stop, WINDOW_WAIT_MS)
        signal?.addEventListener('abort', stop, { once: true })
      }),
    ])
    clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
  }
  /** The meter for a call of `tokens`: its share of the point where the conversation is compacted. */
  const pctOf = (tokens: number) =>
    Math.min(100, Math.round((tokens / compactAt(bareModel(model), windowOf())) * 100))

  /**
   * The cost from the session's events; with `meter`, the context meter too, from its last call
   * (a session opened or switched to). A conversation with no call recorded (a fork) is unknown.
   */
  const refreshCost = (meter = false) => {
    const usage = usageOf(session.dir)
    const costUsd = usage.known ? usage.usd : null
    if (!meter) return set({ status: { ...state.status, costUsd } })
    const { last } = usage
    const contextPct = last
      ? pctOf(last.inputTokens + last.outputTokens)
      : session.state.messages.length > 0
        ? null
        : 0
    set({ status: { ...state.status, costUsd, contextPct } })
  }

  /** What the last turn on Polytrope cost, to tell how many more the balance covers. */
  let lastTurnUsd: number | null = null
  /** Who paid the last gateway call, as its `X-Polytrope-Funding` says; unknown from an older server. */
  let lastFunding: Funding | undefined
  /**
   * Reads the balance again on a polytrope/* model (at start, after each turn, on a switch); a
   * balance that turns low says so once. One that cannot be read is not shown.
   */
  let balanceReads = 0
  const refreshBalance = async () => {
    // Each read is numbered: one that answers after a later read has is dropped.
    const read = ++balanceReads
    if (providerOf(model) !== 'polytrope' || !o.balance) {
      if (state.status.balance) set({ status: { ...state.status, balance: null } })
      return
    }
    const funds = await o.balance().catch(() => null)
    if (read !== balanceReads || providerOf(model) !== 'polytrope') return
    if (funds === null || (funds.leftUsd === null && funds.planPct === null))
      return set({ status: { ...state.status, balance: null } })
    const { leftUsd, planSpent } = funds
    // Who paid the last call, as the gateway named it: the plan shows its meter alone, the credits
    // themselves, the owner nothing to warn about. Unnamed (an older server), the funds decide.
    const planPct = lastFunding === 'balance' ? null : funds.planPct
    // The call that used up the plan was the plan's: its $0 credits behind it are still worth saying.
    if (lastFunding === 'plan' && planPct !== null && !planSpent)
      return set({ status: { ...state.status, balance: { leftUsd: null, low: false, planPct } } })
    // The last turn's cost is the provider's price; the credits pay it at the markup. Beside a
    // plan that still pays, credits at $0 are no warning: they are only its fallback.
    const turn = lastTurnUsd
    const low =
      lastFunding !== 'owner' &&
      turn !== null &&
      turn > 0 &&
      leftUsd !== null &&
      (planPct === null || leftUsd > 0 || planSpent === true) &&
      leftUsd < turn * PAYG_MARKUP * 10
    if (planPct !== null && !low)
      return set({ status: { ...state.status, balance: { leftUsd, low: false, planPct } } })
    if (low && !state.status.balance?.low)
      notice(
        'warn',
        `Your Polytrope balance, ${costText(leftUsd)}, covers fewer than 10 turns like the last one (${costText(turn)} at the provider's price, about ${Math.round((PAYG_MARKUP - 1) * 100)}% more from the balance). Top up at ${TOP_UP}.`,
      )
    set({
      status: { ...state.status, balance: { leftUsd, low, ...(planPct !== null && { planPct }) } },
    })
  }

  /**
   * Shows what the session holds, once every secret read at start is known: what is drawn is
   * masked once, so a token in an old session's text must be among the keys first.
   */
  const replay = () => {
    if (!o.secretsReady) return opened()
    void o.secretsReady().then((read) => {
      if (read?.unreadable) notice('warn', UNREAD_KEYCHAIN)
      opened()
    })
  }
  /** Shows what the session holds: its conversation so far, and a call it lost. */
  const opened = () => {
    const { items, lost } = replayOf(session.state)
    if (items.length > 0) {
      notice('info', 'Earlier in this session')
      for (const item of items) emit(item)
    }
    if (lost) notice('warn', LOST)
  }

  // ---- the turn, or a !command, in progress ----
  let controller: AbortController | null = null
  let killJobs = () => {}
  /** The log of the job the turn's bash call waits on, for the live tail. */
  let currentJob: () => { log: string } | null = () => null
  /** The end of a running `!command`'s output, for the live tail; `bangCut` once its start went. */
  let bangOut = ''
  let bangCut = false
  let work: Promise<void> = Promise.resolve()
  let leaving = false
  /** `!command`s run since the last message, to go with the next one to the model. */
  let held = ''
  /** The jobs turns left running, with the folder of the session each ran in. */
  const left: (LeftJob & { dir: string; done?: true; gone?: true })[] = []
  /**
   * Whether a job's group still holds its processes, as shell.ts's `alive` asks. Once seen gone, or once its pid
   * names a process that started after it, it is gone for good: the pid may be given to another program, never to
   * be signalled. A group left with only dead entries is asked again: while they stay, the pid is not given out.
   * Reuse is asked only once the command ended: until then its pid is its own, whatever the clock did since.
   */
  const lives = (job: (typeof left)[number]) => {
    if (!job.gone && (!groupExists(job.pid) || (job.done && startedAfter(job.pid, job.started))))
      job.gone = true
    return !job.gone && groupLives(job.pid)
  }
  /**
   * Those that still run: a command that has not ended, or, outside the sandbox, whose group lives on
   * (a server it started); in the sandbox a job's processes end with its command.
   */
  const running = () => left.filter((job) => !job.done || (!job.sandboxed && lives(job)))
  /** Counts again while a job is listed: a group that ends on its own tells nobody. */
  let recount: ReturnType<typeof setInterval> | null = null
  const countJobs = () => {
    const jobs = running().length
    if ((state.status.jobs ?? 0) !== jobs) set({ status: { ...state.status, jobs } })
    if (jobs > 0 && !recount && !leaving) {
      recount = setInterval(countJobs, JOBS_RECOUNT_MS)
      recount.unref?.()
    } else if (jobs === 0 && recount) {
      clearInterval(recount)
      recount = null
    }
  }

  /** Runs `job` as the work in progress; what was queued meanwhile goes next, or back to the input. */
  const start = (job: (signal: AbortSignal) => Promise<boolean>) => {
    const current = new AbortController()
    controller = current
    set({ busy: true })
    work = (async () => {
      let ok = false
      try {
        ok = await job(current.signal)
      } catch (error) {
        notice('needsYou', messageOf(error))
      }
      controller = null
      killJobs = () => {}
      currentJob = () => null
      const queued = state.queue
      // Busy stays on when the queue goes next, so nothing watching sees a gap between the turns.
      const next = queued.length > 0 && ok && !leaving
      set({
        busy: next,
        running: null,
        waiting: null,
        thinking: null,
        streaming: '',
        queue: [],
      })
      if (queued.length === 0) return
      const text = queued.map((q) => q.text).join('\n\n')
      const typed = queued.map((q) => q.typed ?? q.text).join('\n\n')
      if (next) {
        const images = queued.flatMap((q) => q.images ?? [])
        // A queued /review keeps its turn read-only, whatever was queued with it.
        const readOnly = queued.some((q) => q.readOnly)
        start((signal) => turn(text, images, signal, readOnly, typed))
      } else {
        // Stopped or failed: what was typed meanwhile is the person's to send again or not.
        giveDraft(
          typed,
          queued.flatMap((q) => q.images ?? []),
          current.signal.aborted,
        )
      }
    })()
  }

  /** Puts text, and the pictures sent with it, back into the input after what is there. */
  const giveDraft = (text: string, images: Picture[], stopped = false) => {
    set({
      draft: [state.draft, text].filter(Boolean).join('\n\n'),
      draftImages: [...state.draftImages, ...images],
      // Text given back is to be sent again: the draft is no longer only a rewound prompt.
      rewound: false,
      stopped,
    })
  }

  /** A compaction, the loop's or /compact's: its sizes, or that it failed. */
  const compacted = (report: CompactionReport) => {
    if (!report.ok) {
      notice(
        'warn',
        `Could not compact the conversation at ${tokens(report.sizeBefore)} tokens; it goes on whole, and the model may refuse it once it is too long. /rewind or a new session makes room.`,
      )
      return
    }
    notice(
      'info',
      `Compacted the conversation to fit: ${tokens(report.sizeBefore)} → ${tokens(report.sizeAfter)} tokens. Earlier detail is now a summary; /rewind still reaches every turn.`,
    )
    set({ status: { ...state.status, contextPct: pctOf(report.sizeAfter) } })
  }

  /**
   * `/compact`: the conversation summarized now, in a turn of its own so /rewind reaches what it
   * replaced; the budget is checked before the call, which counts against it.
   */
  const compactNow = async (focus: string, signal: AbortSignal): Promise<boolean> => {
    // Checked first, so a /compact with nothing to do leaves no turn for /rewind to list; by the
    // model's window, read again if it is not known yet.
    if (providerOf(model) === 'polytrope') await loadWindow(signal)
    if (signal.aborted) return false
    const messages = Array.isArray(session.state.messages) ? session.state.messages : []
    if (carried(messages, compactAt(bareModel(model), windowOf())).tail.length >= messages.length) {
      notice('info', 'Nothing to compact yet: the newest turn is always kept whole.')
      return true
    }
    const spent = usageOf(session.dir).usd
    const leftUsd = budgetUsd === undefined ? undefined : budgetUsd - spent
    if (leftUsd !== undefined && leftUsd <= 0) {
      notice('warn', endNotice('max_usd', budgetUsd)?.text ?? '')
      return false
    }
    try {
      // Pictures the gateway's limit left out are left out of the summary too, for good.
      const send = await o.sendFor(model, urlFor(model), {
        onShrunk(left) {
          const n = left.older + left.read + left.newest
          notice(
            'warn',
            `${shrunkLine(left)} The summary was written without ${n === 1 ? 'it' : 'them'}.`,
          )
        },
      })
      const bare = bareModel(model)
      const result = await runTurn({
        prompt: '',
        compact: focus,
        model: bare,
        contextLength: windowOf(),
        send,
        session,
        home: o.home,
        cwd: o.cwd,
        effort: session.meta.effort,
        budgetUsd: leftUsd,
        signal,
        asker,
        containment: await containmentOf(session),
        onCompacted: compacted,
        // The turn begins only with a summary in hand, so a failed or stopped /compact leaves none to
        // rewind to; begun before the summary is saved, it keeps the conversation as it was.
        onSummary: async () => {
          await session.beginTurn(focus ? `/compact ${focus}` : '/compact')
        },
      })
      if (result.reason === 'nothing') {
        notice('info', 'Nothing to compact yet: the newest turn is always kept whole.')
      } else if (result.reason === 'interrupted')
        notice('info', 'Interrupted; nothing was compacted.')
      return result.status === 'done'
    } catch (error) {
      // A Polytrope refusal is its own line, as for a turn; any other error is told as before.
      const line = refusedLine(providerOf(model), error)
      if (line === undefined) throw error
      notice('needsYou', line)
      return false
    } finally {
      refreshCost()
      // The call spent from the Polytrope balance, as a turn's do.
      void refreshBalance()
    }
  }

  /** The `/btw` questions being answered: an interrupt or leaving stops them too. */
  const sides = new Set<AbortController>()
  /** What every `/btw` has spent, which a turn at work reads live so the budget holds for both. */
  let sideUsd = 0
  /**
   * `/btw`: a side question on the conversation as saved, answered without tools beside the work in
   * progress and shown as an aside; the budget is checked before its call, which counts against it.
   */
  const side = async (question: string): Promise<void> => {
    const spent = usageOf(session.dir).usd
    const leftUsd = budgetUsd === undefined ? undefined : budgetUsd - spent
    if (leftUsd !== undefined && leftUsd <= 0) {
      notice('warn', endNotice('max_usd', budgetUsd)?.text ?? '')
      return
    }
    const controller = new AbortController()
    sides.add(controller)
    set({ asides: sides.size })
    try {
      const result = await runTurn({
        prompt: `${SIDE_LEAD}${question}`,
        side: true,
        model: bareModel(model),
        send: await o.sendFor(model, urlFor(model), {
          onShrunk(left) {
            notice('warn', shrunkLine(left))
          },
        }),
        session,
        home: o.home,
        cwd: o.cwd,
        effort: session.meta.effort,
        budgetUsd: leftUsd,
        signal: controller.signal,
        asker,
        containment: await containmentOf(session),
        onUsage(u) {
          sideUsd += u.cost ?? 0
        },
      })
      if (result.status !== 'done') return notice('info', 'The side question was stopped.')
      // With no steps allowed every stop reads max_steps: a call asked for counts a step, a cut reply does not.
      const tried = result.reason !== 'max_steps' ? '' : result.steps > 0 ? SIDE_TOOLS : SIDE_CUT
      emit({
        kind: 'aside',
        question,
        text: [result.text.trim(), tried].filter(Boolean).join('\n\n'),
      })
    } catch (error) {
      // A Polytrope refusal is its own line, as for a turn; any other error is told as before.
      const line = refusedLine(providerOf(model), error)
      if (line === undefined) throw error
      notice('needsYou', line)
    } finally {
      sides.delete(controller)
      set({ asides: sides.size })
      refreshCost()
      void refreshBalance()
    }
  }

  // ---- hosted Polytrope agents ----
  /** The agents as last listed, kept AGENTS_KEEP_MS; a failed listing is not kept. */
  let agentList: { at: number; list: Promise<Agent[]> } | null = null
  /** The last list that arrived, for an @ typed while the agent works; null until one has. */
  let agentsKnown: Agent[] | null = null
  const agentsNow = (): Promise<Agent[]> => {
    if (!o.agents) return Promise.resolve([])
    if (!agentList || now() - agentList.at > AGENTS_KEEP_MS) {
      const entry = { at: now(), list: o.agents.list() }
      agentList = entry
      entry.list.then(
        (list) => {
          agentsKnown = list
        },
        () => {
          if (agentList === entry) agentList = null
        },
      )
    }
    return agentList.list
  }
  /** The agent `name` names: its id, else its name in any case; null for none, a line for several. */
  const agentNamed = (agents: Agent[], name: string): Agent | string | null => {
    const byId = agents.find((a) => a.id === name)
    if (byId) return byId
    const named = agents.filter((a) => a.name.toLowerCase() === name.toLowerCase())
    if (named.length === 0) return null
    if (named.length === 1) return named[0] as Agent
    return `Several agents are named ${name}: use the id (${named.map((a) => a.id).join(', ')}). /agents lists them.`
  }
  /**
   * What `@word` names: an agent, the model (null), or a line saying why it comes back. `@agent:name`
   * names only an agent and `@./name` only a file; a bare word naming both is not guessed at.
   */
  const addressed = (agents: Agent[], word: string): Agent | string | null => {
    const explicit = word.startsWith(AGENT_PREFIX)
    const name = explicit ? word.slice(AGENT_PREFIX.length) : word
    const agent = agentNamed(agents, name)
    if (agent === null)
      return explicit ? `None of your Polytrope agents is named ${name}: /agents lists them.` : null
    if (typeof agent === 'string' || explicit || attachmentsOf(`@${word}`, o.cwd).length === 0)
      return agent
    return `@${name} is a file here and one of your agents: write @./${name} for the file or @${AGENT_PREFIX}${name} for the agent.`
  }

  /**
   * `@name message`, typed as `typed`: when `name` is one of the person's hosted agents, the
   * message goes to it and its run is followed; else it is a message for the model, as typed.
   */
  /** Not signed in, for a word that may name something else: `@agent:` names only an agent. */
  const signedOut = (error: unknown, word: string) =>
    error instanceof PolytropeError &&
    error.code === 'not_signed_in' &&
    !word.startsWith(AGENT_PREFIX)
  /** Signed out, a word that names no file may have meant an agent: the person is told where it went. */
  const toModelSignedOut = (word: string) => {
    if (attachmentsOf(`@${word}`, o.cwd).length === 0)
      notice('info', 'Not signed in to Polytrope; sent to the model.')
  }
  const toAgent = (name: string, text: string, images: Picture[], typed: string) => {
    // A list that arrives once the person is leaving starts nothing.
    if (leaving) return
    if (state.busy) {
      if (agentsKnown === null) {
        // No list yet (plain mode has no finder to ask for one): it is asked for, a while, before
        // deciding, since a guess would send a message meant for an agent to the model.
        let timer: ReturnType<typeof setTimeout> | undefined
        const late = new Promise<never>((_, fail) => {
          timer = setTimeout(() => fail(new Error('late')), AGENTS_WAIT_MS)
          timer.unref?.()
        })
        void Promise.race([agentsNow(), late])
          .then(
            () => toAgent(name, text, images, typed),
            (error: unknown) => {
              // Signed out, no name is an agent's: it is the person's own text.
              if (signedOut(error, name)) {
                toModelSignedOut(name)
                return message(typed, images)
              }
              notice(
                'needsYou',
                'Could not list your Polytrope agents; send it again, or start it with a space to send it to the model.',
              )
              giveDraft(typed, images)
            },
          )
          .finally(() => clearTimeout(timer))
        return
      }
      // Queued, it would go to the model with what else was queued: it waits in the input instead.
      const agent = addressed(agentsKnown, name)
      if (agent === null) return message(typed, images)
      notice(
        'info',
        typeof agent === 'string'
          ? agent
          : `A message to ${agent.name} goes once the work in progress ends: press esc to stop it, or send it then.`,
      )
      giveDraft(typed, images)
      return
    }
    start(async (signal) => {
      let agents: Agent[]
      try {
        agents = await agentsNow()
      } catch (error) {
        // Not signed in: an @ word is the person's own text.
        if (signedOut(error, name)) {
          toModelSignedOut(name)
          return turn(typed, images, signal)
        }
        notice(
          'needsYou',
          `Could not list your Polytrope agents: ${sentence(messageOf(error))} The message is back in the input.`,
        )
        giveDraft(typed, images)
        return false
      }
      const agent = addressed(agents, name)
      if (agent === null) return turn(typed, images, signal)
      if (typeof agent === 'string' || images.length > 0) {
        notice(
          'info',
          typeof agent === 'string'
            ? agent
            : 'A hosted agent takes text only: send the picture to it in Polytrope.',
        )
        giveDraft(typed, images)
        return false
      }
      return follow(agent, text, typed, signal)
    })
  }

  /**
   * Sends `text` to a hosted agent and follows its run in the transcript: its reply as it streams,
   * its tool calls as steps, its send and post cards as cards. Esc stops following and decides
   * nothing: the run, and any card, go on in Polytrope.
   */
  const follow = async (
    agent: Agent,
    text: string,
    typed: string,
    signal: AbortSignal,
  ): Promise<boolean> => {
    const api = o.agents as HostedAgents
    const name = agent.name
    let runId: string
    try {
      ;({ runId } = await api.send(agent.id, text))
    } catch (error) {
      notice(
        'needsYou',
        `Could not send to ${name}: ${sentence(messageOf(error))} The message is back in the input.`,
      )
      giveDraft(typed, [])
      return false
    }
    emit({ kind: 'user', text: typed, images: 0 })
    // A run resumed after a pause starts its reply over: `fresh` is the reply since its last
    // run.started, `drawn` what was shown of it; only what is new is shown. `block` is the open
    // block, held back at its end while that could be the start of a key.
    let fresh = ''
    let drawn = ''
    let block = ''
    const show = () => {
      const ready = block.length - keyPrefix(block, keys())
      set({ streaming: mask(block.slice(0, ready)), streamBlock })
    }
    const flush = () => {
      const done = blockOf(block)
      if (done.trim()) emit({ kind: 'text', markdown: done })
      block = ''
      streamBlock++
      set({ streaming: '', streamBlock })
    }
    let failure = ''
    /** When a run parked at the plan's line wakes, from its `run.window` event. */
    let refillsAt: string | undefined
    const onEvent = ({ seq, type, payload }: RunEvent) => {
      if (type === 'run.started') fresh = ''
      else if (type === 'text.delta' && typeof payload.delta === 'string' && payload.delta) {
        fresh += payload.delta
        if (drawn.startsWith(fresh)) return
        if (fresh.startsWith(drawn)) block += fresh.slice(drawn.length)
        else {
          flush()
          notice('info', 'The reply starts over.')
          block = fresh
        }
        drawn = fresh
        show()
      } else if (type === 'tool.call') {
        flush()
        const tool = String(payload.name ?? 'tool')
        emit({
          kind: 'step',
          step: {
            callId: `${runId}:${seq}`,
            name: tool,
            summary: String(payload.title ?? ''),
            durationMs: 0,
            ok: true,
            result: '',
            output: '',
          },
        })
      } else if (type === 'elicitation.requested') {
        flush()
        notice('needsYou', `${name} asks a question: answer it in Polytrope.`)
      } else if (type === 'delegate.approval' && payload.status === 'pending') {
        // A delegated agent's card: only Polytrope decides it, and the run waits for it there.
        flush()
        notice(
          'needsYou',
          `${String(payload.agentName ?? '')} asks (for ${name}): ${String(payload.title ?? '')}. Answer it in Polytrope.`,
        )
      } else if (type === 'run.failed') failure = String(payload.message ?? '')
      else if (type === 'run.window' && typeof payload.refillsAt === 'string')
        refillsAt = payload.refillsAt
    }
    /** The cards a paused run waits on: true when each was decided here, so following goes on. */
    const onPause = async (pending: RunEvent[]): Promise<boolean> => {
      flush()
      let waits = false
      for (const { payload } of pending) {
        if (payload.name === 'request_credential' || payload.name === 'ask_user') {
          notice(
            'needsYou',
            payload.name === 'ask_user'
              ? `${name} asks a question: answer it in Polytrope.`
              : `${name} asks for a credential: open Polytrope to give it.`,
          )
          waits = true
          continue
        }
        const id = typeof payload.approvalId === 'string' ? payload.approvalId : ''
        let card = {
          toolName: String(payload.name),
          category: typeof payload.category === 'string' ? payload.category : '',
          summary: String(payload.summary),
          expiresAt: String(payload.expiresAt),
        }
        for (;;) {
          const asks = `${name} asks ${card.category ? `to ${card.category} (${card.toolName})` : `to use ${card.toolName}`}`
          const line = `${asks}: ${card.summary}`
          // Only sends and posts are answered here, as `stellarator agent` answers them.
          if (!id || !answersHere(card.toolName, card.category)) {
            notice('needsYou', `${sentence(line)} Answer it in Polytrope.`)
            waits = true
            break
          }
          // The summary as the command: the card shows a title in three rows and cuts it there,
          // but shows a command whole, or says ctrl+o prints it, so all of it can be read.
          const request: CardRequest = {
            id,
            kind: 'agent',
            title: asks,
            command: card.summary,
            sources: [],
            options: ['once', 'no'],
          }
          const answer = await ask(request, signal)
          // Decided only as it was shown: a card changed meanwhile is shown and judged again.
          const latest = await api.cardNow(id)
          if (latest === 'decided') {
            notice('info', 'It was already decided in Polytrope.')
            break
          }
          if (!latest) {
            notice('needsYou', 'Answer it in Polytrope.')
            waits = true
            break
          }
          // Compared as shown: the server's fields coerced as the shown card's were, as
          // `stellarator agent` does, so a field that is not a string does not read as a change.
          const asHeld = {
            toolName: String(latest.toolName),
            category: typeof latest.category === 'string' ? latest.category : '',
            summary: String(latest.summary),
            expiresAt: String(latest.expiresAt),
          }
          if (!sameCard(asHeld, card)) {
            notice('warn', 'The card changed in Polytrope.')
            card = asHeld
            continue
          }
          const decision = answer === 'once' ? 'approve' : 'deny'
          const sent = await api.decide(id, decision).catch((error: unknown) => {
            notice(
              'warn',
              'Your answer may not have reached Polytrope; the card still waits there.',
            )
            throw error
          })
          if (sent === 'already_decided') notice('info', 'It was already decided in Polytrope.')
          // Recorded only once sent, with the summary, so two cards of one tool read apart.
          else emit({ kind: 'card', request: { ...request, target: line }, answer })
          break
        }
      }
      return !waits
    }
    try {
      const end = await api.follow({ runId, onEvent, onPause, signal })
      flush()
      if (end === 'finished') {
        const line = await api.receipt(runId).catch(() => null)
        if (line) emit({ kind: 'receipt', line: `${name} · ${line}` })
        return true
      }
      if (end === 'waiting') notice('needsYou', 'The run waits for you in Polytrope.')
      else if (end === 'parked') notice('needsYou', await api.parkedLine(refillsAt))
      else if (end === 'failed') notice('needsYou', `The run failed: ${failure}`)
      else notice('info', 'The run was cancelled.')
      return end !== 'failed'
    } catch (error) {
      flush()
      if (!signal.aborted) throw error
      notice(
        'info',
        `Stopped following ${name}. The run goes on in Polytrope, where its cards wait.`,
      )
      return false
    }
  }

  /** One turn: the message, the reply as it streams, each step, then the receipt. */
  const turn = async (
    text: string,
    images: Picture[],
    signal: AbortSignal,
    readOnly = false,
    typed = text,
  ): Promise<boolean> => {
    // Nothing shows as sent until the turn has begun: until then the message goes back to the
    // input, as typed, so a /review comes back as the command that runs it read-only.
    const giveBack = (tone: NoticeTone, line: string) => {
      notice(tone, line)
      giveDraft(typed, images)
      return false
    }
    const spent = usageOf(session.dir).usd
    const sideAt = sideUsd
    const leftUsd = budgetUsd === undefined ? undefined : budgetUsd - spent
    if (leftUsd !== undefined && leftUsd <= 0) {
      return giveBack('warn', endNotice('max_usd', budgetUsd)?.text ?? '')
    }
    let send: Send
    const provider = providerOf(model)
    // A Polytrope model's window, read again if a sign-in or the list failed before: it sets when
    // the turn compacts.
    if (provider === 'polytrope') await loadWindow(signal)
    // Stopped while it waited: nothing was sent, and the message goes back to the input.
    if (signal.aborted) {
      giveDraft(typed, images, true)
      return false
    }
    /** Calls a Polytrope restart cut off and the gateway was asked again, for the receipt. */
    let restarted = 0
    try {
      send = await o.sendFor(model, urlFor(model), {
        retryRestart: budgetUsd === undefined,
        onRestart() {
          restarted += 1
        },
        onShrunk(left) {
          notice('warn', shrunkLine(left))
        },
        onFunding(funding) {
          lastFunding = funding
        },
        onWait(wait) {
          const reason =
            wait.status === 429 ? 'rate limited (429)' : `${provider} is busy (${wait.status})`
          set({
            waiting: {
              reason: mask(reason),
              until: now() + wait.ms,
              attempt: `${wait.attempt} of ${wait.of}`,
            },
          })
        },
      })
    } catch (error) {
      // The line already says what is wrong and what to do (no key, no address).
      return giveBack('needsYou', messageOf(error))
    }
    try {
      await session.beginTurn(text)
    } catch (error) {
      return giveBack(
        'needsYou',
        `Could not start the turn: ${sentence(messageOf(error))} Nothing was sent; the message is back in the input.`,
      )
    }
    emit({ kind: 'user', text, images: images.length })
    const said = held + text
    held = ''
    const prompt: string | ResponsesPart[] =
      images.length === 0
        ? said
        : [
            { type: 'input_text', text: said },
            ...images.map((p) => ({
              type: 'input_image' as const,
              detail: 'auto' as const,
              imageUrl: `data:${p.mediaType};base64,${p.base64}`,
            })),
          ]

    // The reply's open block, worked on a delta at a time and never as a whole, so a long block
    // costs no more per delta than a short one: `parts` are its deltas, `shown` what the screen may
    // draw (masked), `unshown` the end held back while it could be the start of a key. Of the line
    // being written only its start, its length and whether it is blank are kept: enough to tell a
    // fence or a blank line.
    let parts: string[] = []
    streamBlock++
    let shown = ''
    let unshown = ''
    let fence: string | null = null
    let lineStart = ''
    let lineLength = 0
    let lineBlank = true
    const show = () => {
      const ready = unshown.length - keyPrefix(unshown, keys())
      if (ready > 0) {
        shown += mask(unshown.slice(0, ready))
        unshown = unshown.slice(ready)
      }
      if (shown !== state.streaming || streamBlock !== state.streamBlock) {
        set({ streaming: shown, streamBlock })
      }
    }
    const addToLine = (piece: string) => {
      if (lineStart.length < LINE_PEEK) lineStart += piece.slice(0, LINE_PEEK - lineStart.length)
      lineLength += piece.length
      if (lineBlank && piece.trim()) lineBlank = false
    }
    const finish = (text: string) => {
      const block = blockOf(text)
      if (block.trim()) emit({ kind: 'text', markdown: block })
    }
    const flush = () => {
      finish(parts.join(''))
      parts = []
      streamBlock++
      shown = ''
      unshown = ''
      fence = null
      lineStart = ''
      lineLength = 0
      lineBlank = true
      show()
    }
    const take = (delta: string) => {
      // Where the last blank line outside a fence ends in this delta: the blocks before it are done.
      let settled = -1
      let from = 0
      for (let nl = delta.indexOf('\n'); nl >= 0; nl = delta.indexOf('\n', from)) {
        addToLine(delta.slice(from, nl))
        if (fence) {
          if (lineLength <= LINE_PEEK && isClose(lineStart, fence)) fence = null
        } else {
          const open = FENCE.exec(lineStart)
          if (open) fence = open[1] ?? '```'
          else if (lineBlank) settled = nl + 1
        }
        lineStart = ''
        lineLength = 0
        lineBlank = true
        from = nl + 1
      }
      addToLine(delta.slice(from))
      if (settled < 0) {
        parts.push(delta)
        unshown += delta
      } else {
        parts.push(delta.slice(0, settled))
        finish(parts.join(''))
        parts = [delta.slice(settled)]
        streamBlock++
        shown = ''
        unshown = delta.slice(settled)
      }
      show()
    }
    // The model's reasoning: kept as it comes, shown as one item once its answer moves on.
    let thought = ''
    const think = () => {
      if (state.thinking !== null) return
      flush()
      thought = ''
      set({ thinking: now() })
    }
    const endThought = () => {
      if (state.thinking === null) return
      const ms = Math.max(1, now() - state.thinking)
      set({ thinking: null })
      emit({ kind: 'thought', ms, text: clip(thought, STEP_OUTPUT_MAX) })
      thought = ''
    }
    /** The lines each edit or write of this turn added and removed, by path, for the receipt. */
    const changed = new Map<string, { added: number; removed: number }>()
    /** A file's text as it was before a `write` changed it, by call. */
    const before = new Map<string, string | null>()
    // As the file tools resolve it (run.ts gives the shell <session>/shell): after a `cd`, a
    // relative path is under the shell's folder, so one file is not counted under two names.
    const pathOf = (args: Record<string, unknown>) =>
      typeof args.path === 'string'
        ? resolve(shellCwd(join(session.dir, 'shell'), o.cwd), args.path)
        : null
    /**
     * How many matches an edit changed: replace_all changes each one, which its diff of one match
     * does not show. The tool says the lines it changed, each match's lines times the matches.
     */
    const matchesOf = (e: Extract<ToolEvent, { phase: 'end' }>) => {
      const old = e.args.old_string
      if (e.args.replace_all !== true || typeof old !== 'string' || !old) return 1
      const lines = old.split('\n').length - (old.endsWith('\n') ? 1 : 0)
      try {
        const { removed } = JSON.parse(e.output) as { removed?: unknown }
        return typeof removed === 'number' && lines > 0
          ? Math.max(1, Math.round(removed / lines))
          : 1
      } catch {
        return 1
      }
    }
    const times = (stat: { added: number; removed: number }, n: number) => ({
      added: stat.added * n,
      removed: stat.removed * n,
    })

    const stepOf = (e: Extract<ToolEvent, { phase: 'end' }>): StepView => {
      const { args } = e
      const path = pathOf(args)
      let result = ''
      let diff: StepView['diff']
      if (e.name === 'bash') {
        const code = /^exit code: (\d+)/.exec(e.output)?.[1]
        if (code !== undefined) result = `exit ${code}`
      } else if (e.ok && e.name === 'edit' && typeof args.new_string === 'string') {
        const lines = diffLines(String(args.old_string ?? ''), args.new_string)
        const startLine = path ? lineOf(path, args.new_string) : undefined
        diff = { ...(startLine !== undefined && { startLine }), lines: marked(lines) }
        const { added, removed } = times(diffStat(lines), matchesOf(e))
        result = `+${added} −${removed}`
      } else if (e.ok && e.name === 'write' && typeof args.content === 'string') {
        const was = before.get(e.callId) ?? null
        const lines = diffLines(was ?? '', args.content)
        // As an edit shows: the changed lines with 3 of context, not the whole file from its top.
        diff = hunks(marked(lines))
        result = was === null ? `+${diffStat(lines).added}` : statOf(lines)
      }
      return {
        callId: e.callId,
        name: e.name,
        summary: e.summary,
        durationMs: e.durationMs,
        ok: e.ok,
        result,
        ...(diff && { diff }),
        output: e.output,
      }
    }

    try {
      const bare = bareModel(model)
      const result = await runTurn({
        prompt,
        model: bare,
        contextLength: windowOf(),
        send,
        session,
        home: o.home,
        secrets: keys(),
        cwd: o.cwd,
        effort: session.meta.effort,
        budgetUsd: leftUsd,
        // Read when the turn starts: /plan during a turn counts from the next one.
        readOnly: readOnly || state.status.plan === true,
        // Only what the person typed: a /review's prompt is git's output, whose @ words name no file to send.
        attach: typed === text ? attachmentsOf(text, o.cwd) : [],
        onAttached(results) {
          const done = results.filter((r) => !r.reason).map((r) => r.as)
          if (done.length > 0) {
            notice('info', `${count(done.length, 'file')} attached: ${done.join(', ')}.`)
          }
          for (const r of results) {
            if (r.reason)
              notice(
                'warn',
                `Not attached: ${r.as}: ${sentence(r.reason)} It stays a path in the message.`,
              )
          }
        },
        spentElsewhere: () => sideUsd - sideAt,
        signal,
        // The store's own asker draws containment's requests as cards.
        asker,
        containment: await containmentOf(session),
        onEvent(e) {
          if (state.waiting) set({ waiting: null })
          const added =
            e.type === 'response.output_item.added'
              ? (e.item as { type?: unknown } | undefined)?.type
              : undefined
          if (added === 'reasoning') think()
          else if (e.type === 'response.reasoning_text.delta') {
            think()
            thought += String(e.delta ?? '')
          } else if (e.type === 'response.output_text.delta') {
            endThought()
            take(String(e.delta ?? ''))
          } else if (added !== undefined) {
            endThought()
            if (added === 'message') flush()
          }
        },
        steer() {
          // A message with a picture is not a steer (a steer is text): it waits for the next turn.
          const taken = state.queue.filter((q) => q.steer && !q.images?.length)
          if (taken.length === 0) return []
          set({ queue: state.queue.filter((q) => !taken.includes(q)) })
          for (const q of taken) emit({ kind: 'user', text: q.text, images: 0, steered: true })
          // A steer joins the turn as text: a file it names is not read in, which is said once.
          if (taken.some((q) => attachmentsOf(q.text, o.cwd).length > 0))
            notice(
              'info',
              'Files named in a steer are not attached; send it as its own message to attach them.',
            )
          return taken.map((q) => q.text)
        },
        onTool(e) {
          if (state.waiting) set({ waiting: null })
          if (e.phase === 'start') {
            endThought()
            flush()
            const path = pathOf(e.args)
            if (e.name === 'write' && path) before.set(e.callId, readOrNull(path))
            set({
              running: {
                callId: e.callId,
                name: e.name,
                summary: mask(e.summary),
                startedAt: now(),
              },
            })
          } else {
            set({ running: null })
            const step = stepOf(e)
            const path = pathOf(e.args)
            if (step.diff && path) {
              const { added, removed } = times(
                diffStat(step.diff.lines),
                e.name === 'edit' ? matchesOf(e) : 1,
              )
              const was = changed.get(path) ?? { added: 0, removed: 0 }
              changed.set(path, { added: was.added + added, removed: was.removed + removed })
            }
            emit({ kind: 'step', step: kept(step) })
            before.delete(e.callId)
          }
        },
        onUsage(u) {
          // The cost moves with each call; the turn's end reads it again from the events.
          const was = state.status.costUsd
          const costUsd = was === null || u.cost === undefined ? null : was + u.cost
          set({
            status: { ...state.status, contextPct: pctOf(u.inputTokens + u.outputTokens), costUsd },
          })
        },
        onLeftRunning(jobs) {
          const { dir } = session
          // Counted once they are all in the list.
          queueMicrotask(countJobs)
          for (const job of jobs) {
            const entry: (typeof left)[number] = { ...job, dir }
            left.push(entry)
            notice('info', jobLine(job))
            void job.ended
              .then(() => {
                entry.done = true
                countJobs()
                return retire(dir)
              })
              .catch((error: unknown) => notice('warn', messageOf(error)))
          }
        },
        onJobs(jobs) {
          killJobs = jobs.kill
          currentJob = jobs.current
        },
        onWarn(message) {
          if (message === STREAM_RETRY_WARNING) {
            set({
              waiting: {
                reason: 'the reply stream dropped · asking again',
                until: null,
                attempt: null,
              },
            })
          }
        },
        onCompacted: compacted,
      })
      endThought()
      flush()
      const end = endNotice(result.reason, budgetUsd)
      if (end) notice(end.tone, end.text)
      // Only a Polytrope turn's cost tells how far the Polytrope balance goes.
      if (provider === 'polytrope') lastTurnUsd = result.costUsd
      const notes = provider === 'polytrope' ? receiptNotes(result, restarted) : ''
      emit({ kind: 'receipt', line: receipt(result, bare) + notes + filesLine(changed) })
      return result.status === 'done'
    } catch (error) {
      endThought()
      flush()
      const reason = reasonOf(error)
      // On Polytrope, a gateway refusal or a cut-off call is one line of its own words, as with -p.
      const refusal = provider === 'polytrope' ? refusalLine(error) : undefined
      const line = sentence(
        refusal ?? (reason ? `${messageOf(error)}: ${reason}` : messageOf(error)),
      )
      // Trying again helps an error of its own and a call that was cut off; not a refusal that says
      // what to do instead (sign in, top up, wait for the plan, pick another model).
      // A 502 upstream_failed too: a provider that did not answer, which Polytrope never bills.
      const again =
        refusal === undefined ||
        TRANSIENT.has(refusal) ||
        refusalOf(error)?.code === 'upstream_failed'
      notice(
        'needsYou',
        again
          ? `${line} The work so far is saved; say go on to try again.`
          : withTopUp(line, error),
      )
      // What a Polytrope turn spent before the error, as -p shows it.
      const spent = provider === 'polytrope' ? turnOf(error) : undefined
      if (spent) lastTurnUsd = spent.costUsd
      if (spent)
        emit({
          kind: 'receipt',
          line: receipt(spent, bareModel(model)) + receiptNotes(spent, restarted),
        })
      return false
    } finally {
      refreshCost()
      void refreshBalance()
    }
  }

  /**
   * A `!command`: shown, and held to go to the model with the next message; with `kept` (`!!`),
   * shown only.
   */
  const shell = async (command: string, signal: AbortSignal, kept = false): Promise<boolean> => {
    bangOut = ''
    bangCut = false
    set({ running: { callId: '!', name: '!', summary: mask(command), startedAt: now() } })
    // What it prints goes to the model with the next message, masked with the keys: all of them,
    // a secret still being read at start too. Stopped while it waited, it never runs.
    if (o.secretsReady) await o.secretsReady()
    const { output, code } = signal.aborted
      ? { output: '', code: null }
      : await runShell(
          command,
          o.cwd,
          signal,
          (text) => {
            bangOut += text
            if (bangOut.length > TAIL_BYTES) {
              bangOut = bangOut.slice(-TAIL_BYTES)
              bangCut = true
            }
          },
          (kill) => {
            killJobs = kill
          },
        )
    set({ running: null })
    bangOut = ''
    emit({ kind: 'shell', command, output, code, ...(kept && { kept }) })
    if (kept) return !signal.aborted
    const shown = mask(output).trimEnd()
    // How it ended matters as much as what it printed: a failure can print nothing.
    const ended = code === null ? '(stopped)' : `(exit ${code})`
    held += `I ran this myself:\n$ ${mask(command)}\n${shown ? `${shown}\n` : ''}${ended}\n\n`
    return !signal.aborted
  }

  // ---- the card ----
  interface Waiting {
    request: CardRequest
    resolve(answer: AskAnswer): void
    reject(reason: unknown): void
    done(): void
  }
  /** The card showing first, then those waiting their turn. */
  const cards: Waiting[] = []
  /** Numbers each streaming block (see State.streamBlock). */
  let streamBlock = 0
  // The card on screen changes only when the one first in line does: a card asked or dropped behind
  // it leaves it as it is, so the view's wait before answer keys does not start again.
  let onScreen: Waiting | undefined
  // A card is masked by the keys' exact values only, so the person reads the whole command they approve;
  // if that changed what it says, it says so.
  const shownCard = (request: CardRequest): CardRequest => {
    const card = scrub(request) as CardRequest
    if (JSON.stringify(card) === JSON.stringify(request)) return card
    return {
      ...card,
      details: [...(card.details ?? []), 'A value of a key in use is shown as ****.'],
    }
  }
  const showCard = () => {
    if (cards[0] === onScreen && (onScreen || !state.card)) return
    onScreen = cards[0]
    set({ card: onScreen ? shownCard(onScreen.request) : null })
  }
  const drop = (entry: Waiting, reason: unknown) => {
    const at = cards.indexOf(entry)
    if (at < 0) return
    cards.splice(at, 1)
    entry.done()
    entry.reject(reason)
    showCard()
  }
  /** Shows `request` as a card, after those before it; the answer, or the signal's reason. */
  const ask = (request: CardRequest, signal: AbortSignal): Promise<AskAnswer> =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason)
        return
      }
      const entry: Waiting = {
        request,
        resolve,
        reject,
        done: () => signal.removeEventListener('abort', onAbort),
      }
      const onAbort = () => drop(entry, signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      cards.push(entry)
      showCard()
    })
  const asker: Asker = { ask }

  // ---- the sandbox ----
  /** Each session's containment, by its folder: opened once, closed when the person leaves. */
  const containments = new Map<string, Promise<Containment>>()
  /** The sessions whose sandbox failed to open, by folder: the next opening that works tells the status line. */
  const failed = new Set<string>()
  const containmentOf = (of: Session): Promise<Containment | null> => {
    if (!o.contain) return Promise.resolve(null)
    let opening = containments.get(of.dir)
    if (!opening) {
      const made = o.contain(of.dir)
      // A failure to open is the next turn's error, where it awaits it. It is not kept: once the person fixes the
      // cause, the next turn or /sandbox opens it again, and the status line then says how it opened.
      const again = failed.delete(of.dir)
      made.then(
        () => {
          if (again && of === session) sandboxOf(of)
        },
        () => {
          if (containments.get(of.dir) !== made) return
          containments.delete(of.dir)
          failed.add(of.dir)
        },
      )
      containments.set(of.dir, made)
      opening = made
    }
    return opening
  }
  /**
   * The status line says the sandbox of the session shown: called as the store opens and on each
   * switch (/resume, /fork). An answer for a session moved away from is dropped; a sandbox that
   * cannot run says why each time the person moves to it from one that can.
   */
  const sandboxOf = (of: Session) => {
    containmentOf(of).then(
      (containment) => {
        if (!containment || of !== session) return
        const now = 'platform' in containment.sandbox ? 'on' : 'unavailable'
        if (now === state.header.sandbox) return
        set({ header: { ...state.header, sandbox: now } })
        if ('unavailable' in containment.sandbox) {
          notice('needsYou', unavailableLine(containment.sandbox.unavailable))
        }
      },
      (error: unknown) => {
        if (of !== session) return
        set({ header: { ...state.header, sandbox: 'unavailable' } })
        notice('needsYou', `The sandbox could not be opened: ${messageOf(error)}`)
      },
    )
  }
  if (o.contain) sandboxOf(session)
  /**
   * Closes the sandbox of a session moved away from once no job a turn left in it runs: a job's
   * commands and connections still go through it until then. Opened again if the person comes back.
   */
  const retire = async (dir: string) => {
    const opening = containments.get(dir)
    if (!opening || dir === session.dir || leaving) return
    const containment = await opening.catch(() => null)
    // In the sandbox a job's processes end with its command; outside it, a server the command
    // started lives on in its group, and the sandbox stays open until the person leaves.
    const sandboxed = containment !== null && 'platform' in containment.sandbox
    const holds = (job: (typeof left)[number]) =>
      job.dir === dir && (!job.done || (!sandboxed && lives(job)))
    // Checked again after the wait: the person may have gone back to it, or be leaving.
    if (containments.get(dir) !== opening || dir === session.dir || leaving || left.some(holds)) {
      return
    }
    containments.delete(dir)
    await containment?.close()
  }

  // ---- pickers and commands ----
  let onPick: ((id: string) => Promise<void>) | null = null
  let onClose: (() => void) | null = null
  /** Commands and picks still running: leaving waits for them, so none acts on a closed session. */
  const pending = new Set<Promise<void>>()
  const track = (work: Promise<void>) => {
    const done: Promise<void> = work
      .catch((error: unknown) => notice('warn', messageOf(error)))
      .finally(() => pending.delete(done))
    pending.add(done)
  }

  const remember = (text: string) => {
    // The same text sent again at once is one entry: ↑ and ctrl+r would show it twice.
    if (history.at(-1) === text) return
    history = [...history, text].slice(-HISTORY)
    // The file is read whole before the first frame, so it is kept from growing without end.
    const cut = ++historyLines > 2 * HISTORY
    if (cut) historyLines = history.length
    const lines = (cut ? history : [text]).map((entry) => `${JSON.stringify(entry)}\n`).join('')
    // History is a convenience: a write that fails loses a line of it and nothing else. The cut is
    // written beside the file and renamed over it, so a crash cannot leave it cut short. Two
    // interfaces open on one project share the file; one may drop the other's newest lines when it
    // cuts, which is accepted for a convenience.
    historyWrites = historyWrites
      .then(() => mkdir(dirname(historyFile), { recursive: true, mode: 0o700 }))
      .then(() =>
        cut ? writeAtomic(historyFile, lines) : appendFile(historyFile, lines, { mode: 0o600 }),
      )
      .catch(() => {})
  }

  /** A message for the agent: now, or queued behind the work in progress. */
  const message = (text: string, images: Picture[] = [], readOnly = false, typed = text) => {
    if (leaving) return
    if (state.busy) {
      const queued = {
        text,
        steer: false,
        ...(images.length && { images }),
        ...(readOnly && { readOnly: true as const }),
        ...(typed !== text && { typed }),
      }
      set({ queue: [...state.queue, queued] })
    } else start((signal) => turn(text, images, signal, readOnly, typed))
  }

  let quitting: Promise<void> | null = null
  const interrupt = (kill = true) => {
    for (const each of sides) each.abort()
    if (!controller?.signal.aborted) controller?.abort()
    else if (kill) killJobs()
    const reason =
      controller?.signal.reason ?? new DOMException('The person interrupted.', 'AbortError')
    for (const entry of [...cards]) drop(entry, reason)
  }

  const store: Store = {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    submit(typedText, images = []) {
      // A refused command below goes back to the input with its pictures, after any draft waiting
      // there. The composer has already put pasted text in place of its stand-ins, so the text
      // comes back expanded: nothing is lost, it is only longer.
      // Once the person is leaving, the session is being closed: nothing more may start on it.
      if (leaving || (!typedText.trim() && images.length === 0)) return
      // What shows nothing on screen may still say something to the model: it is taken out first.
      const { text, removed } = stripInvisible(typedText)
      if (removed > 0) {
        const what = `${count(removed, 'invisible character')} from your`
        // A command is not run as cleaned: the person reads what it now says, then runs it. The
        // words fit both views: the input holds it again, and plain mode prints it as not sent.
        if (text.startsWith('!') || isCommand(text)) {
          notice('warn', `Removed ${what} command; it was not run: check it, then send it again.`)
          giveDraft(text, images)
          return
        }
        notice('info', `Removed ${what} message.`)
        if (!text.trim() && images.length === 0) return
      }
      // A key typed by the person goes nowhere in clear: not to history, the session or the model.
      // Only a !command runs as typed, since the key may be what it needs.
      const typed = mask(text)
      // Masking only knows keys of known shapes, and what follows /login is a key of any shape: a
      // /login or /logout line is never kept, so nothing typed after it can reach the disk.
      if (!/^\/log(in|out)(\s|$)/.test(text)) remember(typed)
      const name = typed.trim().split(/\s+/)[0] ?? ''
      const args = typed.trim().slice(name.length).trim()
      const refused = unknownCommand(text)
      if (refused) {
        // Given back to the input to fix; not a rewound prompt, so it is not marked as one.
        notice('info', refused)
        giveDraft(text, images)
      } else if (isCommand(text)) {
        track(runCommand(ctx, name, args))
      } else if (text.startsWith('!')) {
        const kept = text.startsWith('!!')
        const command = text.slice(kept ? 2 : 1).trim()
        if (!command) notice('info', 'Type a command after !, such as !git status.')
        else if (state.busy) {
          notice(
            'info',
            'A ! command cannot run while the agent works. Press esc to stop it, then run it again.',
          )
        } else start((signal) => shell(command, signal, kept))
      } else {
        const to = o.agents && /^@(\S+)\s+(\S[\s\S]*)$/.exec(typed)
        if (to) toAgent(to[1] as string, to[2] as string, images, typed)
        else message(typed, images)
      }
    },
    steerQueued() {
      if (!state.queue.some(steerable)) return false
      set({ queue: state.queue.map((q) => (steerable(q) ? { ...q, steer: true } : q)) })
      return true
    },
    takeQueue() {
      const queue = state.queue
      if (queue.length > 0) set({ queue: [] })
      return queue.map(({ typed, ...q }) => (typed === undefined ? q : { ...q, text: typed }))
    },
    interrupt,
    answer(answer, note) {
      const entry = cards[0]
      if (!entry?.request.options.includes(answer)) return
      cards.shift()
      entry.done()
      // As a typed message is: what hides text taken out, and a key never in clear.
      // A hosted agent's card takes no note: Polytrope's decide route has none to carry.
      const said =
        answer === 'no' && note && entry.request.kind !== 'agent'
          ? mask(stripInvisible(note).text).trim()
          : ''
      // A hosted agent's card is recorded once its answer is sent, if it is.
      if (entry.request.kind !== 'agent')
        emit({ kind: 'card', request: entry.request, answer, ...(said && { note: said }) })
      if (said) set({ queue: [{ text: said, steer: true }, ...state.queue] })
      entry.resolve(answer)
      showCard()
    },
    pick(id) {
      const handler = onPick
      const closed = onClose
      const rows = state.picker?.rows ?? []
      onPick = null
      onClose = null
      set({ picker: null })
      if (id !== null && handler && rows.some((row) => row.id === id)) track(handler(id))
      else closed?.()
    },
    expandStep() {
      // With a card showing, all of it: the card may have had to cut its title, its rows or its sources.
      if (state.card) {
        const { title, sources } = state.card
        const read = sources.length > 0 ? [`after reading: ${sources.join(', ')}`] : []
        notice('info', `The whole card:\n${[title, ...cardRows(state.card), ...read].join('\n')}`)
        return
      }
      // Every step and thought, newest first, to filter by typing; the one picked is printed whole.
      const rows = state.items
        .flatMap((item, i) => {
          if (item.kind === 'thought') {
            const said = firstLine(item.text, 80) || 'hidden by the provider'
            return [{ id: String(i), label: `thought  ${said}`, detail: stepTime(item.ms) }]
          }
          if (item.kind !== 'step') return []
          const { step } = item
          const detail = [step.result || (step.ok ? '' : 'failed'), stepTime(step.durationMs)]
          return [
            {
              id: String(i),
              label: `${step.name}  ${firstLine(step.summary, 80)}`,
              detail: detail.filter(Boolean).join(' · '),
            },
          ]
        })
        .reverse()
      if (rows.length === 0) return
      ctx.picker({ kind: 'steps', title: 'Show a step whole', rows }, async (id) => {
        const item = state.items[Number(id)]
        if (item?.kind === 'step') emit({ kind: 'expanded', step: item.step })
        if (item?.kind === 'thought') {
          const output = item.text || 'The provider kept this thinking hidden.'
          const step = { callId: '', name: 'thought', summary: '', ok: true, result: '' }
          emit({ kind: 'expanded', step: { ...step, durationMs: item.ms, output } })
        }
      })
    },
    command(name) {
      track(runCommand(ctx, name, ''))
    },
    asker,
    history: () => history,
    takeDraft() {
      const draft = state.draft
      if (draft !== null || state.draftImages.length > 0)
        set({ draft: null, draftImages: [], rewound: false, stopped: false })
      return draft
    },
    mask,
    agents: () => agentsNow().catch(() => []),
    notice: (tone, text) => notice(tone, text),
    quit(force = false) {
      leaving = true
      // Nothing is drawn once the person has left: the jobs are not counted again.
      if (recount) clearInterval(recount)
      recount = null
      if (state.busy || sides.size > 0) interrupt()
      if (force) {
        killJobs()
        for (const job of left.splice(0)) {
          if (!lives(job)) continue
          try {
            process.kill(-job.pid, 'SIGKILL')
          } catch {
            // Already gone.
          }
        }
      }
      quitting ??= (async () => {
        for (const entry of [...cards]) drop(entry, new Error('The person left.'))
        // An open picker closes unpicked: a sign-in waiting on its code ends.
        if (state.picker) store.pick(null)
        await work
        await Promise.all(pending)
        await historyWrites
        await session.close()
        await Promise.all(
          [...containments.values()].map((opening) =>
            opening.then(
              (containment) => containment.close(),
              () => {},
            ),
          ),
        )
        set({ exited: true })
      })()
      return quitting
    },
    tail() {
      const running = state.running
      if (!running) return []
      // The tail alone also masks every key's known shape: it shows output as it is printed, before the
      // step's own redaction, and it is only a few lines, so a guess there hides nothing the person decides on.
      if (running.name === '!') return tailLines(bangOut, bangCut, (t) => redact(mask(t)), keys())
      const log = currentJob()?.log
      if (!log) return []
      const { text, partial } = readEnd(log, TAIL_BYTES)
      // The step's result is redacted when it ends; what shows before then is too.
      return tailLines(text, partial, (t) => redact(mask(t)), keys())
    },
    farewell() {
      // A demo kept in --cwd is resumed from there: its sessions are that folder's, and without
      // --demo the scripted provider would not answer.
      const demoFlags = o.demo ? `--demo --cwd ${shellWord(o.cwd)} ` : ''
      return [
        ...left.filter(lives).map(jobLine),
        ...(o.throwaway
          ? []
          : [
              // The name was typed, and may be from before a key in it was known to be one.
              `Resume with: stellarator ${demoFlags}--resume ${shellWord(mask(session.name ?? session.id))}`,
            ]),
      ]
    },
  }
  const ctx: CommandContext = {
    home: o.home,
    cwd: o.cwd,
    now,
    session: () => session,
    model: () => model,
    state: () => state,
    set,
    notice,
    print: emit,
    secrets: keys,
    secretsReady: () => o.secretsReady?.() ?? Promise.resolve(),
    mask,
    sendFor: (m) => o.sendFor(m, urlFor(m)),
    urlFor,
    accountModels: async () => {
      const list = o.accountModels ? await o.accountModels() : []
      if (list) noteWindows(list)
      return list
    },
    contextLength: () => windowOf(),
    ...(o.agents && { agents: agentsNow }),
    picker(picker, handler, closed) {
      onPick = handler
      onClose = closed ?? null
      set({ picker: scrub(picker) as Picker })
    },
    ...(o.account && { account: o.account }),
    ...(o.doctor && { doctor: o.doctor }),
    // After a sign-in or sign-out: the balance, and a window the list could not give before.
    refreshBalance: () => {
      // Another account, or none: who paid before says nothing now.
      lastFunding = undefined
      void refreshBalance()
      void loadWindow()
    },
    async setModel(next) {
      // The address recorded is the one the next turn is sent to; the one left is kept for the
      // way back.
      const was = providerOf(session.model ?? model)
      if (was !== providerOf(next) && session.meta.baseUrl) urls.set(was, session.meta.baseUrl)
      await session.setModel(next, { effort: session.meta.effort, baseUrl: urlFor(next) })
      model = next
      set({
        header: { ...state.header, model },
        status: { ...state.status, model },
      })
      lastFunding = undefined
      void refreshBalance()
      void loadWindow()
    },
    async setEffort(effort) {
      await session.setModel(model, { effort, baseUrl: urlFor(model) })
      set({ status: { ...state.status, effort } })
    },
    budget: () => budgetUsd,
    setBudget(usd) {
      budgetUsd = usd
      set({ status: { ...state.status, budgetUsd: usd ?? null } })
    },
    usage: () => usageOf(session.dir),
    async switchTo(next, note, again) {
      // Opened as the person left: it is closed, and this store moves nowhere.
      if (leaving) {
        await next.close()
        return
      }
      // `next` is already open and locked, so closing this one first loses nothing if it fails.
      await session.close()
      const was = session
      session = next
      model = next.model ?? model
      held = ''
      set({
        header: { ...state.header, model, shell: join(next.dir, 'shell') },
        status: { ...state.status, model, effort: next.meta.effort, plan: next.meta.plan === true },
      })
      refreshCost(true)
      lastFunding = undefined
      void refreshBalance()
      void loadWindow()
      notice('ok', note)
      if (again) replay()
      // Opened now, so a turn on it does not wait for it; the one before stays open for its jobs.
      if (o.contain) sandboxOf(next)
      await retire(was.dir)
    },
    containment: () => containmentOf(session),
    jobs() {
      countJobs()
      return running().map((job) => ({ ...job, id: String(left.indexOf(job)) }))
    },
    jobTail(id, n) {
      const job = left[Number(id)]
      if (!job) return []
      // As the live tail: masked, every known key shape too, the last lines as a terminal leaves them.
      const { text, partial } = readEnd(job.log, JOB_TAIL_BYTES)
      return tailLines(text, partial, (t) => redact(mask(t)), keys(), n)
    },
    async stopJob(id) {
      const job = left[Number(id)]
      if (!job || !running().includes(job)) return false
      // Asked again before each signal: the group may have ended and its pid been taken meanwhile.
      const signal = (name: NodeJS.Signals) => {
        if (!lives(job)) return
        try {
          process.kill(-job.pid, name)
        } catch {
          // Already gone.
        }
      }
      signal(job.sandboxed ? 'SIGKILL' : 'SIGTERM')
      const until = Date.now() + SHELL_GRACE_MS
      while (lives(job) && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
      signal('SIGKILL')
      // Until the group is seen gone, so the count and the list read right after.
      const gone = Date.now() + 1_000
      while (lives(job) && Date.now() < gone) await new Promise((r) => setTimeout(r, 20))
      countJobs()
      return true
    },
    send(text, o) {
      const readOnly = o?.readOnly === true
      if (typeof text === 'string') return message(text, [], readOnly, o?.typed ?? text)
      if (leaving) return
      if (state.busy) {
        track(
          text().then((made) => {
            if (made !== null) message(made, [], readOnly, o?.typed ?? made)
          }),
        )
      } else {
        start(async (signal) => {
          const made = await text()
          return made === null || turn(made, [], signal, readOnly, o?.typed ?? made)
        })
      }
    },
    compact: (focus) => start((signal) => compactNow(focus, signal)),
    side: (question) => track(side(question)),
    copy: (text) => copyText(text, { project: o.cwd, ...(o.write && { write: o.write }) }),
    osc52: Boolean(o.write) && canOsc52(process.env),
    quit: () => store.quit(),
  }

  refreshCost(true)
  void refreshBalance()
  void loadWindow()
  replay()
  return store
}
