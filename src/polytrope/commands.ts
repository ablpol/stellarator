import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { stellaratorHome } from '../prompt.js'
import { heldOf, type KeyStore, keepKey, removeKey } from '../providers/keep.js'
import { accountModels } from '../providers/polytrope.js'
import { addressProblem, checkKey, keyLine, ROUTES, type Route } from '../providers/routes.js'
import { account, deviceName, openPage, signIn, signOut } from './account.js'
import {
  answersHere,
  cardNow,
  decide,
  findAgent,
  followRun,
  listAgents,
  parkedLine,
  runReceipt,
  sameCard,
  sendToAgent,
} from './agents.js'
import { DEFAULT_SERVER, PolytropeError, polytropeServer, printable } from './api.js'
import { type Credential, credentialStore } from './credentials.js'

/** What a Polytrope subcommand reads and writes; tests pass fakes, the CLI the defaults. */
export interface CommandIo {
  sleep?(ms: number): Promise<void>
  now?(): number
  out?(text: string): void
  err?(text: string): void
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean }
  env?: NodeJS.ProcessEnv
  /** Whether stderr is a terminal; an approval is asked for only when stdin and stderr both are. */
  errTTY?: boolean
  /** Stands for ^C while an agent's run is followed; the CLI uses SIGINT. */
  signal?: AbortSignal
  /** Opens a sign-in's page in the browser; the CLI uses openPage. */
  open?(url: string): void
  /** Reaches a provider for `login key` and `models <route>`; only in-process tests set it, the CLI never does. */
  fetch?: typeof fetch
}

const LOGIN = 'Run stellarator login.'
const KEYCHAIN_UNREADABLE =
  'The keychain could not be read, so the Polytrope sign-in cannot be used. Unlock it and try again.'
/**
 * Set by the shell tool on every command an agent runs (tools/shell.ts). A guard against accidents
 * and naive prompt injections (an agent running `stellarator agent ...`), not security: a command
 * can unset it. The sandbox is the boundary: it hides the token's folder; with --no-sandbox a
 * command can read the token itself.
 */
export const IN_SESSION = 'STELLARATOR_SESSION'
export const GUARD_LINE = 'A command run by an agent cannot use the Polytrope account.'
/** The longest approval line, so the question cannot scroll out of sight. */
const MAX_APPROVAL_LINE = 300
const DRAIN_MS = 50

/** `line` cut to `MAX_APPROVAL_LINE` characters, ending `…` when cut. */
const capped = (line: string) => {
  const chars = Array.from(line)
  return chars.length <= MAX_APPROVAL_LINE
    ? line
    : `${chars.slice(0, MAX_APPROVAL_LINE - 1).join('')}…`
}

/** The credential store for this environment, in its `STELLARATOR_HOME` when it sets one. */
export const storeFor = (env: NodeJS.ProcessEnv) =>
  credentialStore({ env, home: env.STELLARATOR_HOME ? resolve(env.STELLARATOR_HOME) : undefined })

/**
 * The server and its stored credential, or a `PolytropeError` `not_signed_in` when there is none or
 * it cannot be read now (a locked keychain): that is never a reason to remove it.
 */
export async function signedIn(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ server: string; credential: Credential }> {
  const server = polytropeServer(env)
  const credential = await storeFor(env).read(server)
  // A locked keychain is no sign-in to use, but it is not "signed out": logging in would not help.
  if (credential === 'unreadable') throw new PolytropeError(0, 'not_signed_in', KEYCHAIN_UNREADABLE)
  if (!credential)
    throw new PolytropeError(0, 'not_signed_in', `Not signed in to Polytrope. ${LOGIN}`)
  return { server, credential }
}

const COMMANDS = new Set(['login', 'logout', 'whoami', 'models', 'agents', 'agent'])
const AGENT_USAGE =
  'Usage: stellarator agent <name> "<message>", or - to read the message from stdin, or -- before a message that starts with -.'
const KEY_ROUTES = ROUTES.filter((r) => r.kind === 'key')
/** Each command's one line, for `--help`; the commands but `agent` take no argument but a route. */
const USAGE: Record<string, string> = {
  login: `Usage: stellarator login [polytrope], or stellarator login key <provider> [address] with the key on stdin (provider: ${KEY_ROUTES.map((r) => r.id).join(', ')}; an address only for openai-chat). Signs this machine in to Polytrope with a code you enter in the app, or saves an API key.`,
  logout:
    'Usage: stellarator logout [route] [--all]. Signs this device out of Polytrope and removes its token; a route removes that way, --all every key and the sign-in.',
  whoami: 'Usage: stellarator whoami. Shows the account, this device and the balance.',
  models:
    'Usage: stellarator models [route]. Lists the models the account may use, with their prices; a key route lists its own.',
  agents: 'Usage: stellarator agents. Lists your agents with their state and id.',
  agent: AGENT_USAGE,
}
const HELP_FLAGS = new Set(['--help', '-h'])

async function readAll(input: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of input) chunks.push(Buffer.from(chunk as Buffer))
  return Buffer.concat(chunks).toString('utf8')
}

/** One line typed at the terminal; the end of input answers ''. */
function readLine(input: NodeJS.ReadableStream, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input, terminal: false })
    let settled = false
    const settle = (f: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbort)
      rl.close()
      f()
    }
    const onAbort = () => settle(() => reject(signal.reason))
    rl.once('line', (line) => settle(() => resolve(line)))
    rl.once('close', () => settle(() => resolve('')))
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort)
  })
}

/**
 * One line typed at a terminal with echo off: what was typed, or null for ^C. Nothing is written
 * back, so the key is on no screen; the line's end (or ^D) ends it.
 */
function readSecret(
  input: NodeJS.ReadableStream & { setRawMode?(on: boolean): unknown },
): Promise<string | null> {
  return new Promise((resolve) => {
    let typed = ''
    const done = (value: string | null) => {
      input.off('data', onData)
      input.setRawMode?.(false)
      input.pause()
      resolve(value)
    }
    const onData = (chunk: Buffer | string) => {
      for (const ch of String(chunk)) {
        if (ch === '\r' || ch === '\n' || ch === '\x04') return done(typed)
        if (ch === '\x03') return done(null)
        if (ch === '\x7f' || ch === '\b') typed = Array.from(typed).slice(0, -1).join('')
        else if (ch >= ' ') typed += ch
      }
    }
    input.setRawMode?.(true)
    input.on('data', onData)
    input.resume()
  })
}

/** The store of route keys for this environment, and the folder of its config.json. */
const keyStore = (env: NodeJS.ProcessEnv): KeyStore => {
  const store = storeFor(env)
  return {
    home: stellaratorHome(env),
    env,
    read: (id) => store.readRoute(id),
    save: (id, value) => store.saveRoute(id, value),
    remove: (id) => store.removeRoute(id),
  }
}

const NOT_AN_ADDRESS = (why: string) => `▲ That is not an address a key can be sent to: ${why}.\n`

/**
 * `stellarator login key <provider> [address]`: the key is read from stdin (a terminal: one line,
 * echo off), tried at its own address, kept and told in one line. A key is in no argument and no line
 * this prints. Exit 0 for a saved key, 1 for any other outcome.
 */
async function loginKey(
  route: Route,
  address: string | undefined,
  o: {
    io: CommandIo
    env: NodeJS.ProcessEnv
    out(s: string): void
    err(s: string): void
    stop: AbortController
  },
): Promise<number> {
  const { io, env, out, err, stop } = o
  // An empty answer is no address either: refused before the key is asked for.
  if (address !== undefined) {
    const why = addressProblem(address)
    if (why) {
      err(NOT_AN_ADDRESS(why))
      return 1
    }
  }
  const host = address ? new URL(address).host : route.label
  const stdin = io.stdin ?? process.stdin
  let typed: string | null
  if (stdin.isTTY) {
    err(`Paste the key for ${host} (nothing is shown): `)
    typed = await readSecret(stdin)
    err('\n')
    if (typed === null) {
      stop.abort()
      stop.signal.throwIfAborted()
    }
  } else typed = await readLine(stdin, stop.signal)
  const key = (typed ?? '').trim()
  const result = await keepKey(route, address, key, {
    ...keyStore(env),
    fetch: io.fetch,
    remedy: `run stellarator logout ${route.id} to remove it.`,
  })
  // Whatever a line holds, the exact key in it is replaced.
  const shown = (text: string) => (key.length >= 16 ? text.split(key).join('****') : text)
  if (typeof result === 'object' && 'stuck' in result) {
    out(`${shown(result.stuck)}\n`)
    return 1
  }
  out(`${shown(keyLine(host, result, false))}\n`)
  // A model taken from the address's own list may be any kind: say which, so the next run's error has a cause.
  if (typeof result === 'object' && 'model' in result && result.model && route.id === 'openai-chat')
    out(`${shown(`Remembered ${printable(result.model)}; --model or /model changes it.`)}\n`)
  return typeof result === 'object' && 'saved' in result ? 0 : 1
}

/** `stellarator models <route>`: that route's list, one per line, from the key it uses. */
async function routeModels(
  route: Route,
  o: { io: CommandIo; env: NodeJS.ProcessEnv; out(s: string): void; err(s: string): void },
): Promise<number> {
  const { env, out, err } = o
  const held = await heldOf(
    keyStore(env),
    route,
    route.id === 'anthropic' ? env.ANTHROPIC_BASE_URL || undefined : undefined,
  )
  if (held === 'unreadable') {
    err(
      `The keychain could not be read, so the ${route.label} key cannot be used. Unlock it and try again.\n`,
    )
    return 1
  }
  if (!held) {
    err(`No ${route.label} key. Run stellarator login key ${route.id}.\n`)
    return 1
  }
  const checked = await checkKey(route, held, { fetch: o.io.fetch })
  const shown = (text: string) => (held.key.length >= 16 ? text.split(held.key).join('****') : text)
  if ('refused' in checked) {
    err(`${keyLine(route.label, checked, false)}\n`)
    return 1
  }
  if ('unreachable' in checked) {
    err(`${shown(`▲ ${route.label} could not be reached (${checked.unreachable}).`)}\n`)
    return 1
  }
  const models = checked.models ?? []
  for (const id of models) out(`${shown(printable(id))}\n`)
  if (models.length === 0) {
    if (route.suggested) out(`${route.suggested}\n`)
    err(`${route.label} gave no list of models.\n`)
  }
  return 0
}

/**
 * Who is signed in, for /login's list: null when nobody is, `'unreadable'` when the keychain did not
 * answer (a sign-in would not help), else the account's email and balance, each null when the server
 * did not give it in two seconds: a token that is held is a sign-in, whatever the network does.
 */
export async function whoIs(
  env: NodeJS.ProcessEnv,
): Promise<'unreadable' | null | { email: string | null; leftUsd: number | null }> {
  let held: Awaited<ReturnType<typeof signedIn>>
  try {
    held = await signedIn(env)
  } catch (error) {
    if (error instanceof PolytropeError && error.code === 'not_signed_in')
      return error.message === KEYCHAIN_UNREADABLE ? 'unreadable' : null
    return 'unreadable'
  }
  try {
    const me = await account(held.server, held.credential.token, AbortSignal.timeout(2000))
    return { email: me.email ? printable(String(me.email)) : null, leftUsd: me.balanceLeftUsd }
  } catch {
    return { email: null, leftUsd: null }
  }
}

/**
 * After the server's 401 for `token`: removes the stored entry only while it still holds that token,
 * so a sign-in made since (the interface's /login) keeps its new one.
 */
export async function forgetToken(
  env: NodeJS.ProcessEnv,
  server: string,
  token: string,
): Promise<void> {
  const store = storeFor(env)
  const held = await store.read(server)
  if (held !== 'unreadable' && held?.token === token) await store.remove(server)
}

/** What a sign-in that was cancelled says. */
export const CANCELLED = 'Sign-in cancelled.'
/** What the token can do outside the sandbox, said after each sign-in. */
export const TOKEN_REACH =
  "The sandbox hides the token from an agent's commands; with --no-sandbox, or for a command you let run outside it, a command can read the token and spend your balance or approve your agents' cards with it: run stellarator logout when you are not using it."

/** Where login and logout write their lines; `onCode` shows the code (the CLI: on stderr). */
export interface AccountIo {
  env: NodeJS.ProcessEnv
  err(text: string): void
  sleep?(ms: number): Promise<void>
  now?(): number
  signal?: AbortSignal
  onCode?(c: { userCode: string; verificationUri: string; expiresIn: number }): void
  /** Opens the code's page in the browser, where it can (openPage). */
  open?(url: string): void
}

/**
 * `stellarator login`, and /login in the interface: signs in with a code, keeps the token and signs
 * out every one held before. Answers the exit code; a refusal throws its `PolytropeError`.
 */
export async function login(o: AccountIo): Promise<number> {
  const { env, err } = o
  const server = polytropeServer(env)
  const store = storeFor(env)
  // Every token held now is signed out once the new one is kept; one the keychain hides would stay live.
  const before = await store.found(server)
  if (before.unreadable) {
    err('The keychain could not be read. Unlock it and run stellarator login again.\n')
    return 1
  }
  if (server !== DEFAULT_SERVER) err(`Signing in at ${printable(server)}.\n`)
  const c = await signIn({
    server,
    name: await deviceName(),
    sleep: o.sleep,
    now: o.now,
    signal: o.signal,
    onCode: (x) => {
      if (o.onCode) o.onCode(x)
      else
        err(
          `Open ${printable(x.verificationUri)} and enter the code ${printable(x.userCode)}. It expires in ${Math.round(x.expiresIn / 60)} minutes.\n`,
        )
      ;(o.open ?? ((url) => openPage(url, { env })))(x.verificationUri)
    },
  })
  let saved: Awaited<ReturnType<typeof store.save>>
  try {
    saved = await store.save(server, c)
  } catch (e) {
    // A token that cannot be kept would stay live on the server, unknown to anyone.
    await signOut(server, c.token).catch(() => {})
    throw e
  }
  const where = saved === 'keychain' ? 'the keychain' : store.file()
  const kept =
    saved === 'file and keychain'
      ? ' The keychain may still hold an older entry for this server: stellarator logout removes it.'
      : ''
  // Whose account this is, from Polytrope; the machine alone when it cannot say.
  const email = await account(server, c.token).then(
    (me) => (typeof me.email === 'string' && me.email ? me.email : ''),
    () => '',
  )
  const who = email ? `as ${printable(email)} on` : 'on'
  err(
    `Signed in to Polytrope ${who} ${printable(c.deviceName)}. The token is in ${where}.${kept}\n`,
  )
  if (saved === 'file' && store.keychain)
    err('No keychain answered, so the token is kept in that file.\n')
  err(`${TOKEN_REACH}\n`)
  for (const previous of before.credentials)
    if (previous.token !== c.token) await signOut(server, previous.token).catch(() => {})
  // A crashed save's copies go only now, their tokens signed out (best effort) above.
  store.clearStrays()
  return 0
}

/**
 * `stellarator logout`, and /logout in the interface: signs out and removes every token this machine
 * holds for the server; a keychain that cannot be read keeps its entry.
 */
export async function logout(o: Pick<AccountIo, 'env' | 'err'>): Promise<number> {
  const { env, err } = o
  const server = polytropeServer(env)
  const store = storeFor(env)
  // The file's token, an older one the keychain still holds, one a crashed save left behind.
  const { credentials, unreadable } = await store.found(server)
  if (credentials.length === 0 && !unreadable) {
    err('Not signed in.\n')
    return 0
  }
  let told = true
  for (const c of credentials)
    try {
      await signOut(server, c.token)
    } catch {
      told = false
    }
  // The tokens go from this machine whatever Polytrope answers; the app can still sign them out.
  // A keychain that cannot be read keeps its entry, so a logout once it is unlocked can sign it out.
  const left = await store.remove(server, { keychain: !unreadable })
  const where = left.join(' and ')
  const app = 'sign this device out in Settings, Devices.'
  if (unreadable) {
    // One sentence: what was done with the tokens it could read, then the keychain's, kept.
    err(
      credentials.length === 0
        ? `The keychain could not be read, so its token was kept and Polytrope was not told. Unlock it and run stellarator logout again, or ${app}\n`
        : `${told ? 'Signed out the token this machine could read and removed it' : 'Removed the token this machine could read without Polytrope being told'}${left.length > 0 ? `, except from ${where} (delete it there)` : ''}, and kept the keychain's, which could not be read: unlock it and run stellarator logout again, or ${app}\n`,
    )
    return 1
  }
  if (told && left.length === 0) {
    err('Signed out of Polytrope.\n')
    return 0
  }
  err(
    told
      ? `Polytrope signed this device out, but the token could not be removed from ${where}: delete it there.\n`
      : left.length === 0
        ? `Removed the token from this machine; Polytrope was not told: ${app}\n`
        : `Polytrope was not told, and the token could not be removed from ${where}: delete it there, and ${app}\n`,
  )
  return 1
}

/**
 * Runs `stellarator login | logout | whoami | models | agents | agent`, answering the exit code, or `null` when `argv` is not
 * one of them. Every `PolytropeError` is shown as its message on one line, exit 1.
 */
export function polytropeCommand(argv: string[], io: CommandIo = {}): Promise<number> | null {
  if (!COMMANDS.has(argv[0] ?? '')) return null
  const env = io.env ?? process.env
  const out = io.out ?? ((s: string) => void process.stdout.write(s))
  const err = io.err ?? ((s: string) => void process.stderr.write(s))
  if (!io.out)
    // This runs before the CLI's own handlers: a reader that goes away ends it as a broken pipe does.
    process.stdout.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code !== 'EPIPE') throw e
      process.exit(141)
    })

  const run = async (): Promise<number> => {
    // `--help` and a stray argument are answered before anything is read or sent.
    const usage = USAGE[argv[0] as string] as string
    // `agent <name> --help` too; a message that is literally `--help` goes after `--`.
    const help =
      HELP_FLAGS.has(argv[1] ?? '') ||
      (argv[0] === 'agent' && HELP_FLAGS.has(argv[2] ?? '') && argv.length === 3)
    if (help && (argv[0] === 'agent' || argv.length === 2)) {
      out(`${usage}\n`)
      return 0
    }
    // None is for an agent's commands: what they print would go to the model provider too.
    if (env[IN_SESSION]) {
      err(`${GUARD_LINE}\n`)
      return 1
    }
    const [, what, provider, address] = argv
    const routeId = ROUTES.some((r) => r.id === what)
    const fits =
      argv[0] === 'agent' ||
      argv.length === 1 ||
      (argv[0] === 'login' &&
        ((argv.length === 2 && what === 'polytrope') ||
          (what === 'key' &&
            KEY_ROUTES.some((r) => r.id === provider) &&
            argv.length === (provider === 'openai-chat' ? 4 : 3)))) ||
      (argv[0] === 'logout' && argv.length === 2 && (routeId || what === '--all')) ||
      (argv[0] === 'models' && argv.length === 2 && routeId)
    if (!fits) {
      err(`${usage}\n`)
      return 1
    }
    const say = { io, env, out, err }
    if (argv[0] === 'login') {
      // ^C: SIGINT (or `io.signal`) ends the wait for the code at once, and nothing is saved.
      const stop = new AbortController()
      const ctrlC = () => stop.abort()
      if (io.signal)
        if (io.signal.aborted) ctrlC()
        else io.signal.addEventListener('abort', ctrlC, { once: true })
      else process.once('SIGINT', ctrlC)
      const stdin = io.stdin ?? process.stdin
      const polytrope = () =>
        login({ env, err, sleep: io.sleep, now: io.now, signal: stop.signal, open: io.open })
      /** The numbered list at a terminal: the first run's two ways, then that way. */
      const ways = async () => {
        const ask = async (prompt: string) => {
          err(prompt)
          return (await readLine(stdin, stop.signal)).trim()
        }
        const index = (text: string, length: number) =>
          /^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= length ? Number(text) - 1 : -1
        err(
          'How do you want to run models?\n  1. Polytrope account  credits, every model\n  2. An API key  Anthropic, OpenAI, OpenRouter, any compatible address\n',
        )
        const way = index(await ask('Number: '), 2)
        if (way === 0) return polytrope()
        if (way < 0) {
          err('That is not one of the numbers.\n')
          return 1
        }
        err(
          `${KEY_ROUTES.map((r, i) => `  ${i + 1}. ${r.label}${r.detail ? `  ${r.detail}` : ''}`).join('\n')}\n`,
        )
        const route = KEY_ROUTES[index(await ask('Number: '), KEY_ROUTES.length)]
        if (!route) {
          err('That is not one of the numbers.\n')
          return 1
        }
        const url = route.id === 'openai-chat' ? await ask('Address: ') : undefined
        return loginKey(route, url, { ...say, stop })
      }
      try {
        if (what === 'key')
          return await loginKey(KEY_ROUTES.find((r) => r.id === provider) as Route, address, {
            ...say,
            stop,
          })
        const here = !!stdin.isTTY && (io.errTTY ?? !!process.stderr.isTTY)
        return await (argv.length === 1 && here ? ways() : polytrope())
      } catch (e) {
        if (!stop.signal.aborted) throw e
        err(`${CANCELLED}\n`)
        return 130
      } finally {
        io.signal?.removeEventListener('abort', ctrlC)
        process.off('SIGINT', ctrlC)
      }
    }
    if (argv[0] === 'logout') {
      const store = keyStore(env)
      if (what && what !== '--all' && what !== 'polytrope') {
        const { tone, text } = await removeKey(ROUTES.find((r) => r.id === what) as Route, store)
        err(`${text}\n`)
        return tone === 'ok' || tone === 'info' ? 0 : 1
      }
      let code = 0
      if (what === '--all')
        for (const route of KEY_ROUTES) {
          const { tone, text } = await removeKey(route, store)
          if (tone === 'info') continue
          err(`${text}\n`)
          if (tone !== 'ok') code = 1
        }
      code = Math.max(code, await logout({ env, err }))
      // What stays: a variable's key, a stored one; a keychain that did not answer is named apart.
      const held = await Promise.all(KEY_ROUTES.map((r) => heldOf(store, r)))
      const named = (unreadable: boolean) =>
        KEY_ROUTES.filter(
          (_, i) => (held[i] === 'unreadable') === unreadable && held[i] !== null,
        ).map((r) => `${r.label} key`)
      const left = named(false)
      if (left.length > 0) err(`Still set up: ${left.join(', ')}.\n`)
      const unknown = named(true)
      if (unknown.length > 0) err(`The keychain did not answer for ${unknown.join(', ')}.\n`)
      return code
    }
    if (argv[0] === 'models' && what && what !== 'polytrope')
      return routeModels(ROUTES.find((r) => r.id === what) as Route, say)
    let message: string | undefined
    // After `--` the message is taken as it is, `-` and `--help` included.
    const literal = argv[2] === '--'
    const words = argv.slice(literal ? 3 : 2)
    const piped = !literal && words[0] === '-'
    if (argv[0] === 'agent') {
      const text = piped ? await readAll(io.stdin ?? process.stdin) : words[0]
      message = text?.trim()
      if (!argv[1] || !message || words.length !== 1) {
        err(`${AGENT_USAGE}\n`)
        return 1
      }
    }
    const { server, credential } = await signedIn(env)
    const token = credential.token
    if (argv[0] === 'agents') {
      const list = await listAgents(server, token)
      if (list.length === 0) out('No agents yet. Make one in Polytrope.\n')
      for (const a of list) out(`${printable(`${a.name}  ${a.state}  ${a.id}`)}\n`)
      return 0
    }
    if (argv[0] === 'agent' && message) {
      const agent = findAgent(await listAgents(server, token), argv[1] as string)
      const { runId } = await sendToAgent(server, token, agent.id, message)
      const name = printable(agent.name)
      const stdin = io.stdin ?? process.stdin
      const errTTY = io.errTTY ?? !!process.stderr.isTTY
      const canAsk = !!stdin.isTTY && errTTY && !piped
      // After ^D nothing more can be typed: every later question is denied at once.
      let ended = false
      const onEnd = () => {
        ended = true
      }
      if (canAsk) stdin.once('end', onEnd)
      // What is typed while the run is followed is dropped: only a line typed after a question answers it.
      // While the question opens in raw mode, ^C and ^D arrive as bytes: an interrupt, the end of input.
      let draining = false
      const drop = (chunk: unknown) => {
        if (!draining) return
        const text = String(chunk)
        if (text.includes('\x03')) interrupt.abort()
        else if (text.includes('\x04')) ended = true
      }
      if (canAsk) stdin.on('data', drop).resume()
      // ^C: SIGINT (or `io.signal`), or its byte while the question opens in raw mode.
      const interrupt = new AbortController()
      const stop = interrupt.signal
      const ctrlC = () => interrupt.abort()
      if (io.signal)
        if (io.signal.aborted) ctrlC()
        else io.signal.addEventListener('abort', ctrlC, { once: true })
      else process.once('SIGINT', ctrlC)
      // The reply goes to stdout; a line on stderr starts on a line of its own.
      let midLine = false
      let failure = ''
      /** When a run parked at the plan's line wakes, from its `run.window` event. */
      let refillsAt: string | undefined
      // A resumed run starts its reply over: `fresh` is the reply since the last run.started, `shown` what was printed.
      let shown = ''
      let fresh = ''
      const print = (text: string) => {
        out(printable(text, true))
        if (text) midLine = !text.endsWith('\n')
      }
      const say = (line: string) => {
        if (midLine) out('\n')
        midLine = false
        err(`${line}\n`)
      }
      try {
        const end = await followRun({
          server,
          token,
          runId,
          signal: stop,
          sleep: io.sleep,
          now: io.now,
          onEvent: ({ type, payload }) => {
            if (type === 'run.started') fresh = ''
            else if (type === 'text.delta' && typeof payload.delta === 'string' && payload.delta) {
              fresh += payload.delta
              if (shown.startsWith(fresh)) return
              if (fresh.startsWith(shown)) print(fresh.slice(shown.length))
              else {
                say('The reply starts over.')
                print(fresh)
              }
              shown = fresh
            } else if (type === 'tool.call')
              say(`· ${printable(String(payload.title ?? payload.name))}`)
            else if (type === 'elicitation.requested')
              say(`${name} asks a question: answer it in Polytrope.`)
            // A delegated agent's card: only Polytrope decides it, and the run waits for it there.
            else if (type === 'delegate.approval' && payload.status === 'pending') {
              say(
                capped(
                  `${printable(String(payload.agentName ?? ''))} asks (for ${name}): ${printable(String(payload.title ?? ''))}`,
                ),
              )
              err('Answer it in Polytrope.\n')
            } else if (type === 'run.failed') failure = printable(String(payload.message ?? ''))
            else if (type === 'run.window' && typeof payload.refillsAt === 'string')
              refillsAt = payload.refillsAt
          },
          onPause: async (pending) => {
            let waits = false
            for (const { payload } of pending) {
              if (payload.name === 'request_credential') {
                say(`${name} asks for a credential: open Polytrope to give it.`)
                waits = true
                continue
              }
              // The agent's own question is answered with words, in the app.
              if (payload.name === 'ask_user') {
                say(`${name} asks a question: answer it in Polytrope.`)
                waits = true
                continue
              }
              const id = payload.approvalId
              // The card as shown; one re-opened under the same id meanwhile replaces it.
              let card = {
                toolName: String(payload.name),
                category: typeof payload.category === 'string' ? payload.category : '',
                summary: String(payload.summary),
                expiresAt: String(payload.expiresAt),
              }
              for (;;) {
                const tool = printable(card.toolName)
                say(
                  capped(
                    `${name} asks ${card.category ? `to ${printable(card.category)} (${tool})` : `to use ${tool}`}: ${printable(card.summary)}`,
                  ),
                )
                // The terminal answers only sends and posts; every other card waits in the app (`answersHere`).
                if (
                  !canAsk ||
                  typeof id !== 'string' ||
                  !id ||
                  !answersHere(card.toolName, card.category)
                ) {
                  err('Answer it in Polytrope.\n')
                  waits = true
                  break
                }
                // A line half typed before the question is still in the terminal's line buffer: raw
                // mode hands it over now, to `drop`, so only what is typed after the question answers.
                const tty = stdin as NodeJS.ReadableStream & { setRawMode?(on: boolean): unknown }
                if (!ended && typeof tty.setRawMode === 'function') {
                  draining = true
                  tty.setRawMode(true)
                  try {
                    await new Promise((r) => setTimeout(r, DRAIN_MS))
                  } finally {
                    tty.setRawMode(false)
                    draining = false
                  }
                  // A ^C then decides nothing: the run goes on in Polytrope.
                  stop.throwIfAborted()
                }
                err('Approve? [y/N] ')
                let answer = ''
                if (ended) err('\n')
                else {
                  // Input still buffered was typed before the question: read out now, it goes to `drop`.
                  stdin.read()
                  stdin.off('data', drop)
                  answer = (await readLine(stdin, stop)).trim().toLowerCase()
                  if (ended) err('\n')
                  stdin.on('data', drop).resume()
                }
                const yes = answer === 'y' || answer === 'yes'
                // Decided only as it was shown: a card changed meanwhile is shown and judged again.
                const now = await cardNow(server, token, id)
                if (now === 'decided') {
                  say('It was already decided in Polytrope.')
                  break
                }
                if (!now) {
                  say('Answer it in Polytrope.')
                  waits = true
                  break
                }
                const latest = {
                  toolName: String(now.toolName),
                  category: typeof now.category === 'string' ? now.category : '',
                  summary: String(now.summary),
                  expiresAt: String(now.expiresAt),
                }
                if (!sameCard(latest, card)) {
                  say('The card changed in Polytrope.')
                  card = latest
                  continue
                }
                if (
                  (await decide(server, token, id, yes ? 'approve' : 'deny')) === 'already_decided'
                )
                  say('It was already decided in Polytrope.')
                break
              }
            }
            return !waits
          },
        })
        if (end === 'finished') {
          if (midLine) out('\n')
          err(`${printable(await runReceipt(server, token, runId))}\n`)
          return 0
        }
        if (end === 'waiting') {
          say('The run waits for you in Polytrope.')
          return 2
        }
        if (end === 'parked') {
          say(await parkedLine(server, token, refillsAt))
          return 2
        }
        say(end === 'failed' ? `The run failed: ${failure}` : 'The run was cancelled.')
        return 1
      } catch (e) {
        if (!stop.aborted) throw e
        err('\nThe run goes on in Polytrope.\n')
        return 130
      } finally {
        io.signal?.removeEventListener('abort', ctrlC)
        process.off('SIGINT', ctrlC)
        if (canAsk) stdin.off('data', drop).off('end', onEnd).pause()
      }
    }
    if (argv[0] === 'models') {
      const list = await accountModels(server, credential.token)
      list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      for (const m of list) {
        const { promptPerMillion: i, completionPerMillion: o } = m.pricing
        out(`${printable(`${m.id}  $${i}/$${o} per M`)}\n`)
      }
      return 0
    }
    const me = await account(server, credential.token)
    out(`${printable(`${me.email} on ${credential.deviceName}`)}\n`)
    out(
      `Balance: ${me.balanceLeftUsd === null ? 'none shown' : `$${me.balanceLeftUsd.toFixed(2)}`}\n`,
    )
    if (server !== DEFAULT_SERVER) out(`Server: ${server}\n`)
    return 0
  }

  return run().catch(async (e: unknown) => {
    if (!(e instanceof PolytropeError)) throw e
    let message = e.message
    // Only the server's 401 means the token is gone; not finding or not reading it here never does.
    if (e.status === 401 && e.code === 'unauthenticated') {
      if (!message.includes(LOGIN)) message = `${message} ${LOGIN}`
      try {
        await storeFor(env).remove(polytropeServer(env))
      } catch {}
    }
    err(`${printable(message.replace(/\s*\n\s*/g, ' '))}\n`)
    return 1
  })
}
