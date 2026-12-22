import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { describe, expect, it } from 'vitest'
import { idBytes, newId, toBase64, u32 } from '../../src/machines/bytes.js'
import {
  acceptChannel,
  FRAME_HEADER_BYTES,
  MAX_FRAME_BYTES,
  MAX_MESSAGE_BYTES,
  openChannel,
  parseFrameHeader,
  resetFrame,
  resetReason,
} from '../../src/machines/frames.js'
import {
  type DeviceCard,
  type DeviceKind,
  newAccountKey,
  newKeyPair,
  type ProvenDevice,
  proveDevice,
} from '../../src/machines/keys.js'
import { noiseInitiate, noiseSeal } from '../../src/machines/noise.js'

const code = (c: string) => expect.objectContaining({ code: c })
const KEY = newAccountKey()
const GENERATION = 2

const dev = (kind: DeviceKind, name: string) => {
  const keyPair = newKeyPair()
  const card: DeviceCard = {
    id: newId(),
    kind,
    name,
    system: 'macos',
    publicKey: toBase64(keyPair.publicKey),
  }
  const row: ProvenDevice = {
    ...card,
    proof: proveDevice(KEY, GENERATION, card),
    generation: GENERATION,
  }
  return {
    id: card.id,
    kind,
    keyPair,
    row,
    self: { id: card.id, kind, keyPair, accountKey: KEY, generation: GENERATION },
  }
}

const phone = dev('app', 'Phone')
const tablet = dev('app', 'Tablet')
const mac = dev('machine', 'Mac')
const server2 = dev('machine', 'Server')
const laptop = dev('machine', 'Laptop')
const devices = [phone.row, tablet.row, server2.row, laptop.row]

function connect(app = phone, machine = mac) {
  const opened = openChannel(app.self, machine.row)
  const accepted = acceptChannel(machine.self, opened.hello, devices)
  return {
    hello: opened.hello,
    welcome: accepted.welcome,
    channelApp: opened.finish(accepted.welcome),
    channelMac: accepted.channel,
  }
}

const flip = (frame: Uint8Array, at: number) => {
  const copy = frame.slice()
  copy[at] = (copy[at] ?? 0) ^ 1
  return copy
}

/** A sender that frames by hand, as a hostile or different implementation would. */
function byHand(from: ReturnType<typeof dev>, to: ReturnType<typeof dev>) {
  const channel = new Uint8Array(8).fill(7)
  const header = (type: number, counter: number) => {
    const c = new Uint8Array(8)
    new DataView(c.buffer).setBigUint64(0, BigInt(counter))
    return concatBytes(
      new Uint8Array([1, type]),
      idBytes(from.id),
      idBytes(to.id),
      channel,
      u32(GENERATION),
      c,
    )
  }
  const hello0 = header(1, 0)
  const noise = noiseInitiate({
    s: from.keyPair,
    rs: to.keyPair.publicKey,
    psk: hkdf(sha256, KEY, undefined, utf8ToBytes('polytrope-machines/1 channel'), 32),
    prologue: concatBytes(utf8ToBytes('polytrope-machines/1'), hello0.subarray(2, 46)),
  })
  return {
    hello: concatBytes(hello0, noise.message),
    finish: (welcome: Uint8Array) => {
      const keys = noise.finish(welcome.subarray(FRAME_HEADER_BYTES))
      return (counter: number, part: Uint8Array) => {
        const h = header(3, counter)
        return concatBytes(h, noiseSeal(keys.send, counter, h, part))
      }
    },
  }
}

const part = (flag: number, body: string) => concatBytes(new Uint8Array([flag]), utf8ToBytes(body))

describe('channels', () => {
  it('an app and a machine open a channel and pass messages both ways', () => {
    const { channelApp, channelMac } = connect()
    const frames = channelApp.seal({ type: 'machine.read', id: '1', protocol: 1 })
    expect(frames).toHaveLength(1)
    expect(parseFrameHeader(frames[0] as Uint8Array)).toMatchObject({
      type: 'data',
      sender: phone.id,
      receiver: mac.id,
      generation: 2,
      counter: 0,
      channel: channelApp.id,
    })
    expect(channelMac.open(frames[0] as Uint8Array)).toEqual({
      type: 'machine.read',
      id: '1',
      protocol: 1,
    })
    expect(channelApp.open(channelMac.seal({ type: 'ok', re: '1' })[0] as Uint8Array)).toEqual({
      type: 'ok',
      re: '1',
    })
    expect(channelApp.peer).toEqual(mac.row)
    expect(channelMac.peer).toEqual(phone.row)
    expect(channelApp.id).toMatch(/^[0-9a-f]{16}$/)
  })

  it('a hello is 102 bytes and carries nothing', () => {
    const { hello, welcome } = connect()
    expect(hello).toHaveLength(FRAME_HEADER_BYTES + 48)
    expect(hello).toHaveLength(102)
    expect(welcome).toHaveLength(102)
    expect(parseFrameHeader(hello)).toMatchObject({ type: 'hello', counter: 0, generation: 2 })
    expect(parseFrameHeader(welcome)).toMatchObject({
      type: 'welcome',
      sender: mac.id,
      receiver: phone.id,
      counter: 0,
    })
  })

  it('every connection has its own keys, under fixed ephemeral keys too', () => {
    const e = new Uint8Array(32).fill(9)
    const channel = new Uint8Array(8).fill(3)
    const a = openChannel(phone.self, mac.row, { e, channel })
    const b = openChannel(phone.self, mac.row, { e, channel })
    expect(a.hello).toEqual(b.hello)
    expect(a.hello.subarray(34, 42)).toEqual(channel)
    const x = acceptChannel(mac.self, a.hello, devices, { e })
    const y = acceptChannel(mac.self, b.hello, devices, { e })
    expect(x.welcome).toEqual(y.welcome)
    const frame = a.finish(x.welcome).seal({ n: 1 })[0] as Uint8Array
    expect(y.channel.open(frame)).toEqual({ n: 1 })
    expect(connect().hello).not.toEqual(connect().hello)
  })

  it('a replayed frame, a skipped frame and a frame out of order each kill the channel', () => {
    let c = connect()
    const [f0] = c.channelApp.seal({ n: 0 }) as [Uint8Array]
    expect(c.channelMac.open(f0)).toEqual({ n: 0 })
    expect(() => c.channelMac.open(f0)).toThrowError(code('counter'))
    expect(c.channelMac.dead).toBe(true)
    expect(() => c.channelMac.seal({})).toThrowError(code('dead'))
    expect(() => c.channelMac.open(f0)).toThrowError(code('dead'))

    c = connect()
    c.channelApp.seal({ n: 0 })
    const [f1] = c.channelApp.seal({ n: 1 }) as [Uint8Array]
    expect(() => c.channelMac.open(f1)).toThrowError(code('counter'))
    expect(c.channelMac.dead).toBe(true)

    c = connect()
    const [g0] = c.channelApp.seal({ n: 0 }) as [Uint8Array]
    const [g1] = c.channelApp.seal({ n: 1 }) as [Uint8Array]
    expect(() => c.channelMac.open(g1)).toThrowError(code('counter'))
    expect(() => c.channelMac.open(g0)).toThrowError(code('dead'))
  })

  it('a frame the relay refused and took later still opens; the same frame twice does not', () => {
    const { channelApp, channelMac } = connect()
    const [f0] = channelApp.seal({ n: 0 }) as [Uint8Array]
    const [f1] = channelApp.seal({ n: 1 }) as [Uint8Array]
    expect(channelMac.open(f0)).toEqual({ n: 0 })
    expect(channelMac.open(f1)).toEqual({ n: 1 })
    expect(() => channelMac.open(f1)).toThrowError(code('counter'))
    expect(channelMac.dead).toBe(true)
  })

  it('a frame recorded on an earlier channel does not open on the next one', () => {
    const old = connect()
    const [recorded] = old.channelApp.seal({ n: 0 }) as [Uint8Array]
    const next = connect()
    expect(next.channelMac.open(recorded)).toBeUndefined()
    expect(next.channelMac.dead).toBe(false)
    const rewritten = recorded.slice()
    rewritten.set(fromHex(next.channelMac.id), 34)
    expect(() => next.channelMac.open(rewritten)).toThrowError(code('bad_box'))
    expect(next.channelMac.dead).toBe(true)
  })

  it('a changed header or body does not open', () => {
    for (const at of [2, 18, 45, 53, FRAME_HEADER_BYTES + 3]) {
      const { channelApp, channelMac } = connect()
      const [frame] = channelApp.seal({ n: 0 }) as [Uint8Array]
      expect(() => channelMac.open(flip(frame, at))).toThrow()
      expect(channelMac.dead).toBe(true)
    }
    const c = connect()
    const [frame] = c.channelApp.seal({ n: 0 }) as [Uint8Array]
    expect(() => c.channelMac.open(flip(frame, 0))).toThrowError(code('bad_frame'))
    const d = connect()
    const [other] = d.channelApp.seal({ n: 0 }) as [Uint8Array]
    expect(() => d.channelMac.open(flip(other, 49))).toThrowError(code('counter'))
  })

  it('a frame with a wrong sender, receiver or generation is refused under its own code', () => {
    // sender and receiver are bytes 2.. and 18..: the checks come before any key work
    const mk = () => {
      const c = connect()
      return { ...c, frame: c.channelApp.seal({ n: 0 })[0] as Uint8Array }
    }
    let c = mk()
    c.frame.set(idBytes(tablet.id), 2)
    expect(() => c.channelMac.open(c.frame)).toThrowError(code('bad_frame'))
    c = mk()
    c.frame.set(idBytes(tablet.id), 18)
    expect(() => c.channelMac.open(c.frame)).toThrowError(code('bad_frame'))
    c = mk()
    c.frame.set(u32(3), 42)
    expect(() => c.channelMac.open(c.frame)).toThrowError(code('generation'))
  })

  it('only an app may command a machine', () => {
    expect(() => openChannel(mac.self, server2.row)).toThrowError(code('kind_not_allowed'))
    expect(() => openChannel(phone.self, tablet.row)).toThrowError(code('kind_not_allowed'))
    expect(() => openChannel(phone.self, tablet.row)).toThrowError(code('kind_not_allowed'))
    // keys taken from one machine cannot drive another: a hello server2 builds by hand toward mac
    expect(() => acceptChannel(mac.self, byHand(server2, mac).hello, devices)).toThrowError(
      code('kind_not_allowed'),
    )
    // and a machine's own self is no app to a machine
    expect(() => acceptChannel(phone.self, byHand(tablet, phone).hello, devices)).toThrowError(
      code('kind_not_allowed'),
    )
  })

  it('a hello from a device with no proven row, from another account, or under an older generation is refused', () => {
    const stranger = dev('app', 'Stranger')
    expect(() =>
      acceptChannel(mac.self, openChannel(stranger.self, mac.row).hello, devices),
    ).toThrowError(code('unknown_device'))
    const older = { ...phone.self, generation: 1 }
    const hello = openChannel(older, { ...mac.row, generation: 1 }).hello
    expect(() => acceptChannel(mac.self, hello, devices)).toThrowError(code('generation'))
    const other = { ...phone.self, accountKey: newAccountKey() }
    expect(() => acceptChannel(mac.self, openChannel(other, mac.row).hello, devices)).toThrowError(
      code('bad_frame'),
    )
    // a row of an older generation in the list is no proof either
    const stale = [{ ...phone.row, generation: 1 }]
    expect(() =>
      acceptChannel(mac.self, openChannel(phone.self, mac.row).hello, stale),
    ).toThrowError(code('generation'))
  })

  it('a hello meant for another device, or of the wrong shape, is refused', () => {
    const hello = openChannel(phone.self, mac.row).hello
    expect(() => acceptChannel(laptop.self, hello, devices)).toThrowError(code('bad_frame'))
    expect(() => acceptChannel(mac.self, hello.subarray(0, 101), devices)).toThrowError(
      code('bad_frame'),
    )
    expect(() =>
      acceptChannel(mac.self, concatBytes(hello, new Uint8Array(1)), devices),
    ).toThrowError(code('bad_frame'))
    const data = connect().channelApp.seal({ n: 0 })[0] as Uint8Array
    expect(() => acceptChannel(mac.self, data, devices)).toThrowError(code('bad_frame'))
    expect(() => acceptChannel(mac.self, flip(hello, 60), devices)).toThrowError(code('bad_frame'))
  })

  it('a machine answers only the device the hello names', () => {
    const hello = openChannel(tablet.self, mac.row).hello
    const forged = hello.slice()
    forged.set(idBytes(phone.id), 2)
    expect(() => acceptChannel(mac.self, forged, devices)).toThrowError(code('bad_frame'))
  })

  it('an app takes a welcome only from the machine it addressed, for its own hello', () => {
    const opened = openChannel(phone.self, mac.row)
    const accepted = acceptChannel(mac.self, opened.hello, devices)
    expect(() => opened.finish(flip(accepted.welcome, 10))).toThrowError(code('bad_frame'))
    const other = openChannel(phone.self, mac.row)
    expect(() => other.finish(accepted.welcome)).toThrowError(code('bad_frame'))
    const again = openChannel(phone.self, mac.row)
    const reply = acceptChannel(mac.self, again.hello, devices).welcome
    expect(() => again.finish(flip(reply, FRAME_HEADER_BYTES + 5))).toThrowError(code('bad_frame'))
    expect(() => again.finish(reply)).toThrowError(code('dead'))
    expect(() => openChannel(phone.self, mac.row).finish(reply.subarray(0, 60))).toThrowError(
      code('bad_frame'),
    )
  })

  it('an app takes data only from the machine it addressed', () => {
    const withMac = connect(phone, mac)
    const withServer = connect(phone, server2)
    const frame = withServer.channelMac.seal({ n: 0 })[0] as Uint8Array
    expect(withMac.channelApp.open(frame)).toBeUndefined()
    expect(withMac.channelApp.dead).toBe(false)
    expect(withServer.channelApp.open(frame)).toEqual({ n: 0 })
  })

  it('a peer row with an unreadable key is no device', () => {
    expect(() => openChannel(phone.self, { ...mac.row, publicKey: '!!!!' })).toThrowError(
      code('unknown_device'),
    )
    expect(() =>
      openChannel(phone.self, { ...mac.row, publicKey: toBase64(new Uint8Array(5)) }),
    ).toThrowError(code('unknown_device'))
  })

  it('a caller that passes a bad key, generation or channel gets a RangeError', () => {
    expect(() => openChannel({ ...phone.self, accountKey: new Uint8Array(5) }, mac.row)).toThrow(
      RangeError,
    )
    expect(() => openChannel({ ...phone.self, generation: -1 }, mac.row)).toThrow(RangeError)
    expect(() => openChannel({ ...phone.self, generation: 2 ** 32 }, mac.row)).toThrow(RangeError)
    expect(() => openChannel({ ...phone.self, generation: 1.5 }, mac.row)).toThrow(RangeError)
    expect(() =>
      openChannel(phone.self, mac.row, { e: new Uint8Array(32), channel: new Uint8Array(3) }),
    ).toThrow(RangeError)
    expect(() => connect().channelApp.seal(undefined)).toThrow(RangeError)
  })

  it('a message of 4 MiB arrives whole and one byte more is refused', () => {
    const { channelApp, channelMac } = connect()
    const text = 'x'.repeat(MAX_MESSAGE_BYTES - 8)
    const frames = channelApp.seal({ t: text })
    expect(frames).toHaveLength(Math.ceil(MAX_MESSAGE_BYTES / 65_465))
    expect(Math.max(...frames.map((f) => f.length))).toBe(MAX_FRAME_BYTES)
    for (const f of frames.slice(0, -1)) expect(channelMac.open(f)).toBeUndefined()
    const got = channelMac.open(frames[frames.length - 1] as Uint8Array)
    expect((got as { t: string }).t).toHaveLength(text.length)
    expect(() => channelApp.seal({ t: `${text}x` })).toThrowError(code('too_large'))
    expect(channelApp.dead).toBe(false)
  })

  it('an empty object and a string of every UTF-16 unit kind survive', () => {
    const { channelApp, channelMac } = connect()
    expect(channelMac.open(channelApp.seal({})[0] as Uint8Array)).toEqual({})
    const t = 'a\u0000é📱'
    expect(channelMac.open(channelApp.seal({ t })[0] as Uint8Array)).toEqual({ t })
  })

  it('a peer that sends more than 4 MiB in parts, an unknown flag or something that is not JSON is refused', () => {
    const run = () => {
      const hand = byHand(phone, mac)
      const accepted = acceptChannel(mac.self, hand.hello, devices)
      const frame = hand.finish(accepted.welcome)
      return { accepted, frame }
    }
    const big = concatBytes(new Uint8Array([1]), new Uint8Array(65_465))
    let r = run()
    let n = 0
    const feed = () => {
      for (let i = 0; i < 70; i++) r.accepted.channel.open(r.frame(n++, big))
    }
    expect(feed).toThrowError(code('too_large'))
    expect(r.accepted.channel.dead).toBe(true)

    r = run()
    expect(() => r.accepted.channel.open(r.frame(0, part(2, '{}')))).toThrowError(code('bad_frame'))
    r = run()
    expect(() => r.accepted.channel.open(r.frame(0, part(0, '{nope')))).toThrowError(
      code('bad_frame'),
    )
    r = run()
    expect(() => r.accepted.channel.open(r.frame(0, new Uint8Array(0)))).toThrowError(
      code('bad_frame'),
    )
    r = run()
    expect(() =>
      r.accepted.channel.open(r.frame(0, concatBytes(new Uint8Array([0]), new Uint8Array([0xff])))),
    ).toThrowError(code('bad_frame'))
    // the honest way through the same hand-made sender works
    r = run()
    expect(r.accepted.channel.open(r.frame(0, part(1, '{"a":')))).toBeUndefined()
    expect(r.accepted.channel.open(r.frame(1, part(0, '1}')))).toEqual({ a: 1 })
  })
})

const fromHex = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (b) => Number.parseInt(b, 16))

describe('frame headers and resets', () => {
  it('parseFrameHeader refuses a short frame, another version and an unknown type', () => {
    const frame = connect().hello
    expect(() => parseFrameHeader(frame.subarray(0, 53))).toThrowError(code('bad_frame'))
    expect(() => parseFrameHeader(new Uint8Array(MAX_FRAME_BYTES + 1))).toThrowError(
      code('bad_frame'),
    )
    expect(() => parseFrameHeader(flip(frame, 0))).toThrowError(code('bad_frame'))
    for (const type of [0, 5, 255]) {
      const copy = frame.slice()
      copy[1] = type
      expect(() => parseFrameHeader(copy)).toThrowError(code('bad_frame'))
    }
    const counted = frame.slice()
    counted[53] = 1
    expect(() => parseFrameHeader(counted)).toThrowError(code('bad_frame'))
    const huge = connect().channelApp.seal({})[0] as Uint8Array
    const big = huge.slice()
    big.fill(255, 46, 54)
    expect(() => parseFrameHeader(big)).toThrowError(code('bad_frame'))
  })

  it('a reset names its reason and no channel opens it', () => {
    const { channelApp } = connect()
    const reset = resetFrame({
      sender: mac.id,
      receiver: phone.id,
      channel: channelApp.id,
      generation: 2,
      reason: 'generation',
    })
    expect(resetReason(reset)).toBe('generation')
    expect(parseFrameHeader(reset)).toMatchObject({
      type: 'reset',
      counter: 0,
      channel: channelApp.id,
    })
    for (const reason of ['no_channel', 'refused'] as const)
      expect(
        resetReason(
          resetFrame({
            sender: mac.id,
            receiver: phone.id,
            channel: channelApp.id,
            generation: 2,
            reason,
          }),
        ),
      ).toBe(reason)
    expect(() => channelApp.open(reset)).toThrowError(code('dead'))
    expect(channelApp.dead).toBe(true)
    expect(() => channelApp.seal({})).toThrowError(code('dead'))
  })

  it('resetReason refuses what is not a reset, and a reset of another shape', () => {
    expect(() => resetReason(connect().hello)).toThrowError(code('bad_frame'))
    const reset = resetFrame({
      sender: mac.id,
      receiver: phone.id,
      channel: 'a'.repeat(16),
      generation: 2,
      reason: 'refused',
    })
    expect(() => resetReason(reset.subarray(0, FRAME_HEADER_BYTES))).toThrowError(code('bad_frame'))
    expect(() => resetReason(concatBytes(reset, new Uint8Array(1)))).toThrowError(code('bad_frame'))
    const odd = reset.slice()
    odd[FRAME_HEADER_BYTES] = 9
    expect(() => resetReason(odd)).toThrowError(code('bad_frame'))
    expect(() =>
      resetFrame({
        sender: mac.id,
        receiver: phone.id,
        channel: 'xyz',
        generation: 2,
        reason: 'refused',
      }),
    ).toThrow(RangeError)
  })
})
