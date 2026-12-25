// The interface's entry, loaded by cli.ts once the header is on screen: it makes the store, takes
// the terminal's colours (cli.ts asked for them), then runs the Ink view or plain mode until the
// person leaves.

import { createElement } from 'react'
import { attachRemote } from '../machine-service/remote-view.js'
import { idleRule } from '../machine-service/served.js'
import type { Picture } from '../machines/index.js'
import type { Model } from '../providers/polytrope.js'
import type { Send, SendHooks } from '../providers/shared.js'
import type { Asker } from '../safety/ask.js'
import type { Containment } from '../safety/containment.js'
import type { Mode } from '../safety/mode.js'
import { tilde } from '../safety/sandbox.js'
import { openPermissions } from '../session/permissions.js'
import { hadSessionsBefore, type Session } from '../session/session.js'
import type { Check, DoctorLive } from './doctor.js'
import { sweepDrafts } from './external.js'
import { runPlain, until } from './plain.js'
import { tooSmall } from './section.js'
import {
  type Account,
  type CommandContext,
  createStore,
  type Funds,
  type HostedAgents,
  type Sent,
  type State,
  type Store,
} from './store.js'
import { depthOf, makeTheme, schemeFromEnv, schemeFromOsc11 } from './theme.js'
import type { Frame } from './view/Spans.js'

/** The start folder's answer as the store takes it: what is recorded, and how to record one. */
export type Trust = NonNullable<Parameters<typeof createStore>[0]['trust']>

/**
 * The start folder's trust, read from its permissions file. A folder with no answer that had sessions before this
 * version is trusted without asking, and that is written. An unreadable file trusts nothing; a yes then says why.
 */
export async function folderTrust(home: string, cwd: string): Promise<Trust> {
  const permissions = await openPermissions(home, cwd).catch(() => null)
  let now = permissions === null ? false : permissions.trusted
  if (now === undefined && (await hadSessionsBefore(home, cwd))) {
    // Trusted for this run either way: a write that fails is tried again at the next start.
    await permissions?.setTrusted(true).catch(() => {})
    now = true
  }
  return { now, set: async (value) => (await openPermissions(home, cwd)).setTrusted(value) }
}

/**
 * The questions a start opens, one after the other, so each gets its own answer: the first run, then whether the
 * folder is trusted, then the list of sessions (`stellarator resume` with no id). A first run left at a closed
 * picker never settles: the folder then stays untrusted for this run, and the next start asks.
 */
export function startQuestions(
  store: Store,
  o: { firstRun?: boolean; pickSession?: boolean; section?: boolean },
): void {
  const trust = (o.firstRun ? store.setup().then(() => store.askTrust()) : store.askTrust()).then(
    () => store.askLeft(),
  )
  if (o.pickSession) {
    void trust.then(() => {
      if (!store.get().exited) store.submit('/resume')
    })
  } else if (o.section) {
    void trust.then(() => {
      const small = tooSmall(process.stdout.columns ?? 80, process.stdout.rows ?? 24)
      if (store.get().exited) return
      if (small) store.notice('info', small)
      else store.section({ type: 'toggle' })
    })
  }
}

/** A turn that ran this long rings the bell when it ends: a short one does not. */
export const BELL_AFTER_MS = 20_000

/**
 * Whether the change from `prev` to `next` rings the bell: a new card waits for the person, or a
 * turn begun at `busySince` ended `after` ms or more later. The terminal's own bell setting
 * (silent, visual, a notification) is the switch, so there is none here.
 */
export function rings(
  prev: Pick<State, 'busy' | 'card'>,
  next: Pick<State, 'busy' | 'card'>,
  busySince: number,
  now: number,
  after = BELL_AFTER_MS,
): boolean {
  if (next.card && next.card !== prev.card) return true
  return prev.busy && !next.busy && now - busySince >= after
}

/**
 * The bell's threshold from STELLARATOR_BELL_AFTER_MS, which exists so the end-to-end test can use
 * a short one; it is not a setting. Anything but a positive finite number of ms gives the default.
 */
export function bellAfter(value: string | undefined): number {
  const ms = Number(value)
  return Number.isFinite(ms) && ms > 0 ? ms : BELL_AFTER_MS
}

/**
 * The bell's memory across changes of the store: when the turn's waiting began, and whether the
 * person stopped it. Answering a card restarts the clock, since the person was just there; a turn
 * they ended with esc or ctrl+c is no news to them.
 */
export function bell(after = BELL_AFTER_MS) {
  let since = 0
  let stopped = false
  return {
    stopped: () => {
      stopped = true
    },
    change(prev: Pick<State, 'busy' | 'card'>, next: Pick<State, 'busy' | 'card'>, now: number) {
      if (!prev.busy && next.busy) {
        since = now
        stopped = false
      }
      if (prev.card && next.card !== prev.card) since = now
      if (stopped && prev.busy && !next.busy) return false
      return rings(prev, next, since, now, after)
    },
  }
}

/**
 * What a SIGINT does. In plain mode the terminal turns ctrl+c into one: it stops the work, and with
 * none, leaves. The Ink view reads ctrl+c as a key, so a SIGINT there came from elsewhere, most
 * often ctrl+c in an editor that reads no keys (code --wait) while ctrl+g has the terminal: the
 * signal reaches the whole process group, and quitting would lose the draft. It is dropped; a
 * handler is still set, since without one Node would end the process.
 */
export function onSigint(
  plain: boolean,
  store: Pick<Store, 'interrupt' | 'quit'> & { get(): Pick<State, 'busy'> },
): () => void {
  if (!plain) return () => {}
  return () => (store.get().busy ? store.interrupt() : void store.quit())
}

/** The terminal's alternate screen, cleared; leaving it brings back what stood before, the cursor too. */
const ALT_ON = '\x1b[?1049h\x1b[2J\x1b[H'
const ALT_OFF = '\x1b[?1049l'

/**
 * The window's title: the folder, and first, where a tab shows it, that a card waits. A folder's name may hold any
 * character: those that steer a terminal or change how a line reads are left out.
 */
export const titleOf = (cwd: string, waits: boolean) =>
  `${waits ? 'needs you · ' : ''}stellarator — ${tilde(cwd).replace(/[\p{Cc}\p{Cf}]/gu, '')}`

export async function runInterface(o: {
  version: string
  home: string
  cwd: string
  session: Session
  /** `provider/model`. */
  model: string
  /** The address given at start for `model`'s provider. */
  baseUrl?: string
  budgetUsd?: number
  demo?: boolean
  /** The session goes when the process leaves (a plain --demo). */
  throwaway?: boolean
  /** `--local`: every session this process opens stays off remote access. */
  local?: true
  /** Lines in and out, no cursor movement or colour. */
  plain: boolean
  /**
   * Builds the provider for a `provider/model` at a base URL, or throws the line to show; a promise
   * when it reads a credential first (Polytrope's).
   */
  sendFor(model: string, baseUrl: string | undefined, hooks?: SendHooks): Sent | Promise<Sent>
  /** The models the person's Polytrope account may use, for /model; null when not signed in. */
  accountModels?(): Promise<Model[] | null>
  /** What pays a polytrope/* model's calls: the credits left, or the plan's meter when it pays. */
  balance?(): Promise<Funds | null>
  /** /login and /logout; none in the demo. */
  account?: Account
  /** Stored keys; none in the demo or under an agent's command. */
  routes?: CommandContext['routes']
  /** `@name message` and /agents; none in the demo or under an agent's command. */
  agents?: HostedAgents
  /** /doctor's checks; left out, /doctor says it is not available. */
  doctor?(live: DoctorLive): Promise<Check[]>
  secrets(): string[]
  /** Settles once a secret still being read at start is among `secrets`; `unreadable` if it is not known. */
  secretsReady?(): Promise<{ unreadable?: boolean } | undefined>
  /** A scripted model in place of every provider (`--demo`); it gets the asker to show cards. */
  send?: (asker: Asker) => Send
  /** Opens on the list of this folder's sessions (`stellarator resume` with no id). */
  pickSession?: boolean
  /** Opens in the Section (`--section`). */
  section?: boolean
  /** Opens the first run: how to run models, a model, a theme and a mode (cli.ts says when). */
  firstRun?: boolean
  /**
   * The terminal's answers to OSC 11 and to the kitty keyboard query, asked by cli.ts; the first is
   * waited for at most `ms`. It ends the asking.
   */
  terminal?: (ms?: number) => Promise<{ background: string; kittyKeys: boolean }>
  /** Opens the sandbox for a session's folder; always given (Full access decides turn by turn). */
  contain?(sessionDir: string, cwd?: string): Promise<Containment>
  /** The start folder's trust (`folderTrust`); left out in the demo, where nothing is asked. */
  trust?: Trust
  /** The mode the start asks for (cli.ts decides it). */
  mode?: Mode
  /** Folders `--add-dir` named, checked by cli.ts: added as `/add-dir` adds them. */
  addDirs?: string[]
  /**
   * Started by the machine's service for another device (`stellarator machine session`): no view, the first message
   * from that device, and gone once idle. `ticket` names the start in the hello.
   */
  served?: { ticket: string; text?: string; images?: Picture[]; from?: string }
}): Promise<number> {
  let scripted: Send | undefined
  /** Whether the terminal said its background colour; null when it was not asked. */
  let heard: boolean | null = null
  /** The colours the terminal shows: its own hint until it has answered. */
  let scheme: 'night' | 'day' = schemeFromEnv(process.env) ?? 'night'
  const store: Store = createStore({
    version: o.version,
    home: o.home,
    cwd: o.cwd,
    session: o.session,
    model: o.model,
    baseUrl: o.baseUrl,
    budgetUsd: o.budgetUsd,
    demo: o.demo,
    throwaway: o.throwaway,
    ...(o.local && { local: true as const }),
    plain: o.plain,
    sendFor: (model, baseUrl, hooks) => {
      if (!o.send) return o.sendFor(model, baseUrl, hooks)
      scripted ??= o.send(store.asker)
      return scripted
    },
    secrets: o.secrets,
    ...(o.secretsReady && { secretsReady: o.secretsReady }),
    ...(o.accountModels && { accountModels: o.accountModels }),
    ...(o.balance && { balance: o.balance }),
    ...(o.account && { account: o.account }),
    scheme: () => scheme,
    ...(o.routes && { routes: o.routes }),
    ...(o.agents && { agents: o.agents }),
    // The terminal's answer to the background question is known only once the view starts.
    ...(o.doctor && {
      doctor: (live: DoctorLive) =>
        o.doctor?.({ ...live, background: heard }) ?? Promise.resolve([]),
    }),
    ...(o.contain && { contain: o.contain }),
    ...(o.trust && { trust: o.trust }),
    ...(o.mode && { mode: o.mode }),
    ...(o.addDirs && { addDirs: o.addDirs }),
    // Nobody is there to answer a question: the lines come from a pipe (plain mode's own test).
    piped: !process.stdin.isTTY,
    // OSC 52 for /copy, in the Ink view only: plain mode writes no escape.
    ...(!o.plain && { write: (raw: string) => void process.stdout.write(raw) }),
  })

  // Another device reaches the session through this machine's service, when one runs: never the demo or a
  // throwaway, a session kept local, or one an agent's command started.
  const remote =
    o.served ||
    o.demo ||
    o.throwaway ||
    o.local ||
    o.session.meta.local ||
    process.env.STELLARATOR_SESSION
      ? undefined
      : attachRemote(store, { home: o.home, cwd: o.cwd, version: o.version, served: false })

  // SIGTERM and SIGHUP (the terminal closed) leave at once, ending the jobs; SIGINT as onSigint says.
  const leave = () => void store.quit(true)
  // A closed terminal fails what is read from or written to it with EIO (a pipe whose reader left,
  // EPIPE), and that can come before its SIGHUP: the person has left. Nothing more is said to it.
  // Once they have, any error of the terminal is its being gone: Ink giving it back its mode fails
  // too, on Bun with no code.
  let gone = false
  const hangUp = () => {
    gone = true
    leave()
  }
  const onGone = (error: NodeJS.ErrnoException) => {
    if (!gone && error.code !== 'EIO' && error.code !== 'EPIPE') throw error
    hangUp()
  }
  const onInt = onSigint(o.plain, store)
  process.on('SIGTERM', leave)
  process.on('SIGHUP', hangUp)
  process.on('SIGINT', onInt)
  process.stdout.on('error', onGone)
  process.stdin.on('error', onGone)
  // From afar nobody is asked: the folder's recorded trust stands, and cli.ts opens no first run.
  if (!o.served) startQuestions(store, o)

  /** Whether the terminal's alternate screen is on; it is never left on, however this process ends. */
  let alt = false
  /** Ends the view. Its last frame is drawn as it ends, so in a crash it goes first, into the screen that closes. */
  let unmount = () => {}
  /** The window's title now; empty, as it is left, the terminal's own again. */
  let title = ''
  const retitle = (next: string) => {
    if (next !== title && !gone) process.stdout.write(`\x1b]2;${next}\x1b\\`)
    title = next
  }
  const leaveAlt = () => {
    if (alt) unmount()
    if (alt && !gone) process.stdout.write(ALT_OFF)
    alt = false
    retitle('')
  }
  let code = 0
  try {
    if (o.served) {
      code = await runServed(store, o, o.served)
    } else if (o.plain) {
      await runPlain(store, { input: process.stdin, write: (text) => process.stdout.write(text) })
    } else {
      const [{ render }, { App }] = await Promise.all([import('ink'), import('./view/App.js')])
      // ctrl+g's draft folders, where they live, that a crashed interface left.
      sweepDrafts()
      // Ready to mount: the terminal has had until now to say its colours, and 80 ms more when the
      // answer is still wanted and has not come (over ssh it can take a round trip). A turn of the
      // event loop before, so an answer that has already arrived is read; and one after, since Node
      // stops reading a paused stdin on the next tick and Ink must find it so.
      const turn = () => new Promise((resolve) => setImmediate(resolve))
      await turn()
      const saved = store.get().theme
      const wanted = saved === 'auto' && !schemeFromEnv(process.env)
      const answers = await o.terminal?.(wanted ? 80 : 0)
      const reply = answers?.background ?? ''
      heard = o.terminal && (wanted || reply) ? reply !== '' : null
      await turn()
      scheme = schemeFromEnv(process.env) ?? schemeFromOsc11(reply) ?? 'night'
      // What `auto` shows; a theme the person chose is made from its own name by the view.
      const theme = makeTheme(scheme, depthOf(process.env, Boolean(process.stdout.isTTY)))
      // A terminal made narrower rewraps each row of the live frame that no longer fits, so the
      // frame is taller than Ink knows when it erases it to draw again: the cursor is first moved
      // up by the rows the rewrap added above it. This listener goes in before Ink's, so it runs
      // first. A terminal that does not rewrap (xterm) cuts the rows instead; there the move
      // would reach above the frame, which is why it is made only for the rows that rewrapped.
      const frame: Frame = { widths: [], row: 0, col: 0 }
      let width = process.stdout.columns || 80
      const onResize = () => {
        const cols = process.stdout.columns || width
        if (cols < width && process.stdout.isTTY) {
          let extra = Math.floor(frame.col / cols)
          for (const w of frame.widths.slice(0, frame.row))
            extra += Math.max(1, Math.ceil(w / cols)) - 1
          if (extra > 0) process.stdout.write(`\x1b[${extra}A`)
        }
        width = cols
      }
      process.stdout.on('resize', onResize)
      // The bell, in this view only: plain mode writes no escape or control byte.
      const ringer = bell(bellAfter(process.env.STELLARATOR_BELL_AFTER_MS))
      // The view's esc and ctrl+c reach the store through here, so the bell knows the person
      // ended the turn.
      const view: Store = {
        ...store,
        interrupt: (kill) => {
          ringer.stopped()
          store.interrupt(kill)
        },
      }
      // ctrl+l: the live frame is erased; the composer renders again at once and Ink, holding no
      // frame, draws it whole. The scrollback above is the terminal's own and is left alone.
      let clear = () => {}
      const onAlt = (on: boolean) => {
        clear()
        alt = on
        process.stdout.write(on ? ALT_ON : ALT_OFF)
      }
      process.once('exit', leaveAlt)
      retitle(titleOf(o.cwd, store.get().card !== null))
      const instance = render(
        createElement(App, { store: view, theme, frame, onRedraw: () => clear(), onAlt }),
        {
          exitOnCtrlC: false,
          incrementalRendering: true,
          // This view opens only when input and output are terminals (plain mode otherwise). Left
          // to itself Ink draws nothing but a last frame where CI is set, terminal or not.
          interactive: true,
          // A terminal that answers the kitty keyboard query reports shift+enter apart from enter.
          // Ink turns on only the disambiguated keys, and puts the mode back on the way out and
          // around ctrl+g's editor. Ink's own query waits 200 ms from here and no longer, which a
          // busy machine or a slow line misses, so the answer to the one made at the start counts;
          // Ink asks only a terminal that had not answered it.
          kittyKeyboard: { mode: answers?.kittyKeys ? 'enabled' : 'auto' },
        },
      )
      clear = () => instance.clear()
      unmount = () => instance.unmount()
      let prev = store.get()
      const stopBell = store.subscribe(() => {
        const next = store.get()
        if (ringer.change(prev, next, Date.now())) process.stdout.write('\x07')
        retitle(titleOf(o.cwd, next.card !== null))
        prev = next
      })
      await new Promise<void>((done) => {
        const check = () => {
          if (store.get().exited) done()
        }
        store.subscribe(check)
        check()
      })
      stopBell()
      await instance.waitUntilRenderFlush()
      instance.unmount()
      await instance.waitUntilExit()
      process.stdout.off('resize', onResize)
    }
  } finally {
    leaveAlt()
    process.off('exit', leaveAlt)
    remote?.close()
    process.off('SIGTERM', leave)
    process.off('SIGHUP', hangUp)
    process.off('SIGINT', onInt)
  }
  // A session from afar prints nothing: what it would say is the person's own.
  if (!gone && !o.served) process.stdout.write(`${store.farewell().join('\n')}\n`)
  return code
}

/**
 * A session the machine's service started, with no view: always sandboxed, so where the sandbox cannot run it ends
 * before anything is said or sent. The first message goes in before the service hears of it; then it is attached
 * as served and stays until it is told to leave or has had nothing to do for ten minutes. The exit code.
 */
async function runServed(
  store: Store,
  o: { home: string; cwd: string; version: string },
  served: NonNullable<Parameters<typeof runInterface>[0]['served']>,
): Promise<number> {
  const refuse = async (line: string) => {
    process.stderr.write(`${line}\n`)
    await store.quit(true)
    return 1
  }
  // Told to leave (SIGTERM) while the sandbox opens: nothing was said or sent.
  await until(store, (s) => s.header.sandbox !== 'starting' || s.exited)
  if (store.get().exited) return 0
  if (store.get().header.sandbox !== 'on')
    return refuse(`The sandbox cannot run in ${o.cwd}, so no session starts there from afar.`)
  if (served.text !== undefined || served.images?.length) {
    const before = store.get().items.length
    if (!store.submitRemote(served.from ?? 'another device', served.text ?? '', served.images)) {
      const said = store
        .get()
        .items.slice(before)
        .find((item) => item.kind === 'notice')
      return refuse(said?.kind === 'notice' ? said.text : 'The first message was refused.')
    }
  }
  const remote = attachRemote(store, {
    home: o.home,
    cwd: o.cwd,
    version: o.version,
    served: true,
    ticket: served.ticket,
    onLeave: () => void store.quit(true),
  })
  const idle = idleRule(store)
  await until(store, (s) => s.exited)
  idle.stop()
  remote.close()
  return 0
}
