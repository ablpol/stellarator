import type { z } from 'zod'
import {
  claimHash,
  newId,
  newKeyPair,
  newPairingCode,
  PAIRING_CODE_DIGITS,
  PAIRING_ROUNDS,
  PAIRING_TTL_S,
  type PairingKeys,
  ProtocolError,
  pairingAnswer,
  pairingCheck,
  pairingConfirm,
  pairingGrant,
  pairingOpenGrant,
  pairingShare,
  toBase64,
  verifyDevices,
  type wire,
} from '../machines/index.js'
import { PolytropeError } from '../polytrope/api.js'
import type { keyStore, MachineKeys } from './keys.js'
import type { MachineServer } from './server.js'
import { syncTrust, type TrustProblem } from './trust.js'

/** How often a pairing is read while it waits for the other device. */
export const POLL_MS = 2_000

type Pairing = z.infer<typeof wire.pairing>
type Why =
  | 'wrong_code'
  | 'expired'
  | 'refused'
  | 'cancelled'
  | 'not_set_up'
  | 'already_trusted'
  | 'bad_grant'

const STOPPED: Record<Why, string> = {
  wrong_code: 'The code was typed wrong three times. Start again for a new code.',
  expired: 'The pairing ran out of time. Start again for a new code.',
  refused: 'Polytrope refused the pairing.',
  cancelled: 'The pairing was cancelled.',
  not_set_up:
    'No device of yours can approve this one yet: open Polytrope › Settings › Security › Devices and choose Set up.',
  already_trusted: 'This sign-in is already one of your trusted devices.',
  bad_grant: 'The approving device sent keys that do not prove. Nothing was saved.',
}

const NOTHING = 'Nothing was paired.'

const TRUST: Record<TrustProblem, string> = {
  not_paired: 'This machine is not paired: stellarator machine setup',
  signed_out: 'Sign in: stellarator login',
  removed: 'Pair again: stellarator machine setup',
  locked_out: 'Pair again: stellarator machine setup',
  off: 'Remote access is switched off at Polytrope.',
}

export class PairingStopped extends Error {
  constructor(
    readonly why: Why,
    message = STOPPED[why],
    options?: { cause?: unknown },
  ) {
    super(message, options)
    this.name = 'PairingStopped'
  }
}

const TTL_MS = PAIRING_TTL_S * 1000

/** A failure that may pass: the server could not be reached or had a fault. */
const passing = (e: unknown) => e instanceof PolytropeError && (e.status === 0 || e.status >= 500)
const refused = (e: unknown, status: number, code: string) =>
  e instanceof PolytropeError && e.status === status && e.code === code

const pause = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })

/** The pairing as the server shows it now; `p` again while the server cannot be reached. */
async function reread(api: MachineServer, p: Pairing): Promise<Pairing> {
  try {
    return await api.pairing(p.id)
  } catch (e) {
    if (e instanceof PolytropeError && (e.status === 404 || e.status === 410))
      throw new PairingStopped(e.code === 'pairing_expired' ? 'expired' : 'cancelled')
    if (passing(e)) return p
    throw e
  }
}

const tries = (n: number) => `${n} ${n === 1 ? 'try' : 'tries'} left`

/** This machine as the new device. Shows a code through `say`; saves the keys only once the grant has been checked. */
export async function pairMachine(o: {
  api: MachineServer
  keys: ReturnType<typeof keyStore>
  name: string
  system: 'macos' | 'linux'
  say(line: string): void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
}): Promise<{ approver: string }> {
  const { api, say } = o
  const now = o.now ?? Date.now
  const sleep = o.sleep ?? ((ms: number) => pause(ms, o.signal))
  const started = now()
  // New every call, and held in this call's memory only: the code and each round's scalar.
  const id = newId()
  const keyPair = newKeyPair()
  const pairingId = newId()
  const code = newPairingCode()
  let round = 1
  let mine = pairingShare(code, { pairingId, round, newDeviceId: id })

  let p: Pairing
  try {
    p = await api.begin({
      id: pairingId,
      device: { id, name: o.name, system: o.system },
      ...mine.share,
      claimHash: claimHash(keyPair),
    })
  } catch (e) {
    if (!(e instanceof PolytropeError) || e.status === 0) throw e
    if (refused(e, 409, 'not_set_up')) throw new PairingStopped('not_set_up')
    if (refused(e, 409, 'already_trusted')) throw new PairingStopped('already_trusted')
    throw new PairingStopped('refused', undefined, { cause: e })
  }
  say(`Pairing code: ${code.slice(0, 3)} ${code.slice(3)}`)
  say(
    'Open Polytrope › Settings › Security › Devices on a device you already use and type this code.',
  )

  /** Every read: stopped by the signal, by this machine's own clock, or by a pairing that failed. */
  const read = async (last: Pairing) => {
    if (o.signal?.aborted) throw new PairingStopped('cancelled')
    if (now() - started >= TTL_MS) throw new PairingStopped('expired')
    const q = await reread(api, last)
    if (q.state === 'failed') throw new PairingStopped('cancelled')
    return q
  }

  let granted = false // from here a row exists: it is removed, not cancelled
  let confirmed = false // from here the approver may finish at any moment: a stop removes the row too
  try {
    // 3. One check for each round's answer; a wrong one spends a try.
    let keys: PairingKeys | null = null
    let approverId = ''
    for (let spent = 0; ; ) {
      await sleep(POLL_MS)
      p = await read(p)
      if (p.state !== 'answered' || p.round !== round || !p.approverId || !p.yb || !p.tb) continue
      try {
        keys = pairingCheck({
          pairingId,
          round,
          newDeviceId: id,
          scalar: mine.scalar,
          ya: mine.share.ya,
          approverId: p.approverId,
          yb: p.yb,
          tb: p.tb,
        })
      } catch (e) {
        if (!(e instanceof ProtocolError)) throw e
        keys = null // an answer that is not a point is as wrong as a wrong code
      }
      if (keys) {
        approverId = p.approverId
        break
      }
      spent++
      if (spent >= PAIRING_ROUNDS) throw new PairingStopped('wrong_code')
      round++
      mine = pairingShare(code, { pairingId, round, newDeviceId: id })
      await api.share(pairingId, { round, ...mine.share })
      say(`That code was wrong. ${tries(PAIRING_ROUNDS - spent)}.`)
    }

    // 4. The last point at which a store that cannot keep the keys can still stop the pairing.
    try {
      await o.keys.check()
    } catch (e) {
      throw new PairingStopped(
        'refused',
        'The keys cannot be kept on this machine now: unlock the keychain, then pair again.',
        { cause: e },
      )
    }
    const { confirm } = pairingConfirm(keys, {
      pairingId,
      round,
      newDeviceId: id,
      ya: mine.share.ya,
      card: {
        id,
        kind: 'machine',
        name: o.name,
        system: o.system,
        publicKey: toBase64(keyPair.publicKey),
      },
    })
    confirmed = true
    await api.confirm(pairingId, confirm)
    while (p.state !== 'done') {
      await sleep(POLL_MS)
      p = await read(p)
    }
    granted = true

    let grant: ReturnType<typeof pairingOpenGrant> | undefined
    try {
      grant = pairingOpenGrant(keys, { pairingId, round, newDeviceId: id, grant: p.grant ?? '' })
    } catch (e) {
      if (!(e instanceof ProtocolError)) throw e
    }
    const devices = grant ? verifyDevices(grant.accountKey, grant.generation, grant.devices) : []
    const own = devices.find((d) => d.id === id)
    const approver = devices.find((d) => d.id === approverId)
    if (!grant || own?.publicKey !== toBase64(keyPair.publicKey) || !approver) {
      await api.remove(id).catch(() => {})
      throw new PairingStopped('bad_grant')
    }

    // 5. Saved and read back, or the row this machine was just given goes again.
    const saved: MachineKeys = {
      id,
      name: o.name,
      system: o.system,
      keyPair,
      accountKey: grant.accountKey,
      generation: grant.generation,
    }
    try {
      await o.keys.save(saved)
      const back = await o.keys.load()
      if (
        back?.id !== id ||
        back.generation !== saved.generation ||
        toBase64(back.accountKey) !== toBase64(saved.accountKey) ||
        toBase64(back.keyPair.secretKey) !== toBase64(keyPair.secretKey)
      )
        throw new Error('The machine key store did not keep what was saved.')
    } catch (e) {
      const removed = await api.remove(id).then(
        () => true,
        () => false,
      )
      say(
        removed
          ? 'The keys could not be saved on this machine, so its new row was removed again.'
          : 'The keys could not be saved on this machine, and its new row could not be removed: remove it in Polytrope › Settings › Security › Devices.',
      )
      throw new PairingStopped('refused', NOTHING, { cause: e })
    }
    return { approver: approver.name }
  } catch (e) {
    if (!granted) {
      await api.cancel(pairingId).catch(() => {})
      // A finish that landed before the cancel left a trusted row with no keys behind it.
      if (confirmed) await api.remove(id).catch(() => {})
    }
    throw e
  }
}

/** This machine as the approver of a waiting device. `ask` is a fresh typing each time it is called. */
export async function approveDevice(o: {
  api: MachineServer
  keys: ReturnType<typeof keyStore>
  ask(question: string): Promise<string>
  say(line: string): void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  signal?: AbortSignal
}): Promise<{ name: string }> {
  const { api, say } = o
  const now = o.now ?? Date.now
  const sleep = o.sleep ?? ((ms: number) => pause(ms, o.signal))
  const trust = await syncTrust({ api, keys: o.keys, log: () => {} })
  if (!trust.ok)
    throw new PairingStopped(
      trust.problem === 'not_paired' ? 'not_set_up' : 'refused',
      TRUST[trust.problem],
    )
  const self = trust.self
  const devices = trust.devices.map(({ id, kind, name, system, publicKey, proof, generation }) => ({
    id,
    kind,
    name,
    system,
    publicKey,
    proof,
    generation,
  }))

  const waiting = (await api.pairings()).filter((p) => p.state === 'waiting')
  const seen = now()
  if (waiting.length === 0) {
    say('No device is waiting to be paired: start pairing on the new device first.')
    throw new PairingStopped('cancelled', NOTHING)
  }
  let shown = waiting[0] as Pairing
  if (waiting.length > 1) {
    waiting.forEach((p, i) => {
      say(`${i + 1}. ${p.device.name} (${p.device.kind}, ${p.device.system})`)
    })
    for (;;) {
      const typed = (await o.ask(`Which one (1-${waiting.length})? `)).trim()
      if (typed === '') throw new PairingStopped('cancelled', NOTHING) // the person gave up
      const n = Number(typed)
      if (Number.isInteger(n) && n >= 1 && n <= waiting.length) {
        shown = waiting[n - 1] as Pairing
        break
      }
    }
  }
  // What was shown is what a sealed card must say; later reads only move the pairing on.
  const { id, device } = shown
  const askCode = async () => {
    for (;;) {
      const typed = (await o.ask('Code: ')).replace(/\s/g, '')
      if (typed === '') throw await end('cancelled', NOTHING) // the person gave up
      if (new RegExp(`^[0-9]{${PAIRING_CODE_DIGITS}}$`).test(typed)) return typed
      say(`The code is ${PAIRING_CODE_DIGITS} digits.`)
    }
  }
  /** A stop this machine decides: the pairing is cancelled for the new device too. */
  const end = async (why: Why, message?: string, cause?: unknown) => {
    await api.cancel(id).catch(() => {})
    return new PairingStopped(why, message, { cause })
  }
  const paired = () => {
    say(`Paired with ${device.name}.`)
    return { name: device.name }
  }

  let p = shown
  let answers = 0
  let mine: { round: number; ya: string; keys: PairingKeys } | undefined
  let finish: ReturnType<typeof pairingGrant>['finish'] | undefined
  for (;;) {
    if (o.signal?.aborted) throw await end('cancelled')
    if (now() - seen >= TTL_MS) throw await end('expired')
    const last = mine?.round ?? 0
    if (p.state === 'failed')
      throw new PairingStopped(answers >= PAIRING_ROUNDS ? 'wrong_code' : 'cancelled')
    if (p.state !== 'waiting' && p.approverId !== self.id)
      throw new PairingStopped('refused', 'Another device approved it.')
    if (p.state === 'done' && p.round === last) return paired()

    if (p.state === 'waiting' && p.round > last && answers < PAIRING_ROUNDS) {
      // A pairing back to waiting at a higher round: the new device found the code wrong.
      if (answers > 0) say(`The code was wrong. ${tries(PAIRING_ROUNDS - answers)}.`)
      const code = await askCode()
      if (now() - seen >= TTL_MS) throw await end('expired')
      const made = pairingAnswer(code, {
        pairingId: id,
        round: p.round,
        newDeviceId: device.id,
        ya: p.ya,
        approverId: self.id,
      })
      mine = { round: p.round, ya: p.ya, keys: made.keys }
      answers++
      try {
        await api.answer(id, { round: p.round, ...made.answer })
      } catch (e) {
        // Taken by another device, or lost on the way: the reads say which.
        if (!passing(e) && !refused(e, 409, 'pairing_state'))
          throw await end('refused', undefined, e)
      }
    } else if (p.state === 'confirmed' && mine && p.round === last) {
      if (!finish) {
        try {
          finish = pairingGrant(mine.keys, {
            pairingId: id,
            round: mine.round,
            newDeviceId: device.id,
            ya: mine.ya,
            ta: p.ta ?? '',
            sealedDevice: p.sealedDevice ?? '',
            device,
            accountKey: self.accountKey,
            generation: self.generation,
            devices,
          }).finish
        } catch (e) {
          say('The device changed what it claims to be.')
          throw await end('refused', NOTHING, e)
        }
      }
      try {
        await api.finish(id, finish)
        return paired()
      } catch (e) {
        // It may have landed with its reply lost: the next read says done.
        if (!passing(e) && !refused(e, 409, 'pairing_state'))
          throw await end('refused', undefined, e)
      }
    }
    await sleep(POLL_MS)
    p = await reread(api, p)
  }
}
