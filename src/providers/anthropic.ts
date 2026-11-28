import Anthropic from '@anthropic-ai/sdk'
import type * as Beta from '@anthropic-ai/sdk/resources/beta/messages/messages'
import type { ResponseEvent, WireResponse, WireUsage } from '../engine/responses-api.js'
import { priceOf } from './prices.js'
import {
  askWhileBusy,
  eventStreamResponse,
  isRecord,
  plainText,
  type Row,
  type Send,
  type Wait,
} from './shared.js'

/**
 * The loop's OpenRouter Responses request sent to Anthropic's Messages API, and the Messages stream
 * read back as Responses frames, so `postResponse` and the loop run on it unchanged. Requests go
 * through the SDK's beta namespace, which carries the thinking-binding control (`BINDING_BETA`).
 */

type Block = Beta.BetaContentBlockParam
type Part = Beta.BetaTextBlockParam | Beta.BetaImageBlockParam
type Params = Beta.MessageCreateParamsStreaming

/** OpenRouter's name for a thinking block's reasoning format; only these replay as thinking. */
const FORMAT = 'anthropic-claude-v1'
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
/** They take effort low to max but not `xhigh`, and no `thinking.display` (it came with 4.7). */
const NO_XHIGH_OR_DISPLAY = new Set(['claude-opus-4-6', 'claude-sonnet-4-6'])

/** Whether the model takes effort and adaptive thinking: the skill's current table, Haiku 4.5 aside. */
const thinks = (model: string) => priceOf(model, 0) !== null && model !== 'claude-haiku-4-5'

/**
 * The beta that lets a request say what happens to a replayed thinking block whose conversation
 * changed since it was made. The harness changes earlier turns (a compaction keeps the last round
 * with its thinking under a new summary; older pictures become stubs; the final-answer instruction
 * is sent but not kept), and on accounts made from 2026-08-31, and on any request that sets the
 * control, such a block fails the whole request with a 400 by default. With `drop_block` the API
 * leaves the block out instead, and every thinking block after it, and reports each one in the
 * response's `input_transformations`. It is a stopgap until the engine stops making those edits.
 * The control goes only with `thinking: { type: 'adaptive' }` (with `disabled`, `enabled` or
 * `between_tools` it is a 400) and only with this header (without it, a 400).
 */
const BINDING_BETA = 'thinking-binding-controls-2026-08-01'
const BINDING = { prefix_mismatch_behavior: 'drop_block' } as const

const fail = (what: string): never => {
  throw new Error(`The anthropic provider cannot send ${what}`)
}

function image(url: unknown): Beta.BetaImageBlockParam {
  if (typeof url !== 'string') return fail('an input_image without image_url')
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(url)
  if (!match) return { type: 'image', source: { type: 'url', url } }
  const [, mediaType = '', data = ''] = match
  const media_type = mediaType as Beta.BetaBase64ImageSource['media_type']
  return { type: 'image', source: { type: 'base64', media_type, data } }
}

/**
 * A message's content, a string or Responses parts, as text and image blocks; `decode` is for a
 * tool's output (`plainText`). An empty text part is left out: the API refuses an empty text block.
 */
function parts(content: unknown, decode = (text: string) => text): Part[] {
  if (typeof content === 'string') return content === '' ? [] : [{ type: 'text', text: content }]
  if (!Array.isArray(content)) return fail('a message without content')
  return content.flatMap((part: unknown): Part[] => {
    if (!isRecord(part)) return fail('a content part that is not an object')
    if (part.type === 'input_text' || part.type === 'output_text') {
      const text = decode(String(part.text))
      return text === '' ? [] : [{ type: 'text', text }]
    }
    if (part.type === 'input_image') return [image(part.image_url)]
    return fail(`a ${String(part.type)} part`)
  })
}

/** A call's arguments as the tool_use input: the parsed object, {} when they are not one. */
function argsOf(raw: unknown): Row {
  try {
    const parsed: unknown = JSON.parse(String(raw))
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** The thinking block a reasoning item was made from, or null when it is not Anthropic's. */
function thought(item: Row): Block | null {
  if (item.format !== FORMAT) return null
  if (typeof item.encrypted_content === 'string') {
    return { type: 'redacted_thinking', data: item.encrypted_content }
  }
  // A block cut before its signature arrived cannot be replayed: the API refuses it.
  if (typeof item.signature !== 'string' || item.signature === '') return null
  const first: unknown = Array.isArray(item.content) ? item.content[0] : undefined
  const text = isRecord(first) && typeof first.text === 'string' ? first.text : ''
  return { type: 'thinking', thinking: text, signature: item.signature }
}

/** The input items as messages, consecutive items of one role in one message. */
function messagesOf(input: unknown): Beta.BetaMessageParam[] {
  const messages: { role: 'user' | 'assistant'; content: Block[] }[] = []
  const add = (role: 'user' | 'assistant', blocks: Block[]) => {
    if (blocks.length === 0) return
    const last = messages.at(-1)
    if (last?.role === role) last.content.push(...blocks)
    else messages.push({ role, content: blocks })
  }
  for (const item of Array.isArray(input) ? input : fail('a request without input')) {
    if (!isRecord(item)) return fail('an input item that is not an object')
    const type = item.type ?? 'message'
    if (type === 'message' && (item.role === 'user' || item.role === 'assistant')) {
      add(item.role, parts(item.content))
    } else if (type === 'function_call') {
      const id = String(item.call_id)
      add('assistant', [
        { type: 'tool_use', id, name: String(item.name), input: argsOf(item.arguments) },
      ])
    } else if (type === 'function_call_output') {
      const content =
        typeof item.output === 'string' ? plainText(item.output) : parts(item.output, plainText)
      add('user', [{ type: 'tool_result', tool_use_id: String(item.call_id), content }])
    } else if (type === 'reasoning') {
      const block = thought(item)
      if (block) add('assistant', [block])
    } else {
      fail(`a ${String(type)} item`)
    }
  }
  return messages
}

function toolOf(tool: unknown): Beta.BetaTool {
  if (!isRecord(tool) || tool.type !== 'function') {
    throw new Error('The anthropic provider takes function tools only')
  }
  return {
    name: String(tool.name),
    ...(typeof tool.description === 'string' && { description: tool.description }),
    input_schema: tool.parameters as Beta.BetaTool.InputSchema,
    eager_input_streaming: true,
  }
}

/**
 * A Responses request body as Messages API parameters; fields with no counterpart are not sent.
 * A thinking model gets the binding control (`BINDING_BETA`) whenever its thinking is set, and,
 * when no effort is given, whenever the request replays a thinking block (the model thinks by
 * default then, and the block can be bound to an edited history): `thinking` is then adaptive with
 * no display, which is what the model runs when `thinking` is left out.
 */
export function toAnthropic(body: Record<string, unknown>): Params {
  const model = typeof body.model === 'string' ? body.model : fail('a request without a model')
  const { tool_choice: choice } = body
  if (choice !== undefined && choice !== 'auto' && choice !== 'none') {
    fail(`tool_choice ${JSON.stringify(choice)}`)
  }
  const effort = isRecord(body.reasoning) ? body.reasoning.effort : undefined
  let level = typeof effort === 'string' && EFFORTS.has(effort) ? effort : 'low'
  if (level === 'xhigh' && NO_XHIGH_OR_DISPLAY.has(model)) level = 'high'
  const messages = messagesOf(body.input)
  const replays = messages.some(
    (message) =>
      Array.isArray(message.content) &&
      message.content.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking'),
  )
  const effortSet = typeof effort === 'string' && thinks(model)
  const bound = thinks(model) && (effortSet || replays)
  return {
    model,
    max_tokens: typeof body.max_output_tokens === 'number' ? body.max_output_tokens : 64_000,
    stream: true,
    ...(typeof body.instructions === 'string' && {
      system: [{ type: 'text', text: body.instructions }],
    }),
    messages,
    ...(Array.isArray(body.tools) && { tools: body.tools.map(toolOf) }),
    ...(choice === 'none' && { tool_choice: { type: 'none' } }),
    ...(isRecord(body.cache_control) && {
      cache_control: body.cache_control as unknown as Beta.BetaCacheControlEphemeral,
    }),
    ...(effortSet && {
      output_config: { effort: level as Beta.BetaOutputConfig['effort'] },
    }),
    ...(bound && {
      thinking:
        !effortSet || NO_XHIGH_OR_DISPLAY.has(model)
          ? { type: 'adaptive', block_binding: BINDING }
          : { type: 'adaptive', display: 'summarized', block_binding: BINDING },
      betas: [BINDING_BETA],
    }),
  }
}

/** The usage counts a stream has reported so far. */
interface Counts {
  fresh: number
  read: number
  write: number
  out: number
  thinking: number
}

/** Anthropic's counts as OpenRouter's: every input token in `input_tokens`, the cost from `priceOf`. */
function wireUsage(model: string, c: Counts): WireUsage {
  const input = c.fresh + c.read + c.write
  const price = priceOf(model, input)
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: c.read, cache_write_tokens: c.write },
    output_tokens: c.out,
    output_tokens_details: { reasoning_tokens: c.thinking },
    total_tokens: input + c.out,
    ...(price && {
      cost:
        (c.fresh * price.inPerM +
          c.read * price.cacheReadPerM +
          c.write * price.cacheWritePerM +
          c.out * price.outPerM) /
        1e6,
    }),
  }
}

/** The output item a content block starts, and the part its deltas write to. */
function started(block: Beta.BetaRawContentBlockStartEvent['content_block'], id: string) {
  switch (block.type) {
    case 'text': {
      const part = { type: 'output_text', text: block.text, annotations: [] }
      return {
        item: { type: 'message', id, role: 'assistant', status: 'in_progress', content: [part] },
        part,
      }
    }
    case 'thinking': {
      const part = { type: 'reasoning_text', text: block.thinking }
      const { signature } = block
      return {
        item: { type: 'reasoning', id, summary: [], content: [part], format: FORMAT, signature },
        part,
      }
    }
    case 'redacted_thinking':
      return {
        item: { type: 'reasoning', id, summary: [], encrypted_content: block.data, format: FORMAT },
      }
    case 'tool_use':
      return {
        item: {
          type: 'function_call',
          id: block.id,
          call_id: block.id,
          name: block.name,
          arguments: '',
          status: 'in_progress',
        },
      }
    default:
      throw new Error(`The anthropic provider cannot read a ${block.type} block`)
  }
}

const messageOf = (error: InstanceType<typeof Anthropic.APIError>): string => {
  const body = error.error
  return isRecord(body) && isRecord(body.error) && typeof body.error.message === 'string'
    ? body.error.message
    : error.message
}

/** How many thinking blocks the API left out of the request, when it says (the binding beta). */
const droppedOf = (list: Beta.BetaInputTransformation[] | null | undefined) =>
  list ? list.filter((entry) => entry.type === 'thinking_dropped').length : undefined

/**
 * The Messages stream as Responses frames: an added and a done frame per block, a text delta per
 * text delta, then `response.completed`, `response.incomplete` (the limit was reached) or
 * `response.failed` at `message_stop`. While the model thinks or writes a call's arguments, each
 * delta is a `response.reasoning_text.delta` or `response.function_call_arguments.delta` frame, so
 * the loop's idle timer hears the stream is alive; the loop takes neither for output. The terminal
 * response carries `thinking_dropped` when the API reported its input transformations. A stream
 * that ends before `message_stop` ends with no terminal frame; an error event is an `error` frame;
 * an aborted `signal` throws its reason.
 */
async function* frames(
  events: AsyncIterable<Beta.BetaRawMessageStreamEvent>,
  signal: AbortSignal,
): AsyncGenerator<ResponseEvent> {
  let id = ''
  let model = ''
  const counts: Counts = { fresh: 0, read: 0, write: 0, out: 0, thinking: 0 }
  const output: Row[] = []
  const blocks = new Map<number, { item: Row; part?: { text: string } }>()
  let stop: Beta.BetaStopReason | null = null
  let category: string | null = null
  let dropped: number | undefined
  try {
    for await (const event of events) {
      if (event.type === 'message_start') {
        ;({ id, model } = event.message)
        dropped = droppedOf(event.message.input_transformations)
        const u = event.message.usage
        counts.fresh = u.input_tokens
        counts.read = u.cache_read_input_tokens ?? 0
        counts.write = u.cache_creation_input_tokens ?? 0
        counts.out = u.output_tokens
      } else if (event.type === 'content_block_start') {
        const block = started(event.content_block, `${id}_${event.index}`)
        blocks.set(event.index, block)
        output.push(block.item)
        yield {
          type: 'response.output_item.added',
          output_index: output.length - 1,
          item: block.item,
        }
      } else if (event.type === 'content_block_delta') {
        const block = blocks.get(event.index)
        if (!block) continue
        const delta = event.delta
        if (delta.type === 'text_delta' && block.part) {
          block.part.text += delta.text
          yield {
            type: 'response.output_text.delta',
            item_id: block.item.id,
            output_index: output.indexOf(block.item),
            content_index: 0,
            delta: delta.text,
          }
        } else if (delta.type === 'thinking_delta' && block.part) {
          block.part.text += delta.thinking
          yield {
            type: 'response.reasoning_text.delta',
            item_id: block.item.id,
            output_index: output.indexOf(block.item),
            content_index: 0,
            delta: delta.thinking,
          }
        } else if (delta.type === 'signature_delta') {
          block.item.signature = delta.signature
        } else if (delta.type === 'input_json_delta') {
          block.item.arguments = String(block.item.arguments) + delta.partial_json
          yield {
            type: 'response.function_call_arguments.delta',
            item_id: block.item.id,
            output_index: output.indexOf(block.item),
            delta: delta.partial_json,
          }
        }
      } else if (event.type === 'content_block_stop') {
        const block = blocks.get(event.index)
        if (!block) continue
        if ('status' in block.item) block.item.status = 'completed'
        const index = output.indexOf(block.item)
        yield { type: 'response.output_item.done', output_index: index, item: block.item }
      } else if (event.type === 'message_delta') {
        stop = event.delta.stop_reason
        category = event.delta.stop_details?.category ?? null
        // Sent again only after a server-side fallback, and then it replaces the first.
        dropped = droppedOf(event.input_transformations) ?? dropped
        const u = event.usage
        counts.fresh = u.input_tokens ?? counts.fresh
        counts.read = u.cache_read_input_tokens ?? counts.read
        counts.write = u.cache_creation_input_tokens ?? counts.write
        counts.out = u.output_tokens
        counts.thinking = u.output_tokens_details?.thinking_tokens ?? counts.thinking
      } else if (event.type === 'message_stop') {
        const usage = wireUsage(model, counts)
        const report = dropped === undefined ? {} : { thinking_dropped: dropped }
        if (stop === 'end_turn' || stop === 'tool_use' || stop === 'stop_sequence') {
          const response: WireResponse = {
            id,
            model,
            status: 'completed',
            output,
            usage,
            ...report,
          }
          yield { type: 'response.completed', response }
        } else if (stop === 'max_tokens') {
          // The last block is the one the limit cut: the loop knows a cut call by this status.
          const last = output.at(-1)
          if (last && 'status' in last) last.status = 'incomplete'
          const incomplete_details = { reason: 'max_output_tokens' }
          const response: WireResponse = {
            id,
            model,
            status: 'incomplete',
            output,
            usage,
            incomplete_details,
            ...report,
          }
          yield { type: 'response.incomplete', response }
        } else {
          const message =
            stop === 'refusal'
              ? `The model refused the request (category: ${category ?? 'none given'})`
              : `The model stopped with ${String(stop)}`
          yield {
            type: 'response.failed',
            response: { id, model, status: 'failed', error: { message } },
          }
        }
        return
      }
    }
    // The SDK's stream ends quietly when the request is aborted: the abort's own reason is raised.
    signal.throwIfAborted()
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof Anthropic.APIError)) throw error
    yield { type: 'error', message: messageOf(error) }
  }
}

/**
 * A `send` that answers the loop's Responses requests from Anthropic's Messages API. `baseUrl` is
 * Anthropic's unless given (an empty one too): the SDK would otherwise read `ANTHROPIC_BASE_URL`. An API error is an
 * answer of its status with `{ error: { message } }`, as OpenRouter sends one. The SDK does not
 * retry: its retry takes more statuses (408, 409, every 5xx), waits its own backoff with no cap on
 * what the answer asks and cannot be given a `sleep`. A rate limit or an overload is waited out
 * here instead (`askWhileBusy`); `postResponse` tries 5xx answers and dropped connections again.
 */
export function anthropicSend(o: {
  apiKey: string
  baseUrl?: string
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  onWait?: (wait: Wait) => void
}): Send {
  const client = new Anthropic({
    apiKey: o.apiKey,
    baseURL: o.baseUrl || 'https://api.anthropic.com',
    maxRetries: 0,
    fetch: o.fetch,
  })
  return async (request) => {
    const params = toAnthropic((await request.json()) as Row)
    return askWhileBusy(
      () => ask(client, params, request.signal),
      request.signal,
      o.sleep,
      o.onWait,
    )
  }
}

/** One request to the Messages API, its stream or its error as an answer. */
async function ask(client: Anthropic, params: Params, signal: AbortSignal): Promise<Response> {
  let events: AsyncIterable<Beta.BetaRawMessageStreamEvent>
  try {
    events = await client.beta.messages.create(params, { signal })
  } catch (error) {
    // An abort is the signal's reason (a TimeoutError too), not the SDK's APIUserAbortError.
    signal.throwIfAborted()
    if (error instanceof Anthropic.APIError && error.status !== undefined) {
      const headers = new Headers({ 'content-type': 'application/json' })
      for (const name of ['retry-after', 'retry-after-ms']) {
        const value = error.headers?.get(name)
        if (value) headers.set(name, value)
      }
      const body = JSON.stringify({ error: { message: messageOf(error) } })
      return new Response(body, { status: error.status, headers })
    }
    // A connection that failed is fetch's own error, which `postResponse` tries again.
    throw error instanceof Anthropic.APIConnectionError && error.cause ? error.cause : error
  }
  return eventStreamResponse(frames(events, signal))
}
