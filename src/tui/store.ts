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
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { readConfig } from '../config.js'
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
import { DEFAULT_SERVER, PolytropeError } from '../polytrope/api.js'
import { heldOf } from '../providers/keep.js'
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
import { ROUTES, routeOf, wrongKeyLine } from '../providers/routes.js'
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
  type RunCommand,
  reasonOf,
  receipt,
  runTurn,
  statusOf,
  summaryOf,
  type ToolEvent,
  type TurnResult,
  tokens,
  turnOf,
  withCommands,
} from '../run.js'
import {
  type AskAnswer,
  type Asker,
  type AskRequest,
  type AutoEntry,
  autoAsker,
} from '../safety/ask.js'
import {
  type Containment,
  type Crossing,
  gateOf,
  reachedWithoutAsking,
  unguarded,
  WALL_DOWN,
} from '../safety/containment.js'
import { type Mode, maySet, type Origin, turnFull } from '../safety/mode.js'
import { outsideRun } from '../safety/programs.js'
import { redactKnownSecrets } from '../safety/redact.js'
import { addable, SYSTEM_DIRS, tilde, under, type Wide } from '../safety/sandbox.js'
import { checksIn, type Check as ProjectCheck } from '../section/checks.js'
import type { LapStep } from '../section/laps.js'
import { type Change, changeOf } from '../section/steps.js'
import { addCrossings } from '../session/crossings.js'
import { redact } from '../session/redact.js'
import { projectDir, type Session, writeAtomic } from '../session/session.js'
import {
  firstLine,
  groupExists,
  groupLives,
  type JobEnd,
  shellCwd,
  startedAfter,
  stopCommand,
  stopLeft,
} from '../tools/shell.js'
import { canOsc52, copyText } from './clipboard.js'
import { count, firstRun, isCommand, runCommand, unknownCommand } from './commands.js'
import type { DiffLine } from './diff.js'
import type { Check, DoctorLive } from './doctor.js'
import { type Pushed, pushOf } from './git.js'
import { FENCE, isClose } from './markdown.js'
import { createSection, type RaceView, type SectionAction, type SectionState } from './section.js'
import { inert, stripInvisible } from './text.js'
import { filesOf, saveTurn, type TurnRecord, turnRecords } from './turns.js'
import { type Wall, wallOf } from './view/wall.js'

export type NoticeTone = 'info' | 'ok' | 'warn' | 'needsYou'

/**
 * A card: the sandbox's, or a hosted Polytrope agent's (`agent`), whose send or post is approved
 * (`once`) or denied (`no`) through Polytrope's decide route, and which takes no note; or the store's own
 * question (`confirm`), answered y (`once`) or n (`no`) by a key at this terminal only, with `keys` as its answers
 * and `piped` the line plain mode prints instead of reading an answer from piped input.
 */
export type CardRequest =
  | (Omit<AskRequest, 'kind' | 'later'> & {
      kind: AskRequest['kind'] | 'agent'
      /**
       * Auto refused it and the person opened it (`/allow`): what it is about, as the agent is told of the answer.
       * No step waits on it, and only a key at this terminal answers it.
       */
      permit?: string
    })
  | (Omit<AskRequest, 'kind'> & {
      kind: 'confirm'
      keys: string
      piped: string
      /** Keys of its own in place of yes: the store's `choose` takes one; tab says something else, in words. */
      choices?: string[]
    })

/** What `CommandContext.confirm` asks: a title, the lines under it, its keys and its line for piped input. */
export type Confirm = { title: string; details: string[]; keys: string; piped: string }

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
  confirm: '',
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

/** One printed thing; it never changes once emitted. `wall` is the sandbox as it stood then; absent, there was none. */
export type Item = Printed & { wall?: Wall }

type Printed =
  /** `from`: the device a message from afar came from. `agent`: the hosted agent it went to, outside the sandbox. */
  | { kind: 'user'; text: string; images: number; steered?: true; from?: string; agent?: string }
  /** A finished block of the reply; `plan`, in plan mode. */
  | { kind: 'text'; markdown: string; plan?: true }
  | { kind: 'step'; step: StepView }
  /** ctrl+o: the step's whole output. */
  | { kind: 'expanded'; step: StepView }
  | { kind: 'receipt'; line: string }
  | { kind: 'notice'; tone: NoticeTone; text: string }
  /** `kept`: a `!!command`, whose output stays out of what the model is sent. */
  | { kind: 'shell'; command: string; output: string; code: number | null; kept?: true }
  /**
   * The card as answered, for the record; `note` is what the person said to do instead. `folded`: the step after it
   * says the same as a crossing, so a view that draws those leaves this out.
   */
  | { kind: 'card'; request: CardRequest; answer: AskAnswer; note?: string; folded?: true }
  /** The model reasoned for `ms`; `text` is what it showed, empty when the provider hid it. */
  | { kind: 'thought'; ms: number; text: string }
  /** `/btw`: a side question and its answer, shown dim and never part of the conversation. */
  | { kind: 'aside'; question: string; text: string }
  /** What Auto did in the person's place: allowed (`ok`) or refused, and, for a refusal, what to do. */
  | ({ kind: 'auto' } & AutoEntry)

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
  /** Where it left the project, or was held from leaving it: one a place, in order. */
  crossings?: Crossing[]
}

/** The lists that take the whole window in the Ink view. */
export type ScreenKind = 'rewind' | 'wall' | 'model' | 'jobs'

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
    | 'welcome'
    | 'provider'
    | 'address'
    | 'key'
    | 'modelname'
    | 'config'
    /** The three actions of one way. */
    | 'way'
    /** Whether the person trusts the start folder. */
    | 'trust'
    /** Whether the worktrees an earlier race left go. */
    | 'left'
    /** The mode a start opens in: the first run's step 5, /config's Mode at start. */
    | 'mode'
    /** What Auto refused and a card could allow. */
    | 'refused'
  /** May hold line breaks; each line is drawn. */
  title: string
  /** Lines between the title and the rows. */
  body?: string[]
  /**
   * One field in place of rows, typed into and picked with the id `input`; `masked` draws a key as dots
   * and its last four. The typed text lives in the view's own state and goes only to the handler.
   */
  input?: 'masked' | 'plain'
  /** Lines under the rows or the field. */
  foot?: string[]
  /** Its handler is running: the field is emptied and takes no key but ctrl+c. */
  busy?: true
  /** `search`: what typing matches besides the label (every prompt of a session), as whole words in it. */
  rows: {
    id: string
    label: string
    detail: string
    search?: string[]
    /** What a `screen` draws of the row, in columns, in place of label and detail. */
    cells?: ScreenCells
  }[]
  /**
   * The Ink view draws this list on the whole window (view/Screen.tsx), from its rows' `cells`; plain mode and other
   * devices see it as any other.
   */
  screen?: ScreenKind
  /** What enter does there, when it is not what it does on that screen's first list. */
  enter?: string
  /** The names of the columns of a `screen`'s rows. */
  headings?: string[]
  /** What ctrl and a letter do with the chosen row, besides enter: `Store.pick` gets the letter. */
  keys?: { key: string; words: string }[]
  /** `/wall` opened over the card with this `cardSeq`, which waits behind it (`cardAside`). */
  over?: number
}

/** One row of a screen: its columns, whether it stands for what is in use now, and where it crossed the wall. */
export interface ScreenCells {
  columns: string[]
  /** The model in use, a job still running: the column with this number says so. */
  live?: number
  /** A second row under it. */
  under?: string
  /** An open gate, or the hosts a turn went out to; `shut`, a gate the person refused. */
  crossed?: string
  shut?: true
  /** Said under the list while the row is chosen; `alarm`, what cannot be taken back. */
  says?: { label: string; text: string; alarm?: true }[]
  /** A place on the line: a turn, before which the rewind goes. */
  turn?: true
}

export type Theme = 'night' | 'day' | 'auto'

/** The pictures a message may carry: each extension and its media type. */
export const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
}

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
    /** The open session's id: it changes when the store moves to another (/clear, /resume, /fork). */
    session: string
    /** The open session is kept off remote access (`--local`): its `meta.local`. */
    local?: true
  }
  /**
   * The start folder: whether its instruction files load and a mode other than Ask may be set (the person
   * trusts it, or nobody could be asked), and why it is wide, once the sandbox has said.
   */
  folder: { trusted: boolean; wide?: Wide }
  busy: boolean
  /** The `/btw` questions being answered, which esc stops though no turn is busy. */
  asides: number
  /** The reply's unfinished block, as Markdown. */
  streaming: string
  /** Which block `streaming` is: a new number each time one starts, so a view can keep work per block. */
  streamBlock?: number
  running: {
    callId: string
    name: string
    summary: string
    startedAt: number
    /** Where it has left the project so far. */
    crossings?: Crossing[]
  } | null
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
  queue: {
    text: string
    steer: boolean
    images?: Picture[]
    readOnly?: true
    typed?: string
    /** Sent from another device: a turn with one is never a Full access turn. */
    origin?: 'remote'
    /** The device it came from. */
    from?: string
    /** It tells the agent of a yes to what Auto refused, by the request's id: never put back in the input. */
    permit?: string
  }[]
  card: CardRequest | null
  /** 0, then one more each time a card is shown: an answer names the showing it answers. */
  cardSeq: number
  picker: Picker | null
  /** The session's turns so far (turns.ts). */
  turns: TurnRecord[]
  /** The hosts the person's "always" opened in this project, as `host:port`; none while there is no sandbox. */
  gates: string[]
  /** A finished turn in plan mode left a plan: enter on the empty input approves it. When, in ms. */
  planAt: number | null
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
    /** The last call's tokens, the model's window when known, and the share read from the cache; none before a call. */
    context?: { used: number; window: number | null; cached: number }
    /** Files the agent changed in this session. */
    files?: number
    /** When the next turn's Full access was turned on, in ms. */
    fullSince?: number
    /** Plan mode (/plan): each turn runs read-only, the sandbox holding the project read-only. */
    plan?: boolean
    /** Whether the running turn is read-only (plan mode as it began, a /review); null when no turn runs. */
    turnPlan?: boolean | null
    /** The jobs turns left running that still run: the status line counts them. */
    jobs?: number
    /** Who answers a request: the person (`ask`) or Auto. */
    mode: 'ask' | 'auto'
    /** Whether the next turn has no sandbox (Full access). */
    full: boolean
    /** Whether the running turn has none; null when no turn runs. */
    turnFull: boolean | null
    /** The session can be reached from another device now. */
    remote?: true
  }
  /** The commands this project checks itself with, as its manifest has them: none, no Section. */
  checks: ProjectCheck[]
  /** The run as the Section draws it (section.ts): null until it is first opened. */
  section: SectionState | null
  /** The race under way, or over and not yet decided. */
  race: RaceView | null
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
 * A queued message enter can still turn into a steer: not one already, with no picture, not a
 * read-only one, which the running turn, writable as it may be, must not take, and not one from another device,
 * which must not reach a turn running in Full access.
 */
export const steerable = (q: State['queue'][number]): boolean =>
  !q.steer && !q.images?.length && !q.readOnly && q.origin !== 'remote'

/**
 * The state as the keys and the window see it: a card behind `/wall`, opened over it, is not there, so no key can answer
 * it. Another card takes the window back.
 */
export const cardAside = (state: State): State =>
  state.card !== null && state.picker?.over === state.cardSeq ? { ...state, card: null } : state

/** Whether commands run with no sandbox: the running turn's say, else the next turn's (Full access). */
export const fullNow = (state: State): boolean => state.status.turnFull ?? state.status.full

/** Whether the project is read-only: the running turn's say, else the next turn's (plan mode). */
export const planNow = (state: State): boolean =>
  state.status.turnPlan ?? state.status.plan === true

/** The package registries as one gate: every command reaches them on port 443. */
export const REGISTRY_GATE = 'package registries'
/** An entry of the permissions file that opens what that gate has open already; one on the own network does not. */
const isRegistry = (entry: string) => {
  const at = entry.lastIndexOf(':')
  return reachedWithoutAsking(entry.slice(0, at), Number(entry.slice(at + 1)))
}
/**
 * What commands reach without asking, for the header and `/wall` alike: the hosts opened in this project (`gateOf`)
 * and the package registries, which count as one; `any` in Auto, where a public site asks nobody. A plan reaches only
 * what is open already, in Auto too.
 */
export const openGates = (state: State): { gates: string[]; any: boolean } => ({
  gates: [...new Set(state.gates.filter((entry) => !isRegistry(entry)).map(gateOf)), REGISTRY_GATE],
  any: state.status.mode === 'auto' && !planNow(state),
})

export interface Store {
  get(): State
  subscribe(listener: () => void): () => void
  /** A message, a `/command` or a `!command`. Busy: a message is queued. */
  /** The terminal's own entry: the composer's enter, plain mode's line. */
  submit(text: string, images?: Picture[]): void
  /**
   * A message from another device (`from`): only ever a message to the model, cleaned and masked as a typed one is.
   * It runs no `/command` and no `@agent`, attaches no file, writes no history; a `!` line is refused. While a turn
   * runs it steers it, unless that turn is in Full access or the message has a picture: then it waits for a turn of
   * its own. False when nothing was taken.
   */
  submitRemote(
    from: string,
    text: string,
    images?: { mediaType: string; base64: string }[],
  ): boolean
  /**
   * Switches the mode, saying so: the refusal's line and no change when `maySet` says no. Full access is turned on
   * only after y on its card, asked each time; it counts from the next turn, as leaving it does.
   */
  setMode(to: Mode, origin: Origin): void
  /**
   * Turns every queued message without a picture into a steer, in order; false when none is left
   * to turn. A steer is text, so a message with a picture waits for the next turn.
   */
  steerQueued(): boolean
  /**
   * Every queued message and steer typed here, oldest first, taken out of the queue as typed: ↑ edits them. One from
   * another device stays queued.
   */
  takeQueue(): State['queue']
  /**
   * Stops the turn, asking its commands to end. Again while it is stopping, it kills them at once,
   * unless `kill` is false (esc, whose second press may be meant for rewind).
   */
  interrupt(kill?: boolean): void
  /**
   * The card's answer, from a key at this terminal; one it did not offer is ignored. A `note` with no says what to
   * do instead: it goes to the model first, as a steer, so it arrives with the refusal. With `seq`, only if the
   * card showing is that showing (`State.cardSeq`). False when nothing was answered.
   */
  answer(answer: AskAnswer, note?: string, seq?: number): boolean
  /**
   * The answer to the card showing as `seq` from another device (`from`, else "another device"): never to a `confirm`
   * card or one `/allow` opened, and "always" counts as "once". A note with no is a message from that device. False
   * when nothing was answered.
   */
  answerRemote(seq: number, answer: AskAnswer, note?: string, from?: string): boolean
  /** One of the keys of a card with `choices`, for the card showing as `seq`. False when nothing was answered. */
  choose(key: string, seq?: number): boolean
  /** What a key of the Section does. */
  section(action: SectionAction): void
  /** Stops every job turns left running; how many it stopped. */
  stopJobs(): Promise<number>
  /** Whether the session can be reached from another device now: the status line says so. */
  reachable(on: boolean): void
  /** The picker's choice; null closes it. `typed` is what a picker with `input` was given, `key` one of its letters. */
  pick(id: string | null, typed?: string, key?: string): void
  /** Leaves plan mode and sends the word to go on with the plan; nothing when no plan waits. */
  approvePlan(): void
  /** Whether `branch` is pushed (`pushOf`), by what git knows here; null in the demo, which has no branch of its own. */
  pushed(branch: string): Promise<Pushed | null>
  /** The row the picker's cursor is on now, for a picker that shows a preview as it moves. */
  move(id: string): void
  /** The first run: the steps that ask how to run models, then a model, a theme and a mode; settles when it ends. */
  setup(): Promise<void>
  /**
   * Asks whether the person trusts the start folder, once, where someone can answer and nobody has; settles when
   * the question closes (at once when nothing is asked).
   */
  askTrust(): Promise<void>
  /** At a start, after that question: whether the worktrees a race left here go. Settles when it is closed. */
  askLeft(): Promise<void>
  /** ctrl+o */
  expandStep(): void
  /** ctrl+w on a card: `/wall` over it; the card waits behind it, unanswered, until it closes. */
  wallOverCard(): void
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
  /** The exit code the CLI would give; a refusal throws. */
  login(o: {
    signal: AbortSignal
    onCode(c: { userCode: string; verificationUri: string; expiresIn: number }): void
    say(text: string): void
  }): Promise<number>
  logout(say: (text: string) => void): Promise<number>
  /**
   * Who is signed in: null when nobody is, `'unreadable'` when the keychain did not answer, else the
   * email and balance the server gave (each null when it did not).
   */
  who?(): Promise<'unreadable' | null | { email: string | null; leftUsd: number | null }>
}

/** What `runCommand` reaches the store through. */
export interface CommandContext {
  /** Where the command came from: the terminal, or another device. */
  origin: Origin
  /** This process was started with `--local`: every session it opens is local. */
  local?: true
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
  /**
   * The jobs turns left running, oldest first: those that still run, and this session's that ended since (`over`:
   * when, and how). `id` names one to the two below.
   */
  jobs(): (LeftJob & { id: string; over?: { at: number; how: string } })[]
  /** The last `n` lines a job printed, masked; none for a job not listed. */
  jobTail(id: string, n: number): string[]
  /**
   * Stops a job as an interrupt stops commands: its group is asked to end (killed at once in the sandbox,
   * whose init ignores the ask), then killed after a grace. False when it had already ended.
   */
  stopJob(id: string): Promise<boolean>
  /**
   * Asks a yes or no on a card a key at this terminal answers: true for y. False, with no card, for a command from
   * another device; false when the card is dropped (an interrupt, leaving).
   */
  confirm(card: Confirm): Promise<boolean>
  /**
   * `/allow`: opens what Auto refused in this session, the one there is or a list, as the card Ask would have shown.
   * Settles once it is answered.
   */
  allow(): Promise<void>
  /** Shows the picker; `onPick` gets the id chosen, once; `onClose` is told when it closes unpicked; `onMove`, the row the cursor reaches. */
  picker(
    picker: Picker,
    onPick: (id: string, typed?: string, key?: string) => Promise<void>,
    onClose?: () => void | Promise<void>,
    onMove?: (id: string) => void,
  ): void
  /** The colours the terminal shows when the theme is auto. */
  scheme(): 'night' | 'day'
  /** A gate was opened or closed by hand. */
  gatesChanged(): void
  /** The session's turns changed under the view: a rewind, or its undo. */
  turnsChanged(): Promise<void>
  /** True in plain mode, which cannot hide typing: a picker with `input` is never opened there. */
  plain: boolean
  /** Input is piped: a script, not a person. What lasts past this run is not changed from it. */
  piped: boolean
  /** `Store.setMode`. */
  setMode(to: Mode, origin: Origin): void
  /**
   * The mode picked for starts, set now as `setMode` sets it from this command's origin; while the trust question
   * is still to come, it is kept for that question's yes instead, as a start that asked for it is.
   */
  pickMode(to: 'ask' | 'auto'): void
  /**
   * Trusts the start folder, or takes trust back, saying so. Trusting needs a key at this terminal; taking trust
   * back narrows what may happen, so it is taken from anywhere, and Auto and Full access go back to Ask.
   */
  trustFolder(value: boolean): Promise<void>
  /** Polytrope's sign-in and sign-out; none in the demo or under an agent's command. */
  account?: Account
  /** The stored keys of the key routes; none in the demo or under an agent's command. */
  routes?: {
    read(id: string): Promise<string | null | 'unreadable'>
    save(id: string, value: string): Promise<'keychain' | 'file' | 'locked'>
    /** The places the key could not be removed from; empty when it is gone. */
    remove(id: string): Promise<string[]>
    /** Where a saved key is kept. */
    where(id: string): 'keychain' | 'file'
    env: NodeJS.ProcessEnv
    /** Whether this system has a keychain. */
    keychain: boolean
    fetch?: typeof fetch
    /** Registers a key with the session's masker, before any request carries it. */
    note(secret: string): void
  }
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
  /** The session's containment; null when the store was given no way to contain. */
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
  /** `/race`: the open checks, or what `args` says, given to two or three models at once. */
  race(args: string): Promise<void>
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
  last?: { inputTokens: number; cachedTokens: number; outputTokens: number }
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
        cachedTokens: Number(e.cachedTokens) || 0,
        outputTokens: Number(e.outputTokens) || 0,
      }
    }
    if (typeof e.cost === 'number') usage.usd += e.cost
    else usage.known = false
  }
  return usage
}

/** A step as its lap keeps it. */
const asLapStep = (step: StepView): LapStep => ({
  name: step.name,
  summary: step.summary,
  ms: step.durationMs,
  ok: step.ok,
  result: step.result,
  ...(step.diff && { diff: step.diff }),
  ...(step.name === 'bash' && { output: step.output }),
})

/** The cards a crossing says the answer of. */
const CROSSES = new Set<CardRequest['kind']>(['network_host', 'unsandboxed', 'write_outside'])
/** Where a message to a hosted agent goes. */
export const POLYTROPE_HOST = new URL(DEFAULT_SERVER).host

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
export function replayOf(saved: SavedState): { items: Item[]; lost: boolean } {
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

/** ` · 2 crossings`: how often the turn left the project; nothing when it never did. */
function crossingsLine(crossings: readonly Crossing[]): string {
  const open = crossings.filter((c) => c.open).length
  return open === 0 ? '' : ` · ${count(open, 'crossing')}`
}

/** The status once the last call no longer measures the conversation: its share when it can still be said. */
export const unmeasured = (
  { context: _, ...status }: State['status'],
  contextPct: number | null = null,
): State['status'] => ({ ...status, contextPct })

/** A line that starts a numbered step. */
export const PLAN_STEP = /^\s{0,3}\d+[.)]\s+\S/m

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

/** The theme and the spinner setting from config.json. */
function settings(home: string): Pick<State, 'theme' | 'reducedMotion'> {
  const config = readConfig(home)
  return { theme: config.theme ?? 'auto', reducedMotion: config.reducedMotion === true }
}

/** What a sandbox that cannot run means, and what fixes it. */
export function unavailableLine(reason: string): string {
  const line = `The sandbox cannot run here: ${reason}. Every command asks first.`
  // The advice is for what bubblewrap itself reports; a reason about the project says what to do already.
  return /bwrap|bubblewrap|namespace|uid map/i.test(reason)
    ? `${line} On Linux, install bubblewrap; where AppArmor restricts user namespaces (Ubuntu 24.04 and later), allow them for bwrap.`
    : line
}

/** The trust question's title in a wide folder, by why it is wide. */
const WIDE_TITLE: Record<Wide, string> = {
  home: 'This is your home folder.',
  'holds-home': 'This folder holds your home folder.',
  keys: 'This folder holds a place where keys and passwords are kept.',
  repos: 'This folder holds more than 200 git repositories.',
}

/** What a refusal names when commands cannot write: the file system's words, in the line of the path it names. */
const CANNOT_WRITE = /Read-only file system|Operation not permitted/

/**
 * For a failed command in a wide start folder, where to add a folder so commands can write: the first folder below
 * the start folder on the path the refusal's line names, when that path is under it, else the command's folder
 * (`cwd`). Null when the output says no such refusal, when that folder is the start folder, or when `addable` refuses
 * it. The text decides only whether the hint shows: nothing is allowed by it.
 */
export function wideHint(o: {
  start: string
  /** The person's home folder, shown as ~. */
  home: string
  cwd: string
  output: string
  addable(folder: string): boolean
}): string | null {
  const line = o.output.split('\n').find((l) => CANNOT_WRITE.test(l))
  if (line === undefined) return null
  // `touch: cannot touch '/x/y': ...`, or `bash: /x/y: ...`.
  const named = /['‘"`]([^'’"`]+)['’"`]/.exec(line)?.[1] ?? /^[^:]*: (\/[^:]+):/.exec(line)?.[1]
  const path = named === undefined ? undefined : resolve(o.cwd, named)
  let folder = o.cwd
  if (path !== undefined && under(path, o.start)) {
    folder = dirname(path)
    if (path === o.start || folder === o.start) return null
    while (dirname(folder) !== o.start) folder = dirname(folder)
  }
  if (folder === o.start || !o.addable(folder)) return null
  const shown = (p: string) => tilde(p, o.home)
  return `Commands cannot change ${shown(o.start)} here. /add-dir ${shown(folder)} lets them write in ${shown(folder)}.`
}

/** What `sendFor` gives: the `Send`, or, for a key route, with it where the key came from. */
export type Sent = Send | { send: Send; from: 'env' | 'store' }

export function createStore(o: {
  /** Plain mode: nothing typed can be hidden, so a picker with `input` is never opened. */
  plain?: boolean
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
  /** Started with `--local`: every session this process opens stays off remote access. */
  local?: true
  /**
   * Builds the provider for a `provider/model` at `baseUrl` (none: the provider's default), or
   * throws the line to show (no key, no base URL).
   */
  sendFor(model: string, baseUrl: string | undefined, hooks?: SendHooks): Sent | Promise<Sent>
  /** The models the person's Polytrope account may use, for /model (null: not signed in); none when left out. */
  accountModels?(): Promise<Model[] | null>
  /** What pays a polytrope/* model's calls; null when unknown. */
  balance?(): Promise<Funds | null>
  /** /login and /logout; none in the demo. */
  account?: Account
  /** The colours the terminal shows, for the theme `auto`; night when left out. */
  scheme?(): 'night' | 'day'
  /** Stored keys; none in the demo or under an agent's command. */
  routes?: CommandContext['routes']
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
   * Opens the sandbox and its rules for the session in `sessionDir`; left out (a test's store), commands run
   * without it. A turn in Full access is given none, whatever this opens. Each session the store moves to gets its own, since what it has read decides what is
   * remembered; all of them close when the person leaves.
   * `cwd`: a race's line, whose project is its worktree.
   */
  contain?(sessionDir: string, cwd?: string): Promise<Containment>
  /**
   * The start folder's recorded answer (undefined: none yet) and how to record one. Left out, nothing is asked and
   * the folder's files load, as in the demo.
   */
  trust?: { now: boolean | undefined; set(value: boolean): Promise<void> }
  /** Input is piped: nobody is there to ask, so an absent answer loads the folder's files, as `-p` does. */
  piped?: boolean
  /** The mode the start asks for; Auto is given only where `maySet` allows it, else the store opens in Ask. */
  mode?: Mode
  /** Whether this machine lets another device turn Auto on. */
  remoteAuto?: boolean
  /** Folders given at start (`--add-dir`): each is added as `/add-dir` adds it, in order, once the sandbox opens. */
  addDirs?: string[]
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

  /** The start folder's answer, recorded or given here; undefined while there is none. */
  let trustAnswer = o.trust?.now
  /** The trust question was opened in this run: it is not opened twice. */
  let asking = false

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
      session: session.id,
      ...(session.meta.local && { local: true as const }),
    },
    // Where someone will be asked, a folder with no answer yet is not trusted until they say yes.
    folder: { trusted: o.trust?.now ?? (o.trust === undefined || o.piped === true) },
    busy: false,
    asides: 0,
    streaming: '',
    running: null,
    waiting: null,
    thinking: null,
    queue: [],
    card: null,
    cardSeq: 0,
    picker: null,
    turns: [],
    gates: [],
    planAt: null,
    checks: checksIn(o.cwd),
    section: null,
    race: null,
    status: {
      model,
      contextPct: 0,
      costUsd: null,
      budgetUsd: budgetUsd ?? null,
      effort: session.meta.effort,
      balance: null,
      ...(session.meta.plan && { plan: true }),
      mode: 'ask',
      full: false,
      turnFull: null,
    },
    ...settings(o.home),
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
    const wall = wallOf(state)
    state.items.push({ ...(scrub(item) as Item), ...(wall && { wall }) })
    set({})
  }
  const notice = (tone: NoticeTone, text: string) => emit({ kind: 'notice', tone, text })

  const providerOf = (m: string) => m.split('/')[0] ?? m
  /**
   * The address each provider was last used at in this run, from the one given at start: a model
   * moved to another provider and back, or a session from before meta.json, still finds it.
   */
  const urls = new Map([[providerOf(o.model), o.baseUrl]])
  // Not async: a `sendFor` that throws still throws where it is called.
  /** Where the key of the last `sendFor` came from; none for a route without one. */
  let keyFrom: 'env' | 'store' | undefined
  const sendNow = (...args: Parameters<typeof o.sendFor>): Send | Promise<Send> => {
    const unwrap = (sent: Sent) => {
      keyFrom = typeof sent === 'function' ? undefined : sent.from
      return typeof sent === 'function' ? sent : sent.send
    }
    const sent = o.sendFor(...args)
    return sent instanceof Promise ? sent.then(unwrap) : unwrap(sent)
  }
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
  /** The figures of the last call, for the header: its tokens, the window, and the cache's share of what it read. */
  const contextOf = (u: { inputTokens: number; cachedTokens: number; outputTokens: number }) => ({
    used: u.inputTokens + u.outputTokens,
    window: windowOf() ?? null,
    cached: u.inputTokens > 0 ? u.cachedTokens / u.inputTokens : 0,
  })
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
    const { context: _, ...status } = state.status
    set({ status: { ...status, costUsd, contextPct, ...(last && { context: contextOf(last) }) } })
  }

  /** Reads the session's turns again: at its opening, after a turn, a rewind and its undo. */
  const refreshTurns = async () => {
    const of = session
    const turns = await turnRecords(of).catch(() => [])
    if (of !== session) return
    set({ turns, status: { ...state.status, files: filesOf(turns).length } })
  }
  /** Reads the open gates again: a stat, unless their file changed. */
  const refreshGates = (containment: Containment | null) => {
    if (!containment || !('platform' in containment.sandbox)) return
    const { hosts } = containment.remembered()
    if (hosts.join('\n') !== state.gates.join('\n')) set({ gates: [...hosts] })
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
  /**
   * The jobs turns left running, with the folder of the session each ran in; `full`, started in Full access;
   * `done`, how its command ended; `over`, when it was first seen not running.
   */
  const left: (LeftJob & {
    dir: string
    done?: JobEnd
    gone?: true
    full?: true
    stopped?: true
    over?: number
  })[] = []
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
    const live = running()
    for (const job of left) if (!live.includes(job)) job.over ??= now()
    const jobs = live.length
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
    set({ busy: true, planAt: null })
    work = (async () => {
      let ok = false
      try {
        ok = await job(current.signal)
        // A lap the turn left without a check is ended here, its checks run as a command of the turn's would.
        // Nothing is awaited when there is none: what is typed as a turn ends must find the session free.
        const ending = leaving ? undefined : laps.finish(current.signal)
        if (ending)
          await ending.catch((error) => {
            if (!current.signal.aborted) throw error
          })
      } catch (error) {
        notice('needsYou', messageOf(error))
      }
      controller = null
      killJobs = () => {}
      currentJob = () => null
      // A yes to what Auto refused lasts for the turn the agent was told of it in; stopped or failed, no turn is.
      if (!ok || leaving) dropPermits()
      for (const [id, { line }] of permits)
        if (line === undefined && !state.queue.some((q) => q.permit === id)) permits.delete(id)
      const queued = state.queue
      // Busy stays on when the queue goes next, so nothing watching sees a gap between the turns.
      const next = queued.length > 0 && ok && !leaving
      // What goes next: a message from another device on its own, else what was typed here up to the next such
      // message, joined; the rest waits behind it, in order.
      const remoteAt = queued.findIndex((q) => q.origin === 'remote')
      // The word of a yes to what Auto refused goes alone, ahead of what was typed: a file named in it is not the
      // person's to attach, and one they named is.
      const told = queued.findIndex((q) => q.permit === undefined)
      const take = !next
        ? queued.length
        : told > 0
          ? told
          : remoteAt === 0
            ? 1
            : remoteAt < 0
              ? queued.length
              : remoteAt
      const head = queued.slice(0, take)
      set({
        // No turn runs now: the next one decides its own.
        status: { ...state.status, turnFull: null, turnPlan: null },
        busy: next,
        running: null,
        waiting: null,
        thinking: null,
        streaming: '',
        queue: queued.slice(take),
      })
      if (queued.length === 0) return
      if (next) {
        const text = head.map((q) => q.text).join('\n\n')
        const typed = head.map((q) => q.typed ?? q.text).join('\n\n')
        const images = head.flatMap((q) => q.images ?? [])
        // A queued /review keeps its turn read-only, whatever was queued with it.
        const readOnly = head.some((q) => q.readOnly)
        const from = head[0]?.from
        start((signal) =>
          turn(
            text,
            images,
            signal,
            from === undefined ? 'local' : 'remote',
            readOnly,
            typed,
            from,
          ),
        )
      } else {
        // Stopped or failed: what was typed meanwhile is the person's to send again or not; what came from another
        // device is said and dropped, never put in the input, where it would go again as the person's own.
        for (const q of queued) if (q.from !== undefined) notSent(q.from, q.text)
        const mine = queued.filter((q) => q.from === undefined)
        if (mine.length > 0)
          giveDraft(
            mine.map((q) => q.typed ?? q.text).join('\n\n'),
            mine.flatMap((q) => q.images ?? []),
            current.signal.aborted,
          )
      }
    })()
  }

  /**
   * Gives `work` a way to run commands outside a turn's own (the project's checks), under what holds the turn just
   * run, or the next one: its sandbox or none, its plan mode, the same cards. The step shows as any step does.
   */
  const commands = async <T>(
    signal: AbortSignal,
    work: (run: RunCommand) => Promise<T>,
  ): Promise<T> => {
    const full = state.status.turnFull ?? turnFull(state.status.full, 'local')
    const sealed = state.status.turnPlan ?? state.status.plan === true
    set({ status: { ...state.status, turnFull: full, turnPlan: sealed } })
    const containment = full ? null : await containmentOf(session)
    return withCommands(
      {
        cwd: o.cwd,
        home: o.home,
        session,
        asker,
        secrets: keys(),
        signal,
        containment,
        readOnly: sealed,
        onCrossing(c) {
          if (c.open) laps.crossed(c.to)
          logCrossings([c], state.running?.summary ?? '')
        },
        onJobs(jobs) {
          killJobs = jobs.kill
          currentJob = jobs.current
        },
      },
      (run) => work((command) => timed(command, run)),
    )
  }
  /** A step's crossings to the project's log, for /wall; one that cannot be written costs only its line there. */
  const logCrossings = (crossings: readonly Crossing[], command: string) => {
    const at = now()
    const records = crossings.map((c) => ({ at, ...c, command, session: session.id }))
    void addCrossings(o.home, o.cwd, records).catch(() => {})
  }
  /** A check runs: the step that shows while it does. */
  const timed = async (command: string, run: RunCommand) => {
    const was = state.running
    set({ running: { callId: 'check', name: 'bash', summary: mask(command), startedAt: now() } })
    try {
      return await run(command)
    } finally {
      set({ running: was })
    }
  }

  /** A message from another device that did not go: said, by its first line, never handed to the input. */
  const notSent = (from: string, text: string) =>
    notice('warn', `Not sent, from ${from}: ${text.split('\n')[0] ?? ''}`)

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
    set({ status: unmeasured(state.status, pctOf(report.sizeAfter)) })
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
      const send = await sendNow(model, urlFor(model), {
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
        folderFiles: state.folder.trusted,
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
        send: await sendNow(model, urlFor(model), {
          onShrunk(left) {
            notice('warn', shrunkLine(left))
          },
        }),
        session,
        home: o.home,
        cwd: o.cwd,
        folderFiles: state.folder.trusted,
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
  const toAgent = (
    name: string,
    text: string,
    images: Picture[],
    typed: string,
    origin: Origin,
  ) => {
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
            () => toAgent(name, text, images, typed, origin),
            (error: unknown) => {
              // Signed out, no name is an agent's: it is the person's own text.
              if (signedOut(error, name)) {
                toModelSignedOut(name)
                return message(typed, images, origin)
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
      if (agent === null) return message(typed, images, origin)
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
          return turn(typed, images, signal, origin)
        }
        notice(
          'needsYou',
          `Could not list your Polytrope agents: ${sentence(messageOf(error))} The message is back in the input.`,
        )
        giveDraft(typed, images)
        return false
      }
      const agent = addressed(agents, name)
      if (agent === null) return turn(typed, images, signal, origin)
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
    emit({ kind: 'user', text: typed, images: 0, agent: name })
    void addCrossings(o.home, o.cwd, [
      {
        at: now(),
        to: POLYTROPE_HOST,
        kind: 'host',
        open: true,
        how: 'standing',
        command: mask(firstLine(typed, 200)),
        session: session.id,
      },
    ]).catch(() => {})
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
        if (line) emit({ kind: 'receipt', line: `${name} · ${line} · 1 crossing` })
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

  /**
   * One turn: the message, the reply as it streams, each step, then the receipt. Whether it has the sandbox is
   * decided as it starts, from the mode and where its message came from, and holds until it ends, whatever the mode
   * does meanwhile.
   */
  const turn = async (
    text: string,
    images: Picture[],
    signal: AbortSignal,
    origin: Origin,
    readOnly = false,
    typed = text,
    /** The device a message from afar came from. */
    from?: string,
  ): Promise<boolean> => {
    // Back to null where the work in progress ends (`start`).
    const full = turnFull(state.status.full, origin)
    // Only a message from another device makes a turn in Full access run with the sandbox.
    const afar = state.status.full && !full
    const sealed = readOnly || state.status.plan === true
    set({ status: { ...state.status, turnFull: full, turnPlan: sealed } })
    // Nothing shows as sent until the turn has begun: until then the message goes back to the
    // input, as typed, so a /review comes back as the command that runs it read-only.
    const giveBack = (tone: NoticeTone, line: string, stopped = false) => {
      if (line) notice(tone, line)
      if (from !== undefined) notSent(from, typed)
      // Nothing typed: the word of a yes to what Auto refused, which is not text to send again.
      else if (typed || images.length > 0) giveDraft(typed, images, stopped)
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
    if (signal.aborted) return giveBack('info', '', true)
    /** Calls a Polytrope restart cut off and the gateway was asked again, for the receipt. */
    let restarted = 0
    let turnFrom: 'env' | 'store' | undefined
    try {
      send = await sendNow(model, urlFor(model), {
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
      turnFrom = keyFrom
    } catch (error) {
      // The line already says what is wrong and what to do (no key, no address).
      return giveBack('needsYou', messageOf(error))
    }
    let n = 0
    try {
      n = await session.beginTurn(text)
    } catch (error) {
      return giveBack(
        'needsYou',
        `Could not start the turn: ${sentence(messageOf(error))} Nothing was sent${from === undefined ? '; the message is back in the input' : ''}.`,
      )
    }
    emit({ kind: 'user', text, images: images.length, ...(from !== undefined && { from }) })
    if (afar)
      notice(
        'info',
        'This turn was started from another device, so it runs in Ask, not in Full access.',
      )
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
    /** The reply holds numbered steps: in plan mode, a plan to approve. */
    let planned = false
    const finish = (text: string) => {
      const block = blockOf(text)
      laps.said(mask(block))
      if (PLAN_STEP.test(block)) planned = true
      const plan = sealed && !readOnly
      if (block.trim())
        emit({ kind: 'text', markdown: block, ...(plan && { plan: true as const }) })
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
    let steps = 0
    // What ends the turn on screen: shown once it is saved, when a next message starts its own.
    let ending: ReturnType<typeof endNotice> = null
    let closing: Item | undefined
    /** The calls told and not ended, the first of them running. */
    const started: Omit<NonNullable<State['running']>, 'startedAt'>[] = []
    const runNext = () => set({ running: started[0] ? { ...started[0], startedAt: now() } : null })
    /** The turn's crossings, and the step's under way, as the sandbox tells them. */
    const crossings: Crossing[] = []
    let stepped: Crossing[] = []
    /** A file's text as it was before a `write` changed it, by call. */
    const before = new Map<string, string | null>()
    const changedNames = () => [...changed.keys()].map((path) => relative(o.cwd, path))
    // As the file tools resolve it (run.ts gives the shell <session>/shell): after a `cd`, a
    // relative path is under the shell's folder, so one file is not counted under two names.
    const pathOf = (args: Record<string, unknown>) =>
      typeof args.path === 'string'
        ? resolve(shellCwd(join(session.dir, 'shell'), o.cwd), args.path)
        : null
    const receiptOf = (result: TurnResult): Extract<Item, { kind: 'receipt' }> => {
      const polytrope = provider === 'polytrope'
      // Only a Polytrope turn's cost tells how far the Polytrope balance goes.
      if (polytrope) lastTurnUsd = result.costUsd
      const notes = polytrope ? receiptNotes(result, restarted) : ''
      const line =
        receipt(result, bareModel(model)) + notes + filesLine(changed) + crossingsLine(crossings)
      return { kind: 'receipt', line }
    }
    const stepOf = (
      e: Extract<ToolEvent, { phase: 'end' }>,
      change: Change | undefined,
    ): StepView => {
      const { args } = e
      const path = pathOf(args)
      let result = ''
      let diff: StepView['diff']
      if (e.name === 'bash') {
        const code = /^exit code: (\d+)/.exec(e.output)?.[1]
        if (code !== undefined) result = `exit ${code}`
      } else if (e.ok && e.name === 'read') {
        // The lines it numbered: none for a picture or an empty file.
        const shown = e.output.split('\n').filter((line) => /^ *\d+\t/.test(line)).length
        if (shown > 0) result = count(shown, 'line')
      } else if (change) {
        const startLine =
          e.name === 'edit' && path ? lineOf(path, String(args.new_string)) : undefined
        diff = { ...change.diff, ...(startLine !== undefined && { startLine }) }
        // A new file has only lines added.
        const fresh = e.name === 'write' && (before.get(e.callId) ?? null) === null
        result = `+${change.added}${fresh ? '' : ` −${change.removed}`}`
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
        ...(stepped.length > 0 && { crossings: stepped }),
      }
    }
    try {
      const walls = await containmentOf(session).catch((error: unknown) => {
        if (full) return null
        throw error
      })
      const contained = full ? null : walls
      /** The folders a file is inside of, as the sandbox counts them: nothing in a wide start folder is. */
      const inside = () => [...(walls?.folder.wide ? [] : [o.cwd]), ...(walls?.folders() ?? [])]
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
        folderFiles: state.folder.trusted,
        effort: session.meta.effort,
        budgetUsd: leftUsd,
        // Read when the turn starts: /plan during a turn counts from the next one.
        readOnly: sealed,
        onCrossing(c) {
          crossings.push(c)
          if (c.open) laps.crossed(c.to)
          stepped = [...stepped, c]
          if (state.running) set({ running: { ...state.running, crossings: stepped } })
        },
        // Only what the person typed here: a /review's prompt is git's output, whose @ words name no file to send, and
        // a message from another device attaches nothing.
        attach: origin === 'local' && typed === text ? attachmentsOf(text, o.cwd) : [],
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
        containment: contained,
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
          // A message with a picture is not a steer (a steer is text): it waits for the next turn. Nor does one from
          // another device join a turn in Full access: it waits for a turn of its own, which has the sandbox.
          const taken = state.queue.filter(
            (q) => q.steer && !q.images?.length && !(full && q.origin === 'remote'),
          )
          if (taken.length === 0) return []
          set({ queue: state.queue.filter((q) => !taken.includes(q)) })
          for (const q of taken)
            emit({
              kind: 'user',
              text: q.text,
              images: 0,
              steered: true,
              ...(q.from !== undefined && { from: q.from }),
            })
          // A steer joins the turn as text: a file it names is not read in, which is said once.
          if (
            taken.some(
              (q) => q.origin !== 'remote' && attachmentsOf(q.typed ?? q.text, o.cwd).length > 0,
            )
          )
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
            // One response's calls are all told before the first runs, and they run one after the other.
            started.push({
              callId: e.callId,
              name: e.name,
              summary: mask(e.summary),
              ...(full && e.name === 'bash' && { crossings: [WALL_DOWN] }),
            })
            if (started.length === 1) runNext()
          } else {
            const at = started.findIndex((call) => call.callId === e.callId)
            if (at >= 0) started.splice(at, 1)
            const past = full && unguarded(e, pathOf(e.args), inside(), join(session.dir, 'shell'))
            if (past) {
              stepped = [past]
              crossings.push(past)
            }
            runNext()
            const change = changeOf(e, before.get(e.callId) ?? null)
            const step = stepOf(e, change)
            steps += 1
            logCrossings(stepped, step.summary)
            flushAnswered(stepped.length > 0)
            stepped = []
            refreshGates(contained)
            const path = pathOf(e.args)
            if (change && path) {
              const { added, removed } = change
              const was = changed.get(path) ?? { added: 0, removed: 0 }
              changed.set(path, { added: was.added + added, removed: was.removed + removed })
              const files = new Set([...filesOf(state.turns), ...changedNames()]).size
              if (files !== state.status.files) set({ status: { ...state.status, files } })
            }
            emit({ kind: 'step', step: kept(step) })
            if (laps.following()) {
              const file = path === null ? '' : relative(o.cwd, path)
              laps.step(
                scrub(asLapStep(step)) as LapStep,
                change && path && !file.startsWith('..')
                  ? { path: file, added: change.added, removed: change.removed }
                  : undefined,
              )
            }
            before.delete(e.callId)
            // A command refused for the wide folder says, once a session, where a folder could be added.
            if (e.name === 'bash' && step.result !== 'exit 0' && contained?.folder?.wide) {
              const hint =
                hinted === session.dir
                  ? null
                  : wideHint({
                      start: o.cwd,
                      home: homedir(),
                      cwd: shellCwd(join(session.dir, 'shell'), o.cwd),
                      output: e.output,
                      addable: (folder) =>
                        addable(folder, {
                          start: o.cwd,
                          home: homedir(),
                          stellaratorHome: o.home,
                          folders: contained.folders(),
                        }) === true,
                    })
              if (hint) {
                hinted = session.dir
                notice('info', hint)
              }
            }
          }
        },
        afterTool: (e, run, home) =>
          laps.after(e, (command) => timed(command, run), home, signal, n),
        onUsage(u) {
          laps.used(u)
          // The cost moves with each call; the turn's end reads it again from the events.
          const was = state.status.costUsd
          const costUsd = was === null || u.cost === undefined ? null : was + u.cost
          set({
            status: {
              ...state.status,
              contextPct: pctOf(u.inputTokens + u.outputTokens),
              context: contextOf(u),
              costUsd,
            },
          })
        },
        onLeftRunning(jobs) {
          const { dir } = session
          // Counted once they are all in the list.
          queueMicrotask(countJobs)
          for (const job of jobs) {
            const entry: (typeof left)[number] = { ...job, dir, ...(full && { full: true }) }
            left.push(entry)
            notice('info', jobLine(job))
            void job.ended
              .then((end) => {
                entry.done = end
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
      ending = endNotice(result.reason, budgetUsd)
      closing = receiptOf(result)
      if (planned && state.status.plan && result.status === 'done') set({ planAt: now() })
      return result.status === 'done'
    } catch (error) {
      endThought()
      flush()
      const reason = reasonOf(error)
      // What the turn spent and did before the error; none when no call was counted.
      const failed = turnOf(error)
      if (failed) closing = receiptOf(failed)
      // On Polytrope, a gateway refusal or a cut-off call is one line of its own words, as with -p.
      const refusal = provider === 'polytrope' ? refusalLine(error) : undefined
      // A key route's 401 or 403 is the key's: said without the provider's words.
      const status = statusOf(error)
      const keyRoute = routeOf(model)
      if ((status === 401 || status === 403) && keyRoute?.kind === 'key') {
        // No /login where it is not offered (an agent's command, the demo).
        notice(
          'needsYou',
          wrongKeyLine(keyRoute, status, turnFrom ?? 'store', o.account !== undefined),
        )
        return false
      }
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
      return false
    } finally {
      flushAnswered(false)
      const spentUsd = usageOf(session.dir)
      const stats = [...changed.values()]
      await saveTurn(session, n, {
        steps,
        added: stats.reduce((sum, c) => sum + c.added, 0),
        removed: stats.reduce((sum, c) => sum + c.removed, 0),
        files: changedNames(),
        usd: spentUsd.known ? Math.max(0, spentUsd.usd - spent - (sideUsd - sideAt)) : null,
        crossings,
        ...(sealed && { plan: true }),
        ...(full && { full: true }),
      }).catch(() => {})
      await refreshTurns()
      if (ending) notice(ending.tone, ending.text)
      if (closing) emit(closing)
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
    set(
      onScreen ? { card: shownCard(onScreen.request), cardSeq: state.cardSeq + 1 } : { card: null },
    )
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

  // ---- Ask and Auto ----
  /** What Auto refused in this session that a card could allow, oldest first, each request once. */
  let refusals: { request: AskRequest; title: string; why: string }[] = []
  /**
   * The person's yes to one of them, by its request's id, until the agent asks for it again: it counts once, for
   * that very request, while `now` (`Later.now`) is what it was as the card opened.
   */
  const permits = new Map<string, { now: string; answer: AskAnswer; line?: number }>()
  /** The yeses Auto's guard has not read yet as the person's own (`Asker.permitted`). */
  const spent = new Set<string>()
  /** Ends with the mode or the session: the card `/allow` opened goes with it. */
  let allowing = new AbortController()
  /** Every yes not used yet is off, and what would tell the agent of it. */
  const dropPermits = () => {
    permits.clear()
    if (state.queue.some((q) => q.permit)) set({ queue: state.queue.filter((q) => !q.permit) })
  }
  /** No line of the race asks any more: what Auto refused one, and a yes to it, go with them. */
  const lineAnswersOff = () => {
    refusals = refusals.filter((r) => r.request.line === undefined)
    for (const [id, { line }] of permits) if (line !== undefined) permits.delete(id)
  }
  /** The mode or the session changes: what was answered for Auto there is no answer here. */
  const endAllowing = () => {
    dropPermits()
    allowing.abort(new DOMException('The mode changed.', 'AbortError'))
    allowing = new AbortController()
  }
  /** Whether the request Auto refuses now had a yes that no longer counts. */
  let changed = false
  /** One for the session: what it shows of a site is shown once however often it is reached. */
  const auto = autoAsker({
    home: homedir(),
    script: o.piped === true,
    plain: o.plain === true,
    show(entry, request) {
      const lines = changed
        ? ['You allowed it, but what its card showed, or a file behind it, has changed since.']
        : []
      emit({ kind: 'auto', ...entry, lines: [...lines, ...entry.lines] })
      if (request?.later)
        refusals = [
          ...refusals.filter((r) => r.request.id !== request.id),
          { request, title: entry.title, why: entry.lines[0] ?? '' },
        ]
    },
  })
  /**
   * The store's cards go to the person, always. A request from a command goes to Auto while the mode is Auto and to
   * a card otherwise; a switch counts from the next request.
   */
  const asker: Asker = {
    get auto() {
      return state.status.mode === 'auto'
    },
    ask(request, signal) {
      if (state.status.mode === 'auto') {
        const permit = permits.get(request.id)
        permits.delete(request.id)
        // Asked before the agent was told: told now, it would do it a second time, or ask in vain.
        if (state.queue.some((q) => q.permit === request.id))
          set({ queue: state.queue.filter((q) => q.permit !== request.id) })
        spent.delete(request.id)
        changed = permit !== undefined && permit.now !== request.later?.now()
        if (!permit || changed || signal.aborted) {
          // Its line is shown before this returns.
          const answer = auto.ask(request, signal)
          changed = false
          return answer
        }
        refusals = refusals.filter((r) => r.request.id !== request.id)
        spent.add(request.id)
        return Promise.resolve(permit.answer)
      }
      // An Auto refusal of the same request, left unread by a switch, is not this answer's words.
      auto.refusal?.(request.id)
      return ask(request, signal)
    },
    // Read for what Auto refused, whichever mode it is by then: only an Auto no leaves words.
    refusal: (id) => auto.refusal?.(id),
    permitted: (id) => spent.delete(id),
    refused(what, path, why) {
      if (state.status.mode === 'auto') auto.refused?.(what, path, why)
    },
  }
  /** Opens the card of what Auto refused; a yes is kept for the agent's next try, which it is told to make. */
  const openRefused = async (id: string) => {
    const refused = refusals.find((r) => r.request.id === id)
    if (!refused || !mayAllow()) return
    const { later, ...request } = refused.request
    if (!later) return
    const { signal } = allowing
    const now = later.now()
    const permit =
      request.kind === 'unsandboxed'
        ? `run outside the sandbox: ${firstLine(refused.title, 300)}`
        : refused.title
    let answer: AskAnswer
    try {
      answer = await ask({ ...request, sources: later.sources(), permit }, signal)
    } catch {
      // Withdrawn (an interrupt, another mode, leaving): it can be opened again.
      return
    }
    const answered = () => {
      refusals = refusals.filter((r) => r !== refused)
    }
    if (signal.aborted) return
    if (answer === 'no') return answered()
    // Plan mode may have begun while the card was open.
    if (!mayAllow()) return
    if (later.now() !== now)
      return notice(
        'info',
        'Not allowed: what the card showed, or a file behind it, changed while it was open. /allow opens it as it is now.',
      )
    // As on a card in Ask: an "always" is kept, and counts this time too, where the card offers a "once".
    if (answer === 'always' && later.always) {
      try {
        await later.always()
      } catch (error) {
        notice('warn', `It could not be remembered: ${sentence(messageOf(error))}`)
        if (!request.options.includes('once')) return
      }
      void containmentOf(session).then(refreshGates)
      if (signal.aborted) return
      if (!request.options.includes('once')) answered()
    }
    const { line } = request
    if (request.options.includes('once'))
      permits.set(id, {
        now,
        answer: later.always ? 'once' : answer,
        ...(line !== undefined && { line }),
      })
    const how =
      answer === 'always'
        ? 'from now on in this project'
        : request.kind === 'git_repo'
          ? 'for this session'
          : 'this one time'
    const again =
      answer === 'always'
        ? 'Make the same call again, unchanged, unless it has run since.'
        : 'Make the same call again, unchanged.'
    const text = mask(`I allow this, ${how}: ${permit}\n${again}`)
    if (line !== undefined) {
      if (!laps.tell(text, line)) permits.delete(id)
      return
    }
    // The command in it is the agent's, so none of it counts as typed: no file it names with @ is attached.
    if (state.busy) set({ queue: [{ text, typed: '', steer: true, permit: id }, ...state.queue] })
    else message(text, [], 'local', false, '')
  }
  /** Whether what Auto refused can be allowed now, saying why not. */
  const mayAllow = (): boolean => {
    const why =
      state.status.mode !== 'auto'
        ? '/allow is for Auto, where what would leave the sandbox is refused without asking.'
        : planNow(state)
          ? 'Plan mode is read-only, so nothing is allowed in it: /plan leaves it.'
          : undefined
    if (why) notice('info', why)
    return why === undefined
  }
  /** `CommandContext.allow`: only by a key at this terminal. */
  const allow = async (origin: Origin): Promise<void> => {
    if (origin === 'remote' || o.piped)
      return notice('info', 'What Auto refused is allowed only by a key at this terminal.')
    if (!mayAllow()) return
    const open = refusals.filter((r) => !permits.has(r.request.id)).reverse()
    if (open.length === 0)
      return notice('info', 'Auto has refused nothing in this session that you can allow.')
    if (open.length === 1) return openRefused(open[0]?.request.id as string)
    ctx.picker(
      {
        kind: 'refused',
        title: `What Auto refused${o.plain ? '' : ' · enter opens its card'}`,
        rows: open.map((r) => ({
          id: r.request.id,
          label: firstLine(r.title, 200),
          detail: r.why,
        })),
      },
      openRefused,
    )
  }
  /** Why the sandbox cannot run, once it has said. */
  let unavailableWhy = ''
  /** The session whose command was told where to add a folder: told once a session. */
  let hinted: string | undefined
  /** Whether this start has said it is inside a key store: once, like the wide lines. */
  let toldKeys = false
  const sandboxNow = (): 'on' | 'starting' | { unavailable: string } => {
    const { sandbox } = state.header
    if (sandbox === 'on' || sandbox === 'starting') return sandbox
    return { unavailable: sandbox === 'off' ? 'the sandbox is off' : unavailableWhy }
  }
  /** The lines a switch to Ask or Auto leaves, as the spec words them. */
  const MODE_LINES: Record<'ask' | 'auto', string[]> = {
    auto: [
      '● Auto. Nothing asks: new sites are reached and .env files are read.',
      '  What would leave the sandbox is refused; /allow permits it. shift+tab for Ask.',
    ],
    ask: ['● Ask. What steps outside the sandbox asks first. shift+tab for Auto.'],
  }
  /**
   * Ask or Auto, saying so. Leaving Full access counts from the next turn: a turn running without the sandbox
   * keeps running so, and the line counts the jobs started in Full access that still run outside it.
   */
  const enterMode = (to: 'ask' | 'auto') => {
    const wasFull = state.status.full
    endAllowing()
    set({ status: { ...state.status, mode: to, full: false } })
    const lines = [...MODE_LINES[to]]
    if (wasFull && state.status.turnFull === true) {
      if (to === 'ask')
        lines[0] = '● Ask, from the next turn. This turn stays in Full access until it ends.'
      else lines.push('  This turn stays in Full access until it ends.')
    }
    const outside = wasFull ? running().filter((job) => job.full).length : 0
    if (outside > 0) {
      lines[lines.length - 1] +=
        outside === 1
          ? ' 1 job started in Full access still runs outside the sandbox.'
          : ` ${outside} jobs started in Full access still run outside the sandbox.`
    }
    for (const line of lines) notice('info', line)
  }
  const FULL_BODY = [
    'The sandbox goes off. Commands run with your rights: they can read your keys',
    'and password stores, change or delete any file you can, and reach any address.',
    'Nothing asks. It lasts until you switch back or leave, and is never remembered.',
  ]
  /** Full access from the next turn; the line says whether the turn running keeps the sandbox meanwhile. */
  const enterFull = () => {
    endAllowing()
    set({ status: { ...state.status, mode: 'ask', full: true, fullSince: now() } })
    notice(
      'info',
      state.status.turnFull === false
        ? '● Full access, from the next turn. This turn stays in the sandbox until it ends.'
        : '● Full access. The sandbox is off and nothing asks. shift+tab for Ask.',
    )
  }
  /** Numbers the store's own questions: each is a card of its own. */
  let confirms = 0
  /**
   * A yes or no on a card, straight to the person (never to Auto, never remembered); a command from another device
   * gets no card and a no. A card dropped (an interrupt, leaving) is a no.
   */
  const confirm = (card: Confirm, origin: Origin): Promise<boolean> => {
    if (origin === 'remote') return Promise.resolve(false)
    const request: CardRequest = {
      ...card,
      id: `confirm-${++confirms}`,
      kind: 'confirm',
      sources: [],
      options: ['once', 'no'],
    }
    return ask(request, new AbortController().signal).then(
      (answer) => answer === 'once',
      () => false,
    )
  }
  const trustFolder = async (value: boolean, origin: Origin) => {
    if (value && (origin === 'remote' || o.piped))
      return notice('info', 'A folder is trusted only by a key at this terminal.')
    // Left out (the demo, a test's store), the answer holds for this run.
    await o.trust?.set(value)
    trustAnswer = value
    set({ folder: { ...state.folder, trusted: value } })
    if (value)
      return notice(
        'ok',
        'This folder is trusted. Its instruction files are read from the next new session: /clear starts one.',
      )
    notice(
      'info',
      'This folder is not trusted now. Its instruction files are left out from the next turn.',
    )
    if (state.status.mode === 'auto' || state.status.full) enterMode('ask')
  }
  const situation = (origin: Origin, piped: boolean) => ({
    origin,
    remoteAuto: o.remoteAuto === true,
    piped,
    sandbox: sandboxNow(),
    trusted: state.folder.trusted,
  })
  const FULL_TITLE = 'Turn on Full access?'
  const setMode = (to: Mode, origin: Origin) => {
    if (state.header.demo) return notice('info', 'Modes are not offered in the demo.')
    // The mode in use, asked for again, says nothing new.
    if (to === 'full' ? state.status.full : !state.status.full && state.status.mode === to) return
    const may = maySet(to, situation(origin, o.piped === true))
    if (may !== true) return notice('info', may)
    if (to !== 'full') return enterMode(to)
    // Its card already open, or waiting its turn: no second one.
    if (cards.some((c) => c.request.kind === 'confirm' && c.request.title === FULL_TITLE)) return
    track(
      confirm(
        {
          title: FULL_TITLE,
          details: FULL_BODY,
          keys: 'y turn it on · n stay in ask',
          piped: 'Full access is not turned on from piped input. Start with --mode full.',
        },
        origin,
      ).then((yes) => {
        if (!yes || state.status.full) return
        // Judged again: what changed while the card was open counts.
        const now = maySet('full', situation(origin, o.piped === true))
        if (now === true) enterFull()
        else notice('info', now)
      }),
    )
  }
  /**
   * A start that asked for Auto or Full access gets it where `maySet` allows it (judged as a flag, not as piped
   * input), or waits for the answer to the trust question; else it says why it stays in Ask. Full access asks
   * nothing here: the flag was the deliberate act.
   */
  let wants = state.header.demo || o.mode === undefined || o.mode === 'ask' ? null : o.mode
  /** `answered`: the trust question closed, with an answer or with esc, so nothing is waited for. */
  const startMode = (answered = false) => {
    if (!wants) return
    const may = maySet(wants, situation('local', false))
    // Not asked about yet: the question comes next, and a yes gives the mode then.
    if (may !== true && !answered && o.trust && trustAnswer === undefined && !o.piped) return
    const to = wants
    wants = null
    if (may !== true) return notice('info', may)
    if (to === 'auto') return enterMode('auto')
    set({ status: { ...state.status, mode: 'ask', full: true, fullSince: now() } })
    notice('warn', ['Full access is on.', ...FULL_BODY].join('\n'))
  }
  /** `CommandContext.pickMode`. */
  const pickMode = (to: 'ask' | 'auto', origin: Origin) => {
    // The question comes after the first run: Auto set now would only be refused, so its yes gives it.
    if (origin === 'local' && o.trust && !o.piped && trustAnswer === undefined && !asking) {
      wants = to === 'auto' ? to : null
      return
    }
    setMode(to, origin)
  }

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
      // cause, the next turn or /permissions opens it again, and the status line then says how it opened.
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
   * Auto needs the sandbox: once it is known not to run, Auto goes back to Ask, saying why. A start still waiting
   * for the trust answer is judged when it comes, and says the same.
   */
  const leaveAuto = (why: string) => {
    if (state.status.mode !== 'auto') return
    endAllowing()
    set({ status: { ...state.status, mode: 'ask' } })
    notice('needsYou', `Auto needs the sandbox, which cannot run here: ${why}.`)
  }
  /**
   * The status line says the sandbox of the session shown: called as the store opens and on each
   * switch (/resume, /fork). An answer for a session moved away from is dropped; a sandbox that
   * cannot run says why each time the person moves to it from one that can, except in Full access, which does
   * not use it (/doctor still says why).
   */
  const sandboxOf = (of: Session) => {
    containmentOf(of).then(
      (containment) => {
        if (!containment || of !== session) return
        const { wide, inKeys } = containment.folder ?? {}
        // Said at each start, so the person learns it before a command fails; not in Full access, where it is untrue.
        const sandboxed = !state.status.full && wants !== 'full'
        if (inKeys && !toldKeys) {
          toldKeys = true
          if (sandboxed)
            notice(
              'needsYou',
              'This folder is where keys and passwords are kept. The agent cannot read or change it. Start somewhere else.',
            )
        }
        if (wide && wide !== state.folder.wide) {
          set({ folder: { ...state.folder, wide } })
          // Read-only only where the sandbox holds it: else the sandbox's own line says what is true.
          if (!inKeys && sandboxed && 'platform' in containment.sandbox) {
            notice(
              'info',
              `● ${WIDE_TITLE[wide].slice(0, -1)}: commands can read it but not change it.`,
            )
            notice('info', '  /add-dir <folder> lets them work in one.')
          }
        }
        refreshGates(containment)
        const now = 'platform' in containment.sandbox ? 'on' : 'unavailable'
        if (now === state.header.sandbox) return
        if ('unavailable' in containment.sandbox) unavailableWhy = containment.sandbox.unavailable
        set({ header: { ...state.header, sandbox: now } })
        if ('unavailable' in containment.sandbox) {
          // Inside a key store the line above says why, and what to do.
          if (sandboxed && !inKeys)
            notice('needsYou', unavailableLine(containment.sandbox.unavailable))
          leaveAuto(containment.sandbox.unavailable)
        }
      },
      (error: unknown) => {
        if (of !== session) return
        unavailableWhy = messageOf(error)
        set({ header: { ...state.header, sandbox: 'unavailable' } })
        notice('needsYou', `The sandbox could not be opened: ${messageOf(error)}`)
        leaveAuto(unavailableWhy)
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
  let onPick: ((id: string, typed?: string, key?: string) => Promise<void>) | null = null
  let onClose: (() => void | Promise<void>) | null = null
  let onMove: ((id: string) => void) | null = null
  /** The card `/wall` was last opened over, by its showing. */
  let walled: number | null = null
  /**
   * Runs what opens the next list over a card with `list` there meanwhile, which takes no key: one pressed for the
   * next list must not find the card.
   */
  const keepOver = (list: Picker, work: () => Promise<void>) => {
    const held: Picker = { ...list, busy: true }
    set({ picker: held })
    return work().finally(() => {
      if (state.picker === held) set({ picker: null })
    })
  }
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

  /**
   * A message for the agent: now, or queued behind the work in progress. One from another device (`from`) steers the
   * running turn when it is a turn with the sandbox and the message has no picture; else it waits for a turn of its own.
   */
  const message = (
    text: string,
    images: Picture[],
    origin: Origin,
    readOnly = false,
    typed = text,
    from?: string,
  ) => {
    if (leaving) return
    // While a race runs, the project is not to be changed under it: words go to the line chosen.
    if (state.race) {
      if (from !== undefined) notSent(from, text)
      else if (images.length > 0) {
        notice('info', 'A line of a race takes words only, no picture.')
        giveDraft(text, images)
      } else laps.tell(text)
      return
    }
    if (state.busy) {
      const queued = {
        text,
        steer: from !== undefined && images.length === 0 && state.status.turnFull === false,
        ...(images.length && { images }),
        ...(readOnly && { readOnly: true as const }),
        ...(typed !== text && { typed }),
        ...(origin === 'remote' && { origin }),
        ...(from !== undefined && { from }),
      }
      set({ queue: [...state.queue, queued] })
    } else start((signal) => turn(text, images, signal, origin, readOnly, typed, from))
  }

  /** `Store.submitRemote`: a message from another device, only ever text to the model. */
  const submitRemote = (
    from: string,
    typedText: string,
    pictures: { mediaType: string; base64: string }[] = [],
  ): boolean => {
    if (leaving) return false
    const kinds = Object.values(IMAGE_TYPES)
    if (pictures.some((p) => !kinds.includes(p.mediaType))) return false
    // What shows nothing on screen may still say something to the model: it is taken out first.
    const { text, removed } = stripInvisible(typedText)
    if (!text.trim() && pictures.length === 0) return false
    // A ! command runs outside the sandbox with the person's rights: only as typed at this terminal.
    if (text.startsWith('!')) {
      notice('info', 'A ! command runs only at this terminal.')
      return false
    }
    if (removed > 0)
      notice(
        'info',
        `Removed ${count(removed, 'invisible character')} from a message from ${from}.`,
      )
    // A key in it goes nowhere in clear. Nothing of it is kept in this terminal's history.
    const said = mask(text)
    const images = pictures.map((p) => ({ path: '', mediaType: p.mediaType, base64: p.base64 }))
    message(said, images, 'remote', false, said, from)
    return true
  }

  /** The cards answered since the step began, held for its end. */
  const answered: Extract<Item, { kind: 'card' }>[] = []
  const flushAnswered = (folded: boolean) => {
    for (const item of answered.splice(0))
      emit({ ...item, ...(folded && { folded: true as const }) })
  }
  /** The key the card with `choices` was answered by; `said` for a no with words, on their way to the model. */
  let chosen: string | null = null
  /** Answers the card showing (as `seq`, when given). A note with no from another device (`from`) is a message from it. */
  const answerCard = (answer: AskAnswer, note?: string, seq?: number, from?: string): boolean => {
    const entry = cards[0]
    if (!entry?.request.options.includes(answer)) return false
    // One with keys of its own has no yes: only `choose` answers it so.
    if (entry.request.kind === 'confirm' && entry.request.choices && answer !== 'no' && !chosen)
      return false
    // An answer that names a showing answers only that one: a late one lands on no card that came after it.
    if (seq !== undefined && seq !== state.cardSeq) return false
    cards.shift()
    entry.done()
    // As a typed message is: what hides text taken out, and a key never in clear.
    // A hosted agent's card takes no note: Polytrope's decide route has none to carry; nor does the store's own.
    const said =
      answer === 'no' &&
      note &&
      entry.request.kind !== 'agent' &&
      (entry.request.kind !== 'confirm' || entry.request.choices)
        ? mask(stripInvisible(note).text).trim()
        : ''
    // A hosted agent's card is recorded once its answer is sent, if it is. One about leaving the project waits for
    // its step, which says the same as a crossing; plain mode prints as it goes, so it does not wait there.
    if (entry.request.kind !== 'agent') {
      const { request } = entry
      const permit = request.kind !== 'confirm' && request.permit !== undefined
      if (!o.plain && !said && !permit && CROSSES.has(request.kind) && state.running)
        answered.push({ kind: 'card', request, answer })
      else emit({ kind: 'card', request, answer, ...(said && { note: said }) })
    }
    const { permit } = entry.request as { permit?: string }
    // Nothing waits on a card /allow opened, so its note says what it is about, and is a message where no turn runs.
    const words = permit === undefined ? said : `I do not allow this: ${mask(permit)}\n${said}`
    const { line } = entry.request
    if (entry.request.kind === 'confirm' && entry.request.choices && said) chosen = 'said'
    // On a race's line's card the words are for that line, not for the agent here.
    // A note from afar is that device's message: never the draft, never joined with typed text, never in Full access.
    // Only the note counts as typed: what it is about is the agent's text, whose @ words attach nothing.
    if (said && line !== undefined) laps.tell(words, line)
    else if (said && permit !== undefined && !state.busy) message(words, [], 'local', false, said)
    else if (said)
      set({
        queue: [
          {
            text: words,
            ...(permit !== undefined && { typed: said }),
            steer: true,
            ...(from !== undefined && { origin: 'remote' as const, from }),
          },
          ...state.queue,
        ],
      })
    entry.resolve(answer)
    showCard()
    return true
  }

  const choose = (key: string, seq?: number): boolean => {
    const request = cards[0]?.request
    if (request?.kind !== 'confirm' || !request.choices?.includes(key)) return false
    if (seq !== undefined && seq !== state.cardSeq) return false
    chosen = key
    return answerCard('once', undefined, seq)
  }

  let quitting: Promise<void> | null = null
  const interrupt = (kill = true) => {
    for (const each of sides) each.abort()
    laps.halt()
    if (!controller?.signal.aborted) controller?.abort()
    else if (kill) killJobs()
    const reason =
      controller?.signal.reason ?? new DOMException('The person interrupted.', 'AbortError')
    for (const entry of [...cards]) drop(entry, reason)
  }

  /** True when no route can run and nobody is signed in: the one case a lone key is not sent. */
  const nothingSetUp = async (): Promise<boolean> => {
    const routes = o.routes
    if (!routes || (await o.accountModels?.().catch(() => [])) !== null) return false
    // In parallel: a locked keychain can take 10 s for each entry.
    const held = await Promise.all(
      ROUTES.filter((r) => r.kind === 'key').map((r) => heldOf({ ...routes, home: o.home }, r)),
    )
    return held.every((h) => h === null)
  }

  /** What a message, a command or a !line does once it is let through. */
  const deliver = (text: string, images: Picture[], origin: Origin) => {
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
      track(runCommand(contextFrom(origin), name, args))
    } else if (text.startsWith('!')) {
      const kept = text.startsWith('!!')
      const command = text.slice(kept ? 2 : 1).trim()
      // A ! command runs outside the sandbox with the person's rights: only as typed at this terminal.
      if (origin === 'remote') notice('info', 'A ! command runs only at this terminal.')
      else if (!command) notice('info', 'Type a command after !, such as !git status.')
      else if (state.busy) {
        notice(
          'info',
          'A ! command cannot run while the agent works. Press esc to stop it, then run it again.',
        )
      } else start((signal) => shell(command, signal, kept))
    } else {
      const to = o.agents && /^@(\S+)\s+(\S[\s\S]*)$/.exec(typed)
      if (to) toAgent(to[1] as string, to[2] as string, images, typed, origin)
      else message(typed, images, origin)
    }
  }

  /** The one start of a message or a command: the terminal's own entry says `local`, a device `remote`. */
  const submitFrom = (typedText: string, images: Picture[], origin: Origin) => {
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
    // A message that is nothing but a key, with no way to run set up: it is not sent, and not kept.
    const lone = text.trim()
    if (
      o.routes &&
      !/\s/.test(lone) &&
      !isCommand(text) &&
      !text.startsWith('!') &&
      redactKnownSecrets(lone) !== lone
    ) {
      track(
        nothingSetUp().then((none) => {
          if (leaving) return
          if (none) notice('info', 'That looks like a key. It was not sent: /login saves it.')
          else deliver(text, images, origin)
        }),
      )
      return
    }
    deliver(text, images, origin)
  }

  /** What a race left on disk, to say on the way out. */
  let goodbye: string[] = []
  const store: Store = {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    submit: (typedText, images = []) => submitFrom(typedText, images, 'local'),
    submitRemote,
    setMode,
    steerQueued() {
      if (!state.queue.some(steerable)) return false
      set({ queue: state.queue.map((q) => (steerable(q) ? { ...q, steer: true } : q)) })
      return true
    },
    takeQueue() {
      // A message from another device is never handed to the input, where it would go again as the person's own.
      // Nor is the word of a yes to what Auto refused: it is not text to edit.
      const stays = (q: State['queue'][number]) => q.origin === 'remote' || q.permit !== undefined
      const mine = state.queue.filter((q) => !stays(q))
      if (mine.length > 0) set({ queue: state.queue.filter(stays) })
      return mine.map(({ typed, ...q }) => (typed === undefined ? q : { ...q, text: typed }))
    },
    interrupt,
    answer: (answer, note, seq) => answerCard(answer, note, seq),
    choose,
    section: (action) => laps.act(action),
    answerRemote(seq, answer, note, from = 'another device') {
      // A `confirm` card, and one /allow opened, is answered only by a key here: from afar it stays open.
      const request = cards[0]?.request
      if (!request || request.kind === 'confirm' || request.permit !== undefined) return false
      // What lasts is changed only at this terminal: "always" from afar is "once" (a card without it stays open).
      return answerCard(answer === 'always' ? 'once' : answer, note, seq, from)
    },
    async stopJobs() {
      const stopped = await Promise.all(ctx.jobs().map((job) => ctx.stopJob(job.id)))
      return stopped.filter(Boolean).length
    },
    reachable(on) {
      if (on === (state.status.remote === true)) return
      const { remote: _, ...status } = state.status
      set({ status: on ? { ...status, remote: true } : status })
    },
    async pushed(branch) {
      return o.demo ? null : pushOf(o.cwd, join(session.dir, 'shell'), o.home, branch)
    },
    approvePlan() {
      if (state.planAt === null || state.busy || !state.status.plan) return
      set({ planAt: null })
      track(
        runCommand(ctx, '/plan', '').then(() =>
          sendFrom('Go ahead with the plan.', undefined, 'local'),
        ),
      )
    },
    pick(id, typed, key) {
      const shown = state.picker
      // A field is picked with what was typed, once; the picker stays, emptied, until its handler
      // settles, then closes unless the handler opened another.
      if (id === 'input' && shown?.input) {
        if (!typed || shown.busy || !onPick) return
        const handler = onPick
        const busy: Picker = { ...shown, busy: true }
        set({ picker: busy })
        track(
          handler(id, typed)
            .catch((error: unknown) => {
              // Whatever the handler says about a failure, the typed value is not in it.
              throw new Error(messageOf(error).split(typed).join('****'))
            })
            .finally(() => {
              if (state.picker !== busy) return
              onPick = null
              onClose = null
              onMove = null
              set({ picker: null })
            }),
        )
        return
      }
      const handler = onPick
      const closed = onClose
      const rows = shown?.rows ?? []
      onPick = null
      onClose = null
      onMove = null
      const next =
        id !== null && handler && rows.some((row) => row.id === id)
          ? () => handler(id, undefined, key)
          : closed
      if (shown?.over !== undefined && next) return track(keepOver(shown, async () => next()))
      set({ picker: null })
      // Tracked, so leaving waits for what a close does (the first run's `setup` write).
      const after = next?.()
      if (after) track(after)
    },
    move(id) {
      if (state.picker && !state.picker.busy) onMove?.(id)
    },
    setup() {
      // Not tracked: each pick's handler is, and a run left at a closed picker never settles.
      return firstRun(ctx).catch((error: unknown) => notice('warn', messageOf(error)))
    },
    async askLeft() {
      if (o.piped || o.demo || leaving) return
      await laps.askLeft().catch((error: unknown) => notice('warn', messageOf(error)))
    },
    async askTrust() {
      const trust = o.trust
      if (!trust || o.piped || trustAnswer !== undefined || asking) return
      asking = true
      // A wide folder's question says what is different there, which the sandbox knows once it is open.
      const containment = await containmentOf(session).catch(() => null)
      const wide = containment?.folder?.wide
      if (leaving) return
      // The folder is read-only to commands only where the sandbox holds it: not without it, nor in Full access.
      const full = state.status.full || wants === 'full'
      const held = !full && containment != null && 'platform' in containment.sandbox
      const where = tilde(o.cwd)
      const remembered = 'remembered for this folder'
      const question: Picker = wide
        ? {
            kind: 'trust',
            title: WIDE_TITLE[wide],
            body: [
              held
                ? 'Commands can read it but cannot change it, and each edit asks first.'
                : full
                  ? '"Go on here" turns Full access on: commands run with your rights and can change it, and nothing asks.'
                  : 'The sandbox cannot run here: each command and each edit asks first, and a command you allow can change it.',
              'An "always" for a command works only in a folder you add with /add-dir.',
              'To work on a project, add its folder: /add-dir ~/code/app',
              'or start Stellarator in that folder.',
            ],
            rows: [
              { id: 'yes', label: 'Go on here', detail: remembered },
              { id: 'leave', label: 'Leave', detail: '' },
            ],
          }
        : {
            kind: 'trust',
            title: `Do you trust this folder?   ${where}`,
            body: [
              'Stellarator reads AGENTS.md and the files here, and the agent acts on what they say.',
            ],
            rows: [
              { id: 'yes', label: 'Yes, I trust it', detail: remembered },
              { id: 'no', label: 'No', detail: 'open it in Ask, without its instruction files' },
            ],
          }
      return new Promise<void>((done) => {
        ctx.picker(
          question,
          async (id) => {
            try {
              // Leave writes nothing: the question comes again at the next start here.
              if (id === 'leave') {
                ctx.quit().catch((error: unknown) => notice('warn', messageOf(error)))
                return
              }
              const value = id === 'yes'
              await trust.set(value)
              trustAnswer = value
              set({ folder: { ...state.folder, trusted: value } })
              startMode(true)
            } finally {
              done()
            }
          },
          // esc is no answer: nothing is written, and the folder is not trusted for this run.
          () => {
            startMode(true)
            done()
          },
        )
      })
    },
    expandStep() {
      // With a card showing, all of it: the card may have had to cut its title, its rows or its sources.
      if (state.card) {
        const { title, sources } = state.card
        const rule = state.card.rule ? [`Held by ${state.card.rule}`] : []
        const read = sources.length > 0 ? [`after reading: ${sources.join(', ')}`] : []
        notice(
          'info',
          `The whole card:\n${[...rule, title, ...cardRows(state.card), ...read].join('\n')}`,
        )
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
    wallOverCard() {
      if (!state.card) return
      const { picker } = state
      // The wall was open when the card came: it comes back over it.
      if (picker?.screen === 'wall' && !picker.busy)
        set({ picker: { ...picker, over: state.cardSeq } })
      else if (picker) notice('info', 'A list is open under this card: answer the card first.')
      else {
        walled = state.cardSeq
        const opening: Picker = {
          kind: 'sandbox',
          screen: 'wall',
          title: '',
          rows: [],
          over: walled,
        }
        track(keepOver(opening, () => runCommand(ctx, '/wall', '')))
      }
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
      if (state.busy || state.race || sides.size > 0) interrupt()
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
        goodbye = await laps.close()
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
        ...goodbye,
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
  /** `CommandContext.send` for a command from `origin`. */
  const sendFrom = (
    text: Parameters<CommandContext['send']>[0],
    o: Parameters<CommandContext['send']>[1],
    origin: Origin,
  ) => {
    const readOnly = o?.readOnly === true
    if (typeof text === 'string') return message(text, [], origin, readOnly, o?.typed ?? text)
    if (leaving) return
    if (state.busy) {
      track(
        text().then((made) => {
          if (made !== null) message(made, [], origin, readOnly, o?.typed ?? made)
        }),
      )
    } else {
      start(async (signal) => {
        const made = await text()
        return made === null || turn(made, [], signal, origin, readOnly, o?.typed ?? made)
      })
    }
  }
  const ctx: CommandContext = {
    origin: 'local',
    ...(o.local && { local: true as const }),
    confirm: (card) => confirm(card, 'local'),
    piped: o.piped === true,
    setMode,
    pickMode: (to) => pickMode(to, 'local'),
    trustFolder: (value) => trustFolder(value, 'local'),
    allow: () => allow('local'),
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
    sendFor: (m) => sendNow(m, urlFor(m)),
    urlFor,
    accountModels: async () => {
      const list = o.accountModels ? await o.accountModels() : []
      if (list) noteWindows(list)
      return list
    },
    contextLength: () => windowOf(),
    ...(o.agents && { agents: agentsNow }),
    gatesChanged: () => void containmentOf(session).then(refreshGates),
    turnsChanged: () => {
      // What Auto refused in a turn taken back is not in the conversation any more.
      endAllowing()
      refusals = []
      set({ planAt: null })
      laps.reload()
      return refreshTurns()
    },
    plain: o.plain ?? false,
    scheme: () => o.scheme?.() ?? 'night',
    picker(picker, handler, closed, moved) {
      onPick = handler
      onClose = closed ?? null
      onMove = moved ?? null
      // Every list `/wall` goes on to stands over the card it was opened over, for as long as that card waits.
      const over =
        picker.screen === 'wall' && state.card && walled === state.cardSeq ? { over: walled } : {}
      set({ picker: scrub({ ...picker, ...over }) as Picker })
    },
    ...(o.account && { account: o.account }),
    ...(o.routes && { routes: o.routes }),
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
      endAllowing()
      refusals = []
      set({
        header: {
          ...state.header,
          model,
          shell: join(next.dir, 'shell'),
          session: next.id,
          local: next.meta.local,
        },
        status: { ...state.status, model, effort: next.meta.effort, plan: next.meta.plan === true },
        planAt: null,
      })
      void refreshTurns()
      refreshCost(true)
      lastFunding = undefined
      void refreshBalance()
      void loadWindow()
      notice('ok', note)
      if (again) replay()
      // Opened now, so a turn on it does not wait for it; the one before stays open for its jobs.
      if (o.contain) sandboxOf(next)
      laps.reload(true)
      await retire(was.dir)
    },
    containment: () => containmentOf(session),
    jobs() {
      countJobs()
      return left.flatMap(({ over: at, ...job }, i) => {
        const id = String(i)
        if (at === undefined) return [{ ...job, id }]
        if (job.dir !== session.dir) return []
        const { code, signal } = job.done ?? { code: null, signal: null }
        const how = job.stopped ? 'stopped' : code === null ? `ended by ${signal}` : `exit ${code}`
        return [{ ...job, id, over: { at, how } }]
      })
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
      job.stopped = true
      await stopLeft(job, () => lives(job))
      // Its end is told by an event, which may come after the group is seen gone: it is not counted meanwhile.
      if (!lives(job)) job.done ??= { code: null, signal: null }
      countJobs()
      return true
    },
    send: (text, o) => sendFrom(text, o, 'local'),
    compact: (focus) => start((signal) => compactNow(focus, signal)),
    race: (args) => laps.race(args),
    side: (question) => track(side(question)),
    copy: (text) => copyText(text, { project: o.cwd, ...(o.write && { write: o.write }) }),
    osc52: Boolean(o.write) && canOsc52(process.env),
    quit: () => store.quit(),
  }

  // ---- the Section ----
  const laps = createSection({
    ctx,
    start,
    track,
    commands,
    command: (name) => track(runCommand(ctx, name, '')),
    async choose({ title, details, choices }, signal) {
      chosen = null
      await ask(
        {
          id: `confirm-${++confirms}`,
          kind: 'confirm',
          title,
          details,
          sources: [],
          options: ['once', 'no'],
          keys: [...choices.map((c) => `${c.key} ${c.words}`), 'tab answer in words'].join(' · '),
          choices: choices.map((c) => c.key),
          piped: '',
        },
        signal,
      )
      return chosen
    },
    stop(then) {
      interrupt(false)
      const stopped = work
      if (then) track(stopped.then(then))
    },
    hold(text) {
      held += text
    },
    unhold(text) {
      held = held.replace(text, () => '')
    },
    spent(model, u) {
      sideUsd += u.cost ?? 0
      const was = state.status.costUsd
      const costUsd = was === null || u.cost === undefined ? null : was + u.cost
      set({ status: { ...state.status, costUsd } })
      return session.event({ type: 'model_call', side: true, race: model, ...u })
    },
    raceEnded: lineAnswersOff,
    crossed: (crossings, step) => logCrossings(crossings, mask(step)),
    asker,
    async contain(dir, cwd) {
      if (state.status.full || !o.contain) return null
      return o.contain(dir, cwd)
    },
    hosts: () => state.gates,
  })

  /** The context a command from `origin` runs with: what it sends and asks carries where it came from. */
  const contextFrom = (origin: Origin): CommandContext => ({
    ...ctx,
    origin,
    send: (text, so) => sendFrom(text, so, origin),
    confirm: (card) => confirm(card, origin),
    ...(origin === 'remote' && {
      race: async () => notice('info', '/race runs in the Section, at this terminal.'),
    }),
    pickMode: (to) => pickMode(to, origin),
    trustFolder: (value) => trustFolder(value, origin),
    allow: () => allow(origin),
  })

  refreshCost(true)
  void refreshTurns()
  void refreshBalance()
  void loadWindow()
  replay()
  startMode()
  // The folders --add-dir named, in order: each said as /add-dir says it.
  if (o.addDirs?.length) {
    const from = contextFrom('local')
    track(
      o.addDirs.reduce<Promise<void>>(
        (done, dir) => done.then(() => runCommand(from, '/add-dir', dir)),
        Promise.resolve(),
      ),
    )
  }
  return store
}
