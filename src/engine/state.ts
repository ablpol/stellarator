/**
 * A conversation as the loop saves it: the fields of `@openrouter/agent` 0.11.0's version-1
 * `ConversationState`, declared here so the engine imports nothing. A test in the api holds the two
 * assignable each way.
 */
export interface SavedState {
  version?: number
  id: string
  /** The items in the SDK's saved (camelCase) spelling; a string is a lone user message. */
  // biome-ignore lint/suspicious/noExplicitAny: each saved item is one of the SDK's many shapes
  messages: string | any[]
  previousResponseId?: string
  consumedForcedToolChoiceKey?: string
  pendingToolCalls?: Array<{
    id: string
    name: string
    arguments: unknown
    preToolUseApplied?: true
  }>
  unsentToolResults?: Array<{ callId: string; name: string; output: unknown; error?: string }>
  partialResponse?: {
    text?: string
    toolCalls?: Array<{ id: string; name: string; arguments: unknown }>
  }
  interruptedBy?: string
  doomLoop?: DoomLoopState
  pendingAsyncTools?: PendingAsyncTool[]
  settledAsyncCallIds?: string[]
  status:
    | 'complete'
    | 'interrupted'
    | 'awaiting_approval'
    | 'awaiting_hitl'
    | 'awaiting_client_tools'
    | 'awaiting_async_tools'
    | 'in_progress'
  createdAt: number
  updatedAt: number
}

/** A background or deferred call whose real result has not arrived yet. */
export interface PendingAsyncTool {
  callId: string
  taskId: string
  name: string
  mode: 'background' | 'defer' | 'agent'
  status: 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled'
  startedAt: number
  expiresAt?: number
  pollAfterMs?: number
  orphaned?: boolean
  lastLog?: { at: number; text: string }
}

interface DoomLoopStreak {
  fingerprint: string
  streak: number
  roundFingerprints?: readonly string[]
  callStreaks?: Record<string, number>
}

/** The SDK's doom-loop detector state, kept so a streak survives a save. */
export interface DoomLoopState {
  tools: Record<string, DoomLoopStreak>
  text?: DoomLoopStreak
  stopVerdict?: {
    detector: 'tool-fingerprint' | 'server-tool-fingerprint' | 'text-repetition' | 'text-streak'
    action: 'observe' | 'steer' | 'escalate' | 'block' | 'stop'
    streak: number
    fingerprint: string
    toolName?: string
    message: string
  }
  pendingSteer?: string[]
  escalationsUsed?: number
}

/** A new conversation with nothing in it, as the SDK's `createInitialState` makes one. */
export function newState(id: string): SavedState {
  const now = Date.now()
  return { version: 1, id, messages: [], status: 'in_progress', createdAt: now, updatedAt: now }
}
