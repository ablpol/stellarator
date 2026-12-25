import type { Send, SendHooks } from './shared.js'

/**
 * Every place a model can be reached, in one table: what a person is shown, which variable holds
 * the key, and the one address the key is sent to. The adapters are loaded inside `send`, on its first call, so the first paint loads no provider SDK.
 */

export type RouteId = 'polytrope' | 'anthropic' | 'openai' | 'openrouter' | 'gemini' | 'openai-chat'

export interface Route {
  id: RouteId
  label: string
  detail: string
  kind: 'account' | 'key'
  /** The variable that may hold this route's key. */
  env?: string
  /** The address the key goes to; none where the person's own address is used. */
  baseUrl?: string
  /** The model to suggest, written after the route's id; the evidence is in docs/suggested-models.md. */
  suggested?: string
  /** How a key is tried: by asking for the model list, by that list when no page says it needs the key, or by a request at `path` (under the address). */
  check: 'list' | 'list-unproven' | { path: string }
  send(o: { apiKey: string; baseUrl?: string } & SendHooks & { fetch?: typeof fetch }): Send
}

/** A key never follows a redirect: it would carry the key to whatever address the answer names. */
const noRedirect =
  (base: typeof fetch = fetch): typeof fetch =>
  (input, init) =>
    base(input, { ...init, redirect: 'error' })

/** A `Send` that builds its adapter's on the first call. */
function lazy(build: () => Promise<Send>): Send {
  let send: Promise<Send> | undefined
  return (request) => {
    send ??= build()
    return send.then((s) => s(request))
  }
}

type Options = Parameters<Route['send']>[0]
type KeySend = (o: Options) => Send

const viaAnthropic: KeySend = (o) =>
  lazy(async () => {
    const { anthropicSend } = await import('./anthropic.js')
    return anthropicSend({
      apiKey: o.apiKey,
      baseUrl: o.baseUrl,
      fetch: noRedirect(o.fetch),
      onWait: o.onWait,
    })
  })

/** An OpenAI-compatible route; `own` is the address the key is bound to, else the one it is given. */
const viaChat =
  (own?: string): KeySend =>
  (o) =>
    lazy(async () => {
      const { openaiChatSend } = await import('./openai-chat.js')
      const baseUrl = own ?? o.baseUrl
      if (!baseUrl) throw new Error('This route has no address to send to.')
      return openaiChatSend({
        apiKey: o.apiKey,
        baseUrl,
        fetch: noRedirect(o.fetch),
        onWait: o.onWait,
      })
    })

const viaPolytrope: KeySend = (o) =>
  lazy(async () => {
    const { polytropeSend } = await import('./polytrope.js')
    if (!o.baseUrl) throw new Error('This route has no address to send to.')
    return polytropeSend({
      server: o.baseUrl,
      token: o.apiKey,
      retryRestart: o.retryRestart,
      onRestart: o.onRestart,
      onShrunk: o.onShrunk,
      onFunding: o.onFunding,
    })
  })

// Addresses and variable names are from each vendor's own pages, read 2026-12-11:
//   OpenAI: developers.openai.com/api/reference/overview (https://api.openai.com/v1, bearer key; the page's
//     model-list example sends the key, and does not say it is required).
//   OpenRouter: openrouter.ai/docs/api-reference/authentication (https://openrouter.ai/api/v1, bearer key,
//     OPENROUTER_API_KEY) and openrouter.ai/docs/api-reference/limits (GET /api/v1/key, bearer key).
//   Google: aistudio.google.com/docs/openai (https://generativelanguage.googleapis.com/v1beta/openai/,
//     Authorization: Bearer, GEMINI_API_KEY; the page does not say the model list needs the key).
const OPENAI = 'https://api.openai.com/v1'
const OPENROUTER = 'https://openrouter.ai/api/v1'
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta/openai'

export const ROUTES: readonly Route[] = [
  {
    id: 'polytrope',
    label: 'Polytrope account',
    detail: 'credits, every model',
    kind: 'account',
    // The sign-in is not a key to try here.
    check: 'list-unproven',
    send: viaPolytrope,
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    detail: 'also the monthly API credits of a Max, Ultra or Team plan',
    kind: 'key',
    env: 'ANTHROPIC_API_KEY',
    suggested: 'claude-haiku-5-5',
    check: 'list',
    send: viaAnthropic,
  },
  {
    id: 'openai',
    label: 'OpenAI',
    detail: '',
    kind: 'key',
    env: 'OPENAI_API_KEY',
    baseUrl: OPENAI,
    suggested: 'gpt-6.2-sol',
    check: 'list',
    send: viaChat(OPENAI),
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    detail: '',
    kind: 'key',
    env: 'OPENROUTER_API_KEY',
    baseUrl: OPENROUTER,
    suggested: 'anthropic/claude-haiku-5.5',
    check: { path: '/key' },
    send: viaChat(OPENROUTER),
  },
  {
    id: 'gemini',
    label: 'Google Gemini',
    detail: 'also the monthly cloud credits of a Google AI Pro or Ultra plan',
    kind: 'key',
    env: 'GEMINI_API_KEY',
    baseUrl: GEMINI,
    suggested: 'gemini-4-hydrogen',
    check: 'list-unproven',
    send: viaChat(GEMINI),
  },
  {
    id: 'openai-chat',
    label: 'Another address',
    detail: 'any OpenAI-compatible endpoint',
    kind: 'key',
    env: 'OPENAI_API_KEY',
    check: 'list-unproven',
    send: viaChat(),
  },
]

/** The route a model (`<route>/<model>`) names: the word before the first slash. */
export const routeOf = (model: string): Route | undefined =>
  model.includes('/') ? ROUTES.find((r) => r.id === model.split('/')[0]) : undefined

/**
 * The name a route's key is kept under, in the keychain and in the file. Another address's carries the
 * address saved with it, as the Polytrope token's carries its server: the keychain is the whole
 * machine's while config.json is one home's, so a key is found only for the address it was saved with.
 */
export const storeId = (route: Route, address: string | undefined): string =>
  route.id === 'openai-chat' ? `${route.id}:${address ?? ''}` : route.id

/**
 * The key `route` may take from its variable. OPENAI_BASE_URL naming another address says
 * OPENAI_API_KEY is that address's key, so the openai route never takes it to OpenAI's own.
 */
export function envKey(route: Route, env: NodeJS.ProcessEnv): string | undefined {
  const key = (route.env && env[route.env]) || undefined
  const elsewhere = env.OPENAI_BASE_URL && env.OPENAI_BASE_URL.replace(/\/+$/, '') !== OPENAI
  return route.id === 'openai' && elsewhere ? undefined : key
}

/** One route per key variable it may use; a variable belongs to the first route in the table that names it. */
export function envRoutes(env: NodeJS.ProcessEnv): Route[] {
  const seen = new Set<string>()
  return ROUTES.filter((r) => {
    if (!r.env || seen.has(r.env)) return false
    seen.add(r.env)
    return Boolean(envKey(r, env))
  })
}

/** The address a call was typed at: `--base-url` or the session's, else Anthropic's variable. */
export const typedFor = (route: Route, url: string | undefined, env = process.env) =>
  url || (route.id === 'anthropic' ? env.ANTHROPIC_BASE_URL || undefined : undefined)

/**
 * The host the calls of `model` go to with the person's own key, where `credentialOf` would send one: none for
 * Polytrope and the scripted model.
 */
export function modelHost(model: string, url: string | undefined, saved?: string) {
  const route = routeOf(model)
  if (!route || route.id === 'polytrope') return undefined
  const address =
    route.baseUrl ??
    typedFor(route, url) ??
    (route.id === 'anthropic' ? 'https://api.anthropic.com' : saved)
  return address && URL.canParse(address) ? new URL(address).host : undefined
}

/** Why a key may not be sent to `url`, in a few words; null when it may. */
export function addressProblem(url: string): string | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return 'it is not an address'
  }
  if (u.username || u.password) return 'it carries a name or password'
  if (/[?#]/.test(url)) return 'it has a query or a fragment'
  if (u.protocol === 'https:') return null
  if (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
    return null
  return 'it must be https (http only for this computer)'
}

/** A key in hand, where it came from, and the address it goes to (none: the vendor's own). */
export interface Held {
  key: string
  from: 'env' | 'store'
  baseUrl?: string
}

/**
 * Which key goes to which address; the one rule, with nothing a flag, a variable or a test can
 * bend. `typed` is an address from `--base-url`, a resumed session or `ANTHROPIC_BASE_URL`; `saved`
 * is the one in config. A stored key never leaves for an address its route does not own: Anthropic's
 * only without a typed one, the fixed routes only to their own, and another address only to the one
 * saved with it. `'unreadable'` is where the stored key would be used and the keychain did not answer.
 */
export function credentialOf(
  route: Route,
  o: {
    env: NodeJS.ProcessEnv
    stored: string | null | 'unreadable'
    typed?: string
    saved?: string
  },
): Held | null | 'unreadable' {
  if (route.id === 'polytrope') return null
  const typed = o.typed || undefined
  const fromEnv = envKey(route, o.env)
  const stored = (): Held | null | 'unreadable' =>
    o.stored === null || o.stored === 'unreadable'
      ? o.stored
      : { key: o.stored, from: 'store', ...(route.baseUrl && { baseUrl: route.baseUrl }) }
  if (route.id === 'anthropic') {
    if (fromEnv) return { key: fromEnv, from: 'env', ...(typed && { baseUrl: typed }) }
    return typed === undefined ? stored() : null
  }
  if (route.id === 'openai-chat') {
    if (typed) return fromEnv ? { key: fromEnv, from: 'env', baseUrl: typed } : null
    if (!o.saved || addressProblem(o.saved)) return null
    const held = stored()
    return held && held !== 'unreadable' ? { ...held, baseUrl: o.saved } : held
  }
  return fromEnv ? { key: fromEnv, from: 'env', baseUrl: route.baseUrl } : stored()
}

export type Checked =
  | { ok: true; models: string[] }
  | { ok: 'unchecked'; models?: string[]; why?: string }
  | { refused: 401 | 403 }
  | { unreachable: string }

/**
 * Tries a key with one request to the address it belongs to: no retry, no redirect. A refusal
 * carries the status only; every other word is cut to a line and has the key replaced by `****`.
 */
export async function checkKey(
  route: Route,
  held: Held,
  o: { fetch?: typeof fetch; timeoutMs?: number } = {},
): Promise<Checked> {
  const timeoutMs = o.timeoutMs ?? 10_000
  const mask = (text: string) => text.split(held.key).join('****')
  const first = (text: string) => mask(text).trim().split('\n')[0]?.slice(0, 300) ?? ''
  const base = (
    route.baseUrl ??
    held.baseUrl ??
    (route.id === 'anthropic' ? 'https://api.anthropic.com' : '')
  ).replace(/\/+$/, '')
  const problem = base ? addressProblem(base) : 'there is no address to send it to'
  if (problem) return { unreachable: `The key is not sent: ${problem}.` }
  const { ResponsesError } = await import('../engine/responses-api.js')
  const { reasonOf } = await import('../run.js')
  const unlisted = (status: number, body: string): Checked => {
    if (status === 401 || status === 403) return { refused: status }
    if (status === 429 || status === 402) {
      const why = reasonOf(new ResponsesError('', status, mask(body))) ?? `HTTP ${status}`
      return { ok: 'unchecked', why: mask(why) }
    }
    if (status === 404 || status === 405) return { ok: 'unchecked' }
    return { unreachable: `HTTP ${status}` }
  }
  const send = noRedirect(o.fetch)
  try {
    if (route.id === 'anthropic') {
      const { default: Anthropic, APIError } = await import('@anthropic-ai/sdk')
      const client = new Anthropic({
        apiKey: held.key,
        baseURL: base,
        maxRetries: 0,
        timeout: timeoutMs,
        fetch: send,
      })
      try {
        const page = await client.models.list()
        return { ok: true, models: page.data.map((m) => m.id) }
      } catch (error) {
        if (!(error instanceof APIError) || error.status === undefined) throw error
        return unlisted(error.status, JSON.stringify(error.error ?? {}))
      }
    }
    const path = typeof route.check === 'object' ? route.check.path : '/models'
    const res = await send(`${base}${path}`, {
      headers: { authorization: `Bearer ${held.key}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status < 200 || res.status > 299) return unlisted(res.status, await res.text())
    if (typeof route.check === 'object') return { ok: true, models: [] }
    const list = ((await res.json().catch(() => null)) as { data?: unknown } | null)?.data
    // A 2xx that is no model list (a portal's or a proxy's page) says nothing of the key.
    if (!Array.isArray(list)) return { ok: 'unchecked' }
    const models = list.flatMap((m) => (typeof m?.id === 'string' ? [m.id] : []))
    return route.check === 'list' ? { ok: true, models } : { ok: 'unchecked', models }
  } catch (error) {
    return {
      unreachable: first(error instanceof Error ? error.message : String(error)) || 'no answer',
    }
  }
}

export type KeyOutcome =
  | { saved: 'keychain' | 'file'; checked: boolean }
  | { refused: 401 | 403 }
  | { unreachable: string }
  | { unsaved: string }
  | 'short'
  | 'locked'

/** The one line a key's outcome is told in: for the interface (`again`: the field stays open) and for `login key`. */
export function keyLine(label: string, outcome: KeyOutcome, again: boolean): string {
  const more = again ? ' Paste it again, or esc.' : ''
  if (outcome === 'short') return `▲ That is too short to be a key.${more}`
  if (outcome === 'locked') {
    return `▲ The keychain is locked, so the key was not saved. ${again ? 'Unlock it and paste the key again, or esc.' : 'Unlock it and try again.'}`
  }
  if ('refused' in outcome) return `▲ ${label} refused this key (${outcome.refused}).${more}`
  if ('unreachable' in outcome) {
    return `▲ ${label} could not be reached (${outcome.unreachable}), so the key was not checked or saved.${more}`
  }
  if ('unsaved' in outcome) return `▲ The key was not saved: ${outcome.unsaved}.`
  const where =
    outcome.saved === 'keychain'
      ? 'It is in the keychain.'
      : 'This system has no keychain, so it is in ~/.stellarator/auth, readable only by you.'
  return `✓ ${outcome.checked ? `${label} accepted the key.` : `The key for ${label} could not be checked.`} ${where}`
}

/**
 * What a 401 or 403 from a key route is told as: who refused and what replaces the key, never the
 * provider's own words. `slash` is false where no slash command can be typed (`-p`).
 */
export function wrongKeyLine(
  route: Route,
  status: 401 | 403,
  from: 'env' | 'store',
  slash: boolean,
): string {
  const head = `${route.label} refused the key (${status}).`
  const fix =
    from === 'env'
      ? `The key is ${route.env} in your environment: fix it there${slash ? ', or /login saves another' : ''}.`
      : slash
        ? '/login replaces it.'
        : ''
  return [head, fix, 'The work so far is saved.'].filter(Boolean).join(' ')
}
