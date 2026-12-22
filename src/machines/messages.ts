import { z } from 'zod'
import { DEVICE_SYSTEMS } from './keys.js'

export const PROTOCOL_VERSION = 1
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const
export const ANSWERS = ['once', 'always', 'no'] as const
export const MACHINE_ERROR_CODES = [
  'bad_request',
  'too_new',
  'unknown_session',
  'unknown_folder',
  'not_reachable',
  'in_use',
  'card_gone',
  'no_model_access',
  'failed',
] as const

const effort = z.enum(EFFORTS)
const answer = z.enum(ANSWERS)
const count = z.number().int().min(0)

export const pictureSchema = z.object({ mediaType: z.string(), base64: z.string() })

export const cardSchema = z.object({
  id: z.string(),
  kind: z.enum([
    'write_outside',
    'network_host',
    'unsandboxed',
    'read_secret',
    'mcp_server',
    'person_files',
    'git_repo',
    'agent',
  ]),
  title: z.string(),
  command: z.string().optional(),
  target: z.string().optional(),
  details: z.array(z.string()).optional(),
  sources: z.array(z.string()),
  options: z.array(answer),
})

const diffLine = z.discriminatedUnion('kind', [
  z.object({
    kind: z.enum(['same', 'add', 'del']),
    text: z.string(),
    marks: z.array(z.tuple([z.number(), z.number()])).optional(),
  }),
  z.object({ kind: z.literal('gap'), skip: z.number() }),
])

export const stepSchema = z.object({
  callId: z.string(),
  name: z.string(),
  summary: z.string(),
  durationMs: z.number(),
  ok: z.boolean(),
  result: z.string(),
  output: z.string(),
  diff: z.object({ startLine: z.number().optional(), lines: z.array(diffLine) }).optional(),
})

export const itemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('user'),
    text: z.string(),
    images: z.number(),
    steered: z.literal(true).optional(),
    from: z.string().optional(),
  }),
  z.object({ kind: z.literal('text'), markdown: z.string() }),
  z.object({ kind: z.literal('step'), step: stepSchema }),
  z.object({ kind: z.literal('receipt'), line: z.string() }),
  z.object({
    kind: z.literal('notice'),
    tone: z.enum(['info', 'ok', 'warn', 'needsYou']),
    text: z.string(),
  }),
  z.object({
    kind: z.literal('shell'),
    command: z.string(),
    output: z.string(),
    code: z.number().nullable(),
    kept: z.literal(true).optional(),
  }),
  z.object({
    kind: z.literal('card'),
    request: cardSchema,
    answer,
    note: z.string().optional(),
  }),
  z.object({ kind: z.literal('thought'), ms: z.number(), text: z.string() }),
  z.object({ kind: z.literal('aside'), question: z.string(), text: z.string() }),
])

/** `at`, `startedAt`: ms since 1970 on the machine's clock. `stopped`: stopped mid-task. */
export const sessionSummarySchema = z.object({
  id: z.string(),
  folder: z.string(),
  title: z.string(),
  state: z.enum(['waiting', 'running', 'stopped', 'done']),
  at: z.number(),
  startedAt: z.number().optional(),
  costUsd: z.number().nullable().optional(),
  card: z.object({ id: z.string(), title: z.string() }).optional(),
})

/** `id` is the command's idempotency key; the answer repeats it as `re`. */
const id = z.string().min(1).max(32)
const session = z.string()

export const toMachineSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('machine.read'), id, protocol: z.number(), app: z.string() }),
  // The app has items [0, from) of `process`.
  z.object({
    type: z.literal('session.open'),
    id,
    session,
    process: z.string().optional(),
    from: count,
  }),
  z.object({ type: z.literal('session.close'), id, session }),
  z.object({
    type: z.literal('session.start'),
    id,
    folder: z.string(),
    text: z.string(),
    images: z.array(pictureSchema).optional(),
    model: z.string().optional(),
    effort: effort.optional(),
    plan: z.boolean().optional(),
  }),
  z.object({ type: z.literal('session.continue'), id, session }),
  // A steer while a turn runs, else a new turn.
  z.object({
    type: z.literal('session.send'),
    id,
    session,
    text: z.string(),
    images: z.array(pictureSchema).optional(),
  }),
  z.object({
    type: z.literal('card.answer'),
    id,
    session,
    card: z.string(),
    answer,
    note: z.string().optional(),
  }),
  z.object({ type: z.literal('session.interrupt'), id, session }),
  z.object({ type: z.literal('jobs.stop'), id, session }),
])

const re = z.string().optional()

export const fromMachineSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('machine.state'),
    re,
    protocol: z.number(),
    version: z.string(),
    name: z.string(),
    system: z.enum(DEVICE_SYSTEMS),
    remember: z.boolean(),
    modelAccess: z.enum(['polytrope', 'key', 'none']),
    folders: z.array(z.object({ path: z.string(), name: z.string() })),
    sessions: z.array(sessionSummarySchema),
  }),
  // Both the replay and the live append: items [from, from + items.length) of `total`.
  z.object({
    type: z.literal('session.items'),
    re,
    session,
    process: z.string(),
    from: count,
    items: z.array(itemSchema),
    total: count,
  }),
  // The whole live state every time, so a lost one costs nothing.
  z.object({
    type: z.literal('session.live'),
    session,
    process: z.string(),
    busy: z.boolean(),
    streaming: z.string(),
    streamBlock: z.number().optional(),
    running: z
      .object({ callId: z.string(), name: z.string(), summary: z.string(), startedAt: z.number() })
      .nullable(),
    thinking: z.number().nullable(),
    waiting: z
      .object({ reason: z.string(), until: z.number().nullable(), attempt: z.string().nullable() })
      .nullable(),
    card: cardSchema.nullable(),
    queue: z.array(z.object({ text: z.string(), steer: z.boolean(), images: z.number() })),
    status: z.object({
      model: z.string(),
      contextPct: z.number().nullable(),
      costUsd: z.number().nullable(),
      effort: z.string().optional(),
      plan: z.boolean().optional(),
      jobs: z.number().optional(),
    }),
  }),
  // `session`: the one a start or a continue made live.
  z.object({ type: z.literal('ok'), re: z.string(), session: z.string().optional() }),
  z.object({
    type: z.literal('error'),
    re,
    session: z.string().optional(),
    code: z.enum(MACHINE_ERROR_CODES),
    message: z.string().optional(),
  }),
])

export type ToMachine = z.infer<typeof toMachineSchema>
export type FromMachine = z.infer<typeof fromMachineSchema>
export type Item = z.infer<typeof itemSchema>
export type Step = z.infer<typeof stepSchema>
export type Card = z.infer<typeof cardSchema>
export type Picture = z.infer<typeof pictureSchema>
export type SessionSummary = z.infer<typeof sessionSummarySchema>
export type MachineErrorCode = (typeof MACHINE_ERROR_CODES)[number]
export type Effort = z.infer<typeof effort>
export type Answer = z.infer<typeof answer>
