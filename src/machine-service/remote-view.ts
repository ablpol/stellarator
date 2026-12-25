// The remote view: a second view on a session's Store, over the service's socket. It sends the
// session's items and live state as the protocol has them, and takes back what a person may do in a
// session from afar: a message, a card's answer, an interrupt, a job stop. Every string it sends has
// passed the store's mask; nothing it is told changes a folder, a setting or the mode.

import { randomBytes } from 'node:crypto'
import { createConnection, type Socket } from 'node:net'
import {
  type Answer,
  type Card,
  STREAM_FRAMES_PER_SECOND,
  type Item as WireItem,
} from '../machines/index.js'
import { autoText } from '../safety/ask.js'
import { firstLine } from '../tools/shell.js'
import type { CardRequest, Item, State, Store } from '../tui/store.js'
import {
  ANSWERED_MAX,
  ATTACH_RETRY_MS,
  CUT_MAX_CHARS,
  type FromSession,
  type Live,
  lineStream,
  PAGE_MAX_BYTES,
  PAGE_MAX_ITEMS,
  SOCKET_VERSION,
  STREAMING_MAX_CHARS,
  socketPath,
  type ToSession,
  toSessionSchema,
} from './socket.js'

const LIVE_MS = 1000 / STREAM_FRAMES_PER_SECOND
const SUMMARY_MS = 1000
/** Room left in a page for the line's own fields. */
const PAGE_ROOM = PAGE_MAX_BYTES - 1024
const TOO_LONG = '[Too long to show here: answer it at the machine]'
const AT_MACHINE = '[It names Stellarator: answer it at the machine]'
const ITEM_TOO_LONG = '[Too long to show here: see it at the machine]'

type Done = Extract<FromSession, { type: 'done' }>
type DoneError = Done['error']

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff

/** Where the last `max` characters of `text` start, a character being a code point, and how many there are. */
function tailOf(text: string, max: number): { at: number; n: number } {
  let at = text.length
  let n = 0
  while (at > 0 && n < max) {
    at -= at > 1 && isLow(text.charCodeAt(at - 1)) && isHigh(text.charCodeAt(at - 2)) ? 2 : 1
    n++
  }
  return { at, n }
}

/** How many characters (code points) `text` holds. */
function charsOf(text: string): number {
  let pairs = 0
  for (let i = 0; i < text.length - 1; i++) {
    if (isHigh(text.charCodeAt(i)) && isLow(text.charCodeAt(i + 1))) {
      pairs++
      i++
    }
  }
  return text.length - pairs
}

const thousands = (n: number) => n.toLocaleString('en-US')

/** `text` cut to its last CUT_MAX_CHARS characters, under a first line saying so; as it was when it fits. */
function cut(text: string): string {
  if (text.length <= CUT_MAX_CHARS) return text
  const { at, n } = tailOf(text, CUT_MAX_CHARS)
  if (at === 0) return text
  const total = n + charsOf(text.slice(0, at))
  return `[Cut for remote view: ${thousands(n)} of ${thousands(total)} characters]\n${text.slice(at)}`
}

/** Every string in `value` cut; a diff line whose text was cut loses its marks, which pointed into it. */
function cutAll(value: unknown): unknown {
  if (typeof value === 'string') return cut(value)
  if (Array.isArray(value)) return value.map(cutAll)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = cutAll(v)
    if ('marks' in out && out.text !== (value as { text?: unknown }).text) delete out.marks
    return out
  }
  return value
}

/** `item` as it fits a page: one larger has its long strings cut, and one still larger a notice in its place. */
function fitted(item: WireItem): { item: WireItem; bytes: number } {
  let bytes = Buffer.byteLength(JSON.stringify(item))
  if (bytes > PAGE_ROOM) {
    item = cutAll(item) as WireItem
    bytes = Buffer.byteLength(JSON.stringify(item))
  }
  // Still over a page (a diff of many long lines): its place is kept, its content is not sent.
  if (bytes > PAGE_ROOM) {
    item = { kind: 'notice', tone: 'info', text: ITEM_TOO_LONG }
    bytes = Buffer.byteLength(JSON.stringify(item))
  }
  return { item, bytes }
}

/** Items `itemAt(from)` on, in order, until `total`, PAGE_MAX_ITEMS or PAGE_ROOM: at least one while any is left. */
export function pageItems(
  from: number,
  total: number,
  itemAt: (n: number) => WireItem,
): WireItem[] {
  const items: WireItem[] = []
  let bytes = 0
  for (let n = from; n < total && items.length < PAGE_MAX_ITEMS; n++) {
    const one = fitted(itemAt(n))
    if (items.length > 0 && bytes + one.bytes > PAGE_ROOM) break
    items.push(one.item)
    bytes += one.bytes + 1
  }
  return items
}

/** Every string in `value` through `mask`. */
export function maskAll<T>(value: T, mask: (text: string) => string): T {
  if (typeof value === 'string') return mask(value) as T
  if (Array.isArray(value)) return value.map((v) => maskAll(v, mask)) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = maskAll(v, mask)
    return out as T
  }
  return value
}

/**
 * A card as a device sees it: never with "always", which is changed only at this terminal, and with only "no"
 * when nothing else is left, when its command or target would have to be cut, since a card answered from
 * afar must show the exact command, or when its command names Stellarator, which only this terminal allows.
 */
function wireCard(card: CardRequest & { kind: Card['kind'] }, id: string): Card {
  const long = [card.command, card.target].some((s) => s !== undefined && cut(s) !== s)
  const options = card.options.filter((a) => a !== 'always')
  return {
    id,
    kind: card.kind,
    title: long
      ? `${card.title} ${TOO_LONG}`
      : card.atMachine
        ? `${card.title} ${AT_MACHINE}`
        : card.title,
    ...(card.command !== undefined && { command: cut(card.command) }),
    ...(card.target !== undefined && { target: cut(card.target) }),
    ...(card.details && { details: card.details.map(cut) }),
    sources: [...card.sources],
    options: long || card.atMachine || !options.includes('once') ? ['no'] : options,
  }
}

/** A card a device may see: not the store's own question. */
const shownCard = (card: CardRequest): (CardRequest & { kind: Card['kind'] }) | null =>
  card.kind !== 'confirm' ? (card as CardRequest & { kind: Card['kind'] }) : null
/** One it may answer too: not one that /allow opened, which only a key here answers. */
const remoteCard = (card: CardRequest | null): (CardRequest & { kind: Card['kind'] }) | null =>
  card && card.kind !== 'confirm' && card.permit === undefined ? shownCard(card) : null

/** An item as the protocol has it; undefined for one a view keeps to itself (`expanded`). */
export function wireItem(item: Item): WireItem | undefined {
  if (item.kind === 'expanded') return undefined
  if (item.kind === 'auto') {
    return { kind: 'notice', tone: item.ok ? 'info' : 'warn', text: autoText(item) }
  }
  if (item.kind === 'card') {
    const card = shownCard(item.request)
    if (!card) {
      const said = item.answer === 'no' ? 'no' : 'yes'
      return { kind: 'notice', tone: 'info', text: `${item.request.title}: ${said}` }
    }
    return {
      kind: 'card',
      request: wireCard(card, card.id),
      answer: item.answer,
      ...(item.note !== undefined && { note: item.note }),
    }
  }
  return item
}

export function attachRemote(
  store: Store,
  o: {
    home: string
    cwd: string
    version: string
    served: boolean
    ticket?: string
    connect?: (path: string) => Socket
    now?: () => number
    onLeave?: () => void
  },
): { close(): void } {
  const now = o.now ?? (() => Date.now())
  const connect = o.connect ?? ((path: string) => createConnection(path))
  const newProcess = () => randomBytes(8).toString('hex')
  const mask = <T>(value: T): T => maskAll(value, (text) => store.mask(text))

  /** This session of the store, as the service knows it: a new one gets a new process and new numbers. */
  let session = store.get().header.session
  let proc = newProcess()
  /** The positions in `state.items` of the items shown, from the one the session began at. */
  let shown: number[] = []
  let scanned = 0
  /** The position of the session's first message, whose first line is its title. */
  let titleAt = -1

  let link: { socket: Socket; send(message: unknown): boolean } | null = null
  let attached = false
  let watching = false
  /** How many items a watcher has been sent. */
  let pushed = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  let closed = false
  /** The commands answered, by id, oldest first: one sent again is answered the same and not done again. */
  const answered = new Map<string, Promise<Done>>()

  const send = (message: FromSession) => link?.send(mask(message))

  /** Calls `fire` at most once every `ms`; a call within it fires once at its end, with what is then. */
  const throttle = (ms: number, fire: () => void) => {
    let last = Number.NEGATIVE_INFINITY
    let timer: ReturnType<typeof setTimeout> | undefined
    const go = () => {
      timer = undefined
      last = now()
      fire()
    }
    return {
      poke() {
        if (timer) return
        const wait = last + ms - now()
        if (wait <= 0) go()
        else timer = setTimeout(go, wait)
      },
      stop() {
        clearTimeout(timer)
        timer = undefined
        last = Number.NEGATIVE_INFINITY
      },
    }
  }

  // The summary: what the list of sessions shows.
  let busySince: number | undefined
  let summaryKey = ''
  let summaryAt = now()
  let summarySent = ''
  const summaryOf = (s: State) => {
    const card = remoteCard(s.card)
    const first = s.items[titleAt]
    return {
      // Masked before it is cut; only its start is read, so a long message costs nothing here.
      title:
        first?.kind === 'user'
          ? firstLine(store.mask(first.text.trimStart().slice(0, 1000)), 120)
          : '',
      state: card ? 'waiting' : s.busy ? 'running' : 'done',
      ...(s.busy && busySince !== undefined && { startedAt: busySince }),
      costUsd: s.status.costUsd,
      ...(card && { card: { id: `${proc}-${s.cardSeq}`, title: card.title } }),
    } as const
  }
  const summary = throttle(SUMMARY_MS, () => {
    if (!attached || summarySent === summaryKey) return
    summarySent = summaryKey
    send({ type: 'summary', ...summaryOf(store.get()), at: summaryAt })
  })

  // The live state, while watched.
  let liveSent = ''
  const liveOf = (s: State): Live => {
    const card = remoteCard(s.card)
    const streaming = store.mask(s.streaming)
    return {
      busy: s.busy,
      streaming: streaming.slice(tailOf(streaming, STREAMING_MAX_CHARS).at),
      ...(s.streamBlock !== undefined && { streamBlock: s.streamBlock }),
      running: s.running && {
        callId: s.running.callId,
        name: s.running.name,
        summary: s.running.summary,
        startedAt: s.running.startedAt,
      },
      thinking: s.thinking,
      waiting: s.waiting && {
        reason: s.waiting.reason,
        until: s.waiting.until,
        attempt: s.waiting.attempt,
      },
      card: card && wireCard(mask(card), `${proc}-${s.cardSeq}`),
      queue: s.queue.map((q) => ({
        text: cut(store.mask(q.text)),
        steer: q.steer,
        images: q.images?.length ?? 0,
      })),
      status: {
        model: s.status.model,
        contextPct: s.status.contextPct,
        costUsd: s.status.costUsd,
        ...(s.status.effort !== undefined && { effort: s.status.effort }),
        ...(s.status.plan !== undefined && { plan: s.status.plan }),
        ...(s.status.jobs !== undefined && { jobs: s.status.jobs }),
      },
    }
  }
  const live = throttle(LIVE_MS, () => {
    if (!attached || !watching) return
    const next = liveOf(store.get())
    const json = JSON.stringify(next)
    if (json === liveSent) return
    liveSent = json
    send({ type: 'live', live: next })
  })

  /** Item `n` as sent, masked first. */
  const wireAt = (n: number) =>
    wireItem(mask(store.get().items[shown[n] as number] as Item)) as WireItem
  const pageOf = (from: number, re?: string): Extract<FromSession, { type: 'page' }> => ({
    type: 'page',
    ...(re !== undefined && { re }),
    from,
    items: pageItems(from, shown.length, wireAt),
    total: shown.length,
  })

  const answer = async (m: Extract<ToSession, { type: 'answer' }>): Promise<DoneError> => {
    const at = m.card.lastIndexOf('-')
    const n = Number(m.card.slice(at + 1))
    const s = store.get()
    const card = remoteCard(s.card)
    if (at < 0 || m.card.slice(0, at) !== proc || !card || n !== s.cardSeq) return 'card_gone'
    // Only what the device was offered: never "always", and only "no" on a card it could not show whole.
    const offered: Answer[] = wireCard(mask(card), m.card).options
    if (!offered.includes(m.answer)) return 'bad_request'
    return store.answerRemote(n, m.answer, m.note) ? undefined : 'card_gone'
  }
  const run = async (
    m: Extract<ToSession, { type: 'send' | 'answer' | 'interrupt' | 'stopJobs' }>,
  ): Promise<DoneError> => {
    if (m.type === 'send')
      return store.submitRemote(m.from, m.text, m.images) ? undefined : 'bad_request'
    if (m.type === 'answer') return answer(m)
    if (m.type === 'interrupt') store.interrupt()
    else await store.stopJobs()
    return undefined
  }
  const command = (m: Parameters<typeof run>[0]) => {
    let done = answered.get(m.id)
    if (!done) {
      done = run(m).then(
        (error): Done => ({ type: 'done', re: m.id, ...(error && { error }) }),
        (): Done => ({ type: 'done', re: m.id, error: 'failed' }),
      )
      answered.set(m.id, done)
      if (answered.size > ANSWERED_MAX) answered.delete(answered.keys().next().value as string)
    }
    void done.then(send)
  }

  const heard = (m: ToSession) => {
    if (m.type === 'attached') {
      attached = true
      store.reachable(m.online)
      summarySent = ''
      summary.stop()
      summary.poke()
      return
    }
    if (m.type === 'refused') return lost()
    if (!attached) return
    if (m.type === 'reach') store.reachable(m.on)
    else if (m.type === 'watch') {
      watching = m.on
      pushed = shown.length
      liveSent = ''
      live.stop()
      if (watching) live.poke()
    } else if (m.type === 'read') send(pageOf(m.from, m.id))
    else if (m.type === 'leave') o.onLeave?.()
    else command(m)
  }

  /** Ends the connection, if any, and what it carried. */
  const drop = () => {
    const was = link
    link = null
    attached = false
    watching = false
    live.stop()
    summary.stop()
    was?.socket.destroy()
    store.reachable(false)
  }
  /** The connection ended or was refused: the next try in ATTACH_RETRY_MS. */
  const lost = () => {
    drop()
    if (closed) return
    retry = setTimeout(() => {
      retry = undefined
      open()
    }, ATTACH_RETRY_MS)
  }
  const open = () => {
    if (closed || link || store.get().header.local) return
    const socket = connect(socketPath(o.home))
    const line = lineStream(
      socket,
      toSessionSchema,
      (m) => {
        if (link?.socket === socket) heard(m)
      },
      () => {},
    )
    link = { socket, send: line.send }
    socket.on('error', () => {})
    socket.on('connect', () => {
      if (link?.socket !== socket) return
      send({
        type: 'hello',
        v: SOCKET_VERSION,
        session,
        cwd: o.cwd,
        process: proc,
        pid: process.pid,
        served: o.served,
        version: o.version,
        ...(o.ticket !== undefined && { ticket: o.ticket }),
      })
    })
    socket.on('close', () => {
      if (link?.socket === socket) lost()
    })
  }
  /** Says hello again from scratch: a new session, or one that is no longer local. */
  const again = () => {
    clearTimeout(retry)
    retry = undefined
    if (link) drop()
    open()
  }

  const onChange = () => {
    if (closed) return
    const s = store.get()
    if (s.header.session !== session) {
      session = s.header.session
      proc = newProcess()
      shown = []
      scanned = s.items.length
      titleAt = -1
      again()
    }
    for (; scanned < s.items.length; scanned++) {
      const item = s.items[scanned] as Item
      if (item.kind === 'expanded') continue
      if (titleAt < 0 && item.kind === 'user') titleAt = scanned
      shown.push(scanned)
    }
    if (!s.busy) busySince = undefined
    else busySince ??= now()
    const key = JSON.stringify(summaryOf(s))
    if (key !== summaryKey) {
      summaryKey = key
      summaryAt = now()
      summary.poke()
    }
    if (!attached || !watching) return
    while (pushed < shown.length) {
      const page = pageOf(pushed)
      send(page)
      pushed += page.items.length
    }
    live.poke()
  }

  const unsubscribe = store.subscribe(onChange)
  onChange()
  open()
  return {
    close() {
      closed = true
      unsubscribe()
      clearTimeout(retry)
      live.stop()
      summary.stop()
      const was = link
      link = null
      was?.socket.destroy()
    },
  }
}
