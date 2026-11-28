import { COST_IS } from '../providers/polytrope.js'
import { costText, receipt } from '../run.js'
import { call, openStream, PolytropeError, sseEvents } from './api.js'

/** One of the person's Polytrope agents, as `GET /v1/agents` lists it. */
export interface Agent {
  id: string
  name: string
  state: string
}

/** One event of an agent's run: its seq in the run, its type and its payload. */
export interface RunEvent {
  seq: number
  type: string
  payload: Record<string, unknown>
}

/** The only categories the terminal answers; any other card (a payment, a deletion) waits for the app. */
const TERMINAL_ANSWERS = new Set(['send', 'post'])
/**
 * Polytrope's send and post verbs (its approvals/categories.ts), less those that run code. Polytrope
 * files a tool with no verb under post too, so the terminal answers only a name with one of these.
 */
const SEND_POST_VERBS = new Set([
  ...['send', 'reply', 'email', 'message', 'forward', 'respond', 'notify', 'publish', 'post'],
  ...['tweet', 'comment', 'share', 'create', 'update', 'write', 'edit', 'move', 'set', 'add'],
  ...['upload', 'duplicate', 'restore', 'label', 'unlabel', 'draft', 'rename', 'insert'],
  ...['append', 'replace', 'assign', 'invite', 'mark'],
])
const RUN_VERBS = new Set(['execute', 'exec', 'run'])
/** A name's lower-case words, split as Polytrope splits them: on `-`, `_`, `.`, spaces and camelCase. */
const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[-_.\s]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w !== '')
/** A word as a verb of `verbs`, a trailing `s` ignored (`updates`), as Polytrope reads it. */
const isVerb = (verbs: Set<string>, w: string) =>
  verbs.has(w) || (w.length > 1 && w.endsWith('s') && verbs.has(w.slice(0, -1)))
/** Polytrope's own post tools the terminal may answer: they write notes in the person's Library. */
const BUILT_IN_POSTS = new Set(['create_note', 'append_to_note', 'update_note'])
/**
 * Polytrope's own tools that only the app answers: `update_memory` writes what every later run
 * trusts as instructions, and `browser_do` acts on any page.
 */
const APP_ONLY = new Set(['update_memory', 'browser_do'])
/**
 * A connector's tool is named `<slug>_<tool>`, the slug made from a name the person chose (lower
 * case, digits and dashes): its words say nothing about what the tool does.
 */
const SLUG = /^[a-z0-9-]+_/
/**
 * Whether the terminal answers a card: one of `BUILT_IN_POSTS`, or a send or post whose tool's own
 * name (its slug left out) names a send or post verb, and whose name, slug included, names none
 * that runs code. Every other card, a tool with no known verb included, goes to the app.
 */
export const answersHere = (name: string, category: string) => {
  if (!TERMINAL_ANSWERS.has(category) || APP_ONLY.has(name)) return false
  if (BUILT_IN_POSTS.has(name)) return true
  return (
    words(name.replace(SLUG, '')).some((w) => isVerb(SEND_POST_VERBS, w)) &&
    !words(name).some((w) => isVerb(RUN_VERBS, w))
  )
}
/** The person's agents. */
export const listAgents = (server: string, token: string): Promise<Agent[]> =>
  call<Agent[]>(server, '/v1/agents', { token })

/** The agent with that exact id, else the one agent with that name in any case. */
export function findAgent(agents: Agent[], wanted: string): Agent {
  const byId = agents.find((a) => a.id === wanted)
  if (byId) return byId
  const named = agents.filter((a) => a.name.toLowerCase() === wanted.toLowerCase())
  if (named.length === 1) return named[0] as Agent
  throw new PolytropeError(
    404,
    'not_found',
    named.length === 0
      ? `No agent is named ${wanted}. stellarator agents lists them.`
      : `Several agents are named ${wanted}: use the id (${named.map((a) => a.id).join(', ')}).`,
  )
}

/**
 * Sends the agent a message, which starts its run. A busy thread answers `409 run_active`: the api
 * keeps a message as the thread's next one only when asked (`queueIfBusy`), and this never asks.
 */
export async function sendToAgent(
  server: string,
  token: string,
  agentId: string,
  text: string,
): Promise<{ runId: string }> {
  const { run } = await call<{ run: { id: string } }>(
    server,
    `/v1/agents/${encodeURIComponent(agentId)}/messages`,
    { token, method: 'POST', body: { text } },
  )
  return { runId: run.id }
}

/** Approves or denies a card; one decided elsewhere first answers `already_decided`. */
export async function decide(
  server: string,
  token: string,
  approvalId: string,
  decision: 'approve' | 'deny',
): Promise<'decided' | 'already_decided'> {
  try {
    await call(server, `/v1/approvals/${encodeURIComponent(approvalId)}`, {
      token,
      method: 'POST',
      body: { decision },
    })
    return 'decided'
  } catch (e) {
    if (e instanceof PolytropeError && e.code === 'already_decided') return 'already_decided'
    throw e
  }
}

/** A card as `GET /v1/approvals` lists it, as far as the terminal reads it. */
export interface Card {
  id: string
  toolName: string
  category: string
  summary: string
  expiresAt: string
}

/**
 * The card as Polytrope holds it now: the pending card, `decided` when it is among the decided
 * ones, or null when it is in neither list.
 */
export async function cardNow(
  server: string,
  token: string,
  approvalId: string,
): Promise<Card | 'decided' | null> {
  const { pending, decided } = await call<{ pending: Card[]; decided: Card[] }>(
    server,
    '/v1/approvals',
    { token },
  )
  const card = pending.find((c) => c.id === approvalId)
  if (card) return card
  return decided.some((c) => c.id === approvalId) ? 'decided' : null
}

/** A card's fields as the person is shown them, which a decision is made on. */
export type Shown = Pick<Card, 'toolName' | 'category' | 'summary' | 'expiresAt'>

/** Whether a card still says what was shown; its expiry the same instant however it is written. */
export function sameCard(a: Shown, b: Shown): boolean {
  // A time that does not parse is compared as written.
  const at = (t: string) => Date.parse(t) || t
  return (
    a.toolName === b.toolName &&
    a.category === b.category &&
    a.summary === b.summary &&
    at(a.expiresAt) === at(b.expiresAt)
  )
}

interface RunDetail {
  id: string
  model: string
  modelUsed: string | null
  startedAt: string | null
  finishedAt: string | null
  stepCount: number
  /** The run's own provider cost, before the markup. */
  costUsd: number
  costIsEstimate?: boolean
  /** On a root that called other agents: what the whole tree was charged, with the markup. */
  treeCostUsd?: number
  /** On such a root: each line (its own, one a child with its status) and the totals. */
  treeReceipt?: {
    lines: { kind: string; runId?: string; status?: string; providerUsd: number }[]
    providerUsd: number
    markupUsd: number
    /** What the person paid, markup included; absent on an older server. */
    chargedUsd?: number
  }
  usage: { inputTokens: number; outputTokens: number; cachedTokens: number } | null
}

/** The run statuses that are over: a tree line in any other is still running. */
const SETTLED = new Set(['done', 'failed', 'cancelled'])

/**
 * The receipt line of a finished run, as a terminal turn shows its own: one run at the provider's
 * price before the markup; a run that called other agents at what the whole tree was charged
 * (`chargedUsd`, saying what it leaves out), or on an older server without it at the provider's
 * price with a Studio child's markup extra; and how many agents it messaged are still running. A
 * cost that is an estimate, the run's own or a child's, is marked `~`.
 */
export async function runReceipt(server: string, token: string, runId: string): Promise<string> {
  const run = await call<RunDetail>(server, `/v1/runs/${encodeURIComponent(runId)}`, { token })
  const durationMs =
    run.startedAt && run.finishedAt ? Date.parse(run.finishedAt) - Date.parse(run.startedAt) : 0
  const tree = run.treeReceipt
  const children = (tree?.lines ?? []).filter((l) => l.kind === 'child')
  // A child's estimate is its own flag; one that cannot be read is taken as exact.
  const childEstimate = await Promise.all(
    children.map((l) =>
      l.runId
        ? call<{ costIsEstimate?: boolean }>(server, `/v1/runs/${encodeURIComponent(l.runId)}`, {
            token,
          })
            .then((c) => c.costIsEstimate === true)
            .catch(() => false)
        : false,
    ),
  )
  const estimate = run.costIsEstimate === true || childEstimate.some(Boolean)
  // What the tree was charged, now that agent runs record their markup; an older server's tree is
  // shown at the provider's price.
  const charged = tree?.chargedUsd
  const costUsd = tree ? (charged ?? tree.providerUsd) : (run.treeCostUsd ?? run.costUsd)
  const parts = receipt(
    {
      status: 'done',
      reason: 'finished',
      text: '',
      steps: run.stepCount,
      usage: {
        inputTokens: run.usage?.inputTokens ?? 0,
        cachedTokens: run.usage?.cachedTokens ?? 0,
        outputTokens: run.usage?.outputTokens ?? 0,
      },
      costUsd,
      durationMs,
      sessionId: run.id,
    },
    run.modelUsed ?? run.model,
  ).split(' · ')
  // The cost is the part before the time, the last.
  const at = parts.length - 2
  if (estimate) parts[at] = `~${parts[at]}`
  const price = !tree
    ? COST_IS
    : charged !== undefined
      ? "what this run and the agents it called were charged, markup included (not counted: an agent run's clip markup, tool fees, own-key fees)"
      : "the provider's price for this run and the agents it called, before Polytrope's markup"
  let note = `cost is ${estimate ? `an estimate of ${price}` : price}`
  if (tree && charged === undefined && tree.markupUsd > 0)
    note += `; a Studio child's markup of ${costText(tree.markupUsd)} is extra`
  const running = children.filter((l) => !SETTLED.has(String(l.status))).length
  if (running > 0)
    note += `; so far: ${running} ${running === 1 ? 'agent it messaged is' : 'agents it messaged are'} still running`
  return `${parts.join(' · ')} · ${note}`
}

/**
 * The agents' routes for the interface, on the account `signed` gives, read again for each call so
 * a sign-in or sign-out since counts.
 */
export function hostedAgents(signed: () => Promise<{ server: string; token: string }>) {
  return {
    list: async () => {
      const { server, token } = await signed()
      return listAgents(server, token)
    },
    send: async (agentId: string, text: string) => {
      const { server, token } = await signed()
      return sendToAgent(server, token, agentId, text)
    },
    follow: async (o: Omit<Parameters<typeof followRun>[0], 'server' | 'token'>) =>
      followRun({ ...o, ...(await signed()) }),
    cardNow: async (approvalId: string) => {
      const { server, token } = await signed()
      return cardNow(server, token, approvalId)
    },
    decide: async (approvalId: string, decision: 'approve' | 'deny') => {
      const { server, token } = await signed()
      return decide(server, token, approvalId, decision)
    },
    receipt: async (runId: string) => {
      const { server, token } = await signed()
      return runReceipt(server, token, runId)
    },
    // Signed out meanwhile (a logout in another terminal): the same line, without the refill time.
    parkedLine: async (refillsAt?: string) => {
      const sign = await signed().catch(() => null)
      return sign ? parkedLine(sign.server, sign.token, refillsAt) : PARKED
    },
  }
}

/**
 * When the person's spent plan refills, in local time (`2026-11-24 10:00`), from `GET /v1/billing`:
 * the latest end of a meter at or past 100%. Undefined when no meter is spent.
 */
/** `2026-11-24 10:00`: an instant in local time. */
function localTime(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

async function refillTime(server: string, token: string): Promise<string | undefined> {
  type Meter = { percentUsed: number; endsAt: string | null } | null
  const { usage } = await call<{ usage: { window: Meter; week: Meter } | null }>(
    server,
    '/v1/billing',
    { token },
  )
  const ends = [usage?.window, usage?.week]
    .flatMap((m) => (m && m.percentUsed >= 100 && m.endsAt ? [Date.parse(m.endsAt)] : []))
    .filter((t) => Number.isFinite(t))
  if (ends.length === 0) return
  return localTime(new Date(Math.max(...ends)))
}

/** The line of a run parked at the plan's line, when its refill time is not known. */
const PARKED = 'Your plan is used up, so the run waits in Polytrope until it refills.'
/**
 * What a run parked at the plan's line says: that it waits, and until when when that is known:
 * `refillsAt` from its `run.window` event, else the billing's spent meter (an older server's run).
 */
export async function parkedLine(
  server: string,
  token: string,
  refillsAt?: string,
): Promise<string> {
  const given = refillsAt ? Date.parse(refillsAt) : Number.NaN
  const at = Number.isFinite(given)
    ? localTime(new Date(given))
    : await refillTime(server, token).catch(() => undefined)
  return at ? `${PARKED.slice(0, -1)} at ${at}.` : PARKED
}

const ENDS = { 'run.finished': 'finished', 'run.failed': 'failed', 'run.cancelled': 'cancelled' }
const RECONNECT_MS = 1000
const GIVE_UP_MS = 30_000
/** How long a stream with only pings goes before the run's status is read, and again after. */
const PARKED_CHECK_MS = 30_000

/**
 * Follows a run's events until it ends, handing each new one to `onEvent` once, in seq order.
 * A stream that closes after `approval.requested` asks `onPause` with the cards still pending,
 * each as its latest request (a card re-opened under the same id replaces the earlier one;
 * `approval.decided` takes it away): true follows on, false answers `waiting`; one that closes
 * after `media.pending` answers `waiting`. A delegated agent's pending card (`delegate.approval`)
 * answers `waiting` at once: the parent's stream stays open until Polytrope decides it. Any other
 * close reconnects after a second, and 30 s with nothing new throws. A run parked at its plan's
 * line answers `parked` at once on its `run.window` event; as a fallback (an older server's run, or
 * a delegated child parked, whose event is on its own stream), every 30 s of only pings on one
 * stream the run is read, and `parked` answered once it or a child is parked.
 */
export async function followRun(o: {
  server: string
  token: string
  runId: string
  onEvent(e: RunEvent): void | Promise<void>
  onPause(pending: RunEvent[]): Promise<boolean>
  signal?: AbortSignal
  sleep?(ms: number): Promise<void>
  now?(): number
}): Promise<'finished' | 'failed' | 'cancelled' | 'waiting' | 'parked'> {
  const sleep =
    o.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        // ^C ends the wait at once.
        const done = () => {
          clearTimeout(timer)
          o.signal?.removeEventListener('abort', done)
          resolve()
        }
        const timer = setTimeout(done, ms)
        o.signal?.addEventListener('abort', done)
      }))
  const now = o.now ?? Date.now
  let after = 0
  // When the run's events stopped: the first close since the last event, not the event itself,
  // so a step that stays quiet on an open stream gets its 30 s of reconnects too.
  let quietSince: number | undefined
  const approvals = new Map<string, RunEvent>()
  /** When this stream opened, or the run last sent news or was read. */
  let heard = now()
  for (;;) {
    let last: string | undefined
    let handing = false
    try {
      const body = await openStream(
        o.server,
        `/v1/runs/${encodeURIComponent(o.runId)}/events?after=${after}`,
        { token: o.token, signal: o.signal },
      )
      heard = now()
      if (body)
        for await (const frame of sseEvents(body, { pings: true })) {
          if (frame.ping) {
            if (now() - heard < PARKED_CHECK_MS) continue
            heard = now()
            // A read that fails (a 5xx, a restart, an answer that is not JSON) is not parked; a
            // refusal (401: signed out elsewhere, 403, 404) ends the follow, as a reconnect's does.
            const run = await call<{
              status?: string
              treeReceipt?: { lines?: { kind?: string; runId?: string; status?: string }[] }
            }>(o.server, `/v1/runs/${encodeURIComponent(o.runId)}`, {
              token: o.token,
              signal: o.signal,
            }).catch((e: unknown) => {
              if (o.signal?.aborted || !(e instanceof PolytropeError)) throw e
              if (e.status >= 400 && e.status < 500) throw e
              return null
            })
            // Parked itself, or waiting on its children while one in its tree is parked at the
            // plan line. The tree's lines do not say which runs it only messaged below its own
            // delegate steps, so any parked one counts while it waits.
            if (
              run?.status === 'waiting_window' ||
              (run?.status === 'waiting_children' &&
                run.treeReceipt?.lines?.some(
                  (l) => l.kind === 'child' && l.status === 'waiting_window',
                ))
            )
              return 'parked'
            continue
          }
          const seq = Number(frame.id)
          if (!Number.isSafeInteger(seq) || seq <= after || !frame.event) continue
          let payload: Record<string, unknown> = {}
          try {
            const parsed: unknown = JSON.parse(frame.data)
            if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>
          } catch {}
          const event = { seq, type: frame.event, payload }
          after = seq
          heard = now()
          quietSince = undefined
          last = event.type
          const id = String(payload.approvalId ?? '')
          if (event.type === 'approval.requested') {
            approvals.delete(id)
            approvals.set(id, event)
          } else if (event.type === 'approval.decided') approvals.delete(id)
          handing = true
          await o.onEvent(event)
          handing = false
          const end = ENDS[event.type as keyof typeof ENDS]
          if (end) return end as 'finished' | 'failed' | 'cancelled'
          if (event.type === 'run.window' && payload.state === 'waiting_window') return 'parked'
          if (event.type === 'delegate.approval' && payload.status === 'pending') return 'waiting'
        }
    } catch (e) {
      // A dropped connection reconnects like a close; a refusal, ^C or a failing handler ends it.
      if (handing || o.signal?.aborted || (e instanceof PolytropeError && e.code !== 'unreachable'))
        throw e
    }
    if (last === 'media.pending') return 'waiting'
    if (last === 'approval.requested') {
      if (!(await o.onPause([...approvals.values()]))) return 'waiting'
      approvals.clear()
      quietSince = undefined
      continue
    }
    quietSince ??= now()
    if (now() - quietSince >= GIVE_UP_MS)
      throw new PolytropeError(
        0,
        'unreachable',
        "The run's events stopped arriving. It goes on in Polytrope.",
      )
    await sleep(RECONNECT_MS)
    if (o.signal?.aborted) throw o.signal.reason
  }
}
