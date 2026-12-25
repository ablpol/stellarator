import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, test, vi } from 'vitest'
import { type Agent, type Card, hostedAgents, type RunEvent } from '../../src/polytrope/agents.js'
import { PolytropeError } from '../../src/polytrope/api.js'
import type { Containment } from '../../src/safety/containment.js'
import { openSession } from '../../src/session/session.js'
import { runPlain } from '../../src/tui/plain.js'
import { createStore, type HostedAgents, type State } from '../../src/tui/store.js'
import { home, reply, run, scripted, stores, waitFor, withTempFolders, work } from './helpers.js'

// Hosted Polytrope agents in the interface: `@name message` sends to one and follows its run, its
// send and post cards are answered inline through the decide route, and esc stops following only.

const KEY = 'sk-ant-api03-test0123456789abcdefghij'

withTempFolders()

const SCOUT: Agent = { id: 'ag_1', name: 'scout', state: 'idle' }
const SEND_CARD = {
  approvalId: 'ap_1',
  name: 'gmail_send_email',
  category: 'send',
  summary: 'Email to bob@example.com',
  expiresAt: '2026-11-23T12:00:00Z',
}
const asCard = (p: typeof SEND_CARD): Card => ({
  id: p.approvalId,
  toolName: p.name,
  category: p.category,
  summary: p.summary,
  expiresAt: p.expiresAt,
})

/** A fake Polytrope: `script` plays the run, given the follow options; every call is recorded. */
function fakeAgents(
  script: (o: Parameters<HostedAgents['follow']>[0]) => ReturnType<HostedAgents['follow']>,
  o: { list?: () => Promise<Agent[]>; now?: Card | 'decided' | null } = {},
) {
  const calls: string[] = []
  const agents: HostedAgents = {
    list: o.list ?? (async () => [SCOUT]),
    async send(id, text) {
      calls.push(`send ${id} ${text}`)
      return { runId: 'run_1' }
    },
    follow: script,
    async cardNow(id) {
      calls.push(`cardNow ${id}`)
      return o.now === undefined ? asCard(SEND_CARD) : o.now
    },
    async decide(id, decision) {
      calls.push(`decide ${id} ${decision}`)
      return 'decided'
    },
    async receipt() {
      return '3 steps · 2.1 s · $0.004'
    },
    async parkedLine() {
      return 'Your plan is used up.'
    },
  }
  return { agents, calls }
}

async function makeStore(
  agents: HostedAgents,
  answers: Parameters<typeof scripted>[0] = [],
  extra: Partial<Parameters<typeof createStore>[0]> = {},
) {
  const session = await openSession({ home, cwd: work })
  const { send, bodies } = scripted(answers)
  const store = createStore({
    version: '0.1.0',
    home,
    cwd: work,
    session,
    model: 'anthropic/claude-haiku-5-5',
    sendFor: () => send,
    secrets: () => [KEY],
    agents,
    ...extra,
  })
  stores.push(store)
  return { store, bodies }
}

const ev = (seq: number, type: string, payload: Record<string, unknown> = {}): RunEvent => ({
  seq,
  type,
  payload,
})
const notices = (s: State) => s.items.flatMap((i) => (i.kind === 'notice' ? [i.text] : []))

test('@name sends to the hosted agent and follows its run: text, steps, an inline card decided, the receipt', async () => {
  const { agents, calls } = fakeAgents(async (o) => {
    await o.onEvent(ev(1, 'run.started'))
    await o.onEvent(ev(2, 'text.delta', { delta: 'Looking at the run.\n\n' }))
    await o.onEvent(ev(3, 'tool.call', { name: 'search_runs', title: 'Searched last night' }))
    await o.onEvent(ev(4, 'approval.requested', SEND_CARD))
    expect(await o.onPause([ev(4, 'approval.requested', SEND_CARD)])).toBe(true)
    await o.onEvent(ev(5, 'text.delta', { delta: `Sent. The key was ${KEY}.` }))
    await o.onEvent(ev(6, 'run.finished'))
    return 'finished'
  })
  const { store, bodies } = await makeStore(agents)
  store.submit('@scout check the overnight run')
  const card = await waitFor(store, (s) => s.card)
  expect(card).toMatchObject({ kind: 'agent', options: ['once', 'no'] })
  expect(card.title).toBe('scout asks to send (gmail_send_email)')
  expect(card.command).toBe('Email to bob@example.com')
  store.answer('once')
  await waitFor(store, (s) => !s.busy)
  const s = store.get()
  expect(calls).toEqual([
    'send ag_1 check the overnight run',
    'cardNow ap_1',
    'decide ap_1 approve',
  ])
  // Nothing went to the model: the message was the agent's.
  expect(bodies).toHaveLength(0)
  expect(s.items.map((i) => i.kind)).toEqual(['user', 'text', 'step', 'card', 'text', 'receipt'])
  expect(s.items[0]).toMatchObject({ kind: 'user', text: '@scout check the overnight run' })
  expect(s.items[2]).toMatchObject({
    kind: 'step',
    step: { name: 'search_runs', summary: 'Searched last night' },
  })
  expect(s.items[4]).toMatchObject({ kind: 'text', markdown: 'Sent. The key was ****.' })
  expect(s.items[5]).toMatchObject({
    kind: 'receipt',
    line: 'scout · 3 steps · 2.1 s · $0.004 · 1 crossing',
  })
})

test('n denies; a note is never taken on an agent card; a card changed in Polytrope is shown again', async () => {
  let shown = 0
  const changed = { ...SEND_CARD, summary: 'Email to eve@example.com' }
  const { agents, calls } = fakeAgents(
    async (o) => {
      expect(await o.onPause([ev(1, 'approval.requested', SEND_CARD)])).toBe(true)
      return 'finished'
    },
    { now: asCard(changed) },
  )
  // The second look finds the card as shown the second time.
  const cardNow = agents.cardNow
  agents.cardNow = async (id) => (++shown === 1 ? cardNow(id) : asCard(changed))
  const { store } = await makeStore(agents)
  store.submit('@SCOUT go')
  await waitFor(store, (s) => s.card)
  store.answer('no', 'do something else')
  const again = await waitFor(store, (s) => s.card?.command?.includes('eve') && s.card)
  expect(notices(store.get())).toContain('The card changed in Polytrope.')
  expect(again.kind).toBe('agent')
  store.answer('no')
  await waitFor(store, (s) => !s.busy)
  expect(calls.filter((c) => c.startsWith('decide'))).toEqual(['decide ap_1 deny'])
  expect(store.get().queue).toEqual([])
  expect(store.get().items.some((i) => i.kind === 'card' && i.note)).toBe(false)
  // Only what was sent is recorded, with the card's summary to tell it from the one not sent.
  expect(store.get().items.filter((i) => i.kind === 'card')).toMatchObject([
    {
      answer: 'no',
      request: { target: 'scout asks to send (gmail_send_email): Email to eve@example.com' },
    },
  ])
})

test('a card decided in Polytrope meanwhile, or whose decide fails, leaves no record of an answer sent', async () => {
  const decided = fakeAgents(
    async (o) => {
      await o.onPause([ev(1, 'approval.requested', SEND_CARD)])
      return 'finished'
    },
    { now: 'decided' },
  )
  const late = fakeAgents(async (o) => {
    await o.onPause([ev(1, 'approval.requested', SEND_CARD)])
    return 'finished'
  })
  late.agents.decide = async () => 'already_decided'
  const failed = fakeAgents(async (o) => {
    await o.onPause([ev(1, 'approval.requested', SEND_CARD)])
    return 'finished'
  })
  failed.agents.decide = async () => {
    throw new PolytropeError(503, 'unavailable', 'Polytrope is restarting.')
  }
  for (const { agents } of [decided, late, failed]) {
    const { store } = await makeStore(agents)
    store.submit('@scout go')
    await waitFor(store, (s) => s.card)
    store.answer('once')
    await waitFor(store, (s) => !s.busy)
    expect(store.get().items.filter((i) => i.kind === 'card')).toEqual([])
  }
})

test('a decide that fails says the answer may not have reached Polytrope, then the error', async () => {
  const { agents } = fakeAgents(async (o) => {
    await o.onPause([ev(1, 'approval.requested', SEND_CARD)])
    return 'finished'
  })
  agents.decide = async () => {
    throw new PolytropeError(503, 'unavailable', 'Polytrope is restarting.')
  }
  const { store } = await makeStore(agents)
  store.submit('@scout go')
  await waitFor(store, (s) => s.card)
  store.answer('once')
  await waitFor(store, (s) => !s.busy)
  const said = notices(store.get())
  const warned = said.indexOf(
    'Your answer may not have reached Polytrope; the card still waits there.',
  )
  expect(warned).toBeGreaterThanOrEqual(0)
  expect(said.slice(warned + 1).some((n) => n.includes('Polytrope is restarting.'))).toBe(true)
})

test('esc stops following without deciding the card; the run goes on in Polytrope', async () => {
  const { agents, calls } = fakeAgents(async (o) => {
    await o.onPause([ev(1, 'approval.requested', SEND_CARD)])
    return 'finished'
  })
  const { store } = await makeStore(agents)
  store.submit('@scout go')
  await waitFor(store, (s) => s.card)
  store.interrupt(false)
  await waitFor(store, (s) => !s.busy)
  expect(store.get().card).toBeNull()
  expect(calls.filter((c) => !c.startsWith('send'))).toEqual([])
  expect(notices(store.get())).toContain(
    'Stopped following scout. The run goes on in Polytrope, where its cards wait.',
  )
})

test('a card the terminal does not answer, and a question, wait for Polytrope', async () => {
  const pay = { ...SEND_CARD, name: 'stripe_pay', category: 'pay' }
  const { agents, calls } = fakeAgents(async (o) =>
    (await o.onPause([
      ev(1, 'approval.requested', pay),
      ev(2, 'approval.requested', { approvalId: 'ap_2', name: 'ask_user' }),
    ]))
      ? 'finished'
      : 'waiting',
  )
  const { store } = await makeStore(agents)
  store.submit('@scout pay it')
  await waitFor(store, (s) => !s.busy)
  expect(store.get().card).toBeNull()
  expect(calls).toEqual(['send ag_1 pay it'])
  expect(notices(store.get())).toEqual([
    'scout asks to pay (stripe_pay): Email to bob@example.com. Answer it in Polytrope.',
    'scout asks a question: answer it in Polytrope.',
    'The run waits for you in Polytrope.',
  ])
})

test('@ a name no agent has is a message for the model; not signed in, too', async () => {
  const { agents } = fakeAgents(async () => 'finished')
  const { store, bodies } = await makeStore(agents, [[reply('Hi.')], [reply('Hi again.')]])
  store.submit('@nobody hello')
  await waitFor(store, (s) => !s.busy && s.items.some((i) => i.kind === 'receipt'))
  expect(JSON.stringify(bodies[0]?.input)).toContain('@nobody hello')
  agents.list = async () => {
    throw new PolytropeError(401, 'not_signed_in', 'Not signed in.')
  }
  // The list is kept for a minute: a new store asks again.
  const other = await makeStore(agents, [[reply('Hi.')]])
  other.store.submit('@scout hello')
  await waitFor(other.store, (s) => s.items.some((i) => i.kind === 'receipt'))
  expect(JSON.stringify(other.bodies[0]?.input)).toContain('@scout hello')
})

test('/agents lists the agents; enter puts @name in the input', async () => {
  const { agents } = fakeAgents(async () => 'finished', {
    list: async () => [SCOUT, { id: 'ag_2', name: 'night owl', state: 'running' }],
  })
  const { store } = await makeStore(agents)
  store.submit('/agents')
  const picker = await waitFor(store, (s) => s.picker)
  expect(picker.rows).toEqual([
    { id: 'ag_1', label: 'scout', detail: 'idle' },
    { id: 'ag_2', label: 'night owl', detail: 'running' },
  ])
  store.pick('ag_2')
  // A name with a space goes by its id.
  expect(await waitFor(store, (s) => s.draft)).toBe('@ag_2 ')
})

test('plain mode: the card asks y (approve) or n (deny), and n with words is not an answer', async () => {
  const { agents, calls } = fakeAgents(async (o) => {
    await o.onPause([ev(1, 'approval.requested', SEND_CARD)])
    return 'finished'
  })
  const { store } = await makeStore(agents)
  const input = Object.assign(new PassThrough(), { isTTY: true })
  let out = ''
  const done = runPlain(store, {
    input,
    write: (text) => {
      out += text
    },
  })
  input.write('@scout go\n')
  await waitFor(store, (s) => s.card)
  // In a terminal, a line that lands within CARD_WAIT_MS of the card was typed before it.
  await new Promise((r) => setTimeout(r, 450))
  input.write('n not now\n')
  await waitFor(store, () => out.split('Needs you: agent:').length === 3)
  await new Promise((r) => setTimeout(r, 450))
  input.write('n\n')
  await waitFor(store, (s) => s.items.some((i) => i.kind === 'receipt'))
  input.end()
  await done
  expect(out).toContain(
    'Needs you: agent: scout asks to send (gmail_send_email)\nEmail to bob@example.com\nAnswer y (approve) or n (deny): ',
  )
  expect(out.split('Needs you: agent:')).toHaveLength(3)
  expect(out).toContain(
    'Answered: agent: scout asks to send (gmail_send_email): Email to bob@example.com: denied',
  )
  expect(calls).toContain('decide ap_1 deny')
})

test('@name while the agent works waits in the input; a name no agent has queues for the model', async () => {
  let release = () => {}
  const { agents } = fakeAgents(async (o) => {
    await new Promise<void>((done) => {
      release = done
      o.signal.addEventListener('abort', () => done())
    })
    return 'finished'
  })
  const { store } = await makeStore(agents, [[reply('Hi.')]])
  store.submit('@scout first')
  await waitFor(store, (s) => s.busy && s.items.some((i) => i.kind === 'user'))
  store.submit('@scout second')
  expect(store.get().draft).toBe('@scout second')
  expect(notices(store.get())).toContain(
    'A message to scout goes once the work in progress ends: press esc to stop it, or send it then.',
  )
  store.submit('@nobody third')
  expect(store.get().queue.map((q) => q.text)).toEqual(['@nobody third'])
  release()
  await waitFor(store, (s) => s.items.some((i) => i.kind === 'text' && i.markdown === 'Hi.'))
})

test('@name while the agent works, before any list of agents arrived, asks for the list before deciding', async () => {
  let listed = (_: Agent[]) => {}
  let asked = 0
  const { agents } = fakeAgents(async () => 'finished', {
    list: () => {
      asked++
      return new Promise((done) => {
        listed = done
      })
    },
  })
  let release = () => {}
  const hold = new Promise<void>((done) => {
    release = done
  })
  const { store } = await makeStore(agents, [{ output: [reply('Hi.')], hold }])
  store.submit('hello')
  await waitFor(store, (s) => s.busy)
  store.submit('@scout second')
  // Not queued for the model on a guess: it waits for the list.
  expect(store.get().queue).toEqual([])
  await waitFor(store, () => asked === 1)
  listed([SCOUT])
  expect(await waitFor(store, (s) => s.draft)).toBe('@scout second')
  expect(store.get().queue).toEqual([])
  expect(notices(store.get())).toContain(
    'A message to scout goes once the work in progress ends: press esc to stop it, or send it then.',
  )
  release()
  await waitFor(store, (s) => !s.busy)
})

test('@name while the agent works, when the list cannot be had, comes back with a way to send it', async () => {
  const { agents } = fakeAgents(async () => 'finished', {
    list: async () => {
      throw new Error('network down')
    },
  })
  let release = () => {}
  const hold = new Promise<void>((done) => {
    release = done
  })
  const { store } = await makeStore(agents, [{ output: [reply('Hi.')], hold }])
  store.submit('hello')
  await waitFor(store, (s) => s.busy)
  store.submit('@nobody second')
  expect(await waitFor(store, (s) => s.draft)).toBe('@nobody second')
  expect(store.get().queue).toEqual([])
  expect(notices(store.get())).toContain(
    'Could not list your Polytrope agents; send it again, or start it with a space to send it to the model.',
  )
  release()
  await waitFor(store, (s) => !s.busy)
})

test('plain mode: @name while the agent works is not queued for the model before the list arrives', async () => {
  const { agents } = fakeAgents(async () => 'finished', {
    list: async () => {
      throw new Error('network down')
    },
  })
  let release = () => {}
  const hold = new Promise<void>((done) => {
    release = done
  })
  const { store, bodies } = await makeStore(agents, [{ output: [reply('Hi.')], hold }])
  const input = Object.assign(new PassThrough(), { isTTY: true })
  let out = ''
  const done = runPlain(store, {
    input,
    write: (text) => {
      out += text
    },
  })
  input.write('hello\n')
  await waitFor(store, (s) => s.busy)
  input.write('@nobody second\n')
  await waitFor(store, () => out.includes('Not sent: @nobody second'))
  release()
  await waitFor(store, (s) => !s.busy)
  input.end()
  await done
  expect(bodies).toHaveLength(1)
  expect(out).toContain('Could not list your Polytrope agents; send it again')
})

test('@name naming a file here and an agent comes back saying how to name each; @agent:name and @./name choose', async () => {
  writeFileSync(join(work, 'scout'), 'a file named as the agent\n')
  const { agents, calls } = fakeAgents(async () => 'finished')
  const { store, bodies } = await makeStore(agents, [[reply('Read it.')]])
  store.submit('@scout look')
  expect(await waitFor(store, (s) => s.draft)).toBe('@scout look')
  expect(notices(store.get())).toContain(
    '@scout is a file here and one of your agents: write @./scout for the file or @agent:scout for the agent.',
  )
  expect(calls).toEqual([])
  expect(bodies).toHaveLength(0)
  await waitFor(store, (s) => !s.busy)
  store.takeDraft()
  await run(store, '@agent:scout look')
  expect(calls).toEqual(['send ag_1 look'])
  await run(store, '@./scout look')
  expect(JSON.stringify(bodies[0]?.input)).toContain('a file named as the agent')
  // @agent: naming no agent comes back rather than going to the model.
  await run(store, '@agent:nobody look')
  expect(store.get().draft).toBe('@agent:nobody look')
  expect(notices(store.get())).toContain(
    'None of your Polytrope agents is named nobody: /agents lists them.',
  )
  expect(bodies).toHaveLength(1)
})

test('signed out, an @ word that names no file says it went to the model; one that names a file does not', async () => {
  writeFileSync(join(work, 'plan.md'), 'the plan\n')
  const { agents } = fakeAgents(async () => 'finished', {
    list: async () => {
      throw new PolytropeError(401, 'not_signed_in', 'Not signed in.')
    },
  })
  const { store, bodies } = await makeStore(agents, [[reply('Hi.')], [reply('Read.')]])
  await run(store, '@scout hello')
  expect(JSON.stringify(bodies[0]?.input)).toContain('@scout hello')
  expect(notices(store.get())).toEqual(['Not signed in to Polytrope; sent to the model.'])
  await run(store, '@plan.md read it')
  expect(bodies).toHaveLength(2)
  expect(notices(store.get()).filter((n) => n.startsWith('Not signed in'))).toHaveLength(1)
})

test('a long agent card shows its whole summary at 40 columns, and ctrl+o prints it', async () => {
  const summary = `Email to bob@example.com: ${'the overnight run failed on the third step again, '.repeat(4)}end.`
  const long = { ...SEND_CARD, summary }
  const { agents } = fakeAgents(
    async (o) => {
      await o.onPause([ev(1, 'approval.requested', long)])
      return 'finished'
    },
    { now: asCard(long) },
  )
  const { store } = await makeStore(agents)
  store.submit('@scout go')
  const card = await waitFor(store, (s) => s.card)
  expect(card.title).toBe('scout asks to send (gmail_send_email)')
  expect(card.command).toBe(summary)
  const { cardLines } = await import('../../src/tui/view/Card.js')
  const shown = cardLines(card, 40)
    .map((l) => l.map((x) => x.text).join(''))
    .join('\n')
  expect(shown).not.toContain('more line')
  expect(shown.replace(/[\s│]+/g, '')).toContain(summary.replace(/\s+/g, ''))
  store.expandStep()
  expect(notices(store.get()).at(-1)).toContain(summary)
  store.interrupt(false)
  await waitFor(store, (s) => !s.busy)
})

test('a card whose fields come back as other than strings still reads as shown when they say the same', async () => {
  const numbered = { ...SEND_CARD, summary: 42 }
  const { agents, calls } = fakeAgents(
    async (o) => {
      await o.onPause([ev(1, 'approval.requested', numbered)])
      return 'finished'
    },
    { now: { ...asCard(SEND_CARD), summary: 42 } as unknown as Card },
  )
  const { store } = await makeStore(agents)
  store.submit('@scout go')
  await waitFor(store, (s) => s.card)
  store.answer('once')
  await waitFor(store, (s) => !s.busy || s.items.some((i) => i.kind === 'notice'))
  expect(notices(store.get())).not.toContain('The card changed in Polytrope.')
  await waitFor(store, (s) => !s.busy)
  expect(calls).toContain('decide ap_1 approve')
})

test('plain mode with piped input: an agent card is printed, not answered, and following stops', async () => {
  const { agents, calls } = fakeAgents(async (o) => {
    await o.onPause([ev(1, 'approval.requested', SEND_CARD)])
    return 'finished'
  })
  const { store } = await makeStore(agents)
  const input = new PassThrough()
  let out = ''
  const done = runPlain(store, {
    input,
    write: (text) => {
      out += text
    },
  })
  input.write('@scout go\n')
  await waitFor(store, (s) =>
    s.items.some((i) => i.kind === 'notice' && i.text.startsWith('Stopped following')),
  )
  input.end()
  await done
  expect(out).toContain(
    'Needs you: agent: scout asks to send (gmail_send_email)\nEmail to bob@example.com\nAnswer it in Polytrope or in a terminal.\n',
  )
  expect(out).not.toContain('Answer y (approve)')
  expect(calls).toEqual(['send ag_1 go'])
})

// The /agents path against Polytrope's own routes (`hostedAgents` over a stubbed fetch), so the
// receipt and the parked line are the ones `stellarator agent` prints.
const routes = (answer: (url: string) => Response) => {
  vi.stubGlobal('fetch', async (input: string | Request) =>
    answer(typeof input === 'string' ? input : input.url),
  )
}
const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
const events = (text: string) =>
  new Response(text, { headers: { 'content-type': 'text/event-stream' } })
const SERVER = 'http://127.0.0.1:9'
const real = () => hostedAgents(async () => ({ server: SERVER, token: 'tok' }))

test('@name on a run that called other agents ends with what the tree was charged, an estimate marked', async () => {
  routes((url) => {
    if (url.endsWith('/v1/agents')) return json([SCOUT])
    if (url.endsWith('/messages')) return json({ message: { id: 'm' }, run: { id: 'run_1' } })
    if (url.includes('/events')) return events('id: 1\nevent: run.finished\ndata: {}\n\n')
    return json({
      id: 'run_1',
      model: 'x/model-a',
      modelUsed: 'x/model-a',
      startedAt: null,
      finishedAt: null,
      stepCount: 4,
      costUsd: 0.02,
      costIsEstimate: true,
      treeCostUsd: 0.41,
      treeReceipt: {
        lines: [
          { kind: 'own', label: 'scout', runId: 'run_1', providerUsd: 0.01, elapsedMs: 0 },
          {
            kind: 'child',
            label: 'r',
            runId: 'run_2',
            status: 'done',
            providerUsd: 0.4,
            elapsedMs: 0,
          },
        ],
        providerUsd: 0.41,
        markupUsd: 0.041,
        chargedUsd: 0.451,
        children: 1,
      },
      usage: null,
    })
  })
  try {
    const { store } = await makeStore(real())
    store.submit('@scout triage the inbox')
    await waitFor(store, (s) => s.items.some((i) => i.kind === 'receipt'))
    expect(store.get().items.at(-1)).toMatchObject({
      kind: 'receipt',
      line: "scout · x/model-a · 4 steps · 0 in, 0% cached · 0 out · ~$0.451 · 0 s · cost is an estimate of what this run and the agents it called were charged, markup included (not counted: an agent run's clip markup, tool fees, own-key fees) · 1 crossing",
    })
  } finally {
    vi.unstubAllGlobals()
  }
})

test('@name on a run.window waiting_window says at once when the plan refills', async () => {
  const refillsAt = '2026-11-24T09:00:00.000Z'
  const d = new Date(refillsAt)
  const pad = (n: number) => String(n).padStart(2, '0')
  const at = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  routes((url) => {
    if (url.endsWith('/v1/agents')) return json([SCOUT])
    if (url.endsWith('/messages')) return json({ message: { id: 'm' }, run: { id: 'run_1' } })
    if (url.includes('/events'))
      return events(
        `id: 1\nevent: run.window\ndata: ${JSON.stringify({ state: 'waiting_window', refillsAt })}\n\n`,
      )
    throw new Error(`not read: ${url}`)
  })
  try {
    const { store } = await makeStore(real())
    store.submit('@scout fix the build')
    await waitFor(store, (s) => notices(s).some((n) => n.startsWith('Your plan')))
    expect(notices(store.get()).at(-1)).toBe(
      `Your plan is used up, so the run waits in Polytrope until it refills at ${at}.`,
    )
  } finally {
    vi.unstubAllGlobals()
  }
})

test('@name on a run parked at the plan line stops following and says when the plan refills', async () => {
  const endsAt = '2026-11-24T09:00:00.000Z'
  const d = new Date(endsAt)
  const pad = (n: number) => String(n).padStart(2, '0')
  const at = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  routes((url) => {
    if (url.endsWith('/v1/agents')) return json([SCOUT])
    if (url.endsWith('/messages')) return json({ message: { id: 'm' }, run: { id: 'run_1' } })
    // Only pings: the server sends no event for a run parked as waiting_window.
    if (url.includes('/events')) return events(': ping\n\n'.repeat(10))
    if (url.endsWith('/v1/billing'))
      return json({ usage: { window: { percentUsed: 100, endsAt }, week: null } })
    return json({ id: 'run_1', status: 'waiting_window' })
  })
  const { store } = await makeStore(real())
  // Each read of the clock is 15 s on, as the server's pings are.
  let t = Date.now()
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => (t += 15_000))
  try {
    store.submit('@scout fix the build')
    await waitFor(store, (s) => notices(s).some((n) => n.startsWith('Your plan')))
    expect(notices(store.get()).at(-1)).toBe(
      `Your plan is used up, so the run waits in Polytrope until it refills at ${at}.`,
    )
  } finally {
    clock.mockRestore()
    vi.unstubAllGlobals()
  }
})

test('a hosted agent’s card is the person’s even in Auto: it is shown, never answered by Auto', async () => {
  const { agents, calls } = fakeAgents(async (o) => {
    await o.onEvent(ev(4, 'approval.requested', SEND_CARD))
    expect(await o.onPause([ev(4, 'approval.requested', SEND_CARD)])).toBe(true)
    await o.onEvent(ev(6, 'run.finished'))
    return 'finished'
  })
  const sandbox = {
    sandbox: { platform: 'bwrap' },
    turn: () => {
      throw new Error('no turn in this test')
    },
    remembered: () => ({ hosts: [], commands: [], writes: [], reads: [], folders: [] }),
    forget: async () => {},
    close: async () => {},
  } as unknown as Containment
  const { store } = await makeStore(agents, [], { mode: 'auto', contain: async () => sandbox })
  expect(store.get().status.mode).toBe('auto')
  store.submit('@scout check the overnight run')
  const card = await waitFor(store, (s) => s.card)
  expect(card).toMatchObject({ kind: 'agent' })
  expect(calls).not.toContain('decide ap_1 approve')
  store.answer('no')
  await waitFor(store, (s) => !s.busy)
  expect(calls).toContain('decide ap_1 deny')
  expect(store.get().items.some((i) => i.kind === 'auto')).toBe(false)
})
