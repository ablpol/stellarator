import { envRoutes } from './routes.js'

/** Dollars per million tokens. */
export interface Price {
  inPerM: number
  outPerM: number
  cacheReadPerM: number
  cacheWritePerM: number
}

/** A cache read costs a tenth of input unless the source names its own price; a write 1.25 times. */
const price = (inPerM: number, outPerM: number, cacheReadPerM = inPerM / 10): Price => ({
  inPerM,
  outPerM,
  cacheReadPerM,
  cacheWritePerM: inPerM * 1.25,
})

/**
 * Anthropic's current models, from the claude-api skill's model table (prices cached 2026-11-03,
 * read 2026-11-20). The skill names the cache read itself for Fable 5.2 and Mythos 5.2 ($0.20),
 * Fable 5.1 and Mythos 5.1 ($0.25), Opus 5.5 ($0.20) and Sonnet 5.5 ($0.10); those numbers are
 * used here instead of a tenth. Each Mythos model is priced as its Fable twin.
 */
const PRICES: Record<string, Price> = {
  'claude-fable-5-2': price(8, 40, 0.2),
  'claude-fable-5-1': price(10, 50, 0.25),
  'claude-fable-5': price(10, 50),
  'claude-mythos-5-2': price(8, 40, 0.2),
  'claude-mythos-5-1': price(10, 50, 0.25),
  'claude-mythos-5': price(10, 50),
  'claude-opus-5-5': price(4, 20, 0.2),
  'claude-opus-5': price(5, 25),
  'claude-opus-4-8': price(5, 25),
  'claude-opus-4-7': price(5, 25),
  'claude-opus-4-6': price(5, 25),
  'claude-sonnet-5-5': price(2, 10, 0.1),
  'claude-sonnet-5': price(2, 10),
  'claude-sonnet-4-6': price(3, 15),
  'claude-haiku-5-5': price(0.1, 0.5),
  'claude-haiku-4-5': price(1, 5),
}

/**
 * The default model with a key, chosen for comparability and cost, not as the best coding model
 * there is. The same-model harness tables this project measures itself against (Terminal-Bench
 * 2.0's sample and 2.1) are all on claude-haiku-5-5, so a run with the default stands beside them as
 * it is; and it is the cheapest current Claude model ($0.10 in, $0.50 out a million tokens up to a
 * 100K prompt, above).
 */
export const DEFAULT_MODEL = 'anthropic/claude-haiku-5-5'
/**
 * The same model on Polytrope's gateway, for a machine signed in with no key. Chosen on the same
 * evidence: this harness solved 68 and then 69 of Terminal-Bench 2.1's 89 tasks on it (2026-11-28),
 * and no current Claude model costs less ($0.10 in, $0.50 out a million tokens, the gateway's
 * provider price before Polytrope's markup).
 */
export const GATEWAY_MODEL = 'polytrope/anthropic/claude-haiku-5.5'

/**
 * The model when none is given or resumed: it follows the credential there is. A key wins; with
 * none, a Polytrope sign-in runs the gateway model, except under an agent's command (which may not
 * use the account) or with another address (the gateway takes none). Otherwise the key's model,
 * whose missing key says how to sign in. With neither a key nor a sign-in, and no address given,
 * the first key route whose variable is set: one exported for another tool never takes a signed-in
 * person off their account.
 */
export function defaultModel(o: {
  env: Record<string, string | undefined>
  signed: boolean
  baseUrl?: string
}): string {
  if (o.env.ANTHROPIC_API_KEY) return DEFAULT_MODEL
  if (!o.signed && !o.baseUrl) {
    const route = envRoutes(o.env).find((r) => r.suggested)
    if (route) return `${route.id}/${route.suggested}`
  }
  if (!o.signed || o.baseUrl || o.env.STELLARATOR_SESSION) return DEFAULT_MODEL
  return GATEWAY_MODEL
}

/** The models with a known price, for a list to pick from. */
/**
 * `claude-haiku-5-5` or `anthropic/claude-haiku-5-5` → `haiku-5.5`: how the header, the status
 * line and the receipt name a model. Only a provider's name is taken off, since a router's model
 * names its own vendor (`openai/gpt-5`) and that is part of its name.
 */
export const shortModel = (model: string): string =>
  model
    .replace(/^(?:anthropic|openai-chat|openai|openrouter|gemini|demo)\//, '')
    .replace(/^claude-/, '')
    .replace(/-(\d+)-(\d+)$/, '-$1.$2')

export const KNOWN_MODELS: readonly string[] = Object.keys(PRICES)

/** Haiku 5.5's rate card for a prompt of more than 100,000 tokens. */
const HAIKU_5_5_LONG = price(0.5, 2.5)

/** What `model` costs for a prompt of `promptTokens` (cached ones included); null when unknown. */
export function priceOf(model: string, promptTokens: number): Price | null {
  if (model === 'claude-haiku-5-5' && promptTokens > 100_000) return HAIKU_5_5_LONG
  return Object.hasOwn(PRICES, model) ? (PRICES[model] ?? null) : null
}

/** Whether `baseUrl` is OpenRouter's: a router that reports each call's cost and takes its own fields. */
export function isRouter(baseUrl: string | undefined): boolean {
  try {
    return new URL(baseUrl ?? '').hostname === 'openrouter.ai'
  } catch {
    return false
  }
}

/**
 * Whether every call of `model` (named with its provider) at `baseUrl` reports its cost, so a cap on money can
 * hold: Polytrope's gateway does, a priced Anthropic model is counted here, and OpenRouter sends a cost with the
 * usage. Any other OpenAI-compatible endpoint reports none.
 */
export function reportsCost(model: string, baseUrl?: string): boolean {
  if (model.startsWith('polytrope/')) return true
  if (model.startsWith('openrouter/')) return true
  if (model.startsWith('openai-chat/')) return isRouter(baseUrl)
  return priceOf(model.replace(/^anthropic\//, ''), 0) !== null
}
