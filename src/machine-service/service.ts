// The machine service: the one process that holds the machine's keys and its link to Polytrope. Sessions of
// approved folders attach to it over a Unix socket under Stellarator's home; an app's messages, opened by the
// link, are answered from those sessions, from the sessions on disk, or by starting one. Nothing a device
// sends changes a folder, a setting or a key, and the log holds events, ids, codes and numbers only.

import { randomBytes } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import {
  type FromMachine,
  type Item,
  MACHINE_COUNT_MAX,
  type MachineErrorCode,
  PROTOCOL_VERSION,
  type ProvenDevice,
  type SessionSummary,
  type ToMachine,
} from '../machines/index.js'
import { PolytropeError, polytropeServer } from '../polytrope/api.js'
import { credentialStore } from '../polytrope/credentials.js'
import { realOr } from '../safety/sandbox.js'
import { takeLock } from '../session/session.js'
import { IMAGE_TYPES } from '../tui/store.js'
import { stripInvisible } from '../tui/text.js'
import {
  approvedBy,
  holdsSelf,
  liveFolders,
  type MachineConfig,
  machineDir,
  readConfig,
} from './config.js'
import { keyStore } from './keys.js'
import { BACKOFF_MS, openLink } from './link.js'
import { pageItems } from './remote-view.js'
import type { ServedStart } from './served.js'
import { type MachineServer, machineServer } from './server.js'
import { type DiskSession, diskSessions, SESSIONS_MAX, savedItems } from './sessions.js'
import {
  ANSWERED_MAX,
  control,
  controlSchema,
  type FromSession,
  fromSessionSchema,
  type LinkState,
  type Live,
  lineStream,
  socketPath,
  type ToSession,
} from './socket.js'
import type { Log } from './trust.js'

/** How long a started session has to say hello. */
export const START_WAIT_MS = 30_000

/** Starts session processes for the service: Task 13 gives the real one, tests a stub. */
export interface Starter {
  modelAccess(): 'polytrope' | 'key' | 'none'
  shell(): 'read' | 'own'
  /** `failed` resolves with one line when the process ends before it attaches (a later one is ignored). */
  start(start: ServedStart): { failed: Promise<string> }
}

/** A service already answers on this home's socket. */
export class ServiceRunning extends Error {
  constructor() {
    super('The machine service is already running.')
  }
}

/** A path a Unix socket takes: macOS allows 104 bytes, Linux 108; this leaves room. */
const SOCKET_PATH_MAX = 100
const STATE_GAP_MS = 1000
const RING_GAP_MS = 1000
const DISK_READ_MS = 5000
const RETRY_AFTER_S = [1, 60] as const

/** One line of the service's log: `<ISO time> <event> k=v …`. Ids, codes and numbers only. */
export function logLine(
  event: string,
  fields: Record<string, string | number | boolean> = {},
): string {
  const rest = Object.entries(fields).map(([k, v]) => ` ${k}=${v}`)
  return `${new Date().toISOString()} ${event}${rest.join('')}`
}

type Hello = Extract<FromSession, { type: 'hello' }>
type Summary = Extract<FromSession, { type: 'summary' }>
type Page = Extract<FromSession, { type: 'page' }>
type DoneError = Extract<FromSession, { type: 'done' }>['error'] | 'gone'
type Line = ReturnType<typeof lineStream>

/** A device watching a session: how many items it has, and whether its pages are still being sent. */
interface Watch {
  device: string
  session: string
  at: number
  paging: boolean
  /** The open's id, for the first page. */
  re?: string
  gone: boolean
}
interface Attached {
  hello: Hello
  line: Line
  summary?: Summary
  live?: Live
  total: number
  watchers: Set<Watch>
  /** Reads asked of the session, by id, for the watch they page. */
  reads: Map<string, Watch>
  /** Commands sent to the session, by their socket id, waiting for its `done`. */
  pending: Map<string, (error: DoneError) => void>
}

// One socket question at a time in this process, and the homes it serves: a lock taken twice by one
// process is its own, so two services of one process are kept apart here.
let starting: Promise<unknown> = Promise.resolve()
const serving = new Set<string>()

/** A hello of another socket version: refused, not dropped. */
const otherHello = z.object({ type: z.literal('hello'), v: z.number() })
const firstLine = z.union([fromSessionSchema, controlSchema, otherHello])
type FirstLine = z.infer<typeof firstLine>

const error = (code: MachineErrorCode, re?: string, message?: string): FromMachine => ({
  type: 'error',
  ...(re !== undefined && { re }),
  code,
  ...(message !== undefined && { message }),
})

export async function runService(o: {
  home: string
  env: NodeJS.ProcessEnv
  version: string
  log: Log
  starter: Starter
  api?: MachineServer
}): Promise<{ done: Promise<void>; stop(): Promise<void> }> {
  const { home, log, starter } = o
  const path = socketPath(home)
  if (Buffer.byteLength(path) > SOCKET_PATH_MAX) {
    throw new Error(
      `The service's socket would be ${Buffer.byteLength(path)} bytes long, over ${SOCKET_PATH_MAX}: ` +
        'set STELLARATOR_HOME to a shorter folder.',
    )
  }
  let config: MachineConfig = readConfig(home)
  const server = polytropeServer(o.env)
  const credentials = credentialStore({ env: o.env, home })
  const token = async () => {
    const found = await credentials.read(server)
    if (found === 'unreadable') throw new Error('The keychain cannot be read now.')
    return found?.token
  }
  const api = o.api ?? machineServer({ server, token })
  const keys = keyStore({ home, server, env: o.env })
  const own = await keys.load().catch(() => undefined)
  const system = own?.system ?? (process.platform === 'darwin' ? 'macos' : 'linux')
  const since = Date.now()

  // ---- the socket, under the service lock

  const lock = join(machineDir(home), 'service.lock')
  const listening = starting.then(async (): Promise<Server> => {
    if (serving.has(path)) throw new ServiceRunning()
    try {
      await takeLock(lock, 'service', home)
    } catch (e) {
      // A live process holds it: a service runs, or is starting. A file system error is itself.
      if ((e as NodeJS.ErrnoException).code !== undefined) throw e
      throw new ServiceRunning()
    }
    serving.add(path)
    try {
      if ((await control(home, 'status')) !== undefined) throw new ServiceRunning()
      await rm(path, { force: true })
      const listener = createServer((socket) => accept(socket))
      await new Promise<void>((done, fail) => {
        listener.once('error', fail)
        listener.listen(path, () => {
          listener.off('error', fail)
          done()
        })
      })
      chmodSync(path, 0o600)
      return listener
    } catch (e) {
      serving.delete(path)
      await rm(lock, { force: true })
      throw e
    }
  })
  starting = listening.catch(() => {})
  const listener = await listening
  log('start', { pid: process.pid })

  // ---- state

  const attached = new Map<string, Attached>()
  /** Each open channel's watches, by session. */
  const channels = new Map<string, Map<string, Watch>>()
  /** Channels that read the machine, and so are sent its state. */
  const readers = new Set<string>()
  /** Each device's answered commands, oldest first, for the service's life. */
  const answered = new Map<string, Map<string, Promise<FromMachine>>>()
  /** Starts waiting for their hello, by ticket. */
  const tickets = new Map<string, (session: string) => void>()
  let linkState: LinkState = 'connecting'
  let name = own?.name ?? ''
  let stopping: Promise<void> | undefined
  let reads = 0
  let finish = () => {}
  const done = new Promise<void>((r) => {
    finish = r
  })

  const approved = () => liveFolders(config).map((f) => f.path)
  const allowed = (cwd: string) =>
    approvedBy(cwd, approved()) !== undefined && !holdsSelf(realOr(resolve(cwd)))

  let disk: { at: number; rows: Promise<DiskSession[]> } | undefined
  const diskRows = (fresh = false) => {
    if (fresh || !disk || Date.now() - disk.at >= DISK_READ_MS) {
      disk = {
        at: Date.now(),
        rows: diskSessions({ home, folders: approved() }).catch(() => []),
      }
    }
    return disk.rows
  }

  // ---- the link

  const send = (device: string, message: FromMachine, key?: string) =>
    stopping ? Promise.resolve(false) : link.send(device, message, key)

  const link = openLink({
    api,
    keys,
    log,
    token,
    onMessage: (from, message) => heard(from, message),
    onBad: (from, id) => {
      log('refused', { code: 'bad_request' })
      void send(from.id, error('bad_request', id))
    },
    onChannel: (device, open) => {
      log('channel', { device, open })
      if (open) channels.set(device, new Map())
      else leaveChannel(device)
    },
    onState: (state, now) => {
      const was = linkState
      linkState = state
      if (state !== was) log('link', { state })
      if (now !== undefined && now !== name) {
        name = now
        pushState()
      }
      if ((state === 'online') !== (was === 'online')) {
        for (const a of attached.values()) a.line.send({ type: 'reach', on: state === 'online' })
        if (state === 'online') {
          rung = undefined
          ringBackoff = BACKOFF_MS[0]
          ring()
        }
      }
    },
  })

  // ---- the machine's state, to every channel that read it

  const summaryOf = (a: Attached, rows: DiskSession[]): SessionSummary => {
    const s = a.summary
    return {
      id: a.hello.session,
      folder: a.hello.cwd,
      title: rows.find((r) => r.id === a.hello.session)?.title ?? s?.title ?? '',
      state: s?.state ?? 'done',
      at: s?.at ?? since,
      ...(s?.startedAt !== undefined && { startedAt: s.startedAt }),
      ...(s?.costUsd !== undefined && { costUsd: s.costUsd }),
      ...(s?.card && { card: s.card }),
    }
  }
  const stateOf = async (re?: string): Promise<FromMachine> => {
    const rows = await diskRows()
    const sessions = [...attached.values()].map((a) => summaryOf(a, rows))
    for (const r of rows) {
      if (attached.has(r.id) || r.held) continue
      sessions.push({ id: r.id, folder: r.cwd, title: r.title, state: r.state, at: r.at })
    }
    return {
      type: 'machine.state',
      ...(re !== undefined && { re }),
      protocol: PROTOCOL_VERSION,
      version: o.version,
      name,
      system,
      remember: false,
      modelAccess: starter.modelAccess(),
      folders: liveFolders(config),
      sessions: sessions.slice(0, SESSIONS_MAX),
    }
  }
  let stateTimer: ReturnType<typeof setTimeout> | undefined
  let stateAt = Number.NEGATIVE_INFINITY
  /** The state to every reader, at most once a second, the newest waiting. */
  const pushState = () => {
    if (stateTimer || readers.size === 0 || stopping) return
    stateTimer = setTimeout(
      async () => {
        stateAt = Date.now()
        const state = await stateOf()
        stateTimer = undefined
        for (const r of readers) void send(r, state, 'state')
      },
      Math.max(0, stateAt + STATE_GAP_MS - Date.now()),
    )
  }

  // ---- the doorbell

  const counts = () => {
    let running = 0
    let waiting = 0
    for (const a of attached.values()) {
      if (a.summary?.state === 'running') running++
      else if (a.summary?.state === 'waiting') waiting++
    }
    return {
      running: Math.min(running, MACHINE_COUNT_MAX),
      waiting: Math.min(waiting, MACHINE_COUNT_MAX),
    }
  }
  /** The numbers the server last took; undefined when they must go again. */
  let rung: string | undefined
  let ringing = false
  let ringAt = Number.NEGATIVE_INFINITY
  let ringTimer: ReturnType<typeof setTimeout> | undefined
  /** The wait after a failed ring: 1 s doubling to 60 s, back to 1 s on success or going online. */
  let ringBackoff: number = BACKOFF_MS[0]
  const ring = () => {
    if (ringing || ringTimer || stopping || linkState !== 'online') return
    if (JSON.stringify(counts()) === rung) return
    const wait = ringAt + RING_GAP_MS - Date.now()
    if (wait > 0) {
      ringTimer = setTimeout(() => {
        ringTimer = undefined
        ring()
      }, wait)
      return
    }
    void ringNow()
  }
  const ringNow = async () => {
    ringing = true
    ringAt = Date.now()
    const now = counts()
    let wait = 0
    try {
      await api.ring(now)
      rung = JSON.stringify(now)
      ringBackoff = BACKOFF_MS[0]
    } catch (e) {
      if (e instanceof PolytropeError && e.status === 429) {
        const [least, most] = RETRY_AFTER_S
        const seconds = Math.min(Math.max(e.retryAfterS ?? most, least), most)
        log('limited', { seconds })
        wait = seconds * 1000
      } else {
        wait = ringBackoff
        ringBackoff = Math.min(ringBackoff * 2, BACKOFF_MS[1])
      }
    }
    if (wait > 0) {
      ringTimer = setTimeout(() => {
        ringTimer = undefined
        ringing = false
        rung = undefined
        ring()
      }, wait)
      return
    }
    ringing = false
    ring()
  }

  // ---- watching a session

  const sendLive = (a: Attached, w: Watch) => {
    if (!a.live) return
    const live: FromMachine = {
      type: 'session.live',
      session: a.hello.session,
      process: a.hello.process,
      ...a.live,
    }
    void send(w.device, live, `live:${a.hello.session}`)
  }
  const readFor = (a: Attached, w: Watch, from: number) => {
    w.paging = true
    const id = `r${++reads}`
    a.reads.set(id, w)
    a.line.send({ type: 'read', id, from })
  }
  /** A page a watcher asked for: sent, and once posted the next asked for, or the live state after the last. */
  const paged = (a: Attached, w: Watch, page: Page) => {
    if (w.gone) return
    if (w.re !== undefined && page.from > page.total) return readFor(a, w, 0)
    const message: FromMachine = {
      type: 'session.items',
      ...(w.re !== undefined && { re: w.re }),
      session: a.hello.session,
      process: a.hello.process,
      from: page.from,
      items: page.items,
      total: page.total,
    }
    w.re = undefined
    w.at = page.from + page.items.length
    void send(w.device, message).then((posted) => {
      if (!posted || w.gone) return
      if (page.items.length > 0 && w.at < a.total) return readFor(a, w, w.at)
      w.paging = false
      sendLive(a, w)
    })
  }
  /** Items the session appended: to a watcher whose pages are done, from the item it has. */
  const appended = (a: Attached, w: Watch, page: Page) => {
    const end = page.from + page.items.length
    if (end <= w.at) return
    if (page.from > w.at) return readFor(a, w, w.at)
    const items = page.items.slice(w.at - page.from)
    const message: FromMachine = {
      type: 'session.items',
      session: a.hello.session,
      process: a.hello.process,
      from: w.at,
      items,
      total: page.total,
    }
    w.at = end
    void send(w.device, message)
  }
  const unwatch = (w: Watch) => {
    w.gone = true
    if (channels.get(w.device)?.get(w.session) === w) channels.get(w.device)?.delete(w.session)
    const a = attached.get(w.session)
    if (!a?.watchers.delete(w)) return
    if (a.watchers.size === 0) a.line.send({ type: 'watch', on: false })
  }
  const leaveChannel = (device: string) => {
    readers.delete(device)
    for (const w of [...(channels.get(device)?.values() ?? [])]) unwatch(w)
    channels.delete(device)
  }

  /** A session on disk, read only: its replay in pages, each posted before the next, and no live state. */
  const pageSaved = async (w: Watch, saved: { process: string; items: Item[] }, from: number) => {
    const total = saved.items.length
    let at = from <= total ? from : 0
    do {
      const items = pageItems(at, total, (n) => saved.items[n] as Item)
      const posted = await send(w.device, {
        type: 'session.items',
        ...(w.re !== undefined && { re: w.re }),
        session: w.session,
        process: saved.process,
        from: at,
        items,
        total,
      })
      w.re = undefined
      if (!posted || w.gone || items.length === 0) break
      at += items.length
    } while (at < total)
    if (channels.get(w.device)?.get(w.session) === w) channels.get(w.device)?.delete(w.session)
  }

  const open = async (device: string, m: Extract<ToMachine, { type: 'session.open' }>) => {
    const watches = channels.get(device)
    if (!watches) return
    const before = watches.get(m.session)
    if (before) unwatch(before)
    const w: Watch = { device, session: m.session, at: 0, paging: true, re: m.id, gone: false }
    const a = attached.get(m.session)
    if (a) {
      watches.set(m.session, w)
      a.watchers.add(w)
      if (a.watchers.size === 1) a.line.send({ type: 'watch', on: true })
      return readFor(a, w, m.process === a.hello.process ? m.from : 0)
    }
    const row = (await diskRows()).find((r) => r.id === m.session && !r.held)
    const saved =
      row && (await savedItems({ home, cwd: row.cwd, id: row.id }).catch(() => undefined))
    if (!saved || channels.get(device) !== watches)
      return answer(device, error('unknown_session', m.id))
    watches.set(m.session, w)
    void pageSaved(w, saved, m.process === saved.process ? m.from : 0)
  }

  // ---- commands from afar, each answered once per id

  const answer = (device: string, message: FromMachine) => {
    if (message.type === 'error') log('refused', { code: message.code })
    void send(device, message)
  }
  const once = (device: string, id: string, run: () => Promise<FromMachine>) => {
    let list = answered.get(device)
    if (!list) {
      list = new Map()
      answered.set(device, list)
    }
    let reply = list.get(id)
    if (!reply) {
      reply = run().catch(() => error('failed', id))
      list.set(id, reply)
      if (list.size > ANSWERED_MAX) list.delete(list.keys().next().value as string)
      void reply.then((m) => answer(device, m))
    } else void reply.then((m) => void send(device, m))
  }

  /** A command to an attached session, its socket id `<device id>:<command id>`. */
  const toSession = (
    device: string,
    m: { id: string; session: string },
    line: (id: string) => ToSession,
  ): Promise<FromMachine> => {
    const a = attached.get(m.session)
    if (!a) return Promise.resolve(error('not_reachable', m.id))
    const id = `${device}:${m.id}`
    return new Promise<DoneError>((done) => {
      // A connection that ends first answers it `gone` (detach).
      a.pending.set(id, done)
      a.line.send(line(id))
    }).then((e) =>
      e === 'gone'
        ? error('not_reachable', m.id)
        : e
          ? error(e, m.id)
          : { type: 'ok' as const, re: m.id },
    )
  }

  const pictures = Object.values(IMAGE_TYPES)
  const badPictures = (images?: { mediaType: string }[]) =>
    images?.some((i) => !pictures.includes(i.mediaType)) ?? false

  /** Starts a session process and waits for its hello, START_WAIT_MS at most. */
  const startOne = (start: Omit<ServedStart, 'ticket'>, re: string): Promise<FromMachine> => {
    const ticket = randomBytes(16).toString('hex')
    return new Promise<FromMachine>((done) => {
      let over = false
      const end = (m: FromMachine) => {
        if (over) return
        over = true
        clearTimeout(timer)
        tickets.delete(ticket)
        if (m.type === 'error') log('session', { state: 'failed', code: m.code })
        else if (m.type === 'ok') log('session', { id: m.session ?? '', state: 'started' })
        done(m)
      }
      const timer = setTimeout(() => end(error('failed', re)), START_WAIT_MS)
      tickets.set(ticket, (session) => end({ type: 'ok', re, session }))
      try {
        starter
          .start({ ticket, ...start })
          .failed.then((line) => end(error('failed', re, line)))
          .catch(() => end(error('failed', re)))
      } catch {
        end(error('failed', re))
      }
    })
  }

  const heard = (from: ProvenDevice, m: ToMachine) => {
    if (stopping) return
    const device = from.id
    switch (m.type) {
      case 'machine.read':
        if (m.protocol > PROTOCOL_VERSION) return answer(device, error('too_new', m.id))
        if (!channels.has(device)) return
        readers.add(device)
        void stateOf(m.id).then((state) => send(device, state))
        return
      case 'session.open':
        void open(device, m)
        return
      case 'session.close': {
        const w = channels.get(device)?.get(m.session)
        if (w) unwatch(w)
        return answer(device, { type: 'ok', re: m.id })
      }
      case 'session.start':
        return once(device, m.id, async () => {
          if (badPictures(m.images)) return error('bad_request', m.id)
          // A ! command runs only as typed at the terminal: refused before any process starts, as a send is.
          if (stripInvisible(m.text).text.startsWith('!')) return error('bad_request', m.id)
          if (!liveFolders(config).some((f) => f.path === m.folder))
            return error('unknown_folder', m.id)
          if (starter.modelAccess() === 'none') return error('no_model_access', m.id)
          return startOne(
            {
              cwd: m.folder,
              text: m.text,
              ...(m.images && { images: m.images }),
              ...(m.model !== undefined && { model: m.model }),
              ...(m.effort !== undefined && { effort: m.effort }),
              ...(m.plan !== undefined && { plan: m.plan }),
              from: from.name,
            },
            m.id,
          )
        })
      case 'session.continue':
        return once(device, m.id, async () => {
          if (attached.has(m.session)) return { type: 'ok', re: m.id, session: m.session }
          const row = (await diskRows(true)).find((r) => r.id === m.session)
          if (attached.has(m.session)) return { type: 'ok', re: m.id, session: m.session }
          if (!row) return error('unknown_session', m.id)
          if (row.held) return error('in_use', m.id)
          if (starter.modelAccess() === 'none') return error('no_model_access', m.id)
          return startOne({ cwd: row.cwd, resume: row.id }, m.id)
        })
      case 'session.send':
        return once(device, m.id, async () => {
          if (badPictures(m.images)) return error('bad_request', m.id)
          return toSession(device, m, (id) => ({
            type: 'send',
            id,
            from: from.name,
            text: m.text,
            ...(m.images && { images: m.images }),
          }))
        })
      case 'card.answer':
        return once(device, m.id, async () => {
          // "Always" is never offered from afar: it widens what the machine does unasked from then on.
          if (m.answer === 'always') return error('bad_request', m.id)
          return toSession(device, m, (id) => ({
            type: 'answer',
            id,
            card: m.card,
            answer: m.answer,
            ...(m.note !== undefined && { note: m.note }),
          }))
        })
      case 'session.interrupt':
        return once(device, m.id, () => toSession(device, m, (id) => ({ type: 'interrupt', id })))
      case 'jobs.stop':
        return once(device, m.id, () => toSession(device, m, (id) => ({ type: 'stopJobs', id })))
    }
  }

  // ---- sessions on the socket

  const detach = (a: Attached) => {
    if (attached.get(a.hello.session) !== a) return
    attached.delete(a.hello.session)
    for (const w of [...a.watchers]) {
      unwatch(w)
      void send(w.device, { type: 'error', session: a.hello.session, code: 'not_reachable' })
    }
    for (const done of a.pending.values()) done('gone')
    a.pending.clear()
    log('session', { id: a.hello.session, state: 'detached' })
    pushState()
    ring()
  }

  const fromSession = (a: Attached, m: FromSession) => {
    if (attached.get(a.hello.session) !== a) return
    if (m.type === 'summary') {
      a.summary = m
      pushState()
      ring()
    } else if (m.type === 'live') {
      a.live = m.live
      for (const w of a.watchers) if (!w.paging) sendLive(a, w)
    } else if (m.type === 'page') {
      a.total = Math.max(a.total, m.total)
      if (m.re !== undefined) {
        const w = a.reads.get(m.re)
        a.reads.delete(m.re)
        if (w) paged(a, w, m)
      } else for (const w of a.watchers) if (!w.paging) appended(a, w, m)
    } else if (m.type === 'done') {
      const done = a.pending.get(m.re)
      a.pending.delete(m.re)
      done?.(m.error)
    }
  }

  const hello = (socket: Socket, line: Line, h: Hello): Attached | undefined => {
    if (!allowed(h.cwd)) {
      log('refused', { code: 'folder' })
      line.send({ type: 'refused', reason: 'folder' })
      line.close()
      return undefined
    }
    const before = attached.get(h.session)
    if (before) {
      detach(before)
      before.line.close()
    }
    const a: Attached = {
      hello: h,
      line,
      total: 0,
      watchers: new Set(),
      reads: new Map(),
      pending: new Map(),
    }
    attached.set(h.session, a)
    socket.on('close', () => detach(a))
    line.send({ type: 'attached', online: linkState === 'online' })
    log('session', { id: h.session, state: 'attached' })
    if (h.ticket !== undefined) tickets.get(h.ticket)?.(h.session)
    pushState()
    ring()
    return a
  }

  const status = () => ({
    type: 'status' as const,
    pid: process.pid,
    version: o.version,
    since,
    link: link.state(),
    ...(name && { name }),
    modelAccess: starter.modelAccess(),
    shell: starter.shell(),
    sessions: attached.size,
    apps: channels.size,
  })

  const reload = () => {
    try {
      config = readConfig(home)
    } catch {
      // A settings file that cannot be read approves nothing.
      config = { folders: [] }
      log('refused', { code: 'config' })
    }
    disk = undefined
    for (const a of [...attached.values()]) {
      if (allowed(a.hello.cwd)) continue
      if (a.hello.served) a.line.send({ type: 'leave' })
      detach(a)
      a.line.close()
    }
    link.reload()
    pushState()
  }

  const sockets = new Set<Socket>()
  function accept(socket: Socket) {
    let me: Attached | undefined
    let first = true
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    const line = lineStream(
      socket,
      firstLine as z.ZodType<FirstLine>,
      (m) => {
        if (stopping) return
        const wasFirst = first
        first = false
        if (me) {
          if (m.type !== 'hello' && 'type' in m) fromSession(me, m as FromSession)
          return
        }
        if (!wasFirst) return
        if (m.type === 'status') line.send(status())
        else if (m.type === 'reload') {
          reload()
          line.send({ type: 'ok' })
        } else if (m.type === 'stop') {
          line.send({ type: 'ok' })
          void stop()
        } else if (m.type === 'hello' && 'session' in m) me = hello(socket, line, m)
        else if (m.type === 'hello') {
          log('refused', { code: 'version' })
          line.send({ type: 'refused', reason: 'version' })
          line.close()
        } else socket.destroy()
      },
      () => {},
    )
  }

  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      clearTimeout(stateTimer)
      clearTimeout(ringTimer)
      for (const a of attached.values()) if (a.hello.served) a.line.send({ type: 'leave' })
      await link.close()
      // Each connection ends once what was written to it has gone, so a leave is never cut off.
      const closed = new Promise<void>((r) => listener.close(() => r()))
      for (const socket of sockets) socket.end(() => socket.destroy())
      await closed
      await rm(path, { force: true })
      serving.delete(path)
      await rm(lock, { force: true })
      log('stop', { pid: process.pid })
      finish()
    })()
    return stopping
  }

  return { done, stop }
}
