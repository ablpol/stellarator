import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { keyStore } from '../../src/machine-service/keys'
import {
  BACKOFF_MS,
  LINK_IDLE_MS,
  OWN_BYTES_PER_MINUTE,
  OWN_FRAMES_PER_MINUTE,
  openLink,
} from '../../src/machine-service/link'
import { type MachineServer, machineServer } from '../../src/machine-service/server'
import {
  type Channel,
  type ChannelSelf,
  FRAME_HEADER_BYTES,
  type FromMachine,
  idBytes,
  newId,
  newKeyPair,
  openChannel,
  type ProvenDevice,
  parseFrameHeader,
  resetReason,
  type ToMachine,
} from '../../src/machines'
import type { KeyPair } from '../../src/machines/noise'
import { PolytropeError } from '../../src/polytrope/api'
import { type FakeApp, type FakeRelay, fakeRelay, newDevicePairing } from './fake-relay'

// Captured before any test fakes the clock: real waits let real sockets move.
const realTimeout = globalThis.setTimeout
const realWait = (ms: number) => new Promise<void>((r) => realTimeout(r, ms))
const FAKE = {
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] as (
    | 'setTimeout'
    | 'clearTimeout'
    | 'setInterval'
    | 'clearInterval'
    | 'Date'
  )[],
}
const MINUTE = 60_000
const HOUR = 60 * MINUTE

let relay: FakeRelay | undefined
const homes: string[] = []
const links: { close(): Promise<void> }[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const l of links.splice(0)) await l.close()
  await relay?.close()
  relay = undefined
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

/** Waits in real time, the fake clock standing still, until `ok`. */
async function until(ok: () => boolean, ms = 10_000) {
  const end = performance.now() + ms
  while (!ok()) {
    if (performance.now() > end) throw new Error('timed out')
    await realWait(5)
  }
}

/** Moves the fake clock in steps, letting real sockets answer between them. */
async function pass(ms: number, step = 1000) {
  for (let t = 0; t < ms; t += step) {
    await vi.advanceTimersByTimeAsync(Math.min(step, ms - t))
    await realWait(15)
  }
}

/** A machine paired through the relay, with its keys in a temp home and its sign-in token in a store. */
async function machineOn(r: FakeRelay, approver: FakeApp, name = 'box') {
  const signIn = r.terminal()
  const pairing = await newDevicePairing(r.url, signIn.token, {
    kind: 'machine',
    name,
    system: 'linux',
  })
  expect(await approver.approve(pairing.code)).toBe('done')
  const me = await pairing.done
  const home = mkdtempSync(join(tmpdir(), 'stl-link-'))
  homes.push(home)
  const keys = keyStore({ home, server: r.url, env: { STELLARATOR_KEYCHAIN: 'off' } })
  const saved = {
    id: me.id,
    name,
    system: 'linux' as const,
    keyPair: me.keyPair,
    accountKey: me.accountKey,
    generation: me.generation,
  }
  await keys.save(saved)
  const store = { token: signIn.token as string | undefined }
  const api = machineServer({ server: r.url, token: async () => store.token })
  return { id: me.id, saved, keys, api, store }
}
type Machine = Awaited<ReturnType<typeof machineOn>>

/** The link under test, and everything it said. */
function start(m: Machine, o: { api?: MachineServer } = {}) {
  const seen = {
    states: [] as string[],
    names: [] as (string | undefined)[],
    heard: [] as { from: string; message: ToMachine }[],
    bad: [] as { from: string; id: string | undefined }[],
    channels: [] as [string, boolean][],
    log: [] as [string, Record<string, unknown> | undefined][],
  }
  const link = openLink({
    api: o.api ?? m.api,
    keys: m.keys,
    log: (event, fields) => seen.log.push([event, fields]),
    token: async () => m.store.token,
    onMessage: (from, message) => seen.heard.push({ from: from.id, message }),
    onBad: (from, id) => seen.bad.push({ from: from.id, id }),
    onChannel: (id, open) => seen.channels.push([id, open]),
    onState: (state, name) => {
      seen.states.push(state)
      seen.names.push(name)
    },
  })
  links.push(link)
  return { link, ...seen, state: () => link.state() }
}

/** The relay's app as it is inside: its keys, its client and its channels. */
interface AppInside {
  id: string
  keyPair: KeyPair
  accountKey: Uint8Array
  generation: number
  api: MachineServer
  channels: Map<string, Channel>
}
const inside = (a: FakeApp) => a as unknown as AppInside

/** Every frame `api` posts, kept in order (before the server answers). */
function recording(api: MachineServer) {
  const posted: Uint8Array[] = []
  const post = api.post
  api.post = async (frame) => {
    posted.push(frame)
    return post(frame)
  }
  return posted
}
const ofType = (frames: Uint8Array[], type: string) =>
  frames.filter((f) => parseFrameHeader(f).type === type)
const resetsIn = (frames: Uint8Array[]) =>
  ofType(frames, 'reset').map((f) => ({
    to: parseFrameHeader(f).receiver,
    channel: parseFrameHeader(f).channel,
    reason: resetReason(f),
  }))
const count = (r: FakeRelay, method: string, path: RegExp) =>
  r.requests.filter((q) => q.method === method && path.test(q.path)).length

type StreamEvent = Awaited<ReturnType<ReturnType<MachineServer['stream']>['next']>>['value']

/** A queue the scripted stream reads from: pushed events, then an end or a failure. */
function pipe() {
  const items: NonNullable<StreamEvent>[] = []
  let wake: (() => void) | undefined
  let ended: { error?: unknown } | undefined
  return {
    push(e: NonNullable<StreamEvent>) {
      items.push(e)
      wake?.()
    },
    end(error?: unknown) {
      ended = { error }
      wake?.()
    },
    async *read(signal: AbortSignal) {
      const stop = () => wake?.()
      signal.addEventListener('abort', stop)
      try {
        for (;;) {
          if (signal.aborted) return
          const next = items.shift()
          if (next) {
            yield next
            continue
          }
          if (ended) {
            if (ended.error) throw ended.error
            return
          }
          await new Promise<void>((r) => {
            wake = r
          })
          wake = undefined
        }
      } finally {
        signal.removeEventListener('abort', stop)
      }
    },
  }
}

/**
 * The machine's server played in memory, for the tests that count waits on a fake clock: the
 * directory is the relay's, read once; the stream and the posts are the test's.
 */
async function scripted(m: Machine) {
  const dir = await m.api.directory()
  const unreachable = () => new PolytropeError(0, 'unreachable', 'down')
  const s = {
    dir,
    down: false,
    directories: [] as number[],
    streams: 0,
    posts: [] as { frame: Uint8Array; at: number }[],
    answer: (_frame: Uint8Array): Promise<boolean> => Promise.resolve(true),
    current: undefined as ReturnType<typeof pipe> | undefined,
    feed(...frames: Uint8Array[]) {
      for (const frame of frames) s.current?.push({ event: 'frame', frame })
    },
    frames: () => s.posts.map((p) => p.frame),
    machine: dir.devices.find((d) => d.id === m.id) as ProvenDevice,
    api: undefined as unknown as MachineServer,
  }
  s.api = {
    ...m.api,
    directory: async () => {
      s.directories.push(Date.now())
      if (s.down) throw unreachable()
      return dir
    },
    post: async (frame: Uint8Array) => {
      s.posts.push({ frame, at: Date.now() })
      return s.answer(frame)
    },
    async *stream(signal: AbortSignal) {
      s.streams++
      if (s.down) throw unreachable()
      const p = pipe()
      s.current = p
      const ping = setInterval(() => p.push({ event: 'ping' }), 15_000)
      try {
        yield { event: 'open' as const }
        yield* p.read(signal)
      } finally {
        clearInterval(ping)
      }
    },
  }
  return s
}
type Script = Awaited<ReturnType<typeof scripted>>

const flush = () => vi.advanceTimersByTimeAsync(0)

/** The app's side of a channel, by hand: a hello the test feeds, the welcome the link posted. */
function helloFrom(
  app: FakeApp,
  machine: ProvenDevice,
  o: { id?: string; keyPair?: KeyPair; generation?: number } = {},
) {
  const a = inside(app)
  const self: ChannelSelf = {
    id: o.id ?? a.id,
    kind: 'app',
    keyPair: o.keyPair ?? a.keyPair,
    accountKey: a.accountKey,
    generation: o.generation ?? a.generation,
  }
  return openChannel(self, machine)
}
async function connect(s: Script, app: FakeApp, say?: ToMachine) {
  const h = helloFrom(app, s.machine)
  s.feed(h.hello)
  await flush()
  const welcome = ofType(s.frames(), 'welcome').at(-1)
  if (!welcome) throw new Error('no welcome')
  const channel = h.finish(welcome)
  s.feed(...channel.seal(say ?? { type: 'session.close', id: newId().slice(0, 8), session: 's' }))
  await flush()
  return { channel, hello: h.hello }
}
/** The app's reading of the machine's posts of `channel`: every message so far, each frame opened once. */
function reader(s: Script, channel: Channel) {
  let read = 0
  const got: FromMachine[] = []
  return () => {
    const frames = ofType(s.frames(), 'data').filter(
      (f) => parseFrameHeader(f).channel === channel.id,
    )
    for (const f of frames.slice(read)) {
      const message = channel.open(f)
      if (message !== undefined) got.push(message as FromMachine)
    }
    read = frames.length
    return got
  }
}

/** A frame of `type` with a header that parses and nothing sealed behind it. */
function forged(type: 'hello' | 'data', sender: string, receiver: string) {
  const f = new Uint8Array(FRAME_HEADER_BYTES + 48)
  f[0] = 1
  f[1] = type === 'hello' ? 1 : 3
  f.set(idBytes(sender), 2)
  f.set(idBytes(receiver), 18)
  f.set(crypto.getRandomValues(new Uint8Array(8)), 34)
  new DataView(f.buffer).setUint32(42, 1)
  return f
}

const ok = (re: string): FromMachine => ({ type: 'ok', re })
const items = (text: string): FromMachine => ({
  type: 'session.items',
  session: 's',
  process: 'p',
  from: 0,
  items: [{ kind: 'text', markdown: text }],
  total: 1,
})

// Real sockets under a stepped fake clock: a slow runner needs more than the default 5 s.
describe('openLink', { timeout: 20_000 }, () => {
  it('goes online, and an app opens a channel and is heard', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const l = start(m)
    expect(l.state()).toBe('connecting')
    await until(() => l.state() === 'online')
    expect(l.states).toEqual(['online'])
    expect(l.names).toEqual(['box'])

    await app.open(m.id)
    const id = app.send({ type: 'machine.read', protocol: 1, app: '1.0' })
    await until(() => l.heard.length === 1)
    expect(l.heard).toEqual([
      { from: app.id, message: { type: 'machine.read', id, protocol: 1, app: '1.0' } },
    ])
    expect(l.channels).toEqual([[app.id, true]])
    expect(await l.link.send(app.id, ok(id))).toBe(true)
    expect(await app.next('ok', { re: id, ms: 10_000 })).toEqual(ok(id))

    // Not of toMachineSchema: handed to onBad with the id it carried, and the channel lives on.
    app.send({ type: 'session.nonsense', id: 'x1' } as never)
    app.send({ type: 'session.close', session: 7, id: 'x'.repeat(33) } as never)
    await until(() => l.bad.length === 2)
    expect(l.bad).toEqual([
      { from: app.id, id: 'x1' },
      { from: app.id, id: undefined },
    ])
    expect(await l.link.send(app.id, ok('after'))).toBe(true)
    expect(await l.link.send(newId(), ok('nobody'))).toBe(false)
  })

  it('a machine-kind device, an unproven device and another generation cannot open a channel, and each hears its reset', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const two = await machineOn(relay, app, 'two')
    const s = await scripted(m)
    vi.useFakeTimers(FAKE)
    const l = start(m, { api: s.api })
    await flush()
    expect(l.state()).toBe('online')
    expect(s.directories).toHaveLength(1)

    // Another machine, its own keys and a row that proves: kind_not_allowed.
    const other = helloFrom(app, s.machine, { id: two.id, keyPair: two.saved.keyPair })
    s.feed(other.hello)
    await flush()
    expect(resetsIn(s.frames())).toEqual([
      { to: two.id, channel: parseFrameHeader(other.hello).channel, reason: 'refused' },
    ])
    expect(s.directories).toHaveLength(1)

    // A device with no row: the directory is read once (10 s after the last), then refused.
    await vi.advanceTimersByTimeAsync(10_000)
    const strangerId = newId()
    s.feed(helloFrom(app, s.machine, { id: strangerId, keyPair: newKeyPair() }).hello)
    await flush()
    expect(s.directories).toHaveLength(2)
    expect(resetsIn(s.frames()).at(-1)).toMatchObject({ to: strangerId, reason: 'refused' })
    // Within 10 s of that read: refused with no read.
    await vi.advanceTimersByTimeAsync(1000)
    const again = newId()
    s.feed(helloFrom(app, s.machine, { id: again, keyPair: newKeyPair() }).hello)
    await flush()
    expect(s.directories).toHaveLength(2)
    expect(resetsIn(s.frames()).at(-1)).toMatchObject({ to: again, reason: 'refused' })

    // The person's app under a generation the machine does not hold.
    await vi.advanceTimersByTimeAsync(1000)
    s.feed(helloFrom(app, s.machine, { generation: 2 }).hello)
    await flush()
    expect(resetsIn(s.frames()).at(-1)).toMatchObject({ to: app.id, reason: 'generation' })

    expect(ofType(s.frames(), 'welcome')).toEqual([])
    expect(l.channels).toEqual([])
    expect(l.heard).toEqual([])
    // The same app at the machine's generation is welcomed (a second after its last hello).
    await vi.advanceTimersByTimeAsync(1000)
    await connect(s, app)
    expect(l.channels).toEqual([[app.id, true]])
  })

  it('a data frame replayed or out of order ends its channel and is never handed on', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const l = start(m)
    await until(() => l.state() === 'online')
    const appPosts = recording(inside(app).api)

    await app.open(m.id)
    app.send({ type: 'session.close', id: 'one', session: 's' })
    await until(() => l.heard.length === 1)
    const [first] = ofType(appPosts, 'data')
    await inside(app).api.post(first as Uint8Array)
    await until(() => l.channels.length === 2)
    expect(l.channels).toEqual([
      [app.id, true],
      [app.id, false],
    ])
    await realWait(100)
    expect(l.heard.map((h) => h.message.id)).toEqual(['one'])

    await realWait(1000)
    await app.open(m.id)
    app.send({ type: 'session.close', id: 'two', session: 's' })
    await until(() => l.heard.length === 2)
    const channel = inside(app).channels.get(m.id) as Channel
    const a = channel.seal({ type: 'session.close', id: 'a', session: 's' })
    const b = channel.seal({ type: 'session.close', id: 'b', session: 's' })
    await inside(app).api.post(b[0] as Uint8Array)
    await until(() => l.channels.length === 4)
    await inside(app).api.post(a[0] as Uint8Array)
    await until(() => app.resets.length === 1)
    expect(app.resets).toEqual(['no_channel'])
    await realWait(100)
    expect(l.heard.map((h) => h.message.id)).toEqual(['one', 'two'])
    expect(l.channels.at(-1)).toEqual([app.id, false])
  })

  it('a replayed hello does not displace a live channel', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const machinePosts = recording(m.api)
    const l = start(m)
    await until(() => l.state() === 'online')
    const appPosts = recording(inside(app).api)

    await app.open(m.id)
    app.send({ type: 'session.close', id: 'one', session: 's' })
    await until(() => l.heard.length === 1)
    const [hello] = ofType(appPosts, 'hello')
    await realWait(1100)
    expect(await inside(app).api.post(hello as Uint8Array)).toBe(true)
    await realWait(200)
    app.send({ type: 'session.close', id: 'two', session: 's' })
    await until(() => l.heard.length === 2)
    expect(l.channels).toEqual([[app.id, true]])
    expect(ofType(machinePosts, 'welcome')).toHaveLength(1)
    expect(await l.link.send(app.id, ok('two'))).toBe(true)
    expect(await app.next('ok', { re: 'two', ms: 10_000 })).toEqual(ok('two'))
  })

  it('a new channel takes over at its first data frame and not before', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const l = start(m)
    await until(() => l.state() === 'online')

    await app.open(m.id)
    app.send({ type: 'session.close', id: 'one', session: 's' })
    await until(() => l.heard.length === 1)
    const older = inside(app).channels.get(m.id) as Channel
    const early = older.seal({ type: 'session.close', id: 'early', session: 's' })
    const late = older.seal({ type: 'session.close', id: 'late', session: 's' })

    await realWait(1100)
    await app.open(m.id) // welcomed: the new channel waits
    await inside(app).api.post(early[0] as Uint8Array)
    await until(() => l.heard.length === 2)
    expect(l.heard[1]?.message.id).toBe('early')
    expect(l.channels).toEqual([[app.id, true]])

    app.send({ type: 'session.close', id: 'new', session: 's' })
    await until(() => l.heard.length === 3)
    expect(l.channels).toEqual([
      [app.id, true],
      [app.id, false],
      [app.id, true],
    ])
    await inside(app).api.post(late[0] as Uint8Array)
    await until(() => app.resets.length === 1)
    expect(app.resets).toEqual(['no_channel'])
    expect(l.heard.map((h) => h.message.id)).toEqual(['one', 'early', 'new'])
    expect(await l.link.send(app.id, ok('new'))).toBe(true)
    expect(await app.next('ok', { re: 'new', ms: 10_000 })).toEqual(ok('new'))
  })

  it('a hello replayed 100,000 times, and frames under 100,000 invented senders, cost one reset a second and no memory per sender', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const s = await scripted(m)
    vi.useFakeTimers(FAKE)
    vi.setSystemTime(Date.UTC(2027, 0, 4))
    const l = start(m, { api: s.api })
    await flush()
    const { channel, hello } = await connect(s, app)
    const before = s.posts.length
    const reads = s.directories.length

    for (let second = 0; second < 60; second++) {
      for (let i = 0; i < 1667; i++) {
        s.feed(hello)
        s.feed(forged(i % 2 ? 'hello' : 'data', newId(), m.id))
      }
      await vi.advanceTimersByTimeAsync(1000)
    }
    const flood = s.posts.slice(before)
    expect(
      ofType(
        flood.map((p) => p.frame),
        'welcome',
      ),
    ).toEqual([])
    const resets = flood.filter((p) => parseFrameHeader(p.frame).type === 'reset')
    expect(resets.length).toBeGreaterThan(0)
    expect(resets.length).toBeLessThanOrEqual(60)
    for (let i = 1; i < resets.length; i++)
      expect(
        (resets[i] as { at: number }).at - (resets[i - 1] as { at: number }).at,
      ).toBeGreaterThanOrEqual(1000)
    expect(flood).toHaveLength(resets.length)
    // An invented hello reads the directory at most once in 10 s.
    expect(s.directories.length - reads).toBeLessThanOrEqual(6)

    // The live channel is untouched: no other was opened, and it still hears the app.
    s.feed(...channel.seal({ type: 'session.close', id: 'after', session: 's' }))
    await flush()
    expect(l.heard.at(-1)?.message.id).toBe('after')
    expect(l.channels).toEqual([[app.id, true]])
  })

  it('a frame for a channel it does not hold is answered no_channel, once a second at most', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const s = await scripted(m)
    vi.useFakeTimers(FAKE)
    start(m, { api: s.api })
    await flush()
    const sent: string[] = []
    for (let t = 0; t < 3000; t += 100) {
      for (let i = 0; i < 10; i++) {
        const f = forged('data', app.id, m.id)
        sent.push(parseFrameHeader(f).channel)
        s.feed(f)
      }
      await vi.advanceTimersByTimeAsync(100)
    }
    const resets = s.posts.filter((p) => parseFrameHeader(p.frame).type === 'reset')
    expect(resets).toHaveLength(3)
    for (const r of resetsIn(resets.map((p) => p.frame))) {
      expect(r).toMatchObject({ to: app.id, reason: 'no_channel' })
      expect(sent).toContain(r.channel)
    }
    expect(
      (resets[1] as { at: number }).at - (resets[0] as { at: number }).at,
    ).toBeGreaterThanOrEqual(1000)
    expect(
      (resets[2] as { at: number }).at - (resets[1] as { at: number }).at,
    ).toBeGreaterThanOrEqual(1000)
  })

  it("posts a channel's frames one at a time and in order", async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    let open = 0
    let most = 0
    const post = m.api.post
    m.api.post = async (frame) => {
      open++
      most = Math.max(most, open)
      try {
        return await post(frame)
      } finally {
        open--
      }
    }
    const l = start(m)
    await until(() => l.state() === 'online')
    await app.open(m.id)
    app.send({ type: 'session.close', id: 'one', session: 's' })
    await until(() => l.heard.length === 1)

    const big = 'x'.repeat(300 * 1024)
    const sends = [
      l.link.send(app.id, items(big)),
      l.link.send(app.id, ok('a')),
      l.link.send(app.id, ok('b')),
      l.link.send(app.id, ok('c')),
    ]
    expect(await Promise.all(sends)).toEqual([true, true, true, true])
    await app.next('ok', { re: 'c', ms: 10_000 })
    expect(most).toBe(1)
    expect(app.received.map((r) => (r.type === 'ok' ? r.re : r.type))).toEqual([
      'session.items',
      'a',
      'b',
      'c',
    ])
    const whole = app.received[0] as Extract<FromMachine, { type: 'session.items' }>
    expect(whole.items[0]).toEqual({ kind: 'text', markdown: big })
  })

  it('after a 429 it posts the same bytes again after Retry-After, and the app still opens every message', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const posted = recording(m.api)
    const l = start(m)
    await until(() => l.state() === 'online')
    await app.open(m.id)
    app.send({ type: 'session.close', id: 'one', session: 's' })
    await until(() => l.heard.length === 1)

    const from = posted.length
    relay.refuse(
      'POST',
      '/v1/machines/link',
      { status: 429, code: 'link_rate_limited', retryAfterS: 1 },
      1,
    )
    const began = performance.now()
    const sends = [
      l.link.send(app.id, ok('a')),
      l.link.send(app.id, ok('b')),
      l.link.send(app.id, ok('c')),
    ]
    expect(await Promise.all(sends)).toEqual([true, true, true])
    expect(performance.now() - began).toBeGreaterThanOrEqual(950)
    const mine = posted.slice(from)
    expect(mine).toHaveLength(4)
    expect(mine[1]).toEqual(mine[0])
    await app.next('ok', { re: 'c', ms: 10_000 })
    expect(app.received.map((r) => (r.type === 'ok' ? r.re : r.type))).toEqual(['a', 'b', 'c'])
    expect(l.log).toContainEqual(['limited', { seconds: 1 }])
    expect(l.channels).toEqual([[app.id, true]])
  })

  it('a 429 with no Retry-After, with 0 and with 4,000,000 never posts twice within a second and ends the channel', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const s = await scripted(m)
    vi.useFakeTimers(FAKE)
    const l = start(m, { api: s.api })
    await flush()
    const refusals = [
      new PolytropeError(429, 'link_rate_limited', 'Slow.'),
      new PolytropeError(429, 'link_rate_limited', 'Slow.', undefined, 0),
      new PolytropeError(429, 'link_rate_limited', 'Slow.', undefined, 4_000_000),
      new PolytropeError(429, 'link_daily_cap', 'Tomorrow.', undefined, 30),
    ]
    for (const [n, refusal] of refusals.entries()) {
      await vi.advanceTimersByTimeAsync(1000)
      const { channel } = await connect(s, app)
      s.answer = async (frame) => {
        if (parseFrameHeader(frame).type === 'data') throw refusal
        return true
      }
      const sends = [l.link.send(app.id, ok('a')), l.link.send(app.id, ok('b'))]
      await vi.advanceTimersByTimeAsync(HOUR)
      expect(await Promise.all(sends)).toEqual([false, false])
      const tries = s.posts.filter(
        (p) =>
          parseFrameHeader(p.frame).type === 'data' &&
          parseFrameHeader(p.frame).channel === channel.id,
      )
      expect(tries).toHaveLength(1)
      expect(l.channels.filter(([, open]) => !open)).toHaveLength(n + 1)
      expect(await l.link.send(app.id, ok('later'))).toBe(false)
      s.answer = async () => true
    }
  })

  it('a post that times out drops the channel and its bytes are never posted again', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const s = await scripted(m)
    vi.useFakeTimers(FAKE)
    const l = start(m, { api: s.api })
    await flush()
    await connect(s, app)
    s.answer = (frame) =>
      parseFrameHeader(frame).type === 'data'
        ? new Promise((_, reject) =>
            setTimeout(
              () =>
                reject(new PolytropeError(0, 'unreachable', 'Polytrope did not answer in time.')),
              30_000,
            ),
          )
        : Promise.resolve(true)
    const sends = [l.link.send(app.id, ok('a')), l.link.send(app.id, ok('b'))]
    await vi.advanceTimersByTimeAsync(30_000)
    expect(await Promise.all(sends)).toEqual([false, false])
    expect(l.channels).toEqual([
      [app.id, true],
      [app.id, false],
    ])
    await vi.advanceTimersByTimeAsync(HOUR)
    expect(ofType(s.frames(), 'data')).toHaveLength(1)
  })

  it('a channel whose queue passes 4 MiB is dropped', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const s = await scripted(m)
    vi.useFakeTimers(FAKE)
    const l = start(m, { api: s.api })
    await flush()
    await connect(s, app)
    let release: (ok: boolean) => void = () => {}
    s.answer = (frame) =>
      parseFrameHeader(frame).type === 'data'
        ? new Promise((r) => {
            release = r
          })
        : Promise.resolve(true)
    const done: boolean[] = []
    const track = (p: Promise<boolean>) => p.then((x) => done.push(x))
    track(l.link.send(app.id, ok('in flight')))
    await flush()
    const mib = 'y'.repeat(1_000_000)
    for (let i = 0; i < 4; i++) track(l.link.send(app.id, items(mib)))
    await flush()
    expect(done).toEqual([])
    expect(l.channels).toEqual([[app.id, true]])
    track(l.link.send(app.id, items(mib)))
    await flush()
    expect(done).toEqual([false, false, false, false, false, false])
    expect(l.channels).toEqual([
      [app.id, true],
      [app.id, false],
    ])
    release(true)
    await flush()
    expect(ofType(s.frames(), 'data')).toHaveLength(1)
  })

  it('delivered: false drops the channel and every waiting send is false', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const s = await scripted(m)
    vi.useFakeTimers(FAKE)
    const l = start(m, { api: s.api })
    await flush()
    await connect(s, app)
    s.answer = async (frame) => parseFrameHeader(frame).type !== 'data'
    const sends = [
      l.link.send(app.id, ok('a')),
      l.link.send(app.id, ok('b')),
      l.link.send(app.id, ok('c')),
    ]
    expect(await Promise.all(sends)).toEqual([false, false, false])
    expect(l.channels).toEqual([
      [app.id, true],
      [app.id, false],
    ])
    expect(ofType(s.frames(), 'data')).toHaveLength(1)
  })

  it('a keyed message waiting behind a slow post is replaced, a sealed one is not', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const s = await scripted(m)
    vi.useFakeTimers(FAKE)
    const l = start(m, { api: s.api })
    await flush()
    const { channel } = await connect(s, app)
    const opened = reader(s, channel)
    const slow: ((ok: boolean) => void)[] = []
    s.answer = (frame) =>
      parseFrameHeader(frame).type === 'data'
        ? new Promise((r) => slow.push(r))
        : Promise.resolve(true)
    const go = async () => {
      while (slow.length > 0) {
        slow.shift()?.(true)
        await flush()
      }
    }

    const first = l.link.send(app.id, ok('first'))
    await flush()
    const one = l.link.send(app.id, ok('state 1'), 'state')
    const two = l.link.send(app.id, ok('state 2'), 'state')
    const other = l.link.send(app.id, ok('live 1'), 'live')
    await go()
    expect(await Promise.all([first, one, two, other])).toEqual([true, true, true, true])
    expect(opened().map((x) => (x as { re: string }).re)).toEqual(['first', 'state 2', 'live 1'])

    // Sealed and posting: a newer one of the same key goes after it.
    const three = l.link.send(app.id, ok('state 3'), 'state')
    await flush()
    const four = l.link.send(app.id, ok('state 4'), 'state')
    await go()
    expect(await Promise.all([three, four])).toEqual([true, true])
    expect(
      opened()
        .map((x) => (x as { re: string }).re)
        .slice(3),
    ).toEqual(['state 3', 'state 4'])
  })

  it('stays under 540 frames and 7 MiB a minute by its own count', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const s = await scripted(m)
    vi.useFakeTimers(FAKE)
    vi.setSystemTime(Date.UTC(2027, 0, 4, 0, 0, 30))
    const l = start(m, { api: s.api })
    await flush()
    const { channel } = await connect(s, app)
    const byMinute = () => {
      const minutes = new Map<number, { frames: number; bytes: number }>()
      for (const p of s.posts) {
        const at = Math.floor(p.at / MINUTE)
        const w = minutes.get(at) ?? { frames: 0, bytes: 0 }
        w.frames++
        w.bytes += p.frame.length
        minutes.set(at, w)
      }
      return [...minutes.values()]
    }

    const small = Array.from({ length: 1000 }, (_, i) => l.link.send(app.id, ok(`m${i}`)))
    await vi.advanceTimersByTimeAsync(3 * MINUTE)
    expect(await Promise.all(small)).toEqual(small.map(() => true))
    for (const w of byMinute()) expect(w.frames).toBeLessThanOrEqual(OWN_FRAMES_PER_MINUTE)
    expect(Math.max(...byMinute().map((w) => w.frames))).toBe(OWN_FRAMES_PER_MINUTE)

    // Pages of 60 KiB, each wave under the queue's 4 MiB and sent as soon as the last is posted:
    // the bytes, not the frames, hold them back.
    const page = 'z'.repeat(60 * 1024)
    for (let wave = 0; wave < 5; wave++) {
      const large = Array.from({ length: 60 }, () => l.link.send(app.id, items(page)))
      let posted: boolean[] | undefined
      void Promise.all(large).then((x) => {
        posted = x
      })
      while (!posted) await vi.advanceTimersByTimeAsync(1000)
      expect(posted).toEqual(large.map(() => true))
    }
    for (const w of byMinute()) expect(w.bytes).toBeLessThanOrEqual(OWN_BYTES_PER_MINUTE)
    expect(Math.max(...byMinute().map((w) => w.bytes))).toBeGreaterThan(
      OWN_BYTES_PER_MINUTE - 64 * 1024,
    )
    const got = reader(s, channel)()
    expect(got).toHaveLength(1300)
    expect(got.slice(0, 1000).map((x) => (x as { re: string }).re)).toEqual(
      Array.from({ length: 1000 }, (_, i) => `m${i}`),
    )
  })

  it('a stream that goes silent is given up after 45 s and opened again', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    vi.useFakeTimers(FAKE)
    const l = start(m)
    await until(() => l.state() === 'online')
    const streams = () => count(relay as FakeRelay, 'GET', /\/link$/)
    expect(streams()).toBe(1)
    // The relay's pings keep a quiet stream alive.
    await pass(3 * LINK_IDLE_MS)
    expect(streams()).toBe(1)

    relay.stall(m.id)
    await pass(LINK_IDLE_MS - 2000)
    expect(streams()).toBe(1)
    expect(l.state()).toBe('online')
    await pass(3000)
    await until(() => l.states.includes('offline'))
    await pass(BACKOFF_MS[0])
    await until(() => streams() === 2 && l.state() === 'online')
    expect(l.states).toEqual(['online', 'offline', 'online'])
  })

  it('backs off 1, 2, 4 … 60 s while the server is down, and returns to 1 s after a minute online', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const s = await scripted(m)
    vi.useFakeTimers(FAKE)
    s.down = true
    const l = start(m, { api: s.api })
    await vi.advanceTimersByTimeAsync(10 * MINUTE)
    const gaps = s.directories.slice(1).map((t, i) => t - (s.directories[i] as number))
    const want = [1, 2, 4, 8, 16, 32, 60, 60, 60].map((x) => x * 1000)
    for (const [i, w] of want.entries()) {
      expect(gaps[i]).toBeGreaterThanOrEqual(w * 0.8)
      expect(gaps[i]).toBeLessThanOrEqual(w)
    }
    expect(s.directories.length).toBeLessThan(20)
    expect(l.state()).toBe('offline')

    s.down = false
    await vi.advanceTimersByTimeAsync(BACKOFF_MS[1])
    expect(l.state()).toBe('online')
    await vi.advanceTimersByTimeAsync(MINUTE)
    s.down = true
    s.current?.end(new PolytropeError(0, 'unreachable', 'gone'))
    const ended = Date.now()
    const reads = s.directories.length
    await vi.advanceTimersByTimeAsync(4000)
    const [once, twice] = s.directories.slice(reads) as [number, number]
    expect(once - ended).toBeGreaterThanOrEqual(800)
    expect(once - ended).toBeLessThanOrEqual(1000)
    expect(twice - once).toBeGreaterThanOrEqual(1600)
    expect(twice - once).toBeLessThanOrEqual(2000)
  })

  it('401 and 403 on reconnect stop it asking: the request count stays still for an hour', async () => {
    const cases: [string, (r: FakeRelay, m: Machine) => Promise<void>, string][] = [
      ['signed out', async (r, m) => r.signOut(m.store.token as string), 'signed_out'],
      ['removed by an app', async (r, m) => r.remove(m.id), 'signed_out'],
      ['removed at the machine', async (_r, m) => m.api.remove(m.id), 'removed'],
    ]
    for (const [, act, problem] of cases) {
      vi.useRealTimers()
      await relay?.close()
      relay = await fakeRelay()
      const r = relay
      const app = r.app('Phone')
      const m = await machineOn(r, app)
      vi.useFakeTimers(FAKE)
      const l = start(m)
      await until(() => l.state() === 'online')
      await act(r, m)
      await pass(2 * BACKOFF_MS[0])
      await until(() => l.state() === problem)
      const asked = r.requests.length
      await pass(HOUR, MINUTE)
      expect(r.requests.length).toBe(asked)
      expect(l.state()).toBe(problem)
    }
  })

  it('a new sign-in is noticed from the credential store and the machine claims its row', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    vi.useFakeTimers(FAKE)
    const l = start(m)
    await until(() => l.state() === 'online')
    relay.signOut(m.store.token as string)
    await pass(2 * BACKOFF_MS[0])
    await until(() => l.state() === 'signed_out')
    const asked = relay.requests.length
    await pass(MINUTE - 3000)
    expect(relay.requests.length).toBe(asked)

    m.store.token = relay.terminal().token
    await pass(3000)
    await until(() => l.state() === 'online')
    expect(count(relay, 'POST', new RegExp(`/devices/${m.id}/claim$`))).toBe(1)
    expect(l.states).toEqual(['online', 'offline', 'signed_out', 'connecting', 'online'])
  })

  it('replaced goes quiet for good', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const first = start(m)
    await until(() => first.state() === 'online')
    await app.open(m.id)
    app.send({ type: 'session.close', id: 'one', session: 's' })
    await until(() => first.heard.length === 1)

    // A second link of the same device (another home, the same keychain slot).
    const second = start(m)
    await until(() => first.state() === 'replaced' && second.state() === 'online')
    expect(first.states).toEqual(['online', 'replaced'])
    expect(first.channels).toEqual([
      [app.id, true],
      [app.id, false],
    ])
    await second.link.close()
    vi.useFakeTimers(FAKE)
    const asked = relay.requests.length
    await pass(HOUR, MINUTE)
    expect(relay.requests.length).toBe(asked)
    expect(first.state()).toBe('replaced')

    first.link.reload()
    await until(() => first.state() === 'online')
  })

  it('switched off, it asks again every five minutes and not sooner', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    vi.useFakeTimers(FAKE)
    const l = start(m)
    await until(() => l.state() === 'online')
    relay.switchOff(true)
    await pass(2 * BACKOFF_MS[0])
    await until(() => l.state() === 'off')
    for (let round = 0; round < 3; round++) {
      const asked = relay.requests.length
      await pass(5 * MINUTE - 2000, 10_000)
      expect(relay.requests.length).toBe(asked)
      await pass(2000)
      await until(() => relay?.requests.length === asked + 2)
      expect(relay.requests.slice(asked).map((q) => `${q.method} ${q.path}`)).toEqual([
        'GET /v1/machines/devices',
        'GET /v1/machines/link',
      ])
      await realWait(50)
      expect(l.state()).toBe('off')
    }
    relay.switchOff(false)
    await pass(5 * MINUTE, 10_000)
    await until(() => l.state() === 'online')
  })

  it('a device removed while the stream was down loses its channel on reconnect', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const gone = relay.app('Old phone')
    const m = await machineOn(relay, app)
    const l = start(m)
    await until(() => l.state() === 'online')
    await gone.open(m.id)
    gone.send({ type: 'session.close', id: 'one', session: 's' })
    await until(() => l.heard.length === 1)

    relay.endStream(m.id)
    await until(() => l.state() === 'offline')
    relay.remove(gone.id)
    expect(l.channels).toEqual([[gone.id, true]])
    await until(() => l.state() === 'online')
    expect(l.channels).toEqual([
      [gone.id, true],
      [gone.id, false],
    ])
    expect(await l.link.send(gone.id, ok('one'))).toBe(false)
  })

  it('reads the directory once a day while the stream stays open', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const s = await scripted(m)
    vi.useFakeTimers(FAKE)
    const l = start(m, { api: s.api })
    await flush()
    expect(l.state()).toBe('online')
    await vi.advanceTimersByTimeAsync(49 * HOUR)
    expect(s.directories).toHaveLength(3)
    expect(s.streams).toBe(1)
    expect(s.posts).toEqual([])
    expect(l.states).toEqual(['online'])
  })

  it("a removed app loses its channel at the next directory event, the machine makes the key change, and that app's next hello is refused", async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const gone = relay.app('Old phone')
    const m = await machineOn(relay, app)
    const posted = recording(m.api)
    // The relay's stream, and frames the test puts in it as if the relay had sent them.
    let inject: ((frame: Uint8Array) => void) | undefined
    const api: MachineServer = {
      ...m.api,
      async *stream(signal) {
        const p = pipe()
        inject = (frame) => p.push({ event: 'frame', frame })
        void (async () => {
          try {
            for await (const e of m.api.stream(signal)) p.push(e)
            p.end()
          } catch (e) {
            p.end(e)
          }
        })()
        yield* p.read(signal)
      },
    }
    const l = start(m, { api })
    await until(() => l.state() === 'online')
    const machine = (await m.api.directory()).devices.find((d) => d.id === m.id) as ProvenDevice
    await gone.open(m.id)
    gone.send({ type: 'session.close', id: 'gone', session: 's' })
    await app.open(m.id)
    app.send({ type: 'session.close', id: 'kept', session: 's' })
    await until(() => l.heard.length === 2)

    relay.remove(gone.id)
    await until(() => l.log.some(([e]) => e === 'trust.rekey'))
    await until(() => l.channels.length === 4)
    expect(
      l.channels
        .filter(([, open]) => !open)
        .map(([id]) => id)
        .sort(),
    ).toEqual([app.id, gone.id].sort())
    expect((await m.api.directory()).generation).toBe(2)

    // The removed app at the generation it holds, and at the new one as if it had it.
    inject?.(helloFrom(gone, machine).hello)
    await until(() => resetsIn(posted).length === 1)
    await realWait(1100)
    inject?.(helloFrom(gone, machine, { generation: 2 }).hello)
    await until(() => resetsIn(posted).length === 2)
    expect(resetsIn(posted).map((r) => [r.to, r.reason])).toEqual([
      [gone.id, 'generation'],
      [gone.id, 'refused'],
    ])
    expect(ofType(posted, 'welcome')).toHaveLength(2)

    // The kept app reads its letter and opens again.
    await realWait(1100)
    await app.open(m.id)
    app.send({ type: 'session.close', id: 'again', session: 's' })
    await until(() => l.heard.length === 3)
    expect(l.channels.at(-1)).toEqual([app.id, true])
  })
})
