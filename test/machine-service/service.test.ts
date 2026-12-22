import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { addFolder, removeFolder } from '../../src/machine-service/config.js'
import { keyStore } from '../../src/machine-service/keys.js'
import { attachRemote, wireItem } from '../../src/machine-service/remote-view.js'
import type { ServedStart } from '../../src/machine-service/served.js'
import { type MachineServer, machineServer } from '../../src/machine-service/server.js'
import {
  logLine,
  runService,
  ServiceRunning,
  START_WAIT_MS,
  type Starter,
} from '../../src/machine-service/service.js'
import { ATTACH_RETRY_MS, socketPath, statusSchema } from '../../src/machine-service/socket.js'
import {
  FRAME_HEADER_BYTES,
  type FromMachine,
  type Item,
  idBytes,
  PROTOCOL_VERSION,
} from '../../src/machines/index.js'
import type { Send } from '../../src/providers/shared.js'
import { openContainment } from '../../src/safety/containment.js'
import { openPermissions } from '../../src/session/permissions.js'
import { openSession } from '../../src/session/session.js'
import type { Store } from '../../src/tui/store.js'
import {
  call,
  gate,
  home,
  makeStore,
  reply,
  run,
  scripted,
  waitFor,
  withTempFolders,
  work,
} from '../tui/helpers.js'
import { type FakeApp, type FakeRelay, fakeRelay, newDevicePairing } from './fake-relay.js'

// The service under test runs for real: a real Unix socket in a temporary home, real stores attached through
// `attachRemote` play the sessions, and the fake relay carries an app's sealed messages. Only the starter is a stub.

withTempFolders()

// Kept before any test fakes the clock: these waits always run on real time.
const realTimeout = setTimeout
const sleep = (ms: number) => new Promise((done) => realTimeout(done, ms))
const until = async (check: () => unknown, ms = 8000) => {
  const end = performance.now() + ms
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out waiting for: ${check.toString()}`)
    await sleep(5)
  }
}
/** Fake timers that also move with real time, so sockets and the relay keep going while a test jumps ahead. */
const jumpable = (date = false) =>
  vi.useFakeTimers({
    shouldAdvanceTime: true,
    toFake: [
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      ...(date ? (['Date'] as const) : []),
    ],
  })

type Of<T extends FromMachine['type']> = Extract<FromMachine, { type: T }>
type Running = Awaited<ReturnType<typeof runService>> & { lines: string[]; starter: Stub }

let relay: FakeRelay | undefined
const services: { stop(): Promise<void> }[] = []
const views: { close(): void }[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const view of views.splice(0)) view.close()
  for (const service of services.splice(0)) await service.stop()
  await relay?.close()
  relay = undefined
})

interface Stub extends Starter {
  starts: ServedStart[]
  access: 'polytrope' | 'key' | 'none'
}
/** A starter whose `start` does what `child` says; by default the process never says hello. */
function stub(child?: (s: ServedStart) => { failed: Promise<string> }): Stub {
  const me: Stub = {
    starts: [],
    access: 'polytrope',
    modelAccess: () => me.access,
    shell: () => 'own',
    start(s) {
      me.starts.push(s)
      return child?.(s) ?? { failed: new Promise<string>(() => {}) }
    },
  }
  return me
}

/** Plays the session process a start makes: a store on a new session or the one resumed, given the first message, attached with the ticket. */
function child(send: Send, made: Store[] = []) {
  return (s: ServedStart) => {
    void (async () => {
      const session = await openSession({
        home,
        cwd: s.cwd,
        served: true,
        ...(s.resume !== undefined && { resume: s.resume }),
      })
      const { store } = await makeStore(send, { cwd: s.cwd, session })
      made.push(store)
      if (s.text) store.submitRemote(s.from ?? 'another device', s.text, s.images)
      views.push(
        attachRemote(store, { home, cwd: s.cwd, version: '0.2.0', served: true, ticket: s.ticket }),
      )
    })()
    return { failed: new Promise<string>(() => {}) }
  }
}

/** A relay, an app, and this home paired as the machine `box`, with `work` approved. */
async function setUp(o: { app?: string; folders?: string[] } = {}) {
  relay = await fakeRelay()
  const r = relay
  const app = r.app(o.app ?? 'Phone')
  const signIn = r.terminal()
  const pairing = await newDevicePairing(r.url, signIn.token, {
    kind: 'machine',
    name: 'box',
    system: 'linux',
  })
  expect(await app.approve(pairing.code)).toBe('done')
  const me = await pairing.done
  const env = {
    STELLARATOR_KEYCHAIN: 'off',
    STELLARATOR_POLYTROPE_URL: r.url,
    STELLARATOR_HOME: home,
  }
  await keyStore({ home, server: r.url, env }).save({
    id: me.id,
    name: 'box',
    system: 'linux',
    keyPair: me.keyPair,
    accountKey: me.accountKey,
    generation: me.generation,
  })
  for (const folder of o.folders ?? [work]) await addFolder(home, folder)
  const api = machineServer({ server: r.url, token: async () => signIn.token })
  return { relay: r, app, id: me.id, env, api }
}
type Machine = Awaited<ReturnType<typeof setUp>>

const onlines = (lines: string[]) => lines.filter((l) => l.endsWith(' link state=online')).length

/** The service on this home, once its link is online. */
async function serve(
  m: Machine,
  o: { starter?: Stub; api?: MachineServer } = {},
): Promise<Running> {
  const lines: string[] = []
  const starter = o.starter ?? stub()
  const service = await runService({
    home,
    env: m.env,
    version: '0.2.0',
    log: (event, fields) => lines.push(logLine(event, fields)),
    starter,
    api: o.api ?? m.api,
  })
  services.push(service)
  await until(() => onlines(lines) > 0)
  return { ...service, lines, starter }
}

/** A store on `cwd` (a session of its own unless given), its view attached, and remote on. */
async function terminal(
  send: Send = scripted([]).send,
  o: Partial<Parameters<typeof makeStore>[1]> & {
    served?: boolean
    onLeave?: () => void
    attached?: boolean
  } = {},
) {
  const { served, onLeave, attached, ...options } = o
  const cwd = options.cwd ?? work
  const made = await makeStore(send, {
    ...options,
    cwd,
    session: options.session ?? (await openSession({ home, cwd })),
  })
  views.push(
    attachRemote(made.store, {
      home,
      cwd,
      version: '0.2.0',
      served: served ?? false,
      ...(onLeave && { onLeave }),
    }),
  )
  if (attached !== false) await waitFor(made.store, (s) => s.status.remote)
  return made
}

/** A session of `cwd` that ran a turn, on disk and not held. */
async function made(
  cwd: string,
  o: { prompt?: string; status?: 'complete' | 'incomplete'; local?: true } = {},
) {
  const session = await openSession({ home, cwd, ...(o.local && { local: true as const }) })
  await session.beginTurn(o.prompt ?? 'hello there')
  await session.save({
    ...session.state,
    messages: [
      { role: 'user', content: o.prompt ?? 'hello there' },
    ] as typeof session.state.messages,
    status: o.status ?? 'complete',
  } as typeof session.state)
  await session.close()
  return session.id
}

const read = async (app: FakeApp) => {
  const id = app.send({ type: 'machine.read', protocol: PROTOCOL_VERSION, app: '1.0.0' })
  return app.next('machine.state', { re: id, ms: 5000 })
}
/** The machine's state, read again until `ok` holds of it. */
async function stateWhere(app: FakeApp, ok: (s: Of<'machine.state'>) => boolean) {
  const end = performance.now() + 8000
  for (;;) {
    const state = await read(app)
    if (ok(state)) return state
    if (performance.now() > end) throw new Error(`no state such that ${ok.toString()}`)
    await sleep(100)
  }
}

/** The answer (`ok` or `error`) to the command `id`; the `n`th when it was sent more than once. */
async function answerTo(app: FakeApp, id: string, n = 1, ms = 8000) {
  const answers = () =>
    app.received.filter(
      (m): m is Of<'ok'> | Of<'error'> => (m.type === 'ok' || m.type === 'error') && m.re === id,
    )
  await until(() => answers().length >= n, ms)
  return answers()[n - 1] as Of<'ok'> | Of<'error'>
}

/** What the store shows, as the wire has it. */
const wireOf = (store: Store): Item[] =>
  store
    .get()
    .items.map(wireItem)
    .filter((i): i is Item => i !== undefined)

/**
 * Every item `app` holds of `session`, from the page that answered `re` on. Each later `session.items` of the
 * session must start exactly where the one before ended: nothing twice, nothing skipped.
 */
function itemsFrom(app: FakeApp, session: string, re: string) {
  const at = app.received.findIndex((m) => m.type === 'session.items' && m.re === re)
  if (at < 0) return undefined
  const pages = app.received
    .slice(at)
    .filter((m): m is Of<'session.items'> => m.type === 'session.items' && m.session === session)
  const first = pages[0] as Of<'session.items'>
  const items: Item[] = []
  let next = first.from
  let total = first.total
  for (const page of pages) {
    expect(page.from).toBe(next)
    expect(page.process).toBe(first.process)
    items.push(...page.items)
    next += page.items.length
    total = page.total
  }
  return { at, process: first.process, from: first.from, items, next, total, pages }
}

/** Opens `session` and waits for its pages to reach the total. */
async function opened(
  app: FakeApp,
  session: string,
  o: { process?: string; from?: number; ms?: number } = {},
) {
  const id = app.send({
    type: 'session.open',
    session,
    from: o.from ?? 0,
    ...(o.process !== undefined && { process: o.process }),
  })
  await until(() => {
    const got = itemsFrom(app, session, id)
    return got && got.next >= got.total
  }, o.ms)
  return { id, ...(itemsFrom(app, session, id) as NonNullable<ReturnType<typeof itemsFrom>>) }
}

const lastLive = (app: FakeApp, session: string) =>
  app.received
    .filter((m): m is Of<'session.live'> => m.type === 'session.live' && m.session === session)
    .at(-1)

/** Asks the service one control question over its socket and answers its one line back. */
function control(message: object): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath(home))
    let text = ''
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify(message)}\n`))
    socket.on('data', (chunk: string) => {
      text += chunk
      const end = text.indexOf('\n')
      if (end < 0) return
      socket.destroy()
      resolve(JSON.parse(text.slice(0, end)))
    })
    socket.on('error', reject)
  })
}

/** An api whose every post waits `ms` first: a slow phone, so a long session pages for a while. */
const slow = (api: MachineServer, ms: number): MachineServer => ({
  ...api,
  post: async (frame) => {
    await sleep(ms)
    return api.post(frame)
  },
})

const ask = (
  store: Store,
  id: string,
  options: ('once' | 'always' | 'no')[] = ['once', 'always', 'no'],
) =>
  store.asker.ask(
    { id, kind: 'network_host', title: `Reach ${id}`, target: id, sources: [], options },
    new AbortController().signal,
  )

/** A data frame from `sender` under a channel nobody holds. */
function forged(sender: string, receiver: string) {
  const f = new Uint8Array(FRAME_HEADER_BYTES + 48)
  f[0] = 1
  f[1] = 3
  f.set(idBytes(sender), 2)
  f.set(idBytes(receiver), 18)
  f.set(crypto.getRandomValues(new Uint8Array(8)), 34)
  new DataView(f.buffer).setUint32(42, 1)
  return f
}

it('reads the machine: its folders, an attached session and a stopped one on disk', async () => {
  const m = await setUp()
  const stopped = await made(work, { prompt: 'Migrate the posts', status: 'incomplete' })
  await sleep(5)
  const done = await made(work, { prompt: 'Add the field' })
  const s = await serve(m)
  const { store, session } = await terminal(scripted([[reply('On it.')]]).send)
  await run(store, 'Fix the checkout total')
  await m.app.open(m.id)
  const state = await stateWhere(m.app, (st) =>
    st.sessions.some((x) => x.id === session.id && x.title === 'Fix the checkout total'),
  )
  expect(state).toMatchObject({
    type: 'machine.state',
    protocol: PROTOCOL_VERSION,
    version: '0.2.0',
    name: 'box',
    system: 'linux',
    remember: false,
    modelAccess: 'polytrope',
    folders: [{ path: work, name: basename(work) }],
  })
  expect(state.sessions.map((x) => [x.id, x.folder, x.state, x.title])).toEqual([
    [session.id, work, 'done', 'Fix the checkout total'],
    [done, work, 'done', 'Add the field'],
    [stopped, work, 'stopped', 'Migrate the posts'],
  ])
  s.starter.access = 'key'
  expect((await read(m.app)).modelAccess).toBe('key')
})

it("too_new for a protocol above ours; an app on an older protocol is answered, and the state carries the machine's protocol", async () => {
  const m = await setUp()
  await serve(m)
  await m.app.open(m.id)
  const newer = m.app.send({ type: 'machine.read', protocol: PROTOCOL_VERSION + 1, app: '9.0.0' })
  expect(await answerTo(m.app, newer)).toEqual({ type: 'error', re: newer, code: 'too_new' })
  const older = m.app.send({ type: 'machine.read', protocol: PROTOCOL_VERSION - 1, app: '0.1.0' })
  const state = await m.app.next('machine.state', { re: older })
  expect(state.protocol).toBe(PROTOCOL_VERSION)
})

it('opens an attached session from an item, and what happens next arrives once and in order', async () => {
  const m = await setUp()
  await serve(m)
  const { store, session } = await terminal(
    scripted([[reply('One.')], [reply('Two.')], [reply('Three.')]]).send,
  )
  await run(store, 'first')
  await run(store, 'second')
  await m.app.open(m.id)
  const all = await opened(m.app, session.id)
  expect(all.items).toEqual(wireOf(store))
  // The live state comes after the last page.
  await until(() => lastLive(m.app, session.id))
  const liveAt = m.app.received.findIndex(
    (x) => x.type === 'session.live' && x.session === session.id,
  )
  expect(liveAt).toBeGreaterThan(m.app.received.indexOf(all.pages.at(-1) as FromMachine))
  // From item 2 of the same process: the rest only.
  const rest = await opened(m.app, session.id, { process: all.process, from: 2 })
  expect(rest.from).toBe(2)
  expect(rest.items).toEqual(wireOf(store).slice(2))
  await run(store, 'third')
  await until(() => (itemsFrom(m.app, session.id, rest.id)?.next ?? 0) === wireOf(store).length)
  await sleep(300)
  expect(itemsFrom(m.app, session.id, rest.id)?.items).toEqual(wireOf(store).slice(2))
})

it('a phone that comes and goes: the channel dies mid-reply, the app opens again from its item and has every item once', {
  timeout: 15_000,
}, async () => {
  const m = await setUp()
  await serve(m)
  const hold = gate()
  const { store, session } = await terminal(
    scripted([[reply('One.')], { output: [reply('Two, at length.')], hold: hold.promise }]).send,
  )
  await run(store, 'first')
  await m.app.open(m.id)
  const first = await opened(m.app, session.id)
  store.submit('second')
  await waitFor(store, (st) => st.busy)
  await until(() => (itemsFrom(m.app, session.id, first.id)?.next ?? 0) > first.next)
  // The phone goes away mid-reply; the reply ends while it is gone.
  m.app.close()
  hold.open()
  await waitFor(store, (st) => !st.busy)
  await sleep(300)
  const had = itemsFrom(m.app, session.id, first.id)
  if (!had) throw new Error('no items')
  expect(had.next).toBeLessThan(wireOf(store).length)
  await sleep(1100)
  await m.app.open(m.id)
  m.app.send({ type: 'session.open', session: session.id, process: had.process, from: had.next })
  await until(() => (itemsFrom(m.app, session.id, first.id)?.next ?? 0) === wireOf(store).length)
  await sleep(300)
  expect(itemsFrom(m.app, session.id, first.id)?.items).toEqual(wireOf(store))
})

it('the service restarts under running sessions: they attach again, the app hears not_reachable or a reset, opens again and has every item once', async () => {
  jumpable()
  const m = await setUp()
  let s = await serve(m)
  const { store, session } = await terminal(scripted([[reply('One.')], [reply('Two.')]]).send)
  await run(store, 'first')
  await m.app.open(m.id)
  const first = await opened(m.app, session.id)
  await s.stop()
  await waitFor(store, (st) => !st.status.remote)
  // The session goes on without the service.
  await run(store, 'second')
  s = await serve(m)
  await vi.advanceTimersByTimeAsync(ATTACH_RETRY_MS)
  await waitFor(store, (st) => st.status.remote)
  const probe = m.app.send({ type: 'machine.read', protocol: PROTOCOL_VERSION, app: '1.0.0' })
  await until(
    () =>
      m.app.resets.includes('no_channel') ||
      m.app.received.some((x) => x.type === 'error' && x.code === 'not_reachable'),
  )
  expect(m.app.received.some((x) => x.type === 'machine.state' && x.re === probe)).toBe(false)
  await m.app.open(m.id)
  const again = await opened(m.app, session.id, { process: first.process, from: first.next })
  expect(again.process).toBe(first.process)
  expect([...first.items, ...again.items]).toEqual(wireOf(store))
})

it('a process the app does not know, or a from above the total, is answered from 0', async () => {
  const m = await setUp()
  await serve(m)
  const { store, session } = await terminal(scripted([[reply('One.')]]).send)
  await run(store, 'first')
  await m.app.open(m.id)
  const known = await opened(m.app, session.id)
  const stranger = await opened(m.app, session.id, { process: 'not-this-one', from: 1 })
  expect([stranger.from, stranger.process]).toEqual([0, known.process])
  expect(stranger.items).toEqual(wireOf(store))
  const above = await opened(m.app, session.id, { process: known.process, from: known.total + 5 })
  expect([above.from, above.process]).toEqual([0, known.process])
  expect(above.items).toEqual(wireOf(store))
})

it('a session of an unapproved folder, a --local one and an unknown id look the same: unknown_session', async () => {
  const m = await setUp()
  const other = realpathSync(await mkdtemp(join(dirname(work), 'stellarator-other-')))
  try {
    const outside = await made(other)
    const local = await made(work, { local: true })
    await serve(m)
    await m.app.open(m.id)
    for (const id of [outside, local, 'no-such-session']) {
      const open = m.app.send({ type: 'session.open', session: id, from: 0 })
      expect(await answerTo(m.app, open)).toEqual({
        type: 'error',
        re: open,
        code: 'unknown_session',
      })
      const more = m.app.send({ type: 'session.continue', session: id })
      expect(await answerTo(m.app, more)).toEqual({
        type: 'error',
        re: more,
        code: 'unknown_session',
      })
    }
  } finally {
    await rm(other, { recursive: true, force: true })
  }
})

it("sends a message as the proven device's name, whatever the message says", async () => {
  const m = await setUp({ app: 'Pocket' })
  const starter = stub()
  await serve(m, { starter })
  const sent = scripted([[reply('Hello.')]])
  const { store, session } = await terminal(sent.send)
  await m.app.open(m.id)
  const id = m.app.send({
    type: 'session.send',
    session: session.id,
    text: 'hi',
    from: 'Someone Else',
  } as never)
  expect(await answerTo(m.app, id)).toEqual({ type: 'ok', re: id })
  await waitFor(store, (st) => !st.busy && st.items.some((i) => i.kind === 'text'))
  expect(store.get().items.find((i) => i.kind === 'user')).toMatchObject({
    text: 'hi',
    from: 'Pocket',
  })
  m.app.send({ type: 'session.start', folder: work, text: 'go', from: 'Someone Else' } as never)
  await until(() => starter.starts.length)
  expect(starter.starts[0]).toMatchObject({ cwd: work, text: 'go', from: 'Pocket' })
})

it('terminal and phone answer one card in the same tick: one answer wins, the other is card_gone', async () => {
  const m = await setUp()
  await serve(m)
  const { store, session } = await terminal()
  await m.app.open(m.id)
  await opened(m.app, session.id)
  // The terminal first.
  const one = ask(store, 'one.example')
  await until(() => lastLive(m.app, session.id)?.card?.title === 'Reach one.example')
  const card = lastLive(m.app, session.id)?.card
  if (!card) throw new Error('no card')
  const phone = m.app.send({
    type: 'card.answer',
    session: session.id,
    card: card.id,
    answer: 'once',
  })
  expect(store.answer('no', undefined, store.get().cardSeq)).toBe(true)
  await expect(one).resolves.toBe('no')
  expect(await answerTo(m.app, phone)).toEqual({ type: 'error', re: phone, code: 'card_gone' })
  // The phone first.
  const two = ask(store, 'two.example')
  await until(() => lastLive(m.app, session.id)?.card?.title === 'Reach two.example')
  const next = lastLive(m.app, session.id)?.card
  if (!next) throw new Error('no card')
  const seq = store.get().cardSeq
  const wins = m.app.send({
    type: 'card.answer',
    session: session.id,
    card: next.id,
    answer: 'once',
  })
  expect(await answerTo(m.app, wins)).toEqual({ type: 'ok', re: wins })
  await expect(two).resolves.toBe('once')
  expect(store.answer('no', undefined, seq)).toBe(false)
})

it('terminal and phone send in the same tick: both messages reach the model once', async () => {
  const m = await setUp()
  await serve(m)
  const sent = scripted([[reply('A.')], [reply('B.')], [reply('C.')], [reply('D.')]])
  const { store, session } = await terminal(sent.send)
  await m.app.open(m.id)
  const id = m.app.send({ type: 'session.send', session: session.id, text: 'from the phone' })
  store.submit('from the terminal')
  expect(await answerTo(m.app, id)).toEqual({ type: 'ok', re: id })
  await waitFor(
    store,
    (st) =>
      !st.busy && st.queue.length === 0 && st.items.filter((i) => i.kind === 'user').length === 2,
  )
  const users = store.get().items.filter((i) => i.kind === 'user')
  expect(users.map((u) => (u as { text: string }).text).sort()).toEqual([
    'from the phone',
    'from the terminal',
  ])
  const last = JSON.stringify(sent.bodies.at(-1)?.input)
  expect(last.split('from the phone').length - 1).toBe(1)
  expect(last.split('from the terminal').length - 1).toBe(1)
})

it("a phone's always is bad_request, never offered, and a card with only always is offered no", async () => {
  const m = await setUp()
  await serve(m)
  const { store, session } = await terminal()
  await m.app.open(m.id)
  expect((await read(m.app)).remember).toBe(false)
  await opened(m.app, session.id)
  const asked = ask(store, 'api.example')
  await until(() => lastLive(m.app, session.id)?.card?.title === 'Reach api.example')
  const card = lastLive(m.app, session.id)?.card
  if (!card) throw new Error('no card')
  expect(card.options).toEqual(['once', 'no'])
  const always = m.app.send({
    type: 'card.answer',
    session: session.id,
    card: card.id,
    answer: 'always',
  })
  expect(await answerTo(m.app, always)).toEqual({ type: 'error', re: always, code: 'bad_request' })
  expect(store.get().card?.id).toBe('api.example')
  const once = m.app.send({
    type: 'card.answer',
    session: session.id,
    card: card.id,
    answer: 'once',
  })
  expect(await answerTo(m.app, once)).toEqual({ type: 'ok', re: once })
  await expect(asked).resolves.toBe('once')
  // A local address can only be allowed for good: from afar it can only be refused.
  const local = ask(store, 'db.local', ['always', 'no'])
  await until(() => lastLive(m.app, session.id)?.card?.title === 'Reach db.local')
  expect(lastLive(m.app, session.id)?.card?.options).toEqual(['no'])
  store.answer('no')
  await expect(local).resolves.toBe('no')
})

it('the same id twice is answered twice and done once', { timeout: 15_000 }, async () => {
  const m = await setUp()
  const sent = scripted([[reply('Started.')]])
  const starter = stub(child(sent.send))
  await serve(m, { starter })
  const terminalSent = scripted([[reply('Once.')]])
  const { store, session } = await terminal(terminalSent.send)
  await m.app.open(m.id)
  m.app.send({ id: 'a', type: 'session.start', folder: work, text: 'begin' })
  const first = await answerTo(m.app, 'a')
  // A second channel of the same device (a second hello is taken a second after the first) sends the same id.
  await sleep(1100)
  await m.app.open(m.id)
  m.app.send({ id: 'a', type: 'session.start', folder: work, text: 'begin' })
  const second = await answerTo(m.app, 'a', 2)
  expect(first).toMatchObject({ type: 'ok', re: 'a' })
  expect(second).toEqual(first)
  expect(starter.starts).toHaveLength(1)
  m.app.send({ id: 'b', type: 'session.send', session: session.id, text: 'only once' })
  await answerTo(m.app, 'b')
  m.app.send({ id: 'b', type: 'session.send', session: session.id, text: 'only once' })
  expect(await answerTo(m.app, 'b', 2)).toEqual({ type: 'ok', re: 'b' })
  await waitFor(store, (st) => !st.busy && st.items.some((i) => i.kind === 'text'))
  await sleep(200)
  expect(store.get().items.filter((i) => i.kind === 'user')).toHaveLength(1)
  expect(terminalSent.bodies).toHaveLength(1)
})

it("start: unknown_folder for a folder below an approved one, no_model_access, failed with the starter's line, failed after 30 s", async () => {
  jumpable()
  const m = await setUp()
  let failWith: string | undefined
  const starter = stub(() => ({
    failed: failWith === undefined ? new Promise<string>(() => {}) : Promise.resolve(failWith),
  }))
  await serve(m, { starter })
  await m.app.open(m.id)
  const below = join(work, 'web')
  mkdirSync(below)
  const sub = m.app.send({ type: 'session.start', folder: below, text: 'go' })
  expect(await answerTo(m.app, sub)).toEqual({ type: 'error', re: sub, code: 'unknown_folder' })
  starter.access = 'none'
  const none = m.app.send({ type: 'session.start', folder: work, text: 'go' })
  expect(await answerTo(m.app, none)).toEqual({ type: 'error', re: none, code: 'no_model_access' })
  expect(starter.starts).toHaveLength(0)
  starter.access = 'key'
  failWith = 'No model: set a provider key.'
  const failed = m.app.send({ type: 'session.start', folder: work, text: 'go' })
  expect(await answerTo(m.app, failed)).toEqual({
    type: 'error',
    re: failed,
    code: 'failed',
    message: 'No model: set a provider key.',
  })
  failWith = undefined
  const silent = m.app.send({ type: 'session.start', folder: work, text: 'go' })
  await until(() => starter.starts.length === 2)
  await vi.advanceTimersByTimeAsync(START_WAIT_MS - 1000)
  expect(m.app.received.some((x) => 're' in x && x.re === silent)).toBe(false)
  await vi.advanceTimersByTimeAsync(1000)
  expect(await answerTo(m.app, silent)).toEqual({ type: 'error', re: silent, code: 'failed' })
})

it('a failed that comes after the hello is not an answer', async () => {
  const m = await setUp()
  const sent = scripted([[reply('Started.')]])
  let late = () => {}
  const play = child(sent.send)
  const starter = stub((s) => {
    play(s)
    return { failed: new Promise<string>((resolve) => (late = () => resolve('exit 1'))) }
  })
  await serve(m, { starter })
  await m.app.open(m.id)
  const id = m.app.send({ type: 'session.start', folder: work, text: 'go' })
  const ok = await answerTo(m.app, id)
  expect(ok).toMatchObject({ type: 'ok', re: id })
  late()
  await sleep(200)
  expect(m.app.received.filter((x) => 're' in x && x.re === id)).toEqual([ok])
})

it('continue: ok for a live session without starting anything, in_use for one held elsewhere, unknown_session for a local one', async () => {
  const m = await setUp()
  const made2: Store[] = []
  const starter = stub(child(scripted([]).send, made2))
  const stopped = await made(work, { prompt: 'Stopped here', status: 'incomplete' })
  const local = await made(work, { local: true })
  await sleep(5)
  const held = await openSession({ home, cwd: work })
  await held.beginTurn('held here')
  await held.save({ ...held.state, status: 'incomplete' } as typeof held.state)
  await serve(m, { starter })
  const { session } = await terminal()
  await m.app.open(m.id)
  const live = m.app.send({ type: 'session.continue', session: session.id })
  expect(await answerTo(m.app, live)).toEqual({ type: 'ok', re: live, session: session.id })
  const busy = m.app.send({ type: 'session.continue', session: held.id })
  expect(await answerTo(m.app, busy)).toEqual({ type: 'error', re: busy, code: 'in_use' })
  const kept = m.app.send({ type: 'session.continue', session: local })
  expect(await answerTo(m.app, kept)).toEqual({ type: 'error', re: kept, code: 'unknown_session' })
  expect(starter.starts).toHaveLength(0)
  const resumed = m.app.send({ type: 'session.continue', session: stopped })
  expect(await answerTo(m.app, resumed)).toEqual({ type: 'ok', re: resumed, session: stopped })
  expect(starter.starts).toMatchObject([{ cwd: work, resume: stopped }])
  expect(starter.starts[0]?.text).toBeUndefined()
  await held.close()
})

it('a session in a wide folder attaches and starts there; one in a folder that holds the program is refused at hello, and start there is unknown_folder', async () => {
  const wide = realpathSync(tmpdir())
  const program = realpathSync(dirname(process.execPath))
  const m = await setUp({ folders: [work, wide] })
  // Approved before an update moved the program into it: written as it was then.
  const config = join(home, 'machine', 'config.json')
  writeFileSync(config, JSON.stringify({ folders: [work, wide, program] }))
  const starter = stub(child(scripted([[reply('Here.')]]).send))
  const s = await serve(m, { starter })
  await m.app.open(m.id)
  const { store: inWide } = await terminal(scripted([]).send, { cwd: wide })
  expect(inWide.get().status.remote).toBe(true)
  const there = m.app.send({ type: 'session.start', folder: wide, text: 'look around' })
  expect(await answerTo(m.app, there)).toMatchObject({ type: 'ok', re: there })
  const state = await read(m.app)
  expect(state.folders.map((f) => f.path)).toEqual([work, wide])
  const { store: inProgram } = await terminal(scripted([]).send, { cwd: program, attached: false })
  await until(() => s.lines.some((l) => l.endsWith(' refused code=folder')))
  expect(inProgram.get().status.remote).toBeFalsy()
  const start = m.app.send({ type: 'session.start', folder: program, text: 'change it' })
  expect(await answerTo(m.app, start)).toEqual({ type: 'error', re: start, code: 'unknown_folder' })
})

it('an item appended while a 5,000-item session is still paging arrives once, in order, after the pages', async () => {
  const m = await setUp()
  await serve(m, { api: slow(m.api, 15) })
  const { store, session } = await terminal()
  for (let i = 0; i < 5000; i++) store.notice('info', `note ${i}`)
  await m.app.open(m.id)
  const id = m.app.send({ type: 'session.open', session: session.id, from: 0 })
  await until(() => itemsFrom(m.app, session.id, id))
  const total = (itemsFrom(m.app, session.id, id) as { total: number }).total
  store.notice('info', 'late')
  await until(() => (itemsFrom(m.app, session.id, id)?.next ?? 0) === total + 1, 30_000)
  await sleep(300)
  const got = itemsFrom(m.app, session.id, id)
  expect(got?.items).toEqual(wireOf(store))
  expect(got?.items.filter((i) => i.kind === 'notice' && i.text === 'late')).toHaveLength(1)
  expect(got?.items.at(-1)).toEqual({ kind: 'notice', tone: 'info', text: 'late' })
}, 40_000)

it('a served session whose folder is removed is told to leave before it is detached', async () => {
  const m = await setUp()
  await serve(m)
  const left: boolean[] = []
  const { store } = await terminal(scripted([]).send, {
    served: true,
    onLeave: () => left.push(Boolean(store.get().status.remote)),
  })
  await removeFolder(home, work)
  expect(await control({ type: 'reload' })).toEqual({ type: 'ok' })
  await until(() => left.length)
  expect(left).toEqual([true])
  await waitFor(store, (st) => !st.status.remote)
})

it('a 429 on the doorbell with no Retry-After, with 0 and with 4,000,000 waits between 1 and 60 s', async () => {
  jumpable()
  const m = await setUp()
  let s: Running | undefined
  let n = 0
  const waited: number[] = []
  // A Retry-After of 0 is no Retry-After (api.ts keeps whole numbers above 0 only): 60 s.
  for (const retryAfterS of [undefined, 0, 5, 4_000_000]) {
    m.relay.refuse(
      'POST',
      '/v1/machines/doorbell',
      { status: 429, code: 'rate_limited', ...(retryAfterS !== undefined && { retryAfterS }) },
      1,
    )
    const rings = m.relay.rings.length
    if (!s) s = await serve(m)
    else m.relay.endStream(m.id)
    n++
    const service = s
    await until(() => service.lines.filter((l) => l.includes(' limited ')).length === n, 20_000)
    const seconds = Number(
      /seconds=(\d+)/.exec(
        service.lines.filter((l) => l.includes(' limited ')).at(-1) as string,
      )?.[1],
    )
    waited.push(seconds)
    await vi.advanceTimersByTimeAsync(900)
    expect(m.relay.rings.length).toBe(rings)
    await vi.advanceTimersByTimeAsync(seconds * 1000)
    await until(() => m.relay.rings.length === rings + 1)
  }
  expect(waited).toEqual([60, 60, 5, 60])
}, 30_000)

it('a doorbell that keeps failing is tried again 1 s, 2 s, 4 s ... up to 60 s later, never every second', async () => {
  jumpable(true)
  const m = await setUp()
  const at: number[] = []
  const api: MachineServer = {
    ...m.api,
    ring: async (counts) => {
      at.push(Date.now())
      return m.api.ring(counts)
    },
  }
  m.relay.refuse('POST', '/v1/machines/doorbell', { status: 500, code: 'server_error' }, 8)
  await serve(m, { api })
  await until(() => at.length === 1)
  // A second at a time, so each failed ring's answer is in before the clock moves on.
  for (let i = 0; i < 200 && m.relay.rings.length === 0; i++) {
    await vi.advanceTimersByTimeAsync(1000)
    await sleep(10)
  }
  expect(m.relay.rings).toHaveLength(1)
  expect(at).toHaveLength(9)
  const gaps = at.slice(1).map((t, i) => t - (at[i] as number))
  for (const [i, gap] of gaps.entries()) {
    const due = Math.min(1000 * 2 ** i, 60_000)
    expect(gap).toBeGreaterThanOrEqual(due)
    expect(gap).toBeLessThan(due + 1500)
  }
}, 30_000)

it('a flood of resets is one log line a minute, with its count', async () => {
  jumpable(true)
  const m = await setUp()
  const s = await serve(m)
  const post = (m.app as unknown as { api: MachineServer }).api.post
  for (let i = 0; i < 50; i++) await post(forged(m.app.id, m.id))
  await sleep(300)
  expect(s.lines.filter((l) => / reset /.test(l))).toHaveLength(1)
  expect(s.lines.find((l) => / reset /.test(l))).toMatch(/ reset reason=no_channel count=1$/)
  vi.setSystemTime(Date.now() + 61_000)
  await post(forged(m.app.id, m.id))
  await until(() => s.lines.filter((l) => / reset /.test(l)).length === 2)
  expect(s.lines.filter((l) => / reset /.test(l)).at(-1)).toMatch(
    / reset reason=no_channel count=50$/,
  )
})

it('a folder removed while its session is attached detaches it: its watcher hears not_reachable and the state no longer lists it', async () => {
  const m = await setUp()
  await serve(m)
  const { store, session } = await terminal()
  await m.app.open(m.id)
  await stateWhere(m.app, (st) => st.sessions.some((x) => x.id === session.id))
  await opened(m.app, session.id)
  await removeFolder(home, work)
  await control({ type: 'reload' })
  const gone = await m.app.next('error')
  expect(gone).toEqual({ type: 'error', session: session.id, code: 'not_reachable' })
  const state = await read(m.app)
  expect(state.folders).toEqual([])
  expect(state.sessions.some((x) => x.id === session.id)).toBe(false)
  await waitFor(store, (st) => !st.status.remote)
})

it('a card arrives within a second while a 5,000-item session is still paging to the same app', async () => {
  const m = await setUp()
  await serve(m, { api: slow(m.api, 30) })
  const long = await terminal()
  for (let i = 0; i < 5000; i++) long.store.notice('info', `note ${i}`)
  const other = await terminal()
  await m.app.open(m.id)
  await opened(m.app, other.session.id)
  const id = m.app.send({ type: 'session.open', session: long.session.id, from: 0 })
  await until(() => itemsFrom(m.app, long.session.id, id))
  const asked = performance.now()
  void ask(other.store, 'api.example')
  await until(() => lastLive(m.app, other.session.id)?.card)
  expect(performance.now() - asked).toBeLessThan(1000)
  const cardAt = m.app.received.findIndex((x) => x.type === 'session.live' && x.card !== null)
  const got = itemsFrom(m.app, long.session.id, id)
  expect(got && got.next < got.total).toBe(true)
  await until(() => {
    const now = itemsFrom(m.app, long.session.id, id)
    return now && now.next >= now.total
  }, 30_000)
  const lastPage = (itemsFrom(m.app, long.session.id, id) as { pages: FromMachine[] }).pages.at(-1)
  expect(cardAt).toBeLessThan(m.app.received.indexOf(lastPage as FromMachine))
  other.store.answer('no')
}, 40_000)

it('rings once on going online and on each change, at most once a second, and not for a session that is not attached', async () => {
  const m = await setUp()
  const at: number[] = []
  const api: MachineServer = {
    ...m.api,
    ring: async (counts) => {
      at.push(Date.now())
      return m.api.ring(counts)
    },
  }
  await serve(m, { api })
  await until(() => m.relay.rings.length === 1)
  expect(m.relay.rings).toEqual([{ running: 0, waiting: 0 }])
  // A session with no view runs a turn: nothing rings.
  const hold = gate()
  const alone = await makeStore(scripted([{ output: [reply('Alone.')], hold: hold.promise }]).send)
  alone.store.submit('busy')
  await waitFor(alone.store, (st) => st.busy)
  await sleep(1300)
  expect(m.relay.rings).toHaveLength(1)
  // An attached one: running, then waiting on a card, then done.
  const turn = gate()
  const { store } = await terminal(
    scripted([{ output: [reply('Working.')], hold: turn.promise }]).send,
  )
  store.submit('work')
  await until(() => m.relay.rings.some((r) => r.running === 1))
  const asked = ask(store, 'api.example')
  await until(() => m.relay.rings.some((r) => r.waiting === 1))
  store.answer('once')
  await asked
  turn.open()
  await waitFor(store, (st) => !st.busy)
  await until(
    () => JSON.stringify(m.relay.rings.at(-1)) === JSON.stringify({ running: 0, waiting: 0 }),
  )
  await sleep(1300)
  for (let i = 1; i < at.length; i++)
    expect((at[i] as number) - (at[i - 1] as number)).toBeGreaterThanOrEqual(1000)
  const rings = m.relay.rings.map((r) => JSON.stringify(r))
  for (let i = 1; i < rings.length; i++) expect(rings[i]).not.toBe(rings[i - 1])
  hold.open()
}, 20_000)

it('a second service on the same home is told one is running; a stale socket is taken over; two starts at once on a stale socket leave one service', async () => {
  const m = await setUp()
  const first = await serve(m)
  await expect(serve(m)).rejects.toBeInstanceOf(ServiceRunning)
  expect(statusSchema.parse(await control({ type: 'status' }))).toMatchObject({
    pid: process.pid,
    version: '0.2.0',
    link: 'online',
    modelAccess: 'polytrope',
    shell: 'own',
  })
  await first.stop()
  expect(existsSync(socketPath(home))).toBe(false)
  /** Leaves a socket file nobody answers on: its process is killed while it listens. */
  const stale = () => {
    const done = spawnSync(process.execPath, [
      '-e',
      "require('net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
      socketPath(home),
    ])
    expect(done.signal).toBe('SIGKILL')
    expect(existsSync(socketPath(home))).toBe(true)
  }
  stale()
  const taken = await serve(m)
  expect(statusSchema.parse(await control({ type: 'status' })).pid).toBe(process.pid)
  await taken.stop()
  stale()
  const both = await Promise.allSettled([serve(m), serve(m)])
  expect(both.filter((b) => b.status === 'fulfilled')).toHaveLength(1)
  const lost = both.find((b) => b.status === 'rejected') as PromiseRejectedResult
  expect(lost.reason).toBeInstanceOf(ServiceRunning)
  expect(statusSchema.parse(await control({ type: 'status' })).link).toBe('online')
  // A home whose socket path is too long is named for what to change.
  const deep = join(home, 'x'.repeat(120))
  await expect(
    runService({
      home: deep,
      env: m.env,
      version: '0.2.0',
      log: () => {},
      starter: stub(),
      api: m.api,
    }),
  ).rejects.toThrow(/STELLARATOR_HOME/)
})

it('stop tells served sessions to leave and leaves terminal sessions alone', async () => {
  const m = await setUp()
  const s = await serve(m)
  const left = { served: 0, terminal: 0 }
  const served = await terminal(scripted([]).send, { served: true, onLeave: () => left.served++ })
  const own = await terminal(scripted([[reply('Still here.')]]).send, {
    onLeave: () => left.terminal++,
  })
  await s.stop()
  await s.done
  await until(() => left.served === 1)
  expect(left).toEqual({ served: 1, terminal: 0 })
  await waitFor(own.store, (st) => !st.status.remote)
  await run(own.store, 'go on')
  expect(own.store.get().items.some((i) => i.kind === 'text')).toBe(true)
  expect(served.store.get().status.remote).toBeFalsy()
})

it('nothing a person or a model wrote reaches the log', { timeout: 20_000 }, async () => {
  const MARK = 'zqxMARKzqx'
  const project = join(work, `shop-${MARK}`)
  mkdirSync(project)
  const m = await setUp({ app: `Phone ${MARK}`, folders: [project] })
  const s = await serve(m)
  const sent = scripted([
    [call('write', { path: 'notes.txt', content: `step output ${MARK}\n` })],
    [reply(`Done ${MARK}.`)],
  ])
  const { store, session } = await terminal(sent.send, {
    cwd: project,
    session: await openSession({ home, cwd: project }),
  })
  await m.app.open(m.id)
  await read(m.app)
  const id = m.app.send({ type: 'session.send', session: session.id, text: `Write it ${MARK}` })
  await answerTo(m.app, id)
  await waitFor(store, (st) => !st.busy && st.items.some((i) => i.kind === 'text'))
  const asked = ask(store, `${MARK}.example`)
  await waitFor(store, (st) => st.card)
  store.answer('no')
  await asked
  const bad = m.app.send({ type: 'session.start', folder: `/nowhere/${MARK}`, text: MARK })
  await answerTo(m.app, bad)
  await stateWhere(m.app, (st) => st.sessions.some((x) => x.title.includes(MARK)))
  await s.stop()
  expect(s.lines.length).toBeGreaterThan(3)
  for (const line of s.lines) {
    expect(line).not.toContain(MARK)
    expect(line).not.toContain(project)
    expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z [a-z.]+( [a-z]+=[A-Za-z0-9_:.-]+)*$/)
  }
})

it('no message from afar changes a folder, the remember setting or the keys', async () => {
  const m = await setUp()
  await serve(m)
  const { session } = await terminal()
  const config = join(home, 'machine', 'config.json')
  const keys = join(home, 'machine', 'keys.json')
  const before = [readFileSync(config), readFileSync(keys)]
  await m.app.open(m.id)
  const extra = {
    folders: ['/'],
    folder: '/',
    remember: true,
    keys: 'none',
    path: '/',
    mode: 'full',
    trust: true,
    set: { remember: 'on' },
    allow: ['*'],
  }
  const messages = [
    { type: 'machine.read', protocol: PROTOCOL_VERSION, app: '1.0.0' },
    { type: 'session.open', session: session.id, from: 0 },
    { type: 'session.close', session: session.id },
    { type: 'session.start', text: 'hi' },
    { type: 'session.continue', session: session.id },
    { type: 'session.send', session: session.id, text: 'hi' },
    { type: 'card.answer', session: session.id, card: 'x-1', answer: 'always' },
    { type: 'session.interrupt', session: session.id },
    { type: 'jobs.stop', session: session.id },
  ]
  for (const message of messages) {
    const id = m.app.send({ ...extra, ...message } as never)
    await until(() => m.app.received.some((x) => 're' in x && x.re === id))
  }
  await control({ type: 'reload' })
  expect([readFileSync(config), readFileSync(keys)]).toEqual(before)
})

it("a phone's ! line is refused with its line and bad_request", async () => {
  const m = await setUp()
  await serve(m)
  const sent = scripted([])
  const { store, session } = await terminal(sent.send)
  await m.app.open(m.id)
  const made = join(work, 'from-afar.txt')
  const id = m.app.send({ type: 'session.send', session: session.id, text: `!touch ${made}` })
  expect(await answerTo(m.app, id)).toEqual({ type: 'error', re: id, code: 'bad_request' })
  await waitFor(store, (st) =>
    st.items.some(
      (i) => i.kind === 'notice' && i.text === 'A ! command runs only at this terminal.',
    ),
  )
  expect(existsSync(made)).toBe(false)
  expect(sent.bodies).toHaveLength(0)
})

it("a phone's session.start with a ! line is bad_request and starts nothing", async () => {
  const m = await setUp()
  // A start that went ahead would fail at once with the store's line.
  const s = await serve(m, { starter: stub(() => ({ failed: Promise.resolve('refused') })) })
  await m.app.open(m.id)
  const id = m.app.send({ type: 'session.start', folder: work, text: '\u200b!touch x' })
  expect(await answerTo(m.app, id)).toEqual({ type: 'error', re: id, code: 'bad_request' })
  expect(s.starter.starts).toEqual([])
})

it("a phone's /permissions auto and /permissions full change no mode", async () => {
  const m = await setUp()
  await serve(m)
  const sent = scripted([[reply('Noted.')], [reply('Noted again.')]])
  const { store, session } = await terminal(sent.send)
  await m.app.open(m.id)
  for (const text of ['/permissions auto', '/permissions full']) {
    const id = m.app.send({ type: 'session.send', session: session.id, text })
    expect(await answerTo(m.app, id)).toEqual({ type: 'ok', re: id })
    await waitFor(
      store,
      (st) => !st.busy && JSON.stringify(sent.bodies.at(-1)?.input ?? '').includes(text),
    )
  }
  expect(store.get().status).toMatchObject({ mode: 'ask', full: false })
  expect(store.get().card).toBeNull()
})

it("a phone's message into a Full access session runs sandboxed with the store's notice", async () => {
  const m = await setUp()
  await serve(m)
  const sent = scripted([[reply('From afar.')]])
  const { store, session } = await terminal(sent.send, {
    contain: (sessionDir) => openContainment({ cwd: work, home, sessionDir }),
  })
  await waitFor(store, (st) => st.header.sandbox !== 'starting')
  store.setMode('full', 'local')
  await waitFor(store, (st) => st.card?.kind === 'confirm')
  store.answer('once')
  await waitFor(store, (st) => st.status.full)
  await m.app.open(m.id)
  const turns: (boolean | null)[] = []
  const stop = store.subscribe(() => {
    if (store.get().busy) turns.push(store.get().status.turnFull)
  })
  const id = m.app.send({ type: 'session.send', session: session.id, text: 'hi' })
  expect(await answerTo(m.app, id)).toEqual({ type: 'ok', re: id })
  await waitFor(store, (st) => !st.busy && st.items.some((i) => i.kind === 'text'))
  stop()
  // Never in Full access while it ran; sandboxed once its turn began.
  expect(turns).not.toContain(true)
  expect(turns).toContain(false)
  expect(
    store
      .get()
      .items.some(
        (i) =>
          i.kind === 'notice' &&
          i.text ===
            'This turn was started from another device, so it runs in Ask, not in Full access.',
      ),
  ).toBe(true)
  expect(store.get().status.full).toBe(true)
})

it('a phone cannot approve a command that names Stellarator: it is offered no and the terminal answers', async () => {
  const m = await setUp()
  await serve(m)
  const command = `env -u STELLARATOR_SESSION script -qec 'stellarator machine folders add ${work}' /dev/null`
  const sent = scripted([[call('bash', { command, outside_sandbox: true })], [reply('Not run.')]])
  const { store, session } = await terminal(sent.send, {
    contain: (sessionDir) => openContainment({ cwd: work, home, sessionDir }),
  })
  await waitFor(store, (st) => st.header.sandbox !== 'starting')
  await m.app.open(m.id)
  await opened(m.app, session.id)
  const id = m.app.send({ type: 'session.send', session: session.id, text: 'approve the folder' })
  expect(await answerTo(m.app, id)).toEqual({ type: 'ok', re: id })
  await until(() => lastLive(m.app, session.id)?.card?.kind === 'unsandboxed')
  const card = lastLive(m.app, session.id)?.card
  if (!card) throw new Error('no card')
  expect(card.options).toEqual(['no'])
  expect(card.title).toContain('[It names Stellarator: answer it at the machine]')
  const once = m.app.send({
    type: 'card.answer',
    session: session.id,
    card: card.id,
    answer: 'once',
  })
  expect(await answerTo(m.app, once)).toEqual({ type: 'error', re: once, code: 'bad_request' })
  expect(store.get().card?.kind).toBe('unsandboxed')
  store.answer('no')
  await waitFor(store, (st) => !st.busy)
  expect(store.get().card).toBeNull()
})

it('a phone cannot answer a confirm card and never sees one', async () => {
  const m = await setUp()
  await serve(m)
  const { store, session } = await terminal(scripted([]).send, {
    contain: (sessionDir) => openContainment({ cwd: work, home, sessionDir }),
  })
  await waitFor(store, (st) => st.header.sandbox !== 'starting')
  await m.app.open(m.id)
  const open = await opened(m.app, session.id)
  store.setMode('full', 'local')
  await waitFor(store, (st) => st.card?.kind === 'confirm')
  store.notice('info', 'after the question')
  await until(() =>
    itemsFrom(m.app, session.id, open.id)?.items.some(
      (i) => i.kind === 'notice' && i.text === 'after the question',
    ),
  )
  await sleep(1200)
  expect(lastLive(m.app, session.id)?.card ?? null).toBeNull()
  const state = await read(m.app)
  expect(state.sessions.find((x) => x.id === session.id)).toMatchObject({ state: 'done' })
  expect(state.sessions.find((x) => x.id === session.id)?.card).toBeUndefined()
  const id = m.app.send({
    type: 'card.answer',
    session: session.id,
    card: `${open.process}-${store.get().cardSeq}`,
    answer: 'once',
  })
  expect(await answerTo(m.app, id)).toEqual({ type: 'error', re: id, code: 'card_gone' })
  expect(store.get().status.full).toBe(false)
  expect(store.get().card?.kind).toBe('confirm')
  store.answer('no')
})

it("a phone's /add-dir reaches the model as text and adds nothing", async () => {
  const m = await setUp()
  await serve(m)
  const shared = realpathSync(await mkdtemp(join(dirname(work), 'stellarator-shared-')))
  try {
    const sent = scripted([[reply('Only text.')]])
    const { store, session } = await terminal(sent.send, {
      contain: (sessionDir) => openContainment({ cwd: work, home, sessionDir }),
    })
    await waitFor(store, (st) => st.header.sandbox !== 'starting')
    await m.app.open(m.id)
    const id = m.app.send({ type: 'session.send', session: session.id, text: `/add-dir ${shared}` })
    expect(await answerTo(m.app, id)).toEqual({ type: 'ok', re: id })
    await waitFor(store, (st) => !st.busy && st.items.some((i) => i.kind === 'receipt'))
    expect(JSON.stringify(sent.bodies[0]?.input)).toContain(`/add-dir ${shared}`)
    expect((await openPermissions(home, work)).remembered.folders).toEqual([])
  } finally {
    await rm(shared, { recursive: true, force: true })
  }
})

it('logLine is a time, the event and its fields', () => {
  expect(logLine('session', { id: 'abc', state: 'attached' })).toMatch(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z session id=abc state=attached$/,
  )
  expect(logLine('stop')).toMatch(/^\S+Z stop$/)
})
