import { chmod, readFile, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { readConfig, SETUP, writeConfig } from '../config.js'
import { estimateTokens, outputCallId } from '../engine/index.js'
import { PolytropeError } from '../polytrope/api.js'
import { CANCELLED, TOKEN_REACH } from '../polytrope/commands.js'
import { instructionFiles, projectInstructions, systemPrompt } from '../prompt.js'
import { heldOf as held, keepKey, removeKey, savedIn } from '../providers/keep.js'
import {
  defaultModel,
  GATEWAY_MODEL,
  KNOWN_MODELS,
  priceOf,
  reportsCost,
  shortModel,
} from '../providers/prices.js'
import {
  addressProblem,
  envRoutes,
  keyLine,
  ROUTES,
  type Route,
  routeOf,
  storeId,
} from '../providers/routes.js'
import { compactAt, costText, tokens, usageText } from '../run.js'
import { AddRefused } from '../safety/containment.js'
import type { Mode } from '../safety/mode.js'
import { tilde } from '../safety/sandbox.js'
import { exportSession } from '../session/export.js'
import type { Remembered } from '../session/permissions.js'
import {
  forkSession,
  listSessions,
  openSession,
  projectDir,
  type Session,
} from '../session/session.js'
import { firstLine, runningJobs } from '../tools/shell.js'
import { OSC52_MAX } from './clipboard.js'
import { diffLines, diffStat, hunks, marked } from './diff.js'
import { type Check, doctorText } from './doctor.js'
import { FENCE, isClose } from './markdown.js'
import { reviewPrompt } from './review.js'
import {
  type Account,
  bareModel,
  type CommandContext,
  fullNow,
  type Item,
  type NoticeTone,
  type Picture,
  shellWord,
  type Theme,
} from './store.js'
import { truncate } from './text.js'

/** The palette's rows. */
export const COMMANDS: { name: string; summary: string; args?: string }[] = [
  {
    name: '/model',
    args: '[route/model]',
    summary: 'Switch the model, or pick one from a list',
  },
  {
    name: '/effort',
    args: '[low|medium|high|xhigh|max|default]',
    summary: 'How hard the model thinks, from the next turn',
  },
  { name: '/resume', summary: 'Go on with another session of this folder' },
  { name: '/clear', summary: 'Start a new session here; this one is kept for /resume' },
  {
    name: '/rename',
    args: '<name>',
    summary: 'Name this session, to find it in /resume and --resume',
  },
  { name: '/diff', summary: 'What this session changed: pick a file to see its diff' },
  {
    name: '/rewind',
    summary: 'Put the conversation and the files back to before a turn, or undo the last rewind',
  },
  { name: '/fork', summary: 'Go on in a new session, from here or from before a turn' },
  {
    name: '/btw',
    args: '<question>',
    summary: 'Ask aside, even while the agent works; the answer is not kept in the conversation',
  },
  {
    name: '/compact',
    args: '[what to keep]',
    summary: 'Summarize the conversation now to free context; /rewind undoes it',
  },
  {
    name: '/budget',
    args: '[dollars|off]',
    summary: 'Set or clear the most this session may spend',
  },
  { name: '/cost', summary: "This session's turns, tokens and cost" },
  { name: '/export', summary: 'Write this session to a file, keys redacted' },
  {
    name: '/copy',
    args: '[n]',
    summary: 'Copy the last reply, or one of its code blocks; /copy 2 the reply before',
  },
  {
    name: '/status',
    summary: 'The session, model, sandbox and instruction files, and what fills the context',
  },
  {
    name: '/permissions',
    args: '[ask|auto|full]',
    summary: 'What is allowed here, and the mode',
  },
  { name: '/sandbox', summary: 'Another name for /permissions' },
  {
    name: '/add-dir',
    args: '<folder>',
    summary: 'Let commands and edits work in another folder',
  },
  {
    name: '/jobs',
    summary: 'The jobs the agent left running: show the last lines of one, or stop it',
  },
  {
    name: '/login',
    summary: 'Every way to run models: sign in, add, replace or remove a key',
  },
  {
    name: '/logout',
    args: '[route]',
    summary: 'Sign this device out of Polytrope, or remove the key of one route',
  },
  {
    name: '/agents',
    summary: 'Your hosted Polytrope agents: enter puts @name in the input, to send one a message',
  },
  { name: '/init', summary: 'Ask the agent to write AGENTS.md for this project' },
  {
    name: '/review',
    args: '[branch]',
    summary:
      'Ask the agent to review uncommitted changes, or this branch against another, in plan mode',
  },
  {
    name: '/plan',
    summary:
      'Plan mode on or off: the agent investigates and proposes, and the sandbox keeps it from changing a file',
  },
  {
    name: '/doctor',
    summary: 'Check the sandbox, the key, the address, git, the clipboard and the terminal',
  },
  {
    name: '/config',
    summary: 'Settings: the ways to run models, the model, the theme, the spinner',
  },
  { name: '/theme', args: '[night|day|auto]', summary: 'Choose the colours' },
  { name: '/help', summary: 'The commands and the keys' },
  { name: '/exit', summary: 'Leave; the session is kept' },
]

/** How /permissions names each kind of remembered answer, in the order it lists them. */
const REMEMBERED: Record<keyof Remembered, string> = {
  folders: 'folder',
  commands: 'command',
  hosts: 'network',
  writes: 'write',
  reads: 'read',
}

/** Every key of the interface: /help lists them, and so does ? on an empty input. */
export const KEYS = [
  'enter sends; while the agent works it queues the message, and enter on an empty line turns the whole queue into steers, in order (a message with a picture waits for the next turn)',
  '↑ on an empty input while messages are queued takes them all back into the input, steers and pictures too, to edit or drop',
  'alt+enter, ctrl+j or \\ then enter starts a new line; so does shift+enter in a terminal that speaks the kitty keyboard protocol',
  'esc stops the agent and any /btw being answered, asking its commands to end; ctrl+c again while it stops kills them; esc twice, when it is idle, opens /rewind on keeping everything as it is',
  'ctrl+c stops the agent, or clears the input; twice leaves; ctrl+d leaves',
  '↑ and ↓ on the first or last line go through what you sent before; the same message sent twice in a row is kept once',
  'ctrl+r lists what you sent before that matches the input, newest first; ctrl+r again or ↑ and ↓ move, enter or tab puts the one chosen in the input, esc leaves the input as it was',
  'alt+p opens /model over what you are typing, which stays in the input',
  'ctrl+a and ctrl+e go to the start and end of the line; alt+b and alt+f a word back and on; ctrl+l draws the screen again',
  '? on an empty input shows these keys; ? or esc closes them',
  'a card ignores y, a, n and tab for a moment after it appears, so typing does not answer it',
  'tab on a card opens a line to say what to do instead: enter refuses with it and the agent reads it next; esc goes back to the card (plain mode: n and the words)',
  'ctrl+o lists every step and thought, newest first; type to filter, enter prints the one picked whole (a long output its first and last 100 rows); with a card showing, the whole card',
  'a long paste or a picture shows as one stand-in, which edits as one unit',
  'ctrl+_ undoes the last edit; ctrl+k, ctrl+u and ctrl+w cut, and ctrl+y puts back what they cut',
  'after esc or ctrl+c clears the input, ↑ on the empty input brings it back',
  'ctrl+g opens the input in $VISUAL, else $EDITOR, else vi, with long pastes written out whole; what you save becomes the input',
  'ctrl+z, while the agent is idle, stops the interface and hands the terminal to the shell; fg brings it back drawn again, and commands it started go on running (not on Windows)',
  'ctrl+v pastes a picture; @ finds a file, which goes with the message as read gives it; !command runs a command yourself, and its output goes to the agent with your next message; !!command keeps it from the agent',
  'while a step or a !command runs, its last 5 lines show under it',
  "a hosted agent's card: y approves, n denies; esc stops following, deciding nothing",
  'shift+tab switches between Ask and Auto, not while a card or a list is open: in Auto nothing asks, new sites are reached and .env files are read, and what would leave the sandbox is refused and shown',
]

const INIT_PROMPT =
  'Read this project and write a short AGENTS.md at its root for a coding agent working here: ' +
  'the commands to build, test and lint, how the code is laid out, and the conventions it follows. ' +
  'If there is an AGENTS.md already, improve it rather than replace what is right in it.'

/** A git branch, or anything git accepts in its place, that cannot be read as an option. */
const BRANCH = /^[\w.][\w./-]*$/

const THEMES: { id: Theme; detail: string }[] = [
  { id: 'night', detail: 'light text on a dark background' },
  { id: 'day', detail: 'dark text on a light background' },
  { id: 'auto', detail: "follows the terminal's background" },
]

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** `3 min ago`, `2 h ago`, `4 days ago`. */
function ago(ms: number): string {
  const minutes = Math.floor(ms / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} h ago`
  const days = Math.floor(hours / 24)
  return `${days} ${days === 1 ? 'day' : 'days'} ago`
}

export const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Names, the first ten of them: a rewind can touch hundreds. */
const names = (paths: string[]) =>
  paths.length <= 10
    ? paths.join(', ')
    : `${paths.slice(0, 10).join(', ')} and ${paths.length - 10} more`

/** Why a rewind left a file, where it is more than the generic reason. */
const WHY = {
  mode: "its mode changed after the agent's write",
  part: 'written in part when the write failed; its kept copy holds the bytes to put back',
}

/** The files a rewind left, each with why when it is more than the generic reason. */
const leftNames = (changed: string[], why: Record<string, keyof typeof WHY>) =>
  names(changed.map((name) => (why[name] ? `${name} (${WHY[why[name]]})` : name)))

/** A budget cannot hold on a model that reports no cost, so moving to one turns it off. */
function keepBudgetPossible(ctx: CommandContext): void {
  const model = ctx.model()
  if (ctx.budget() === undefined || reportsCost(model, ctx.urlFor(model))) return
  ctx.setBudget(undefined)
  ctx.notice('warn', `${model} reports no cost, so the budget is off.`)
}

/** How many of a job's last lines /jobs shows. */
const JOB_LINES = 40

/** How long ago, roughly: `12 s`, `4 min`, `2 h`. */
const age = (ms: number) => {
  const s = Math.max(0, Math.floor(ms / 1000))
  return s < 60 ? `${s} s` : s < 3600 ? `${Math.floor(s / 60)} min` : `${Math.floor(s / 3600)} h`
}

/** Why /login and /logout have no account to reach. */
const NOT_HERE =
  "Signing in to Polytrope is not available here: in the demo, or under an agent's command."

/** Why /logout <route> has no keys to reach. */
const NO_KEYS = "Keys are not kept here: in the demo, or under an agent's command."

/** The first line of what was typed into a field, trimmed. */
const typedLine = (text: string) => text.split(/\r\n?|\n/)[0]?.trim() ?? ''

/** The CLI's lines (each ends in a newline) as notices, in `tone`. */
function sayAll(ctx: CommandContext, text: string, tone: NoticeTone): void {
  for (const line of text.split('\n')) if (line.trim()) ctx.notice(tone, line)
}

/**
 * Asks for an API key and keeps it: the provider, for Another address its address, then the key in a
 * field that shows only dots. The key is tried with one request to its own address before it is kept,
 * and is in no line, item or history entry. `route` starts at that route's own first screen.
 */
export async function addKey(
  ctx: CommandContext,
  o: { route?: Route; back(): void; done(route: Route, models: string[]): void },
): Promise<void> {
  const routes = ctx.routes
  if (!routes) return o.back()
  const say = (text: string) => ctx.notice('info', text)

  const store = (route: Route, url: string | undefined, typed: string) =>
    keepKey(route, url, typedLine(typed), {
      ...routes,
      home: ctx.home,
      fetch: routes.fetch,
      note: routes.note,
      remedy: `run /logout ${route.id} to remove it before the next turn.`,
    })

  const providers = () =>
    ctx.picker(
      {
        kind: 'provider',
        title: 'An API key: which provider?',
        rows: ROUTES.filter((r) => r.kind === 'key').map((r) => ({
          id: r.id,
          label: r.label,
          detail: r.detail,
        })),
      },
      async (id) => begin(ROUTES.find((r) => r.id === id) as Route),
      o.back,
    )
  const up = o.route ? o.back : providers

  const address = (route: Route) =>
    ctx.picker(
      {
        kind: 'address',
        title: 'Another address: type its address · enter goes on · esc goes back',
        input: 'plain',
        rows: [],
      },
      async (_id, typed) => {
        const url = typedLine(typed ?? '')
        const why = addressProblem(url)
        if (!why) return key(route, url)
        say(`▲ That is not an address a key can be sent to: ${why}.`)
        address(route)
      },
      up,
    )

  const key = (route: Route, url?: string) => {
    const host = url ? new URL(url).host : route.label
    const kept = routes.keychain
      ? 'the system keychain.'
      : '~/.stellarator/auth, readable only by you.'
    ctx.picker(
      {
        kind: 'key',
        title: url
          ? `Paste the key for ${host} · enter saves · esc goes back`
          : `Paste your ${route.label} key · enter saves · esc goes back`,
        input: 'masked',
        foot: [
          `It is checked with one free request, then kept in ${kept}`,
          'It is never shown again, never sent to the model, and never given to a command.',
        ],
        rows: [],
      },
      async (_id, typed) => {
        const result = await store(route, url, typed ?? '')
        if (typeof result === 'object' && 'stuck' in result) return say(result.stuck)
        say(keyLine(host, result, true))
        if (typeof result === 'object' && 'saved' in result)
          return o.done(route, result.models ?? [])
        key(route, url)
      },
      () => (url ? address(route) : up()),
    )
  }

  const begin = (route: Route) => {
    if (ctx.plain) {
      const more = route.id === 'openai-chat' ? ' <address>' : ''
      say(
        `A key cannot be typed here, where it would show. Run: stellarator login key ${route.id}${more}`,
      )
      return o.back()
    }
    if (route.id === 'openai-chat') address(route)
    else key(route)
  }

  if (o.route) begin(o.route)
  else providers()
}

/**
 * Signs in to Polytrope as `stellarator login` does; true when signed in at its end. The code shows only in the picker's title, so it
 * reaches no item, history line or session file; esc (the picker closed unpicked) cancels at once.
 */
async function signInHere(ctx: CommandContext, account: Account): Promise<boolean> {
  // One cancel covers the whole sign-in: the list shows from the start, before the code is asked
  // for, so esc or leaving ends it at any point and nothing is saved.
  const stop = new AbortController()
  const cancel = async () => stop.abort()
  const titles = ['Signing in to Polytrope · esc cancels']
  ctx.picker(
    {
      kind: 'login',
      title: titles[0] as string,
      rows: [{ id: 'cancel', label: 'Cancel', detail: 'getting a code…' }],
    },
    cancel,
    cancel,
  )
  let said = ''
  let signed = false
  try {
    const exit = await account.login({
      signal: stop.signal,
      say: (text) => {
        said += text
      },
      // The code leads the title, which is cut to one line: a narrow terminal still shows it whole.
      onCode: (c) => {
        const title = `Code ${c.userCode}: enter it in Polytrope · esc cancels`
        titles.push(title)
        const minutes = Math.round(c.expiresIn / 60)
        ctx.picker(
          {
            kind: 'login',
            title,
            rows: [
              {
                id: 'cancel',
                label: 'Cancel',
                detail: `open ${c.verificationUri} · the code expires in ${minutes} minutes`,
              },
            ],
          },
          cancel,
          cancel,
        )
      },
    })
    signed = exit === 0
    if (!signed) sayAll(ctx, said, 'needsYou')
    else {
      // The sandbox note is a caution, not a success.
      for (const line of said.split('\n'))
        if (line.trim()) ctx.notice(line === TOKEN_REACH ? 'info' : 'ok', line)
    }
  } catch (error) {
    if (stop.signal.aborted) ctx.notice('info', CANCELLED)
    else {
      sayAll(ctx, said, 'info')
      ctx.notice('needsYou', messageOf(error).replace(/\s*\n\s*/g, ' '))
    }
  } finally {
    // The code goes from the screen once it is used, or no longer can be.
    const shown = ctx.state().picker
    if (shown?.kind === 'login' && titles.includes(shown.title)) ctx.set({ picker: null })
    ctx.refreshBalance()
  }
  // Signed in, a model that cannot run (no key for it) moves to one that can.
  if (!signed) return false
  try {
    await ctx.sendFor(ctx.model())
  } catch {
    await switchModel(ctx, GATEWAY_MODEL)
  }
  return true
}

/** /doctor's checks for the model in use. */
async function doctorList(
  ctx: CommandContext,
  doctor: NonNullable<CommandContext['doctor']>,
): Promise<Check[]> {
  // In Full access no command has the sandbox, whatever it could do.
  const containment =
    ctx.state().header.sandbox === 'off' || fullNow(ctx.state()) ? null : await ctx.containment()
  const model = ctx.model()
  return doctor({
    model,
    baseUrl: ctx.urlFor(model),
    sandbox: containment ? containment.sandbox : 'off',
    sessions: dirname(ctx.session().dir),
  })
}

/** One check as a notice. */
const say = (ctx: CommandContext, check: Check) =>
  ctx.notice(check.ok ? 'ok' : 'warn', doctorText([check]))

/** True when nothing runs; else says why `name` waits. */
function idle(ctx: CommandContext, name: string): boolean {
  if (!ctx.state().busy) return true
  ctx.notice(
    'warn',
    `${name} cannot run while the agent works. Press esc to stop it, then try again.`,
  )
  return false
}

async function switchModel(ctx: CommandContext, model: string): Promise<boolean> {
  try {
    await ctx.sendFor(model)
  } catch (error) {
    ctx.notice('needsYou', messageOf(error))
    return false
  }
  await ctx.setModel(model)
  ctx.notice('ok', `Now using ${model}.`)
  keepBudgetPossible(ctx)
  return true
}

/** A pick by the person: the model is used now, and remembered as `config.model` and on its route. */
async function chooseModel(ctx: CommandContext, model: string): Promise<boolean> {
  if (!(await switchModel(ctx, model))) return false
  const route = routeOf(model)
  // Not the demo's, and not an agent's command's.
  if (!route || !ctx.routes) return true
  try {
    await writeConfig(ctx.home, { model, routes: { [route.id]: { model: bareModel(model) } } })
  } catch (error) {
    ctx.notice('warn', `The choice could not be remembered: ${messageOf(error)}`)
  }
  return true
}

/** What `route` holds here: a key, `'unreadable'`, or null when it is not set up. */
const heldOf = (ctx: CommandContext, routes: NonNullable<CommandContext['routes']>, route: Route) =>
  held({ ...routes, home: ctx.home }, route)

/** Takes the stored key of `route` out, then its address from config.json. */
async function logoutRoute(ctx: CommandContext, route: Route): Promise<void> {
  const routes = ctx.routes
  if (!routes) return ctx.notice('info', NO_KEYS)
  const { tone, text } = await removeKey(route, { ...routes, home: ctx.home })
  ctx.notice(tone, text)
}

function showBudget(ctx: CommandContext): void {
  const usage = ctx.usage()
  const spent = usage.known ? costText(usage.usd) : 'an unknown amount'
  const cap = ctx.budget()
  ctx.notice(
    'info',
    cap === undefined
      ? `No budget is set; ${spent} is spent. Set one with /budget <dollars>.`
      : `The budget is $${cap.toFixed(2)}; ${spent} is spent.`,
  )
}

async function setTheme(ctx: CommandContext, theme: Theme): Promise<void> {
  try {
    await writeConfig(ctx.home, { theme })
  } finally {
    // The theme holds for this run even when it could not be saved.
    ctx.set({ theme })
  }
}

/** Moves to a session the person picked; one another process holds is a notice and no change. */
async function resume(ctx: CommandContext, id: string): Promise<void> {
  if (!idle(ctx, '/resume')) return
  let next: Session
  try {
    next = await openSession({
      home: ctx.home,
      cwd: ctx.cwd,
      resume: id,
      ...(ctx.local && { local: true as const }),
    })
  } catch (error) {
    ctx.notice('warn', messageOf(error))
    return
  }
  await ctx.switchTo(next, `Resumed session ${id}.`, true)
  keepBudgetPossible(ctx)
}

/** The most a name given by /rename holds. */
const NAME_MAX = 80

async function rename(ctx: CommandContext, args: string): Promise<void> {
  // One line, its spaces as one: what the picker, /status and the farewell can show.
  const name = args.replace(/\s+/g, ' ').trim()
  if (!name) {
    ctx.notice('info', '/rename takes a name of one line, such as /rename checkout fix.')
    return
  }
  if (name.length > NAME_MAX) {
    ctx.notice('info', `/rename takes a name of at most ${NAME_MAX} characters.`)
    return
  }
  // Neither `--resume -x` nor `stellarator resume -x` could give it back: both read it as a flag.
  if (name.startsWith('-')) {
    ctx.notice(
      'info',
      '/rename takes a name that does not start with "-": stellarator --resume would read it as a flag.',
    )
    return
  }
  if (name === 'last') {
    ctx.notice('info', '"last" stands for the last session; choose another name.')
    return
  }
  const session = ctx.session()
  // --resume looks for an id first, then a name that only one session has.
  const other = (await listSessions({ home: ctx.home, cwd: ctx.cwd })).find(
    (s) => s.id !== session.id && (s.id === name || s.name === name),
  )
  if (other) {
    ctx.notice('info', `"${name}" already names session ${other.id}.`)
    return
  }
  await session.setName(name)
  ctx.notice(
    'ok',
    `Named this session "${name}"; resume it with: stellarator --resume ${shellWord(name)}`,
  )
}

/** A fresh session in place, with the model, effort and address of this one; this one stays to resume. */
async function clear(ctx: CommandContext): Promise<void> {
  if (!idle(ctx, '/clear')) return
  const { model, effort, baseUrl, plan } = ctx.session().meta
  const next = await openSession({
    home: ctx.home,
    cwd: ctx.cwd,
    ...(ctx.local && { local: true as const }),
  })
  try {
    if (model) await next.setModel(model, { effort, baseUrl })
    // Plan mode stays on: the person turned it on for the work in this folder, which a new
    // conversation goes on with; /plan leaves it.
    if (plan) await next.setPlan(true)
  } catch (error) {
    await next.close()
    ctx.notice('warn', messageOf(error))
    return
  }
  await ctx.switchTo(next, 'New session. The last one is kept: /resume.', false)
}

/** How a !command run before a message starts in what was sent; its end is `(exit n)` or `(stopped)`. */
const HELD = 'I ran this myself:\n'
const HELD_END = /\((exit -?\d+|stopped)\)$/
const STAND = /\[image \d+: ([^\]\n]+?)(?: #\d+)?\]/g

/**
 * The person's whole message from what was sent, with its pictures, when it is the one whose
 * first line the turn kept (`first`): the turn keeps only that line, and a conversation compacted
 * since may no longer hold the message. The !commands sent ahead of it are taken off, and each
 * picture finds its stand-in again by order, so the input shows it as it was.
 */
function promptOf(message: unknown, first: string): { text: string; images: Picture[] } | null {
  const { role, content } = (message ?? {}) as { role?: unknown; content?: unknown }
  if (role !== 'user') return null
  const parts: { type?: string; text?: unknown; imageUrl?: unknown }[] =
    typeof content === 'string'
      ? [{ type: 'input_text', text: content }]
      : Array.isArray(content)
        ? content
        : []
  const said = parts.map((p) => (typeof p.text === 'string' ? p.text : '')).join('')
  const starts = (text: string) => (text.split('\n')[0] ?? '').slice(0, 200) === first
  let text: string | null = starts(said) ? said : null
  if (said.startsWith(HELD)) {
    // The output of a command can hold anything: the first place where a held block ends and the
    // turn's first line begins is taken.
    for (
      let at = said.indexOf('\n\n');
      at >= 0 && text === null;
      at = said.indexOf('\n\n', at + 1)
    ) {
      const rest = said.slice(at + 2)
      if (HELD_END.test(said.slice(0, at)) && starts(rest)) text = rest
    }
  }
  if (text === null) return null
  const names = [...text.matchAll(STAND)]
  const images = parts.flatMap((p) => {
    const url =
      typeof p.imageUrl === 'string' ? /^data:([^;,]+);base64,(.*)$/s.exec(p.imageUrl) : null
    if (p.type !== 'input_image' || !url) return []
    const stand = names.shift()
    return [
      {
        path: stand?.[1] ?? 'image',
        mediaType: url[1] ?? '',
        base64: url[2] ?? '',
        ...(stand && { stand: stand[0] }),
      },
    ]
  })
  return { text, images }
}

/** Rewinds to before turn `n` and says what was put back, what was left and why. */
async function rewindTo(ctx: CommandContext, n: number): Promise<void> {
  const was = ctx.session().state.messages
  const { restored, yours, between, changed, why, copies, unrestorable, partial, skipped, prompt } =
    await ctx.session().rewind(n)
  const now = ctx.session().state.messages
  // The message that began the turn follows what the turn began with.
  const whole = Array.isArray(was) && Array.isArray(now) ? promptOf(was[now.length], prompt) : null
  const parts = [`Rewound to before: ${prompt}.`]
  if (restored.length > 0) {
    parts.push(`Restored ${count(restored.length, 'file')}: ${names(restored)}.`)
  } else if (changed.length === 0) {
    parts.push('No file needed restoring.')
  }
  if (yours.length > 0) {
    parts.push(`Put back as you last left them, not as before the turn: ${names(yours)}.`)
  }
  if (between.length > 0) {
    parts.push(
      `Put back as it was before the agent's later edit, not as before the turn: ${names(between)}.`,
    )
  }
  if (changed.length > 0) {
    parts.push(
      `Left as they are, changed after the agent's last edit (by you or a command) or not writable: ${leftNames(changed, why)}.`,
    )
  }
  if (copies.length > 0) {
    parts.push(
      `Their earlier bytes are kept, oldest first: ${names(copies.map((c) => `${c.name} in ${c.copy}`))}.`,
    )
  }
  if (unrestorable.length > 0) {
    parts.push(
      `Changed by commands and not restored: ${names(unrestorable)}. A file a command deleted is not listed.`,
    )
  }
  if (skipped.length > 0) {
    parts.push(
      `Not searched for changes by commands, as build folders by their name (git could not tell): ${names(skipped)}.`,
    )
  }
  if (partial)
    parts.push('The search for files changed by commands stopped early, so there may be more.')
  const warn = changed.length > 0 || unrestorable.length > 0 || partial
  ctx.notice(warn ? 'warn' : 'ok', parts.join(' '))
  // The last call measured the conversation as it was: unknown until the next call.
  ctx.set({
    draft: whole?.text ?? prompt,
    draftImages: whole?.images ?? [],
    rewound: true,
    stopped: false,
    status: { ...ctx.state().status, contextPct: null },
  })
}

/** Undoes the last rewind, saying first what it will leave; then what it put back and what it left. */
async function undoRewind(ctx: CommandContext): Promise<void> {
  const { changed, why } = await ctx.session().undoRewind({ preview: true })
  if (changed.length === 0) return undone(ctx)
  ctx.notice(
    'warn',
    `${count(changed.length, 'file')} changed since the rewind and will not be put back: ${leftNames(changed, why)}.`,
  )
  ctx.picker(
    {
      kind: 'rewind',
      title: 'Undo the rewind anyway?',
      rows: [
        { id: 'go', label: 'Undo it', detail: 'puts back the conversation and the other files' },
        { id: 'cancel', label: 'Cancel', detail: 'nothing changes' },
      ],
    },
    async (choice) => {
      if (choice === 'go' && idle(ctx, '/rewind')) await undone(ctx)
    },
  )
}

async function undone(ctx: CommandContext): Promise<void> {
  const { restored, changed, why, copies, prompt, unrestorable } = await ctx.session().undoRewind()
  const parts = [`Undid the rewind to before: ${prompt}.`]
  if (restored.length > 0) {
    parts.push(`Restored ${count(restored.length, 'file')}: ${names(restored)}.`)
  }
  if (changed.length > 0) {
    parts.push(`Left as they are, changed since the rewind: ${leftNames(changed, why)}.`)
  }
  if (copies.length > 0) {
    parts.push(
      `The bytes the rewind took from them are kept: ${names(copies.map((c) => `${c.name} in ${c.copy}`))}.`,
    )
  }
  if (unrestorable.length > 0) {
    parts.push(
      `Changed by commands, and touched by neither the rewind nor this: ${names(unrestorable)}.`,
    )
  }
  parts.push('If the input still holds the prompt, esc clears it.')
  ctx.notice(changed.length > 0 ? 'warn' : 'ok', parts.join(' '))
  // The conversation is longer than the last call measured: unknown until the next call.
  ctx.set({ status: { ...ctx.state().status, contextPct: null } })
}

/** The replies so far as their Markdown source, newest first: the text after each message. */
function replies(items: Item[]): string[] {
  const found: string[][] = []
  let open = false
  for (const item of items) {
    if (item.kind === 'user') open = false
    if (item.kind !== 'text') continue
    if (!open) found.push([])
    open = true
    found.at(-1)?.push(item.markdown)
  }
  return found.map((blocks) => blocks.join('\n\n')).reverse()
}

/** The fenced code blocks of `markdown`, each as its lines between the fences. */
function codeBlocks(markdown: string): { lang: string; lines: string[] }[] {
  const lines = markdown.split('\n')
  const blocks: { lang: string; lines: string[] }[] = []
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE.exec(lines[i] ?? '')
    if (!open) continue
    const mark = open[1] ?? '```'
    const body: string[] = []
    for (i++; i < lines.length && !isClose(lines[i] ?? '', mark); i++) body.push(lines[i] ?? '')
    blocks.push({ lang: open[2] ?? '', lines: body })
  }
  return blocks
}

const firstWords = (text: string) =>
  text
    .split('\n')
    .find((line) => line.trim())
    ?.trim() ?? ''

/**
 * Puts `text` on the clipboard and says how. Where none can be reached it goes to a file in the
 * session's folder, only the person's to read: what is copied is already masked, as every item is.
 * A reply is masked but not made inert, so its control characters are taken out first: an escape
 * in it could end a bracketed paste in a terminal that does not clean pastes, and run what follows.
 */
async function copyOut(ctx: CommandContext, raw: string, what: string): Promise<void> {
  const text = raw.replace(/\r\n/g, '\n').replace(/[^\P{Cc}\t\n]/gu, '')
  const how = await ctx.copy(text)
  const sized = `${what} (${count(text.split('\n').length, 'line')})`
  if (how === 'OSC 52') {
    ctx.notice(
      'ok',
      process.env.TMUX
        ? `Sent ${sized} to the terminal's clipboard (inside tmux this needs allow-passthrough on).`
        : `Sent ${sized} to the terminal's clipboard; a terminal that does not take OSC 52 leaves it as it was.`,
    )
    return
  }
  if (how) {
    ctx.notice('ok', `Copied ${sized} with ${how}.`)
    return
  }
  const file = join(ctx.session().dir, 'copy.md')
  await writeFile(file, text, { mode: 0o600 })
  await chmod(file, 0o600)
  // Size is why only where OSC 52 was the way; plain mode never sends it, so it says no clipboard.
  ctx.notice(
    'warn',
    ctx.osc52 && Buffer.byteLength(text) > OSC52_MAX
      ? `${what[0]?.toUpperCase()}${what.slice(1)} is over 100 KB, more than a terminal's clipboard takes, so it is in ${file}.`
      : `No clipboard can be reached from here, so ${what} is in ${file}.`,
  )
}

/** When a session began, from its id (`20261120-013602-123-…`, UTC); null for an id not so made. */
function startOf(id: string): number | null {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})/.exec(id)
  if (!m) return null
  const [, y, mo, d, h, mi, sec, ms] = m.map(Number)
  return Date.UTC(y ?? 0, (mo ?? 1) - 1, d ?? 1, h ?? 0, mi ?? 0, sec ?? 0, ms ?? 0)
}

/** `/status`: one notice answering which session, model, sandbox and instructions, and what fills the context. */
async function status(ctx: CommandContext): Promise<void> {
  const session = ctx.session()
  const state = ctx.state()
  const model = ctx.model()
  const first = (await session.turns())[0]?.prompt
  const began = startOf(session.id)
  const lines = [
    [
      `Session ${session.id}`,
      ...(session.name ? [session.name] : []),
      // One line, cut to fit, as the resume picker shows it: the whole message may be pages long.
      truncate(first?.trim().split('\n')[0] ?? '', 60) || '(no message yet)',
      ...(began === null ? [] : [`started ${ago(ctx.now() - began)}`]),
      count(session.turn, 'turn'),
    ].join(' · '),
    `Model ${model} · effort: ${session.meta.effort ?? 'the provider default'}`,
    (state.header.demo
      ? 'Demo: a scripted model in a sample project'
      : fullNow(state)
        ? 'Sandbox off (Full access): commands run unprotected'
        : {
            on: 'Sandbox on',
            starting: 'Sandbox starting',
            unavailable: 'Sandbox unavailable here: every command asks first',
            off: 'Sandbox off (--no-sandbox): commands run unprotected',
          }[state.header.sandbox]) + (state.status.plan ? ' · plan mode: read-only' : ''),
  ]

  // The instructions the session holds; before its first message, those that message will load.
  const prompt =
    session.instructions ??
    systemPrompt({
      cwd: ctx.cwd,
      facts: '',
      projectInstructions: await projectInstructions(ctx.home, ctx.cwd, {
        folder: state.folder.trusted,
      }),
    })
  const files = instructionFiles(prompt)
  lines.push(
    session.instructions === null
      ? 'Instructions, loaded with the first message:'
      : 'Instructions:',
  )
  if (files.length === 0) lines.push('  none: no AGENTS.md or CLAUDE.md from the git root down')
  for (const f of files) {
    lines.push(
      f.cut === 'whole'
        ? `  ${f.path} · left out: past the 32 KiB cut`
        : `  ${f.path} · ${tokens(estimateTokens(f.text))} tokens (estimated)${f.cut ? ' · cut at 32 KiB' : ''}`,
    )
  }

  // Measured: the last call. The split is estimated from the saved conversation and scaled to the
  // measured total, so the parts always add up to it; system and tools is what is left.
  const last = ctx.usage().last
  const messages = Array.isArray(session.state.messages) ? session.state.messages : []
  const estimated = {
    instructions: files.reduce((sum, f) => sum + estimateTokens(f.text), 0),
    conversation: estimateTokens(messages.filter((m) => outputCallId(m) === null)),
    output: estimateTokens(messages.filter((m) => outputCallId(m) !== null)),
  }
  if (!last) {
    lines.push(
      session.turn === 0
        ? 'Context: nothing sent yet.'
        : 'Context: not measured since the last rewind, fork or compaction; the next call measures it.',
    )
  } else {
    const total = last.inputTokens + last.outputTokens
    const at = compactAt(bareModel(model), ctx.contextLength())
    const sum = estimated.instructions + estimated.conversation + estimated.output
    const scale = sum > total ? total / sum : 1
    // Rounded down, so the parts never pass the total; what rounding leaves goes to system and tools.
    const instructions = Math.floor(estimated.instructions * scale)
    const conversation = Math.floor(estimated.conversation * scale)
    const output = Math.floor(estimated.output * scale)
    const system = total - instructions - conversation - output
    const n = (v: number) => v.toLocaleString('en-US')
    lines.push(
      `Context: ${tokens(total)} of ${tokens(at)} tokens (${Math.round((total / at) * 100)}%) at the last call; estimated split:`,
      `  system and tools ${n(system)} · instructions ${n(instructions)} · conversation ${n(conversation)} · tool output ${n(output)}`,
    )
  }
  lines.push(
    `Session folder ${session.dir}`,
    `Events ${join(session.dir, 'events.jsonl')}`,
    `History ${join(projectDir(ctx.home, ctx.cwd), 'history.jsonl')}`,
  )
  ctx.notice('info', lines.join('\n'))
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

async function effort(ctx: CommandContext, args: string): Promise<void> {
  if (args === 'default' || EFFORTS.includes(args)) {
    const level = args === 'default' ? undefined : args
    await ctx.setEffort(level)
    ctx.notice(
      'ok',
      level
        ? `Effort ${level} from the next turn.`
        : "Effort: the provider's default from the next turn.",
    )
    return
  }
  const now = ctx.session().meta.effort
  ctx.notice(
    'info',
    `The effort is ${now ?? "the provider's default"}. /effort takes low, medium, high, xhigh, max or default.`,
  )
}

/** Past this, a file is not read whole to be diffed. */
const DIFF_BYTES = 1024 * 1024
/** The most rows /diff prints of one file. */
const DIFF_ROWS = 400

/** A file's bytes, or null when nothing is there; `big` past DIFF_BYTES, unread. */
async function bytesOf(path: string | null): Promise<Buffer | null | 'big'> {
  if (path === null) return null
  const info = await stat(path).catch(() => null)
  if (!info?.isFile()) return null
  if (info.size > DIFF_BYTES) return 'big'
  return readFile(path).catch(() => null)
}

const isBinary = (b: Buffer | null) => b?.subarray(0, 8192).includes(0) === true

/** `/diff`: a notice of what this session changed, and a row a file to print its diff against its bytes before. */
async function diff(ctx: CommandContext): Promise<void> {
  const { files, commands, partial } = await ctx.session().changes()
  type Row = {
    name: string
    copy: string | null
    detail: string
    lines?: ReturnType<typeof diffLines>
  }
  const rows: Row[] = []
  let added = 0
  let removed = 0
  for (const f of files) {
    const before = await bytesOf(f.copy)
    const now = await bytesOf(f.path)
    const name = relative(ctx.cwd, f.path)
    if (before === 'big' || now === 'big') {
      rows.push({ name, copy: f.copy, detail: 'over 1 MB, not diffed' })
      continue
    }
    if (before === null && now === null) continue
    if (before !== null && now !== null && before.equals(now)) continue
    if (isBinary(before) || isBinary(now)) {
      rows.push({ name, copy: f.copy, detail: 'binary' })
      continue
    }
    const lines = diffLines(before?.toString('utf8') ?? '', now?.toString('utf8') ?? '')
    const stat = diffStat(lines)
    added += stat.added
    removed += stat.removed
    const detail =
      before === null
        ? `new +${stat.added}`
        : now === null
          ? `removed −${stat.removed}`
          : `+${stat.added} −${stat.removed}`
    rows.push({ name, copy: f.copy, detail, lines })
  }
  const outside = "changed outside the agent's edits"
  for (const name of commands) rows.push({ name, copy: null, detail: outside })
  const edited = rows.length - commands.length
  if (rows.length === 0) {
    ctx.notice('info', 'This session has changed no file yet.')
    return
  }
  const more =
    commands.length === 0
      ? ''
      : ` ${commands.length}${partial ? ' or more' : ''} more ${commands.length === 1 ? 'was' : 'were'} ${outside} (by you or a command).`
  ctx.notice(
    'info',
    `This session changed ${count(edited, 'file')} (+${added} −${removed}).${more}`,
  )
  ctx.picker(
    {
      kind: 'diff',
      title: 'Show a file changed in this session',
      rows: rows.map((r, i) => ({ id: String(i), label: r.name, detail: r.detail })),
    },
    async (id) => {
      const row = rows[Number(id)]
      if (!row) return
      if (row.detail === outside) {
        ctx.notice(
          'info',
          `${row.name} was ${outside} (by you or a command); no copy from before this session is kept, so there is no diff to show.`,
        )
        return
      }
      if (!row.lines) {
        const where = row.copy
          ? `its bytes before this session are in ${row.copy}`
          : 'it did not exist before this session'
        ctx.notice(
          'info',
          `${row.name} is ${row.detail === 'binary' ? 'binary' : 'over 1 MB'}, so no diff is shown; ${where}.`,
        )
        return
      }
      const shown = hunks(marked(row.lines))
      const cut = shown.lines.length > DIFF_ROWS
      ctx.print({
        kind: 'expanded',
        step: {
          callId: '',
          name: 'diff',
          summary: row.name,
          durationMs: 0,
          ok: true,
          result: row.detail,
          diff: { ...shown, lines: shown.lines.slice(0, DIFF_ROWS) },
          output: '',
        },
      })
      if (cut && row.copy) {
        ctx.notice(
          'info',
          `The diff of ${row.name} is cut at ${DIFF_ROWS} rows; its bytes before this session are in ${row.copy}.`,
        )
      }
    },
  )
}

/** A model's price per million tokens as a detail; false where it has none. */
const prices = (i: number | null | undefined, o: number | null | undefined) =>
  typeof i === 'number' &&
  typeof o === 'number' &&
  `$${i.toFixed(2)} in · $${o.toFixed(2)} out a million tokens`

/** One way's actions: Use now (its model, or a word where it has none), then `more`; esc goes back. */
function openWay(
  ctx: CommandContext,
  title: string,
  model: string | undefined,
  more: { id: string; label: string; run(): unknown }[],
  back: () => void,
): void {
  const actions = [
    {
      id: 'use',
      label: 'Use now',
      run: () =>
        model
          ? chooseModel(ctx, model)
          : ctx.notice('info', `Pick a model for ${title} with /model.`),
    },
    ...more,
  ]
  ctx.picker(
    {
      kind: 'way',
      title,
      rows: actions.map((a) => ({ id: a.id, label: a.label, detail: '' })),
    },
    async (id) => void (await actions.find((a) => a.id === id)?.run()),
    back,
  )
}

const READY_TAIL =
  '/init writes AGENTS.md for this project · /config changes any of this · ? lists the keys'

/**
 * Step 5 of the first run, and /config's Mode at start: Ask, and Auto where the sandbox runs (known once it has
 * opened). Full access is never offered here. `picked` gets the mode after it is saved and set.
 */
async function modeList(
  ctx: CommandContext,
  picked: (mode: 'ask' | 'auto') => Promise<void> | void,
  closed?: () => Promise<void>,
): Promise<void> {
  const sandbox = (await ctx.containment().catch(() => null))?.sandbox
  ctx.picker(
    {
      kind: 'mode',
      title: 'How much may it do without asking?',
      rows: [
        {
          id: 'ask',
          label: 'Ask',
          detail: 'Work inside this folder runs. Anything that steps outside asks first.',
        },
        ...(sandbox && 'platform' in sandbox
          ? [
              {
                id: 'auto',
                label: 'Auto',
                detail:
                  "Nothing asks. It reaches any site and reads this folder's .env files.\nIt never leaves the sandbox: what would is refused and shown to you.",
              },
            ]
          : []),
      ],
      foot: [
        'shift+tab switches between the two while you work.',
        'Full access turns the sandbox off. It is not offered here: /permissions full.',
      ],
    },
    async (id) => {
      const mode = id === 'auto' ? 'auto' : 'ask'
      // Saved only from a key at this terminal: piped input and another device do not change what a start opens in.
      if (ctx.origin === 'local' && !ctx.piped) {
        await writeConfig(ctx.home, { mode }).catch((error: unknown) =>
          ctx.notice('warn', messageOf(error)),
        )
      }
      ctx.pickMode(mode)
      await picked(mode)
    },
    closed,
  )
}

/**
 * The first run: how to run models, a model, a theme and a mode, then a line saying it is ready. Only the
 * pickers and steps `/login`, `/model`, `/theme` and `/config` use. esc inside a way's own steps goes back one
 * screen; at the first, the model, the theme or the mode step it leaves, and `setup` is written only when something
 * can run now (a held key or a sign-in; a keychain that did not answer is neither). Resolves when it ends.
 */
export function firstRun(ctx: CommandContext): Promise<void> {
  const routes = ctx.routes
  if (!routes) return Promise.resolve()
  return new Promise<void>((end) => {
    const warn = (error: unknown) => ctx.notice('warn', messageOf(error))
    let way = ''
    const mark = () => writeConfig(ctx.home, { setup: SETUP }).catch(warn)
    const signed = async () => {
      const me = await ctx.account?.who?.().catch(() => null)
      return me !== null && me !== undefined && me !== 'unreadable'
    }
    const holds = async (route: Route) => {
      const held = await heldOf(ctx, routes, route)
      return held !== null && held !== 'unreadable'
    }
    /** Whether `model`'s route can run now. */
    const runs = async (model: string) => {
      const route = routeOf(model)
      return route ? (route.id === 'polytrope' ? signed() : holds(route)) : false
    }
    const anyRuns = async () =>
      (await signed()) ||
      (await Promise.all(ROUTES.filter((r) => r.kind === 'key').map(holds))).some(Boolean)
    /** Leaves; `byModel`: past the way, only a model that runs now counts. */
    const leave = async (byModel: boolean) => {
      const ok = byModel
        ? await runs(
            readConfig(ctx.home).model ?? defaultModel({ env: routes.env, signed: await signed() }),
          )
        : await anyRuns()
      if (ok) await mark()
      end()
    }

    const finish = async (mode: 'ask' | 'auto') => {
      await mark()
      const theme = ctx.state().theme
      ctx.notice(
        'ok',
        `✓ Ready: ${way} · ${shortModel(ctx.model())} · ${theme === 'auto' ? ctx.scheme() : theme} · ${mode}`,
      )
      if (ctx.doctor) {
        const sandbox = (await doctorList(ctx, ctx.doctor)).find((c) =>
          c.line.startsWith('Sandbox'),
        )
        if (sandbox) say(ctx, sandbox)
      }
      ctx.notice('info', READY_TAIL)
      end()
    }

    const theme = () => {
      const before = ctx.state().theme
      ctx.picker(
        {
          kind: 'theme',
          title: 'Pick a theme · the screen changes as you move',
          rows: [
            ...THEMES.filter((t) => t.id === 'auto'),
            ...THEMES.filter((t) => t.id !== 'auto'),
          ].map((t) => ({
            id: t.id,
            label: t.id[0]?.toUpperCase() + t.id.slice(1),
            detail: t.id === 'auto' ? `follows your terminal (${ctx.scheme()} now)` : t.detail,
          })),
        },
        async (id) => {
          await setTheme(ctx, id as Theme).catch(warn)
          await modeList(ctx, finish, () => leave(true))
        },
        () => {
          ctx.set({ theme: before })
          return leave(true)
        },
        (id) => ctx.set({ theme: id as Theme }),
      )
    }

    const chosen = async (model: string, route: Route, listed: string[]) => {
      if (await chooseModel(ctx, model)) return theme()
      await models(route, listed)
    }

    const models = async (route: Route, listed: string[]) => {
      let account: Awaited<ReturnType<CommandContext['accountModels']>> = null
      if (route.id === 'polytrope') {
        try {
          account = await ctx.accountModels()
        } catch (error) {
          ctx.notice('warn', `Polytrope's models could not be listed: ${messageOf(error)}`)
        }
      }
      const own = route.id === 'polytrope' ? (account ?? []).map((m) => m.id) : listed
      const names = own.length
        ? own
        : route.id === 'anthropic'
          ? [...KNOWN_MODELS]
          : route.suggested
            ? [route.suggested]
            : []
      const lead = route.suggested && names.includes(route.suggested) ? [route.suggested] : []
      const ordered = [...lead, ...names.filter((n) => !lead.includes(n))]
      const close = () => leave(true)
      if (route.id === 'polytrope' && ordered.length === 0)
        ordered.push(GATEWAY_MODEL.slice(route.id.length + 1))
      if (ordered.length === 0)
        return ctx.picker(
          {
            kind: 'modelname',
            title: "Type the model's name · you can change it any time with /model",
            input: 'plain',
            rows: [],
          },
          async (_id, typed) => {
            const name = typedLine(typed ?? '')
            if (name) return chosen(`${route.id}/${name}`, route, listed)
            await models(route, listed)
          },
          close,
        )
      ctx.picker(
        {
          kind: 'model',
          title: 'Pick a model · you can change it any time with /model',
          rows: ordered.map((name) => {
            const price = route.id === 'anthropic' ? priceOf(name, 0) : null
            const given = account?.find((m) => m.id === name)?.pricing
            return {
              id: `${route.id}/${name}`,
              label: `${route.id}/${name}`,
              detail: [
                name === lead[0] && 'suggested',
                given
                  ? prices(given.promptPerMillion, given.completionPerMillion)
                  : prices(price?.inPerM, price?.outPerM),
              ]
                .filter(Boolean)
                .join(' · '),
            }
          }),
        },
        (id) => chosen(id, route, listed),
        close,
      )
    }

    const welcome = () => {
      const env = envRoutes(routes.env)
      ctx.picker(
        {
          kind: 'welcome',
          title: 'Welcome to Stellarator.\nHow do you want to run models?',
          foot: ['↑↓ move · enter choose · esc set up later'],
          rows: [
            ...env.map((r) => ({
              id: `env:${r.id}`,
              label: `Use ${r.env} from your environment`,
              detail: 'found',
            })),
            ...(ctx.account
              ? [{ id: 'polytrope', label: 'Polytrope account', detail: poly.detail }]
              : []),
            {
              id: 'key',
              label: 'An API key',
              detail: 'Anthropic, OpenAI, OpenRouter, any compatible address',
            },
          ],
        },
        async (id) => {
          if (id === 'polytrope' && ctx.account) {
            if (!(await signed()) && !(await signInHere(ctx, ctx.account))) return welcome()
            way = 'Polytrope account'
            return models(poly, [])
          }
          if (id === 'key')
            return addKey(ctx, {
              back: welcome,
              done: (route, listed) => {
                way = `${route.label} key`
                void models(route, listed)
              },
            })
          const route = env.find((r) => `env:${r.id}` === id)
          if (!route) return
          way = `${route.label} key`
          if (!readConfig(ctx.home).model && route.suggested)
            await writeConfig(ctx.home, { model: `${route.id}/${route.suggested}` }).catch(warn)
          await models(route, [])
        },
        () => leave(false),
      )
    }
    const poly = ROUTES.find((r) => r.id === 'polytrope') as Route
    welcome()
  })
}

/** The kinds of remembered answer that hold a path, shown with ~. */
const PATHS = new Set<keyof Remembered>(['folders', 'writes', 'reads'])

/** /permissions and /sandbox: the mode, this folder, the sandbox and what is remembered; a word sets the mode. */
async function permissions(ctx: CommandContext, args: string): Promise<void> {
  if (args) {
    if (args === 'ask' || args === 'auto' || args === 'full') ctx.setMode(args as Mode, ctx.origin)
    else ctx.notice('info', '/permissions takes ask, auto or full.')
    return
  }
  const containment = await ctx.containment()
  const state = ctx.state()
  const { mode, full } = state.status
  const sandbox = containment?.sandbox
  const rows = [
    {
      id: 'mode',
      label: 'Mode',
      detail: full
        ? 'full access · shift+tab for Ask'
        : `${mode} · shift+tab switches · Full access: /permissions full`,
    },
    {
      id: 'folder',
      label: 'This folder',
      // Enter flips the trust answer, so it shows in a wide folder too; read-only only where the sandbox holds it.
      detail: [
        tilde(ctx.cwd),
        state.folder.trusted ? 'trusted' : 'not trusted',
        ...((containment?.folder.wide ?? state.folder.wide)
          ? [sandbox && 'platform' in sandbox && !fullNow(state) ? 'read-only to commands' : 'wide']
          : []),
      ].join(' · '),
    },
    {
      id: 'sandbox',
      label: 'Sandbox',
      detail: fullNow(state)
        ? 'off · Full access'
        : !sandbox
          ? 'off'
          : 'unavailable' in sandbox
            ? `cannot run here: ${sandbox.unavailable}`
            : `on (${sandbox.platform}) · ${
                mode === 'auto' ? 'any site, registries' : 'registries and the hosts below'
              }, .git read-only`,
    },
  ]
  // Containment's own list, read now: what the person answered "always" to in this project.
  const held = containment?.remembered()
  for (const kind of Object.keys(REMEMBERED) as (keyof Remembered)[]) {
    for (const value of held?.[kind] ?? []) {
      rows.push({
        id: JSON.stringify([kind, value]),
        label: `${REMEMBERED[kind].padEnd(7)} ·  ${PATHS.has(kind) ? tilde(value) : value}`,
        detail: '',
      })
    }
  }
  // Folders added for this run alone (piped --add-dir or /add-dir): listed, with nothing to forget.
  for (const folder of containment?.folders() ?? []) {
    if (held?.folders.includes(folder)) continue
    rows.push({
      id: JSON.stringify(['run', folder]),
      label: `${REMEMBERED.folders.padEnd(7)} ·  ${tilde(folder)}`,
      detail: 'for this run',
    })
  }
  ctx.picker(
    { kind: 'sandbox', title: 'Permissions · enter changes or forgets one', rows },
    async (id) => {
      const now = ctx.state()
      // As shift+tab: Ask and Auto switch, and Full access goes to Ask.
      if (id === 'mode')
        return ctx.setMode(
          now.status.mode === 'ask' && !now.status.full ? 'auto' : 'ask',
          ctx.origin,
        )
      if (id === 'folder') return ctx.trustFolder(!now.folder.trusted)
      if (id === 'sandbox' || !containment) return
      const [kind, value] = JSON.parse(id) as [keyof Remembered | 'run', string]
      if (kind === 'run') return
      await containment.forget(kind, value)
      ctx.notice(
        'ok',
        kind === 'folders'
          ? `Forgot folder · ${tilde(value)}; commands and edits there ask again.`
          : `Forgot ${REMEMBERED[kind]} · ${value}; it asks again next time.`,
      )
    },
  )
}

const RUN: Record<string, (ctx: CommandContext, args: string) => Promise<void> | void> = {
  async '/model'(ctx, args) {
    if (args) {
      await chooseModel(ctx, args)
      return
    }
    const routes = ctx.routes
    /** One model of a route; its detail starts with the route's label. */
    const row = (id: string, ...detail: (string | false)[]) => ({
      id,
      label: id,
      detail: [routeOf(id)?.label, ...detail, id === ctx.model() && 'in use']
        .filter(Boolean)
        .join(' · '),
    })
    /** Why `model`'s provider cannot be built here, its first sentence; else false. */
    const unreachable = async (model: string) => {
      try {
        await ctx.sendFor(model)
        return false
      } catch (error) {
        return messageOf(error).split('. ')[0]?.replace(/\.$/, '') || 'unavailable'
      }
    }
    // The account's models on Polytrope; null when not signed in, none in the demo.
    let account: Awaited<ReturnType<CommandContext['accountModels']>> = []
    try {
      account = await ctx.accountModels()
    } catch (error) {
      ctx.notice('warn', `Polytrope's models could not be listed: ${messageOf(error)}`)
    }
    // The models this folder's sessions used, by route; an openai-chat one only at the address in
    // use, since its key goes to that address.
    const used = new Map<string, string[]>()
    for (const s of await listSessions({ home: ctx.home, cwd: ctx.cwd }).catch(() => [])) {
      const id = s.model
      const route = id && routeOf(id)
      if (!id || !route || id.startsWith('demo/')) continue
      if (route.id === 'openai-chat' && (!s.baseUrl || s.baseUrl !== ctx.urlFor(id))) continue
      used.set(route.id, [...(used.get(route.id) ?? []), bareModel(id)])
    }
    const config = readConfig(ctx.home)
    /** A route's section: what it offers, the model chosen on it, the ones used here. */
    const section = (route: Route, offered: { name: string; detail: (string | false)[] }[]) => {
      const names = new Map(offered.map((m) => [m.name, m.detail]))
      const chosen = config.routes?.[route.id]?.model
      if (chosen && !names.has(chosen)) names.set(chosen, ['chosen before'])
      for (const name of used.get(route.id) ?? [])
        if (!names.has(name)) names.set(name, ['used here before'])
      return [...names].map(([name, detail]) => row(`${route.id}/${name}`, ...detail))
    }
    const polytrope = ROUTES.find((r) => r.id === 'polytrope') as Route
    const rows =
      account === null
        ? []
        : section(
            polytrope,
            account.map((m) => ({
              name: m.id,
              detail: [prices(m.pricing.promptPerMillion, m.pricing.completionPerMillion)],
            })),
          )
    const off: { id: string; label: string; detail: string }[] =
      account === null
        ? [
            {
              id: 'polytrope',
              label: 'Polytrope',
              detail: 'not signed in: /login signs in, then its models are listed here',
            },
          ]
        : []
    // Without stored keys (an agent's command) only what the environment holds runs; the demo
    // answers every model alike, so it holds no key for any route. In parallel: a locked keychain
    // can take 10 s for each entry.
    const keyRoutes = ROUTES.filter((r) => r.kind === 'key')
    const readies = await Promise.all(
      keyRoutes.map(async (route) =>
        routes
          ? (await heldOf(ctx, routes, route)) !== null
          : !ctx.state().header.demo &&
            !(await unreachable(`${route.id}/${route.suggested ?? 'model'}`)),
      ),
    )
    for (const [i, route] of keyRoutes.entries()) {
      if (readies[i])
        rows.push(
          ...section(
            route,
            route.id === 'anthropic'
              ? KNOWN_MODELS.map((name) => {
                  const price = priceOf(name, 0)
                  return { name, detail: [prices(price?.inPerM, price?.outPerM)] }
                })
              : route.suggested
                ? [{ name: route.suggested, detail: ['suggested'] }]
                : [],
          ),
        )
      else if (routes)
        off.push({
          id: route.id,
          label: route.label,
          detail: `${route.label} · not set up: enter adds a key`,
        })
    }
    rows.push(...off)
    // The model in use is always there to go back to, whatever its provider.
    if (!rows.some((r) => r.id === ctx.model())) rows.push(row(ctx.model()))
    const again = () => void RUN['/model']?.(ctx, '')
    ctx.picker({ kind: 'model', title: 'Model', rows }, async (id) => {
      // Polytrope's row when not signed in starts the sign-in, as /login does.
      if (id === 'polytrope' && ctx.account) {
        if (!idle(ctx, '/login')) return
        await signInHere(ctx, ctx.account)
        return
      }
      const way = ROUTES.find((r) => r.id === id && r.kind === 'key')
      if (way) return addKey(ctx, { route: way, back: again, done: again })
      const hint = id.includes('/') ? undefined : rows.find((r) => r.id === id)
      if (hint) return ctx.notice('needsYou', `${hint.label}: ${hint.detail}.`)
      await chooseModel(ctx, id)
    })
  },

  async '/resume'(ctx) {
    if (!idle(ctx, '/resume')) return
    const here = ctx.session().id
    const list = (await listSessions({ home: ctx.home, cwd: ctx.cwd })).filter((s) => s.id !== here)
    if (list.length === 0) {
      ctx.notice('info', 'There is no other session in this folder.')
      return
    }
    const now = ctx.now()
    ctx.picker(
      {
        kind: 'resume',
        title: 'Resume a session',
        rows: list.map((s) => ({
          id: s.id,
          label: s.name ?? (s.firstLine || '(no message yet)'),
          detail: [
            ago(now - s.at),
            count(s.turns, 'turn'),
            ...(s.turns > 1 ? [`last: ${s.lastLine}`] : []),
          ].join(' · '),
          // Typing matches every prompt of the session, not only the one its label shows.
          search: [...(s.name ? [s.name] : []), ...s.prompts],
        })),
      },
      (id) => resume(ctx, id),
    )
  },

  '/effort'(ctx, args) {
    return effort(ctx, args)
  },

  '/clear'(ctx) {
    return clear(ctx)
  },

  '/rename'(ctx, args) {
    return rename(ctx, args)
  },

  '/diff'(ctx) {
    return diff(ctx)
  },

  async '/rewind'(ctx) {
    if (!idle(ctx, '/rewind')) return
    const turns = await ctx.session().turns()
    const last = await ctx.session().rewound()
    if (turns.length === 0 && !last) {
      ctx.notice('info', 'Nothing to rewind to yet: no turn has begun.')
      return
    }
    const now = ctx.now()
    ctx.picker(
      {
        kind: 'rewind',
        title: 'Rewind to before',
        // First, so esc esc then enter does nothing.
        rows: [
          { id: 'keep', label: 'Keep everything as it is', detail: 'nothing changes' },
          ...(last
            ? [
                {
                  id: 'undo',
                  label: `Undo the last rewind (to before: ${last.prompt})`,
                  detail: 'puts back the conversation and the files it changed',
                },
              ]
            : []),
          ...[...turns]
            .reverse()
            .map((t) => ({ id: String(t.n), label: t.prompt, detail: ago(now - t.at) })),
        ],
      },
      async (id) => {
        if (id === 'keep' || !idle(ctx, '/rewind')) return
        if (id === 'undo') return undoRewind(ctx)
        const n = Number(id)
        // The person hears of their own changes it will leave before anything is written.
        const { restored, changed, why } = await ctx.session().rewind(n, { preview: true })
        if (changed.length === 0) return rewindTo(ctx, n)
        ctx.notice(
          'warn',
          `${count(changed.length, 'file')} changed after the agent's last edit (by you or a command) and will not be restored: ${leftNames(changed, why)}.`,
        )
        ctx.picker(
          {
            kind: 'rewind',
            title: 'Rewind anyway?',
            rows: [
              {
                id: 'go',
                label: 'Rewind',
                detail: `puts back the conversation and ${count(restored.length, 'file')}`,
              },
              { id: 'cancel', label: 'Cancel', detail: 'nothing changes' },
            ],
          },
          async (choice) => {
            if (choice === 'go' && idle(ctx, '/rewind')) await rewindTo(ctx, n)
          },
        )
      },
    )
  },

  async '/fork'(ctx) {
    if (!idle(ctx, '/fork')) return
    const turns = await ctx.session().turns()
    const now = ctx.now()
    ctx.picker(
      {
        kind: 'fork',
        title: 'Fork from',
        rows: [
          { id: 'here', label: 'Here', detail: 'the conversation as it is now' },
          ...[...turns].reverse().map((t) => ({
            id: String(t.n),
            label: `Before: ${t.prompt}`,
            detail: ago(now - t.at),
          })),
        ],
      },
      async (id) => {
        if (!idle(ctx, '/fork')) return
        const fork = await forkSession({
          home: ctx.home,
          cwd: ctx.cwd,
          from: ctx.session(),
          ...(ctx.local && { local: true as const }),
          ...(id !== 'here' && { turn: Number(id) }),
        })
        // A fork from an earlier turn holds less than the screen shows: its conversation is shown.
        await ctx.switchTo(
          fork,
          `Forked into session ${fork.id}. The files on disk stay as they are; this session can rewind only to its own turns.`,
          id !== 'here',
        )
        // The parent's jobs run on in its sandbox; the fork has their pid files (forkSession), not their network.
        const jobs = runningJobs(join(fork.dir, 'shell'))
        if (jobs.length > 0) {
          const which =
            jobs.length === 1
              ? `Job ${jobs[0]}`
              : `Jobs ${jobs.slice(0, -1).join(', ')} and ${jobs.at(-1)}`
          ctx.notice(
            'info',
            `${which} of the session this was forked from still ${jobs.length === 1 ? 'runs' : 'run'}: this session can stop ${jobs.length === 1 ? 'it' : 'them'} (bash_output), but not reach what ${jobs.length === 1 ? 'it serves' : 'they serve'}, which is in that session's sandbox.`,
          )
        }
        keepBudgetPossible(ctx)
      },
    )
  },

  '/btw'(ctx, args) {
    if (!args) ctx.notice('info', '/btw takes a question: /btw what does -n do?')
    else ctx.side(args)
  },

  '/compact'(ctx, args) {
    if (idle(ctx, '/compact')) ctx.compact(args)
  },

  '/budget'(ctx, args) {
    if (!args) return showBudget(ctx)
    if (args === 'off') {
      ctx.setBudget(undefined)
      return showBudget(ctx)
    }
    const usd = Number(args.replace(/^\$/, ''))
    if (!Number.isFinite(usd) || usd <= 0) {
      ctx.notice('info', '/budget takes dollars, such as /budget 2, or off.')
      return
    }
    const model = ctx.model()
    if (!reportsCost(model, ctx.urlFor(model))) {
      ctx.notice('warn', `The cost of ${model} cannot be known, so a budget cannot hold.`)
      return
    }
    ctx.setBudget(usd)
    showBudget(ctx)
  },

  '/cost'(ctx) {
    const u = ctx.usage()
    const cost = costText(u.known ? u.usd : null)
    ctx.notice('info', `${count(ctx.session().turn, 'turn')} · ${usageText(u)} · ${cost}`)
  },

  async '/copy'(ctx, args) {
    const n = args ? Number(args) : 1
    if (!Number.isInteger(n) || n < 1) {
      ctx.notice(
        'info',
        '/copy takes which reply, counted back: /copy 2 is the one before the last.',
      )
      return
    }
    const all = replies(ctx.state().items)
    if (all.length === 0) {
      ctx.notice('info', 'Nothing to copy yet: no reply has come.')
      return
    }
    const text = all[n - 1]
    if (text === undefined) {
      ctx.notice(
        'info',
        `There ${all.length === 1 ? 'is 1 reply' : `are ${all.length} replies`} so far; /copy 1 is the last.`,
      )
      return
    }
    const what = n === 1 ? 'the last reply' : `reply ${n} back`
    const blocks = codeBlocks(text)
    if (blocks.length === 0) return copyOut(ctx, text, what)
    ctx.picker(
      {
        kind: 'copy',
        title: 'Copy',
        rows: [
          {
            id: 'all',
            label: 'Whole reply',
            detail: `${count(text.split('\n').length, 'line')} · ${firstWords(text)}`,
          },
          ...blocks.map((b, i) => ({
            id: String(i + 1),
            label: `Block ${i + 1}${b.lang ? ` · ${b.lang}` : ''}`,
            detail: `${count(b.lines.length, 'line')} · ${firstWords(b.lines.join('\n'))}`,
          })),
        ],
      },
      async (id) => {
        const block = blocks[Number(id) - 1]
        if (id === 'all' || !block) return copyOut(ctx, text, what)
        return copyOut(ctx, block.lines.join('\n'), `block ${id}`)
      },
    )
  },

  async '/export'(ctx) {
    try {
      // An old session's files can hold the device token: it is redacted only once it is known.
      await ctx.secretsReady()
      const path = await exportSession({
        home: ctx.home,
        cwd: ctx.cwd,
        id: ctx.session().id,
        secrets: ctx.secrets(),
      })
      ctx.notice('ok', `Exported to ${path}.`)
    } catch (error) {
      ctx.notice('warn', messageOf(error))
    }
  },

  '/status'(ctx) {
    return status(ctx)
  },

  async '/login'(ctx, args) {
    // What follows /login may be a pasted key: it is not shown back.
    if (args) {
      ctx.notice('info', '/login takes no words: it opens a list to sign in from.')
      return
    }
    const account = ctx.account
    if (!account) return ctx.notice('info', NOT_HERE)
    // A running turn holds the token a sign-in would replace and sign out.
    if (!idle(ctx, '/login')) return
    const routes = ctx.routes
    const again = () => void RUN['/login']?.(ctx, '')
    // A who that fails is not "nobody": a sign-in may be there, so none is offered over it.
    const me = (await account.who?.().catch(() => 'unreadable' as const)) ?? null
    const keys = await Promise.all(
      ROUTES.filter((r) => r.kind === 'key' && routes).map(async (route) => ({
        route,
        held: await heldOf(ctx, routes as NonNullable<typeof routes>, route),
      })),
    )
    const saved = savedIn(ctx.home)
    const keyRow = ({ route, held }: (typeof keys)[number]) => ({
      id: route.id,
      label: `${held && held !== 'unreadable' ? '✓ ' : ''}${route.label} key`,
      detail:
        held === null
          ? 'not set up'
          : held === 'unreadable'
            ? 'the keychain did not answer'
            : held.from === 'env'
              ? `${route.env} in your environment`
              : `${routes?.where(storeId(route, saved)) === 'file' ? 'in ~/.stellarator/auth' : 'in the keychain'} · ends ${held.key.slice(-4)}`,
    })
    const poly =
      me === 'unreadable'
        ? { id: 'polytrope', label: 'Polytrope account', detail: 'the keychain did not answer' }
        : me
          ? {
              id: 'polytrope',
              label: '✓ Polytrope account',
              detail:
                [me.email, me.leftUsd !== null && `$${me.leftUsd.toFixed(2)} left`]
                  .filter(Boolean)
                  .join(' · ') || 'signed in',
            }
          : { id: 'polytrope', label: 'Polytrope account', detail: 'not signed in' }
    ctx.picker(
      {
        kind: 'login',
        title: 'Ways to run models · enter opens one',
        rows: [
          ...(me ? [poly] : []),
          ...keys.filter((k) => k.held !== null).map(keyRow),
          ...(me ? [] : [poly]),
          ...keys.filter((k) => k.held === null).map(keyRow),
          ...(routes ? [{ id: 'add', label: 'Add an API key', detail: '' }] : []),
        ],
      },
      async (id) => {
        if (id === 'add') return addKey(ctx, { back: again, done: again })
        const key = keys.find((k) => k.route.id === id)
        if (!key) {
          if (me === 'unreadable')
            return ctx.notice(
              'needsYou',
              'The keychain did not answer, so no sign-in is started over one that may be there. Unlock it and try /login again.',
            )
          if (me) {
            const own = readConfig(ctx.home).routes?.polytrope?.model
            return openWay(
              ctx,
              'Polytrope account',
              own ? `polytrope/${own}` : GATEWAY_MODEL,
              [],
              again,
            )
          }
          await signInHere(ctx, account)
          return
        }
        const { route, held } = key
        if (held === null) return addKey(ctx, { route, back: again, done: again })
        const own = readConfig(ctx.home).routes?.[route.id]?.model ?? route.suggested
        const actions =
          held !== 'unreadable' && held.from === 'env'
            ? []
            : [
                {
                  id: 'replace',
                  label: 'Replace',
                  run: () => addKey(ctx, { route, back: again, done: again }),
                },
                { id: 'remove', label: 'Remove', run: () => logoutRoute(ctx, route) },
              ]
        return openWay(ctx, `${route.label} key`, own && `${route.id}/${own}`, actions, again)
      },
    )
  },

  async '/logout'(ctx, args) {
    if (args && args !== 'polytrope') {
      const route = ROUTES.find((r) => r.id === args && r.kind === 'key')
      if (route) return logoutRoute(ctx, route)
      const ids = ROUTES.filter((r) => r.kind === 'key').map((r) => r.id)
      // What follows may be a pasted key: it is not shown back.
      ctx.notice(
        'info',
        `That is not a way to run models. /logout takes ${ids.slice(0, -1).join(', ')} or ${ids.at(-1)}.`,
      )
      return
    }
    const account = ctx.account
    if (!account) return ctx.notice('info', NOT_HERE)
    if (!idle(ctx, '/logout')) return
    let said = ''
    try {
      const exit = await account.logout((text) => {
        said += text
      })
      sayAll(ctx, said, exit === 0 ? 'ok' : 'needsYou')
    } catch (error) {
      sayAll(ctx, said, 'info')
      ctx.notice('needsYou', messageOf(error).replace(/\s*\n\s*/g, ' '))
    } finally {
      ctx.refreshBalance()
    }
  },

  '/jobs'(ctx, args) {
    if (args) return ctx.notice('info', '/jobs takes no words: it lists the jobs to pick from.')
    const jobs = ctx.jobs()
    if (jobs.length === 0) return ctx.notice('info', 'No job is running.')
    const name = (job: (typeof jobs)[number]) => `job ${job.number} · ${firstLine(job.command, 60)}`
    ctx.picker(
      {
        kind: 'jobs',
        title: 'Jobs the agent left running',
        rows: jobs.map((job) => ({
          id: job.id,
          label: name(job),
          detail: age(ctx.now() - job.started),
        })),
      },
      async (id) => {
        const job = jobs.find((j) => j.id === id)
        if (!job) return
        ctx.picker(
          {
            kind: 'job',
            title: name(job),
            rows: [
              { id: 'show', label: `Show the last ${JOB_LINES} lines`, detail: '' },
              { id: 'stop', label: 'Stop it', detail: '' },
            ],
          },
          async (what) => {
            if (what === 'show') {
              const lines = ctx.jobTail(id, JOB_LINES)
              ctx.print({
                kind: 'expanded',
                step: {
                  callId: '',
                  name: `job ${job.number}`,
                  summary: job.command,
                  durationMs: 0,
                  ok: true,
                  result: '',
                  output: lines.length ? lines.join('\n') : '(nothing printed yet)',
                },
              })
            } else if (await ctx.stopJob(id)) ctx.notice('ok', `Stopped job ${job.number}.`)
            else ctx.notice('info', `Job ${job.number} had already ended.`)
          },
        )
      },
    )
  },

  async '/agents'(ctx, args) {
    if (args) {
      ctx.notice('info', '/agents takes no words: send to one with @name and your message.')
      return
    }
    if (!ctx.agents) {
      return ctx.notice(
        'info',
        "Hosted agents are not reachable here: in the demo, or under an agent's command.",
      )
    }
    let agents: Awaited<ReturnType<NonNullable<CommandContext['agents']>>>
    try {
      agents = await ctx.agents()
    } catch (error) {
      ctx.notice(
        'needsYou',
        error instanceof PolytropeError && error.code === 'not_signed_in'
          ? 'Sign in to Polytrope with /login to reach your hosted agents.'
          : `Could not list your Polytrope agents: ${messageOf(error)}`,
      )
      return
    }
    if (agents.length === 0) return ctx.notice('info', 'No agents yet. Make one in Polytrope.')
    ctx.picker(
      {
        kind: 'agents',
        title: 'Your Polytrope agents: enter puts @name in the input',
        rows: agents.map((a) => ({ id: a.id, label: a.name, detail: a.state })),
      },
      async (id) => {
        const agent = agents.find((a) => a.id === id)
        if (!agent) return
        // By its name when that is one word no other agent has, else by its id.
        const one = agents.filter((a) => a.name.toLowerCase() === agent.name.toLowerCase())
        const handle = /^\S+$/.test(agent.name) && one.length === 1 ? agent.name : agent.id
        const state = ctx.state()
        // Into the input, never sent on its own: plain mode prints it as not sent.
        ctx.set({
          draft: [state.draft, `@${handle} `].filter(Boolean).join('\n\n'),
          stopped: true,
          rewound: false,
        })
      },
    )
  },

  '/permissions': permissions,
  '/sandbox': permissions,

  async '/add-dir'(ctx, args) {
    if (!args) return ctx.notice('info', '/add-dir takes a folder: /add-dir ~/code/app')
    // What every later session here may write is widened only at this terminal.
    if (ctx.origin === 'remote')
      return ctx.notice('info', 'Folders are added only at this terminal.')
    const containment = await ctx.containment()
    if (!containment) return ctx.notice('info', 'No folder can be added: there is no sandbox here.')
    const path = resolve(
      ctx.cwd,
      args === '~' ? homedir() : args.startsWith('~/') ? join(homedir(), args.slice(2)) : args,
    )
    // From piped input it lasts for this run, as a run's own folders do: a script widens no later session.
    const add = (make: boolean) => containment.addFolder(path, { remember: !ctx.piped, make })
    let real: string
    try {
      real = await add(false)
    } catch (error) {
      if (!(error instanceof AddRefused)) throw error
      if (!error.missing) return ctx.notice('info', error.message)
      const yes = await ctx.confirm({
        title: `${error.message} Make it and add it?`,
        details: [],
        keys: 'y · n',
        piped: 'Nothing was made: make the folder first.',
      })
      if (!yes) return
      try {
        real = await add(true)
      } catch (again) {
        if (!(again instanceof AddRefused)) throw again
        return ctx.notice('info', again.message)
      }
    }
    ctx.notice(
      'info',
      containment.folder.wide
        ? `✓ Added ${tilde(real)}. Commands and edits work there.`
        : `✓ Added ${tilde(real)}. Commands and edits work there as in this folder.`,
    )
    ctx.notice(
      'info',
      '  Your uncommitted work there is not held. /permissions lists and removes it.',
    )
  },

  '/init'(ctx) {
    ctx.send(INIT_PROMPT)
  },

  '/review'(ctx, args) {
    if (args && !BRANCH.test(args)) {
      ctx.notice(
        'warn',
        `${args} is not a branch name: letters, digits and . _ / -, not starting with -.`,
      )
      return
    }
    // Read-only, as plan mode: a review changes no file, and the sandbox holds it to that.
    ctx.send(
      async () => {
        const review = await reviewPrompt(
          ctx.cwd,
          args || undefined,
          ctx.mask,
          ctx.state().header.shell,
          ctx.state().header.home,
        )
        if ('prompt' in review) return review.prompt
        ctx.notice('warn', review.refused)
        return null
      },
      {
        readOnly: true,
        typed: args ? `/review ${args}` : '/review',
      },
    )
  },

  async '/doctor'(ctx) {
    if (!ctx.doctor) return ctx.notice('info', '/doctor is not available here.')
    for (const check of await doctorList(ctx, ctx.doctor)) say(ctx, check)
  },

  async '/plan'(ctx) {
    const state = ctx.state()
    const plan = state.status.plan !== true
    ctx.set({ status: { ...state.status, plan } })
    const sandbox = fullNow(state) ? 'off' : state.header.sandbox
    const commands =
      sandbox === 'on' || sandbox === 'starting'
        ? 'commands run in the sandbox with the project read-only'
        : `with the sandbox ${sandbox} no command runs`
    const line = plan
      ? `the agent investigates and proposes; edit and write are not offered, and ${commands}. /plan again leaves it.`
      : 'the agent may change files again.'
    if (state.busy) {
      ctx.notice('info', `${plan ? 'Plan mode' : 'Plan mode off'} from the next turn: ${line}`)
    } else ctx.notice('ok', plan ? `Plan mode: ${line}` : `Plan mode off: ${line}`)
    // Kept in the session, so a restart, /resume or a crash comes back in it. The mode holds in
    // memory at once; a write that fails is told after, as a command that throws is.
    await ctx.session().setPlan(plan)
  },

  async '/config'(ctx) {
    const routes = ctx.routes
    const again = () => void RUN['/config']?.(ctx, '')
    const me = (await ctx.account?.who?.().catch(() => 'unreadable' as const)) ?? null
    const ways = [
      ...(me ? [(ROUTES.find((r) => r.id === 'polytrope') as Route).label] : []),
      ...(
        await Promise.all(
          ROUTES.filter((r) => r.kind === 'key' && routes).map(async (r) => ({
            label: r.label,
            held: await heldOf(ctx, routes as NonNullable<typeof routes>, r),
          })),
        )
      )
        .filter((k) => k.held !== null)
        .map((k) => `${k.label} key`),
    ]
    const { theme, reducedMotion } = ctx.state()
    ctx.picker(
      {
        kind: 'config',
        title: 'Settings · enter changes one',
        rows: [
          { id: 'ways', label: 'Ways to run models', detail: ways.join(', ') || 'none' },
          { id: 'model', label: 'Model', detail: ctx.model() },
          {
            id: 'theme',
            label: 'Theme',
            detail: `${theme} (${theme === 'auto' ? ctx.scheme() : theme})`,
          },
          { id: 'mode', label: 'Mode at start', detail: readConfig(ctx.home).mode ?? 'ask' },
          { id: 'spinner', label: 'Still spinner', detail: reducedMotion ? 'on' : 'off' },
        ],
      },
      async (id) => {
        if (id === 'ways') return RUN['/login']?.(ctx, '')
        if (id === 'model') return RUN['/model']?.(ctx, '')
        if (id === 'theme') return RUN['/theme']?.(ctx, '')
        if (id === 'mode') return modeList(ctx, again)
        try {
          await writeConfig(ctx.home, { reducedMotion: !reducedMotion })
        } catch (error) {
          ctx.notice('warn', messageOf(error))
        }
        // The spinner stands still for this run even when it could not be saved, as the theme holds.
        ctx.set({ reducedMotion: !reducedMotion })
        again()
      },
    )
  },

  async '/theme'(ctx, args) {
    if (!args) {
      ctx.picker(
        {
          kind: 'theme',
          title: 'Theme',
          rows: THEMES.map((t) => ({
            id: t.id,
            label: t.id[0]?.toUpperCase() + t.id.slice(1),
            detail: t.id === ctx.state().theme ? `${t.detail} · in use` : t.detail,
          })),
        },
        (id) => setTheme(ctx, id as Theme),
      )
      return
    }
    const theme = THEMES.find((t) => t.id === args)?.id
    if (!theme) {
      ctx.notice('info', '/theme takes night, day or auto.')
      return
    }
    await setTheme(ctx, theme)
  },

  '/help'(ctx) {
    const width = Math.max(...COMMANDS.map((c) => `${c.name} ${c.args ?? ''}`.length))
    const rows = COMMANDS.map((c) => `  ${`${c.name} ${c.args ?? ''}`.padEnd(width)}  ${c.summary}`)
    ctx.notice('info', ['Commands:', ...rows, 'Keys:', ...KEYS.map((k) => `  ${k}`)].join('\n'))
  },

  // Not awaited: leaving waits for the commands in flight, this one among them.
  '/exit'(ctx) {
    ctx.quit().catch((error) => ctx.notice('warn', messageOf(error)))
  },
}

/**
 * Whether a submitted line runs as a command. A first word that looks like a path (a second `/`
 * or a `.`) with more after it makes a message: `/etc/hosts has a bad entry`. A leading space
 * makes any line a message.
 */
export function isCommand(text: string): boolean {
  if (!text.startsWith('/')) return false
  const [name = '', ...rest] = text.trim().split(/\s+/)
  return rest.length === 0 || !/[/.]/.test(name.slice(1))
}

/**
 * The refusal for a word that names no command with words after it (`/modle haiku`): a typo must
 * not become a paid message. Null for anything else.
 */
export function unknownCommand(text: string): string | null {
  if (!isCommand(text)) return null
  const [name = '', ...rest] = text.trim().split(/\s+/)
  if (rest.length === 0 || RUN[name]) return null
  // A lone slash is no misspelt name: say how a command is written instead.
  if (name === '/') {
    return 'A command follows / with no space. To send it as a message, start it with a space.'
  }
  return `Unknown command ${name}. To send it as a message, start it with a space.`
}

/** Runs a slash command typed in the input; `name` keeps its slash. */
export async function runCommand(ctx: CommandContext, name: string, args: string): Promise<void> {
  const run = RUN[name]
  if (run) return run(ctx, args)
  ctx.notice('info', `${name} is not a command. /help lists them.`)
}
