/**
 * Helpers for reading what OpenRouter streams back when a server tool (the hosted shell) ran
 * inside a response, shared by the agent runner and the motion design loop. The SDK is imported
 * nowhere here.
 */

const COST_PRECISION = 1e10
const roundCost = (value: number) => Math.round(value * COST_PRECISION) / COST_PRECISION

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}

export const finiteCost = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

/**
 * The server tools' share of a response's cost on `response.completed`:
 * `usage.cost_details.server_tool_cost` as OpenRouter sends it. The installed SDK (0.13.67)
 * parses the event and drops that field, keeping `cost` and `upstream_inference_cost`, whose
 * difference is the same figure (the recording: 0.00345825 - 0.00045825 = 0.003). Undefined
 * when OpenRouter reported neither.
 */
export function serverToolCost(response: unknown): number | undefined {
  const usage = asRecord(asRecord(response).usage)
  const details = asRecord(usage.cost_details ?? usage.costDetails)
  const reported = finiteCost(details.server_tool_cost ?? details.serverToolCost)
  if (reported !== undefined) return reported
  const total = finiteCost(usage.cost)
  const inference = finiteCost(details.upstream_inference_cost ?? details.upstreamInferenceCost)
  if (total === undefined || inference === undefined) return undefined
  return finiteCost(roundCost(total - inference))
}

/**
 * A streamed output item as OpenRouter sent it: the SDK wraps an item type it does not know,
 * such as `openrouter:shell`, as `{ type: 'UNKNOWN', isUnknown: true, raw }`.
 */
export function streamedItem(item: unknown): Record<string, unknown> {
  const record = asRecord(item)
  return record.isUnknown === true && record.raw ? asRecord(record.raw) : record
}

/**
 * `getFullResponsesStream()` starts the SDK's tool loop as a promise it awaits only once the
 * stream ends cleanly (`startTurnBroadcasterExecution` in 0.11.0). When the stream throws first,
 * on a cancel or a dropped connection, that promise rejects with nothing attached and Node ends
 * the worker. Attaching a handler marks it handled; the error still reaches the runner through
 * the stream. The cancel and dropped-connection tests fail if a new SDK version moves this.
 */
export function containLoopRejection(result: object): void {
  const target = result as { startTurnBroadcasterExecution?: unknown }
  const start = target.startTurnBroadcasterExecution
  if (typeof start !== 'function') return
  target.startTurnBroadcasterExecution = function (this: unknown, ...args: unknown[]) {
    const started: unknown = start.apply(this, args)
    const loop = asRecord(started).executionPromise
    if (loop instanceof Promise) loop.catch(() => {})
    return started
  }
}

/** A file a command made in the sandbox, as a `container_file_citation` names it. */
export interface CitedFile {
  fileId: string
  filename: string
  containerId: string | null
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/**
 * The files an item cites: entries of its `files[]`, or of the annotations of a
 * message after it, that carry a `file_id` and a `filename` (the SDK's camelCase names too).
 * Found by walking the item, so the exact place OpenRouter puts them does not matter; each file
 * once, in the order met.
 */
export function citedFiles(item: unknown, depth = 0, found: CitedFile[] = []): CitedFile[] {
  if (depth > 6 || item === null || typeof item !== 'object') return found
  if (Array.isArray(item)) {
    for (const entry of item) citedFiles(entry, depth + 1, found)
    return found
  }
  const record = asRecord(item)
  const fileId = text(record.file_id ?? record.fileId)
  const filename = text(record.filename ?? record.file_name ?? record.path)
  if (fileId !== '' && filename !== '' && !found.some((file) => file.fileId === fileId)) {
    found.push({
      fileId,
      filename,
      containerId: text(record.container_id ?? record.containerId) || null,
    })
  }
  for (const value of Object.values(record)) citedFiles(value, depth + 1, found)
  return found
}
