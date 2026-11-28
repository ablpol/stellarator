import { z } from 'zod'
import { toWire } from './responses-api.js'

/**
 * Tools as the own loop runs them, in the SDK's object shape (`{ type: 'function', function }`),
 * so a tool built here runs on either engine until the SDK goes.
 */

export interface ToolContext {
  callId: string
  signal: AbortSignal
}

/** A deferred call's handle: made only by `DeferContext.defer`. */
export interface Deferred {
  readonly taskId: string
}

export interface DeferContext extends ToolContext {
  defer(taskId: string): Deferred
}

/**
 * What identifies a call for the doom-loop check: a function of the arguments as sent (null
 * exempts that call), or false to exempt the tool. Without it, the whole arguments do.
 */
// biome-ignore lint/suspicious/noExplicitAny: a tool's input type is its schema's
export type LoopKey<I = any> = false | ((input: I) => unknown)

export interface FunctionTool {
  type: 'function'
  function: {
    name: string
    description: string
    inputSchema: z.ZodObject
    // biome-ignore lint/suspicious/noExplicitAny: the schema's parsed input
    execute?(input: any, context: ToolContext): unknown
    lifecycle?: 'deferred'
    ack?: Record<string, unknown>
    outputSchema?: z.ZodType
    /** A deferred tool's body: a value answers now, `context.defer(taskId)` parks the call. */
    // biome-ignore lint/suspicious/noExplicitAny: the schema's parsed input
    run?(input: any, context: DeferContext): Promise<unknown>
    loopKey?: LoopKey
  }
}

/** A tool OpenRouter runs itself (web search, the clock, the sandbox): the SDK's `serverTool()`. */
export interface ServerTool {
  _brand: 'server-tool'
  config: { type: `openrouter:${string}`; parameters?: Record<string, unknown> }
  id: string
}

export type Tool = FunctionTool | ServerTool

interface ToolConfig<S extends z.ZodObject> {
  name: string
  description: string
  inputSchema: S
  outputSchema?: z.ZodType
  loopKey?: LoopKey<z.infer<S>>
}

/** A tool that answers in the call: `execute`'s value (or its throw) is the call's output. */
export function tool<S extends z.ZodObject>(
  config: ToolConfig<S> & { execute(input: z.infer<S>, context: ToolContext): unknown },
): FunctionTool
/** A tool whose result arrives later: `run` returns `context.defer(taskId)`, or a value now. */
export function tool<S extends z.ZodObject>(
  config: ToolConfig<S> & {
    outputSchema: z.ZodType
    ack: Record<string, unknown>
    lifecycle: 'deferred'
    run(input: z.infer<S>, context: DeferContext): Promise<unknown>
  },
): FunctionTool
export function tool(
  config: ToolConfig<z.ZodObject> & {
    execute?: FunctionTool['function']['execute']
    lifecycle?: 'deferred'
    ack?: Record<string, unknown>
    run?: FunctionTool['function']['run']
  },
): FunctionTool {
  const common = {
    name: config.name,
    inputSchema: config.inputSchema,
    description: config.description,
    ...(config.outputSchema !== undefined && { outputSchema: config.outputSchema }),
    ...(config.loopKey !== undefined && { loopKey: config.loopKey }),
  }
  if (config.lifecycle === 'deferred') {
    return {
      type: 'function',
      function: {
        lifecycle: 'deferred',
        ...common,
        ...(config.run && { run: config.run }),
        ...(config.ack !== undefined && { ack: config.ack }),
      },
    }
  }
  return {
    type: 'function',
    function: { ...common, ...(config.execute && { execute: config.execute }) },
  }
}

export function serverTool(config: ServerTool['config']): ServerTool {
  return { _brand: 'server-tool', config, id: `server:${config.type}` }
}

const isServerTool = (value: Tool): value is ServerTool =>
  (value as ServerTool)._brand === 'server-tool'

/** Drops zod's `~standard` metadata, which providers refuse (the SDK's `sanitizeJsonSchema`). */
function withoutMeta(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutMeta)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !key.startsWith('~'))
      .map(([key, entry]) => [key, withoutMeta(entry)]),
  )
}

/** A tool's entry in a request's `tools`, as the SDK writes it. */
export function toolDefinition(entry: Tool): Record<string, unknown> {
  if (isServerTool(entry)) {
    return {
      type: entry.config.type,
      ...(entry.config.parameters !== undefined && { parameters: toWire(entry.config.parameters) }),
    }
  }
  return {
    type: 'function',
    name: entry.function.name,
    description: entry.function.description || null,
    strict: null,
    parameters: withoutMeta(z.toJSONSchema(entry.function.inputSchema, { target: 'draft-7' })),
  }
}

/**
 * A tool failure the model can act on: what went wrong and what to try next. The model reads
 * `{"error":"<what> <next>"}`; `summary` (what went wrong) is the step's line.
 */
export class ToolError extends Error {
  readonly summary: string

  constructor(what: string, next: string) {
    super(`${what} ${next}`)
    this.name = 'ToolError'
    this.summary = what
  }
}

export interface ToolImage {
  data: Buffer
  mime: 'image/png' | 'image/jpeg' | 'image/webp'
  detail?: 'low' | 'high' | 'auto'
}

/** The most bytes one picture may have: Anthropic's 5 MB cap once in base64. */
export const IMAGE_BYTES_MAX = 3_750_000

/** A tool's output with pictures the model looks at; build it with `imageResult`. */
export class ImageResult {
  constructor(
    readonly output: unknown,
    readonly images: readonly ToolImage[],
  ) {}
}

/** Whether `data` starts the way a file of `mime` does. */
function matches(data: Buffer, mime: ToolImage['mime']): boolean {
  if (mime === 'image/png') return data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  if (mime === 'image/jpeg') return data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
  return (
    data.subarray(0, 4).toString('latin1') === 'RIFF' &&
    data.subarray(8, 12).toString('latin1') === 'WEBP'
  )
}

/** `output` with `images` for the model to see; refuses a picture that is not what it says or too big. */
export function imageResult(output: unknown, images: readonly ToolImage[]): ImageResult {
  for (const image of images) {
    if (!matches(image.data, image.mime)) {
      throw new ToolError(`A picture is not a valid ${image.mime} file.`, 'Make it again.')
    }
    if (image.data.length > IMAGE_BYTES_MAX) {
      throw new ToolError(
        `A picture is ${image.data.length} bytes, more than the ${IMAGE_BYTES_MAX} a request may carry.`,
        'Make it smaller.',
      )
    }
  }
  return new ImageResult(output, images)
}
