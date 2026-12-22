import {
  type ChannelSelf,
  claimSecret,
  openLetter,
  ProtocolError,
  type ProvenDevice,
  rekey,
  toBase64,
  verifyDevices,
} from '../machines/index.js'
import { PolytropeError } from '../polytrope/api.js'
import type { keyStore, MachineKeys } from './keys.js'
import type { MachineServer } from './server.js'
import type { LinkState } from './socket.js'

export type TrustProblem = Extract<
  LinkState,
  'signed_out' | 'not_paired' | 'removed' | 'locked_out' | 'off'
>
export type Trust =
  | { ok: true; self: ChannelSelf; name: string; devices: ProvenDevice[] }
  | { ok: false; problem: TrustProblem }
/** Events, ids, codes and numbers only. */
export type Log = (event: string, fields?: Record<string, string | number | boolean>) => void

/** A key change posted and not yet seen is posted again only after this long. */
const NEXT_WAIT_MS = 10 * 60_000
/** Key change posts one sync makes before it leaves the change to the next one. */
const REKEY_TRIES = 3

const CLAIM_REFUSED = ['not_found', 'claim_refused', 'device_mismatch', 'device_claimed']
const REKEY_LOST = ['generation_conflict', 'directory_changed']

class Stop {
  constructor(readonly problem: TrustProblem) {}
}

const refused = (e: unknown, status: number, codes: string[]): e is PolytropeError =>
  e instanceof PolytropeError && e.status === status && codes.includes(e.code)

const withoutNext = ({ next: _next, ...keys }: MachineKeys): MachineKeys => keys

/** This machine's own row among `rows` that prove under the key and generation, with its own public key. */
const ownRow = (
  keys: MachineKeys,
  accountKey: Uint8Array,
  generation: number,
  rows: ProvenDevice[],
) => {
  const devices = verifyDevices(accountKey, generation, rows)
  const own = devices.find((d) => d.id === keys.id)
  return own?.publicKey === toBase64(keys.keyPair.publicKey) ? devices : undefined
}

/**
 * The machine's place among the person's trusted devices, brought up to date with the server:
 * claims its row after a new sign-in, opens the letters of every key change it missed, and makes
 * a key change when one is due. A network failure, or keys that cannot be read now, throw: the
 * caller backs off and tries again. Nothing here deletes the stored keys.
 */
export async function syncTrust(o: {
  api: MachineServer
  keys: ReturnType<typeof keyStore>
  log: Log
}): Promise<Trust> {
  const { api, log } = o
  const loaded = await o.keys.load()
  if (!loaded) return { ok: false, problem: 'not_paired' }
  let keys: MachineKeys = loaded
  const save = async (k: MachineKeys) => {
    await o.keys.save(k)
    keys = k
    return k
  }
  let claimed = false
  let tries = 0
  try {
    for (;;) {
      // 1. The directory, claiming this machine's row once after a new sign-in.
      let dir: Awaited<ReturnType<MachineServer['directory']>>
      try {
        dir = await api.directory()
      } catch (e) {
        if (!refused(e, 403, ['not_trusted'])) throw e
        if (claimed) throw new Stop('removed')
        claimed = true
        try {
          await api.claim(keys.id, claimSecret(keys.keyPair))
        } catch (c) {
          if (c instanceof PolytropeError && CLAIM_REFUSED.includes(c.code))
            throw new Stop('removed')
          throw c
        }
        log('trust.claim')
        continue
      }
      if (dir.self !== keys.id) throw new Stop('removed') // the sign-in answers for another row

      // 2. A key change posted earlier: kept until the directory reaches its generation. Above it,
      //    step 3 may need it: no letter is sent to the device that made a change.
      const next = keys.next
      if (next && dir.generation === next.generation) {
        const mine = ownRow(keys, next.accountKey, next.generation, dir.devices) !== undefined
        await save(
          mine
            ? { ...withoutNext(keys), accountKey: next.accountKey, generation: next.generation }
            : withoutNext(keys),
        )
        log(mine ? 'trust.next_promoted' : 'trust.next_dropped', { generation: next.generation })
      }

      // 3. The letters of every key change since, in rising order.
      if (dir.generation > keys.generation) {
        const letters = await api.letters()
        let accountKey = keys.accountKey
        for (let g = keys.generation + 1; g <= dir.generation; g++) {
          const letter = letters.find((l) => l.generation === g)
          if (!letter && keys.next?.generation === g) {
            // This machine's own change, its answer lost. Saved only once the next letter opens
            // under it, which a wrong key never does.
            accountKey = keys.next.accountKey
            continue
          }
          if (!letter) throw new Stop('locked_out')
          try {
            accountKey = openLetter({ letter, self: keys, accountKey })
          } catch (e) {
            if (e instanceof ProtocolError) throw new Stop('locked_out')
            throw e
          }
          await save({ ...withoutNext(keys), accountKey, generation: g })
          await api.letterRead(g)
          log('trust.letter', { generation: g })
        }
      }

      // 4. This machine is among the proven devices, under its own public key.
      const devices = ownRow(keys, keys.accountKey, keys.generation, dir.devices)
      if (!devices) throw new Stop('removed')

      // 5. A key change when one is due and none of this machine's is still in flight.
      const stale = !keys.next || Date.now() - keys.next.at >= NEXT_WAIT_MS
      if (dir.changeDue && stale && tries < REKEY_TRIES) {
        tries++
        const made = rekey({
          self: keys,
          accountKey: keys.accountKey,
          generation: keys.generation,
          devices,
        })
        const posted = await save({
          ...keys,
          next: {
            accountKey: made.accountKey,
            generation: made.request.generation,
            at: Date.now(),
          },
        })
        try {
          await api.rekey(made.request)
        } catch (e) {
          if (refused(e, 409, REKEY_LOST)) {
            log('trust.rekey_lost', { code: e.code })
            await save(withoutNext(posted))
            continue
          }
          if (refused(e, 409, ['no_change_due'])) {
            await save(withoutNext(posted))
            return ok(keys, devices)
          }
          throw e
        }
        await save({
          ...withoutNext(posted),
          accountKey: made.accountKey,
          generation: made.request.generation,
        })
        log('trust.rekey', { generation: made.request.generation })
        continue // read the directory again: it proves the change
      }

      // 6.
      return ok(keys, devices)
    }
  } catch (e) {
    const problem: TrustProblem | undefined =
      e instanceof Stop
        ? e.problem
        : e instanceof PolytropeError && e.status === 401
          ? 'signed_out'
          : refused(e, 409, ['feature_off'])
            ? 'off'
            : undefined
    if (!problem) throw e
    log('trust.problem', { problem })
    return { ok: false, problem }
  }
}

const ok = (keys: MachineKeys, devices: ProvenDevice[]): Trust => ({
  ok: true,
  self: {
    id: keys.id,
    kind: 'machine',
    keyPair: keys.keyPair,
    accountKey: keys.accountKey,
    generation: keys.generation,
  },
  name: keys.name,
  devices,
})
