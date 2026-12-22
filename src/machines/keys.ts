import { xchacha20poly1305 } from '@noble/ciphers/chacha.js'
import { equalBytes, managedNonce } from '@noble/ciphers/utils.js'
import { x25519 } from '@noble/curves/ed25519.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { fromBase64, idBytes, lv, ProtocolError, toBase64, u32 } from './bytes.js'
import type { KeyPair } from './noise.js'

export const DEVICE_KINDS = ['machine', 'app'] as const
export type DeviceKind = (typeof DEVICE_KINDS)[number]
export const DEVICE_SYSTEMS = ['macos', 'linux', 'ios', 'android', 'web'] as const
export type DeviceSystem = (typeof DEVICE_SYSTEMS)[number]

/** What a proof covers. `publicKey` is base64 of 32 bytes. */
export interface DeviceCard {
  id: string
  kind: DeviceKind
  name: string
  system: DeviceSystem
  publicKey: string
}

export interface ProvenDevice extends DeviceCard {
  proof: string
  generation: number
}

export interface KeyLetter {
  generation: number
  fromId: string
  fromPublicKey: string
  sealed: string
}

const KEY = 32
const PROOF_INFO = utf8ToBytes('polytrope-machines/1 proof')
const CLAIM_INFO = utf8ToBytes('polytrope-machines/1 claim')
const LETTER = utf8ToBytes('polytrope-machines/1 letter')
const sealer = managedNonce(xchacha20poly1305)

/** A key a caller passes in that is not 32 bytes is the caller's bug, not the peer's. */
function need32(bytes: Uint8Array, what: string): void {
  if (bytes.length !== KEY) throw new RangeError(`${what} must be ${KEY} bytes`)
}

/** A public key the peer sent: 32 bytes of base64, or the peer's fault. */
function peerKey(text: string): Uint8Array {
  const key = fromBase64(text)
  if (key.length !== KEY) throw new ProtocolError('bad_point')
  return key
}

export function newAccountKey(): Uint8Array {
  return randomBytes(KEY)
}

export function newKeyPair(): KeyPair {
  const secretKey = randomBytes(KEY)
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) }
}

/** What only this device can show to take its row back after a new sign-in: base64 of 32 bytes. */
export function claimSecret(keyPair: KeyPair): string {
  need32(keyPair.secretKey, 'secretKey')
  return toBase64(hkdf(sha256, keyPair.secretKey, undefined, CLAIM_INFO, KEY))
}

/** What the server keeps of it: base64 of the SHA-256 of those 32 bytes. */
export function claimHash(keyPair: KeyPair): string {
  return toBase64(sha256(fromBase64(claimSecret(keyPair))))
}

/** base64 of 32 bytes. */
export function proveDevice(accountKey: Uint8Array, generation: number, card: DeviceCard): string {
  need32(accountKey, 'accountKey')
  const publicKey = peerKey(card.publicKey)
  const key = hkdf(sha256, accountKey, undefined, PROOF_INFO, KEY)
  return toBase64(
    hmac(
      sha256,
      key,
      lv(
        utf8ToBytes('device'),
        u32(generation),
        idBytes(card.id),
        utf8ToBytes(card.kind),
        utf8ToBytes(card.name),
        utf8ToBytes(card.system),
        publicKey,
      ),
    ),
  )
}

/** The rows whose proof checks under this key and generation; every other row is dropped. */
export function verifyDevices<T extends ProvenDevice>(
  accountKey: Uint8Array,
  generation: number,
  rows: readonly T[],
): T[] {
  need32(accountKey, 'accountKey')
  return rows.filter((row) => {
    if (row.generation !== generation) return false
    try {
      return equalBytes(fromBase64(row.proof), fromBase64(proveDevice(accountKey, generation, row)))
    } catch {
      // A row the peer sent that cannot even be read has no proof: it is dropped like any other.
      return false
    }
  })
}

/** 24-byte nonce, then the ciphertext. */
export function sealBox(key: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Uint8Array {
  need32(key, 'key')
  return sealer(key, aad).encrypt(plaintext)
}

export function openBox(key: Uint8Array, aad: Uint8Array, box: Uint8Array): Uint8Array {
  need32(key, 'key')
  try {
    return sealer(key, aad).decrypt(box)
  } catch {
    throw new ProtocolError('bad_box')
  }
}

function letterInfo(fromId: string, toId: string, generation: number): Uint8Array {
  return lv(LETTER, idBytes(fromId), idBytes(toId), u32(generation))
}

function letterKey(
  secretKey: Uint8Array,
  publicKey: Uint8Array,
  oldAccountKey: Uint8Array,
  info: Uint8Array,
): Uint8Array {
  return hkdf(sha256, x25519.getSharedSecret(secretKey, publicKey), oldAccountKey, info, KEY)
}

export function sealLetter(o: {
  from: { id: string; keyPair: KeyPair }
  to: Pick<DeviceCard, 'id' | 'publicKey'>
  oldAccountKey: Uint8Array
  newAccountKey: Uint8Array
  generation: number
}): string {
  need32(o.oldAccountKey, 'oldAccountKey')
  need32(o.newAccountKey, 'newAccountKey')
  need32(o.from.keyPair.secretKey, 'secretKey')
  const to = peerKey(o.to.publicKey)
  const info = letterInfo(o.from.id, o.to.id, o.generation)
  let key: Uint8Array
  try {
    key = letterKey(o.from.keyPair.secretKey, to, o.oldAccountKey, info)
  } catch {
    throw new ProtocolError('bad_point')
  }
  return toBase64(sealBox(key, info, o.newAccountKey))
}

/** The new account key; ProtocolError('bad_letter') unless `accountKey` is the one before it and the letter is for `self`. */
export function openLetter(o: {
  letter: KeyLetter
  self: { id: string; keyPair: KeyPair }
  accountKey: Uint8Array
}): Uint8Array {
  need32(o.accountKey, 'accountKey')
  need32(o.self.keyPair.secretKey, 'secretKey')
  const { letter, self } = o
  if (letter.fromId === self.id) throw new ProtocolError('bad_letter')
  try {
    const info = letterInfo(letter.fromId, self.id, letter.generation)
    const key = letterKey(self.keyPair.secretKey, peerKey(letter.fromPublicKey), o.accountKey, info)
    const next = openBox(key, info, fromBase64(letter.sealed))
    if (next.length !== KEY) throw new ProtocolError('bad_letter')
    return next
  } catch {
    // Whatever is wrong in a letter, the letter is the peer's.
    throw new ProtocolError('bad_letter')
  }
}

/**
 * A new key for `devices` (the caller's verified rows, itself among them): every proof again, a letter for each other device.
 * `request` is the whole body of the key change route; the new key is beside it, never in it.
 */
export function rekey(o: {
  self: { id: string; keyPair: KeyPair }
  accountKey: Uint8Array
  generation: number
  devices: readonly ProvenDevice[]
}): {
  accountKey: Uint8Array
  request: {
    generation: number
    proofs: { id: string; proof: string }[]
    letters: { to: string; sealed: string }[]
  }
} {
  if (!o.devices.some((d) => d.id === o.self.id)) throw new ProtocolError('unknown_device')
  const accountKey = newAccountKey()
  const generation = o.generation + 1
  return {
    accountKey,
    request: {
      generation,
      proofs: o.devices.map((d) => ({ id: d.id, proof: proveDevice(accountKey, generation, d) })),
      letters: o.devices
        .filter((d) => d.id !== o.self.id)
        .map((d) => ({
          to: d.id,
          sealed: sealLetter({
            from: o.self,
            to: d,
            oldAccountKey: o.accountKey,
            newAccountKey: accountKey,
            generation,
          }),
        })),
    },
  }
}
