// The interface's entry, loaded by cli.ts once the header is on screen: it makes the store, takes
// the terminal's colours (cli.ts asked for them), then runs the Ink view or plain mode until the
// person leaves.

import { createElement } from 'react'
import type { Model } from '../providers/polytrope.js'
import type { Send, SendHooks } from '../providers/shared.js'
import type { Asker } from '../safety/ask.js'
import type { Containment } from '../safety/containment.js'
import type { Session } from '../session/session.js'
import type { Check, DoctorLive } from './doctor.js'
import { sweepDrafts } from './external.js'
import { runPlain } from './plain.js'
import {
  type Account,
  createStore,
  type Funds,
  type HostedAgents,
  type State,
  type Store,
} from './store.js'
import { depthOf, makeTheme, schemeFromEnv, schemeFromOsc11 } from './theme.js'
import type { Frame } from './view/Spans.js'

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
  /** Lines in and out, no cursor movement or colour. */
  plain: boolean
  /**
   * Builds the provider for a `provider/model` at a base URL, or throws the line to show; a promise
   * when it reads a credential first (Polytrope's).
   */
  sendFor(model: string, baseUrl: string | undefined, hooks?: SendHooks): Send | Promise<Send>
  /** The models the person's Polytrope account may use, for /model; null when not signed in. */
  accountModels?(): Promise<Model[] | null>
  /** What pays a polytrope/* model's calls: the credits left, or the plan's meter when it pays. */
  balance?(): Promise<Funds | null>
  /** /login and /logout; none in the demo. */
  account?: Account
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
  /** Opens on /login: a first start with no key and no sign-in (cli.ts says when). */
  signIn?: boolean
  /** The terminal's answer to OSC 11, asked by cli.ts, waited for at most `ms`; it ends the asking. */
  background?: (ms?: number) => Promise<string>
  /** Opens the sandbox for a session's folder; left out with --no-sandbox. */
  contain?(sessionDir: string): Promise<Containment>
}): Promise<number> {
  let scripted: Send | undefined
  /** Whether the terminal said its background colour; null when it was not asked. */
  let heard: boolean | null = null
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
    ...(o.agents && { agents: o.agents }),
    // The terminal's answer to the background question is known only once the view starts.
    ...(o.doctor && {
      doctor: (live: DoctorLive) =>
        o.doctor?.({ ...live, background: heard }) ?? Promise.resolve([]),
    }),
    ...(o.contain && { contain: o.contain }),
    // OSC 52 for /copy, in the Ink view only: plain mode writes no escape.
    ...(!o.plain && { write: (raw: string) => void process.stdout.write(raw) }),
  })

  // SIGTERM and SIGHUP (the terminal closed) leave at once, ending the jobs; SIGINT as onSigint says.
  const leave = () => void store.quit(true)
  const onInt = onSigint(o.plain, store)
  process.on('SIGTERM', leave)
  process.on('SIGHUP', leave)
  process.on('SIGINT', onInt)
  if (o.pickSession) store.submit('/resume')
  if (o.signIn) store.submit('/login')

  try {
    if (o.plain) {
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
      const reply = (await o.background?.(wanted ? 80 : 0)) ?? ''
      heard = o.background && (wanted || reply) ? reply !== '' : null
      await turn()
      const scheme =
        saved !== 'auto' ? saved : (schemeFromEnv(process.env) ?? schemeFromOsc11(reply) ?? 'night')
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
      const instance = render(
        createElement(App, { store: view, theme, frame, onRedraw: () => clear() }),
        {
          exitOnCtrlC: false,
          incrementalRendering: true,
          // This view opens only when input and output are terminals (plain mode otherwise). Left
          // to itself Ink draws nothing but a last frame where CI is set, terminal or not.
          interactive: true,
          // A terminal that answers the kitty keyboard query reports shift+enter apart from enter.
          // Ink asks, turns on only the disambiguated keys, and puts the mode back on the way out
          // and around ctrl+g's editor.
          kittyKeyboard: { mode: 'auto' },
        },
      )
      clear = () => instance.clear()
      let prev = store.get()
      const stopBell = store.subscribe(() => {
        const next = store.get()
        if (ringer.change(prev, next, Date.now())) process.stdout.write('\x07')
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
    process.off('SIGTERM', leave)
    process.off('SIGHUP', leave)
    process.off('SIGINT', onInt)
  }
  process.stdout.write(`${store.farewell().join('\n')}\n`)
  return 0
}
