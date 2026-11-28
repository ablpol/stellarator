import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  type Agent,
  decide,
  findAgent,
  followRun,
  hostedAgents,
  listAgents,
  type RunEvent,
  runReceipt,
  sendToAgent,
} from '../../src/polytrope/agents'
import { PolytropeError } from '../../src/polytrope/api'

const S = 'http://127.0.0.1:9'
const TOKEN = 'plt_SECRET-device-token'
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
/** A run event stream in the server's frame format, with a keep-alive first. */
const sse = (...events: [number, string, unknown][]) =>
  new Response(
    `: ping\n\n${events.map(([seq, type, payload]) => `id: ${seq}\nevent: ${type}\ndata: ${JSON.stringify(payload)}\n\n`).join('')}`,
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
/** Answers each fetch with the next of `answers`, recording what was asked. */
const stub = (...answers: (() => Response)[]) => {
  const calls: { url: string; init: RequestInit }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    const next = answers.shift()
    if (!next) throw new Error(`unexpected fetch ${url}`)
    return next()
  })
  return calls
}
const rejection = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return e as { status: number; code: string; message: string }
  }
  throw new Error('did not reject')
}
/** A fake clock that each wait moves on by `step`. */
const clock = (step?: number) => {
  let t = 0
  const waits: number[] = []
  return {
    waits,
    now: () => t,
    sleep: async (ms: number) => {
      waits.push(ms)
      t += step ?? ms
    },
  }
}

afterEach(() => vi.unstubAllGlobals())

const agents: Agent[] = [
  { id: 'a1', name: 'Ada', state: 'idle' },
  { id: 'a2', name: 'Bo', state: 'running' },
  { id: 'a3', name: 'bo', state: 'paused' },
]

describe('findAgent', () => {
  it('finds by exact id, then by one name in any case', () => {
    expect(findAgent(agents, 'a2').id).toBe('a2')
    expect(findAgent(agents, 'ADA').id).toBe('a1')
  })

  it('says when none or several are named so', () => {
    expect(() => findAgent(agents, 'cy')).toThrow(
      expect.objectContaining({
        status: 404,
        code: 'not_found',
        message: 'No agent is named cy. stellarator agents lists them.',
      }),
    )
    expect(() => findAgent(agents, 'BO')).toThrow(
      expect.objectContaining({
        message: 'Several agents are named BO: use the id (a2, a3).',
      }),
    )
  })
})

describe('calls', () => {
  it('listAgents gets /v1/agents with the token', async () => {
    const calls = stub(() => json(200, agents))
    expect(await listAgents(S, TOKEN)).toEqual(agents)
    expect(calls[0].url).toBe(`${S}/v1/agents`)
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`)
  })

  it('sendToAgent posts the text and answers the run id', async () => {
    const calls = stub(() => json(201, { message: { id: 'm1' }, run: { id: 'r1' } }))
    expect(await sendToAgent(S, TOKEN, 'a1', 'hello')).toEqual({ runId: 'r1' })
    expect(calls[0].url).toBe(`${S}/v1/agents/a1/messages`)
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.body).toBe('{"text":"hello"}')
  })

  it('decide sends the decision; already decided is an answer, not an error', async () => {
    const calls = stub(
      () => json(200, { id: 'ap1' }),
      () =>
        json(409, {
          error: { code: 'already_decided', message: 'This was already decided.' },
        }),
      () => json(500, { error: { code: 'internal', message: 'Broke.' } }),
    )
    expect(await decide(S, TOKEN, 'ap1', 'approve')).toBe('decided')
    expect(calls[0].url).toBe(`${S}/v1/approvals/ap1`)
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.body).toBe('{"decision":"approve"}')
    expect(await decide(S, TOKEN, 'ap1', 'deny')).toBe('already_decided')
    expect(calls[1].init.body).toBe('{"decision":"deny"}')
    expect((await rejection(decide(S, TOKEN, 'ap1', 'deny'))).code).toBe('internal')
  })

  it('runReceipt reads the run into a receipt', async () => {
    const calls = stub(() =>
      json(200, {
        id: 'r1',
        model: 'x/model-a',
        modelUsed: 'x/model-b',
        startedAt: '2026-11-20T10:00:00.000Z',
        finishedAt: '2026-11-20T10:00:12.000Z',
        stepCount: 3,
        costUsd: 0.0123,
        usage: { inputTokens: 2000, outputTokens: 300, cachedTokens: 1000, reasoningTokens: 0 },
      }),
    )
    expect(await runReceipt(S, TOKEN, 'r1')).toBe(
      "x/model-b · 3 steps · 2.0k in, 50% cached · 300 out · $0.012 · 12 s · cost is the provider's price, before Polytrope's markup",
    )
    expect(calls[0].url).toBe(`${S}/v1/runs/r1`)
  })

  /** A root's detail that called other agents: its tree's lines, provider total and markup. */
  const root = (lines: unknown[], providerUsd: number, markupUsd: number) => ({
    id: 'r1',
    model: 'x/model-a',
    modelUsed: 'x/model-a',
    startedAt: '2026-11-20T10:00:00.000Z',
    finishedAt: '2026-11-20T10:00:40.000Z',
    stepCount: 4,
    costUsd: 0.02,
    costIsEstimate: false,
    treeCostUsd: providerUsd + markupUsd,
    treeReceipt: {
      lines,
      providerUsd,
      markupUsd,
      chargedUsd: providerUsd + markupUsd,
      children: lines.length - 1,
    },
    usage: { inputTokens: 2000, outputTokens: 300, cachedTokens: 0, reasoningTokens: 0 },
  })
  const own = { kind: 'own', label: 'Orchestrator', runId: 'r1', providerUsd: 0.02, elapsedMs: 0 }
  const child = (runId: string, status: string, providerUsd: number) => ({
    kind: 'child',
    label: runId,
    runId,
    status,
    providerUsd,
    elapsedMs: 0,
  })

  const CHARGED =
    "cost is what this run and the agents it called were charged, markup included (not counted: an agent run's clip markup, tool fees, own-key fees)"

  it('runReceipt shows what a tree of agents was charged, markup included, and what that leaves out', async () => {
    // Root $0.02 and a child $0.04 at the provider's price, $0.006 of markup on the credits.
    const calls = stub(
      () => json(200, root([own, child('c1', 'done', 0.04)], 0.06, 0.006)),
      () => json(200, { id: 'c1', costIsEstimate: false }),
    )
    expect(await runReceipt(S, TOKEN, 'r1')).toBe(
      `x/model-a · 4 steps · 2.0k in, 0% cached · 300 out · $0.066 · 40 s · ${CHARGED}`,
    )
    expect(calls[1]?.url).toBe(`${S}/v1/runs/c1`)
  })

  it('runReceipt says what is still running, and marks an estimate', async () => {
    stub(
      () =>
        json(
          200,
          root([own, child('c1', 'done', 0.0336), child('c2', 'running', 0)], 0.0536, 0.00536),
        ),
      () => json(200, { id: 'c1', costIsEstimate: true }),
      () => json(200, { id: 'c2', costIsEstimate: false }),
    )
    expect(await runReceipt(S, TOKEN, 'r1')).toBe(
      `x/model-a · 4 steps · 2.0k in, 0% cached · 300 out · ~$0.059 · 40 s · ${CHARGED.replace('cost is what', 'cost is an estimate of what')}; so far: 1 agent it messaged is still running`,
    )
  })

  it("runReceipt from an older server without chargedUsd: the provider's price, a Studio child's markup extra", async () => {
    const old = root([own, child('c1', 'done', 0.0336)], 0.0536, 0.00336)
    const { chargedUsd: _, ...receipt } = old.treeReceipt
    stub(
      () => json(200, { ...old, treeReceipt: receipt }),
      () => json(200, { id: 'c1', costIsEstimate: false }),
    )
    expect(await runReceipt(S, TOKEN, 'r1')).toBe(
      "x/model-a · 4 steps · 2.0k in, 0% cached · 300 out · $0.054 · 40 s · cost is the provider's price for this run and the agents it called, before Polytrope's markup; a Studio child's markup of $0.003 is extra",
    )
  })

  it('runReceipt marks an estimate with ~', async () => {
    stub(() =>
      json(200, {
        id: 'r1',
        model: 'x/model-a',
        modelUsed: null,
        startedAt: null,
        finishedAt: null,
        stepCount: 1,
        costUsd: 0.05,
        costIsEstimate: true,
        usage: null,
      }),
    )
    expect(await runReceipt(S, TOKEN, 'r1')).toBe(
      "x/model-a · 1 step · 0 in, 0% cached · 0 out · ~$0.050 · 0 s · cost is an estimate of the provider's price, before Polytrope's markup",
    )
  })

  it('runReceipt takes zeros when the run has no usage or times', async () => {
    stub(() =>
      json(200, {
        id: 'r1',
        model: 'x/model-a',
        modelUsed: null,
        startedAt: null,
        finishedAt: '2026-11-20T10:00:12.000Z',
        stepCount: 1,
        costUsd: 0,
        usage: null,
      }),
    )
    expect(await runReceipt(S, TOKEN, 'r1')).toBe(
      "x/model-a · 1 step · 0 in, 0% cached · 0 out · $0.000 · 0 s · cost is the provider's price, before Polytrope's markup",
    )
  })
})

describe('followRun', () => {
  const follow = (o: Partial<Parameters<typeof followRun>[0]> & { seen: RunEvent[] }) => {
    const c = clock()
    return followRun({
      server: S,
      token: TOKEN,
      runId: 'r1',
      onEvent: (e) => {
        o.seen.push(e)
      },
      onPause: async () => true,
      sleep: c.sleep,
      now: c.now,
      ...o,
    })
  }

  it('hands over the events in order and ends on run.finished', async () => {
    const calls = stub(() =>
      sse(
        [1, 'text.delta', { messageId: 'm', delta: 'Hi' }],
        [2, 'text.delta', { messageId: 'm', delta: ' there' }],
        [3, 'run.finished', { status: 'finished', costUsd: 0 }],
      ),
    )
    const seen: RunEvent[] = []
    expect(await follow({ seen })).toBe('finished')
    expect(seen).toEqual([
      { seq: 1, type: 'text.delta', payload: { messageId: 'm', delta: 'Hi' } },
      { seq: 2, type: 'text.delta', payload: { messageId: 'm', delta: ' there' } },
      { seq: 3, type: 'run.finished', payload: { status: 'finished', costUsd: 0 } },
    ])
    expect(calls[0].url).toBe(`${S}/v1/runs/r1/events?after=0`)
    expect((calls[0].init.headers as Record<string, string>).authorization).toBe(`Bearer ${TOKEN}`)
  })

  it("answers parked once a quiet stream's run is parked at the plan line, which sends no event", async () => {
    // The server keeps the stream of a run parked as waiting_window open, with only its pings.
    const pings = () =>
      new Response(
        new ReadableStream<Uint8Array>({
          // Ten pings then a close, so a follower that never looks stops here rather than hangs.
          start: (c) => {
            for (let i = 0; i < 10; i++) c.enqueue(new TextEncoder().encode(': ping\n\n'))
            c.close()
          },
        }),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    const calls = stub(
      pings,
      () => json(200, { id: 'r1', status: 'running' }),
      () => json(200, { id: 'r1', status: 'waiting_window' }),
    )
    let t = 0
    // Each ping comes 15 s after the one before.
    expect(await follow({ seen: [], now: () => (t += 15_000) })).toBe('parked')
    expect(calls.map((c) => c.url)).toEqual([
      `${S}/v1/runs/r1/events?after=0`,
      `${S}/v1/runs/r1`,
      `${S}/v1/runs/r1`,
    ])
  })

  it('answers parked at once on run.window waiting_window, with no run read', async () => {
    const calls = stub(() =>
      sse([1, 'run.window', { state: 'waiting_window', refillsAt: '2026-11-24T09:00:00.000Z' }]),
    )
    const seen: RunEvent[] = []
    expect(await follow({ seen })).toBe('parked')
    expect(seen.map((e) => e.type)).toEqual(['run.window'])
    expect(calls).toHaveLength(1)
  })

  it('answers parked when the run waits on a delegated child parked at the plan line', async () => {
    const pings = () =>
      new Response(': ping\n\n'.repeat(10), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    stub(pings, () =>
      json(200, {
        id: 'r1',
        status: 'waiting_children',
        children: [{ runId: 'c1', status: 'waiting' }],
        treeReceipt: {
          lines: [
            { kind: 'own', runId: 'r1', providerUsd: 0 },
            { kind: 'child', runId: 'c1', status: 'waiting_window', providerUsd: 0 },
          ],
          providerUsd: 0,
          markupUsd: 0,
        },
      }),
    )
    let t = 0
    expect(await follow({ seen: [], now: () => (t += 15_000) })).toBe('parked')
  })

  it('a run it only messaged, parked at the plan line, is not the run parking', async () => {
    const pings = (then = '') =>
      new Response(`${': ping\n\n'.repeat(4)}${then}`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    stub(
      () => pings('id: 1\nevent: run.finished\ndata: {}\n\n'),
      () =>
        json(200, {
          id: 'r1',
          status: 'running',
          children: [],
          treeReceipt: {
            lines: [
              { kind: 'own', runId: 'r1', providerUsd: 0 },
              { kind: 'child', runId: 'm1', status: 'waiting_window', providerUsd: 0 },
            ],
            providerUsd: 0,
            markupUsd: 0,
          },
        }),
    )
    let t = 0
    expect(await follow({ seen: [], now: () => (t += 15_000) })).toBe('finished')
  })

  it('answers parked when a grandchild it delegated through a child is parked', async () => {
    const pings = () =>
      new Response(': ping\n\n'.repeat(10), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    stub(pings, () =>
      json(200, {
        id: 'r1',
        status: 'waiting_children',
        // As the server folds it: the root's delegate steps, a child's own steps without delegate.
        children: [
          {
            callId: 'call_1',
            runId: 'c1',
            agentId: 'ag_a',
            agentName: 'A',
            task: 'look into it',
            status: 'waiting',
            steps: [{ name: 'delegate', title: 'Asked B', status: 'running' }],
            deliverables: [],
            costUsd: 0,
            elapsedMs: 0,
          },
        ],
        treeReceipt: {
          lines: [
            { kind: 'own', runId: 'r1', providerUsd: 0 },
            { kind: 'child', runId: 'c1', status: 'waiting_children', providerUsd: 0 },
            { kind: 'child', runId: 'g1', status: 'waiting_window', providerUsd: 0 },
          ],
          providerUsd: 0,
          markupUsd: 0,
        },
      }),
    )
    let t = 0
    expect(await follow({ seen: [], now: () => (t += 15_000) })).toBe('parked')
  })

  it('a 401 on the parked check means signed out: it ends the follow', async () => {
    const pings = () =>
      new Response(': ping\n\n'.repeat(10), {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    stub(pings, () => json(401, { error: { code: 'unauthenticated', message: 'Sign in.' } }))
    let t = 0
    const e = await rejection(follow({ seen: [], now: () => (t += 15_000) }))
    expect([e.status, e.code]).toEqual([401, 'unauthenticated'])
  })

  it('a run read that fails is taken as not parked, and following goes on', async () => {
    const pings = (then = '') =>
      new Response(`${': ping\n\n'.repeat(4)}${then}`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    for (const failed of [
      () => json(500, { error: { code: 'internal', message: 'Broke.' } }),
      () => json(503, { error: { code: 'restarting', message: 'Polytrope is restarting.' } }),
      () => new Response('<html>', { status: 502 }),
    ]) {
      stub(() => pings('id: 1\nevent: run.finished\ndata: {}\n\n'), failed)
      let t = 0
      expect(await follow({ seen: [], now: () => (t += 15_000) })).toBe('finished')
    }
  })

  it('ends on run.failed and run.cancelled', async () => {
    stub(() => sse([1, 'run.failed', { code: 'x', message: 'Broke.' }]))
    expect(await follow({ seen: [] })).toBe('failed')
    stub(() => sse([1, 'run.cancelled', {}]))
    expect(await follow({ seen: [] })).toBe('cancelled')
  })

  it('reconnects after the last seq and skips what it already had', async () => {
    const calls = stub(
      () => sse([1, 'text.delta', { delta: 'a' }], [2, 'text.delta', { delta: 'b' }]),
      () =>
        sse(
          [2, 'text.delta', { delta: 'b' }],
          [3, 'text.delta', { delta: 'c' }],
          [4, 'run.finished', {}],
        ),
    )
    const seen: RunEvent[] = []
    expect(await follow({ seen })).toBe('finished')
    expect(seen.map((e) => e.seq)).toEqual([1, 2, 3, 4])
    expect(calls[1].url).toBe(`${S}/v1/runs/r1/events?after=2`)
  })

  it('asks onPause after approval.requested: true reconnects, through a 204', async () => {
    const approval = { approvalId: 'ap1', name: 'send_email', summary: 'Send it?' }
    const calls = stub(
      () => sse([1, 'tool.call', { name: 'send_email' }], [2, 'approval.requested', approval]),
      () => new Response(null, { status: 204 }),
      () => sse([3, 'approval.decided', {}], [4, 'run.finished', {}]),
    )
    const pauses: RunEvent[][] = []
    const c = clock()
    const seen: RunEvent[] = []
    expect(
      await follow({
        seen,
        sleep: c.sleep,
        now: c.now,
        onPause: async (p) => {
          pauses.push(p)
          return true
        },
      }),
    ).toBe('finished')
    expect(pauses).toEqual([[{ seq: 2, type: 'approval.requested', payload: approval }]])
    expect(calls.map((x) => x.url.split('?')[1])).toEqual(['after=0', 'after=2', 'after=2'])
    expect(c.waits).toEqual([1000])
    expect(seen.map((e) => e.seq)).toEqual([1, 2, 3, 4])
  })

  it('asks onPause only for the cards still pending, each with its latest request', async () => {
    const card = (approvalId: string, summary: string) => ({
      approvalId,
      name: 'send_email',
      summary,
    })
    stub(() =>
      sse(
        [1, 'approval.requested', card('ap1', 'Send the old one?')],
        [2, 'approval.requested', card('ap2', 'Send to Bo?')],
        [3, 'approval.decided', { approvalId: 'ap1', decision: 'approve' }],
        [4, 'approval.requested', card('ap1', 'Send the new one?')],
        [5, 'approval.requested', card('ap3', 'Send to Cy?')],
        [6, 'approval.decided', { approvalId: 'ap3', decision: 'deny' }],
        [7, 'approval.requested', card('ap4', 'Send to Di?')],
      ),
    )
    const pauses: RunEvent[][] = []
    const end = await follow({
      seen: [],
      onPause: async (p) => {
        pauses.push(p)
        return false
      },
    })
    expect(end).toBe('waiting')
    expect(pauses).toHaveLength(1)
    expect(pauses[0]?.map((e) => [e.payload.approvalId, e.payload.summary])).toEqual([
      ['ap2', 'Send to Bo?'],
      ['ap1', 'Send the new one?'],
      ['ap4', 'Send to Di?'],
    ])
  })

  it("answers waiting on a delegated agent's pending card, which only Polytrope decides", async () => {
    const pending = {
      callId: 'c1',
      runId: 'r2',
      agentId: 'a2',
      agentName: 'Bo',
      approvalId: 'ap9',
      status: 'pending',
      title: 'Send the email to Cy?',
    }
    const calls = stub(() =>
      sse(
        [1, 'delegate.approval', { ...pending, approvalId: 'ap8', status: 'approved' }],
        [2, 'delegate.approval', pending],
        [3, 'text.delta', { delta: 'never read' }],
      ),
    )
    const seen: RunEvent[] = []
    expect(await follow({ seen })).toBe('waiting')
    expect(seen.map((e) => e.seq)).toEqual([1, 2])
    expect(calls).toHaveLength(1)
  })

  it('answers waiting when onPause says no, and after media.pending', async () => {
    stub(() => sse([1, 'approval.requested', { approvalId: 'ap1' }]))
    expect(await follow({ seen: [], onPause: async () => false })).toBe('waiting')
    stub(() => sse([1, 'media.pending', {}]))
    expect(await follow({ seen: [] })).toBe('waiting')
  })

  it('gives up after 30 s of reconnects with nothing new', async () => {
    const empty = () => sse()
    const calls = stub(empty, empty, empty, empty)
    const c = clock(15_000)
    const e = await rejection(follow({ seen: [], sleep: c.sleep, now: c.now }))
    expect(e).toMatchObject({
      status: 0,
      code: 'unreachable',
      message: "The run's events stopped arriving. It goes on in Polytrope.",
    })
    expect(calls.length).toBe(3)
  })

  it('counts the 30 s from the first dropped connection, not from the last event', async () => {
    const calls = stub(
      () => sse([1, 'text.delta', { delta: 'a' }]),
      () => sse([2, 'run.finished', {}]),
    )
    const c = clock()
    const seen: RunEvent[] = []
    // The stream stays open and quiet for a minute after its event, then drops.
    const result = follow({
      seen,
      sleep: c.sleep,
      now: () => c.now() + (seen.length > 0 ? 60_000 : 0),
    })
    expect(await result).toBe('finished')
    expect(calls.map((x) => x.url.split('?')[1])).toEqual(['after=0', 'after=1'])
    expect(c.waits).toEqual([1000])
  })

  it('stops waiting to reconnect at once on abort', async () => {
    stub(() => sse())
    const stop = new AbortController()
    const started = Date.now()
    const done = followRun({
      server: S,
      token: TOKEN,
      runId: 'r1',
      onEvent: () => {},
      onPause: async () => true,
      signal: stop.signal,
    })
    setTimeout(() => stop.abort(), 20)
    await expect(done).rejects.toBeDefined()
    expect(Date.now() - started).toBeLessThan(500)
  })

  it('passes a failing handler on rather than reconnecting', async () => {
    stub(() => sse([1, 'text.delta', { delta: 'a' }]))
    const e = await rejection(
      follow({
        seen: [],
        onEvent: () => {
          throw new TypeError('handler broke')
        },
      }),
    )
    expect(e.message).toBe('handler broke')
  })

  it('passes a refusal of the stream on', async () => {
    stub(() => json(404, { error: { code: 'not_found', message: 'No such run.' } }))
    expect((await rejection(follow({ seen: [] }))).code).toBe('not_found')
  })
})

describe('hostedAgents', () => {
  it('reads the sign-in for each call and goes to the same routes as the CLI', async () => {
    const calls = stub(
      () => json(200, agents),
      () => json(201, { run: { id: 'r1' } }),
      () => sse([1, 'run.started', {}], [2, 'run.finished', {}]),
      () => json(200, { ok: true }),
    )
    let reads = 0
    const hosted = hostedAgents(async () => {
      reads += 1
      return { server: S, token: TOKEN }
    })
    expect(await hosted.list()).toEqual(agents)
    expect(await hosted.send('a1', 'hi')).toEqual({ runId: 'r1' })
    const seen: string[] = []
    expect(
      await hosted.follow({
        runId: 'r1',
        onEvent: (e) => {
          seen.push(e.type)
        },
        onPause: async () => true,
      }),
    ).toBe('finished')
    expect(await hosted.decide('ap1', 'deny')).toBe('decided')
    expect(reads).toBe(4)
    expect(seen).toEqual(['run.started', 'run.finished'])
    expect(calls.map((c) => c.url)).toEqual([
      `${S}/v1/agents`,
      `${S}/v1/agents/a1/messages`,
      `${S}/v1/runs/r1/events?after=0`,
      `${S}/v1/approvals/ap1`,
    ])
    expect(calls.every((c) => JSON.stringify(c.init.headers).includes(TOKEN))).toBe(true)
  })

  it('parkedLine names the refill time run.window gave, without reading the billing', async () => {
    const calls = stub()
    const api = hostedAgents(async () => ({ server: S, token: TOKEN }))
    const d = new Date('2026-11-24T09:00:00.000Z')
    const pad = (n: number) => String(n).padStart(2, '0')
    const at = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
    expect(await api.parkedLine('2026-11-24T09:00:00.000Z')).toBe(
      `Your plan is used up, so the run waits in Polytrope until it refills at ${at}.`,
    )
    expect(calls).toHaveLength(0)
  })

  it('parkedLine says the run waits, without the refill time, when the sign-in is gone', async () => {
    const api = hostedAgents(async () => {
      throw new PolytropeError(0, 'not_signed_in', 'Not signed in to Polytrope.')
    })
    expect(await api.parkedLine()).toBe(
      'Your plan is used up, so the run waits in Polytrope until it refills.',
    )
  })
})
