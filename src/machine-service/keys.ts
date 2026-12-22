import { join } from 'node:path'
import { fromBase64, toBase64 } from '../machines/bytes.js'
import type { KeyPair } from '../machines/noise.js'
import { type Runner, secretSlot } from '../polytrope/credentials.js'
import { machineDir } from './config.js'

/** What a paired machine keeps secret: its own key pair and the account key, and a change posted but not yet seen. */
export interface MachineKeys {
  id: string
  name: string
  system: 'macos' | 'linux'
  keyPair: KeyPair
  accountKey: Uint8Array
  generation: number
  /** A key change posted and not yet seen in the directory, and when. */
  next?: { accountKey: Uint8Array; generation: number; at: number }
}

const BEGIN = '-----BEGIN STELLARATOR MACHINE PRIVATE KEY-----'
const END = '-----END STELLARATOR MACHINE PRIVATE KEY-----'
const LINE = new RegExp(`^${BEGIN} ([A-Za-z0-9+/=]+) ${END}$`)

const ENTRY_ERROR = 'The machine key store does not hold a readable entry.'

/** One entry: the server it is for, and the keys when the machine is paired. */
interface Entry {
  server: string
  keys?: MachineKeys
}

const wire = (k: MachineKeys) => ({
  id: k.id,
  name: k.name,
  system: k.system,
  secretKey: toBase64(k.keyPair.secretKey),
  publicKey: toBase64(k.keyPair.publicKey),
  accountKey: toBase64(k.accountKey),
  generation: k.generation,
  next: k.next && { ...k.next, accountKey: toBase64(k.next.accountKey) },
})

/** One line, so both redactors mask it wherever a command's output shows it. */
const encode = (e: Entry): string =>
  `${BEGIN} ${Buffer.from(JSON.stringify({ server: e.server, keys: e.keys && wire(e.keys) })).toString('base64')} ${END}`

const bytes32 = (v: unknown): Uint8Array => {
  if (typeof v !== 'string') throw new Error(ENTRY_ERROR)
  const b = fromBase64(v)
  if (b.length !== 32) throw new Error(ENTRY_ERROR)
  return b
}
const count = (v: unknown): number => {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(ENTRY_ERROR)
  return v
}
const text = (v: unknown): string => {
  if (typeof v !== 'string' || v === '') throw new Error(ENTRY_ERROR)
  return v
}

/** Throws a plain error that never carries the text it could not read. */
function decode(line: string): Entry {
  try {
    const body = LINE.exec(line.trim())?.[1]
    if (body === undefined) throw new Error(ENTRY_ERROR)
    const v = JSON.parse(Buffer.from(body, 'base64').toString('utf8')) as Record<string, unknown>
    if (typeof v !== 'object' || v === null) throw new Error(ENTRY_ERROR)
    const server = text(v.server)
    if (v.keys === undefined || v.keys === null) return { server }
    const k = v.keys as Record<string, unknown>
    const system = k.system
    if (system !== 'macos' && system !== 'linux') throw new Error(ENTRY_ERROR)
    const n = k.next as Record<string, unknown> | undefined | null
    return {
      server,
      keys: {
        id: text(k.id),
        name: text(k.name),
        system,
        keyPair: { secretKey: bytes32(k.secretKey), publicKey: bytes32(k.publicKey) },
        accountKey: bytes32(k.accountKey),
        generation: count(k.generation),
        ...(n
          ? {
              next: {
                accountKey: bytes32(n.accountKey),
                generation: count(n.generation),
                at: count(n.at),
              },
            }
          : {}),
      },
    }
  } catch {
    throw new Error(ENTRY_ERROR)
  }
}

/**
 * The machine's keys, kept where the sign-in token is kept: the system keychain under `machine:<server>`,
 * else `<home>/machine/keys.json` (0600). A damaged entry throws and a locked keychain rejects with
 * `SecretUnreadable`: neither is ever read as "not paired".
 */
export function keyStore(o: {
  home: string
  server: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  run?: Runner
  exists?: (path: string) => boolean
}) {
  const slot = secretSlot({
    account: `machine:${o.server}`,
    file: join(o.home, 'machine', 'keys.json'),
    env: o.env,
    platform: o.platform,
    run: o.run,
    exists: o.exists,
    // One file per home, one keychain slot per server: a file of another server's is left alone.
    mine: (line) => {
      try {
        return decode(line).server === o.server
      } catch {
        return true // a damaged file is still ours to report, never to skip
      }
    },
  })
  /** The entry, undefined for none; another server's entry is none. */
  const entry = async (): Promise<Entry | undefined> => {
    const line = await slot.load()
    if (line === undefined) return undefined
    const e = decode(line)
    return e.server === o.server ? e : undefined
  }
  const write = async (e: Entry) => {
    machineDir(o.home)
    const line = encode(e)
    await slot.save(line)
    if ((await slot.load()) !== line)
      throw new Error('The machine key store did not keep what was saved.')
  }
  return {
    async load(): Promise<MachineKeys | undefined> {
      return (await entry())?.keys
    },
    save: (keys: MachineKeys): Promise<void> => write({ server: o.server, keys }),
    remove: (): Promise<void> => slot.remove(),
    /** Proves the store can keep a secret now: writes back what it holds (an entry with no keys when it holds none) and reads it. Rejects when it cannot. */
    async check(): Promise<void> {
      await write((await entry()) ?? { server: o.server })
    },
  }
}
