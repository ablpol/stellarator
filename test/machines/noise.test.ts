import { x25519 } from '@noble/curves/ed25519.js'
import { bytesToHex, hexToBytes as hex } from '@noble/hashes/utils.js'
import { describe, expect, it } from 'vitest'
import { ProtocolError } from '../../src/machines/bytes.js'
import {
  type KeyPair,
  noiseInitiate,
  noiseOpen,
  noiseRespond,
  noiseSeal,
} from '../../src/machines/noise.js'

// cacophony vectors/cacophony.txt, "Noise_KKpsk0_25519_ChaChaPoly_SHA256"
const v = {
  prologue: '4a6f686e2047616c74',
  psk: '54686973206973206d7920417573747269616e20706572737065637469766521',
  initS: 'e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1',
  initE: '893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a',
  respS: '4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893',
  respE: 'bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b',
  hash: '32afcdbb63cf90f25409090bc11f7546c534dfb03f37c1626a0cf758881e746f',
  messages: [
    [
      '4c756477696720766f6e204d69736573',
      'ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c794423f19812300a6051f02195db0722909fc920796814cfc886ab3a8083c66a5961',
    ],
    [
      '4d757272617920526f746862617264',
      '95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f14480884320acfe866b4ede922f007d89dbf507216d6aa8646c7fba098da374b1784d4b',
    ],
    ['462e20412e20486179656b', 'd213fdd768eeef05ee236c6d2983b2029bb472567a5831f4ff592c'],
    ['4361726c204d656e676572', 'facf98016edcfc2566b16866935329b4da833dcd3bbb4173cf638e'],
  ],
} as const

function pair(secretHex: string): KeyPair {
  const secretKey = hex(secretHex)
  return { secretKey, publicKey: x25519.getPublicKey(secretKey) }
}

const none = new Uint8Array(0)
const initS = pair(v.initS)
const respS = pair(v.respS)
const side = (over: Record<string, unknown> = {}) => ({
  psk: hex(v.psk),
  prologue: hex(v.prologue),
  ...over,
})
const first = (i: 0 | 1 | 2 | 3) => v.messages[i][0]
const second = (i: 0 | 1 | 2 | 3) => v.messages[i][1]

function initiate(over: Record<string, unknown> = {}, payload = hex(first(0))) {
  return noiseInitiate({
    s: initS,
    rs: respS.publicKey,
    ...side(),
    e: hex(v.initE),
    payload,
    ...over,
  })
}
function respond(message: Uint8Array, over: Record<string, unknown> = {}) {
  return noiseRespond({
    s: respS,
    rs: initS.publicKey,
    ...side(),
    e: hex(v.respE),
    message,
    payload: hex(first(1)),
    ...over,
  })
}
const codeOf = (fn: () => unknown) => {
  try {
    fn()
  } catch (e) {
    return e instanceof ProtocolError ? e.code : `not a ProtocolError: ${e}`
  }
  return 'did not throw'
}

describe('noise KKpsk0', () => {
  it('matches the published vector: both handshake messages, the hash, one transport message each way', () => {
    const init = initiate()
    expect(bytesToHex(init.message)).toBe(second(0))
    const resp = respond(init.message)
    expect(bytesToHex(resp.reply)).toBe(second(1))
    expect(bytesToHex(resp.payload)).toBe(first(0))
    const keys = init.finish(resp.reply)
    expect(bytesToHex(keys.payload)).toBe(first(1))
    expect(bytesToHex(keys.hash)).toBe(v.hash)
    expect(bytesToHex(resp.hash)).toBe(v.hash)
    expect(bytesToHex(noiseSeal(keys.send, 0, none, hex(first(2))))).toBe(second(2))
    expect(bytesToHex(noiseSeal(resp.send, 0, none, hex(first(3))))).toBe(second(3))
    expect(bytesToHex(noiseOpen(resp.receive, 0, none, hex(second(2))))).toBe(first(2))
    expect(bytesToHex(noiseOpen(keys.receive, 0, none, hex(second(3))))).toBe(first(3))
  })

  it('does not open with another psk, another static key, another prologue, or a changed byte', () => {
    const msg = initiate().message
    const other = pair('11'.repeat(32))
    expect(codeOf(() => respond(msg, { psk: new Uint8Array(32) }))).toBe('bad_box')
    expect(codeOf(() => respond(msg, { rs: other.publicKey }))).toBe('bad_box')
    expect(codeOf(() => respond(msg, { s: other }))).toBe('bad_box')
    expect(codeOf(() => respond(msg, { prologue: hex('00') }))).toBe('bad_box')
    for (const at of [0, 40, msg.length - 1]) {
      const bent = msg.slice()
      bent[at] = (bent[at] ?? 0) ^ 1
      expect(codeOf(() => respond(bent))).toBe('bad_box')
    }
    const init = initiate()
    const reply = respond(init.message).reply
    const bentReply = reply.slice()
    bentReply[40] = (bentReply[40] ?? 0) ^ 1
    expect(codeOf(() => init.finish(bentReply))).toBe('bad_box')
    expect(codeOf(() => initiate({ psk: new Uint8Array(32) }).finish(reply))).toBe('bad_box')
  })

  it('refuses a message too short to hold a key and a tag, and a key that gives no secret', () => {
    const init = initiate()
    expect(codeOf(() => respond(new Uint8Array(47)))).toBe('bad_frame')
    expect(codeOf(() => init.finish(new Uint8Array(47)))).toBe('bad_frame')
    expect(codeOf(() => respond(new Uint8Array(48)))).toBe('bad_point')
  })

  it('an empty payload makes a 48-byte message each way', () => {
    const init = noiseInitiate({ s: initS, rs: respS.publicKey, ...side() })
    expect(init.message.length).toBe(48)
    const resp = noiseRespond({ s: respS, rs: initS.publicKey, ...side(), message: init.message })
    expect(resp.reply.length).toBe(48)
    expect(resp.payload.length).toBe(0)
    expect(init.finish(resp.reply).payload.length).toBe(0)
  })

  it('makes a fresh ephemeral key when none is given', () => {
    const a = noiseInitiate({ s: initS, rs: respS.publicKey, ...side() })
    const b = noiseInitiate({ s: initS, rs: respS.publicKey, ...side() })
    expect(bytesToHex(a.message)).not.toBe(bytesToHex(b.message))
  })
})

describe('noise transport', () => {
  const key = hex('42'.repeat(32))
  const sealed = noiseSeal(key, 7, hex('aa'), hex('0102'))

  it('opens only with the same key, counter and ad', () => {
    expect(bytesToHex(noiseOpen(key, 7, hex('aa'), sealed))).toBe('0102')
    expect(codeOf(() => noiseOpen(key, 8, hex('aa'), sealed))).toBe('bad_box')
    expect(codeOf(() => noiseOpen(key, 7, hex('ab'), sealed))).toBe('bad_box')
    expect(codeOf(() => noiseOpen(hex('43'.repeat(32)), 7, hex('aa'), sealed))).toBe('bad_box')
    const bent = sealed.slice()
    bent[0] = (bent[0] ?? 0) ^ 1
    expect(codeOf(() => noiseOpen(key, 7, hex('aa'), bent))).toBe('bad_box')
  })

  it('refuses a counter that is not a safe non-negative integer', () => {
    for (const n of [Number.MAX_SAFE_INTEGER + 1, -1, 1.5, Number.NaN]) {
      expect(codeOf(() => noiseSeal(key, n, none, none))).toBe('counter')
      expect(codeOf(() => noiseOpen(key, n, none, sealed))).toBe('counter')
    }
    expect(noiseSeal(key, Number.MAX_SAFE_INTEGER, none, none).length).toBe(16)
  })
})
