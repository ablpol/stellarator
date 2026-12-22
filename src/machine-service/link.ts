import {
  acceptChannel,
  type Channel,
  type FrameHeader,
  type FromMachine,
  fromMachineSchema,
  MAX_MESSAGE_BYTES,
  ProtocolError,
  type ProvenDevice,
  parseFrameHeader,
  type ResetReason,
  resetFrame,
  type ToMachine,
  toMachineSchema,
} from '../machines/index.js'
import { PolytropeError } from '../polytrope/api.js'
import type { keyStore } from './keys.js'
import type { MachineServer } from './server.js'
import type { LinkState } from './socket.js'
import { type Log, syncTrust, type Trust, type TrustProblem } from './trust.js'

/** No frame and no ping for this long: the stream is dead. */
export const LINK_IDLE_MS = 45_000
/** Doubling, with a fifth of jitter. */
export const BACKOFF_MS = [1_000, 60_000] as const
/** The machine's own count, under the relay's 600. */
export const OWN_FRAMES_PER_MINUTE = 540
export const OWN_BYTES_PER_MINUTE = 7 * 1024 * 1024

const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS
/** A stream open this long puts the backoff back to its start. */
const STEADY_MS = MINUTE_MS
const OFF_RETRY_MS = 5 * MINUTE_MS
const SIGN_IN_CHECK_MS = MINUTE_MS
/** A hello from a device the machine does not know reads the directory at most this often. */
const UNKNOWN_SYNC_MS = 10_000
/** Resets in all, and hellos a proven device's channel takes, at most one this often. */
const RESET_GAP_MS = 1_000
const HELLO_GAP_MS = 1_000
const RETRY_AFTER_MAX_S = 60
/** What one channel may hold unsealed. */
const QUEUE_MAX_BYTES = MAX_MESSAGE_BYTES
const encoder = new TextEncoder()

interface Out {
  message: FromMachine
  key?: string
  bytes: number
  sealed: boolean
  done: ((posted: boolean) => void)[]
}
interface Held {
  channel: Channel
  generation: number
}
interface Live extends Held {
  queue: Out[]
  unsealed: number
  posting: boolean
  stop: AbortController
}
type End =
  | { kind: 'ended' }
  | { kind: 'again' }
  | { kind: 'replaced' }
  | { kind: 'problem'; problem: TrustProblem }

/** Resolves after `ms`, or at once when `signal` aborts. */
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
  })

const codeOf = (e: unknown) =>
  e instanceof PolytropeError || e instanceof ProtocolError ? e.code : 'error'

/** A bad message's `id`, when it is one a good message could carry. */
const idOf = (message: unknown): string | undefined => {
  const id = (message as { id?: unknown } | null)?.id
  return typeof id === 'string' && id.length >= 1 && id.length <= 32 ? id : undefined
}

/**
 * The machine's link to Polytrope: one stream down, posts up, and a sealed channel per app. It
 * keeps the machine among the trusted devices (`syncTrust`) on connecting, on a directory event and
 * once a day; backs off while the server cannot be reached; and stops asking when only the person
 * can help. Frames are counted against the relay's limits by the machine itself, each channel's
 * posted one at a time and in order, and a frame the relay took is never posted again.
 */
export function openLink(o: {
  api: MachineServer
  keys: ReturnType<typeof keyStore>
  log: Log
  /** The sign-in token as the credential store holds it now; read while signed out, to notice a new sign-in. */
  token(): Promise<string | undefined>
  onMessage(from: ProvenDevice, message: ToMachine): void
  /** A message that is not of `toMachineSchema`. */
  onBad(from: ProvenDevice, id: string | undefined): void
  onChannel(deviceId: string, open: boolean): void
  onState(state: LinkState, name?: string): void
}): {
  state(): LinkState
  /** Queues a message for an app. `key`: a queued, unsealed message of the same key is replaced. Resolves true once posted, false when the channel went first. */
  send(deviceId: string, message: FromMachine, key?: string): Promise<boolean>
  /** Try again now: setup finished, or the sign-in changed. */
  reload(): void
  close(): Promise<void>
} {
  const { api, log } = o
  let state: LinkState = 'connecting'
  let name: string | undefined
  let trust: Extract<Trust, { ok: true }> | undefined
  const live = new Map<string, Live>()
  const waiting = new Map<string, Held>()
  /** When each proven device's last hello was taken. */
  const helloAt = new Map<string, number>()
  const closing = new AbortController()
  /** Cut short by `reload` (or `close`): the wait the run loop is in ends now. */
  let wake = new AbortController()
  let stream: AbortController | undefined
  let cutWith: End | undefined
  let daily: ReturnType<typeof setTimeout> | undefined
  let lastSyncAt = Number.NEGATIVE_INFINITY
  let lastResetAt = Number.NEGATIVE_INFINITY
  const resets = { since: 0, loggedAt: Number.NEGATIVE_INFINITY }
  const own = { minute: -1, frames: 0, bytes: 0 }

  const set = (next: LinkState) => {
    if (next === state || closing.signal.aborted) return
    state = next
    o.onState(state, name)
  }

  // ---- the machine's own count, by the UTC minute as the relay counts

  /** Counts a frame: 0 when it fits this minute, else how long until the next. */
  const take = (bytes: number): number => {
    const now = Date.now()
    const minute = Math.floor(now / MINUTE_MS)
    if (minute !== own.minute) Object.assign(own, { minute, frames: 0, bytes: 0 })
    if (own.frames + 1 > OWN_FRAMES_PER_MINUTE || own.bytes + bytes > OWN_BYTES_PER_MINUTE)
      return (minute + 1) * MINUTE_MS - now
    own.frames++
    own.bytes += bytes
    return 0
  }
  /** A welcome or a reset: posted now if the count allows, else not at all; never queued, never again. */
  const postOnce = async (frame: Uint8Array): Promise<boolean> => {
    if (take(frame.length) > 0) return false
    try {
      return await api.post(frame)
    } catch {
      return false
    }
  }

  // ---- channels

  const drop = (id: string, l: Live) => {
    if (live.get(id) !== l) return
    live.delete(id)
    l.stop.abort()
    for (const out of l.queue.splice(0)) for (const done of out.done) done(false)
    o.onChannel(id, false)
  }
  const dropAll = () => {
    for (const [id, l] of live) drop(id, l)
    waiting.clear()
    helloAt.clear()
  }
  /** After every sync: a channel of a device no longer proven, or of another generation, goes. */
  const apply = (t: Extract<Trust, { ok: true }>) => {
    trust = t
    const proven = new Set(t.devices.map((d) => d.id))
    const stale = (id: string, h: Held) => !proven.has(id) || h.generation !== t.self.generation
    for (const [id, l] of live) if (stale(id, l)) drop(id, l)
    for (const [id, w] of waiting) if (stale(id, w)) waiting.delete(id)
    for (const id of helloAt.keys()) if (!proven.has(id)) helloAt.delete(id)
    if (t.name !== name) {
      name = t.name
      if (state === 'online') o.onState(state, name)
    }
  }

  const reset = (h: FrameHeader, reason: ResetReason) => {
    const self = trust?.self
    if (!self) return
    const now = Date.now()
    resets.since++
    if (now - resets.loggedAt >= MINUTE_MS) {
      log('reset', { reason, count: resets.since })
      resets.since = 0
      resets.loggedAt = now
    }
    // At most one a second in all: a dishonest relay can invent senders without end.
    if (now - lastResetAt < RESET_GAP_MS) return
    lastResetAt = now
    void postOnce(
      resetFrame({
        sender: self.id,
        receiver: h.sender,
        channel: h.channel,
        generation: self.generation,
        reason,
      }),
    )
  }

  const hello = (h: FrameHeader, frame: Uint8Array, mayAsk: boolean) => {
    const t = trust
    if (!t) return
    // A hello of a channel already held is a replay: it displaces nothing and costs nothing.
    if (live.get(h.sender)?.channel.id === h.channel) return
    if (waiting.get(h.sender)?.channel.id === h.channel) return
    if (t.devices.some((d) => d.id === h.sender)) {
      const last = helloAt.get(h.sender)
      if (last !== undefined && Date.now() - last < HELLO_GAP_MS) return
      helloAt.set(h.sender, Date.now())
    }
    let accepted: ReturnType<typeof acceptChannel>
    try {
      accepted = acceptChannel(t.self, frame, t.devices)
    } catch (e) {
      const code = e instanceof ProtocolError ? e.code : undefined
      if (code === 'unknown_device' && mayAsk && Date.now() - lastSyncAt >= UNKNOWN_SYNC_MS)
        return resync(() => hello(h, frame, false))
      if (code === 'unknown_device' || code === 'kind_not_allowed') reset(h, 'refused')
      else if (code === 'generation') reset(h, 'generation')
      return // bad_frame: a frame that fails to open, and nothing is answered
    }
    const held: Held = { channel: accepted.channel, generation: t.self.generation }
    waiting.set(h.sender, held)
    void postOnce(accepted.welcome).then((posted) => {
      if (!posted && waiting.get(h.sender) === held) waiting.delete(h.sender)
    })
  }

  const frameIn = (frame: Uint8Array) => {
    const self = trust?.self
    if (!self) return
    let h: FrameHeader
    try {
      h = parseFrameHeader(frame)
    } catch {
      return
    }
    if (h.receiver !== self.id) return
    if (h.type === 'hello') return hello(h, frame, true)
    if (h.type !== 'data' && h.type !== 'reset') return
    const l = live.get(h.sender)
    const w = waiting.get(h.sender)
    const held = l?.channel.id === h.channel ? l : w?.channel.id === h.channel ? w : undefined
    if (!held) {
      if (h.type === 'data') reset(h, 'no_channel')
      return
    }
    let message: unknown
    try {
      message = held.channel.open(frame)
    } catch {
      // Replayed, out of order, another generation, a reset, or not sealed by the peer: the channel ends.
      if (held === l) drop(h.sender, l)
      else waiting.delete(h.sender)
      return
    }
    if (held === w) {
      // The first data frame under the new channel: only now does the older one go.
      waiting.delete(h.sender)
      if (l) drop(h.sender, l)
      live.set(h.sender, {
        ...w,
        queue: [],
        unsealed: 0,
        posting: false,
        stop: new AbortController(),
      })
      o.onChannel(h.sender, true)
    }
    if (message === undefined) return
    const parsed = toMachineSchema.safeParse(message)
    if (parsed.success) o.onMessage(held.channel.peer, parsed.data)
    else o.onBad(held.channel.peer, idOf(message))
  }

  // ---- posts

  /** One frame, the same bytes again after a 429 that says when; false when the channel must go. */
  const deliver = async (frame: Uint8Array, signal: AbortSignal): Promise<boolean> => {
    for (;;) {
      for (let wait = take(frame.length); wait > 0; wait = take(frame.length)) {
        await sleep(wait, signal)
        if (signal.aborted) return false
      }
      if (signal.aborted) return false
      try {
        return await api.post(frame)
      } catch (e) {
        // Any other refusal, or no answer: the relay may have taken it, so it is never posted again.
        const seconds =
          e instanceof PolytropeError && e.status === 429 && e.code === 'link_rate_limited'
            ? e.retryAfterS
            : undefined
        if (!seconds || seconds <= 0 || seconds > RETRY_AFTER_MAX_S) return false
        log('limited', { seconds })
        await sleep(seconds * 1000, signal)
        if (signal.aborted) return false
      }
    }
  }
  const pump = async (id: string, l: Live) => {
    if (l.posting) return
    l.posting = true
    try {
      while (live.get(id) === l && l.queue.length > 0) {
        const out = l.queue[0] as Out
        let frames: Uint8Array[]
        try {
          frames = l.channel.seal(out.message)
        } catch {
          return drop(id, l)
        }
        out.sealed = true
        l.unsealed -= out.bytes
        for (const frame of frames) if (!(await deliver(frame, l.stop.signal))) return drop(id, l)
        l.queue.shift()
        for (const done of out.done) done(true)
      }
    } finally {
      l.posting = false
    }
  }

  // ---- syncs

  let chain: Promise<unknown> = Promise.resolve()
  let queued: Promise<Trust> | undefined
  /** One sync at a time; a request while one waits to start shares it. */
  const sync = (): Promise<Trust> => {
    if (queued) return queued
    lastSyncAt = Date.now()
    const p = chain.then(async () => {
      queued = undefined
      const t = await syncTrust({ api, keys: o.keys, log })
      if (t.ok && !closing.signal.aborted) apply(t)
      if (daily !== undefined) armDaily()
      return t
    })
    queued = p
    chain = p.catch(() => {})
    return p
  }
  const cut = (end: End) => {
    cutWith ??= end
    stream?.abort()
  }
  /** A sync without leaving the stream: a problem it finds, or a failure, ends the stream. */
  const resync = (then?: () => void) => {
    const s = stream
    if (!s) return
    sync().then(
      (t) => {
        if (stream !== s) return
        if (!t.ok) cut({ kind: 'problem', problem: t.problem })
        else then?.()
      },
      (e) => {
        if (stream !== s) return
        log('link.failed', { code: codeOf(e) })
        cut({ kind: 'ended' })
      },
    )
  }
  const armDaily = () => {
    clearTimeout(daily)
    daily = setTimeout(() => resync(), DAY_MS)
  }

  // ---- the stream, and the loop around it

  const streamOnce = async (): Promise<{ end: End; openedAt?: number }> => {
    const ctl = new AbortController()
    stream = ctl
    cutWith = undefined
    let openedAt: number | undefined
    let end: End = { kind: 'ended' }
    let idle = setTimeout(() => ctl.abort(), LINK_IDLE_MS)
    try {
      for await (const e of api.stream(ctl.signal)) {
        clearTimeout(idle)
        idle = setTimeout(() => ctl.abort(), LINK_IDLE_MS)
        if (e.event === 'open') {
          openedAt = Date.now()
          wake = new AbortController()
          set('online')
          armDaily()
        } else if (e.event === 'frame') frameIn(e.frame)
        else if (e.event === 'directory') resync()
        else if (e.event === 'replaced') {
          end = { kind: 'replaced' }
          break
        }
      }
    } catch (e) {
      if (!ctl.signal.aborted) {
        if (e instanceof PolytropeError && e.status === 401)
          end = { kind: 'problem', problem: 'signed_out' }
        else if (e instanceof PolytropeError && e.status === 409 && e.code === 'feature_off')
          end = { kind: 'problem', problem: 'off' }
        else log('link.failed', { code: codeOf(e) })
      }
    } finally {
      clearTimeout(idle)
      clearTimeout(daily)
      daily = undefined
      ctl.abort()
      stream = undefined
    }
    return { end: cutWith ?? end, openedAt }
  }

  /** Waits `ms` (for ever with none): 'reload' when cut short. */
  const rest = async (ms?: number): Promise<'reload' | 'time'> => {
    const w = wake
    if (ms === undefined)
      await new Promise<void>((resolve) => {
        if (w.signal.aborted) return resolve()
        w.signal.addEventListener('abort', () => resolve(), { once: true })
      })
    else await sleep(ms, w.signal)
    if (!w.signal.aborted) return 'time'
    wake = new AbortController()
    return 'reload'
  }
  /** Signed out: the credential store, never the server, is read once a minute for a new token. */
  const newSignIn = async (): Promise<void> => {
    let before: string | undefined
    try {
      before = await o.token()
    } catch {}
    for (;;) {
      if ((await rest(SIGN_IN_CHECK_MS)) === 'reload') return
      try {
        if ((await o.token()) !== before) return
      } catch {} // the store cannot be read now: unchanged
    }
  }

  const run = async () => {
    let delay: number = BACKOFF_MS[0]
    while (!closing.signal.aborted) {
      let found: { end: End; openedAt?: number } = { end: { kind: 'ended' } }
      try {
        const t = await sync()
        if (closing.signal.aborted) return
        found = t.ok ? await streamOnce() : { end: { kind: 'problem', problem: t.problem } }
      } catch (e) {
        log('link.failed', { code: codeOf(e) })
      }
      if (closing.signal.aborted) return
      const { end, openedAt } = found
      if (end.kind === 'again') {
        delay = BACKOFF_MS[0]
        set('connecting')
      } else if (end.kind === 'ended') {
        set('offline')
        if (openedAt !== undefined && Date.now() - openedAt >= STEADY_MS) delay = BACKOFF_MS[0]
        if ((await rest(delay * (1 - Math.random() / 5))) === 'reload') {
          delay = BACKOFF_MS[0]
          set('connecting')
        } else delay = Math.min(delay * 2, BACKOFF_MS[1])
      } else {
        // Only the person, the owner or time can help: every channel goes, and nothing more is
        // asked of the server but what each state allows.
        dropAll()
        delay = BACKOFF_MS[0]
        const now = end.kind === 'replaced' ? 'replaced' : end.problem
        set(now)
        if (now === 'off') {
          if ((await rest(OFF_RETRY_MS)) === 'reload') set('connecting')
        } else {
          if (now === 'signed_out') await newSignIn()
          else await rest()
          set('connecting')
        }
      }
    }
  }
  const done = run().catch((e) => log('link.failed', { code: codeOf(e) }))

  return {
    state: () => state,
    send(deviceId, message, key) {
      const l = live.get(deviceId)
      if (!l) return Promise.resolve(false)
      const checked = fromMachineSchema.parse(message)
      const bytes = encoder.encode(JSON.stringify(checked)).length
      return new Promise<boolean>((resolve) => {
        const same = key === undefined ? undefined : l.queue.find((q) => q.key === key && !q.sealed)
        if (same) {
          l.unsealed += bytes - same.bytes
          Object.assign(same, { message: checked, bytes })
          same.done.push(resolve)
        } else {
          l.queue.push({ message: checked, key, bytes, sealed: false, done: [resolve] })
          l.unsealed += bytes
        }
        if (l.unsealed > QUEUE_MAX_BYTES) return drop(deviceId, l)
        void pump(deviceId, l)
      })
    },
    reload() {
      if (state === 'online' && stream) resync()
      else if (stream) cut({ kind: 'again' })
      else wake.abort()
    },
    async close() {
      closing.abort()
      wake.abort()
      stream?.abort()
      clearTimeout(daily)
      dropAll()
      await done
    },
  }
}
