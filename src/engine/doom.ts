import type { WireResponse } from './responses-api.js'
import { canonical } from './saved-items.js'
import type { FunctionTool } from './tool.js'

/**
 * Doom-loop detection: a run that keeps spending without progress, by calling a tool the same
 * way round after round, repeating itself in its text, or running the same server tool. A port of
 * the SDK's DoomLoopMonitor (doom-loop.js) under the runner's `doomLoop: true` defaults: its
 * detectors, thresholds and streak rules. Unlike the SDK it remembers only the current attempt,
 * and its identities are canonical JSON rather than SHA-256 of it (equal exactly when those are).
 */

/** A tool streak this long blocks the call… */
export const DOOM_BLOCK_AT = 3
/** …and this long stops the run (also the text and server-tool streaks that stop it). */
export const DOOM_STOP_AT = 6
/** The SDK's text-repetition window. */
export const TEXT_REPEAT = {
  maxPeriodTokens: 16,
  minRepeats: 4,
  minCoveredTokens: 12,
  maxWindowTokens: 400,
} as const

export interface DoomVerdict {
  detector: 'tool' | 'text-repetition' | 'text-streak' | 'server-tool'
  action: 'block' | 'stop'
  streak: number
  tool?: string
  message: string
}

/**
 * A block of tokens repeating at the end of `text` (whitespace tokens, from the last 400): the
 * period that covers the most tokens with at least 4 repeats and 12 tokens, the smallest on a tie.
 */
export function detectTextRepetition(
  text: string,
): { repeats: number; periodTokens: number; coveredTokens: number; sample: string } | null {
  const tail =
    text.length > TEXT_REPEAT.maxWindowTokens * 64
      ? text.slice(-TEXT_REPEAT.maxWindowTokens * 64)
      : text
  const tokens = tail.trim().split(/\s+/).filter(Boolean).slice(-TEXT_REPEAT.maxWindowTokens)
  if (tokens.length < Math.max(TEXT_REPEAT.minCoveredTokens, 2)) return null
  let best: {
    repeats: number
    periodTokens: number
    coveredTokens: number
    sample: string
  } | null = null
  const maxPeriod = Math.min(TEXT_REPEAT.maxPeriodTokens, Math.floor(tokens.length / 2))
  for (let period = 1; period <= maxPeriod; period++) {
    let repeats = 1
    outer: for (let start = tokens.length - 2 * period; start >= 0; start -= period) {
      for (let i = 0; i < period; i++) {
        if (tokens[start + i] !== tokens[tokens.length - period + i]) break outer
      }
      repeats++
    }
    const coveredTokens = repeats * period
    if (repeats < TEXT_REPEAT.minRepeats || coveredTokens < TEXT_REPEAT.minCoveredTokens) continue
    if (!best || coveredTokens > best.coveredTokens) {
      best = {
        repeats,
        periodTokens: period,
        coveredTokens,
        sample: tokens.slice(-period).join(' '),
      }
    }
  }
  return best
}

/** What a stop or block says, in the SDK's words. */
const toolMessage = (tool: string) =>
  `Doom loop suspected: this exact "${tool}" call has been repeated across consecutive rounds. ` +
  'Repeating it will not change the result. Take a different approach, or explain why repetition is required.'

/** One tool's streaks: the identities of the last round it was called in, and their counts. */
interface Streak {
  set: string[]
  streak: number
  calls: Map<string, number>
}

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((value, index) => value === b[index])

/** The text the SDK reads from a response: `output_text`, else its first message's text. */
export function responseText(response: WireResponse): string {
  if (typeof response.output_text === 'string' && response.output_text !== '') {
    return response.output_text
  }
  const message = response.output.find((item) => item.type === 'message')
  const parts = Array.isArray(message?.content)
    ? (message.content as Record<string, unknown>[])
    : []
  return parts
    .filter((part) => part.type === 'output_text' && typeof part.text === 'string')
    .map((part) => part.text as string)
    .join('')
}

/** A server item's identity: its fields but the volatile ones and the result; null when none is left. */
function serverIdentity(item: Record<string, unknown>): string | null {
  const volatile = new Set(['id', 'type', 'status', 'output', 'result', 'results', 'error'])
  const kept = Object.entries(item).filter(
    ([key, value]) => !volatile.has(key) && value !== undefined,
  )
  return kept.length === 0 ? null : canonical(Object.fromEntries(kept))
}

/** The streaks of one attempt: a fresh `DoomWatch` per attempt, nothing saved. */
export class DoomWatch {
  private readonly tools = new Map<string, Streak>()
  private lastText: { text: string; streak: number } | undefined

  /**
   * One response's calls as one round. `entries` holds every call of a known tool in call order
   * with its identity (null: exempt). Per tool, the round streak grows while the set of distinct
   * identities repeats, and each identity's own streak grows while it is called in consecutive
   * rounds of that tool; the larger decides, and duplicates in a round share it. A tool missing
   * from a round keeps its streaks.
   */
  round(entries: readonly { tool: string; identity: unknown }[]): ('run' | DoomVerdict)[] {
    const sets = new Map<string, string[]>()
    for (const entry of entries) {
      if (entry.identity === null) continue
      const set = sets.get(entry.tool) ?? []
      const identity = String(entry.identity)
      if (!set.includes(identity)) set.push(identity)
      sets.set(entry.tool, set)
    }
    const before = new Map(this.tools)
    for (const [tool, set] of sets) {
      set.sort()
      const previous = before.get(tool)
      const streak = previous && sameSet(previous.set, set) ? previous.streak + 1 : 1
      const calls = new Map(set.map((id) => [id, (previous?.calls.get(id) ?? 0) + 1]))
      this.tools.set(tool, { set, streak, calls })
    }
    return entries.map((entry) => {
      if (entry.identity === null) return 'run'
      const now = this.tools.get(entry.tool)
      const streak = Math.max(now?.streak ?? 1, now?.calls.get(String(entry.identity)) ?? 1)
      if (streak < DOOM_BLOCK_AT) return 'run'
      const action = streak >= DOOM_STOP_AT ? 'stop' : 'block'
      return {
        detector: 'tool',
        action,
        streak,
        tool: entry.tool,
        message: toolMessage(entry.tool),
      }
    })
  }

  /** The person said something while the run works: a call made again after it is no repeat. */
  heard(): void {
    this.tools.clear()
  }

  /** The response's text repeating a block in itself, or the text of the responses before it. */
  text(response: WireResponse): DoomVerdict | null {
    const text = responseText(response).replace(/\s+/g, ' ').trim()
    if (text === '') return null
    const repetition = detectTextRepetition(text)
    const streak = this.lastText?.text === text ? this.lastText.streak + 1 : 1
    this.lastText = { text, streak }
    if (repetition && repetition.repeats >= DOOM_STOP_AT) {
      return {
        detector: 'text-repetition',
        action: 'stop',
        streak: repetition.repeats,
        message:
          `Doom loop suspected: the response repeats "${repetition.sample}" ` +
          `${repetition.repeats} times in a row. Stop repeating and take a different approach.`,
      }
    }
    if (streak < DOOM_STOP_AT) return null
    return {
      detector: 'text-streak',
      action: 'stop',
      streak,
      message:
        `Doom loop suspected: the assistant produced identical text for ${streak} ` +
        'consecutive turns. Stop repeating and take a different approach.',
    }
  }

  /** The response's server items (as tools `server:<type>`) repeating; they already ran, so only a stop. */
  server(response: WireResponse): DoomVerdict | null {
    const entries = response.output
      .filter((item) => !['message', 'reasoning', 'function_call'].includes(String(item.type)))
      .map((item) => ({ tool: `server:${String(item.type)}`, identity: serverIdentity(item) }))
      .filter((entry) => entry.identity !== null)
    if (entries.length === 0) return null
    const stop = this.round(entries).find(
      (verdict): verdict is DoomVerdict => verdict !== 'run' && verdict.action === 'stop',
    )
    return stop ? { ...stop, detector: 'server-tool' } : null
  }
}

/**
 * A call's identity for `DoomWatch.round`, or null when it is exempt. Bad JSON counts by its raw
 * text. Otherwise the tool's `loopKey` of the arguments as sent: false exempts the tool, null the
 * call, and a throw or undefined falls back to the whole arguments, as the SDK does.
 */
export function identityOf(
  tool: FunctionTool,
  args: unknown,
  rawWhenBadJson?: string,
): string | null {
  if (rawWhenBadJson !== undefined) return JSON.stringify(rawWhenBadJson.trim())
  const loopKey = tool.function.loopKey
  if (loopKey === false) return null
  if (loopKey === undefined) return canonical(args)
  let key: unknown
  try {
    key = loopKey(args)
  } catch {
    return canonical(args)
  }
  if (key === null) return null
  return canonical(key === undefined ? args : key)
}
