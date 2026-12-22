import { readConfig, savedAddress, writeConfig } from '../config.js'
import { checkKey, credentialOf, type KeyOutcome, type Route, storeId } from './routes.js'

/**
 * Keeping and removing a route's key, for the interface and for `stellarator login key` and `logout`:
 * one path, so a key is checked, stored and taken back out the same way in each.
 */

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/** What a route's key is kept in: the reads, saves and removals of the store, and where it keeps config.json. */
export interface KeyStore {
  home: string
  read(id: string): Promise<string | null | 'unreadable'>
  save(id: string, value: string): Promise<'keychain' | 'file' | 'locked'>
  /** The places the key could not be removed from; empty when it is gone. */
  remove(id: string): Promise<string[]>
  env: NodeJS.ProcessEnv
}

/** The address config.json in `home` saves for Another address. */
export const savedIn = (home: string) => savedAddress(readConfig(home))

/** What `route` holds here: a key, `'unreadable'`, or null when it is not set up. */
export async function heldOf(
  store: Pick<KeyStore, 'home' | 'read' | 'env'>,
  route: Route,
  typed?: string,
) {
  const saved = savedIn(store.home)
  return credentialOf(route, {
    env: store.env,
    stored: await store.read(storeId(route, saved)),
    typed,
    saved,
  })
}

/**
 * Tries the key typed for `route` with one request to its own address, then keeps it and its address,
 * and sets `config.model` when none is. A key the config could not be written for is taken back out.
 * `stuck` is the line to show when even that failed: the key is still stored.
 */
export async function keepKey(
  route: Route,
  url: string | undefined,
  key: string,
  o: KeyStore & {
    fetch?: typeof fetch
    note?(key: string): void
    /** What to do when the key is still stored after a failed take-back, in the caller's own words. */
    remedy: string
  },
): Promise<(KeyOutcome & { models?: string[]; model?: string }) | { stuck: string }> {
  if (key.length < 16) return 'short'
  o.note?.(key)
  const checked = await checkKey(
    route,
    { key, from: 'store', ...(url && { baseUrl: url }) },
    { fetch: o.fetch },
  )
  if ('refused' in checked || 'unreachable' in checked) return checked
  let saved: 'keychain' | 'file' | 'locked'
  try {
    saved = await o.save(storeId(route, url), key)
  } catch (error) {
    return { unsaved: messageOf(error).split(key).join('****') }
  }
  if (saved === 'locked') return 'locked'
  const models = checked.models ?? []
  const first = route.id === 'openai-chat' ? models[0] : route.suggested
  const config = readConfig(o.home)
  const model = config.model || !first ? undefined : `${route.id}/${first}`
  const replaced = config.routes?.[route.id]?.baseUrl
  try {
    await writeConfig(o.home, {
      routes: { [route.id]: { baseUrl: url } },
      ...(model && { model }),
    })
  } catch (error) {
    // A key is never left stored beside another address.
    const why = messageOf(error).split(key).join('****')
    try {
      const left = await o.remove(storeId(route, url))
      if (left.length > 0) throw new Error(`it could not be removed from ${left.join(' and ')}`)
    } catch (stuck) {
      return {
        stuck: `▲ The key was saved but its address could not be written (${why}), and taking it back out failed too (${messageOf(stuck).split(key).join('****')}). It is still stored: ${o.remedy}`,
      }
    }
    return { unsaved: why }
  }
  // The key of the address this one replaces is found no more; it goes, as an overwrite took it before.
  if (replaced && storeId(route, replaced) !== storeId(route, url))
    await o.remove(storeId(route, replaced)).catch(() => [])
  return { saved, checked: checked.ok === true, models, ...(model && { model }) }
}

/** How a removal went: `tone` as a notice's, which is `ok` or `info` when nothing is wrong. */
export interface Removal {
  tone: 'ok' | 'info' | 'warn' | 'needsYou'
  text: string
}

/** Takes the stored key of `route` out, then its address from config.json. */
export async function removeKey(route: Route, o: KeyStore): Promise<Removal> {
  const id = storeId(route, savedIn(o.home))
  if ((await o.read(id)) === null) {
    const held = await heldOf(o, route)
    return {
      tone: 'info',
      text:
        held && held !== 'unreadable' && route.env
          ? `The key is ${route.env} in your environment: unset it there.`
          : `There is no ${route.label} key to remove.`,
    }
  }
  let left: string[]
  try {
    left = await o.remove(id)
  } catch (error) {
    return {
      tone: 'needsYou',
      text: `The ${route.label} key could not be removed: ${messageOf(error)}. It is still stored.`,
    }
  }
  // The key stays bound to its address while any copy of it does.
  if (left.length > 0)
    return {
      tone: 'needsYou',
      text: `The ${route.label} key could not be removed from ${left.join(' and ')}: delete it there.`,
    }
  try {
    await writeConfig(o.home, { routes: { [route.id]: undefined } })
  } catch (error) {
    return {
      tone: 'warn',
      text: `Removed the ${route.label} key, but its settings could not be written (${messageOf(error)}).`,
    }
  }
  // The variable still holds one, and it is used from now on.
  const after = route.env ? await heldOf(o, route) : null
  const fromEnv = after && after !== 'unreadable' && after.from === 'env'
  return {
    tone: 'ok',
    text: `Removed the ${route.label} key.${fromEnv ? ` The key is ${route.env} in your environment: unset it there.` : ''}`,
  }
}
