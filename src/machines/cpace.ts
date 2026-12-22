import { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js'
import { sha512 } from '@noble/hashes/sha2.js'
import { concatBytes, randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { lv, ProtocolError } from './bytes.js'

// CPACE-RISTR255-SHA512, initiator-responder (draft-irtf-cfrg-cpace-21).
const DSI = utf8ToBytes('CPaceRistretto255')
const DSI_ISK = utf8ToBytes('CPaceRistretto255_ISK')
const S_IN_BYTES = 128

const derive = ristretto255_hasher.deriveToCurve
if (!derive) throw new Error('ristretto255 deriveToCurve is missing')

export interface CpaceInput {
  prs: Uint8Array
  ci: Uint8Array
  sid: Uint8Array
}

/** Section 8.1. */
export function generatorString({ prs, ci, sid }: CpaceInput): Uint8Array {
  // lv of the DSI and of the PRS, then the zero padding that fills the first hash block.
  const pad = Math.max(0, S_IN_BYTES - 1 - lv(DSI).length - lv(prs).length)
  return concatBytes(lv(DSI, prs, new Uint8Array(pad)), lv(ci, sid))
}

/** `scalar`: 32 bytes little-endian, made fresh when absent. `share`: the encoded point Y. */
export function cpaceShare(
  input: CpaceInput,
  scalar?: Uint8Array,
): { scalar: Uint8Array; share: Uint8Array } {
  let s = scalar
  while (!s || s.every((b) => b === 0)) {
    s = randomBytes(32)
    s[31]! &= 0x0f
  }
  const g = ristretto255.Point.fromBytes(derive!(sha512(generatorString(input))).toBytes())
  return { scalar: s, share: g.multiply(littleEndian(s)).toBytes() }
}

function littleEndian(b: Uint8Array): bigint {
  let n = 0n
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]!)
  return n
}

/** The 64-byte ISK; ProtocolError('bad_point') for a share that does not decode or gives the neutral element. */
export function cpaceIsk(o: {
  sid: Uint8Array
  scalar: Uint8Array
  self: 'initiator' | 'responder'
  initiator: { share: Uint8Array; ad: Uint8Array }
  responder: { share: Uint8Array; ad: Uint8Array }
}): Uint8Array {
  const peer = o.self === 'initiator' ? o.responder.share : o.initiator.share
  let k: Uint8Array
  try {
    const point = ristretto255.Point.fromBytes(peer).multiply(littleEndian(o.scalar))
    // 32 zero bytes decode as the neutral element, and so does any scalar times it.
    if (point.is0()) throw new Error('neutral')
    k = point.toBytes()
  } catch {
    throw new ProtocolError('bad_point')
  }
  return sha512(
    concatBytes(
      lv(DSI_ISK, o.sid, k),
      lv(o.initiator.share, o.initiator.ad),
      lv(o.responder.share, o.responder.ad),
    ),
  )
}
