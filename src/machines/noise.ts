import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { x25519 } from '@noble/curves/ed25519.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { ProtocolError } from './bytes.js'

// Noise_KKpsk0_25519_ChaChaPoly_SHA256, The Noise Protocol Framework revision 34.
const NAME = utf8ToBytes('Noise_KKpsk0_25519_ChaChaPoly_SHA256')
const EMPTY = new Uint8Array(0)
const KEY = 32
const TAG = 16

export interface KeyPair {
  secretKey: Uint8Array
  publicKey: Uint8Array
}

export interface NoiseSide {
  s: KeyPair
  /** The other side's static public key. */
  rs: Uint8Array
  psk: Uint8Array
  prologue: Uint8Array
  /** An ephemeral secret key: vectors only. */
  e?: Uint8Array
}

export interface NoiseKeys {
  send: Uint8Array
  receive: Uint8Array
  hash: Uint8Array
}

/** Section 12.3: 4 zero bytes, then the counter as 8 bytes little-endian. */
function nonce(counter: number): Uint8Array {
  if (!Number.isSafeInteger(counter) || counter < 0) throw new ProtocolError('counter')
  const out = new Uint8Array(12)
  new DataView(out.buffer).setBigUint64(4, BigInt(counter), true)
  return out
}

export function noiseSeal(
  key: Uint8Array,
  counter: number,
  ad: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array {
  return chacha20poly1305(key, nonce(counter), ad).encrypt(plaintext)
}

export function noiseOpen(
  key: Uint8Array,
  counter: number,
  ad: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  const n = nonce(counter)
  try {
    return chacha20poly1305(key, n, ad).decrypt(ciphertext)
  } catch {
    throw new ProtocolError('bad_box')
  }
}

/** Section 4.3: HKDF over HMAC-SHA-256, 2 or 3 outputs. */
function hkdf(ck: Uint8Array, ikm: Uint8Array, outputs: 2 | 3): Uint8Array[] {
  const temp = hmac(sha256, ck, ikm)
  const out: Uint8Array[] = []
  let prev = EMPTY
  for (let i = 1; i <= outputs; i++) {
    prev = hmac(sha256, temp, concatBytes(prev, new Uint8Array([i])))
    out.push(prev)
  }
  return out
}

/** Section 5.2, the SymmetricState; the key is absent until a MixKey. */
class Symmetric {
  h: Uint8Array
  ck: Uint8Array
  k?: Uint8Array
  n = 0

  constructor(prologue: Uint8Array, initiatorStatic: Uint8Array, responderStatic: Uint8Array) {
    // The name is longer than 32 bytes, so it is hashed.
    this.h = sha256(NAME)
    this.ck = this.h
    this.mixHash(prologue)
    this.mixHash(initiatorStatic)
    this.mixHash(responderStatic)
  }

  mixHash(data: Uint8Array) {
    this.h = sha256(concatBytes(this.h, data))
  }

  mixKey(ikm: Uint8Array) {
    const [ck, k] = hkdf(this.ck, ikm, 2)
    this.ck = ck ?? this.ck
    this.k = k
    this.n = 0
  }

  mixKeyAndHash(ikm: Uint8Array) {
    const [ck, h, k] = hkdf(this.ck, ikm, 3)
    this.ck = ck ?? this.ck
    if (h) this.mixHash(h)
    this.k = k
    this.n = 0
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const out = this.k ? noiseSeal(this.k, this.n++, this.h, plaintext) : plaintext
    this.mixHash(out)
    return out
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const out = this.k ? noiseOpen(this.k, this.n++, this.h, ciphertext) : ciphertext
    this.mixHash(ciphertext)
    return out
  }

  /** The first key is the initiator's send key. */
  split(initiator: boolean): NoiseKeys {
    const [a, b] = hkdf(this.ck, EMPTY, 2)
    const [first, second] = [a ?? EMPTY, b ?? EMPTY]
    return {
      send: initiator ? first : second,
      receive: initiator ? second : first,
      hash: this.h,
    }
  }
}

function ephemeral(secret?: Uint8Array): KeyPair {
  const secretKey = secret ?? randomBytes(KEY)
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) }
}

/** A DH with a key the other side sent: a point that gives no secret is the peer's fault. */
function dhPeer(secretKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  try {
    return x25519.getSharedSecret(secretKey, publicKey)
  } catch {
    throw new ProtocolError('bad_point')
  }
}

function start(o: NoiseSide, initiator: boolean) {
  const sym = initiator
    ? new Symmetric(o.prologue, o.s.publicKey, o.rs)
    : new Symmetric(o.prologue, o.rs, o.s.publicKey)
  return { sym, e: ephemeral(o.e) }
}

function need(bytes: Uint8Array, min: number): void {
  if (bytes.length < min) throw new ProtocolError('bad_frame')
}

/** Message 1 is `psk, e, es, ss`; the reply is `e, ee, se`. */
export function noiseInitiate(o: NoiseSide & { payload?: Uint8Array }): {
  message: Uint8Array
  finish(reply: Uint8Array): NoiseKeys & { payload: Uint8Array }
} {
  const { sym, e } = start(o, true)
  sym.mixKeyAndHash(o.psk)
  sym.mixHash(e.publicKey)
  sym.mixKey(e.publicKey)
  sym.mixKey(x25519.getSharedSecret(e.secretKey, o.rs))
  sym.mixKey(x25519.getSharedSecret(o.s.secretKey, o.rs))
  const message = concatBytes(e.publicKey, sym.encryptAndHash(o.payload ?? EMPTY))
  return {
    message,
    finish(reply) {
      need(reply, KEY + TAG)
      const re = reply.subarray(0, KEY)
      sym.mixHash(re)
      sym.mixKey(re)
      sym.mixKey(dhPeer(e.secretKey, re))
      sym.mixKey(dhPeer(o.s.secretKey, re))
      const payload = sym.decryptAndHash(reply.subarray(KEY))
      return { ...sym.split(true), payload }
    },
  }
}

export function noiseRespond(
  o: NoiseSide & { message: Uint8Array; payload?: Uint8Array },
): NoiseKeys & {
  reply: Uint8Array
  payload: Uint8Array
} {
  need(o.message, KEY + TAG)
  const { sym, e } = start(o, false)
  const re = o.message.subarray(0, KEY)
  sym.mixKeyAndHash(o.psk)
  sym.mixHash(re)
  sym.mixKey(re)
  sym.mixKey(dhPeer(o.s.secretKey, re))
  sym.mixKey(x25519.getSharedSecret(o.s.secretKey, o.rs))
  const payload = sym.decryptAndHash(o.message.subarray(KEY))
  sym.mixHash(e.publicKey)
  sym.mixKey(e.publicKey)
  sym.mixKey(dhPeer(e.secretKey, re))
  sym.mixKey(x25519.getSharedSecret(e.secretKey, o.rs))
  const reply = concatBytes(e.publicKey, sym.encryptAndHash(o.payload ?? EMPTY))
  return { ...sym.split(false), reply, payload }
}
