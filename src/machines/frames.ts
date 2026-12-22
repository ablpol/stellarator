import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  bytesToHex,
  concatBytes,
  hexToBytes,
  randomBytes,
  utf8ToBytes,
} from '@noble/hashes/utils.js'
import { fromBase64, idBytes, idText, ProtocolError, u32 } from './bytes.js'
import type { DeviceKind, ProvenDevice } from './keys.js'
import {
  type KeyPair,
  type NoiseKeys,
  noiseInitiate,
  noiseOpen,
  noiseRespond,
  noiseSeal,
} from './noise.js'

export const FRAME_VERSION = 1
export const FRAME_HEADER_BYTES = 54
/** A whole frame, header included. */
export const MAX_FRAME_BYTES = 65_536
/** One message's JSON, before it is split. */
export const MAX_MESSAGE_BYTES = 4 * 1024 * 1024
/** A sender's cap on streaming-text frames per session. */
export const STREAM_FRAMES_PER_SECOND = 5

export type FrameType = 'hello' | 'welcome' | 'data' | 'reset'
export type ResetReason = 'no_channel' | 'generation' | 'refused'

export interface FrameHeader {
  type: FrameType
  /** A device id. */
  sender: string
  /** A device id. */
  receiver: string
  /** 16 hex characters, chosen by the initiator. */
  channel: string
  generation: number
  /** 0 in hello, welcome and reset. */
  counter: number
}

export interface ChannelSelf {
  id: string
  kind: DeviceKind
  keyPair: KeyPair
  accountKey: Uint8Array
  generation: number
}

export interface Channel {
  readonly id: string
  readonly peer: ProvenDevice
  readonly dead: boolean
  /** The message as JSON, in as many data frames as it needs. ProtocolError('too_large' | 'dead'). */
  seal(message: unknown): Uint8Array[]
  /**
   * A data frame of this channel: the whole message once its last part has come, undefined
   * before that and for a frame of another channel. Anything else (another sender or receiver,
   * another generation, a counter that is not the next one, a frame that does not open) throws
   * ProtocolError and the channel is dead.
   */
  open(frame: Uint8Array): unknown | undefined
}

const TYPES: FrameType[] = ['hello', 'welcome', 'data', 'reset']
const REASONS: ResetReason[] = ['no_channel', 'generation', 'refused']
const HANDSHAKE_BYTES = 48
const TAG = 16
/** One flag byte then the part of the message. */
const PART_BYTES = MAX_FRAME_BYTES - FRAME_HEADER_BYTES - TAG - 1
const U32_MAX = 2 ** 32 - 1
const NAME = utf8ToBytes('polytrope-machines/1')
const PSK_INFO = utf8ToBytes('polytrope-machines/1 channel')
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

function header(
  type: FrameType,
  sender: Uint8Array,
  receiver: Uint8Array,
  channel: Uint8Array,
  generation: number,
  counter: number,
): Uint8Array {
  const count = new Uint8Array(8)
  new DataView(count.buffer).setBigUint64(0, BigInt(counter))
  return concatBytes(
    new Uint8Array([FRAME_VERSION, TYPES.indexOf(type) + 1]),
    sender,
    receiver,
    channel,
    u32(generation),
    count,
  )
}

/** Every frame the relay carries passes through here and nothing else. */
export function parseFrameHeader(frame: Uint8Array): FrameHeader {
  if (frame.length < FRAME_HEADER_BYTES || frame.length > MAX_FRAME_BYTES)
    throw new ProtocolError('bad_frame')
  const type = TYPES[(frame[1] ?? 0) - 1]
  if (frame[0] !== FRAME_VERSION || !type) throw new ProtocolError('bad_frame')
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  const counter = view.getBigUint64(46)
  if (counter > BigInt(Number.MAX_SAFE_INTEGER) || (type !== 'data' && counter !== 0n))
    throw new ProtocolError('bad_frame')
  return {
    type,
    sender: idText(frame.subarray(2, 18)),
    receiver: idText(frame.subarray(18, 34)),
    channel: bytesToHex(frame.subarray(34, 42)),
    generation: view.getUint32(42),
    counter: Number(counter),
  }
}

function channelBytes(channel: string): Uint8Array {
  if (!/^[0-9a-f]{16}$/.test(channel)) throw new RangeError('channel must be 16 hex characters')
  return hexToBytes(channel)
}

function needGeneration(generation: number): void {
  if (!Number.isInteger(generation) || generation < 0 || generation > U32_MAX)
    throw new RangeError('generation must be a 32-bit unsigned integer')
}

/** Unsealed and unauthenticated: a hint that the receiver has no such channel. Its receiver opens a new one. */
export function resetFrame(
  o: Omit<FrameHeader, 'type' | 'counter'> & { reason: ResetReason },
): Uint8Array {
  needGeneration(o.generation)
  return concatBytes(
    header(
      'reset',
      idBytes(o.sender),
      idBytes(o.receiver),
      channelBytes(o.channel),
      o.generation,
      0,
    ),
    new Uint8Array([REASONS.indexOf(o.reason) + 1]),
  )
}

export function resetReason(frame: Uint8Array): ResetReason {
  const reason = REASONS[(frame[FRAME_HEADER_BYTES] ?? 0) - 1]
  if (
    parseFrameHeader(frame).type !== 'reset' ||
    frame.length !== FRAME_HEADER_BYTES + 1 ||
    !reason
  )
    throw new ProtocolError('bad_frame')
  return reason
}

function need32(bytes: Uint8Array, what: string): void {
  if (bytes.length !== 32) throw new RangeError(`${what} must be 32 bytes`)
}

/** The static key of a row the peer sent: a row that does not read is no device. */
function rowKey(row: ProvenDevice): Uint8Array {
  let key: Uint8Array | undefined
  try {
    key = fromBase64(row.publicKey)
  } catch {
    key = undefined
  }
  if (key?.length !== 32) throw new ProtocolError('unknown_device')
  return key
}

function noiseSide(self: ChannelSelf, rs: Uint8Array, hello: Uint8Array) {
  return {
    s: self.keyPair,
    rs,
    psk: hkdf(sha256, self.accountKey, undefined, PSK_INFO, 32),
    prologue: concatBytes(NAME, hello.subarray(2, FRAME_HEADER_BYTES - 8)),
  }
}

/** Any failure of a handshake the peer made is the peer's bad frame. */
function handshake<T>(run: () => T): T {
  try {
    return run()
  } catch (e) {
    if (e instanceof ProtocolError) throw new ProtocolError('bad_frame')
    throw e
  }
}

function channelOf(
  self: ChannelSelf,
  peer: ProvenDevice,
  channel: Uint8Array,
  keys: NoiseKeys,
): Channel {
  const id = bytesToHex(channel)
  const mine = idBytes(self.id)
  const theirs = idBytes(peer.id)
  const me = idText(mine)
  const them = idText(theirs)
  let dead = false
  let sent = 0
  let received = 0
  let parts: Uint8Array[] = []
  let partBytes = 0

  const take = (h: FrameHeader, frame: Uint8Array): unknown => {
    if (h.type !== 'data' || h.sender !== them || h.receiver !== me)
      throw new ProtocolError('bad_frame')
    if (h.generation !== self.generation) throw new ProtocolError('generation')
    if (h.counter !== received) throw new ProtocolError('counter')
    const plain = noiseOpen(
      keys.receive,
      h.counter,
      frame.subarray(0, FRAME_HEADER_BYTES),
      frame.subarray(FRAME_HEADER_BYTES),
    )
    const last = plain[0]
    if (last !== 0 && last !== 1) throw new ProtocolError('bad_frame')
    received++
    partBytes += plain.length - 1
    if (partBytes > MAX_MESSAGE_BYTES) throw new ProtocolError('too_large')
    parts.push(plain.subarray(1))
    if (last === 1) return undefined
    const json = concatBytes(...parts)
    parts = []
    partBytes = 0
    try {
      return JSON.parse(decoder.decode(json))
    } catch {
      throw new ProtocolError('bad_frame')
    }
  }

  return {
    id,
    peer,
    get dead() {
      return dead
    },
    seal(message) {
      if (dead) throw new ProtocolError('dead')
      const json = JSON.stringify(message)
      if (json === undefined) throw new RangeError('message must be JSON')
      const bytes = encoder.encode(json)
      if (bytes.length > MAX_MESSAGE_BYTES) throw new ProtocolError('too_large')
      const frames: Uint8Array[] = []
      for (let at = 0; at === 0 || at < bytes.length; at += PART_BYTES) {
        const more = at + PART_BYTES < bytes.length
        const head = header('data', mine, theirs, channel, self.generation, sent + frames.length)
        const body = concatBytes(
          new Uint8Array([more ? 1 : 0]),
          bytes.subarray(at, at + PART_BYTES),
        )
        frames.push(concatBytes(head, noiseSeal(keys.send, sent + frames.length, head, body)))
      }
      sent += frames.length
      return frames
    },
    open(frame) {
      if (dead) throw new ProtocolError('dead')
      try {
        const h = parseFrameHeader(frame)
        if (h.channel !== id) return undefined
        if (h.type === 'reset') throw new ProtocolError('dead')
        return take(h, frame)
      } catch (e) {
        dead = true
        throw e
      }
    },
  }
}

/** An app opens a channel to a machine. ProtocolError('kind_not_allowed') for any other pair of kinds. */
export function openChannel(
  self: ChannelSelf,
  peer: ProvenDevice,
  fixed?: { e: Uint8Array; channel: Uint8Array },
): { hello: Uint8Array; finish(welcome: Uint8Array): Channel } {
  if (self.kind !== 'app' || peer.kind !== 'machine') throw new ProtocolError('kind_not_allowed')
  need32(self.accountKey, 'accountKey')
  needGeneration(self.generation)
  if (fixed && fixed.channel.length !== 8) throw new RangeError('channel must be 8 bytes')
  const rs = rowKey(peer)
  const channel = fixed?.channel ?? randomBytes(8)
  const head = header('hello', idBytes(self.id), idBytes(peer.id), channel, self.generation, 0)
  const side = noiseSide(self, rs, head)
  const noise = noiseInitiate({ ...side, e: fixed?.e })
  let finished = false
  return {
    hello: concatBytes(head, noise.message),
    finish(welcome) {
      if (finished) throw new ProtocolError('dead')
      finished = true
      const h = parseFrameHeader(welcome)
      if (
        h.type !== 'welcome' ||
        h.sender !== idText(idBytes(peer.id)) ||
        h.receiver !== idText(idBytes(self.id)) ||
        h.channel !== bytesToHex(channel) ||
        h.generation !== self.generation ||
        welcome.length !== FRAME_HEADER_BYTES + HANDSHAKE_BYTES
      )
        throw new ProtocolError('bad_frame')
      const keys = handshake(() => noise.finish(welcome.subarray(FRAME_HEADER_BYTES)))
      return channelOf(self, peer, channel, keys)
    },
  }
}

/**
 * A machine answers a hello. `devices` are its verified rows; the sender must be one of them and
 * of kind `app`. ProtocolError('unknown_device' | 'kind_not_allowed' | 'generation' | 'bad_frame').
 */
export function acceptChannel(
  self: ChannelSelf,
  hello: Uint8Array,
  devices: readonly ProvenDevice[],
  fixed?: { e: Uint8Array },
): { welcome: Uint8Array; channel: Channel } {
  need32(self.accountKey, 'accountKey')
  needGeneration(self.generation)
  const h = parseFrameHeader(hello)
  if (
    h.type !== 'hello' ||
    hello.length !== FRAME_HEADER_BYTES + HANDSHAKE_BYTES ||
    h.receiver !== idText(idBytes(self.id))
  )
    throw new ProtocolError('bad_frame')
  if (h.generation !== self.generation) throw new ProtocolError('generation')
  const row = devices.find((d) => idText(idBytes(d.id)) === h.sender)
  if (!row) throw new ProtocolError('unknown_device')
  if (row.generation !== self.generation) throw new ProtocolError('generation')
  if (self.kind !== 'machine' || row.kind !== 'app') throw new ProtocolError('kind_not_allowed')
  const rs = rowKey(row)
  const keys = handshake(() =>
    noiseRespond({
      ...noiseSide(self, rs, hello),
      e: fixed?.e,
      message: hello.subarray(FRAME_HEADER_BYTES),
    }),
  )
  const channel = hello.slice(34, 42)
  const welcome = concatBytes(
    header('welcome', idBytes(self.id), idBytes(row.id), channel, self.generation, 0),
    keys.reply,
  )
  return { welcome, channel: channelOf(self, row, channel, keys) }
}
