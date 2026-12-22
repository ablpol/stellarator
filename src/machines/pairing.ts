import { equalBytes } from '@noble/ciphers/utils.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { fromBase64, idBytes, lv, ProtocolError, toBase64 } from './bytes.js'
import { cpaceIsk, cpaceShare } from './cpace.js'
import {
  DEVICE_KINDS,
  DEVICE_SYSTEMS,
  type DeviceCard,
  openBox,
  type ProvenDevice,
  proveDevice,
  sealBox,
} from './keys.js'

export const PAIRING_CODE_DIGITS = 6
export const PAIRING_ROUNDS = 3
/** How long a pairing lives, by each device's own clock. */
export const PAIRING_TTL_S = 600

const CODE = new RegExp(`^[0-9]{${PAIRING_CODE_DIGITS}}$`)
const CI_TAG = utf8ToBytes('polytrope-machines/1 pairing')
const BOXES_INFO = utf8ToBytes('polytrope-machines/1 pairing boxes')
const MAC_TAG = utf8ToBytes('CPaceMac')
const DEVICE_AAD = utf8ToBytes('device')
const GRANT_AAD = utf8ToBytes('grant')
const POINT = 32
const MAC = 64
const U32_MAX = 2 ** 32 - 1

/** One try of one pairing. The new device makes `pairingId` and its own id; `round` is 1, 2 or 3. */
export interface PairingRound {
  pairingId: string
  round: number
  newDeviceId: string
}

export interface PairingKeys {
  readonly mac: Uint8Array
  readonly toApprover: Uint8Array
  readonly toNew: Uint8Array
}

/** Six digits, each code as likely as any other: draws that would favour small codes are thrown away. */
export function newPairingCode(): string {
  const limit = 4_294_000_000 // the largest multiple of 1,000,000 that fits in 32 bits
  for (;;) {
    const n = new DataView(randomBytes(4).buffer).getUint32(0)
    if (n < limit) return String(n % 10 ** PAIRING_CODE_DIGITS).padStart(PAIRING_CODE_DIGITS, '0')
  }
}

function checkCode(code: string): Uint8Array {
  if (!CODE.test(code)) throw new RangeError(`the code is ${PAIRING_CODE_DIGITS} digits`)
  return utf8ToBytes(code)
}

function checkRound(round: number): void {
  if (!Number.isInteger(round) || round < 1 || round > PAIRING_ROUNDS)
    throw new RangeError(`round is 1 to ${PAIRING_ROUNDS}`)
}

function checkScalar(scalar: Uint8Array): void {
  if (scalar.length !== POINT) throw new RangeError(`scalar must be ${POINT} bytes`)
}

function checkGeneration(generation: number): void {
  if (!Number.isInteger(generation) || generation < 0 || generation > U32_MAX)
    throw new RangeError('generation must be a 32-bit unsigned integer')
}

function checkKeys(keys: PairingKeys): void {
  if (keys.mac.length !== MAC) throw new RangeError(`mac must be ${MAC} bytes`)
}

/** A share the peer sent: 32 bytes of base64, or the peer's fault. */
function peerPoint(text: string): Uint8Array {
  const bytes = fromBase64(text)
  if (bytes.length !== POINT) throw new ProtocolError('bad_point')
  return bytes
}

function cpaceInput(code: Uint8Array, o: PairingRound) {
  checkRound(o.round)
  return {
    prs: code,
    sid: idBytes(o.pairingId),
    ci: lv(CI_TAG, idBytes(o.newDeviceId), new Uint8Array([o.round])),
  }
}

/** Section 10.4 of the draft, and the two box keys. */
function keysOf(sid: Uint8Array, isk: Uint8Array): PairingKeys {
  const boxes = hkdf(sha256, isk, sid, BOXES_INFO, 64)
  return {
    mac: sha512(concatBytes(MAC_TAG, sid, isk)),
    toApprover: boxes.slice(0, 32),
    toNew: boxes.slice(32),
  }
}

const tag = (keys: PairingKeys, share: Uint8Array, id: Uint8Array) =>
  hmac(sha512, keys.mac, lv(share, id))

/** New device, leg 1: its share for this round. Keep `scalar` in memory only. `fixed`: vectors only. */
export function pairingShare(
  code: string,
  round: PairingRound,
  fixed?: { scalar: Uint8Array },
): { scalar: Uint8Array; share: { ya: string } } {
  const input = cpaceInput(checkCode(code), round)
  if (fixed) checkScalar(fixed.scalar)
  const { scalar, share } = cpaceShare(input, fixed?.scalar)
  return { scalar, share: { ya: toBase64(share) } }
}

/** Approver, leg 2: from the typed code and the new device's share. `fixed`: vectors only. */
export function pairingAnswer(
  code: string,
  o: PairingRound & { ya: string; approverId: string },
  fixed?: { scalar: Uint8Array },
): { keys: PairingKeys; answer: { yb: string; tb: string } } {
  const input = cpaceInput(checkCode(code), o)
  if (fixed) checkScalar(fixed.scalar)
  const ya = peerPoint(o.ya)
  const adb = idBytes(o.approverId)
  const { scalar, share: yb } = cpaceShare(input, fixed?.scalar)
  const isk = cpaceIsk({
    sid: input.sid,
    scalar,
    self: 'responder',
    initiator: { share: ya, ad: idBytes(o.newDeviceId) },
    responder: { share: yb, ad: adb },
  })
  const keys = keysOf(input.sid, isk)
  return { keys, answer: { yb: toBase64(yb), tb: toBase64(tag(keys, yb, adb)) } }
}

/** New device: the keys when the approver knew the code, null when it did not (one try spent). */
export function pairingCheck(
  o: PairingRound & { scalar: Uint8Array; ya: string; approverId: string; yb: string; tb: string },
): PairingKeys | null {
  const sid = idBytes(o.pairingId)
  checkRound(o.round)
  checkScalar(o.scalar)
  const yb = peerPoint(o.yb)
  const adb = idBytes(o.approverId)
  const isk = cpaceIsk({
    sid,
    scalar: o.scalar,
    self: 'initiator',
    initiator: { share: peerPoint(o.ya), ad: idBytes(o.newDeviceId) },
    responder: { share: yb, ad: adb },
  })
  const keys = keysOf(sid, isk)
  return equalBytes(fromBase64(o.tb), tag(keys, yb, adb)) ? keys : null
}

/** What a card says, in the order proofs cover it, so one card has one text. */
const cardJson = (c: DeviceCard) =>
  JSON.stringify({ id: c.id, kind: c.kind, name: c.name, system: c.system, publicKey: c.publicKey })

/** A card the peer sent, or null when it is not one. */
function readCard(v: unknown): DeviceCard | null {
  if (typeof v !== 'object' || v === null) return null
  const c = v as Record<string, unknown>
  if (
    typeof c.id !== 'string' ||
    typeof c.name !== 'string' ||
    typeof c.publicKey !== 'string' ||
    !DEVICE_KINDS.includes(c.kind as never) ||
    !DEVICE_SYSTEMS.includes(c.system as never)
  )
    return null
  try {
    idBytes(c.id)
    peerPoint(c.publicKey)
  } catch {
    return null
  }
  return c as unknown as DeviceCard
}

/** New device, leg 3: proof that it knew the code, and its card sealed for the approver. */
export function pairingConfirm(
  keys: PairingKeys,
  o: PairingRound & { ya: string; card: DeviceCard },
): { confirm: { ta: string; sealedDevice: string } } {
  checkRound(o.round)
  checkKeys(keys)
  if (o.card.id !== o.newDeviceId) throw new RangeError('the card is not the new device')
  const ya = peerPoint(o.ya)
  const box = sealBox(
    keys.toApprover,
    lv(DEVICE_AAD, idBytes(o.pairingId)),
    utf8ToBytes(cardJson(o.card)),
  )
  return {
    confirm: {
      ta: toBase64(tag(keys, ya, idBytes(o.newDeviceId))),
      sealedDevice: toBase64(box),
    },
  }
}

/**
 * Approver, leg 4: checks leg 3, proves the card, seals the account key and the proven devices for
 * the new device. `device` is what the pairing showed the approver; a card that says otherwise is
 * refused, since the server stores the pairing's fields. ProtocolError('bad_confirmation' | 'bad_box').
 */
export function pairingGrant(
  keys: PairingKeys,
  o: PairingRound & {
    ya: string
    ta: string
    sealedDevice: string
    device: Pick<DeviceCard, 'kind' | 'name' | 'system'>
    accountKey: Uint8Array
    generation: number
    devices: readonly ProvenDevice[]
  },
): {
  card: DeviceCard
  finish: { publicKey: string; proof: string; generation: number; grant: string }
} {
  checkRound(o.round)
  checkKeys(keys)
  checkGeneration(o.generation)
  if (o.accountKey.length !== POINT) throw new RangeError(`accountKey must be ${POINT} bytes`)
  const ids = new Set(o.devices.map((d) => d.id))
  if (ids.size !== o.devices.length) throw new RangeError('devices repeat an id')
  if (o.devices.some((d) => d.generation !== o.generation))
    throw new RangeError('devices are of another generation')
  if (ids.has(o.newDeviceId)) throw new RangeError('the new device is already a device')
  const sid = idBytes(o.pairingId)
  const ya = peerPoint(o.ya)
  if (!equalBytes(fromBase64(o.ta), tag(keys, ya, idBytes(o.newDeviceId))))
    throw new ProtocolError('bad_confirmation')
  const bytes = openBox(keys.toApprover, lv(DEVICE_AAD, sid), fromBase64(o.sealedDevice))
  let card: DeviceCard | null = null
  try {
    card = readCard(JSON.parse(new TextDecoder().decode(bytes)))
  } catch {
    // Not JSON: refused below like any other card that is not one.
  }
  if (
    !card ||
    card.id !== o.newDeviceId ||
    card.kind !== o.device.kind ||
    card.name !== o.device.name ||
    card.system !== o.device.system
  )
    throw new ProtocolError('bad_confirmation')
  card = JSON.parse(cardJson(card)) as DeviceCard
  const proof = proveDevice(o.accountKey, o.generation, card)
  const row: ProvenDevice = { ...card, proof, generation: o.generation }
  const grant = sealBox(
    keys.toNew,
    lv(GRANT_AAD, sid),
    utf8ToBytes(
      JSON.stringify({
        accountKey: toBase64(o.accountKey),
        generation: o.generation,
        devices: [...o.devices, row],
      }),
    ),
  )
  return {
    card,
    finish: { publicKey: card.publicKey, proof, generation: o.generation, grant: toBase64(grant) },
  }
}

/** New device: what the approver sent. `devices` includes the new device's own proven row. */
export function pairingOpenGrant(
  keys: PairingKeys,
  o: PairingRound & { grant: string },
): { accountKey: Uint8Array; generation: number; devices: ProvenDevice[] } {
  checkRound(o.round)
  checkKeys(keys)
  const bytes = openBox(keys.toNew, lv(GRANT_AAD, idBytes(o.pairingId)), fromBase64(o.grant))
  const bad = () => new ProtocolError('bad_box', 'the grant is not a grant')
  let v: unknown
  try {
    v = JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw bad()
  }
  if (typeof v !== 'object' || v === null) throw bad()
  const { accountKey, generation, devices } = v as Record<string, unknown>
  if (
    typeof accountKey !== 'string' ||
    typeof generation !== 'number' ||
    !Number.isInteger(generation) ||
    generation < 0 ||
    generation > U32_MAX ||
    !Array.isArray(devices)
  )
    throw bad()
  let key: Uint8Array
  try {
    key = peerPoint(accountKey)
  } catch {
    throw bad()
  }
  const rows: ProvenDevice[] = []
  for (const d of devices) {
    const card = readCard(d)
    const { proof, generation: g } = (d ?? {}) as Record<string, unknown>
    if (!card || typeof proof !== 'string' || typeof g !== 'number' || !Number.isInteger(g))
      throw bad()
    rows.push({ ...card, proof, generation: g })
  }
  if (new Set(rows.map((r) => r.id)).size !== rows.length) throw bad()
  return { accountKey: key, generation, devices: rows }
}
