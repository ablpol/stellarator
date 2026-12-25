import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, test, vi } from 'vitest'
import { askWhileBusy, type Send } from '../../src/providers/shared.js'
import type { AskRequest } from '../../src/safety/ask.js'
import { type Containment, openContainment } from '../../src/safety/containment.js'
import { openSession } from '../../src/session/session.js'
import { plainItem, runPlain } from '../../src/tui/plain.js'
import { createStore, type State, type Store } from '../../src/tui/store.js'
import { call, home, reply, scripted, stores, waitFor, withTempFolders, work } from './helpers.js'

// Plain mode driven by lines written into a stream, against a store whose provider streams
// scripted answers (the helpers the store tests use). Every wait is on the store or the output.

withTempFolders()

/** A store with no secrets to hide, on a new session of the work folder; quit after the test. */
async function makeStore(
  send: Send,
  secrets: string[] = [],
  o: { contain?: boolean; plain?: boolean } = {},
) {
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => send,
    secrets: () => secrets,
    ...(o.plain && { plain: true }),
    ...(o.contain && {
      contain: (sessionDir: string) => openContainment({ cwd: work, home, sessionDir }),
    }),
  })
  stores.push(store)
  return store
}

/** Plain mode on a stream of typed lines; `out` is everything it wrote. */
function plainOn(store: Store, terminal = false) {
  const input = Object.assign(new PassThrough(), terminal && { isTTY: true })
  let out = ''
  const done = runPlain(store, {
    input,
    write: (text) => {
      out += text
    },
  })
  return { input, done, out: () => out }
}

test('a turn prints its steps as words, the diff as - and + lines, the reply and the receipt', async () => {
  await writeFile(join(work, 'total.js'), 'const a = 1\nreturn s + i.price\n')
  const { send } = scripted([
    [reply('I will look.'), call('bash', { command: 'echo hi' })],
    [
      call('edit', {
        path: 'total.js',
        old_string: 'return s + i.price',
        new_string: 'return s + i.price * i.qty',
      }),
    ],
    [reply('Fixed: the **total** ignored quantity.')],
  ])
  const store = await makeStore(send)
  const plain = plainOn(store)
  plain.input.end('fix the total\n')
  await plain.done
  const out = plain.out()
  expect(out).toContain('I will look.')
  expect(out).toContain('step: bash echo hi (exit 0)')
  expect(out).toContain('step: edit total.js (+1 −1)')
  expect(out).toContain('  - return s + i.price\n  + return s + i.price * i.qty')
  expect(out).toContain('Fixed: the total ignored quantity.')
  expect(out).toMatch(/haiku-5\.5 · 2 steps · .* in, \d+% cached · .* out · \$[\d.]+ · \d+ s/)
  // The person's own line is on their screen already: it is not printed back.
  expect(out).not.toContain('you: fix the total')
  expect(out.startsWith('> ')).toBe(true)
  expect(out).not.toContain('\x1b')
  expect(store.get().exited).toBe(true)
})

test('a line ending in a backslash goes on to the next; a line typed while busy is queued', async () => {
  let open = () => {}
  const hold = new Promise<void>((resolve) => {
    open = resolve
  })
  const { send, bodies } = scripted([{ output: [reply('One.')], hold }, [reply('Two.')]])
  const store = await makeStore(send)
  const plain = plainOn(store)
  plain.input.write('first\\\nsecond\n')
  await waitFor(store, (s) => s.busy)
  plain.input.write('and then this\n')
  await waitFor(store, (s) => s.queue.length === 1)
  open()
  plain.input.end()
  await plain.done
  expect(JSON.stringify(bodies[0]?.input)).toContain('first\\nsecond')
  expect(JSON.stringify(bodies[1]?.input)).toContain('and then this')
  expect(plain.out()).toContain('One.')
  expect(plain.out()).toContain('Two.')
})

test('a line queued behind a turn that fails is printed as not sent, then sent at the end of input', async () => {
  let open = () => {}
  const hold = new Promise<void>((resolve) => {
    open = resolve
  })
  const { send: answer, bodies } = scripted([[reply('Second try.')]])
  let calls = 0
  const send: Send = async (request) => {
    if (++calls > 1) return answer(request)
    await hold
    throw new Error('the provider is down')
  }
  const store = await makeStore(send)
  const plain = plainOn(store)
  plain.input.write('first\n')
  await waitFor(store, (s) => s.busy)
  plain.input.write('and then this\n')
  await waitFor(store, (s) => s.queue.length === 1)
  open()
  await waitFor(store, (s) => !s.busy)
  plain.input.end()
  await plain.done
  const out = plain.out()
  expect(out).toContain('Not sent: and then this\n')
  expect(out.indexOf('Not sent: and then this')).toBeLessThan(out.indexOf('you: and then this'))
  expect(JSON.stringify(bodies[0]?.input)).toContain('and then this')
  expect(out).toContain('Second try.')
})

test('a line handed back before it starts is printed when it is sent again at the end of input', async () => {
  const { send: answer, bodies } = scripted([[reply('Bumped to 1.2.4.')]])
  let calls = 0
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => {
      if (++calls === 1) throw new Error('No key for anthropic.')
      return answer
    },
    secrets: () => [],
  })
  stores.push(store)
  const plain = plainOn(store)
  plain.input.end('bump the version\n')
  await plain.done
  const out = plain.out()
  expect(bodies).toHaveLength(1)
  // The log says it was not sent, then that it went after all, then the reply.
  expect(out.indexOf('Not sent: bump the version')).toBeLessThan(
    out.indexOf('you: bump the version'),
  )
  expect(out.indexOf('you: bump the version')).toBeLessThan(out.indexOf('Bumped to 1.2.4.'))
})

/** Plain mode reading from a terminal: the person sees and retypes what was not sent. */
const plainOnTerminal = (store: Store) => plainOn(store, true)
/** Past the time after a card prints in which a terminal's line is taken as typed ahead. */
const pastCardWait = () => new Promise((resolve) => setTimeout(resolve, 450))

test('in a terminal, a queued line the person stopped with ctrl+c is never sent at the end of input', async () => {
  let open = () => {}
  const hold = new Promise<void>((resolve) => {
    open = resolve
  })
  const { send, bodies } = scripted([{ output: [reply('Deploying.')], hold }, [reply('Pushed.')]])
  const store = await makeStore(send)
  const plain = plainOnTerminal(store)
  plain.input.write('deploy\n')
  await waitFor(store, (s) => s.busy)
  plain.input.write('and push to main\n')
  await waitFor(store, (s) => s.queue.length === 1)
  store.interrupt()
  open()
  await waitFor(store, (s) => !s.busy)
  plain.input.end()
  await plain.done
  expect(plain.out()).toContain('Not sent: and push to main\n')
  expect(bodies).toHaveLength(1)
  expect(plain.out()).not.toContain('Pushed.')
})

test('in a terminal, a queue behind a failed turn is printed as not sent and left to the person', async () => {
  let open = () => {}
  const hold = new Promise<void>((resolve) => {
    open = resolve
  })
  const { send: answer, bodies } = scripted([[reply('Second try.')]])
  let calls = 0
  const send: Send = async (request) => {
    if (++calls > 1) return answer(request)
    await hold
    throw new Error('the provider is down')
  }
  const store = await makeStore(send)
  const plain = plainOnTerminal(store)
  plain.input.write('first\n')
  await waitFor(store, (s) => s.busy)
  plain.input.write('and then this\n')
  await waitFor(store, (s) => s.queue.length === 1)
  open()
  await waitFor(store, (s) => !s.busy)
  plain.input.end()
  await plain.done
  expect(plain.out()).toContain('Not sent: and then this\n')
  expect(bodies).toHaveLength(0)
})

test('piped input: a queue an interrupt handed back is not sent again either', async () => {
  let open = () => {}
  const hold = new Promise<void>((resolve) => {
    open = resolve
  })
  const { send, bodies } = scripted([{ output: [reply('Deploying.')], hold }, [reply('Pushed.')]])
  const store = await makeStore(send)
  const plain = plainOn(store)
  plain.input.write('deploy\n')
  await waitFor(store, (s) => s.busy)
  plain.input.write('and push to main\n')
  await waitFor(store, (s) => s.queue.length === 1)
  store.interrupt()
  open()
  await waitFor(store, (s) => !s.busy)
  plain.input.end()
  await plain.done
  expect(plain.out()).toContain('Not sent: and push to main\n')
  expect(bodies).toHaveLength(1)
})

test('in a terminal, a line not sent and then typed again runs once', async () => {
  const { send: answer, bodies } = scripted([[reply('Done once.')], [reply('Done twice.')]])
  let calls = 0
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => {
      if (++calls === 1) throw new Error('No key for anthropic.')
      return answer
    },
    secrets: () => [],
  })
  stores.push(store)
  const plain = plainOnTerminal(store)
  plain.input.write('tag the release\n')
  await waitFor(store, (s) =>
    s.items.some((i) => i.kind === 'notice' && i.text === 'No key for anthropic.'),
  )
  plain.input.write('tag the release\n')
  await waitFor(store, (s) => s.items.some((i) => i.kind === 'receipt'))
  await waitFor(store, (s) => !s.busy)
  plain.input.end()
  await plain.done
  expect(bodies).toHaveLength(1)
  expect(plain.out()).not.toContain('Done twice.')
})

test('piped input: a line not sent and then given again runs once', async () => {
  const { send: answer, bodies } = scripted([[reply('Done once.')], [reply('Done twice.')]])
  let calls = 0
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => {
      if (++calls === 1) throw new Error('No key for anthropic.')
      return answer
    },
    secrets: () => [],
  })
  stores.push(store)
  const plain = plainOn(store)
  // The second line comes once the first is back as not sent, so it is the one given again.
  plain.input.write('tag the release\n')
  await vi.waitFor(() => expect(plain.out()).toContain('Not sent: tag the release'))
  plain.input.end('tag the release\n')
  await plain.done
  expect(bodies).toHaveLength(1)
  expect(plain.out()).not.toContain('Done twice.')
})

test('a rewound prompt is printed but never sent again, so the rewound edits stay undone', async () => {
  const { send, bodies } = scripted([
    [call('write', { path: 'a.txt', content: 'new' })],
    [reply('Written.')],
    [reply('Again.')],
  ])
  const store = await makeStore(send)
  const plain = plainOn(store)
  plain.input.write('write a file\n')
  await waitFor(store, (s) => s.items.some((i) => i.kind === 'receipt'))
  await waitFor(store, (s) => !s.busy)
  plain.input.write('/rewind\n')
  await waitFor(store, (s) => s.picker)
  // Row 1 keeps everything as it is; row 2 is the turn.
  plain.input.write('2\n')
  await waitFor(store, (s) =>
    s.items.some((i) => i.kind === 'notice' && i.text.startsWith('Rewound')),
  )
  plain.input.end()
  await plain.done
  expect(bodies).toHaveLength(2)
  expect(plain.out()).toContain('Rewound; the prompt was: write a file\n')
  expect(plain.out()).not.toContain('Not sent: write a file')
})

test("a write's changes far apart print with a line saying how many were skipped", async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`)
  await writeFile(join(work, 'long.txt'), `${lines.join('\n')}\n`)
  const changed = lines.map((l) => (l === 'line 2' ? 'two' : l === 'line 38' ? 'end' : l))
  const { send } = scripted([
    [call('read', { path: 'long.txt' })],
    [call('write', { path: 'long.txt', content: `${changed.join('\n')}\n` })],
    [reply('Done.')],
  ])
  const store = await makeStore(send)
  const plain = plainOn(store)
  plain.input.end('go\n')
  await plain.done
  expect(plain.out()).toContain(
    '  + two\n    line 3\n    line 4\n    line 5\n  … 29 unchanged lines\n    line 35\n',
  )
})

test('a message that starts with a path is shown once', async () => {
  const { send } = scripted([[reply('Fixed.')]])
  const store = await makeStore(send)
  const plain = plainOn(store)
  plain.input.end('/etc/hosts has a bad entry\n')
  await plain.done
  expect(plain.out().split('/etc/hosts has a bad entry')).toHaveLength(2)
  expect(plain.out()).toContain('Fixed.')
})

test('a typo of a command with words after it sends nothing, not even at the end of input', async () => {
  const { send, bodies } = scripted([[reply('Sent.')]])
  const store = await makeStore(send)
  const plain = plainOn(store)
  plain.input.end('/modle haiku\n')
  await plain.done
  expect(plain.out()).toContain(
    'Unknown command /modle. To send it as a message, start it with a space.',
  )
  expect(plain.out()).not.toContain('Not sent')
  expect(bodies).toHaveLength(0)
})

test('a command that held invisible characters is printed, not run, and not run at the end of input', async () => {
  const { send, bodies } = scripted([])
  const store = await makeStore(send)
  const plain = plainOn(store)
  plain.input.end('!echo ran\u200b\n')
  await plain.done
  expect(plain.out()).toContain(
    'Removed 1 invisible character from your command; it was not run: check it, then send it again.',
  )
  expect(plain.out()).toContain('Not sent: !echo ran\n')
  expect(plain.out()).not.toContain('\nran\n')
  expect(plain.out()).not.toContain('> > ')
  expect(bodies).toHaveLength(0)
})

test('a command given back is printed with its keys masked', async () => {
  const key = 'sk-live-0123456789abcdef'
  const store = await makeStore(scripted([]).send, [key])
  const plain = plainOn(store)
  plain.input.end(`!curl -H ${key}\u200b x\n`)
  await plain.done
  // Past the echo of the piped line itself, the key shows nowhere.
  const after = plain.out().slice(plain.out().indexOf('\n'))
  expect(after).toContain('Not sent: !curl -H **** x\n')
  expect(after).not.toContain(key)
})

test('a line left ending in a backslash at the end of input is still sent', async () => {
  const { send, bodies } = scripted([[reply('Got it.')]])
  const store = await makeStore(send)
  const plain = plainOn(store)
  plain.input.end('one\\\ntwo\\\n')
  await plain.done
  expect(JSON.stringify(bodies[0]?.input)).toContain('one\\ntwo')
  expect(plain.out()).toContain('Got it.')
})

test('shows from iPhone on a remote message, and remote on while reachable', async () => {
  const store = await makeStore(scripted([[reply('Done.')]]).send)
  const plain = plainOn(store, true)
  store.reachable(true)
  expect(plain.out()).toContain('Remote on.')
  expect(store.submitRemote('iPhone', 'hello there')).toBe(true)
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
  expect(plain.out()).toContain('from iPhone: hello there')
  expect(plain.out()).toContain('Done.')
  store.reachable(true)
  expect(plain.out().split('Remote on.')).toHaveLength(2)
  store.reachable(false)
  expect(plain.out()).toContain('Remote off.')
  plain.input.end()
  await plain.done
})

test('a line typed like a remote message is still printed back as from that device', async () => {
  const { send } = scripted([[reply('One.')], [reply('Two.')]])
  const store = await makeStore(send)
  const plain = plainOn(store, true)
  plain.input.write('same words\n')
  await waitFor(store, (s) => s.items.some((i) => i.kind === 'receipt'))
  store.submitRemote('iPhone', 'same words')
  await waitFor(store, (s) => s.items.filter((i) => i.kind === 'receipt').length === 2)
  // The typed line is on screen already; the one from afar is not, and is printed whole.
  expect(plain.out()).not.toContain('you: same words')
  expect(plain.out()).toContain('from iPhone: same words')
  plain.input.end()
  await plain.done
})

test('a card is a question answered on the next line; a wrong answer asks again', async () => {
  const store = await makeStore(scripted([]).send)
  const plain = plainOn(store)
  const request: AskRequest = {
    id: 'net:registry.npmjs.org',
    kind: 'network_host',
    title: 'registry.npmjs.org is not allowed for this project',
    command: 'pnpm add zod',
    target: 'registry.npmjs.org',
    sources: ['example.com/setup'],
    options: ['once', 'always', 'no'],
  }
  const answer = store.asker.ask(request, new AbortController().signal)
  await waitFor(store, (s) => s.card)
  expect(plain.out()).toContain(
    'Needs you: network: registry.npmjs.org is not allowed for this project\nhost  registry.npmjs.org\npnpm add zod\nAfter reading: example.com/setup\nAnswer y (once), a (always for this project) or n (no); or n and what to do instead: ',
  )
  plain.input.write('maybe\n')
  plain.input.write('a\n')
  expect(await answer).toBe('always')
  expect(plain.out().split('Needs you:')).toHaveLength(3)
  expect(plain.out()).toContain('Answered: network: registry.npmjs.org: always')
  plain.input.end()
  await plain.done
})

test('in a terminal, a line whose enter lands within 400 ms of the card does not answer it', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const store = await makeStore(scripted([]).send)
    const plain = plainOnTerminal(store)
    const request: AskRequest = {
      id: 'net:example.com',
      kind: 'network_host',
      title: 'example.com is not allowed for this project',
      target: 'example.com',
      sources: [],
      options: ['once', 'always', 'no'],
    }
    const answer = store.asker.ask(request, new AbortController().signal)
    await waitFor(store, (s) => s.card)
    // vi.waitFor would move the faked clock on as it polls: this waits without touching it.
    const printed = async (times: number) => {
      while (plain.out().split('Needs you:').length < times + 1) {
        await new Promise((resolve) => setImmediate(resolve))
      }
    }
    // Typed for what came before: the card asks again.
    vi.advanceTimersByTime(399)
    plain.input.write('y\n')
    await printed(2)
    expect(store.get().card).not.toBeNull()
    // The card printed again starts the wait again: a line just after it does not answer either.
    vi.advanceTimersByTime(399)
    plain.input.write('y\n')
    await printed(3)
    expect(store.get().card).not.toBeNull()
    vi.advanceTimersByTime(400)
    plain.input.write('n\n')
    expect(await answer).toBe('no')
    plain.input.end()
    await plain.done
  } finally {
    vi.useRealTimers()
  }
})

test("the real agent's request asks in plain mode's own form: y writes outside the project, n and words refuse", async () => {
  // Outside the project and the temporary folder, which the tools may write without asking.
  const base = realpathSync(tmpdir()).startsWith('/var/tmp') ? homedir() : '/var/tmp'
  const outside = realpathSync(mkdtempSync(join(base, 'stellarator-outside-')))
  try {
    const a = join(outside, 'a.txt')
    const b = join(outside, 'b.txt')
    const { send, bodies } = scripted([
      [call('write', { path: a, content: 'a\n' })],
      [call('write', { path: b, content: 'b\n' })],
      [reply('done')],
    ])
    const store = await makeStore(send, [], { contain: true })
    const plain = plainOn(store, true)
    plain.input.write('go\n')
    await waitFor(store, (s) => s.card?.target === a)
    expect(plain.out()).toContain(
      // The real path it is about, under the title: "always" remembers it.
      `Needs you: write: Write a file outside the project.\nfile  ${a}\nAnswer y (once), a (always for this project) or n (no); or n and what to do instead: `,
    )
    // In a terminal a line entered within 400 ms of the card is typed ahead, not its answer.
    await pastCardWait()
    plain.input.write('y\n')
    await waitFor(store, (s) => s.card?.target === b)
    await pastCardWait()
    plain.input.write('n keep it in the project\n')
    await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
    expect(readFileSync(a, 'utf8')).toBe('a\n')
    expect(existsSync(b)).toBe(false)
    expect(plain.out()).toContain(`Answered: write: ${a}: once`)
    expect(plain.out()).toContain(`Answered: write: ${b}: no, saying: keep it in the project`)
    expect(JSON.stringify(bodies[2]?.input)).toContain('keep it in the project')
    plain.input.end()
    await plain.done
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
})

test('/permissions is a numbered list, what is remembered after the mode, the folder and the sandbox; a number forgets it', async () => {
  const held = { hosts: ['github.com:443'], commands: [], writes: [], reads: [], folders: [] }
  const forgotten: string[] = []
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => scripted([]).send,
    secrets: () => [],
    contain: async () => ({
      sandbox: { platform: 'bwrap' },
      folder: {},
      folders: () => [],
      addFolder: async () => '',
      turn: () => {
        throw new Error('no turn in this test')
      },
      remembered: () => held,
      forget: async (_kind, value) => {
        forgotten.push(value)
      },
      close: async () => {},
    }),
  })
  stores.push(store)
  const plain = plainOn(store, true)
  plain.input.write('/permissions\n')
  await waitFor(store, (s) => s.picker)
  expect(plain.out()).toContain(
    'Permissions · enter changes or forgets one\n1. Mode (ask · shift+tab switches · Full access: /permissions full)\n',
  )
  expect(plain.out()).toContain(
    '.git read-only)\n4. network ·  github.com:443\nType a number, or nothing to close: ',
  )
  plain.input.write('4\n')
  await waitFor(store, (s) =>
    s.items.some((i) => i.kind === 'notice' && i.text.startsWith('Forgot')),
  )
  expect(forgotten).toEqual(['github.com:443'])
  expect(plain.out()).toContain('Forgot network · github.com:443; it asks again next time.')
  plain.input.end()
  await plain.done
})

test('a picker is numbered rows answered with a number', async () => {
  const store = await makeStore(scripted([]).send)
  const plain = plainOn(store)
  plain.input.write('/theme\n')
  await waitFor(store, (s) => s.picker)
  expect(plain.out()).toMatch(
    /1\. Night .*\n2\. Day .*\n3\. Auto .*\nType a number, or nothing to close: $/,
  )
  plain.input.write('2\n')
  await waitFor(store, (s) => s.theme === 'day')
  plain.input.end()
  await plain.done
})

test('a row’s detail of more than one line is printed indented under its row', async () => {
  // A sandbox that runs, so /config's Mode at start offers Auto, whose detail has two lines.
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => scripted([]).send,
    secrets: () => [],
    contain: async () =>
      ({
        sandbox: { platform: 'bwrap' },
        remembered: () => ({ hosts: [], commands: [], writes: [], reads: [], folders: [] }),
        folder: {},
        folders: () => [],
        close: async () => {},
      }) as unknown as Containment,
  })
  stores.push(store)
  const plain = plainOn(store)
  plain.input.write('/config\n')
  await waitFor(store, (s) => s.picker?.kind === 'config')
  plain.input.write('4\n')
  await waitFor(store, (s) => s.picker?.kind === 'mode')
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(plain.out()).toContain(
    "How much may it do without asking?\n1. Ask (Work inside this folder runs. Anything that steps outside asks first.)\n2. Auto (Nothing asks. It reaches any site and reads this folder's .env files.\n   It never leaves the sandbox: what would is refused and shown to you.)\nType a number, or nothing to close: ",
  )
  plain.input.end()
  await plain.done
})

test('/exit leaves without waiting for the end of the input', async () => {
  const store = await makeStore(scripted([]).send)
  const plain = plainOn(store)
  plain.input.write('/exit\n')
  await plain.done
  expect(store.get().exited).toBe(true)
})

test('input that ends while a card shows answers it no, and plain mode still leaves', async () => {
  const store = await makeStore(scripted([]).send)
  const plain = plainOn(store)
  const answer = store.asker.ask(
    {
      id: 'net:registry.npmjs.org',
      kind: 'network_host',
      title: 'registry.npmjs.org is not allowed for this project',
      command: 'npm install zod',
      target: 'registry.npmjs.org',
      sources: [],
      options: ['once', 'always', 'no'],
    },
    new AbortController().signal,
  )
  await waitFor(store, (s) => s.card)
  plain.input.end()
  expect(await answer).toBe('no')
  await plain.done
  expect(store.get().exited).toBe(true)
})

test('piped input is echoed after its prompt, so a log shows what was asked and answered', async () => {
  const store = await makeStore(scripted([[reply('Hello.')]]).send)
  const plain = plainOn(store)
  plain.input.end('hi there\n')
  await plain.done
  expect(plain.out()).toMatch(/^> hi there\n/)
})

test('two piped lines: each turn runs whole, and each line shows where it was taken', async () => {
  const store = await makeStore(
    scripted([[reply('First answer.')], [reply('Second answer.')]]).send,
  )
  const plain = plainOn(store)
  plain.input.end('one\ntwo\n')
  await plain.done
  const out = plain.out()
  expect(out).not.toContain('Interrupted')
  expect(out.indexOf('> one\n')).toBe(0)
  expect(out.indexOf('First answer.')).toBeLessThan(out.indexOf('two'))
  expect(out.indexOf('two')).toBeLessThan(out.indexOf('Second answer.'))
})

test('a wait is printed once, with why and when it tries again', async () => {
  const { send } = scripted([[reply('Done.')]])
  let asked = 0
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: (_model, _url, hooks) => async (request) =>
      askWhileBusy(
        async () =>
          asked++ === 0
            ? new Response('{}', { status: 429, headers: { 'retry-after': '12' } })
            : send(request),
        request.signal,
        async () => {},
        hooks?.onWait,
      ),
    secrets: () => [],
  })
  stores.push(store)
  const plain = plainOn(store)
  plain.input.end('go\n')
  await plain.done
  expect(plain.out()).toContain('Waiting: rate limited (429) · trying again in 12 s · 1 of 6\n')
  expect(plain.out()).toContain('Done.')
})

test('ctrl+o then enter lists the steps by number; a number prints that step whole', async () => {
  const { send } = scripted([
    [call('bash', { command: 'echo one' })],
    [call('bash', { command: 'echo two' })],
    [reply('Done.')],
  ])
  const store = await makeStore(send)
  const plain = plainOn(store)
  plain.input.write('go\n')
  await waitFor(store, (s) => s.items.some((i) => i.kind === 'receipt'))
  plain.input.write('\x0f\n')
  await waitFor(store, (s) => s.picker)
  expect(plain.out()).toMatch(/1\. bash {2}echo two \(exit 0\)\n2\. bash {2}echo one \(exit 0\)\n/)
  plain.input.write('2\n')
  await waitFor(store, (s) => s.items.at(-1)?.kind === 'expanded')
  plain.input.end()
  await plain.done
  expect(plain.out()).toContain('output of bash echo one:\nexit code: 0\none')
  // The ctrl+o echoed back is shown as a caret, not written raw.
  expect(plain.out()).not.toContain('\x0f')
})

test('a thought prints as its time in brackets', async () => {
  const { plainItem } = await import('../../src/tui/plain.js')
  expect(plainItem({ kind: 'thought', ms: 12_000, text: 'why' })).toBe('(thought for 12 s)')
  expect(plainItem({ kind: 'thought', ms: 400, text: '' })).toBe('(thought for 0.4 s)')
})

test('n and words answer a card no and send the words as what to do instead', async () => {
  const store = await makeStore(scripted([]).send)
  const plain = plainOn(store)
  const request: AskRequest = {
    id: 'net:registry.npmjs.org',
    kind: 'network_host',
    title: 'registry.npmjs.org is not allowed for this project',
    target: 'registry.npmjs.org',
    sources: [],
    options: ['once', 'no'],
  }
  const answer = store.asker.ask(request, new AbortController().signal)
  await waitFor(store, (s) => s.card)
  // Words after y are not an answer: the card asks again.
  plain.input.write('y please\n')
  plain.input.write('n use the local mirror\n')
  expect(await answer).toBe('no')
  expect(plain.out().split('Needs you:')).toHaveLength(3)
  expect(plain.out()).toContain(
    'Answered: network: registry.npmjs.org: no, saying: use the local mirror',
  )
  expect(store.get().queue[0]).toEqual({ text: 'use the local mirror', steer: true })
  // Asked outside a turn, the note waits in the queue for one: leaving is what ends this test.
  await store.quit()
  await plain.done
})

test("a card for the person's own files offers once or no: a is not an answer, and n with words says instead", async () => {
  const store = await makeStore(scripted([]).send)
  const plain = plainOn(store)
  const request: AskRequest = {
    id: 'person:src/a.py',
    kind: 'person_files',
    title: 'Let this command change files that hold your uncommitted work?',
    details: ['src/a.py: 45 uncommitted lines.', 'README.md: 15 uncommitted lines.'],
    command: 'git show HEAD:src/a.py > src/a.py',
    sources: [],
    options: ['once', 'no'],
  }
  const answer = store.asker.ask(request, new AbortController().signal)
  await waitFor(store, (s) => s.card)
  expect(plain.out()).toContain(
    'Needs you: your files: Let this command change files that hold your uncommitted work?\nsrc/a.py: 45 uncommitted lines.\nREADME.md: 15 uncommitted lines.\ngit show HEAD:src/a.py > src/a.py\nAnswer y (once) or n (no); or n and what to do instead: ',
  )
  // Never always: the card asks again.
  plain.input.write('a\n')
  plain.input.write('n keep my lines\n')
  expect(await answer).toBe('no')
  expect(plain.out().split('Needs you:')).toHaveLength(3)
  expect(plain.out()).toContain('Answered: your files: ')
  expect(store.get().queue[0]).toEqual({ text: 'keep my lines', steer: true })
  await store.quit()
  await plain.done
})

test('a !!command says its output was kept from the agent', () => {
  expect(
    plainItem({ kind: 'shell', command: 'cat notes', output: 'mine\n', code: 0, kept: true }),
  ).toBe('$ cat notes\nmine\nexit 0, kept from the agent')
  expect(plainItem({ kind: 'shell', command: 'ls', output: '', code: 1 })).toBe('$ ls\nexit 1')
})

test('a /btw aside prints as its question, then its answer', async () => {
  const { plainItem } = await import('../../src/tui/plain.js')
  expect(plainItem({ kind: 'aside', question: 'what is -n?', text: 'It **counts**.' })).toBe(
    'btw: what is -n?\nIt counts.',
  )
})

test('piped /review at the end of the input still runs: the git it runs first is work in progress', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: work, stdio: 'ignore' })
  git('init', '-q')
  await writeFile(join(work, 'a.txt'), 'one\n')
  const { send, bodies } = scripted([[reply('No findings.')]])
  const plain = plainOn(await makeStore(send))
  plain.input.end('/review\n')
  await plain.done
  expect(JSON.stringify(bodies[0]?.input)).toContain('a.txt')
  expect(plain.out()).toContain('No findings.')
})

test('plain mode never reads a key into a picker: it prints the line and closes the picker', async () => {
  const real = await makeStore(scripted([]).send)
  const handler = vi.fn(async () => {})
  // A picker with a field, as a later command will open it, on the real store's own ctx-less path.
  const listeners = new Set<() => void>()
  let picker: State['picker'] = null
  const store: Store = {
    ...real,
    get: () => ({ ...real.get(), picker }),
    subscribe: (listener) => {
      listeners.add(listener)
      const stop = real.subscribe(listener)
      return () => {
        listeners.delete(listener)
        stop()
      }
    },
    pick: (id) => {
      picker = null
      for (const listener of listeners) listener()
      if (id !== null) void handler()
    },
  }
  const plain = plainOn(store)
  picker = { kind: 'key', title: 'Your key', input: 'masked', rows: [] }
  for (const listener of listeners) listener()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(plain.out()).toContain(
    'Your key\nA key cannot be typed here, where it would show. Run: stellarator login key <provider>\n',
  )
  expect(store.get().picker).toBeNull()
  // What is typed next is a chat line, never taken as a key.
  plain.input.write('zq9-head-0123456789-4f2a\n')
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(handler).not.toHaveBeenCalled()
  plain.input.write('/exit\n')
  await plain.done
})

test('a picker’s body is printed under its title in plain mode', async () => {
  // The trust question, as a store at a terminal opens it.
  const asking = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => scripted([]).send,
    secrets: () => [],
    trust: { now: undefined, set: async () => {} },
  })
  stores.push(asking)
  const shown = plainOn(asking, true)
  void asking.askTrust()
  await waitFor(asking, (s) => s.picker)
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(shown.out()).toContain(
    'Stellarator reads AGENTS.md and the files here, and the agent acts on what they say.\n1. Yes, I trust it (remembered for this folder)\n2. No (open it in Ask, without its instruction files)\n',
  )
  expect(shown.out()).toMatch(/Do you trust this folder\? {3}.*\nStellarator reads/)
  shown.input.end('/exit\n')
  await shown.done
})

test('with piped input nothing is asked, and an absent answer loads the files as -p does', async () => {
  await writeFile(join(work, 'AGENTS.md'), 'Rule one.')
  const { send, bodies } = scripted([[reply('Done.')]])
  const set = vi.fn(async () => {})
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => send,
    secrets: () => [],
    piped: true,
    trust: { now: undefined, set },
  })
  stores.push(store)
  expect(store.get().folder.trusted).toBe(true)
  await store.askTrust()
  expect(store.get().picker).toBeNull()
  const plain = plainOn(store)
  plain.input.end('read the rules\n')
  await plain.done
  expect(String(bodies[0]?.instructions)).toContain('Rule one.')
  expect(set).not.toHaveBeenCalled()
  // A recorded No stays No.
  const no = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session: await openSession({ home, cwd: work }),
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => send,
    secrets: () => [],
    piped: true,
    trust: { now: false, set },
  })
  stores.push(no)
  expect(no.get().folder.trusted).toBe(false)
})

test('an Auto entry prints as its lines, in plain mode too', () => {
  expect(plainItem({ kind: 'auto', ok: true, title: 'reach api.github.com:443', lines: [] })).toBe(
    '✓ auto · reach api.github.com:443',
  )
  expect(
    plainItem({
      kind: 'auto',
      ok: false,
      title: 'write /etc/x',
      lines: [
        'It is outside this folder and the folders you added.',
        '/allow or ctrl+t to allow it',
      ],
    }),
  ).toBe(
    '▲ auto refused · write /etc/x\n  It is outside this folder and the folders you added.\n  /allow or ctrl+t to allow it',
  )
})

// ---- Full access's card ----

const FULL_BODY = [
  'The sandbox goes off. Commands run with your rights: they can read your keys',
  'and password stores, change or delete any file you can, and reach any address.',
  'Nothing asks. It lasts until you switch back or leave, and is never remembered.',
]

test('piped input does not answer the card', async () => {
  // The store takes its input as a terminal's; only plain mode sees the pipe, as a second guard.
  const store = await makeStore(scripted([[reply('a message, not an answer')]]).send)
  const plain = plainOn(store)
  store.setMode('full', 'local')
  await waitFor(store, (s) => s.items.some((i) => i.kind === 'card'))
  plain.input.end('y\n')
  await plain.done
  expect(plain.out()).toContain(
    'Needs you: Turn on Full access?\nFull access is not turned on from piped input. Start with --mode full.\n',
  )
  expect(plain.out()).toContain('Answered: confirm: Turn on Full access?: no')
  expect(store.get().status.full).toBe(false)
  expect(plain.out()).toContain('a message, not an answer')
})

test('at a terminal plain mode prints the card and takes a typed y or n', async () => {
  const store = await makeStore(scripted([]).send)
  const plain = plainOn(store, true)
  store.setMode('full', 'local')
  await waitFor(store, (s) => s.card?.kind === 'confirm')
  expect(plain.out()).toContain(
    `Needs you: Turn on Full access?\n${FULL_BODY.join('\n')}\ny turn it on · n stay in ask: `,
  )
  await pastCardWait()
  // A note is not an answer here: the card asks again.
  plain.input.write('n not now\n')
  const asked = () => plain.out().split('Needs you: Turn on Full access?').length - 1
  while (asked() < 2) await new Promise((resolve) => setImmediate(resolve))
  expect(store.get().card?.kind).toBe('confirm')
  plain.input.write('n\n')
  await waitFor(store, (s) => s.card === null)
  expect(store.get().status.full).toBe(false)
  store.setMode('full', 'local')
  await waitFor(store, (s) => s.card?.kind === 'confirm')
  await pastCardWait()
  plain.input.write('y\n')
  await waitFor(store, (s) => s.status.full)
  expect(plain.out()).toContain('Answered: confirm: Turn on Full access?: yes')
  plain.input.end()
  await plain.done
})

test('plain mode lists what Auto refused by number, prints the card and takes a typed answer', async () => {
  const store = await makeStore(scripted([[reply('told')]]).send, [], {
    contain: true,
    plain: true,
  })
  const plain = plainOn(store, true)
  await waitFor(store, (s) => s.header.sandbox !== 'starting')
  if (store.get().header.sandbox !== 'on') return
  store.setMode('auto', 'local')
  const refuse = (id: string, target: string) =>
    store.asker.ask(
      {
        id,
        kind: 'write_outside',
        title: 'Write a file outside the project.',
        target,
        sources: [],
        options: ['once', 'no'],
        later: { sources: () => [], now: () => 'same' },
      },
      new AbortController().signal,
    )
  expect(await refuse('a', '/etc/a')).toBe('no')
  expect(await refuse('b', '/etc/b')).toBe('no')
  plain.input.write('/allow\n')
  await waitFor(store, (s) => s.picker)
  expect(plain.out()).toContain(
    'What Auto refused\n1. write /etc/b (It is outside this folder and the folders you added.)\n2. write /etc/a',
  )
  plain.input.write('2\n')
  await waitFor(store, (s) => s.card)
  expect(plain.out()).toContain(
    'Needs you: write: Write a file outside the project.\nfile  /etc/a\nAnswer y (once) or n (no); or n and what to do instead: ',
  )
  await pastCardWait()
  plain.input.write('y\n')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'text'))
  expect(plain.out()).toContain('you: I allow this, this one time: write /etc/a')
  expect(await refuse('a', '/etc/a')).toBe('no')
  plain.input.end()
  await plain.done
})

test("piped input makes no folder for /add-dir: the card's line says so", async () => {
  const notes = `${work}-notes`
  const store = await makeStore(scripted([]).send, [], { contain: true })
  const plain = plainOn(store)
  plain.input.end(`/add-dir ${notes}\n`)
  await plain.done
  expect(plain.out()).toContain(
    `Needs you: ${notes} is not there. Make it and add it?\nNothing was made: make the folder first.\n`,
  )
  expect(existsSync(notes)).toBe(false)
})
