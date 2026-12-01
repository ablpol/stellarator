/**
 * Bytes of JSON per estimated token. OpenRouter counted 540,000 bytes of English text as 135,002
 * tokens (live, 2026-10-26); counting bytes rather than characters keeps text in other scripts,
 * two or three bytes a character, from being undercounted.
 */
export const BYTES_PER_TOKEN = 4

/**
 * What an old tool output reads once it is left out of a request: one line. The task under way
 * stubs its own earlier rounds too, so it never invites repeating a send whose result it lost.
 */
export const TOOL_OUTPUT_STUB =
  '[Earlier tool output left out to keep the conversation short. Call the tool again only if it just reads something you still need.]'

/** How many of the newest turns keep their tool outputs whole. */
export const WHOLE_OUTPUT_TURNS = 2

/**
 * What a listed model without a fixed list price is taken to cost a million tokens:
 * `openrouter/auto` (it bills whichever model it picks). A Sonnet-class price, so a run with a small
 * cap can still use the default model. It is a ceiling, not a guess: the transport sends it
 * as `provider.max_price`, so the router may not answer with a model dearer than this.
 */
export const UNPRICED_PRICING: Pricing = { promptPerMillion: 3, completionPerMillion: 15 }

/**
 * What any paid model is taken to cost a million tokens while the model list cannot be read (a
 * worker that never loaded it, with OpenRouter's `/models` down): an Opus-class price, so a dear
 * model's call is not let through as a cheap one. At the default 4,096 output tokens a run capped
 * at $0.10 cannot afford that, so such a run's paid calls are refused before any call, and not
 * counted toward the pause, until the list is back.
 */
export const UNLISTED_PRICING: Pricing = { promptPerMillion: 15, completionPerMillion: 75 }

export interface Pricing {
  promptPerMillion: number
  completionPerMillion: number
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {})

/**
 * What one picture in a request is taken to cost, whatever its size: Anthropic bills about
 * width x height / 750 tokens, and a 1,280 x 960 frame is about 1,600.
 */
export const IMAGE_TOKENS = 1_600
/** Past this many pictures held in a conversation, the older ones are left out (`stubOldImages`)… */
export const IMAGES_HIGH = 16
/** …down to this many of the newest. */
export const IMAGES_LOW = 8
/** Base64 bytes of pictures one request may carry; Anthropic refuses a request over 32 MB. */
export const IMAGE_REQUEST_BYTES_MAX = 20_000_000
/** What a picture left out of a request reads instead. */
export const IMAGE_STUB =
  '[Earlier picture left out to keep the conversation short. Look again if you still need it.]'

/** A picture part: the Responses API's `input_image`, or chat completions' `image_url` (root chat). */
const isImagePart = (value: unknown): value is Record<string, unknown> => {
  const type = !!value && typeof value === 'object' && (value as Record<string, unknown>).type
  return type === 'input_image' || type === 'image_url'
}

/**
 * About how many tokens `value` is once it is JSON on the wire. A picture counts `IMAGE_TOKENS`,
 * its base64 or link nothing, as the provider bills the picture and not its encoding.
 */
export function estimateTokens(value: unknown): number {
  const json = JSON.stringify(value) ?? ''
  if (!json.includes('"input_image"') && !json.includes('"image_url"'))
    return Math.ceil(Buffer.byteLength(json, 'utf8') / BYTES_PER_TOKEN)
  let images = 0
  const text = JSON.stringify(value, (_key, entry: unknown) => {
    if (!isImagePart(entry)) return entry
    images += 1
    return { type: 'input_image' }
  })
  return Math.ceil(Buffer.byteLength(text, 'utf8') / BYTES_PER_TOKEN) + images * IMAGE_TOKENS
}

/** The parts of `item` that hold pictures: a tool output's or a message's content list. */
function partsOf(item: unknown): unknown[] | null {
  const record = asRecord(item)
  if (Array.isArray(record.output)) return record.output
  return Array.isArray(record.content) ? record.content : null
}

const imageBytes = (part: Record<string, unknown>): number => {
  const url = part.imageUrl ?? part.image_url
  return typeof url === 'string' ? url.length : 0
}

/**
 * `items` with the older pictures left out once more than `IMAGES_HIGH` are held or their base64
 * passes `IMAGE_REQUEST_BYTES_MAX`: the newest stay, within `IMAGES_LOW` and half the bytes, and
 * every older one becomes `IMAGE_STUB` text. Cutting a batch at a time keeps the cached prefix
 * stable between cuts. Saved (`imageUrl`) and wire (`image_url`) forms alike; `items` itself when
 * nothing changes.
 */
export function stubOldImages(items: readonly unknown[]): readonly unknown[] {
  const held: { item: number; part: number; bytes: number }[] = []
  items.forEach((item, index) => {
    partsOf(item)?.forEach((part, at) => {
      if (isImagePart(part)) held.push({ item: index, part: at, bytes: imageBytes(part) })
    })
  })
  const total = held.reduce((sum, image) => sum + image.bytes, 0)
  if (held.length <= IMAGES_HIGH && total <= IMAGE_REQUEST_BYTES_MAX) return items
  const stub = new Set<string>()
  let kept = 0
  let bytes = 0
  for (const image of held.toReversed()) {
    const fits = kept < IMAGES_LOW && bytes + image.bytes <= IMAGE_REQUEST_BYTES_MAX / 2
    if (fits && stub.size === 0) {
      kept += 1
      bytes += image.bytes
    } else stub.add(`${image.item}:${image.part}`)
  }
  return items.map((item, index) => {
    const parts = partsOf(item)
    if (!parts?.some((_part, at) => stub.has(`${index}:${at}`))) return item
    const record = asRecord(item)
    const swapped = parts.map((part, at) =>
      stub.has(`${index}:${at}`) ? { type: 'input_text', text: IMAGE_STUB } : part,
    )
    return Array.isArray(record.output)
      ? { ...record, output: swapped }
      : { ...record, content: swapped }
  })
}

/** What a picture becomes when the model refused the request that carried it. */
export const REFUSED_IMAGE_STUB =
  '[A picture was here. The model refused the request that carried it, so it was taken out: this model takes no pictures.]'

/** `items` with every picture taken out (`REFUSED_IMAGE_STUB` in its place); `items` itself when it holds none. */
export function withoutImages(items: readonly unknown[]): readonly unknown[] {
  if (!items.some((item) => partsOf(item)?.some(isImagePart))) return items
  return items.map((item) => {
    const parts = partsOf(item)
    if (!parts?.some(isImagePart)) return item
    const record = asRecord(item)
    const swapped = parts.map((part) =>
      isImagePart(part) ? { type: 'input_text', text: REFUSED_IMAGE_STUB } : part,
    )
    return Array.isArray(record.output)
      ? { ...record, output: swapped }
      : { ...record, content: swapped }
  })
}

/**
 * Whether an endpoint refused a request, before any answer, for a picture in it: a 400, 404, 415 or 422 whose
 * words name images (OpenRouter's 404 "No endpoints found that support image input", for one of the quarter
 * of its tool models that take text only). A failure once the answer had begun is not one: it may be billed.
 */
export function refusedForPicture(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const { statusCode, body } = error as { statusCode?: unknown; body?: unknown }
  if (statusCode !== 400 && statusCode !== 404 && statusCode !== 415 && statusCode !== 422) {
    return false
  }
  return /image|vision|modalit/i.test(`${error.message} ${typeof body === 'string' ? body : ''}`)
}

/** What the SDK writes before the JSON of a settled deferred tool's `tool_task_result` message. */
const TASK_RESULT_BOUNDARY = '[tool task result'

/**
 * Whether a saved message is the envelope the SDK injects when a deferred tool settles (a
 * user-role `tool_task_result` message), not something the person wrote. The person's message
 * and this one are both user-role, so anything that finds "the last user message" must skip it.
 */
export function isTaskResultEnvelope(item: unknown): boolean {
  if (item === null || typeof item !== 'object') return false
  const record = item as Record<string, unknown>
  if (record.type === 'tool_task_result') return true
  if (record.role !== 'user' || (record.type !== undefined && record.type !== 'message')) {
    return false
  }
  const content = record.content
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .map((part) => (part as Record<string, unknown> | null)?.text)
            .filter((part): part is string => typeof part === 'string')
            .join('')
        : ''
  if (!text.startsWith(TASK_RESULT_BOUNDARY)) return false
  const body = text.slice(text.indexOf('\n') + 1)
  try {
    return (JSON.parse(body) as Record<string, unknown> | null)?.type === 'tool_task_result'
  } catch {
    return false
  }
}

/** What starts every note the loop itself writes to the model, so no one takes it for the person. */
export const HARNESS_NOTE_PREFIX = '[harness note: from Polytrope, not from the person]'

/** A note from the loop to the model (a cut-off reply, the run nearly spent), as a user message. */
export function harnessNote(text: string): { role: 'user'; content: string } {
  return { role: 'user', content: `${HARNESS_NOTE_PREFIX} ${text}` }
}

/**
 * Whether a message is a note `harnessNote` wrote, not something the person wrote: as saved, or as
 * sent with its text in parts (a cache breakpoint makes it one `input_text` part).
 */
export function isHarnessNote(item: unknown): boolean {
  const record = asRecord(item)
  return record.role === 'user' && (textOf(record.content) ?? '').startsWith(HARNESS_NOTE_PREFIX)
}

/** A message the person wrote: user-role, not a settled tool's envelope, not the loop's note. */
export function isPersonMessage(item: unknown): boolean {
  const record = asRecord(item)
  return (
    record.role === 'user' &&
    (record.type === undefined || record.type === 'message') &&
    // A settled deferred tool's envelope is tool output in a user-role message.
    !isTaskResultEnvelope(item) &&
    // The loop's own notes belong to the turn they were written in.
    !isHarnessNote(item)
  )
}

/** A message's text, whether its content is a string or a list of text parts. */
export function textOf(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts = content.map((part) => asRecord(part).text)
  return parts.every((part) => typeof part === 'string') ? parts.join('') : null
}

/**
 * What the model reads after the output limit cut its reply off: inside a call, while thinking,
 * or mid-text. The text case is the reference harness's wording, which E0's wire check LS10
 * found continues the text rather than restarting it.
 */
export const CUT_OFF = {
  tool: (name: string) =>
    `The output limit cut off your call to ${name}, so it did not run. Call it again with shorter arguments, or split the work into smaller calls.`,
  thinking:
    'The output limit cut off your reply while you were still thinking. Think less and answer, or take a smaller step.',
  text: "Your last response hit the output limit and was cut off mid-text. Continue right where it stopped, without repeating it; if what you're writing is long, split it into smaller pieces.",
}

/**
 * What the model reads after a reply with no words and no call: some models end a turn on thinking alone
 * (Grok 4.3 through OpenRouter did, 2026-11-30), and the run would report an empty answer as done.
 */
export const EMPTY_REPLY =
  'Your last reply had no text and called no tool. If the work is done, give your answer now; if it is not, go on with your tools.'

/**
 * What the model reads once a turn after a reply that writes a tool call out as text and makes none: Llama 4
 * Scout wrote `edit(path=...)` with an output it made up, Nova 2 Lite leaked its call markup (2026-11-30).
 */
export const WRITTEN_CALL =
  'You wrote a tool call as text, so nothing ran, and any output you showed for it is not real. Make the call itself with your tools.'

/** The output of a call the output limit cut off mid-write: kept, answered, never run. */
export const CUT_CALL_OUTPUT = 'Not run: the output limit cut this call off before it was complete.'

/**
 * The user message added after a tool round when a stop condition ends the loop, asking for the
 * final answer. It is only ever the last item of a request, never saved to the thread's state.
 * The SDK's own words (`allowFinalResponse: true`); a test keeps them equal while it is installed.
 */
export const DEFAULT_FINAL_RESPONSE_DIRECTIVE =
  'You have reached the tool-use limit, and tools are no longer available. Do not attempt to call any more tools. Using the information you already have, write your final answer now.'

const isFinalAnswerDirective = (item: unknown): boolean =>
  isPersonMessage(item) && textOf(asRecord(item).content) === DEFAULT_FINAL_RESPONSE_DIRECTIVE

/**
 * A request's input split into turns: a turn starts at every user message but the SDK's
 * final-answer directive, which belongs to the tool round it ends. A tool round that got no
 * reply (its follow-up refused for the cap, failed or cancelled) is a turn of its own, so the
 * person's next message never joins it and the budget still applies to it. Items before the
 * first user message open the first turn.
 */
export function splitTurns(items: readonly unknown[]): unknown[][] {
  const turns: unknown[][] = []
  for (const item of items) {
    const current = turns.at(-1)
    if (!current || (isPersonMessage(item) && !isFinalAnswerDirective(item))) turns.push([item])
    else current.push(item)
  }
  return turns
}

/**
 * The last round of `items`: the notes and outputs at their end, and the model's output before
 * them (its reasoning, text and calls), back to the round or message before it.
 */
export function lastRound(items: readonly unknown[]): unknown[] {
  let at = items.length
  const isOutput = (item: unknown) => {
    const record = asRecord(item)
    return record.role === 'user' || String(record.type).endsWith('_output')
  }
  while (at > 0 && isOutput(items[at - 1])) at--
  while (at > 0 && !isOutput(items[at - 1])) at--
  return items.slice(at)
}

/**
 * One command's result in a `shell_call_output` with its output left out: the stub for `stdout`,
 * nothing for `stderr`, the outcome kept. A request has them at the top of the entry; a saved
 * state, as the SDK's schema wants them, in `additionalProperties`.
 */
function stubbedShellResult(entry: unknown): unknown {
  const swap = (record: Record<string, unknown>) => ({
    ...record,
    ...('stdout' in record && { stdout: TOOL_OUTPUT_STUB }),
    ...('stderr' in record && { stderr: '' }),
  })
  const record = asRecord(entry)
  return 'additionalProperties' in record
    ? { ...record, additionalProperties: swap(asRecord(record.additionalProperties)) }
    : swap(record)
}

/**
 * The item with its tool output replaced by `TOOL_OUTPUT_STUB`, or null when it has none. With
 * `serverOnly`, only a server tool's content (the page web fetch read, what web search found) is.
 */
function stubbed(item: unknown, serverOnly = false): Record<string, unknown> | null {
  const record = asRecord(item)
  const type = typeof record.type === 'string' ? record.type : ''
  if (!serverOnly && type === 'shell_call_output' && Array.isArray(record.output)) {
    if (estimateTokens(record.output) <= estimateTokens(TOOL_OUTPUT_STUB)) return null
    return { ...record, output: record.output.map(stubbedShellResult) }
  }
  const field =
    !serverOnly && (type === 'function_call_output' || type === 'custom_tool_call_output')
      ? 'output'
      : type.startsWith('openrouter:') && typeof record.content === 'string'
        ? 'content'
        : null
  if (!field || !(field in record)) return null
  if (estimateTokens(record[field]) <= estimateTokens(TOOL_OUTPUT_STUB)) return null
  return { ...record, [field]: TOOL_OUTPUT_STUB }
}

const callIdOf = (item: unknown): string | null => {
  const record = asRecord(item)
  const id = record.call_id ?? record.callId
  return typeof id === 'string' ? id : null
}

/** Drops tool calls and outputs whose other half is not among `items`. */
export function withoutOrphans(items: unknown[]): unknown[] {
  const ids = (type: string) =>
    new Set(
      items
        .filter((item) => asRecord(item).type === type)
        .map(callIdOf)
        .filter((id): id is string => id !== null),
    )
  const calls = ids('function_call')
  const outputs = ids('function_call_output')
  return items.filter((item) => {
    const { type } = asRecord(item)
    const id = callIdOf(item)
    if (type === 'function_call') return id === null || outputs.has(id)
    if (type === 'function_call_output') return id === null || calls.has(id)
    return true
  })
}

export interface BoundOptions {
  /** The most tokens the request may be, `fixedTokens` included. */
  budgetTokens: number
  /** What the rest of the request takes: the instructions, with the memory note, and the tools. */
  fixedTokens?: number
  /** How many of the newest turns keep their tool outputs; `WHOLE_OUTPUT_TURNS` by default. */
  wholeOutputTurns?: number
  /**
   * When the newest turn is still past the budget with its earlier rounds stubbed, its last
   * round's server-tool content (pages, search results) becomes `TOOL_OUTPUT_STUB` too, and then,
   * in a turn that has its reply, every tool output before that reply; a task under way keeps its
   * last round's tool results. Only for where the request would otherwise not be sent at all: the
   * run cap, a second context error.
   */
  stubNewest?: boolean
}

export interface BoundedInput {
  items: unknown[]
  /** The estimated tokens of the request: `fixedTokens` and `items`. */
  tokens: number
  /** How many of the oldest turns were left out. */
  droppedTurns: number
  /** How many tool outputs of what is sent were replaced by `TOOL_OUTPUT_STUB`. */
  stubbedOutputs: number
}

interface Shaped {
  /** How many of the newest turns kept their tool outputs. */
  whole: number
  turns: unknown[][]
  /** Per turn, how many of its tool outputs became the stub. */
  stubs: number[]
}

/** The estimated tokens of `items`. */
export const sizeOf = (items: readonly unknown[]) =>
  items.reduce<number>((sum, item) => sum + estimateTokens(item), 0)

/**
 * `turns` with the tool outputs of all but the newest `whole` turns stubbed. With `newest`, the
 * newest turn's too: `rounds` its outputs before its last round while its task is under way (that
 * round holds a tool output), `pages` also its server-tool content, and `all` a turn's outputs
 * before its last round even once it has its reply.
 */
function shape(
  turns: readonly unknown[][],
  whole: number,
  newest?: 'rounds' | 'pages' | 'all',
): Shaped {
  const stubs: number[] = []
  const shaped = turns.map((turn, index) => {
    const kept = index >= turns.length - whole
    const cut = kept && newest !== undefined && index === turns.length - 1
    if (kept && !cut) {
      stubs.push(0)
      return turn
    }
    const last = cut ? lastRound(turn) : []
    // A turn with its reply (a summary request, a cut-off reply's continuation) keeps its rounds.
    const underWay = last.some((item) => String(asRecord(item).type).endsWith('_output'))
    // Where the newest turn's kept part starts; an older turn is stubbed whole.
    const round = !cut ? turn.length : underWay || newest === 'all' ? turn.length - last.length : 0
    let count = 0
    const items = turn.map((item, at) => {
      const stub = at < round ? stubbed(item) : newest !== 'rounds' ? stubbed(item, true) : null
      if (!stub) return item
      count += 1
      return stub
    })
    stubs.push(count)
    return items
  })
  return { whole, turns: shaped, stubs }
}

/**
 * The first of `turns` kept when the oldest go until the rest fits `budgetTokens` beside
 * `fixedTokens`; the newest turn always stays.
 */
function firstKept(turns: readonly unknown[][], fixedTokens: number, budgetTokens: number) {
  let tokens = fixedTokens
  let start = turns.length
  for (let index = turns.length - 1; index >= 0; index--) {
    const size = sizeOf(turns[index] ?? [])
    if (index < turns.length - 1 && tokens + size > budgetTokens) break
    tokens += size
    start = index
  }
  return start
}

/**
 * A request's input cut to `budgetTokens`. While it fits, it goes as it is, nothing stubbed, so
 * each request repeats the one before and the provider reads it from the cache (append-only).
 * Past the budget, tool outputs older than the newest `wholeOutputTurns` turns become
 * `TOOL_OUTPUT_STUB`. If that is still over, the outputs of all but the newest turn become stubs
 * as well before any turn goes, and then the oldest whole turns go until the rest fits: with the
 * newest `wholeOutputTurns` turns whole when they fit together, otherwise with the stubs, so a
 * long earlier exchange is kept stubbed rather than dropped. The newest turn always stays: alone
 * past the budget while its task is under way, its tool outputs before its last round become
 * stubs (with `stubNewest`, then its pages, and then a finished turn's outputs too), with what
 * older turns then fit beside it, and past it if it must. A turn is never split, so a tool call
 * keeps its result; a call or result whose other half was in a dropped turn goes too.
 */
export function boundInput(items: readonly unknown[], options: BoundOptions): BoundedInput {
  const fixed = options.fixedTokens ?? 0
  const budget = options.budgetTokens
  const size = fixed + sizeOf(items)
  if (size <= budget) return { items: [...items], tokens: size, droppedTurns: 0, stubbedOutputs: 0 }
  const whole = options.wholeOutputTurns ?? WHOLE_OUTPUT_TURNS
  const turns = splitTurns(items)
  const finish = (shaped: Shaped, start: number): BoundedInput => {
    const stubbedOutputs = shaped.stubs.slice(start).reduce((sum, count) => sum + count, 0)
    let kept = shaped.turns.slice(start).flat()
    if (start > 0) kept = withoutOrphans(kept)
    if (start === 0 && stubbedOutputs === 0) kept = [...items]
    return { items: kept, tokens: fixed + sizeOf(kept), droppedTurns: start, stubbedOutputs }
  }

  // From the most tool outputs kept whole to the fewest: the newest turn's alone.
  const shapes: Shaped[] = []
  for (let keep = whole; keep >= Math.min(whole, 1); keep--) shapes.push(shape(turns, keep))
  const fewest = shapes.at(-1) ?? shape(turns, whole)
  for (const shaped of shapes) {
    if (fixed + sizeOf(shaped.turns.flat()) <= budget) return finish(shaped, 0)
  }
  for (const shaped of shapes) {
    const start = firstKept(shaped.turns, fixed, budget)
    if (shaped !== fewest && start > turns.length - shaped.whole) continue
    const bounded = finish(shaped, start)
    if (bounded.tokens <= budget) return bounded
    // The newest turn alone is past the budget: one long task, whose only bound inside a run
    // this is on the SDK engine. Its rounds before the last are stubbed, then its pages, then
    // (a turn with its reply past the window, which would otherwise fail every later run) the rest.
    const newest = (mode: 'rounds' | 'pages' | 'all') => {
      const cut = shape(turns, shaped.whole, mode)
      return finish(cut, firstKept(cut.turns, fixed, budget))
    }
    const rounds = newest('rounds')
    if (rounds.tokens <= budget || !options.stubNewest) return rounds
    const pages = newest('pages')
    return pages.tokens <= budget ? pages : newest('all')
  }
  return finish(fewest, firstKept(fewest.turns, fixed, budget))
}

/**
 * A thread's saved conversation cut to what a later request could still carry, so the saved
 * state stops growing. While it fits `budgetTokens` it is saved as it is, every tool output
 * whole, so the next request starts with the last one sent (append-only). Past it, tool outputs
 * older than the newest `WHOLE_OUTPUT_TURNS` turns are saved as the stub, as every later request
 * sends them (`boundInput`), and a turn goes when it would not fit beside the newer ones even
 * with every tool output a stub; an output whose call went with it goes too. The newest turn
 * stays as it is, open calls and all. `items` itself when nothing changes.
 */
export function trimSavedMessages(
  items: readonly unknown[],
  budgetTokens: number,
): readonly unknown[] {
  if (sizeOf(items) <= budgetTokens) return items
  const turns = splitTurns(items)
  const start = firstKept(shape(turns, 0).turns, 0, budgetTokens)
  const saved = shape(turns, WHOLE_OUTPUT_TURNS)
  if (start === 0 && saved.stubs.every((count) => count === 0)) return items
  const gone = new Set(
    turns
      .slice(0, start)
      .flat()
      .filter((item) => asRecord(item).type === 'function_call')
      .map(callIdOf)
      .filter((id): id is string => id !== null),
  )
  return saved.turns
    .slice(start)
    .flat()
    .filter((item) => {
      if (asRecord(item).type !== 'function_call_output') return true
      const id = callIdOf(item)
      return id === null || !gone.has(id)
    })
}

/** The estimated tokens of a Responses request body: its input and everything else it carries. */
export function requestTokens(body: Record<string, unknown>): number {
  const input = Array.isArray(body.input) ? (body.input as unknown[]) : []
  return input.reduce<number>(
    (sum, item) => sum + estimateTokens(item),
    estimateTokens({ ...body, input: [] }),
  )
}

/** The model list's price step: it shows prices a million tokens to 4 decimals. */
const PRICE_DECIMALS = 4
const PRICE_SCALE = 10 ** PRICE_DECIMALS

/**
 * The prices a paid request may be answered at, at most: `pricing` one step of the model list's
 * 4 decimals above, so a list price the list rounded down still fits under it. The transport
 * checks the call's cost at these prices and sends them as `max_price`.
 */
export function priceCeiling(pricing: Pricing): Pricing {
  const up = (value: number) => (Math.ceil(value * PRICE_SCALE - 1e-6) + 1) / PRICE_SCALE
  return {
    promptPerMillion: up(pricing.promptPerMillion),
    completionPerMillion: up(pricing.completionPerMillion),
  }
}

/** OpenRouter's `provider.max_price` for `pricing`: dollars a million tokens, as strings. */
export function maxPriceOf(pricing: Pricing): { prompt: string; completion: string } {
  return {
    prompt: pricing.promptPerMillion.toFixed(PRICE_DECIMALS),
    completion: pricing.completionPerMillion.toFixed(PRICE_DECIMALS),
  }
}

/** The most a call can cost: its input, and every output token it may write. */
export function worstCaseCostUsd(
  inputTokens: number,
  maxOutputTokens: number,
  pricing: Pricing,
): number {
  return (
    (inputTokens * pricing.promptPerMillion + maxOutputTokens * pricing.completionPerMillion) / 1e6
  )
}

/**
 * How many input tokens a call may send for at most `leftUsd`, with every output token it may
 * write paid for first; -1 when even that output could cost more, and Infinity when input is free
 * (a free request costs nothing, whatever is left).
 */
export function affordableTokens(leftUsd: number, maxOutputTokens: number, pricing: Pricing) {
  if (pricing.promptPerMillion === 0 && pricing.completionPerMillion === 0) {
    return Number.POSITIVE_INFINITY
  }
  const room = leftUsd - (maxOutputTokens * pricing.completionPerMillion) / 1e6
  if (room < 0) return -1
  if (pricing.promptPerMillion === 0) return Number.POSITIVE_INFINITY
  return Math.floor((room * 1e6) / pricing.promptPerMillion)
}

const CONTEXT_PATTERN =
  /context[ _]length|context window|maximum context|too many tokens|prompt is too long|input is too long/i

/**
 * Whether OpenRouter's answer says the request is longer than the model takes: a 400 that says
 * so (live: "This endpoint's maximum context length is 65536 tokens. However, you requested
 * about ..."), or a 413.
 */
export function isContextTooLong(status: number, body: string): boolean {
  if (status === 413) return true
  return status === 400 && CONTEXT_PATTERN.test(body)
}

/** The model's window in tokens, when the context error names it. */
export function contextLimitOf(body: string): number | null {
  const match = /maximum context length is (\d+)/i.exec(body)
  return match?.[1] ? Number(match[1]) : null
}

/** Why the transport ends a run instead of sending: the run cap, or a context too long to send. */
export type ContextStop = 'run_cap_reached' | 'context_too_long'

/** Thrown in place of a request the run cap cannot cover; the runner already knows why. */
export class ContextStopError extends Error {
  readonly code: ContextStop

  constructor(code: ContextStop) {
    super(`agent model request not sent: ${code}`)
    this.name = 'ContextStopError'
    this.code = code
  }
}
