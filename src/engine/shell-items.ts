import { citedFiles } from './server-items.js'

/** One command of a shell call; `exitCode` is null when it timed out. */
export interface ShellResult {
  command: string
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
}

/** The `shell.done` payload, as the run event carries it. */
export interface ShellDone {
  callId: string
  containerId: string | null
  results: ShellResult[]
  error?: string | null
  costUsd?: number | null
  estimate?: boolean
  durationMs?: number | null
  files?: { fileId: string; filename: string }[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)

const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {})

/** The most of a command's stdout and of its stderr that `shell.done` carries. */
export const SHELL_OUTPUT_EVENT_MAX = 4000
/** The most files one command's `shell.done` lists. */
export const SHELL_FILES_MAX = 10
/** A failed item's line when OpenRouter gave no error. */
export const SHELL_FAILED_MESSAGE = 'The command could not run.'
/** The longest error a step shows. */
const SHELL_ERROR_MAX = 500

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const cut = (value: string, max: number) => (value.length <= max ? value : value.slice(0, max))

/**
 * Every command of a shell item with its whole output, in OpenRouter's wire format or the SDK's
 * camelCase one: a command with no output yet (a failed item) has empty output and no exit code,
 * and a timed-out one has no exit code.
 */
export function shellResults(item: unknown): ShellResult[] {
  const record = asRecord(item)
  const action = asRecord(record.action)
  const commands = Array.isArray(action.commands) ? action.commands.map(text) : []
  const outputs = Array.isArray(record.output) ? record.output.map(asRecord) : []
  const count = Math.max(commands.length, outputs.length)
  return Array.from({ length: count }, (_, index) => {
    const output = outputs[index] ?? {}
    const outcome = asRecord(output.outcome)
    const code = outcome.exit_code ?? outcome.exitCode
    return {
      command: commands[index] ?? '',
      stdout: text(output.stdout),
      stderr: text(output.stderr),
      exitCode:
        outcome.type === 'exit' && typeof code === 'number' && Number.isInteger(code) ? code : null,
      timedOut: outcome.type === 'timeout',
    }
  })
}

/** A shell item's error: OpenRouter's message for a failed item, or null. */
function shellError(record: Record<string, unknown>): string | null {
  const error = record.error
  const said = typeof error === 'string' ? error : text(asRecord(error).message)
  if (said !== '') return cut(said, SHELL_ERROR_MAX)
  return record.status === 'failed' ? SHELL_FAILED_MESSAGE : null
}

/** A finished shell item as it is kept: its call, container, whole output and error. */
export interface ShellCall {
  callId: string
  containerId: string | null
  results: ShellResult[]
  error: string | null
}

/** The call a finished shell item holds, its output whole (`GET /v1/runs/:id/shell/:callId`). */
export function shellCall(item: unknown): ShellCall {
  const record = asRecord(item)
  const callId = text(record.call_id ?? record.callId) || text(record.id)
  const containerId = text(record.container_id ?? record.containerId) || null
  return { callId, containerId, results: shellResults(record), error: shellError(record) }
}

export type ShellEvent =
  | { type: 'shell.started'; itemId: string }
  | {
      type: 'shell.done'
      itemId: string
      /**
       * The event's payload, output cut to `SHELL_OUTPUT_EVENT_MAX`, with the files the command
       * made (`files`) when it made any; the runner adds the cost.
       */
      payload: ShellDone
      /** The whole item, for `shell_outputs`. */
      item: Record<string, unknown>
    }

/**
 * The run event a streamed `openrouter:shell` item means: an added one, still in progress,
 * starts the call (`shell.started`); a completed or failed one ends it (`shell.done`). Null for
 * any other item.
 */
export function shellEvents(item: unknown): ShellEvent | null {
  if (!isRecord(item) || item.type !== 'openrouter:shell') return null
  const itemId = text(item.id)
  if (item.status === 'in_progress') return { type: 'shell.started', itemId }
  const call = shellCall(item)
  const results = call.results.map((result) => ({
    ...result,
    stdout: cut(result.stdout, SHELL_OUTPUT_EVENT_MAX),
    stderr: cut(result.stderr, SHELL_OUTPUT_EVENT_MAX),
  }))
  const files = citedFiles(item)
    .slice(0, SHELL_FILES_MAX)
    .map(({ fileId, filename }) => ({ fileId, filename }))
  return {
    type: 'shell.done',
    itemId,
    payload: { ...call, results, ...(files.length > 0 && { files }) },
    item,
  }
}
