import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { openContainment } from '../../src/safety/containment.js'
import { openSession } from '../../src/session/session.js'
import { createStore, type State } from '../../src/tui/store.js'
import {
  home,
  type Json,
  reply,
  scripted,
  stores,
  waitFor,
  withTempFolders,
  work,
} from './helpers.js'

// `@file` in a message attaches the file as the read tool gives it, through the turn's guard: a
// secret file raises the read card, a refusal says why and leaves the path, a range attaches its lines.

const KEY = 'sk-ant-api03-test0123456789abcdefghij'

withTempFolders()

async function makeStore(answers: Parameters<typeof scripted>[0], contain = false) {
  const { send, bodies } = scripted(answers)
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => send,
    secrets: () => [KEY],
    ...(contain && {
      contain: (sessionDir: string) => openContainment({ cwd: work, home, sessionDir }),
    }),
  })
  stores.push(store)
  return { store, bodies }
}

const notices = (s: State) => s.items.flatMap((i) => (i.kind === 'notice' ? [i.text] : []))
const inputOf = (body: Json | undefined) => JSON.stringify(body?.input)
const done = (s: State) => !s.busy && s.items.some((i) => i.kind === 'receipt')

test('@path#20-45 attaches those lines, numbered as read gives them, keys redacted; the message shows as typed', async () => {
  const lines = Array.from({ length: 60 }, (_, i) => `L${i + 1}x`)
  lines[29] = `token ${KEY}`
  await writeFile(join(work, 'notes.txt'), `${lines.join('\n')}\n`)
  await mkdir(join(work, 'docs'))
  const { store, bodies } = await makeStore([[reply('Read it.')]])
  store.submit('look at @notes.txt#20-45 and @docs and @nothing-here')
  await waitFor(store, done)
  const sent = inputOf(bodies[0])
  expect(sent).toContain('L20x')
  expect(sent).toContain('L45x')
  expect(sent).not.toContain('L19x')
  expect(sent).not.toContain('L46x')
  expect(sent).not.toContain(KEY)
  const user = store.get().items.find((i) => i.kind === 'user')
  expect(user).toMatchObject({ text: 'look at @notes.txt#20-45 and @docs and @nothing-here' })
  // A folder and a name that is no file stay as they were, said nothing about.
  expect(notices(store.get())).toEqual(['1 file attached: notes.txt#20-45.'])
  // Resumed, the message shows as it was typed, without the file read for it.
  await store.quit()
  const again = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work, resume: 'last' }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => scripted([]).send,
    secrets: () => [KEY],
  })
  stores.push(again)
  const replayed = again.get().items.find((i) => i.kind === 'user')
  expect(replayed).toMatchObject({ text: 'look at @notes.txt#20-45 and @docs and @nothing-here' })
})

test('a binary file is not attached: the reason is said and the path stays', async () => {
  await writeFile(join(work, 'blob.bin'), Buffer.from([0xff, 0xfe, 0x00, 0x81, 0x82]))
  const { store, bodies } = await makeStore([[reply('ok')]])
  store.submit('what is @blob.bin')
  await waitFor(store, done)
  expect(notices(store.get())).toEqual([
    expect.stringMatching(/^Not attached: blob\.bin: .*not .*text/),
  ])
  expect(inputOf(bodies[0])).toContain('what is @blob.bin')
  expect(inputOf(bodies[0])).not.toContain('<attached')
})

test('@.env raises the read card; no leaves it unread, with the reason', async (context) => {
  await writeFile(join(work, '.env'), 'DB_PASSWORD=hunter2-very-secret\n')
  const { store, bodies } = await makeStore([[reply('ok')]], true)
  const sandbox = await waitFor(store, (s) => s.header.sandbox !== 'starting' && s.header.sandbox)
  if (sandbox !== 'on') {
    if (process.env.STELLARATOR_REQUIRE_SANDBOX === '1') throw new Error('the sandbox cannot run')
    context.skip()
  }
  store.submit('use @.env')
  const card = await waitFor(store, (s) => s.card)
  expect(card.kind).toBe('read_secret')
  store.answer('no')
  await waitFor(store, done)
  expect(inputOf(bodies[0])).not.toContain('hunter2')
  expect(notices(store.get())).toEqual([
    expect.stringMatching(/^Not attached: \.env: The person did not allow reading /),
  ])
})

test('a file where credentials are kept is refused without a card', async (context) => {
  const { store, bodies } = await makeStore([[reply('ok')]], true)
  const sandbox = await waitFor(store, (s) => s.header.sandbox !== 'starting' && s.header.sandbox)
  if (sandbox !== 'on') {
    if (process.env.STELLARATOR_REQUIRE_SANDBOX === '1') throw new Error('the sandbox cannot run')
    context.skip()
  }
  // The device token's own folder, which containment hides from read and commands alike.
  await mkdir(join(home, 'auth'), { recursive: true })
  await writeFile(join(home, 'auth', 'credentials.json'), '{"token":"plt_secret_token"}')
  store.submit(`check @${join(home, 'auth', 'credentials.json')}`)
  await waitFor(store, done)
  expect(store.get().items.some((i) => i.kind === 'card')).toBe(false)
  expect(inputOf(bodies[0])).not.toContain('plt_secret_token')
  expect(notices(store.get())[0]).toMatch(
    /^Not attached: .*credentials\.json: .*credentials are kept/,
  )
})
