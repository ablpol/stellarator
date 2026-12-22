import { z } from 'zod'
import { fromBase64, toBase64, wire } from '../machines/index.js'
import { call, openStream, PolytropeError, sseEvents } from '../polytrope/api.js'

type Body<K extends keyof typeof wire> = z.input<(typeof wire)[K]>
type Directory = z.infer<typeof wire.machinesDirectory>
type Pairing = z.infer<typeof wire.pairing>
type Letter = z.infer<typeof wire.keyLetter>

// The routes answer these two lists wrapped; `wire` has only the elements.
const pairingList = z.object({ pairings: z.array(wire.pairing) })
const letterList = z.object({ letters: z.array(wire.keyLetter) })

const PATH = '/v1/machines'

/** What a body or an answer that does not fit its schema says: the field names, never the values. */
function badAnswer(what: string, e: z.ZodError): PolytropeError {
  const where = [...new Set(e.issues.map((i) => i.path.join('.') || '(body)'))].join(', ')
  return new PolytropeError(
    0,
    'bad_answer',
    `Polytrope's answer to ${what} was not understood: ${where}.`,
  )
}

/**
 * The machine's calls to the Polytrope server, one method a route. Every body is parsed with its
 * `wire` schema before anything is sent (a key the route does not take throws and no request
 * leaves), every answer is parsed with its schema, and with no token nothing is asked.
 */
export function machineServer(o: { server: string; token(): Promise<string | undefined> }) {
  const need = async () => {
    const token = await o.token()
    if (!token) throw new PolytropeError(401, 'signed_out', 'Sign in to Polytrope first.')
    return token
  }
  const parse = <T extends z.ZodType>(schema: T, value: unknown, what: string): z.output<T> => {
    const done = schema.safeParse(value)
    if (!done.success) throw badAnswer(what, done.error)
    return done.data
  }
  const ask = async <T>(
    path: string,
    method: 'GET' | 'POST' | 'DELETE',
    body?: unknown,
  ): Promise<T> => call<T>(o.server, PATH + path, { token: await need(), method, body })
  /** The body is checked first: `need` and the request come after it. */
  const send = async (path: string, schema: z.ZodType, body: unknown): Promise<void> => {
    const checked = parse(schema, body, 'a request')
    await ask(path, 'POST', checked)
  }
  const read = async <T extends z.ZodType>(path: string, schema: T): Promise<z.output<T>> =>
    parse(schema, await ask(path, 'GET'), path)

  return {
    directory: (): Promise<Directory> => read('/devices', wire.machinesDirectory),
    claim: (id: string, secret: string): Promise<void> =>
      send(`/devices/${id}/claim`, wire.claim, { secret }),
    remove: async (id: string): Promise<void> => {
      await ask(`/devices/${id}`, 'DELETE')
    },
    pairings: async (): Promise<Pairing[]> => (await read('/pairings', pairingList)).pairings,
    pairing: (id: string): Promise<Pairing> => read(`/pairings/${id}`, wire.pairing),
    cancel: async (id: string): Promise<void> => {
      await ask(`/pairings/${id}`, 'DELETE')
    },
    begin: async (body: Body<'pairingBegin'>): Promise<Pairing> => {
      const checked = parse(wire.pairingBegin, body, 'a request')
      return parse(wire.pairing, await ask('/pairings', 'POST', checked), '/pairings')
    },
    share: (id: string, body: Body<'pairingShare'>): Promise<void> =>
      send(`/pairings/${id}/share`, wire.pairingShare, body),
    answer: (id: string, body: Body<'pairingAnswer'>): Promise<void> =>
      send(`/pairings/${id}/answer`, wire.pairingAnswer, body),
    confirm: (id: string, body: Body<'pairingConfirm'>): Promise<void> =>
      send(`/pairings/${id}/confirm`, wire.pairingConfirm, body),
    finish: (id: string, body: Body<'pairingFinish'>): Promise<void> =>
      send(`/pairings/${id}/finish`, wire.pairingFinish, body),
    letters: async (): Promise<Letter[]> => (await read('/letters', letterList)).letters,
    letterRead: async (generation: number): Promise<void> => {
      if (!Number.isInteger(generation) || generation < 0)
        throw new RangeError('generation is a whole number')
      await ask(`/letters/${generation}`, 'DELETE')
    },
    rekey: (body: Body<'rekey'>): Promise<void> => send('/rekey', wire.rekey, body),
    /** Whether the receiver had a link now (`delivered`). */
    post: async (frame: Uint8Array): Promise<boolean> => {
      const checked = parse(wire.linkSend, { frame: toBase64(frame) }, 'a request')
      return parse(wire.linkSent, await ask('/link', 'POST', checked), '/link').delivered
    },
    ring: (counts: Body<'doorbell'>): Promise<void> => send('/doorbell', wire.doorbell, counts),
    /**
     * The link's events: `open` once the server has taken the stream, then a `frame` (decoded),
     * `directory`, `replaced`, and a `ping` for each comment, which the link's idle rule counts.
     * Ends when the server ends it, or `signal` aborts.
     */
    async *stream(
      signal: AbortSignal,
    ): AsyncGenerator<
      | { event: 'open' }
      | { event: 'frame'; frame: Uint8Array }
      | { event: 'directory' }
      | { event: 'replaced' }
      | { event: 'ping' }
    > {
      const body = await openStream(o.server, `${PATH}/link`, { token: await need(), signal })
      if (!body) return
      try {
        yield { event: 'open' }
        // Read through a pipe that ends on `signal`: a fetch aborted mid-body does not always end a read already waiting.
        const events = body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal })
        for await (const e of sseEvents(events, { pings: true })) {
          if (e.ping) yield { event: 'ping' }
          else if (e.event === 'directory' || e.event === 'replaced') yield { event: e.event }
          else if (e.event === 'frame') {
            let frame: Uint8Array
            try {
              frame = fromBase64(e.data)
            } catch {
              throw new PolytropeError(
                0,
                'bad_answer',
                'Polytrope sent a frame that is not base64.',
              )
            }
            yield { event: 'frame', frame }
          }
        }
      } catch (err) {
        if (!signal.aborted) throw err
      } finally {
        // Left at `open`, before the events were read: the body is still the server's to close.
        if (!body.locked) body.cancel().catch(() => {})
      }
    },
  }
}

export type MachineServer = ReturnType<typeof machineServer>
