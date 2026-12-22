import { readConfig } from '../config.js'

export type Mode = 'ask' | 'auto' | 'full'
export type Origin = 'local' | 'remote'

interface Situation {
  origin: Origin
  remoteAuto: boolean
  piped: boolean
  sandbox: 'on' | { unavailable: string } | 'starting'
  trusted: boolean
}

/** `true` when the mode may be set, else the line to show; the first rule that applies decides. */
export function maySet(to: Mode, o: Situation): true | string {
  if (to === 'ask') return true
  const name = to === 'full' ? 'Full access' : 'Auto'
  if (o.origin === 'remote') {
    if (to === 'full') return 'Full access cannot be turned on from another device.'
    if (!o.remoteAuto) return 'Auto cannot be turned on from another device on this machine.'
  }
  if (o.piped) return 'The mode comes from --mode when input is piped.'
  if (!o.trusted) return `${name} is for folders you trust. /permissions trusts this one.`
  if (to === 'auto' && typeof o.sandbox === 'object')
    return `Auto needs the sandbox, which cannot run here: ${o.sandbox.unavailable}.`
  return true
}

/** A turn started from another device is never a Full access turn. */
export const turnFull = (full: boolean, origin: Origin): boolean => full && origin !== 'remote'

/** The mode a session starts in: `auto` only when config.json says exactly so. */
export const startMode = (home: string): 'ask' | 'auto' => readConfig(home).mode ?? 'ask'
