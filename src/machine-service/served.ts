// A session the machine's service started for another device: no terminal, its start read from stdin, and gone
// once it has had nothing to do for ten minutes, so its lock is free for the person at the machine.

import type { Readable } from 'node:stream'
import { z } from 'zod'
import { EFFORTS, pictureSchema } from '../machines/index.js'
import type { Store } from '../tui/store.js'

/** How long a session from afar stays with nothing to do. */
export const IDLE_EXIT_MS = 600_000
/** The start's line, at most; above the protocol's largest message. */
const START_MAX_BYTES = 8 * 1024 * 1024
const START_WAIT_MS = 5000

/**
 * What the service tells a session it starts. Strict: there is no key for the sandbox, `--allow` or a mode, so a
 * session from afar is always contained and starts in Ask.
 */
export const servedStartSchema = z.strictObject({
  /** Says which `session.start` or `session.continue` this process answers: its hello carries it back. */
  ticket: z.string(),
  cwd: z.string(),
  resume: z.string().optional(),
  plan: z.boolean().optional(),
  model: z.string().optional(),
  effort: z.enum(EFFORTS).optional(),
  /** The first message, from the device `from`. */
  text: z.string().optional(),
  images: z.array(pictureSchema).optional(),
  from: z.string().optional(),
})
export type ServedStart = z.infer<typeof servedStartSchema>

/** The start: one JSON line on `input`, read within five seconds and 8 MiB, else it throws. */
export function readStart(input: Readable): Promise<ServedStart> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = []
    let size = 0
    const finish = (error: Error | null, line?: string) => {
      clearTimeout(timer)
      input.off('data', onData)
      input.off('end', onEnd)
      input.off('error', finish)
      input.pause()
      if (error) return reject(error)
      let parsed: unknown
      try {
        parsed = JSON.parse(line ?? '')
      } catch {
        return reject(new Error('The start is not JSON.'))
      }
      const start = servedStartSchema.safeParse(parsed)
      if (!start.success) return reject(new Error('The start is not one this version takes.'))
      resolve(start.data)
    }
    const onData = (chunk: Buffer) => {
      const end = chunk.indexOf(0x0a)
      const part = end < 0 ? chunk : chunk.subarray(0, end)
      size += part.length
      if (size > START_MAX_BYTES) return finish(new Error('The start is too long.'))
      parts.push(part)
      if (end >= 0) finish(null, Buffer.concat(parts).toString('utf8'))
    }
    const onEnd = () => finish(null, Buffer.concat(parts).toString('utf8'))
    const timer = setTimeout(() => finish(new Error('No start came.')), START_WAIT_MS)
    input.on('data', onData)
    input.on('end', onEnd)
    input.on('error', finish)
  })
}

/**
 * Quits `store` once it has had nothing to do for `ms`: no turn, no card, nothing queued and no job running, counted
 * from now (the attach), the end of the last turn, message or job. Being watched or read changes nothing in the
 * store, so it does not count.
 */
export function idleRule(store: Store, o: { ms?: number } = {}): { stop(): void } {
  const ms = o.ms ?? IDLE_EXIT_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  let working = true
  let done = false
  const check = () => {
    if (done) return
    const s = store.get()
    const now = s.busy || s.card !== null || s.queue.length > 0 || (s.status.jobs ?? 0) > 0
    if (now) clearTimeout(timer)
    else if (working)
      timer = setTimeout(() => {
        done = true
        stop()
        void store.quit()
      }, ms)
    working = now
  }
  const unsubscribe = store.subscribe(check)
  const stop = () => {
    clearTimeout(timer)
    unsubscribe()
  }
  check()
  return { stop }
}
