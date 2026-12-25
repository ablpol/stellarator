#!/usr/bin/env node
import { realpathSync, rmSync, statSync } from 'node:fs'
import { mkdtemp, readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { type Config, readConfig, savedAddress } from './config.js'
import type { ServedStart } from './machine-service/served.js'
import { PolytropeError, printable } from './polytrope/api.js'
import { type Credential, secretsOf } from './polytrope/credentials.js'
import { stellaratorHome } from './prompt.js'
import {
  DEFAULT_MODEL,
  defaultModel,
  GATEWAY_MODEL,
  reportsCost,
  shortModel,
} from './providers/prices.js'
import {
  credentialOf,
  envKey,
  type Held,
  ROUTES,
  type Route,
  routeOf,
  storeId,
  typedFor,
  wrongKeyLine,
} from './providers/routes.js'
import type { Send } from './providers/shared.js'
import type { TurnResult } from './run.js'
import type { AskRequest } from './safety/ask.js'
import { type Mode, startMode } from './safety/mode.js'
import { secretValues } from './safety/redact.js'
import { driveCase, wslDrives } from './safety/wsl.js'
import { openSession, type Session } from './session/session.js'
import type { Check, DoctorLive, Facts } from './tui/doctor.js'
import { inert, truncate } from './tui/text.js'
import { schemeFromEnv } from './tui/theme.js'

// The providers, the loop and the tools are imported where they are used: loading them takes
// longer than everything before the interface's first line, which should reach the terminal at once.
const providers = () => import('./providers/polytrope.js')

/** The package's version; a test holds `--version` equal to package.json's. */
export const VERSION = '0.2.0'

/** The kinds of request `--allow` may answer 'once' in a headless run. */
const ALLOWS = [
  'write_outside',
  'network_host',
  'unsandboxed',
  'read_secret',
  'person_files',
] as const
/** Every variable a route reads its key from, once each. */
const KEY_VARIABLES = [...new Set(ROUTES.flatMap((r) => (r.env ? [r.env] : [])))]
/** Stops a limit makes: the run ended without its reply, exit 2. */
const LIMITS = new Set(['max_steps', 'max_usd', 'max_time', 'doom_loop', 'output_cap'])
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

const HELP = `Usage: stellarator -p <prompt> [options]
       stellarator [options]
       stellarator resume [id] [options]
       stellarator export <id> [--out <path>]
       stellarator doctor [--model <provider/model>] [--base-url <url>] [--cwd <folder>]
       stellarator login [route] | login key <provider> [address] | logout [route] [--all]
       stellarator models [route] | whoami | agents | agent <name> <message | ->
       stellarator machine setup | start | stop | status | install | uninstall | approve | unpair
       stellarator machine folders list | add <path> | remove <path>

With -p, runs one turn of a coding agent in this folder: the prompt, the agent's commands and edits,
its reply. Without it, opens the interface, where you work with the agent turn by turn; resume opens
it on this folder's sessions, or goes on with the session <id>.

  -p, --print <text>        The prompt; -p - reads it from stdin.
  --prompt-file <path>      The prompt from a file, in place of -p.
  --mode <ask|auto|full>    The mode to start in. ask: what the sandbox would refuse asks you first
                            (with -p it is refused). auto: nothing asks; public sites, the .env files
                            of this folder and the folders added, and files with your uncommitted
                            work (copies kept) are allowed, the rest refused and shown. full: no
                            sandbox, for containers and CI. Without it the interface starts in the
                            mode you picked last, ask or auto; -p and piped input start in ask and
                            never read it. A folder you answered "No" for refuses auto and full.
  --no-sandbox              Another name for --mode full.
  --local                   Keep this session off remote access.
  --add-dir <folder>        Commands and edits work in that folder too (repeatable): remembered for
                            this folder as /add-dir does, for the run alone with -p or piped input.
  --allow <kinds>           With -p, allow what the sandbox would ask about, since no one is there
                            to ask: write_outside, network_host, unsandboxed, read_secret,
                            person_files (comma-separated, repeatable). Anything not allowed is refused.
                            It may be given with --mode auto: a kind it names is answered so, the
                            rest by Auto.
  --model <provider/model>  anthropic/<model>, openai-chat/<model> or polytrope/<model id> (run on
                            Polytrope: stellarator models lists them); a resumed session's own, else
                            ${GATEWAY_MODEL} when signed in with no
                            ANTHROPIC_API_KEY, else ${DEFAULT_MODEL}.
  --base-url <url>          The provider's address; a resumed session's own, else for anthropic
                            ANTHROPIC_BASE_URL, else Anthropic's.
  --effort <level>          How hard the model thinks: low, medium, high, xhigh or max; a resumed
                            session's own by default.
  --time <30s|10m|2h>       How long the run may work; the agent is told it in whole minutes. It is
                            checked between rounds: a model call in flight, one more round and the
                            final answer can pass it.
  --budget <dollars>        The most this command may spend on the model, checked between rounds the
                            same way (up to three calls can land past it). Priced models only.
  --max-steps <n>           The most rounds of tool calls.
  --output-format <format>  text (default), json (one result object) or stream-json (a line an event).
  --continue                Go on with this folder's last session.
  --resume <id|name>        Go on with that session: its id, or the name /rename gave it.
  --cwd <path>              Work in that folder.
  --plain                   The interface as plain lines, for screen readers and logs; also chosen
                            by STELLARATOR_PLAIN=1, TERM=dumb, or input or output not a terminal.
  --section                 The interface opened in the Section (ctrl+s).
  --demo                    The interface with a scripted model in a sample project: no key, and no
                            request leaves the machine.
  --version, --help

In the interface: enter sends, and while the agent works queues the message; enter on an empty line
turns the queue into a steer, taken after the next step; up on an empty input takes the queue back to
edit. esc stops the agent; esc twice opens /rewind, on keeping everything as it is; until the next
turn, /rewind can undo the last rewind. /compact [what to keep] summarizes the conversation now,
as a turn of its own that /rewind undoes; its call counts in /cost and against /budget.
/btw <question> asks aside, even while the agent works: the answer shows dim, uses no tools, is
never kept in the conversation, and its call counts in /cost and against /budget.
alt+enter, ctrl+j or \\ then enter starts a new line; so does shift+enter where the terminal speaks
the kitty keyboard protocol. / opens the commands, @ finds a file, !command
runs a command yourself, its output sent with your next message; !!command keeps it from the agent.
ctrl+o picks a step or thought to print; ctrl+c twice or ctrl+d leaves. ? on an empty input lists
every key. ctrl+s opens the Section, for a project with a test, typecheck or lint command: the run
seen along its axis, a mark for each lap of edits and checks, further in the less is open; /race 3
gives the open checks to three models at once there, each in its own git worktree. /clear starts a new session here, keeping this one for /resume; /rename <name> names it.
/effort <level> sets how hard the model thinks from the next turn, saved with the session; alt+p
opens /model over what you are typing. /model lists Polytrope's models (when signed in),
Anthropic's, the one in use and those used here before, and says what to set for a provider it
cannot reach; each provider's key goes only to its own address. /diff lists what this session changed; enter on a file prints
its diff against its bytes before the session.
ctrl+r searches what you sent before, newest first; enter puts the match in the input.
Commands run in the sandbox; what it refuses (a write outside the folder, a host, a command outside
it) shows as a card: y once, a always for this project (where offered), n no. /permissions says the
mode, this folder's trust and the sandbox's state, and lists the folders added and what you allowed
always; enter changes or forgets one. /add-dir <folder> lets commands and edits work in another folder.
/plan turns plan mode on and off: the agent investigates and proposes, edit and write are not offered,
and commands run in the sandbox with the project read-only (none run without it); /review runs in it.
-p on a session saved in plan mode runs read-only too; /plan in the interface leaves it.
/login lists every way to run models: sign in to Polytrope with a code shown in its list (esc
cancels), opening the code's page in the browser, or add, replace or remove an API key; once signed
in, a model that cannot run moves to ${GATEWAY_MODEL}. /logout signs this device out of Polytrope,
and /logout <route> removes that route's key, as stellarator login and logout do. A first start
asks how to run models, then a model, a theme and a mode; /config changes any of them later.
@path (or @path#20-45) in a message attaches the file as the read tool gives it, through the
sandbox's read rules: a .env asks first, a refused or binary file stays a path, saying why.
/jobs lists the jobs the agent left running (the status line counts them): show one's last 40 lines,
or stop it (asked to end, killed after 2 s).
/agents lists your hosted Polytrope agents; @name message sends one a message and follows its run.
Its sends and posts show as a card: y approves, n denies; esc stops following and decides nothing.
ctrl+_ undoes an edit; ctrl+k, ctrl+u and ctrl+w cut, ctrl+y puts it back. After esc clears the
input, up brings it back. A long paste or a picture is one stand-in, deleted whole. ctrl+g opens
the input in $VISUAL or $EDITOR; ctrl+z, when idle, stops it until fg. tab on a card refuses it
with what to do instead (plain mode: n and the words).
/copy copies the last reply, or a code block of it, as Markdown (/copy 2: the reply before): off ssh
with pbcopy, wl-copy, xclip or xsel, else through the terminal (OSC 52, not in plain mode); with
neither, into copy.md in the session's folder. Keys show as **** in what is copied.
/status names the session, model, sandbox and instruction files (and whether the 32 KiB cut took
one), the context the last call measured with an estimated split, and the session's files.
--time and --max-steps are for -p.

doctor, and /doctor in the interface, print one line per check, ✓ or ▲ with its fix: the version and
runtime, the sandbox (and why not), the mode a start takes and whether this folder is trusted and
wide, the key for the model by its variable's name (never its value),
the address, each key set up and where it is kept (never its value), the Polytrope sign-in, the sessions folder's permissions, git, the clipboard tools,
colours, the terminal's background answer, shift+enter (kitty keys) and $EDITOR. doctor exits 1 when
the sandbox cannot run or the model's key (or the Polytrope sign-in) is missing, 0 otherwise.

export writes a session's conversation and events, keys redacted, to ./stellarator-<id>.json or
--out <path>, and prints the path.

A key in the environment (ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, GEMINI_API_KEY) is
used with no setup and wins over a stored one; with OPENAI_BASE_URL set to another address,
OPENAI_API_KEY is that address's key and never goes to OpenAI's. stellarator login key <provider> [address] tries a key
with one request and keeps it in the keychain (else ~/.stellarator/auth); it reads the key from stdin,
never from an argument, and each key goes only to its own provider's address, never along a redirect.
stellarator logout <route> removes one; --all removes every key and the sign-in; models <route> lists
a route's models. polytrope uses
the device stellarator login signed in, at STELLARATOR_POLYTROPE_URL, and needs no key: signed in
with no ANTHROPIC_API_KEY, the default model runs on your Polytrope balance. With polytrope,
--budget counts the provider's price the gateway reports, before Polytrope's markup; a call
cut off mid-stream is billed by Polytrope at what the provider charged (its Usage page shows an
upper bound until that is known), and a call that fails mid-stream is billed too: neither --budget
nor the receipt counts them.
stellarator agent <name> - reads the message from stdin, which keeps it out of ps, or -- before a
message that starts with -. Sessions are kept in STELLARATOR_HOME, ~/.stellarator by default;
"reducedMotion": true in its config.json keeps the spinner still. Exit 0 for a reply, 2 for a
limit, 1 for an error.

stellarator machine makes this machine reachable from your other devices: setup signs in, approves
a folder, pairs it with a code a device you already use types, and starts its service (start runs
it here; install starts it with the machine). Only sessions in approved folders can be reached.
setup, folders add and remove, approve and unpair run only at a terminal you type in, and no
machine command runs under an agent's command. stellarator machine --help lists them.
`

const SIGNALS = [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
] as const

class UsageError extends Error {}
const fail = (message: string): never => {
  throw new UsageError(message)
}

/** `30s`, `10m` or `2h` in milliseconds. */
function duration(text: string): number {
  const match = /^(\d+)(s|m|h)$/.exec(text)
  if (!match || Number(match[1]) === 0) return fail(`--time takes 30s, 10m or 2h, not "${text}".`)
  return Number(match[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[match[2] as 's' | 'm' | 'h']
}

function positive(text: string, flag: string, whole = false): number {
  const n = Number(text)
  if (!Number.isFinite(n) || n <= 0 || (whole && !Number.isInteger(n))) {
    fail(`${flag} takes a ${whole ? 'whole ' : ''}number above 0, not "${text}".`)
  }
  return n
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/** The key in use, masked in anything the command prints. */
let secret = ''
/** The run's model and where its key came from, for a refusal of the key. */
let keyUsed: { model: string; from: 'env' | 'store' } | undefined
/** Polytrope's address when the run goes through its gateway: its refusals are shown as they are. */
let gatewayServer = ''
/** The receipt line with its notes, once the run's model is known; an error that spent shows it too. */
let receiptOf: ((r: TurnResult) => string) | undefined
/** Only a Polytrope run in text output shows the receipt after an error; others stay as they were. */
let receiptAfterError = false
/** The terminal's questions while the interface loads; an error before it mounts ends them. */
let terminal: ReturnType<typeof askTerminal>
/** Set once stdout's reader has gone: nothing more is written there. */
let pipeGone = false
const out = (text: string) => {
  if (!pipeGone) process.stdout.write(text)
}

/**
 * /doctor's and `stellarator doctor`'s checks: what this process finds (keys by name only, the
 * Polytrope sign-in, PATH, git, the terminal) with what is in use, and the mode a start takes.
 */
async function doctorChecks(
  live: DoctorLive,
  cwd: string,
  start: { mode: Mode; home: string; demo?: boolean },
): Promise<Check[]> {
  const demo = start.demo === true
  const [
    { checks, localFacts, modeOf },
    { IN_SESSION, storeFor },
    { polytropeServer },
    { branchOf },
    { storedTrusted },
    { wideOf },
  ] = await Promise.all([
    import('./tui/doctor.js'),
    import('./polytrope/commands.js'),
    import('./polytrope/api.js'),
    import('./tui/git.js'),
    import('./session/permissions.js'),
    import('./safety/sandbox.js'),
  ])
  const env = process.env
  const local = localFacts({ env, isTTY: Boolean(process.stdout.isTTY) })
  // Not in the demo, which reaches no keychain, nor under an agent's command, which may not use the account.
  let polytrope: Facts['polytrope'] = 'not here'
  if (!demo && !env[IN_SESSION]) {
    const server = polytropeServer(env)
    const held = await storeFor(env)
      .read(server)
      .catch(() => 'unreadable' as const)
    polytrope = held === 'unreadable' ? 'unreadable' : held ? { server } : { signedOut: server }
  }
  // The key routes that are set up, as a call would find them: a variable first, else the stored key.
  let routes: Facts['routes'] = []
  // The model's key as its run finds it, with the same rule; the saved address is where it goes.
  let modelKey: Facts['modelKey']
  let saved: string | undefined
  if (!demo) {
    const store = storeFor(env)
    const config = readConfig(stellaratorHome())
    saved = savedAddress(config)
    // In parallel: a locked keychain can take 10 s for each entry. Under an agent's command stored
    // keys read as none, as in a run.
    const found = env[IN_SESSION]
      ? []
      : await Promise.all(
          ROUTES.filter((r) => r.kind === 'key').map(async (route) => {
            const stored = needsStore(route)
              ? await store.readRoute(storeId(route, saved)).catch(() => 'unreadable' as const)
              : null
            return { route, stored, held: credentialOf(route, { env, stored, saved }) }
          }),
        )
    const route = routeOf(live.model)
    if (route?.kind === 'key') {
      const stored = found.find((r) => r.route === route)?.stored ?? null
      const held = heldBy(route, live.baseUrl, stored, config)
      modelKey =
        held === null || held === 'unreadable'
          ? held
          : held.from === 'env'
            ? 'env'
            : store.routeInFile(storeId(route, saved))
              ? 'file'
              : 'keychain'
    }
    routes = found.flatMap(({ route, held }) =>
      held === null
        ? []
        : [
            {
              label: route.label,
              ...(held === 'unreadable'
                ? { from: 'unreadable' as const }
                : held.from === 'env'
                  ? { from: 'env' as const, variable: route.env }
                  : {
                      from: store.routeInFile(storeId(route, saved))
                        ? ('file' as const)
                        : ('keychain' as const),
                    }),
            },
          ],
    )
  }
  const mode = modeOf(live.sessions)
  return checks({
    version: VERSION,
    ...local,
    env,
    model: live.model,
    baseUrl: live.baseUrl,
    saved,
    sandbox: live.sandbox,
    polytrope,
    modelKey,
    routes,
    sessions: mode === null ? null : { path: live.sessions, mode },
    inRepo: local.system('git') ? branchOf(cwd) !== null : null,
    background: live.background ?? null,
    mode: start.mode,
    folder: {
      trusted: storedTrusted(start.home, cwd),
      wide: wideOf(cwd, homedir(), start.home) !== undefined,
    },
  })
}

/** The provider keys, and every variable whose name or value says it holds a secret. */
function keysIn(env: NodeJS.ProcessEnv): string[] {
  return [
    ...KEY_VARIABLES.map((name) => env[name]).filter((key): key is string => Boolean(key)),
    ...secretValues(env),
  ]
}

const DOCTOR_USAGE =
  'Usage: stellarator doctor [--model <provider/model>] [--base-url <url>] [--cwd <folder>]'

/** `stellarator doctor`: the checks /doctor makes, for when the interface cannot start. */
async function doctorCommand(args: string[]): Promise<number> {
  let values: { model?: string; 'base-url'?: string; cwd?: string; help?: boolean }
  try {
    values = parseArgs({
      args,
      options: {
        model: { type: 'string' },
        'base-url': { type: 'string' },
        cwd: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    }).values
  } catch {
    return fail(DOCTOR_USAGE)
  }
  if (values.help) {
    out(`${DOCTOR_USAGE}\n`)
    return 0
  }
  const cwd = folderOf(values.cwd)
  const home = stellaratorHome()
  // The sandbox as a turn would open it, with a throwaway session folder: the doctor opens no session.
  const sessionDir = await mkdtemp(join(tmpdir(), 'stellarator-doctor-'))
  let sandbox: DoctorLive['sandbox']
  try {
    const { openContainment } = await import('./safety/containment.js')
    const containment = await openContainment({ cwd, home, sessionDir })
    sandbox = containment.sandbox
    await containment.close()
  } catch (error) {
    sandbox = { unavailable: error instanceof Error ? error.message : String(error) }
  } finally {
    rmSync(sessionDir, { recursive: true, force: true })
  }
  const { doctorText } = await import('./tui/doctor.js')
  const { projectDir } = await import('./session/session.js')
  const list = await doctorChecks(
    {
      model: values.model ?? (await modelByDefault(cwd, values['base-url'], readStoredSecrets)),
      baseUrl: values['base-url'],
      sandbox,
      sessions: projectDir(home, cwd),
    },
    cwd,
    // What a start at a terminal takes: it takes no --mode.
    { mode: startMode(home), home },
  )
  // A line may hold a key, as an address's path can: each key in use is masked as the interface
  // masks it, the shorter stand-ins (EMPTY, ollama) left alone so ordinary words stay whole.
  let text = doctorText(list)
  for (const key of keysIn(process.env).filter((k) => k.length >= 16)) {
    text = text.split(key).join('****')
  }
  out(`${text}\n`)
  // A script can tell a setup that cannot work (no sandbox, no key or sign-in) from one with warnings.
  return list.some((c) => c.needed) ? 1 : 0
}

const EXPORT_USAGE = 'Usage: stellarator export <id> [--out <path>]'

/**
 * What to redact of the stored credentials, whatever the model, as the provider keys are: a command
 * outside the sandbox can read them. The current server's token, and the keychain value an earlier
 * version kept, which holds the token in base64; and every token the credential files hold, another
 * server's too, since a command reads those files whole. Of the current server, none when none is
 * stored or it cannot be read; `unreadable` when the keychain did not answer (locked, or past its 10 s).
 * `signed`: a credential for the current server was read, so the default model can run on it.
 */
async function readStoredSecrets(): Promise<{
  secrets: string[]
  unreadable: boolean
  signed: boolean
  /** The key kept for each key route; none under an agent's command. */
  routes: Record<string, string | 'unreadable'>
  /** The saved address the openai-chat key was read for. */
  saved?: string
}> {
  // Never rejects: it starts before anything waits on it, and a bad STELLARATOR_POLYTROPE_URL
  // (bad_server) means no token for this server; a polytrope model says so where it signs in.
  let files: string[] = []
  const routes: Record<string, string | 'unreadable'> = {}
  try {
    const [{ storeFor, IN_SESSION }, { polytropeServer }] = await Promise.all([
      import('./polytrope/commands.js'),
      import('./polytrope/api.js'),
    ])
    const store = storeFor(process.env)
    files = [...store.inFiles().flatMap(secretsOf), ...store.routesInFiles()]
    const saved = savedAddress(readConfig(stellaratorHome()))
    // Every key route, whether config.json lists it or not: a command outside the sandbox can read any.
    const keyRoutes = process.env[IN_SESSION] ? [] : ROUTES.filter((r) => r.kind === 'key')
    // In parallel: a locked keychain can take 10 s for each entry.
    const [stored, kept] = await Promise.all([
      store.read(polytropeServer(process.env)),
      Promise.all(keyRoutes.map((r) => store.readRoute(storeId(r, saved)))),
    ])
    keyRoutes.forEach((r, i) => {
      const value = kept[i]
      if (value !== null && value !== undefined) routes[r.id] = value
    })
    const keys = Object.values(routes).filter((v) => v !== 'unreadable')
    if (stored === 'unreadable')
      return {
        secrets: [...new Set([...keys, ...files])],
        unreadable: true,
        signed: false,
        routes,
        saved,
      }
    return {
      secrets: [...new Set([...(stored ? secretsOf(stored) : []), ...keys, ...files])],
      unreadable: false,
      signed: stored !== null,
      routes,
      saved,
    }
  } catch {
    return { secrets: files, unreadable: false, signed: false, routes: {} }
  }
}

type Stored = Awaited<ReturnType<typeof readStoredSecrets>>

/** Whether the stored key may decide: an exported variable settles every key route but another address. */
const needsStore = (route: Route) => route.id === 'openai-chat' || !envKey(route, process.env)

const heldBy = (
  route: Route,
  url: string | undefined,
  stored: string | null | 'unreadable',
  config: Config,
) =>
  credentialOf(route, {
    env: process.env,
    stored,
    typed: typedFor(route, url),
    saved: route.id === 'openai-chat' ? savedAddress(config) : undefined,
  })

/**
 * The key `route` uses for a call at `url` (typed or recorded; none: its own or the saved address),
 * or the line saying why there is none: the keychain's, the variable's, or `none`.
 */
function keyFor(
  route: Route,
  url: string | undefined,
  stored: string | null | 'unreadable',
  config: Config,
  none: string,
): Held | string {
  const typed = typedFor(route, url)
  const held = heldBy(route, url, stored, config)
  if (held === 'unreadable')
    return `The keychain could not be read, so the ${route.label} key cannot be used. Unlock it and try again.`
  if (held) return held
  // The variable's key goes only to a typed address, never to the one saved with the stored key.
  const saved = savedAddress(config)
  if (route.id === 'openai-chat' && saved && !typed && !process.env.STELLARATOR_SESSION)
    return `No key is saved for ${saved}. /login saves one; OPENAI_API_KEY goes only to an address typed with --base-url.`
  if (route.id === 'openai' && process.env.OPENAI_API_KEY && !envKey(route, process.env))
    return "OPENAI_BASE_URL is set, so OPENAI_API_KEY is that address's key and is not sent to OpenAI: run openai-chat/<model> with --base-url, or unset OPENAI_BASE_URL."
  // A stored Anthropic key waits for its own address: say which address stops it.
  if (route.id !== 'anthropic' || typeof stored !== 'string' || !typed) return none
  return url
    ? "The saved Anthropic key goes only to Anthropic's address, and this run is at another: run without that address, or set ANTHROPIC_API_KEY."
    : "The saved Anthropic key goes only to Anthropic's address, and ANTHROPIC_BASE_URL is set: unset it, or set ANTHROPIC_API_KEY."
}

/**
 * The model when none is given or resumed: the remembered one (`config.model`) when its route can
 * run now or its key is in a keychain that did not answer, else prices.ts's rule. The stored
 * credential is waited for only when no key in the environment decides it, so a key's run starts
 * without the keychain.
 */
const modelByDefault = async (
  cwd: string,
  baseUrl: string | undefined,
  read: () => Promise<Stored>,
) => {
  const config = readConfig(stellaratorHome())
  const { storedModel } = await import('./session/permissions.js')
  for (const model of [storedModel(stellaratorHome(), cwd), config.model]) {
    const route = model ? routeOf(model) : undefined
    // Kept only where the start would accept it, and not for the account under an agent's command.
    if (!model || !route || modelProblem(model, baseUrl, savedAddress(config)) !== null) continue
    if (route.id === 'polytrope') {
      const { signed, unreadable } = await read()
      if (!process.env.STELLARATOR_SESSION && (signed || unreadable)) return model
    } else {
      const stored = needsStore(route) ? ((await read()).routes[route.id] ?? null) : null
      if (heldBy(route, baseUrl, stored, config)) return model
    }
  }
  return defaultModel({
    env: process.env,
    baseUrl,
    signed: !process.env.ANTHROPIC_API_KEY && (await read()).signed,
  })
}
const storedSecrets = async () => (await readStoredSecrets()).secrets

async function exportCommand(args: string[]): Promise<number> {
  let parsed: { values: { out?: string; help?: boolean }; positionals: string[] }
  try {
    parsed = parseArgs({
      args,
      options: { out: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
    })
  } catch {
    return fail(EXPORT_USAGE)
  }
  const { values, positionals } = parsed
  if (values.help) {
    out(`${EXPORT_USAGE}\n`)
    return 0
  }
  const [id] = positionals
  if (id === undefined || positionals.length > 1) fail(EXPORT_USAGE)
  const cwd = realpathSync(process.cwd())
  const { exportSession } = await import('./session/export.js')
  // The device token, when one is stored, is redacted as the provider keys are.
  const secrets = await storedSecrets()
  out(
    `${await exportSession({ home: stellaratorHome(), cwd, id: id as string, out: values.out, secrets })}\n`,
  )
  return 0
}

const OPTIONS = {
  print: { type: 'string', short: 'p' },
  'prompt-file': { type: 'string' },
  model: { type: 'string' },
  'base-url': { type: 'string' },
  effort: { type: 'string' },
  time: { type: 'string' },
  budget: { type: 'string' },
  'max-steps': { type: 'string' },
  'output-format': { type: 'string', default: 'text' },
  continue: { type: 'boolean' },
  resume: { type: 'string' },
  cwd: { type: 'string' },
  mode: { type: 'string' },
  'no-sandbox': { type: 'boolean' },
  local: { type: 'boolean' },
  'add-dir': { type: 'string', multiple: true },
  allow: { type: 'string', multiple: true },
  plain: { type: 'boolean' },
  demo: { type: 'boolean' },
  section: { type: 'boolean' },
  version: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const
type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values']

/**
 * `--cwd` or the current folder as its real path, on a Windows drive as the drive spells it; a usage error when it
 * is not a folder.
 */
function folderOf(path: string | undefined): string {
  let cwd = resolve(path ?? process.cwd())
  try {
    cwd = driveCase(realpathSync(cwd), wslDrives())
    if (!statSync(cwd).isDirectory()) throw new Error()
  } catch {
    fail(`${cwd} is not a folder.`)
  }
  return cwd
}

/** The mode the flags ask for: `--mode`, or `--no-sandbox` as another name for `--mode full`; none when neither. */
function modeOf(values: Values): Mode | undefined {
  const mode = values.mode
  if (mode !== undefined && mode !== 'ask' && mode !== 'auto' && mode !== 'full')
    fail(`--mode takes ask, auto or full, not "${mode}".`)
  if (values['no-sandbox'] && mode !== undefined && mode !== 'full')
    fail('--no-sandbox is --mode full: give one of them.')
  return values['no-sandbox'] ? 'full' : (mode as Mode | undefined)
}

/**
 * The real path of each `--add-dir` not added already, each checked as `/add-dir` checks it: a folder that is not
 * there, or that may not be added, is a usage error with its line.
 */
async function addedFolders(given: string[] | undefined, cwd: string, home: string) {
  if (!given?.length) return []
  const [{ addable, tilde }, { storedFolders }] = await Promise.all([
    import('./safety/sandbox.js'),
    import('./session/permissions.js'),
  ])
  const stored = storedFolders(home, cwd)
  const added: string[] = []
  for (const path of given) {
    let real: string
    try {
      real = driveCase(realpathSync(resolve(path)), wslDrives())
    } catch {
      return fail(`${tilde(resolve(path))} is not there.`)
    }
    if (stored.includes(real) || added.includes(real)) continue
    const verdict = addable(real, {
      start: cwd,
      home: homedir(),
      stellaratorHome: home,
      folders: [...stored, ...added],
    })
    if (verdict !== true) fail(verdict)
    added.push(real)
  }
  return added
}

/** `anthropic` of `anthropic/claude-haiku-5-5`. */
const providerOf = (model: string | undefined) => model?.split('/')[0]

/**
 * The base URL for a model: `--base-url`, else the resumed session's own, but only when that was
 * recorded for the same provider, since the address is where the provider's key is sent.
 */
function baseUrlFor(model: string, given: string | undefined, resumed?: Session) {
  if (given !== undefined) return given
  return providerOf(resumed?.model) === providerOf(model) ? resumed?.meta.baseUrl : undefined
}

/** The line that says why a `provider/model` cannot run, or null when it can. */
function modelProblem(
  modelName: string,
  baseUrl: string | undefined,
  saved?: string,
): string | null {
  const [provider, ...rest] = modelName.split('/')
  const route = ROUTES.find((r) => r.id === provider)
  if (!route || rest.join('/') === '') {
    const takes = ROUTES.map((r) =>
      r.id === 'polytrope' ? 'polytrope/<model id>' : `${r.id}/<model>`,
    )
    return `--model takes ${takes.slice(0, -1).join(', ')} or ${takes.at(-1)}, not "${modelName}".`
  }
  if (route.id === 'polytrope' && baseUrl)
    return 'polytrope takes its address from STELLARATOR_POLYTROPE_URL.'
  if (route.baseUrl && baseUrl)
    return `${route.id} takes no --base-url: its key goes to ${route.label}'s address only. For another address use openai-chat/<model> with --base-url.`
  if (route.id === 'openai-chat' && !baseUrl && !saved) return 'openai-chat needs --base-url.'
  return null
}

/** The terminal's answer to OSC 11, ended by BEL or ST. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the answer is made of control characters.
const OSC11_REPLY = /\x1b\]11;[^\x07\x1b]*(?:\x07|\x1b\\)/

/** Its answer to the kitty keyboard query (`CSI ? u`): the flags now on. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the answer starts with a control character.
const KITTY_REPLY = /\x1b\[\?\d+u/

/**
 * Asks the terminal whether it speaks the kitty keyboard protocol and, with `colour`, its
 * background colour (OSC 11) while the interface loads, in raw mode so the answers are not echoed.
 * The keyboard is asked first: a terminal answers in order, so its answer is in by the time the
 * colour's ends the wait. The function returned stops listening and gives the answers heard,
 * waiting at most `ms` for the answer to the last question asked when it has not come yet
 * (synchronously done when `ms` is 0). Keys typed meanwhile are put back for the interface to
 * read, the keyboard's answer among them: Ink takes it out as it does the answer to its own query.
 * An answer that comes later is dropped by Ink (the keyboard's) or by the view's keys (the
 * colour's).
 */
function askTerminal(
  colour: boolean,
): ((ms?: number) => Promise<{ background: string; kittyKeys: boolean }>) | undefined {
  const { stdin, stdout } = process
  if (!stdin.isTTY || !stdout.isTTY) return undefined
  let heard = ''
  const onData = (chunk: Buffer) => {
    heard += chunk.toString('latin1')
  }
  stdin.setRawMode(true)
  stdin.on('data', onData)
  stdout.write(colour ? '\x1b[?u\x1b]11;?\x07' : '\x1b[?u')
  const last = colour ? OSC11_REPLY : KITTY_REPLY
  return (ms = 0) =>
    new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined
      const finish = () => {
        clearTimeout(timer)
        stdin.off('data', check)
        stdin.off('data', onData)
        stdin.pause()
        const typed = heard.replace(OSC11_REPLY, '')
        if (typed) stdin.unshift(Buffer.from(typed, 'latin1'))
        resolve({
          background: OSC11_REPLY.exec(heard)?.[0] ?? '',
          kittyKeys: KITTY_REPLY.test(heard),
        })
      }
      const check = () => {
        if (last.test(heard)) finish()
      }
      if (ms <= 0 || last.test(heard)) return finish()
      timer = setTimeout(finish, ms)
      stdin.on('data', check)
    })
}

/** A new temporary folder, removed when the process leaves. */
async function throwaway(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'stellarator-demo-home-'))
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/**
 * The interface. A missing key does not stop it from opening: the provider is built when a message
 * is sent, and the interface shows the line saying what to set.
 */
async function interactive(
  values: Values,
  pickSession: boolean,
  /** Started by the machine's service for another device (`stellarator machine session`). */
  served?: ServedStart,
): Promise<number> {
  const demo = values.demo === true
  // The stored device token is read alongside the rest of startup (a locked keychain can take
  // seconds); every model call and hosted agent waits for it below. The demo reaches no keychain.
  const secretsRead = demo
    ? Promise.resolve<Stored>({ secrets: [], unreadable: false, signed: false, routes: {} })
    : readStoredSecrets()
  for (const flag of ['time', 'max-steps'] as const) {
    if (values[flag] !== undefined)
      fail(`--${flag} is for -p; in the interface, esc stops the agent.`)
  }
  if (values.allow !== undefined) fail('--allow is for -p, where no one is there to ask.')
  if (values.effort !== undefined && !EFFORTS.includes(values.effort)) {
    fail(`--effort takes low, medium, high, xhigh or max, not "${values.effort}".`)
  }
  if (values.continue && values.resume) fail('Pass --continue or --resume, not both.')
  const asked = modeOf(values)
  const given = demo && values.cwd === undefined ? undefined : folderOf(values.cwd)
  const budgetUsd = values.budget === undefined ? undefined : positive(values.budget, '--budget')
  // A plain --demo works in a folder that goes when it leaves: its session and history go too,
  // into a folder of their own beside it, rather than into the person's STELLARATOR_HOME. Not
  // inside the project, where a rewind would list them as changed by commands.
  const temporary = demo && given === undefined
  const home = temporary ? await throwaway() : stellaratorHome()
  const resume = values.continue ? 'last' : values.resume
  const plain =
    served !== undefined ||
    values.plain === true ||
    process.env.STELLARATOR_PLAIN === '1' ||
    process.env.TERM === 'dumb' ||
    !process.stdout.isTTY ||
    !process.stdin.isTTY
  if (values.section && plain)
    fail('--section draws on a terminal window; there is none here, or plain lines were asked for.')
  // The terminal is asked its keyboard and its colours now and answers while the session opens and
  // the interface loads; one that has not said its colours by then is given 80 ms more (amendment
  // 4). COLORFGBG says the colours without asking.
  terminal = plain ? undefined : askTerminal(!schemeFromEnv(process.env))
  const demoModule = demo ? await import('./tui/demo.js') : undefined
  // The demo's sample project: in a new temporary folder, or in --cwd when that is empty.
  const cwd = demoModule
    ? realpathSync(await demoModule.demoProject(given).catch((error: Error) => fail(error.message)))
    : (given as string)
  // As in -p, a resumed session is opened first (it says the model), a new one only once the flags
  // are known to be right, so a mistake leaves no empty session behind. A lock held by another
  // process is a usage error: one line naming it.
  const opening = () =>
    openSession({
      home,
      cwd,
      resume,
      ...(values.local && { local: true as const }),
      ...(served && { served: true as const }),
    }).catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)))
  const resumed = resume === undefined ? undefined : await opening()
  const modelName = demo
    ? 'demo/scripted'
    : (values.model ??
      resumed?.model ??
      (await modelByDefault(cwd, values['base-url'], () => secretsRead)))
  const effort = values.effort ?? resumed?.meta.effort
  const baseUrl = baseUrlFor(modelName, values['base-url'], resumed)
  // The saved address is not a typed one: it is read where a call is made and is never put in meta.json.
  const saved = demo ? undefined : savedAddress(readConfig(home))
  const problem = demo ? null : modelProblem(modelName, baseUrl, saved)
  if (problem) fail(problem)
  const bare = modelName.slice(modelName.indexOf('/') + 1)
  if (
    budgetUsd !== undefined &&
    !demo &&
    !reportsCost(modelName, modelName.startsWith('openai-chat/') ? (baseUrl ?? saved) : baseUrl)
  ) {
    fail(`The cost of ${bare} cannot be known, so --budget cannot hold.`)
  }
  // Checked before a new session is opened; the interface adds them once its sandbox opens.
  const addDirs = await addedFolders(values['add-dir'], cwd, home)
  const session = resumed ?? (await opening())
  const meta = session.meta
  // Kept local is kept from every other device, a resume from afar too.
  if (served && meta.local)
    fail(`Session ${session.id} is kept local, so it is not opened from afar.`)
  if (meta.model !== modelName || meta.effort !== effort || meta.baseUrl !== baseUrl) {
    await session.setModel(modelName, { effort, baseUrl })
  }
  if (served?.plan) await session.setPlan(true)
  // A script's mode comes from flags only: the config is not read for piped input. From afar it is Ask.
  const mode: Mode = asked ?? (process.stdin.isTTY && !served ? startMode(home) : 'ask')

  if (!plain) {
    // The first paint, before React loads: real content that stays in scrollback, in the
    // terminal's own colour, dimmed, since the theme is not known yet.
    const user = process.env.HOME
    const where =
      user && (cwd === user || cwd.startsWith(`${user}/`)) ? `~${cwd.slice(user.length)}` : cwd
    // The folder and the model are the person's own text: shown inert, and cut by columns, not
    // characters, so a wide path does not wrap.
    // Whether the sandbox can run is known once it opens, which the status line then says. Full access is given
    // at once only to a folder recorded as trusted.
    // Loaded only then: the first paint waits for nothing else.
    const full =
      mode === 'full' &&
      (await import('./session/permissions.js')).storedTrusted(home, cwd) === true
    const shown = demo ? ' · demo' : full ? ' · sandbox off' : ''
    // Where the view starts its line and its text (view/wall.ts), so the two read as one drawing.
    const start = ` ◎${' '.repeat((process.stdout.columns || 80) >= 72 ? 4 : 2)}`
    const line = inert(
      `${start}polytrope stellarator ${VERSION} · ${where}${shown} · ${shortModel(modelName)}`,
    )
    out(`\x1b[2m${truncate(line, Math.max(1, (process.stdout.columns || 80) - 2))}\x1b[22m\n`)
  }
  // React's development build checks every render; a person's terminal runs the production one.
  process.env.NODE_ENV ??= 'production'
  // Loading the interface keeps the process busy, so it starts only once the header is out.
  const [
    { folderTrust, runInterface },
    { accountModels, polytropeSend },
    { GUARD_LINE, IN_SESSION, forgetToken, login, logout, signedIn, storeFor, whoIs },
    { hostedAgents },
  ] = await Promise.all([
    import('./tui/index.js'),
    providers(),
    import('./polytrope/commands.js'),
    import('./polytrope/agents.js'),
  ])
  // Masked wherever the interface shows them; the environment does not change while it runs.
  const keys = keysIn(process.env)
  // The stored credential's values too, whatever the model; and the new one's after a /login.
  const note = (values: string[]) => {
    for (const value of values) if (!keys.includes(value)) keys.push(value)
  }
  const noteToken = async () => note(demo ? [] : await storedSecrets())
  /** Settles once the token read at startup is among the keys: a turn's redactor waits for it. */
  const tokenNoted = secretsRead.then((read) => {
    note(read.secrets)
    return { unreadable: read.unreadable }
  })
  // The first run: no setup in the config, at a terminal on both ends; not the demo, nor a resumed or
  // chosen session, nor under an agent's command. A model given with --model does not matter.
  const firstRun =
    !demo &&
    !served &&
    resume === undefined &&
    !pickSession &&
    !process.env[IN_SESSION] &&
    process.stdin.isTTY === true &&
    process.stdout.isTTY === true &&
    readConfig(home).setup === undefined
  // The folder's trust: read here, asked by the interface where someone can answer. Not in the demo. From afar
  // nobody can answer: a folder never answered is not trusted, so its instruction files wait for the terminal's yes.
  const read = demo ? undefined : await folderTrust(home, cwd)
  const trust = read && served ? { ...read, now: read.now ?? false } : read
  return runInterface({
    version: VERSION,
    home,
    cwd,
    session,
    model: modelName,
    baseUrl,
    budgetUsd,
    demo,
    throwaway: temporary,
    ...(values.local && { local: true as const }),
    plain,
    pickSession,
    section: values.section === true,
    firstRun,
    terminal,
    send: demoModule?.demoSend,
    // The store gives the session's own address (recorded above for this one), by baseUrlFor's
    // rule, else the one given here for its provider.
    async sendFor(model, url, hooks) {
      await tokenNoted
      const [provider] = model.split('/')
      if (provider === 'demo') throw new Error('The scripted model runs only with --demo.')
      // Read for each call, so a saved address or key since counts.
      const config = readConfig(home)
      const why = modelProblem(model, url, savedAddress(config))
      if (why) throw new Error(why.replace(/^--model takes/, 'A model is'))
      if (provider === 'polytrope') {
        // As with -p: refused under an agent's command, and read from the store for each turn,
        // so a login or logout since counts.
        if (process.env[IN_SESSION]) throw new Error(GUARD_LINE)
        return signedIn().then(({ server, credential }) => {
          note(secretsOf(credential))
          return polytropeSend({
            server,
            token: credential.token,
            retryRestart: hooks?.retryRestart,
            onRestart: hooks?.onRestart,
            onShrunk: hooks?.onShrunk,
            onFunding: hooks?.onFunding,
            onSignedOut: async () => {
              await forgetToken(process.env, server, credential.token).catch(() => {})
            },
          })
        })
      }
      const route = routeOf(model) as Route
      const stored =
        needsStore(route) && !demo && !process.env[IN_SESSION]
          ? await storeFor(process.env).readRoute(storeId(route, savedAddress(config)))
          : null
      if (typeof stored === 'string') note([stored])
      const held = keyFor(
        route,
        url,
        stored,
        config,
        `${route.env} is not set. /login signs in to Polytrope instead, or set the key and start again.`,
      )
      if (typeof held === 'string') throw new Error(held)
      // Only what credentialOf decided: the address is never a typed one, by the route's own rule.
      return {
        send: route.send({ apiKey: held.key, baseUrl: held.baseUrl, ...hooks }),
        from: held.from,
      }
    },
    secrets: () => keys,
    secretsReady: () => tokenNoted,
    // None in the demo or under an agent's command, where signing in is not offered; null when not
    // signed in, so /model says how. The demo reaches neither the keychain nor the network.
    async accountModels() {
      if (demo || process.env[IN_SESSION]) return []
      const signed = await signedIn().catch(() => undefined)
      return signed ? accountModels(signed.server, signed.credential.token) : null
    },
    // As accountModels: none in the demo or under an agent's command, and none when not signed in.
    async balance() {
      if (demo || process.env[IN_SESSION]) return null
      const signed = await signedIn().catch(() => undefined)
      if (!signed) return null
      const { funds } = await import('./polytrope/account.js')
      return funds(signed.server, signed.credential.token)
    },
    // Not in the demo, and not under an agent's command: plain mode runs piped lines, so an agent
    // could sign the person out, or print a live code and the sign-in back to the model provider.
    ...(!demo &&
      !process.env[IN_SESSION] && {
        account: {
          login: async ({ signal, onCode, say }) => {
            const code = await login({ env: process.env, err: say, signal, onCode })
            await noteToken()
            return code
          },
          logout: (say) => logout({ env: process.env, err: say }),
          who: () => whoIs(process.env),
        },
        routes: (() => {
          const store = storeFor(process.env)
          return {
            read: (id: string) => store.readRoute(id),
            save: (id: string, value: string) => store.saveRoute(id, value),
            remove: (id: string) => store.removeRoute(id),
            where: (id: string) =>
              store.routeInFile(id) ? ('file' as const) : ('keychain' as const),
            env: process.env,
            keychain: store.keychain,
            note: (secret: string) => note([secret]),
          }
        })(),
        // Each call reads the credential again, so a /login or /logout since counts; its token is
        // masked wherever the interface shows text.
        agents: hostedAgents(async () => {
          await tokenNoted
          const { server, credential } = await signedIn()
          note(secretsOf(credential))
          return { server, token: credential.token }
        }),
      }),
    // The demo offers no modes.
    doctor: (live) => doctorChecks(live, cwd, { mode: demo ? 'ask' : mode, home, demo }),
    ...(trust && { trust }),
    mode,
    addDirs,
    ...(served && {
      served: {
        ticket: served.ticket,
        text: served.text,
        images: served.images,
        from: served.from,
      },
    }),
    // Always, the demo too: the mode decides turn by turn whether a turn has it, so leaving Full access needs no
    // restart.
    contain: async (sessionDir: string, at = cwd) =>
      (await import('./safety/containment.js')).openContainment({ cwd: at, home, sessionDir }),
  })
}

/**
 * `stellarator machine session` (in no help): a session the machine's service starts for another device, its start
 * one line on stdin. Never under a session's own commands, and never in a folder that is now a link: the service
 * checked the folder it named, not what the link points to.
 */
async function servedSession(): Promise<number> {
  const { IN_SESSION } = await import('./polytrope/commands.js')
  if (process.env[IN_SESSION])
    fail('A session from afar is started by the service, not in a session.')
  const { readStart } = await import('./machine-service/served.js')
  const start = await readStart(process.stdin).catch((error: Error) => fail(error.message))
  let real: string | undefined
  try {
    real = realpathSync(start.cwd)
  } catch {}
  if (real !== start.cwd) fail('The folder is not the one named: no session starts there.')
  return interactive(
    {
      'output-format': 'text',
      cwd: start.cwd,
      model: start.model,
      effort: start.effort,
      resume: start.resume,
    },
    false,
    start,
  )
}

/** `stellarator machine …`, at this process's terminal: ^C ends a question or the service. */
async function machineCommandOf(argv: string[]): Promise<number> {
  const { machineCommand, terminalAsker } = await import('./machine-service/commands.js')
  const ctrlC = new AbortController()
  const onSigint = () => ctrlC.abort()
  process.once('SIGINT', onSigint)
  const err = (text: string) => void process.stderr.write(text)
  const asker = terminalAsker({ input: process.stdin, err, signal: ctrlC.signal })
  try {
    return await machineCommand(argv, {
      terminal: Boolean(process.stdin.isTTY && process.stderr.isTTY),
      ask: asker.ask,
      version: VERSION,
      signal: ctrlC.signal,
      err,
    })
  } finally {
    asker.close()
    process.off('SIGINT', onSigint)
  }
}

async function main(): Promise<number> {
  let argv = process.argv.slice(2)
  if (argv[0] === 'machine' && argv[1] === 'session' && argv.length === 2) return servedSession()
  // In no help: what the machine's service reads from the person's shell, between two markers.
  if (argv[0] === 'machine' && argv[1] === 'env' && argv.length === 3) {
    const marker = argv[2] as string
    process.stdout.write(`${marker}${JSON.stringify(process.env)}${marker}`)
    return 0
  }
  if (argv[0] === 'machine') return machineCommandOf(argv.slice(1))
  if (argv[0] === 'export') return exportCommand(argv.slice(1))
  if (argv[0] === 'doctor') return doctorCommand(argv.slice(1))
  // The account's commands, loaded only for a word that may be one: not before the interface.
  if (argv[0] !== undefined && !argv[0].startsWith('-') && argv[0] !== 'resume') {
    const sub = (await import('./polytrope/commands.js')).polytropeCommand(argv)
    if (sub) return sub
  }
  // `resume <id>` is `--resume <id>`; `resume` alone opens the interface on the list of sessions.
  let pickSession = false
  if (argv[0] === 'resume') {
    const id = argv[1]
    if (id !== undefined && !id.startsWith('-')) argv = ['--resume', id, ...argv.slice(2)]
    else {
      argv = argv.slice(1)
      pickSession = true
    }
  }
  const { values } = parseArgs({ args: argv, options: OPTIONS })
  if (values.help) {
    out(HELP)
    return 0
  }
  if (values.version) {
    out(`${VERSION}\n`)
    return 0
  }
  if (values.print === undefined && values['prompt-file'] === undefined) {
    return interactive(values, pickSession)
  }
  // -p has no list to pick from, and running a new session instead would surprise.
  if (pickSession) {
    fail(
      'resume with -p needs a session: stellarator resume <id> -p, or --continue for the last one.',
    )
  }
  if (values.print !== undefined && values['prompt-file'] !== undefined) {
    fail('Give the prompt with -p or with --prompt-file, not both.')
  }
  for (const flag of ['plain', 'demo', 'section'] as const) {
    if (values[flag]) fail(`--${flag} is for the interactive interface, not for -p.`)
  }
  // Read alongside the rest of startup; the turn below waits for it, and the default model may.
  const secretsRead = readStoredSecrets()
  const allowed = new Set<AskRequest['kind']>()
  for (const kind of (values.allow ?? []).flatMap((list) => list.split(','))) {
    if (!(ALLOWS as readonly string[]).includes(kind)) {
      fail(`--allow takes ${ALLOWS.slice(0, -1).join(', ')} or ${ALLOWS.at(-1)}, not "${kind}".`)
    }
    allowed.add(kind as AskRequest['kind'])
  }
  // Never config.mode: a script's mode comes from its command line alone.
  const mode = modeOf(values)
  if (allowed.size > 0 && mode === 'full')
    fail(
      `--allow has no effect with ${values['no-sandbox'] ? '--no-sandbox' : '--mode full'}; drop one.`,
    )
  if (values.effort !== undefined && !EFFORTS.includes(values.effort)) {
    fail(`--effort takes low, medium, high, xhigh or max, not "${values.effort}".`)
  }

  if (values.continue && values.resume) fail('Pass --continue or --resume, not both.')
  const cwd = folderOf(values.cwd)
  // Trust is never asked here. A folder answered "No" loads none of its instruction files and runs in Ask only; one
  // never answered runs as before. An unreadable answer trusts nothing, and says why.
  let unreadable: string | undefined
  const trusted = await (await import('./session/permissions.js'))
    .openPermissions(stellaratorHome(), cwd)
    .then(
      (permissions) => permissions.trusted !== false,
      (error: Error) => {
        unreadable = error.message
        return false
      },
    )
  if (!trusted && (mode === 'auto' || mode === 'full')) {
    const name =
      mode === 'auto'
        ? 'Auto'
        : `Full access (${values['no-sandbox'] ? '--no-sandbox' : '--mode full'})`
    fail(
      unreadable === undefined
        ? `${name} is for folders you trust, and this one was answered "No". Run stellarator here at a terminal to change that.`
        : `${name} is for folders you trust, and this folder's answer could not be read. ${unreadable}`,
    )
  }
  // For this run only: checked before anything is opened.
  const addDirs = await addedFolders(values['add-dir'], cwd, stellaratorHome())
  // A resumed session is opened first: it goes on with what it ran with unless a flag says
  // otherwise. A new one is opened only once everything else is known to be right, so a mistake
  // leaves no empty session behind for --continue to find.
  const resumed =
    values.continue || values.resume !== undefined
      ? await openSession({
          home: stellaratorHome(),
          cwd,
          resume: values.continue ? 'last' : values.resume,
          ...(values.local && { local: true as const }),
        })
      : undefined
  const modelName =
    values.model ??
    resumed?.model ??
    (await modelByDefault(cwd, values['base-url'], () => secretsRead))
  const effort = values.effort ?? resumed?.meta.effort
  const [provider, ...rest] = modelName.split('/')
  const model = rest.join('/')
  const baseUrl = baseUrlFor(modelName, values['base-url'], resumed)
  const config = readConfig(stellaratorHome())
  const saved = savedAddress(config)
  const problem = modelProblem(modelName, baseUrl, saved)
  if (problem) fail(problem)
  const route = routeOf(modelName) as Route
  const format = values['output-format']
  if (format !== 'text' && format !== 'json' && format !== 'stream-json') {
    fail(`--output-format takes text, json or stream-json, not "${format}".`)
  }
  const timeMs = values.time === undefined ? undefined : duration(values.time)
  const budgetUsd = values.budget === undefined ? undefined : positive(values.budget, '--budget')
  const maxSteps =
    values['max-steps'] === undefined
      ? undefined
      : positive(values['max-steps'], '--max-steps', true)
  // A cap on money needs each call's cost: an unpriced model reports none, nor does an openai-chat endpoint
  // that is not OpenRouter. The gateway and OpenRouter report one for every completed call, and runTurn ends
  // a run on one without.
  if (
    budgetUsd !== undefined &&
    !reportsCost(modelName, provider === 'openai-chat' ? (baseUrl ?? saved) : baseUrl)
  ) {
    fail(
      `The cost of ${model} cannot be known, so --budget cannot hold; use --time or --max-steps instead.`,
    )
  }
  let signed: { server: string; credential: Credential } | undefined
  let held: Held | undefined
  if (provider === 'polytrope') {
    const { GUARD_LINE, IN_SESSION, signedIn } = await import('./polytrope/commands.js')
    if (process.env[IN_SESSION]) fail(GUARD_LINE)
    signed = await signedIn()
  }
  gatewayServer = signed?.server ?? ''
  if (!signed) {
    const read = await secretsRead
    // The key was picked for the address config.json named then: one named since gets none.
    const stored =
      needsStore(route) && (route.id !== 'openai-chat' || read.saved === saved)
        ? (read.routes[route.id] ?? null)
        : null
    // Only what works here: a sign-in never changes a model given, resumed or with --base-url,
    // so the line names the gateway model when the machine is signed in already; an agent's
    // command may not use the account at all.
    const none = async () => {
      const [read, { IN_SESSION }] = await Promise.all([
        secretsRead,
        import('./polytrope/commands.js'),
      ])
      return process.env[IN_SESSION]
        ? `${route.env} is not set.`
        : `${route.env} is not set. Set it, or ${read.signed || read.unreadable ? `run with --model ${GATEWAY_MODEL}${values['base-url'] === undefined ? '' : ' and no --base-url'}` : 'run stellarator once at a terminal to set it up'}.`
    }
    const got = keyFor(route, baseUrl, stored, config, '')
    held = typeof got === 'string' ? fail(got || (await none())) : got
  }
  const apiKey = signed ? signed.credential.token : (held as Held).key
  secret = apiKey
  if (held) keyUsed = { model: modelName, from: held.from }

  // The prompt never needs to be in argv, where a model's `pkill -f` could match it.
  const prompt =
    values['prompt-file'] !== undefined
      ? await readFile(values['prompt-file'], 'utf8')
      : values.print === '-'
        ? await readStdin()
        : (values.print as string)
  if (!prompt.trim()) fail('The prompt is empty.')

  let restarted = 0
  const [
    { accountModels, COST_IS, polytropeSend, receiptNotes, shrunkLine },
    { receipt, runTurn },
    { forgetToken },
    { firstLine, stopCommand },
    { autoAsker, autoText, headlessAsker },
    { openContainment },
  ] = await Promise.all([
    providers(),
    import('./run.js'),
    import('./polytrope/commands.js'),
    import('./tools/shell.js'),
    import('./safety/ask.js'),
    import('./safety/containment.js'),
  ])
  const send: Send = signed
    ? polytropeSend({
        server: signed.server,
        token: apiKey as string,
        retryRestart: budgetUsd === undefined,
        onRestart: () => {
          restarted += 1
        },
        onShrunk: (left) => {
          process.stderr.write(`${shrunkLine(left)}\n`)
        },
        onSignedOut: async () => {
          await forgetToken(process.env, signed?.server as string, apiKey as string).catch(() => {})
        },
      })
    : route.send({ apiKey, baseUrl: held?.baseUrl })
  // A Polytrope model's context window, from the gateway's list, for when to compact; unknown
  // when the list cannot be read.
  const contextLength = signed
    ? (await accountModels(signed.server, signed.credential.token).catch(() => [])).find(
        (m) => m.id === model,
      )?.contextLength
    : undefined
  const session =
    resumed ??
    (await openSession({
      home: stellaratorHome(),
      cwd,
      ...(values.local && { local: true as const }),
    }))
  const meta = session.meta
  if (meta.model !== modelName || meta.effort !== effort || meta.baseUrl !== baseUrl) {
    await session.setModel(modelName, { effort, baseUrl })
  }

  // The first ^C (or SIGTERM, SIGHUP) stops the run, which ends its jobs and saves; a second
  // one kills the jobs and leaves at once. The exit code is the first signal's, as a shell gives it.
  const controller = new AbortController()
  let stopCode = 130
  let killJobs = () => {}
  for (const [signal, code] of SIGNALS) {
    process.on(signal, () => {
      if (controller.signal.aborted) {
        killJobs()
        process.exit(code)
      }
      stopCode = code
      controller.abort()
    })
  }
  // A reader that goes away (`| head`) stops the run as a broken pipe stops a program: 141.
  process.stdout.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error
    pipeGone = true
    if (controller.signal.aborted) return
    stopCode = 141
    controller.abort()
  })

  receiptOf = (r) => receipt(r, model) + (signed ? receiptNotes(r, restarted) : '')
  receiptAfterError = !!signed && format === 'text'
  const costIs = signed ? { costIs: COST_IS } : {}

  // Opened before the turn, so a sandbox that cannot run is said before any command asks.
  const containment =
    mode === 'full'
      ? null
      : await openContainment({
          cwd,
          home: stellaratorHome(),
          sessionDir: session.dir,
          folders: addDirs,
        })
  if (containment && 'unavailable' in containment.sandbox) {
    process.stderr.write(
      `The sandbox cannot run here: ${containment.sandbox.unavailable}. Every command asks first; ` +
        'with -p it is refused unless --allow unsandboxed.\n',
    )
  }

  // Plan mode is kept with the session, as /plan keeps it in the interface: a -p turn on it runs
  // read-only too, and only /plan leaves it.
  const readOnly = session.meta.plan === true
  if (readOnly) {
    process.stderr.write(
      `This session is in plan mode: the run is read-only. Leave plan mode with /plan in the interface (stellarator --resume ${session.id}).\n`,
    )
  }

  const line = (value: unknown) => out(`${JSON.stringify(value)}\n`)
  let wrote = false
  await session.beginTurn(prompt)
  const result = await runTurn({
    prompt,
    model,
    contextLength,
    send,
    session,
    home: stellaratorHome(),
    cwd,
    folderFiles: trusted,
    effort,
    timeMs,
    budgetUsd,
    maxSteps,
    signal: controller.signal,
    readOnly,
    // Auto shows each answer it gives on stderr, as the interface shows it in the transcript.
    asker:
      mode === 'auto'
        ? autoAsker({
            allowed,
            home: homedir(),
            script: true,
            show: (entry) => process.stderr.write(`${autoText(entry)}\n`),
          })
        : headlessAsker(allowed),
    containment,
    // The stored credential's values whatever the model: a command outside the sandbox can read it.
    secrets: [...(signed ? secretsOf(signed.credential) : []), ...(await secretsRead).secrets],
    onEvent(event) {
      if (format === 'json') return
      if (event.type === 'response.output_item.added' && wrote && format === 'text') {
        const item = event.item as { type?: string } | undefined
        if (item?.type === 'message') out('\n\n')
      }
      if (event.type !== 'response.output_text.delta') return
      const delta = String(event.delta)
      if (format === 'stream-json') line({ type: 'text', delta })
      else out(delta)
      wrote = true
    },
    onJobs(jobs) {
      killJobs = jobs.kill
    },
    onLeftRunning(jobs) {
      // The model wrote the command: a raw escape in it would act on the terminal.
      for (const job of jobs) {
        process.stderr.write(
          `Job ${job.number} is still running (pid ${job.pid}): ${inert(firstLine(job.command, 60))}. ` +
            `Its output goes on into ${inert(job.log)}. Stop it with: ${stopCommand(job)}\n`,
        )
      }
    },
    onStep(step) {
      if (format === 'stream-json') line({ type: 'step', ...step })
    },
  }).finally(() => containment?.close())

  if (format === 'json') line({ ...result, ...costIs })
  else if (format === 'stream-json') line({ type: 'result', ...result, ...costIs })
  else {
    if (wrote) out('\n')
    if (result.status === 'cancelled') process.stderr.write('Interrupted.\n')
    else if (result.reason !== 'reply') process.stderr.write(`Stopped: ${result.reason}.\n`)
    process.stderr.write(`${receiptOf(result)}\n`)
  }
  if (result.status === 'cancelled') return stopCode
  return LIMITS.has(result.reason) ? 2 : 0
}

main().then(
  (code) => {
    process.exitCode = code
  },
  async (error: unknown) => {
    const run = error instanceof UsageError ? undefined : await import('./run.js')
    const reason = run?.reasonOf(error)
    let message = error instanceof Error ? error.message : String(error)
    if (reason) message = `${message}: ${reason}`
    // A gateway refusal, or not being signed in, is one plain line of Polytrope's own words.
    const gateway = gatewayServer ? await import('./providers/polytrope.js') : undefined
    const refusal = gateway?.refusalLine(error)
    if (refusal) message = refusal
    // A key route's 401 or 403 is the key's: said without the provider's words, and with no slash
    // command, which -p cannot take.
    const status = run?.statusOf(error)
    const keyRoute = keyUsed && routeOf(keyUsed.model)
    const wrongKey =
      keyUsed && keyRoute?.kind === 'key' && (status === 401 || status === 403)
        ? wrongKeyLine(keyRoute, status, keyUsed.from, false)
        : undefined
    if (wrongKey) message = wrongKey
    // Every provider key set is masked, not only the one in use: a reason may quote either. As in
    // the interface, a key shorter than 16 characters is a stand-in and is not masked. The device
    // token always is.
    for (const name of KEY_VARIABLES) {
      const key = process.env[name] ?? ''
      if (key.length >= 16) message = message.split(key).join('****')
    }
    if (secret) message = message.split(secret).join('****')
    const plain =
      error instanceof UsageError || error instanceof PolytropeError || refusal || wrongKey
    // Whatever the error says is escaped before the terminal shows it.
    process.stderr.write(`${plain ? '' : 'stellarator: '}${printable(message)}\n`)
    // What a Polytrope run spent before the error, in text output, as a normal end shows it.
    const spent = run?.turnOf(error)
    if (spent && receiptOf && receiptAfterError) process.stderr.write(`${receiptOf(spent)}\n`)
    process.exitCode = 1
    // A usage error before the interface: the terminal is given back as it was. Its answers may
    // still be on their way (the error can come milliseconds after the questions), and one that
    // comes after this has left is echoed and typed into the shell: they are read here first.
    // shortcut: an answer more than 200 ms away (the wait Ink gives its own query) still gets
    // there.
    if (terminal) {
      await terminal(200)
      process.stdin.setRawMode(false)
    }
  },
)
