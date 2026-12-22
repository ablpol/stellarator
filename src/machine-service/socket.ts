// The lines between the service and the session processes of this machine, over a Unix socket under
// Stellarator's home: one JSON object a line. No line changes a folder, a pairing or a setting, and
// none carries a key: what a session says is its own state, and what it is told is only what a person
// may do in a session from afar.

import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { ANSWERS, fromMachineSchema, itemSchema, pictureSchema } from '../machines/index.js'

export const SOCKET_VERSION = 1
/** Above the protocol's MAX_MESSAGE_BYTES, so no message the protocol allows ends a session's connection. */
export const SOCKET_LINE_MAX = 8 * 1024 * 1024
export const PAGE_MAX_BYTES = 262_144
export const PAGE_MAX_ITEMS = 100
export const STREAMING_MAX_CHARS = 16_000
/** The most of one string in an item larger than a page, and of a queued text or a card's detail in `live`. */
export const CUT_MAX_CHARS = 16_000
/** Commands a session remembers it answered. */
export const ANSWERED_MAX = 256
export const ATTACH_RETRY_MS = 15_000
const CONTROL_WAIT_MS = 2_000

/** `<home>/machine/service.sock`. */
export const socketPath = (home: string): string => join(home, 'machine', 'service.sock')

const count = z.number().int().min(0)
const id = z.string().min(1)

// The protocol's live state (its `session.live`), less what the service adds: its type, the session, the process.
const liveSchema = fromMachineSchema.options[2].omit({ type: true, session: true, process: true })

export const fromSessionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hello'),
    v: z.literal(SOCKET_VERSION),
    session: z.string(),
    cwd: z.string(),
    process: z.string(),
    pid: z.number().int(),
    served: z.boolean(),
    version: z.string(),
    ticket: z.string().optional(),
  }),
  z.object({
    type: z.literal('summary'),
    title: z.string(),
    state: z.enum(['waiting', 'running', 'done']),
    at: z.number(),
    startedAt: z.number().optional(),
    costUsd: z.number().nullable().optional(),
    card: z.object({ id: z.string(), title: z.string() }).optional(),
  }),
  z.object({ type: z.literal('live'), live: liveSchema }),
  z.object({
    type: z.literal('page'),
    re: z.string().optional(),
    from: count,
    items: z.array(itemSchema),
    total: count,
  }),
  z.object({
    type: z.literal('done'),
    re: z.string(),
    error: z.enum(['card_gone', 'bad_request', 'failed']).optional(),
  }),
])

export const toSessionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('attached'), online: z.boolean() }),
  z.object({ type: z.literal('refused'), reason: z.enum(['folder', 'version']) }),
  z.object({ type: z.literal('reach'), on: z.boolean() }),
  z.object({ type: z.literal('watch'), on: z.boolean() }),
  z.object({ type: z.literal('read'), id, from: count }),
  z.object({
    type: z.literal('send'),
    id,
    from: z.string(),
    text: z.string(),
    images: z.array(pictureSchema).optional(),
  }),
  z.object({
    type: z.literal('answer'),
    id,
    card: z.string(),
    answer: z.enum(ANSWERS),
    note: z.string().optional(),
  }),
  z.object({ type: z.literal('interrupt'), id }),
  z.object({ type: z.literal('stopJobs'), id }),
  z.object({ type: z.literal('leave') }),
])

/** One question a connection, from the machine commands. */
export const controlSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('status') }),
  z.object({ type: z.literal('reload') }),
  z.object({ type: z.literal('stop') }),
])

export const LINK_STATES = [
  'connecting',
  'online',
  'offline',
  'replaced',
  'signed_out',
  'not_paired',
  'removed',
  'locked_out',
  'off',
] as const
export type LinkState = (typeof LINK_STATES)[number]

export const statusSchema = z.object({
  type: z.literal('status'),
  pid: z.number().int(),
  version: z.string(),
  since: z.number(),
  link: z.enum(LINK_STATES),
  name: z.string().optional(),
  modelAccess: z.enum(['polytrope', 'key', 'none']),
  shell: z.enum(['read', 'own']),
  sessions: count,
  apps: count,
})

export type FromSession = z.infer<typeof fromSessionSchema>
export type ToSession = z.infer<typeof toSessionSchema>
export type Live = z.infer<typeof liveSchema>

/**
 * Reads `socket` a line at a time, each parsed by `schema` and given to `onMessage`. A line that is not JSON,
 * does not parse, or runs over SOCKET_LINE_MAX ends the connection and calls `onBad`, once. `send` writes one
 * object as a line; false once the connection has ended (or while its buffer is full).
 */
export function lineStream<T>(
  socket: Socket,
  schema: z.ZodType<T>,
  onMessage: (m: T) => void,
  onBad: () => void,
): { send(message: unknown): boolean; close(): void } {
  let parts: Buffer[] = []
  let size = 0
  let bad = false
  const fail = () => {
    if (bad) return
    bad = true
    socket.destroy()
    onBad()
  }
  socket.on('data', (chunk: Buffer) => {
    let start = 0
    while (!bad) {
      const end = chunk.indexOf(0x0a, start)
      size += (end < 0 ? chunk.length : end) - start
      if (size > SOCKET_LINE_MAX) return fail()
      if (end < 0) {
        if (start < chunk.length) parts.push(chunk.subarray(start))
        return
      }
      parts.push(chunk.subarray(start, end))
      const line = Buffer.concat(parts).toString('utf8')
      parts = []
      size = 0
      start = end + 1
      let parsed: ReturnType<typeof schema.safeParse>
      try {
        parsed = schema.safeParse(JSON.parse(line))
      } catch {
        return fail()
      }
      if (!parsed.success) return fail()
      onMessage(parsed.data)
    }
  })
  return {
    send(message) {
      if (bad || socket.destroyed || !socket.writable) return false
      return socket.write(`${JSON.stringify(message)}\n`)
    },
    close() {
      socket.end()
    },
  }
}

/** One line to the service on its socket, and its one-line answer; undefined when nothing answers. */
export function control(home: string, type: 'status' | 'reload' | 'stop'): Promise<unknown> {
  return new Promise((done) => {
    const socket = createConnection(socketPath(home))
    let buffer = ''
    const end = (value: unknown) => {
      clearTimeout(timer)
      socket.destroy()
      done(value)
    }
    const timer = setTimeout(() => end(undefined), CONTROL_WAIT_MS)
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify({ type })}\n`))
    socket.on('data', (chunk: string) => {
      buffer += chunk
      const at = buffer.indexOf('\n')
      if (at < 0) return
      try {
        end(JSON.parse(buffer.slice(0, at)))
      } catch {
        end(undefined)
      }
    })
    socket.on('error', () => end(undefined))
    socket.on('close', () => end(undefined))
  })
}
