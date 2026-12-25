import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, vi } from 'vitest'
import { eventStreamResponse, type Send } from '../../src/providers/shared.js'
import { openSession } from '../../src/session/session.js'
import { createStore, type State, type Store } from '../../src/tui/store.js'

// What the interface's tests share: a fresh home and work folder per test, scripted provider
// answers, and waits on what the store shows. Each test file gets its own copy of this module, so
// the folders, the open stores and the id counter never leak between files.

export type Json = Record<string, unknown>

export let home: string
export let work: string
/** Every store a test made; each is quit after the test. */
export const stores: Store[] = []

/** Gives each test of the calling file a new home and work folder, and cleans up after it. */
export function withTempFolders(): void {
  beforeEach(async () => {
    // A short name: the service's socket is in it, and macOS's temporary folder takes 56 of its 100 bytes.
    home = await realpath(await mkdtemp(join(tmpdir(), 'st-home-')))
    // The project outside the temporary folder, which every project's commands may write: a repo there is not read.
    const base = (await realpath(tmpdir())).startsWith('/var/tmp') ? homedir() : '/var/tmp'
    work = await realpath(await mkdtemp(join(base, 'stellarator-work-')))
    vi.stubEnv('STELLARATOR_HOME', home)
  })
  afterEach(async () => {
    // A forced quit ends any job a test left running and frees each session's lock.
    for (const store of stores.splice(0)) await store.quit(true)
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
    await rm(work, { recursive: true, force: true })
  })
}

let ids = 0
export const call = (name: string, args: Json): Json => {
  const id = `call-${++ids}`
  return {
    type: 'function_call',
    id: `fc_${id}`,
    call_id: id,
    name,
    arguments: JSON.stringify(args),
    status: 'completed',
  }
}
export const reply = (text: string): Json => ({
  type: 'message',
  id: `msg_${++ids}`,
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
})

const USAGE = {
  input_tokens: 1000,
  output_tokens: 50,
  input_tokens_details: { cached_tokens: 800 },
}

/** One answer: its output items, its usage, and a gate the stream waits on before it completes. */
export interface Answer {
  output: Json[]
  usage?: Json
  hold?: Promise<void>
  /** Letters a text delta carries; 4 unless said. */
  chunk?: number
  /** Fields over the completed response's own, such as a cut reply's status. */
  response?: Json
}

/** An answer's frames as a provider streams them: each item added, its text in 4-letter deltas. */
async function* frames(answer: Answer, n: number, signal: AbortSignal) {
  for (const item of answer.output) {
    yield {
      type: 'response.output_item.added',
      item: item.type === 'message' ? { ...item, content: [] } : item,
    }
    if (item.type !== 'message') continue
    for (const part of item.content as { text: string }[]) {
      const size = answer.chunk ?? 4
      for (let i = 0; i < part.text.length; i += size) {
        yield {
          type: 'response.output_text.delta',
          item_id: item.id,
          delta: part.text.slice(i, i + size),
        }
      }
    }
  }
  if (answer.hold) {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) reject(signal.reason)
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      answer.hold?.then(resolve)
    })
  }
  yield {
    type: 'response.completed',
    response: {
      id: `gen-${n}`,
      status: 'completed',
      output: answer.output,
      usage: { ...USAGE, cost: 0.001, ...answer.usage },
      ...answer.response,
    },
  }
}

/** A provider that streams each answer in turn, keeping every request's body. */
export function scripted(answers: (Json[] | Answer)[]) {
  const bodies: Json[] = []
  const send: Send = async (request) => {
    const body = (await request.json()) as Json
    bodies.push(body)
    const n = bodies.length - 1
    const answer = answers[n]
    if (!answer) throw new Error(`no answer for request ${n}`)
    const script = Array.isArray(answer) ? { output: answer } : answer
    return eventStreamResponse(frames(script, n, request.signal))
  }
  return { send, bodies }
}

/** Resolves with the first truthy value `check` gives on the store's state, as it changes, within `ms`. */
export function waitFor<T>(store: Store, check: (s: State) => T, ms = 8000): Promise<T> {
  return new Promise((resolve, reject) => {
    let stop = () => {}
    const timer = setTimeout(() => {
      stop()
      reject(new Error(`timed out waiting for: ${check.toString()}`))
    }, ms)
    const test = () => {
      const value = check(store.get())
      if (!value) return
      clearTimeout(timer)
      stop()
      resolve(value)
    }
    stop = store.subscribe(test)
    test()
  })
}

/** Submits and waits for the store to be idle again. */
export async function run(store: Store, text: string): Promise<void> {
  store.submit(text)
  await waitFor(store, (s) => !s.busy)
}

/** A key the stores of `makeStore` mask. */
export const KEY = 'sk-ant-api03-test0123456789abcdefghij'

/** A promise a test opens when it chooses, to hold a stream or a step until then. */
export function gate(): { promise: Promise<void>; open(): void } {
  let open = () => {}
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open }
}

export type Options = Parameters<typeof createStore>[0]

/** A store on a new session of the work folder, unless one is given; quit after the test. */
export async function makeStore(send: Send, o: Partial<Options> = {}) {
  const session = o.session ?? (await openSession({ home, cwd: work }))
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session,
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => send,
    secrets: () => [KEY],
    ...o,
  })
  stores.push(store)
  return { store, session }
}
