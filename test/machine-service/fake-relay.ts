import { createHash, randomBytes as nodeRandom } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { z } from 'zod'
import { machineServer } from '../../src/machine-service/server'
import {
  type Channel,
  type ChannelSelf,
  claimHash,
  type DeviceKind,
  type DeviceSystem,
  type FromMachine,
  fromMachineSchema,
  newAccountKey,
  newId,
  newKeyPair,
  newPairingCode,
  openChannel,
  openLetter,
  PAIRING_ROUNDS,
  PAIRING_TTL_S,
  ProtocolError,
  type ProvenDevice,
  pairingAnswer,
  pairingCheck,
  pairingConfirm,
  pairingGrant,
  pairingOpenGrant,
  pairingShare,
  parseFrameHeader,
  proveDevice,
  resetReason,
  type ToMachine,
  TRUSTED_DEVICES_MAX,
  toBase64,
  verifyDevices,
  wire,
} from '../../src/machines'
import type { KeyPair } from '../../src/machines/noise'

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** A device a pairing made: its own keys and what its grant held. */
export interface PairedDevice {
  id: string
  keyPair: KeyPair
  accountKey: Uint8Array
  generation: number
  devices: ProvenDevice[]
}

export interface FakeApp {
  id: string
  name: string
  /** The approver's legs of the waiting pairing; `wrong` when the code was not the one shown (the new device tries again). */
  approve(code: string): Promise<'done' | 'wrong'>
  /** As a new app device, for `machine approve`; `done` is the device once paired. */
  beginPairing(): Promise<{ code: string; done: Promise<PairedDevice> }>
  /** A channel to a machine, over this app's own stream. */
  open(machineId: string): Promise<void>
  close(): void
  /** Seals and posts one message; answers the id it used. */
  send(message: DistributiveOmit<ToMachine, 'id'> & { id?: string }): string
  next<T extends FromMachine['type']>(
    type: T,
    o?: { re?: string; ms?: number },
  ): Promise<Extract<FromMachine, { type: T }>>
  received: FromMachine[]
  resets: string[]
}

export interface FakeRelay {
  url: string
  requests: { method: string; path: string; body: unknown }[]
  rings: { running: number; waiting: number }[]
  /** Every event written to any device's stream, as written. */
  streamed: string[]
  /** A proven app device with real keys; the first one sets the person up. */
  app(name: string): FakeApp
  /** A signed-in terminal with no row. */
  terminal(): { token: string }
  /** A signed-in app with no row. */
  appSignIn(): { token: string }
  refuse(
    method: string,
    path: string,
    answer: { status: number; code: string; retryAfterS?: number },
    times?: number,
  ): void
  remove(deviceId: string): void
  signOut(token: string): void
  switchOff(off: boolean): void
  endStream(deviceId: string): void
  /** The stream stays open and says nothing, pings included. */
  stall(deviceId: string): void
  close(): Promise<void>
}

const until = async <T>(
  read: () => Promise<T> | T,
  ok: (v: T) => boolean,
  ms = 5000,
): Promise<T> => {
  const end = Date.now() + ms
  for (;;) {
    const v = await read()
    if (ok(v)) return v
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

/** What a device that is not yet one does: begins a pairing, answers a wrong code with the next round, and opens its grant. */
export async function newDevicePairing(
  url: string,
  token: string,
  card: { kind: DeviceKind; name: string; system: DeviceSystem },
) {
  const api = machineServer({ server: url, token: async () => token })
  const keyPair = newKeyPair()
  const id = newId()
  const pairingId = newId()
  const code = newPairingCode()
  let round = 1
  let mine = pairingShare(code, { pairingId, round, newDeviceId: id })
  await api.begin({
    id: pairingId,
    device: { id, name: card.name, system: card.system },
    ya: mine.share.ya,
    claimHash: claimHash(keyPair),
  })
  const done = (async () => {
    for (;;) {
      const p = await until(
        () => api.pairing(pairingId),
        (p) => p.state !== 'waiting' && !(p.state === 'answered' && p.round !== round),
      )
      if (p.state === 'failed') throw new Error('the pairing failed')
      if (p.state !== 'answered') continue
      const keys = pairingCheck({
        pairingId,
        round,
        newDeviceId: id,
        scalar: mine.scalar,
        ya: mine.share.ya,
        approverId: p.approverId as string,
        yb: p.yb as string,
        tb: p.tb as string,
      })
      if (!keys) {
        if (round >= PAIRING_ROUNDS) {
          await api.cancel(pairingId)
          throw new Error('the code was wrong')
        }
        round++
        mine = pairingShare(code, { pairingId, round, newDeviceId: id })
        await api.share(pairingId, { round, ya: mine.share.ya })
        continue
      }
      const { confirm } = pairingConfirm(keys, {
        pairingId,
        round,
        newDeviceId: id,
        ya: mine.share.ya,
        card: { id, ...card, publicKey: toBase64(keyPair.publicKey) },
      })
      await api.confirm(pairingId, confirm)
      const end = await until(
        () => api.pairing(pairingId),
        (q) => q.state === 'done' || q.state === 'failed',
      )
      if (end.state === 'failed') throw new Error('the pairing failed')
      const granted = pairingOpenGrant(keys, {
        pairingId,
        round,
        newDeviceId: id,
        grant: end.grant as string,
      })
      return { id, keyPair, ...granted }
    }
  })()
  done.catch(() => {})
  return { code, pairingId, done }
}

class Fail extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryAfterS?: number,
  ) {
    super(code)
  }
}

interface Row {
  id: string
  kind: DeviceKind
  name: string
  system: DeviceSystem
  publicKey: string
  proof: string
  generation: number
  claimHash: string
  token?: string
  removed: boolean
  lastSeenAt: string | null
  running: number
  waiting: number
}
interface Session {
  kind: 'app' | 'terminal'
}
interface PairingRec {
  id: string
  token: string
  state: 'waiting' | 'answered' | 'confirmed' | 'done' | 'failed'
  round: number
  device: { id: string; kind: DeviceKind; name: string; system: DeviceSystem }
  claimHash: string
  ya: string
  approverId: string | null
  yb: string | null
  tb: string | null
  ta: string | null
  sealedDevice: string | null
  grant: string | null
  expiresAt: number
  createdAt: string
}
interface Link {
  res: ServerResponse
  stalled: boolean
  timer: ReturnType<typeof setInterval>
}

const OPEN = ['waiting', 'answered', 'confirmed']
const UUID = '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})'

export async function fakeRelay(o: { pingMs?: number } = {}): Promise<FakeRelay> {
  const pingMs = o.pingMs ?? 15_000
  const rows: Row[] = []
  const sessions = new Map<string, Session>()
  const pairings: PairingRec[] = []
  const letters: {
    to: string
    from: Row
    generation: number
    sealed: string
    createdAt: string
  }[] = []
  const links = new Map<string, Link>()
  const refusals: {
    method: string
    path: string
    answer: { status: number; code: string; retryAfterS?: number }
    left: number
  }[] = []
  const state = { generation: 1, changeDue: false, off: false }
  const requests: FakeRelay['requests'] = []
  const rings: FakeRelay['rings'] = []
  const streamed: string[] = []
  const apps: FakeAppImpl[] = []
  let person: { accountKey: Uint8Array; generation: number } | undefined

  const live = () => rows.filter((r) => !r.removed)
  const rowOf = (id: string) => live().find((r) => r.id === id)

  const write = (link: Link, text: string) => {
    if (link.stalled) return
    streamed.push(text)
    link.res.write(text)
  }
  const changed = () => {
    for (const link of links.values()) write(link, 'event: directory\ndata: {}\n\n')
  }
  const endLink = (id: string, replaced = false) => {
    const link = links.get(id)
    if (!link) return
    links.delete(id)
    clearInterval(link.timer)
    if (replaced) write(link, 'event: replaced\ndata: {}\n\n')
    link.res.end()
  }
  const dropRow = (row: Row, keepSession: boolean) => {
    row.removed = true
    for (let i = letters.length - 1; i >= 0; i--)
      if (letters[i]?.to === row.id) letters.splice(i, 1)
    for (const p of pairings)
      if (p.approverId === row.id && OPEN.includes(p.state)) p.state = 'failed'
    state.changeDue = live().length > 0
    if (row.token && !keepSession) sessions.delete(row.token)
    row.token = undefined
    endLink(row.id)
    changed()
  }

  interface Caller {
    token: string
    terminal: boolean
    device?: Row
  }
  const callerOf = (token: string): Caller => {
    const session = sessions.get(token)
    if (!session) throw new Fail(401, 'unauthenticated')
    return {
      token,
      terminal: session.kind === 'terminal',
      device: live().find((r) => r.token === token),
    }
  }
  const trusted = (c: Caller): Row => {
    if (!c.device) throw new Fail(403, 'not_trusted')
    return c.device
  }
  const directory = (c: Caller) => ({
    generation: state.generation,
    changeDue: state.changeDue,
    self: c.device?.id ?? null,
    devices: live().map((r) => ({
      id: r.id,
      kind: r.kind,
      name: r.name,
      system: r.system,
      publicKey: r.publicKey,
      proof: r.proof,
      generation: r.generation,
      createdAt: new Date(0).toISOString(),
      lastSeenAt: r.lastSeenAt,
      online: links.has(r.id),
      running: r.running,
      waiting: r.waiting,
    })),
  })
  const toPairing = (p: PairingRec) => ({
    id: p.id,
    state: p.state,
    round: p.round,
    device: p.device,
    ya: p.ya,
    approverId: p.approverId,
    yb: p.yb,
    tb: p.tb,
    ta: p.ta,
    sealedDevice: p.sealedDevice,
    grant: p.grant,
    expiresAt: new Date(p.expiresAt).toISOString(),
    createdAt: p.createdAt,
  })

  type Party = 'beginner' | 'person' | 'either'
  const visible = (c: Caller, id: string, party: Party): PairingRec | undefined => {
    if (party !== 'beginner' && (party === 'person' || c.device)) trusted(c)
    const rec = pairings.find((p) => p.id === id)
    if (!rec) return undefined
    const beginner = rec.token === c.token
    const person = !!c.device
    const ok = party === 'beginner' ? beginner : party === 'person' ? person : beginner || person
    return ok ? rec : undefined
  }
  /** 404, 410, 409 in the server's order. */
  const refuse = (rec: PairingRec | undefined): never => {
    if (!rec) throw new Fail(404, 'not_found')
    if (rec.expiresAt <= Date.now()) throw new Fail(410, 'pairing_expired')
    if (rec.state === 'failed') throw new Fail(410, 'pairing_failed')
    throw new Fail(409, 'pairing_state')
  }
  const leg = (
    c: Caller,
    id: string,
    party: Party,
    from: string[],
    set: Partial<PairingRec>,
    also: (p: PairingRec) => boolean = () => true,
  ) => {
    const rec = visible(c, id, party)
    if (!rec || rec.expiresAt <= Date.now() || !from.includes(rec.state) || !also(rec)) refuse(rec)
    Object.assign(rec as PairingRec, set)
    return toPairing(rec as PairingRec)
  }

  type Handler = (
    c: Caller,
    m: RegExpMatchArray,
    body: unknown,
  ) => { status?: number; json?: unknown }
  const parse = <T extends z.ZodType>(schema: T, body: unknown): z.output<T> => {
    const done = schema.safeParse(body)
    if (!done.success) throw new Fail(400, 'invalid_input')
    return done.data
  }
  const none = { status: 204 }

  const routes: [string, RegExp, Handler][] = [
    [
      'GET',
      /^\/devices$/,
      (c) => {
        if (c.terminal) trusted(c)
        return { json: directory(c) }
      },
    ],
    [
      'POST',
      new RegExp(`^/devices/${UUID}/claim$`),
      (c, m, body) => {
        const { secret } = parse(wire.claim, body)
        const row = live().find((r) => r.id === m[1] && r.kind === (c.terminal ? 'machine' : 'app'))
        if (!row) throw new Fail(404, 'not_found')
        const given = createHash('sha256').update(Buffer.from(secret, 'base64')).digest('base64')
        if (given !== row.claimHash) throw new Fail(403, 'claim_refused')
        if (c.device && c.device.id !== row.id) throw new Fail(409, 'device_mismatch')
        if (c.device) return none
        if (row.token && row.token !== c.token && sessions.has(row.token))
          throw new Fail(409, 'device_claimed')
        row.token = c.token
        return none
      },
    ],
    [
      'DELETE',
      new RegExp(`^/devices/${UUID}$`),
      (c, m) => {
        if (c.terminal) trusted(c)
        const self = c.device?.id === m[1]
        if (c.terminal && !self) throw new Fail(404, 'not_found')
        const row = rowOf(m[1] as string)
        if (!row) throw new Fail(404, 'not_found')
        dropRow(row, self)
        return none
      },
    ],
    [
      'POST',
      /^\/pairings$/,
      (c, _m, body) => {
        const input = parse(wire.pairingBegin, body)
        if (c.device) throw new Fail(409, 'already_trusted')
        if (live().length === 0) throw new Fail(409, 'not_set_up')
        if (live().length >= TRUSTED_DEVICES_MAX) throw new Fail(409, 'too_many_devices')
        for (let i = pairings.length - 1; i >= 0; i--) {
          const p = pairings[i] as PairingRec
          if (p.expiresAt <= Date.now() || p.token === c.token) pairings.splice(i, 1)
        }
        if (rows.some((r) => r.id === input.device.id)) throw new Fail(409, 'device_id_taken')
        if (pairings.some((p) => p.id === input.id)) throw new Fail(409, 'pairing_id_taken')
        const rec: PairingRec = {
          id: input.id,
          token: c.token,
          state: 'waiting',
          round: 1,
          device: { ...input.device, kind: c.terminal ? 'machine' : 'app' },
          claimHash: input.claimHash,
          ya: input.ya,
          approverId: null,
          yb: null,
          tb: null,
          ta: null,
          sealedDevice: null,
          grant: null,
          expiresAt: Date.now() + PAIRING_TTL_S * 1000,
          createdAt: new Date().toISOString(),
        }
        pairings.push(rec)
        return { status: 201, json: toPairing(rec) }
      },
    ],
    [
      'GET',
      /^\/pairings$/,
      (c) => {
        trusted(c)
        return {
          json: {
            pairings: pairings
              .filter((p) => OPEN.includes(p.state) && p.expiresAt > Date.now())
              .map(toPairing),
          },
        }
      },
    ],
    [
      'GET',
      new RegExp(`^/pairings/${UUID}$`),
      (c, m) => {
        const rec = visible(c, m[1] as string, 'either')
        if (!rec) throw new Fail(404, 'not_found')
        if (rec.expiresAt <= Date.now()) throw new Fail(410, 'pairing_expired')
        return { json: toPairing(rec) }
      },
    ],
    [
      'POST',
      new RegExp(`^/pairings/${UUID}/answer$`),
      (c, m, body) => {
        const input = parse(wire.pairingAnswer, body)
        const me = trusted(c)
        return {
          json: leg(
            c,
            m[1] as string,
            'person',
            ['waiting'],
            { state: 'answered', approverId: me.id, yb: input.yb, tb: input.tb },
            (p) => p.round === input.round,
          ),
        }
      },
    ],
    [
      'POST',
      new RegExp(`^/pairings/${UUID}/share$`),
      (c, m, body) => {
        const input = parse(wire.pairingShare, body)
        const rec = visible(c, m[1] as string, 'beginner')
        if (
          rec &&
          rec.expiresAt > Date.now() &&
          rec.state === 'answered' &&
          rec.round >= PAIRING_ROUNDS
        ) {
          rec.state = 'failed'
          throw new Fail(410, 'pairing_failed')
        }
        return {
          json: leg(
            c,
            m[1] as string,
            'beginner',
            ['answered'],
            {
              state: 'waiting',
              round: input.round,
              ya: input.ya,
              approverId: null,
              yb: null,
              tb: null,
            },
            (p) => p.round === input.round - 1,
          ),
        }
      },
    ],
    [
      'POST',
      new RegExp(`^/pairings/${UUID}/confirm$`),
      (c, m, body) => {
        const input = parse(wire.pairingConfirm, body)
        return {
          json: leg(c, m[1] as string, 'beginner', ['answered'], {
            state: 'confirmed',
            ta: input.ta,
            sealedDevice: input.sealedDevice,
          }),
        }
      },
    ],
    [
      'POST',
      new RegExp(`^/pairings/${UUID}/finish$`),
      (c, m, body) => {
        const input = parse(wire.pairingFinish, body)
        const me = trusted(c)
        const rec = pairings.find((p) => p.id === m[1] && !!c.device)
        if (!rec || rec.expiresAt <= Date.now() || rec.state === 'failed') refuse(rec)
        const p = rec as PairingRec
        if (p.state !== 'confirmed' || p.approverId !== me.id) throw new Fail(409, 'pairing_state')
        if (input.generation !== state.generation) throw new Fail(409, 'generation_conflict')
        if (live().length >= TRUSTED_DEVICES_MAX) throw new Fail(409, 'too_many_devices')
        if (rows.some((r) => r.id === p.device.id)) throw new Fail(409, 'device_id_taken')
        rows.push({
          ...p.device,
          publicKey: input.publicKey,
          proof: input.proof,
          generation: input.generation,
          claimHash: p.claimHash,
          token: p.token,
          removed: false,
          lastSeenAt: null,
          running: 0,
          waiting: 0,
        })
        p.state = 'done'
        p.grant = input.grant
        p.expiresAt = Date.now() + PAIRING_TTL_S * 1000
        changed()
        return { json: toPairing(p) }
      },
    ],
    [
      'DELETE',
      new RegExp(`^/pairings/${UUID}$`),
      (c, m) => {
        leg(c, m[1] as string, 'either', OPEN, { state: 'failed' })
        return none
      },
    ],
    [
      'POST',
      /^\/rekey$/,
      (c, _m, body) => {
        const input = parse(wire.rekey, body)
        const self = trusted(c)
        if (input.generation !== state.generation + 1) throw new Fail(409, 'generation_conflict')
        if (!state.changeDue) throw new Fail(409, 'no_change_due')
        const same = (a: string[], b: string[]) =>
          a.length === b.length && [...a].sort().join() === [...b].sort().join()
        const others = live()
          .filter((r) => r.id !== self.id)
          .map((r) => r.id)
        if (
          !same(
            input.proofs.map((x) => x.id),
            live().map((r) => r.id),
          ) ||
          !same(
            input.letters.map((l) => l.to),
            others,
          )
        )
          throw new Fail(409, 'directory_changed')
        for (const { id, proof } of input.proofs) {
          const row = rowOf(id) as Row
          row.proof = proof
          row.generation = input.generation
        }
        for (const l of input.letters)
          letters.push({
            to: l.to,
            from: self,
            generation: input.generation,
            sealed: l.sealed,
            createdAt: new Date().toISOString(),
          })
        state.generation = input.generation
        state.changeDue = false
        changed()
        return { json: directory(c) }
      },
    ],
    [
      'GET',
      /^\/letters$/,
      (c) => {
        const me = trusted(c)
        return {
          json: {
            letters: letters
              .filter((l) => l.to === me.id)
              .sort((a, b) => a.generation - b.generation)
              .map((l) => ({
                generation: l.generation,
                fromId: l.from.id,
                fromPublicKey: l.from.publicKey,
                sealed: l.sealed,
                createdAt: l.createdAt,
              })),
          },
        }
      },
    ],
    [
      'DELETE',
      /^\/letters\/([0-9]{1,9})$/,
      (c, m) => {
        const me = trusted(c)
        for (let i = letters.length - 1; i >= 0; i--) {
          const l = letters[i] as (typeof letters)[number]
          if (l.to === me.id && l.generation <= Number(m[1])) letters.splice(i, 1)
        }
        return none
      },
    ],
    [
      'GET',
      /^\/link$/,
      () => {
        throw new Error('handled by the stream')
      },
    ],
    [
      'POST',
      /^\/link$/,
      (c, _m, body) => {
        const { frame } = parse(wire.linkSend, body)
        const bytes = Buffer.from(frame, 'base64')
        if (bytes.toString('base64') !== frame) throw new Fail(400, 'bad_frame')
        let head: ReturnType<typeof parseFrameHeader>
        try {
          head = parseFrameHeader(bytes)
        } catch {
          throw new Fail(400, 'bad_frame')
        }
        const self = trusted(c)
        if (head.sender !== self.id) throw new Fail(403, 'not_sender')
        const peer = rowOf(head.receiver)
        if (!peer) throw new Fail(404, 'unknown_receiver')
        if (peer.kind === self.kind) throw new Fail(403, 'kind_not_allowed')
        const link = links.get(peer.id)
        if (link) write(link, `event: frame\ndata: ${frame}\n\n`)
        return { json: { delivered: !!link } }
      },
    ],
    [
      'POST',
      /^\/doorbell$/,
      (c, _m, body) => {
        const counts = parse(wire.doorbell, body)
        const me = trusted(c)
        if (me.kind !== 'machine') throw new Fail(403, 'kind_not_allowed')
        rings.push(counts)
        me.running = counts.running
        me.waiting = counts.waiting
        return none
      },
    ],
  ]

  const reply = (
    res: ServerResponse,
    status: number,
    body?: unknown,
    headers: Record<string, string> = {},
  ) => {
    if (body === undefined) res.writeHead(status, headers).end()
    else
      res
        .writeHead(status, { 'content-type': 'application/json', ...headers })
        .end(JSON.stringify(body))
  }

  const readBody = (req: IncomingMessage) =>
    new Promise<string>((resolve) => {
      const chunks: Buffer[] = []
      req.on('data', (x) => chunks.push(x))
      req.on('end', () => resolve(Buffer.concat(chunks).toString()))
    })

  const http = createServer(async (req, res) => {
    const method = req.method ?? 'GET'
    const url = new URL(req.url ?? '/', 'http://relay')
    const text = await readBody(req)
    let body: unknown
    try {
      body = text ? JSON.parse(text) : undefined
    } catch {
      return reply(res, 400, { error: { code: 'invalid_input', message: 'invalid_input' } })
    }
    requests.push({ method, path: url.pathname, body })
    try {
      const refusal = refusals.find(
        (r) => r.left > 0 && r.method === method && r.path === url.pathname,
      )
      if (refusal) {
        refusal.left--
        throw new Fail(refusal.answer.status, refusal.answer.code, refusal.answer.retryAfterS)
      }
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
      const c = callerOf(token)
      const path = url.pathname.replace(/^\/v1\/machines/, '')
      if (path === url.pathname) throw new Fail(404, 'not_found')
      const always =
        (method === 'GET' && path === '/devices') ||
        (method === 'DELETE' && /^\/devices\/[^/]+$/.test(path))
      if (!always && state.off) throw new Fail(409, 'feature_off')
      if (method === 'GET' && path === '/link') {
        const me = trusted(c)
        endLink(me.id, true)
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        res.flushHeaders()
        const link: Link = {
          res,
          stalled: false,
          timer: setInterval(() => write(link, ': ping\n\n'), pingMs),
        }
        links.set(me.id, link)
        me.lastSeenAt = new Date().toISOString()
        res.on('close', () => {
          clearInterval(link.timer)
          if (links.get(me.id) === link) links.delete(me.id)
        })
        return
      }
      for (const [m, pattern, handler] of routes) {
        const hit = m === method ? pattern.exec(path) : null
        if (!hit) continue
        const out = handler(c, hit, body)
        return reply(res, out.status ?? 200, out.json)
      }
      throw new Fail(404, 'not_found')
    } catch (e) {
      if (!(e instanceof Fail)) throw e
      reply(
        res,
        e.status,
        { error: { code: e.code, message: e.code } },
        e.retryAfterS ? { 'retry-after': String(e.retryAfterS) } : {},
      )
    }
  })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(http.address() as { port: number }).port}`

  class FakeAppImpl implements FakeApp {
    readonly id = newId()
    readonly keyPair: KeyPair = newKeyPair()
    readonly token = `app-${nodeRandom(8).toString('hex')}`
    accountKey: Uint8Array
    generation: number
    readonly api = machineServer({ server: url, token: async () => this.token })
    received: FromMachine[] = []
    resets: string[] = []
    private unread: FromMachine[] = []
    private waiters = new Set<() => void>()
    private channels = new Map<string, Channel>()
    private pending = new Map<string, { finish(welcome: Uint8Array): Channel; done(): void }>()
    private current: string | undefined
    private listening: AbortController | undefined
    private sending: Promise<void> = Promise.resolve()
    private failure: unknown

    constructor(readonly name: string) {
      const first = !person
      person ??= { accountKey: newAccountKey(), generation: 1 }
      if (!first && person.generation !== state.generation)
        throw new Error('the key has moved on: make apps before a key change')
      this.accountKey = person.accountKey
      this.generation = person.generation
      sessions.set(this.token, { kind: 'app' })
      const card = {
        id: this.id,
        kind: 'app' as const,
        name,
        system: 'ios' as const,
        publicKey: toBase64(this.keyPair.publicKey),
      }
      rows.push({
        ...card,
        proof: proveDevice(this.accountKey, this.generation, card),
        generation: this.generation,
        claimHash: claimHash(this.keyPair),
        token: this.token,
        removed: false,
        lastSeenAt: null,
        running: 0,
        waiting: 0,
      })
      changed()
    }

    /** The directory's rows that prove under the key this app holds, after reading any letters it is owed. */
    private async sync(): Promise<ProvenDevice[]> {
      let dir = await this.api.directory()
      if (dir.generation > this.generation) {
        for (const letter of await this.api.letters()) {
          if (letter.generation <= this.generation) continue
          this.accountKey = openLetter({
            letter,
            self: { id: this.id, keyPair: this.keyPair },
            accountKey: this.accountKey,
          })
          this.generation = letter.generation
        }
        dir = await this.api.directory()
      }
      return verifyDevices(this.accountKey, this.generation, dir.devices)
    }

    async approve(code: string): Promise<'done' | 'wrong'> {
      const devices = await this.sync()
      const waiting = (await this.api.pairings()).find((p) => p.state === 'waiting')
      if (!waiting) throw new Error('no pairing is waiting')
      const { id, round } = waiting
      const { keys, answer } = pairingAnswer(code, {
        pairingId: id,
        round,
        newDeviceId: waiting.device.id,
        ya: waiting.ya,
        approverId: this.id,
      })
      await this.api.answer(id, { round, ...answer })
      const p = await until(
        () => this.api.pairing(id),
        (q) => !(q.state === 'answered' && q.round === round),
      )
      if (p.state === 'waiting' && p.round > round) return 'wrong'
      if (p.state !== 'confirmed') throw new Error(`the pairing is ${p.state}`)
      const { finish } = pairingGrant(keys, {
        pairingId: id,
        round,
        newDeviceId: waiting.device.id,
        ya: p.ya,
        ta: p.ta as string,
        sealedDevice: p.sealedDevice as string,
        device: p.device,
        accountKey: this.accountKey,
        generation: this.generation,
        devices: devices.map(({ id, kind, name, system, publicKey, proof, generation }) => ({
          id,
          kind,
          name,
          system,
          publicKey,
          proof,
          generation,
        })),
      })
      await this.api.finish(id, finish)
      return 'done'
    }

    async beginPairing() {
      const token = `app-${nodeRandom(8).toString('hex')}`
      sessions.set(token, { kind: 'app' })
      const { code, done } = await newDevicePairing(url, token, {
        kind: 'app',
        name: `${this.name} 2`,
        system: 'ios',
      })
      return { code, done: done as Promise<PairedDevice> }
    }

    private listen() {
      if (this.listening) return
      const stop = new AbortController()
      this.listening = stop
      void (async () => {
        for await (const e of this.api.stream(stop.signal))
          if (e.event === 'frame') this.hear(e.frame)
      })().catch((e) => {
        this.failure = e
        this.wake()
      })
    }

    private hear(frame: Uint8Array) {
      try {
        const head = parseFrameHeader(frame)
        if (head.type === 'reset') return void this.resets.push(resetReason(frame))
        if (head.type === 'welcome') {
          const wait = this.pending.get(head.sender)
          if (!wait) return
          this.pending.delete(head.sender)
          this.channels.set(head.sender, wait.finish(frame))
          return wait.done()
        }
        const message = this.channels.get(head.sender)?.open(frame)
        if (message === undefined) return
        const parsed = fromMachineSchema.parse(message)
        this.received.push(parsed)
        this.unread.push(parsed)
        this.wake()
      } catch (e) {
        if (!(e instanceof ProtocolError)) throw e
      }
    }

    private wake() {
      for (const w of [...this.waiters]) w()
    }

    async open(machineId: string) {
      const peer = (await this.sync()).find((d) => d.id === machineId && d.kind === 'machine')
      if (!peer) throw new Error('no such machine')
      this.listen()
      await until(() => links.has(this.id), Boolean, 2000)
      const self: ChannelSelf = {
        id: this.id,
        kind: 'app',
        keyPair: this.keyPair,
        accountKey: this.accountKey,
        generation: this.generation,
      }
      const { hello, finish } = openChannel(self, peer)
      const welcomed = new Promise<void>((resolve, reject) => {
        this.pending.set(machineId, { finish, done: resolve })
        setTimeout(() => reject(new Error('no welcome')), 5000).unref()
      })
      this.channels.delete(machineId)
      if (!(await this.api.post(hello))) throw new Error('the machine has no link')
      await welcomed
      this.current = machineId
    }

    send(message: DistributiveOmit<ToMachine, 'id'> & { id?: string }): string {
      const id = message.id ?? nodeRandom(8).toString('hex')
      const channel = this.channels.get(this.current ?? '')
      if (!channel) throw new Error('no channel is open')
      const frames = channel.seal({ ...message, id })
      this.sending = this.sending
        .then(async () => {
          for (const f of frames) await this.api.post(f)
        })
        .catch((e) => {
          this.failure = e
          this.wake()
        })
      return id
    }

    next<T extends FromMachine['type']>(type: T, o: { re?: string; ms?: number } = {}) {
      return new Promise<Extract<FromMachine, { type: T }>>((resolve, reject) => {
        const look = () => {
          if (this.failure) {
            done()
            reject(this.failure)
            return
          }
          const i = this.unread.findIndex(
            (m) => m.type === type && (o.re === undefined || ('re' in m && m.re === o.re)),
          )
          if (i < 0) return
          done()
          resolve(this.unread.splice(i, 1)[0] as Extract<FromMachine, { type: T }>)
        }
        const timer = setTimeout(() => {
          done()
          reject(new Error(`no ${type} came`))
        }, o.ms ?? 2000)
        const done = () => {
          clearTimeout(timer)
          this.waiters.delete(look)
        }
        this.waiters.add(look)
        look()
      })
    }

    close() {
      this.listening?.abort()
      this.listening = undefined
      this.channels.clear()
      this.pending.clear()
    }
  }

  return {
    url,
    requests,
    rings,
    streamed,
    app(name) {
      const app = new FakeAppImpl(name)
      apps.push(app)
      return app
    },
    terminal() {
      const token = `terminal-${nodeRandom(8).toString('hex')}`
      sessions.set(token, { kind: 'terminal' })
      return { token }
    },
    appSignIn() {
      const token = `app-${nodeRandom(8).toString('hex')}`
      sessions.set(token, { kind: 'app' })
      return { token }
    },
    refuse(method, path, answer, times) {
      refusals.push({ method, path, answer, left: times ?? Number.POSITIVE_INFINITY })
    },
    remove(deviceId) {
      const row = rowOf(deviceId)
      if (row) dropRow(row, false)
    },
    signOut(token) {
      sessions.delete(token)
      const row = live().find((r) => r.token === token)
      if (row) endLink(row.id)
    },
    switchOff(off) {
      state.off = off
      if (off) for (const id of [...links.keys()]) endLink(id)
    },
    endStream: (deviceId) => endLink(deviceId),
    stall(deviceId) {
      const link = links.get(deviceId)
      if (link) link.stalled = true
    },
    async close() {
      for (const a of apps) a.close()
      for (const id of [...links.keys()]) endLink(id)
      http.closeAllConnections()
      await new Promise((r) => http.close(r))
    },
  }
}
