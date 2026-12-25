import { connect, createServer, type Server, type Socket } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { machineDir } from '../../src/machine-service/config.js'
import { attachRemote } from '../../src/machine-service/remote-view.js'
import {
  ANSWERED_MAX,
  ATTACH_RETRY_MS,
  type FromSession,
  fromSessionSchema,
  PAGE_MAX_BYTES,
  PAGE_MAX_ITEMS,
  SOCKET_LINE_MAX,
  STREAMING_MAX_CHARS,
  socketPath,
  type ToSession,
} from '../../src/machine-service/socket.js'
import { fromMachineSchema, type Item } from '../../src/machines/index.js'
import type { Containment } from '../../src/safety/containment.js'
import { openSession } from '../../src/session/session.js'
import type { Store } from '../../src/tui/store.js'
import {
  call,
  gate,
  home,
  KEY,
  makeStore,
  reply,
  run,
  scripted,
  waitFor,
  withTempFolders,
  work,
} from '../tui/helpers.js'

// A real Unix socket in a temporary home plays the service; the store is a real one.

withTempFolders()

// Kept before any test fakes the clock: a wait here always runs on real time.
const realTimeout = setTimeout
const sleep = (ms: number) => new Promise((done) => realTimeout(done, ms))
const until = async (check: () => unknown, ms = 8000) => {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${check.toString()}`)
    await sleep(5)
  }
}

type Of<T extends FromSession['type']> = Extract<FromSession, { type: T }>

interface Conn {
  socket: Socket
  got: FromSession[]
  /** Each line's bytes, in the order of `got`. */
  sizes: number[]
  closed: boolean
  say(m: ToSession): void
}
interface Service {
  conns: Conn[]
  close(): Promise<void>
}

const services: Service[] = []
const views: { close(): void }[] = []
afterEach(async () => {
  for (const view of views.splice(0)) view.close()
  for (const service of services.splice(0)) await service.close()
  vi.useRealTimers()
})

/** The service's side: a server on the home's socket that keeps every line each connection sent. */
async function serve(): Promise<Service> {
  machineDir(home)
  const conns: Conn[] = []
  const server: Server = createServer((socket) => {
    const conn: Conn = {
      socket,
      got: [],
      sizes: [],
      closed: false,
      say: (m) => void socket.write(`${JSON.stringify(m)}\n`),
    }
    let rest = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      rest += chunk
      for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
        const line = rest.slice(0, at)
        rest = rest.slice(at + 1)
        conn.sizes.push(Buffer.byteLength(line))
        conn.got.push(fromSessionSchema.parse(JSON.parse(line)))
      }
    })
    socket.on('close', () => {
      conn.closed = true
    })
    socket.on('error', () => {})
    conns.push(conn)
  })
  await new Promise<void>((done) => server.listen(socketPath(home), done))
  const service: Service = {
    conns,
    close: () =>
      new Promise<void>((done) => {
        for (const conn of conns) conn.socket.destroy()
        server.close(() => done())
      }),
  }
  services.push(service)
  return service
}

const of = <T extends FromSession['type']>(conn: Conn, type: T): Of<T>[] =>
  conn.got.filter((m): m is Of<T> => m.type === type)
const hello = (conn: Conn) => conn.got[0] as Of<'hello'>
const lastLive = (conn: Conn) => of(conn, 'live').at(-1)?.live

function attach(store: Store, o: Partial<Parameters<typeof attachRemote>[1]> = {}) {
  const view = attachRemote(store, { home, cwd: work, version: '0.1.0', served: false, ...o })
  views.push(view)
  return view
}

/** The `n`th connection, once it has said hello. */
async function nth(service: Service, n: number): Promise<Conn> {
  await until(() => service.conns[n]?.got.length)
  const conn = service.conns[n] as Conn
  expect(conn.got[0]?.type).toBe('hello')
  return conn
}

/** Attached and online: the connection, once its first summary has come. */
async function online(conn: Conn): Promise<Conn> {
  conn.say({ type: 'attached', online: true })
  await until(() => of(conn, 'summary').length)
  return conn
}

/** A view on `store`, attached and online, and watched when `watch` is set. */
async function attached(service: Service, store: Store, watch = false): Promise<Conn> {
  attach(store)
  const conn = await online(await nth(service, service.conns.length))
  if (watch) {
    conn.say({ type: 'watch', on: true })
    await until(() => of(conn, 'live').length)
  }
  return conn
}

let reads = 0
async function read(conn: Conn, from: number) {
  const id = `r${++reads}`
  conn.say({ type: 'read', id, from })
  await until(() => of(conn, 'page').some((p) => p.re === id))
  const at = conn.got.findIndex((m) => m.type === 'page' && m.re === id)
  return { page: conn.got[at] as Of<'page'>, size: conn.sizes[at] as number }
}

/** Every item, page by page from 0, each page held to the limits. */
async function readAll(conn: Conn): Promise<Item[]> {
  const items: Item[] = []
  for (;;) {
    const { page, size } = await read(conn, items.length)
    expect(page.from).toBe(items.length)
    expect(size).toBeLessThan(PAGE_MAX_BYTES)
    expect(page.items.length).toBeLessThanOrEqual(PAGE_MAX_ITEMS)
    if (items.length < page.total) expect(page.items.length).toBeGreaterThan(0)
    items.push(...page.items)
    if (items.length >= page.total) return items
  }
}

async function command(conn: Conn, m: ToSession & { id: string }): Promise<Of<'done'>[]> {
  const before = of(conn, 'done').filter((d) => d.re === m.id).length
  conn.say(m)
  await until(() => of(conn, 'done').filter((d) => d.re === m.id).length > before)
  return of(conn, 'done').filter((d) => d.re === m.id)
}

const signal = () => new AbortController().signal
const ask = (store: Store, id: string, o: { command?: string } = {}) =>
  store.asker.ask(
    {
      id,
      kind: 'network_host',
      title: `Reach ${id}`,
      target: id,
      ...o,
      sources: [],
      options: ['once', 'always', 'no'],
    },
    signal(),
  )

it('says hello and shows remote on only once attached and online', async () => {
  const service = await serve()
  const { store, session } = await makeStore(scripted([]).send)
  attach(store, { served: true, ticket: 't1' })
  const conn = await nth(service, 0)
  expect(conn.got[0]).toEqual({
    type: 'hello',
    v: 1,
    session: session.id,
    cwd: work,
    process: expect.stringMatching(/^[0-9a-f]{16}$/),
    pid: process.pid,
    served: true,
    version: '0.1.0',
    ticket: 't1',
  })
  expect(store.get().status.remote).toBeUndefined()
  conn.say({ type: 'attached', online: false })
  await until(() => of(conn, 'summary').length)
  expect(store.get().status.remote).toBeUndefined()
  conn.say({ type: 'reach', on: true })
  await waitFor(store, (s) => s.status.remote)
  conn.socket.destroy()
  await waitFor(store, (s) => !s.status.remote)
})

it('with no service it tries again every 15 s and attaches when one appears', async () => {
  const { store } = await makeStore(scripted([]).send)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const tries: string[] = []
  let closes = 0
  attach(store, {
    connect: (path) => {
      tries.push(path)
      const socket = connect(path)
      socket.on('close', () => closes++)
      return socket
    },
  })
  expect(tries).toEqual([socketPath(home)])
  await until(() => closes === 1)
  await vi.advanceTimersByTimeAsync(ATTACH_RETRY_MS - 1)
  expect(tries).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(tries).toHaveLength(2)
  await until(() => closes === 2)
  const service = await serve()
  await vi.advanceTimersByTimeAsync(ATTACH_RETRY_MS)
  await online(await nth(service, 0))
  expect(tries).toHaveLength(3)
  expect(store.get().status.remote).toBe(true)
})

it('a refused session stays local and asks again later', async () => {
  const service = await serve()
  const { store } = await makeStore(scripted([]).send)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  attach(store)
  const first = await nth(service, 0)
  first.say({ type: 'refused', reason: 'folder' })
  await until(() => first.closed)
  expect(first.got.map((m) => m.type)).toEqual(['hello'])
  expect(store.get().status.remote).toBeUndefined()
  await vi.advanceTimersByTimeAsync(ATTACH_RETRY_MS - 1)
  expect(service.conns).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1)
  await nth(service, 1)
})

it('sends nothing but hello and summaries until it is watched', async () => {
  const service = await serve()
  const { store } = await makeStore(scripted([[reply('One.')], [reply('Two.')]]).send)
  const conn = await attached(service, store)
  await run(store, 'first')
  store.notice('info', 'a note')
  void ask(store, 'a.example').catch(() => {})
  await until(() => of(conn, 'summary').some((s) => s.state === 'waiting'))
  expect(new Set(conn.got.map((m) => m.type))).toEqual(new Set(['hello', 'summary']))
  expect(of(conn, 'summary').at(-1)).toMatchObject({
    title: 'first',
    state: 'waiting',
    card: { id: `${hello(conn).process}-${store.get().cardSeq}`, title: 'Reach a.example' },
  })
  store.answer('no')

  conn.say({ type: 'watch', on: true })
  await until(() => of(conn, 'live').length)
  const { page } = await read(conn, 0)
  await run(store, 'second')
  const pushes = () => of(conn, 'page').filter((p) => p.re === undefined)
  await until(() => pushes().some((p) => p.items.some((i) => i.kind === 'receipt')))
  const pushed = pushes()
  expect(pushed[0]?.from).toBe(page.total)
  const all = await readAll(conn)
  expect(pushed.flatMap((p) => p.items)).toEqual(all.slice(page.total))
})

it('pages a long session in order, each under 256 KiB and 100 items', async () => {
  const service = await serve()
  const { store } = await makeStore(
    scripted([[call('write', { path: 'a.txt', content: 'one\n' })], [reply('Wrote it.')]]).send,
  )
  await run(store, 'write it')
  store.expandStep()
  const picker = await waitFor(store, (s) => s.picker)
  store.pick(picker.rows[0]?.id ?? null)
  await waitFor(store, (s) => s.items.some((i) => i.kind === 'expanded'))
  // Short ones fill pages by count, long ones by size.
  for (let i = 0; i < 5000; i++)
    store.notice('info', i < 2500 || i % 2 ? `note ${i}` : `${i} ${'x'.repeat(8000)}`)
  const conn = await attached(service, store)
  const items = await readAll(conn)
  const shown = store.get().items.filter((i) => i.kind !== 'expanded')
  expect(items).toHaveLength(shown.length)
  expect(items.map((i) => i.kind)).toEqual(shown.map((i) => i.kind))
  expect(items.slice(-5000)).toEqual(shown.slice(-5000))
  // Both limits were met.
  const pages = of(conn, 'page')
  expect(pages.some((p) => p.items.length === PAGE_MAX_ITEMS)).toBe(true)
  expect(pages.some((p) => p.items.length > 1 && p.items.length < PAGE_MAX_ITEMS - 10)).toBe(true)
})

it('cuts one step larger than a page and says so', async () => {
  const service = await serve()
  // A step's output is kept short by the store; its diff is not: one line of 100,000 four-byte characters.
  const big = '😀'.repeat(100_000)
  const { store } = await makeStore(
    scripted([[call('write', { path: 'big.txt', content: big })], [reply('Done.')]]).send,
  )
  await run(store, 'write it')
  const conn = await attached(service, store)
  const items = await readAll(conn)
  const step = items.find((i) => i.kind === 'step')
  if (step?.kind !== 'step') throw new Error('no step')
  const line = step.step.diff?.lines[0]
  expect(line).toEqual({
    kind: 'add',
    text: `[Cut for remote view: 16,000 of 100,000 characters]\n${'😀'.repeat(16_000)}`,
  })
})

it('cuts a step whose output is over a page in three-byte characters', async () => {
  const service = await serve()
  // The store keeps 100,000 UTF-16 units of output: in CJK that is near 300 KB. A read of a missing
  // file whose name is 100,000 such characters says so, naming it.
  const { store } = await makeStore(
    scripted([[call('read', { path: '漢'.repeat(100_000) })], [reply('Read.')]]).send,
  )
  await run(store, 'read it')
  const conn = await attached(service, store)
  const items = await readAll(conn)
  const step = items.find((i) => i.kind === 'step')
  if (step?.kind !== 'step') throw new Error('no step')
  const [head, ...rest] = (step.step.output ?? '').split('\n')
  expect(head).toMatch(/^\[Cut for remote view: 16,000 of [\d,]+ characters\]$/)
  expect([...rest.join('\n')]).toHaveLength(16_000)
  expect(rest.join('\n')).toContain('漢'.repeat(15_000))
})

it('a step still over a page once cut keeps its place, within a page, and the connection stays', async () => {
  const service = await serve()
  // A minified bundle: 50 lines of 20,000 characters, each line cut to 16,000, about 800 KB in all.
  const line = 'b'.repeat(20_000)
  const content = Array.from({ length: 50 }, () => line).join('\n')
  const { store } = await makeStore(
    scripted([[call('write', { path: 'bundle.js', content })], [reply('Wrote.')]]).send,
  )
  await run(store, 'write it')
  const conn = await attached(service, store)
  const items = await readAll(conn)
  const shown = store.get().items.filter((i) => i.kind !== 'expanded')
  expect(items.map((i) => i.kind)).toEqual(
    shown.map((i) => (i.kind === 'step' ? 'notice' : i.kind)),
  )
  const at = shown.findIndex((i) => i.kind === 'step')
  expect(items[at]).toEqual({
    kind: 'notice',
    tone: 'info',
    text: '[Too long to show here: see it at the machine]',
  })
  expect(conn.closed).toBe(false)
})

it('an item just under a page is cut so its page line stays under a page', async () => {
  const service = await serve()
  const { store } = await makeStore(scripted([[reply('Fine.')]]).send)
  await run(store, 'c'.repeat(PAGE_MAX_BYTES - 60))
  const conn = await attached(service, store)
  const items = await readAll(conn)
  expect(items[0]).toEqual({
    kind: 'user',
    text: `[Cut for remote view: 16,000 of ${(PAGE_MAX_BYTES - 60).toLocaleString('en-US')} characters]\n${'c'.repeat(16_000)}`,
    images: 0,
  })
})

it('a 2 MB diff line, a 2 MB user message and a 2 MB queued text each arrive cut and the connection stays', async () => {
  const service = await serve()
  const huge = 'a'.repeat(2_000_000)
  const hold = gate()
  const { store } = await makeStore(
    scripted([
      [call('write', { path: 'w.txt', content: huge })],
      { output: [reply('Wrote.')], hold: hold.promise },
      [reply('Queued one done.')],
    ]).send,
  )
  const conn = await attached(service, store, true)
  store.submit(huge)
  await waitFor(store, (s) => s.items.some((i) => i.kind === 'step'))
  store.submit(`q${huge}`)
  await until(() => lastLive(conn)?.queue.length === 1)
  const queued = lastLive(conn)?.queue[0]?.text ?? ''
  expect(queued).toBe(
    `[Cut for remote view: 16,000 of 2,000,001 characters]\n${'a'.repeat(16_000)}`,
  )
  hold.open()
  await waitFor(store, (s) => !s.busy && s.queue.length === 0)
  const items = await readAll(conn)
  const cut = `[Cut for remote view: 16,000 of 2,000,000 characters]\n${'a'.repeat(16_000)}`
  expect(items[0]).toEqual({ kind: 'user', text: cut, images: 0 })
  const step = items.find((i) => i.kind === 'step')
  expect(step?.kind === 'step' && step.step.diff?.lines[0]).toEqual({ kind: 'add', text: cut })
  const user = items.filter((i) => i.kind === 'user')[1]
  expect(user?.kind === 'user' && user.text).toBe(
    `[Cut for remote view: 16,000 of 2,000,001 characters]\n${'a'.repeat(16_000)}`,
  )
  expect(Math.max(...conn.sizes)).toBeLessThan(SOCKET_LINE_MAX)
  expect(conn.closed).toBe(false)
  expect(await command(conn, { type: 'interrupt', id: 'd:1' })).toEqual([
    { type: 'done', re: 'd:1' },
  ])
})

it('a 3 MB picture in send is taken', async () => {
  const service = await serve()
  const sent = scripted([[reply('Saw it.')]])
  const { store } = await makeStore(sent.send)
  const conn = await attached(service, store)
  const base64 = Buffer.alloc(2_300_000, 7).toString('base64')
  expect(base64.length).toBeGreaterThan(3_000_000)
  const [done] = await command(conn, {
    type: 'send',
    id: 'd:1',
    from: 'iPhone',
    text: 'look',
    images: [{ mediaType: 'image/png', base64 }],
  })
  expect(done).toEqual({ type: 'done', re: 'd:1' })
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'text'))
  expect(JSON.stringify(sent.bodies[0])).toContain(base64)
  expect(store.get().items.find((i) => i.kind === 'user')).toMatchObject({
    images: 1,
    from: 'iPhone',
  })
  expect(conn.closed).toBe(false)
})

it('a card whose command is over the limit offers only no and says to answer it at the machine', async () => {
  const service = await serve()
  const { store } = await makeStore(scripted([]).send)
  const conn = await attached(service, store, true)
  const answer = ask(store, 'long.example', { command: `curl ${'x'.repeat(20_000)}` })
  await until(() => lastLive(conn)?.card)
  const card = lastLive(conn)?.card
  if (!card) throw new Error('no card')
  expect(card.options).toEqual(['no'])
  expect(card.title).toBe('Reach long.example [Too long to show here: answer it at the machine]')
  expect(card.command).toBe(
    `[Cut for remote view: 16,000 of 20,005 characters]\n${'x'.repeat(16_000)}`,
  )
  const [once] = await command(conn, { type: 'answer', id: 'd:1', card: card.id, answer: 'once' })
  expect(once).toEqual({ type: 'done', re: 'd:1', error: 'bad_request' })
  expect(store.get().card).not.toBeNull()
  const [no] = await command(conn, { type: 'answer', id: 'd:2', card: card.id, answer: 'no' })
  expect(no).toEqual({ type: 'done', re: 'd:2' })
  await expect(answer).resolves.toBe('no')
})

it('the same command id twice reaches the store once and gets the same done', async () => {
  let service = await serve()
  const sent = scripted([[reply('One.')], [reply('Two.')]])
  const { store } = await makeStore(sent.send)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const conn = await attached(service, store)
  const send = { type: 'send', id: 'dev:1', from: 'iPhone', text: 'hello' } as const
  await command(conn, send)
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'text'))
  const twice = await command(conn, send)
  expect(twice).toEqual([
    { type: 'done', re: 'dev:1' },
    { type: 'done', re: 'dev:1' },
  ])
  expect(sent.bodies).toHaveLength(1)

  // The service restarts: the same command again, on the new connection, is not done again.
  await service.close()
  await waitFor(store, (s) => !s.status.remote)
  service = await serve()
  await vi.advanceTimersByTimeAsync(ATTACH_RETRY_MS)
  const again = await online(await nth(service, 0))
  expect(await command(again, send)).toEqual([{ type: 'done', re: 'dev:1' }])
  await sleep(50)
  expect(sent.bodies).toHaveLength(1)

  // It remembers the last ANSWERED_MAX: once that many more came, the first is new again.
  for (let i = 0; i < ANSWERED_MAX; i++) again.say({ type: 'interrupt', id: `dev:x${i}` })
  await until(() => of(again, 'done').length === ANSWERED_MAX + 1)
  await command(again, send)
  await waitFor(store, (s) => !s.busy && s.items.filter((i) => i.kind === 'text').length === 2)
  expect(sent.bodies).toHaveLength(2)
})

it('live is at most five a second and the last state always arrives', async () => {
  const service = await serve()
  const text = 'abcd'.repeat(200)
  const hold = gate()
  const { store } = await makeStore(
    scripted([{ output: [reply(text)], hold: hold.promise, chunk: 4 }]).send,
  )
  const conn = await attached(service, store, true)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const before = of(conn, 'live').length
  let changes = 0
  const stop = store.subscribe(() => changes++)
  store.submit('go')
  await waitFor(store, (s) => s.streaming === text)
  stop()
  expect(changes).toBeGreaterThanOrEqual(200)
  await vi.advanceTimersByTimeAsync(1000)
  await until(() => lastLive(conn)?.streaming === text)
  expect(of(conn, 'live').length - before).toBeLessThanOrEqual(6)
  expect(lastLive(conn)).toMatchObject({ busy: true, streaming: store.get().streaming })
  hold.open()
  await waitFor(store, (s) => !s.busy)
  await vi.advanceTimersByTimeAsync(1000)
  await until(() => lastLive(conn)?.busy === false)
})

it('streaming is the last 16,000 characters', async () => {
  const service = await serve()
  const text = `${'x'.repeat(10_000)}${'y'.repeat(10_000)}`
  const hold = gate()
  const { store } = await makeStore(
    scripted([{ output: [reply(text)], hold: hold.promise, chunk: 1000 }]).send,
  )
  const conn = await attached(service, store, true)
  store.submit('go')
  await waitFor(store, (s) => s.streaming === text)
  await until(() => lastLive(conn)?.streaming.length === STREAMING_MAX_CHARS)
  expect(lastLive(conn)?.streaming).toBe(text.slice(-STREAMING_MAX_CHARS))
  hold.open()
})

it('an answer names its card: the showing one is answered, an earlier one is card_gone', async () => {
  const service = await serve()
  const { store } = await makeStore(scripted([]).send)
  const conn = await attached(service, store, true)
  const one = ask(store, 'one.example')
  await until(() => lastLive(conn)?.card?.title === 'Reach one.example')
  const first = lastLive(conn)?.card
  // Always is never offered from afar.
  expect(first).toMatchObject({
    id: `${hello(conn).process}-${store.get().cardSeq}`,
    kind: 'network_host',
    target: 'one.example',
    options: ['once', 'no'],
  })
  const id = first?.id ?? ''
  const [always] = await command(conn, { type: 'answer', id: 'd:0', card: id, answer: 'always' })
  expect(always).toEqual({ type: 'done', re: 'd:0', error: 'bad_request' })
  expect(await command(conn, { type: 'answer', id: 'd:1', card: id, answer: 'once' })).toEqual([
    { type: 'done', re: 'd:1' },
  ])
  await expect(one).resolves.toBe('once')
  const two = ask(store, 'two.example')
  await until(() => lastLive(conn)?.card?.title === 'Reach two.example')
  const [late] = await command(conn, { type: 'answer', id: 'd:2', card: id, answer: 'no' })
  expect(late).toEqual({ type: 'done', re: 'd:2', error: 'card_gone' })
  const now = `${store.get().cardSeq}`
  const [other] = await command(conn, {
    type: 'answer',
    id: 'd:3',
    card: `0123456789abcdef-${now}`,
    answer: 'no',
  })
  expect(other).toEqual({ type: 'done', re: 'd:3', error: 'card_gone' })
  expect(store.get().card?.title).toBe('Reach two.example')
  store.answer('no')
  await expect(two).resolves.toBe('no')
})

it('the terminal answers first: the remote answer for that card is card_gone and the next card is untouched', async () => {
  const service = await serve()
  const { store } = await makeStore(scripted([]).send)
  const conn = await attached(service, store, true)
  const one = ask(store, 'one.example')
  await until(() => lastLive(conn)?.card?.title === 'Reach one.example')
  const id = lastLive(conn)?.card?.id ?? ''
  expect(store.answer('once', undefined, store.get().cardSeq)).toBe(true)
  await expect(one).resolves.toBe('once')
  const two = ask(store, 'two.example')
  await waitFor(store, (s) => s.card?.title === 'Reach two.example')
  const [late] = await command(conn, { type: 'answer', id: 'd:1', card: id, answer: 'no' })
  expect(late).toEqual({ type: 'done', re: 'd:1', error: 'card_gone' })
  expect(store.get().card?.title).toBe('Reach two.example')
  store.answer('once')
  await expect(two).resolves.toBe('once')
})

it('a remote send becomes a marked message; one starting with / runs no command', async () => {
  const service = await serve()
  const sent = scripted([[reply('Sure.')]])
  const { store, session } = await makeStore(sent.send)
  const conn = await attached(service, store)
  const [done] = await command(conn, {
    type: 'send',
    id: 'd:1',
    from: 'iPhone',
    text: '/clear the cache',
  })
  expect(done).toEqual({ type: 'done', re: 'd:1' })
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'text'))
  expect(store.get().items.find((i) => i.kind === 'user')).toEqual({
    kind: 'user',
    text: '/clear the cache',
    images: 0,
    from: 'iPhone',
  })
  expect(store.get().header.session).toBe(session.id)
  expect(JSON.stringify(sent.bodies[0])).toContain('/clear the cache')
  const [bang] = await command(conn, { type: 'send', id: 'd:2', from: 'iPhone', text: '!ls' })
  expect(bang).toEqual({ type: 'done', re: 'd:2', error: 'bad_request' })
  expect(sent.bodies).toHaveLength(1)
})

it('interrupt and stopJobs reach the store', async () => {
  const service = await serve()
  const hold = gate()
  const { store } = await makeStore(
    scripted([{ output: [reply('Never.')], hold: hold.promise }]).send,
  )
  const conn = await attached(service, store)
  store.submit('go')
  await waitFor(store, (s) => s.busy)
  const interrupt = vi.spyOn(store, 'interrupt')
  const stopJobs = vi.spyOn(store, 'stopJobs')
  expect(await command(conn, { type: 'interrupt', id: 'd:1' })).toEqual([
    { type: 'done', re: 'd:1' },
  ])
  await waitFor(store, (s) => !s.busy)
  expect(interrupt).toHaveBeenCalledTimes(1)
  expect(await command(conn, { type: 'stopJobs', id: 'd:2' })).toEqual([
    { type: 'done', re: 'd:2' },
  ])
  expect(stopJobs).toHaveBeenCalledTimes(1)
})

it('a secret never crosses the socket', async () => {
  const service = await serve()
  const LATE = 'late-secret-0123456789abcdefghij'
  const keys = [KEY]
  const hold = gate()
  const { store } = await makeStore(
    scripted([
      [call('bash', { command: `echo ${KEY}` })],
      { output: [reply(`the key is ${KEY} indeed`)], hold: hold.promise },
    ]).send,
    { secrets: () => keys },
  )
  // Shown before it was known to be a key: only the view's own mask hides it.
  store.notice('info', `token ${LATE}`)
  keys.push(LATE)
  const conn = await attached(service, store, true)
  store.submit(`use ${KEY} for ${LATE}`)
  await waitFor(store, (s) => s.streaming.includes('indeed'))
  await until(() => lastLive(conn)?.streaming.includes('indeed'))
  const card = ask(store, 'k.example', { command: `curl -H "x: ${KEY}" ${LATE}` })
  await until(() => lastLive(conn)?.card)
  store.answer('no')
  await card
  hold.open()
  await waitFor(store, (s) => !s.busy)
  await readAll(conn)
  const said = JSON.stringify(conn.got)
  expect(said).toContain('****')
  expect(said).not.toContain(KEY)
  expect(said).not.toContain(LATE)
})

it('after the service restarts it attaches again with the same process and numbers', async () => {
  let service = await serve()
  const { store, session } = await makeStore(scripted([[reply('One.')]]).send)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const first = await attached(service, store)
  await run(store, 'first')
  const before = await readAll(first)
  await service.close()
  await waitFor(store, (s) => !s.status.remote)
  service = await serve()
  await vi.advanceTimersByTimeAsync(ATTACH_RETRY_MS)
  const second = await online(await nth(service, 0))
  expect(hello(second)).toEqual(hello(first))
  expect(hello(second).session).toBe(session.id)
  expect(await readAll(second)).toEqual(before)
})

it('after /clear it is a new session with a new process, numbered from the change', async () => {
  const service = await serve()
  const { store, session } = await makeStore(scripted([[reply('One.')]]).send)
  const first = await attached(service, store)
  await run(store, 'first')
  let at = -1
  const stop = store.subscribe(() => {
    if (at < 0 && store.get().header.session !== session.id) at = store.get().items.length
  })
  store.submit('/clear')
  const second = await online(await nth(service, 1))
  stop()
  await until(() => first.closed)
  expect(hello(second).session).toBe(store.get().header.session)
  expect(hello(second).session).not.toBe(session.id)
  expect(hello(second).process).not.toBe(hello(first).process)
  const items = await readAll(second)
  expect(items).toEqual(store.get().items.slice(at))
  expect(items.length).toBeGreaterThan(0)
})

it('after /resume into a local session the view ends its connection and says no hello; after /resume back out it attaches again', async () => {
  const local = await openSession({ home, cwd: work, local: true })
  await local.close()
  const plain = await openSession({ home, cwd: work })
  await plain.close()
  const service = await serve()
  const { store } = await makeStore(scripted([]).send)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const first = await attached(service, store)
  store.submit('/resume')
  store.pick((await waitFor(store, (s) => s.picker)) && local.id)
  await waitFor(store, (s) => s.header.session === local.id)
  await until(() => first.closed)
  await waitFor(store, (s) => !s.status.remote)
  await vi.advanceTimersByTimeAsync(3 * ATTACH_RETRY_MS)
  await sleep(50)
  expect(service.conns).toHaveLength(1)
  store.submit('/resume')
  store.pick((await waitFor(store, (s) => s.picker)) && plain.id)
  const back = await nth(service, 1)
  expect(hello(back).session).toBe(plain.id)
})

it('a view on a local session never connects', async () => {
  const service = await serve()
  const session = await openSession({ home, cwd: work, local: true })
  const { store } = await makeStore(scripted([]).send, { session })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  attach(store)
  await vi.advanceTimersByTimeAsync(3 * ATTACH_RETRY_MS)
  await sleep(50)
  expect(service.conns).toHaveLength(0)
})

it('a card /allow opened is shown on no device, and answered from none', async () => {
  const service = await serve()
  const contain = async (): Promise<Containment> => ({
    sandbox: { platform: 'bwrap' },
    turn: () => {
      throw new Error('no turn in this test')
    },
    remembered: () => ({ hosts: [], commands: [], writes: [], reads: [], folders: [] }),
    forget: async () => {},
    close: async () => {},
  })
  const { store } = await makeStore(scripted([]).send, { contain, mode: 'auto' })
  await waitFor(store, (s) => s.header.sandbox === 'on')
  const asked = {
    id: 'w',
    kind: 'write_outside',
    title: 'Write a file outside the project.',
    target: '/etc/x',
    sources: [],
    options: ['once', 'no'],
    later: { sources: () => [], now: () => 'same' },
  } as const
  expect(await store.asker.ask(asked, signal())).toBe('no')
  const conn = await attached(service, store, true)
  store.command('/allow')
  await waitFor(store, (s) => s.card)
  await sleep(250)
  expect(lastLive(conn)?.card).toBeNull()
  const [gone] = await command(conn, {
    type: 'answer',
    id: 'd:1',
    card: `${hello(conn).process}-${store.get().cardSeq}`,
    answer: 'once',
  })
  expect(gone).toEqual({ type: 'done', re: 'd:1', error: 'card_gone' })
  expect(store.get().card).not.toBeNull()
  store.answer('no')
  // As answered, for the record.
  const items = await readAll(conn)
  expect(items.find((i) => i.kind === 'card')).toMatchObject({ answer: 'no' })
})

it('an Auto line and the store’s own question go out as notices; that question is never a card from afar', async () => {
  const service = await serve()
  const contain = async (): Promise<Containment> => ({
    sandbox: { platform: 'bwrap' },
    turn: () => {
      throw new Error('no turn in this test')
    },
    remembered: () => ({ hosts: [], commands: [], writes: [], reads: [], folders: [] }),
    forget: async () => {},
    close: async () => {},
  })
  const { store } = await makeStore(scripted([]).send, { contain, mode: 'auto' })
  await waitFor(store, (s) => s.header.sandbox === 'on')
  const asked = {
    id: 'h',
    kind: 'network_host',
    title: 'Reach a.example:443',
    target: 'a.example:443',
    sources: [],
    options: ['once', 'always', 'no'],
  } as const
  expect(await store.asker.ask(asked, signal())).toBe('once')
  const conn = await attached(service, store, true)
  store.setMode('full', 'local')
  const confirm = await waitFor(store, (s) => s.card?.kind === 'confirm' && s.card)
  store.notice('info', 'after the question')
  await until(() =>
    of(conn, 'page').some((p) =>
      p.items.some((i) => i.kind === 'notice' && i.text === 'after the question'),
    ),
  )
  await sleep(250)
  expect(lastLive(conn)?.card).toBeNull()
  expect(of(conn, 'summary').every((s) => s.state === 'done' && !s.card)).toBe(true)
  const [gone] = await command(conn, {
    type: 'answer',
    id: 'd:1',
    card: `${hello(conn).process}-${store.get().cardSeq}`,
    answer: 'once',
  })
  expect(gone).toEqual({ type: 'done', re: 'd:1', error: 'card_gone' })
  expect(store.get().card?.kind).toBe('confirm')
  store.answer('no')
  await waitFor(store, (s) => !s.card)
  const items = await readAll(conn)
  expect(items).toContainEqual({
    kind: 'notice',
    tone: 'info',
    text: '✓ auto · reach a.example:443',
  })
  expect(items).toContainEqual({ kind: 'notice', tone: 'info', text: `${confirm.title}: no` })
  expect(items.some((i) => i.kind === 'card')).toBe(false)
  // As the service will send them.
  fromMachineSchema.parse({
    type: 'session.items',
    session: 's',
    process: hello(conn).process,
    from: 0,
    items,
    total: items.length,
  })
})
