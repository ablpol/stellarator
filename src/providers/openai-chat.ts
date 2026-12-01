import type { ResponseEvent, WireResponse, WireUsage } from '../engine/responses-api.js'
import { readSseData } from '../engine/sse.js'
import { isRouter } from './prices.js'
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
 * The loop's OpenRouter Responses request sent to any OpenAI-compatible `/chat/completions`
 * endpoint, and the chunk stream read back as Responses frames, so `postResponse` and the loop run
 * on it unchanged.
 */

/** The `format` of a reasoning item this adapter made from `reasoning_content`; only these replay. */
const FORMAT = 'chat-reasoning-content'
/**
 * The `format` of one it made from a router's `reasoning_details` (OpenRouter's name): the details, with the
 * signatures and encrypted parts a provider wants back, are kept as JSON in the item's `encrypted_content`,
 * the one field of a saved reasoning item that holds a string of any kind.
 */
const DETAILS = 'chat-reasoning-details'
/** What stands for a picture in a tool result: a chat tool message carries text only. */
const PICTURE_FOLLOWS = '[The picture is in the message after these results.]'
/** What opens the message that carries a round's pictures, after its results. */
const PICTURES = 'The picture read above:'

const fail = (what: string): never => {
  throw new Error(`The openai-chat provider cannot send ${what}`)
}

interface ChatCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}
interface ChatMessage extends Row {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: unknown
  tool_calls?: ChatCall[]
  reasoning_content?: string
  reasoning_details?: unknown[]
}

/** A user message's Responses parts as chat content parts. */
function userParts(content: unknown): unknown {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return fail('a message without content')
  return content.map((part: unknown) => {
    if (!isRecord(part)) return fail('a content part that is not an object')
    if (part.type === 'input_text') return { type: 'text', text: String(part.text) }
    if (part.type === 'input_image' && typeof part.image_url === 'string') {
      return { type: 'image_url', image_url: { url: part.image_url } }
    }
    return fail(`a ${String(part.type)} part`)
  })
}

/** Text parts joined: what an assistant message carries. */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return fail('a message without content')
  return content
    .map((part: unknown) => {
      if (!isRecord(part)) return fail('a content part that is not an object')
      if (part.type === 'input_text' || part.type === 'output_text') return String(part.text)
      return fail(`a ${String(part.type)} part`)
    })
    .join('')
}

/**
 * A tool's output as a tool message's text (`plainText`), its parts one a line. A picture becomes
 * a line saying where it is, and its address is added to `pictures`: the tool message cannot carry
 * it, so it goes in a user message after the round's results (`messagesOf`). A model that takes
 * no pictures refuses that request, and the loop then takes them out of the conversation.
 */
function toolText(output: unknown, pictures: string[]): string {
  if (typeof output === 'string') return plainText(output)
  if (!Array.isArray(output)) return fail('a tool result without output')
  return output
    .map((part: unknown) => {
      if (!isRecord(part)) return fail('a content part that is not an object')
      if (part.type === 'input_text') return plainText(String(part.text))
      if (part.type === 'input_image' && typeof part.image_url === 'string') {
        pictures.push(part.image_url)
        return PICTURE_FOLLOWS
      }
      return fail(`a ${String(part.type)} part`)
    })
    .join('\n')
}

/** What goes back of a reasoning item this adapter made, on the assistant message after it. */
type Thought = { reasoning_content: string } | { reasoning_details: unknown[] }

/** A reasoning item this adapter made, as it goes back, or undefined for any other. */
function reasoningOf(item: Row): Thought | undefined {
  if (item.format === DETAILS && typeof item.encrypted_content === 'string') {
    try {
      const details: unknown = JSON.parse(item.encrypted_content)
      return Array.isArray(details) ? { reasoning_details: details } : undefined
    } catch {
      return undefined
    }
  }
  if (item.format !== FORMAT || !Array.isArray(item.content)) return undefined
  return {
    reasoning_content: item.content
      .map((part: unknown) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
      .join(''),
  }
}

/**
 * The input items as chat messages. This adapter's reasoning starts a reply and goes back on the
 * assistant message after it: as `reasoning_content`, which DeepSeek's thinking mode needs once
 * tools are in play, or as the `reasoning_details` a router sent, which carry what Claude and
 * Gemini want back between a call and its result. Any other reasoning item is shown, never sent back.
 */
function messagesOf(input: unknown): ChatMessage[] {
  const messages: ChatMessage[] = []
  let reasoning: Thought | undefined
  const assistant = (message: ChatMessage) => {
    messages.push(reasoning === undefined ? message : { ...message, ...reasoning })
    reasoning = undefined
  }
  // The pictures of the tool results so far in this round, sent once the round's last result is.
  const pictures: string[] = []
  const show = () => {
    if (pictures.length === 0) return
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: PICTURES },
        ...pictures.splice(0).map((url) => ({ type: 'image_url', image_url: { url } })),
      ],
    })
  }
  for (const item of Array.isArray(input) ? input : fail('a request without input')) {
    if (!isRecord(item)) return fail('an input item that is not an object')
    const type = item.type ?? 'message'
    if (type !== 'function_call_output') show()
    if (type === 'message' && item.role === 'user') {
      reasoning = undefined
      messages.push({ role: 'user', content: userParts(item.content) })
    } else if (type === 'message' && item.role === 'assistant') {
      assistant({ role: 'assistant', content: textOf(item.content) })
    } else if (type === 'function_call') {
      const call: ChatCall = {
        id: String(item.call_id),
        type: 'function',
        function: { name: String(item.name), arguments: String(item.arguments) },
      }
      // Calls ride on the assistant message before them, as one reply's calls do.
      const last = messages.at(-1)
      if (last?.role === 'assistant' && reasoning === undefined) {
        last.tool_calls = [...(last.tool_calls ?? []), call]
      } else assistant({ role: 'assistant', content: null, tool_calls: [call] })
    } else if (type === 'function_call_output') {
      reasoning = undefined
      const content = toolText(item.output, pictures)
      messages.push({ role: 'tool', tool_call_id: String(item.call_id), content })
    } else if (type === 'reasoning') {
      reasoning = reasoningOf(item) ?? reasoning
    } else {
      fail(`a ${String(type)} item`)
    }
  }
  show()
  return messages
}

function toolOf(tool: unknown): Row {
  if (!isRecord(tool) || tool.type !== 'function') {
    throw new Error('The openai-chat provider takes function tools only')
  }
  return {
    type: 'function',
    function: {
      name: String(tool.name),
      ...(typeof tool.description === 'string' && { description: tool.description }),
      parameters: tool.parameters,
    },
  }
}

/**
 * A Responses request body as chat completions parameters; fields with no counterpart are not sent.
 * Nor is `max_output_tokens`: an endpoint refuses a `max_tokens` above its model's own limit, which
 * this adapter cannot know, and every endpoint has a default.
 *
 * To a `router` (OpenRouter) two more go, in its own words: the effort, and the loop's cache mark.
 * Without the mark Claude through it caches nothing, and a prompt read again costs ten times as
 * much (measured 2026-11-30). Other endpoints refuse a field they do not know, so they get neither.
 */
export function toChat(body: Record<string, unknown>, router = false): Record<string, unknown> {
  const model = typeof body.model === 'string' ? body.model : fail('a request without a model')
  const { tool_choice: choice } = body
  if (choice !== undefined && choice !== 'auto' && choice !== 'none') {
    fail(`tool_choice ${JSON.stringify(choice)}`)
  }
  const messages = messagesOf(body.input)
  const effort = isRecord(body.reasoning) ? body.reasoning.effort : undefined
  if (typeof body.instructions === 'string') {
    messages.unshift({ role: 'system', content: body.instructions })
  }
  return {
    model,
    stream: true,
    stream_options: { include_usage: true },
    messages,
    ...(Array.isArray(body.tools) && { tools: body.tools.map(toolOf) }),
    ...(choice === 'none' && { tool_choice: 'none' }),
    // OpenRouter's highest level is xhigh.
    ...(router &&
      typeof effort === 'string' && { reasoning: { effort: effort === 'max' ? 'xhigh' : effort } }),
    ...(router && isRecord(body.cache_control) && { cache_control: body.cache_control }),
  }
}

const num = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined)

const FAILED_FINISHES = new Set(['content_filter', 'error', 'insufficient_system_resource'])

/**
 * A chunk's usage as OpenRouter's, with the call's cost where the endpoint reports one (a router
 * does). On a person's own provider key the router's `cost` is its fee alone and the provider's
 * bill is `cost_details.upstream_inference_cost`: the two are added, and a call on an own key that
 * names no provider bill has no known cost, so a budget ends the run rather than undercount. On the
 * router's own key that bill is already in `cost`.
 */
function wireUsage(usage: Row): WireUsage {
  const prompt = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {}
  const completion = isRecord(usage.completion_tokens_details)
    ? usage.completion_tokens_details
    : {}
  const cached = num(prompt.cached_tokens)
  const reasoning = num(completion.reasoning_tokens)
  const upstream = isRecord(usage.cost_details)
    ? num(usage.cost_details.upstream_inference_cost)
    : undefined
  const cost =
    typeof usage.cost !== 'number'
      ? undefined
      : usage.is_byok !== true
        ? usage.cost
        : upstream === undefined
          ? undefined
          : usage.cost + upstream
  return {
    input_tokens: num(usage.prompt_tokens) ?? 0,
    ...(cached !== undefined && { input_tokens_details: { cached_tokens: cached } }),
    output_tokens: num(usage.completion_tokens) ?? 0,
    ...(reasoning !== undefined && { output_tokens_details: { reasoning_tokens: reasoning } }),
    total_tokens: num(usage.total_tokens) ?? 0,
    ...(cost !== undefined && { cost }),
  }
}

/**
 * One fragment of a router's `reasoning_details` added to those so far: a fragment with the index of an
 * earlier one continues it (its text, summary or data appended, any other field set), any other is new.
 */
function gather(details: Row[], piece: Row): void {
  const known =
    typeof piece.index === 'number' ? details.find((d) => d.index === piece.index) : undefined
  if (!known) {
    details.push({ ...piece })
    return
  }
  for (const [key, value] of Object.entries(piece)) {
    if (value === null || value === undefined) continue
    const before = known[key]
    const grows = key === 'text' || key === 'summary' || key === 'data'
    known[key] =
      grows && typeof value === 'string' && typeof before === 'string' ? before + value : value
  }
}

/** Whether a call's arguments are a whole JSON object: a cut call's are not. */
function whole(args: unknown): boolean {
  try {
    return isRecord(JSON.parse(String(args)))
  } catch {
    return false
  }
}

/**
 * The chunk stream as Responses frames: an added frame per item and a text delta per content delta,
 * a `response.reasoning_text.delta` or `response.function_call_arguments.delta` frame per reasoning
 * or argument fragment (so the loop's idle timer hears a model that thinks or writes a long call;
 * the loop takes neither for output), then at the end a done frame per item and `response.completed`, `response.incomplete` (the limit
 * was reached) or `response.failed`. The usage chunk follows the finishing one, so the terminal
 * frame waits for the stream's end. A stream with no finishing chunk ends with no terminal frame;
 * an error chunk is an `error` frame; an aborted `signal` throws its reason.
 */
async function* frames(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<ResponseEvent> {
  let id = ''
  let model = ''
  let finish: string | null = null
  let usage: WireUsage | undefined
  let reasoning: { item: Row; parts: { type: string; text: string }[] } | undefined
  const details: Row[] = []
  let message: { item: Row; part: { text: string } } | undefined
  const calls = new Map<number, Row>()
  let added = 0
  const items = () => [
    ...(reasoning ? [reasoning.item] : []),
    ...(message ? [message.item] : []),
    ...[...calls].sort((a, b) => a[0] - b[0]).map(([, call]) => call),
  ]
  for await (const data of readSseData(body, signal)) {
    const chunk: unknown = JSON.parse(data)
    if (!isRecord(chunk)) continue
    if (chunk.error !== undefined) {
      const error = isRecord(chunk.error) ? chunk.error : {}
      const text = typeof error.message === 'string' ? error.message : 'The model request failed'
      yield {
        type: 'error',
        message: text,
        ...(typeof error.code === 'number' && { code: error.code }),
      }
      return
    }
    if (typeof chunk.id === 'string') id = chunk.id
    if (typeof chunk.model === 'string') model = chunk.model
    if (isRecord(chunk.usage)) usage = wireUsage(chunk.usage)
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
    if (!isRecord(choice)) continue
    if (typeof choice.finish_reason === 'string') finish = choice.finish_reason
    const delta = isRecord(choice.delta) ? choice.delta : {}
    // Thinking comes as `reasoning_content` (DeepSeek's name) or as `reasoning` with `reasoning_details` (a
    // router's); details can come with no text at all, when the provider keeps its thinking encrypted.
    const thought =
      typeof delta.reasoning_content === 'string' && delta.reasoning_content !== ''
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string'
          ? delta.reasoning
          : ''
    const pieces = Array.isArray(delta.reasoning_details)
      ? delta.reasoning_details.filter(isRecord)
      : []
    if ((thought !== '' || pieces.length > 0) && !reasoning) {
      const parts: { type: string; text: string }[] = []
      const item = {
        type: 'reasoning',
        id: `${id}_${added}`,
        summary: [],
        content: parts,
        format: FORMAT,
      }
      reasoning = { item, parts }
      yield { type: 'response.output_item.added', output_index: added++, item }
    }
    for (const piece of pieces) gather(details, piece)
    if (thought !== '' && reasoning) {
      if (reasoning.parts.length === 0) reasoning.parts.push({ type: 'reasoning_text', text: '' })
      const [part] = reasoning.parts
      if (part) part.text += thought
      yield {
        type: 'response.reasoning_text.delta',
        item_id: reasoning.item.id,
        output_index: items().indexOf(reasoning.item),
        content_index: 0,
        delta: thought,
      }
    }
    if (typeof delta.content === 'string' && delta.content !== '') {
      if (!message) {
        const part = { type: 'output_text', text: '', annotations: [] }
        const item = {
          type: 'message',
          id: `${id}_${added}`,
          role: 'assistant',
          status: 'in_progress',
          content: [part],
        }
        message = { item, part }
        yield { type: 'response.output_item.added', output_index: added++, item }
      }
      message.part.text += delta.content
      yield {
        type: 'response.output_text.delta',
        item_id: message.item.id,
        output_index: items().indexOf(message.item),
        content_index: 0,
        delta: delta.content,
      }
    }
    for (const fragment of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      if (!isRecord(fragment)) continue
      const index = num(fragment.index) ?? 0
      const fn = isRecord(fragment.function) ? fragment.function : {}
      let call = calls.get(index)
      if (!call) {
        const callId = typeof fragment.id === 'string' ? fragment.id : `${id}_call_${index}`
        call = {
          type: 'function_call',
          id: callId,
          call_id: callId,
          name: '',
          arguments: '',
          status: 'in_progress',
        }
        calls.set(index, call)
        yield { type: 'response.output_item.added', output_index: added++, item: call }
      }
      // Some endpoints repeat the whole name in every fragment, and some send the arguments as an object.
      if (typeof fn.name === 'string' && fn.name !== call.name) {
        call.name = String(call.name) + fn.name
      }
      const args =
        typeof fn.arguments === 'string'
          ? fn.arguments
          : isRecord(fn.arguments)
            ? JSON.stringify(fn.arguments)
            : ''
      if (args !== '') {
        call.arguments = String(call.arguments) + args
        yield {
          type: 'response.function_call_arguments.delta',
          item_id: call.id,
          output_index: items().indexOf(call),
          delta: args,
        }
      }
    }
  }
  signal.throwIfAborted()
  if (finish === null) return
  const output = items()
  const cut = finish === 'length'
  if (reasoning && details.length > 0) {
    reasoning.item.encrypted_content = JSON.stringify(details)
    reasoning.item.format = DETAILS
  }
  for (const [index, item] of output.entries()) {
    // A call to a tool that takes nothing may come with no arguments at all.
    if (item.type === 'function_call' && item.arguments === '' && !cut) item.arguments = '{}'
    // A call whose arguments the limit cut is marked so, and the loop does not run it.
    if ('status' in item) {
      const open = cut && item.type === 'function_call' && !whole(item.arguments)
      item.status = open ? 'incomplete' : 'completed'
    }
    yield { type: 'response.output_item.done', output_index: index, item }
  }
  const done = { id, model, output, ...(usage && { usage }) }
  // Endpoints name a plain ending their own way (stop, tool_calls, eos, end_turn): only these are failures
  // (`insufficient_system_resource` is DeepSeek's name for an answer its server broke off).
  if (!FAILED_FINISHES.has(finish ?? '')) {
    const response: WireResponse = cut
      ? { ...done, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }
      : { ...done, status: 'completed' }
    yield { type: cut ? 'response.incomplete' : 'response.completed', response }
  } else {
    const error = { message: `The model stopped with ${finish}` }
    yield { type: 'response.failed', response: { id, model, status: 'failed', error } }
  }
}

/**
 * A `send` that answers the loop's Responses requests from an OpenAI-compatible endpoint at
 * `baseUrl`. A rate limit or an overload is waited out (`askWhileBusy`, `sleep` its wait); any
 * other non-2xx answer, and the last busy one, is returned as it came, for `postResponse` to read.
 */
export function openaiChatSend(o: {
  apiKey: string
  baseUrl: string
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  onWait?: (wait: Wait) => void
}): Send {
  const doFetch = o.fetch ?? fetch
  const router = isRouter(o.baseUrl)
  return async (request) => {
    const body = JSON.stringify(toChat((await request.json()) as Row, router))
    const ask = async () => {
      try {
        return await doFetch(`${o.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${o.apiKey}`,
            'content-type': 'application/json',
            accept: 'text/event-stream',
          },
          body,
          signal: request.signal,
        })
      } catch (error) {
        // An abort is the signal's reason (a TimeoutError too), whatever fetch threw.
        request.signal.throwIfAborted()
        throw error
      }
    }
    const response = await askWhileBusy(ask, request.signal, o.sleep, o.onWait)
    if (!response.ok || !response.body) return response
    return eventStreamResponse(frames(response.body, request.signal))
  }
}
