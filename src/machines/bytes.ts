import { bytesToHex, concatBytes, hexToBytes, randomBytes } from '@noble/hashes/utils.js'

export type ProtocolErrorCode =
  | 'bad_base64'
  | 'bad_id'
  | 'bad_point'
  | 'bad_frame'
  | 'bad_box'
  | 'bad_confirmation'
  | 'bad_letter'
  | 'unknown_device'
  | 'kind_not_allowed'
  | 'generation'
  | 'counter'
  | 'too_large'
  | 'dead'

export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode
  constructor(code: ProtocolErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'ProtocolError'
    this.code = code
  }
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** RFC 4648 section 4, padded. */
export function toBase64(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0)
    out += ALPHABET[n >> 18]! + ALPHABET[(n >> 12) & 63]!
    out += i + 1 < bytes.length ? ALPHABET[(n >> 6) & 63] : '='
    out += i + 2 < bytes.length ? ALPHABET[n & 63] : '='
  }
  return out
}

export function fromBase64(text: string): Uint8Array {
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text))
    throw new ProtocolError('bad_base64')
  const body = text.replace(/=+$/, '')
  const out = new Uint8Array((body.length * 3) >> 2)
  let acc = 0
  let bits = 0
  let at = 0
  for (const ch of body) {
    acc = (acc << 6) | ALPHABET.indexOf(ch)
    bits += 6
    if (bits >= 8) {
      bits -= 8
      out[at++] = (acc >> bits) & 255
      acc &= (1 << bits) - 1
    }
  }
  // The leftover bits of the last character must be zero, so each text has one reading.
  if (acc !== 0) throw new ProtocolError('bad_base64')
  return out
}

const ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

/** A UUID's 16 bytes. */
export function idBytes(id: string): Uint8Array {
  if (!ID.test(id)) throw new ProtocolError('bad_id')
  return hexToBytes(id.replaceAll('-', ''))
}

/** Lower case, 8-4-4-4-12. */
export function idText(bytes: Uint8Array): string {
  if (bytes.length !== 16) throw new ProtocolError('bad_id')
  const h = bytesToHex(bytes)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** A random UUID, version 4. */
export function newId(): string {
  const b = randomBytes(16)
  b[6] = (b[6]! & 0x0f) | 0x40
  b[8] = (b[8]! & 0x3f) | 0x80
  return idText(b)
}

/** The CPace draft's lv_cat: each part after its LEB128 length. */
export function lv(...parts: Uint8Array[]): Uint8Array {
  return concatBytes(
    ...parts.flatMap((p) => {
      const len: number[] = []
      for (let n = p.length; ; n = Math.floor(n / 128)) {
        len.push(n >= 128 ? (n % 128) | 0x80 : n)
        if (n < 128) break
      }
      return [new Uint8Array(len), p]
    }),
  )
}

/** 4 bytes, big-endian. */
export function u32(n: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, n)
  return out
}
