import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { describe, expect, it } from 'vitest'
import { cpaceIsk, cpaceShare, generatorString } from '../../src/machines/cpace.js'

// draft-irtf-cfrg-cpace-21, appendix B.3 (ristretto255, SHA-512)
const input = {
  prs: utf8ToBytes('Password'),
  ci: hexToBytes('0b415f696e69746961746f720b425f726573706f6e646572'),
  sid: hexToBytes('7e4b4791d6a8ef019b936c79fb7f2c57'),
}
const ya = hexToBytes('da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08')
const yb = hexToBytes('d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d')
const Ya = 'd6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b9157'
const Yb = '3ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f7258'
const ISK =
  'b69effbf61b51d56401c0f65601abe428de8206feaaf0e32198896dcae7b35cd2b38950a39dfd5d4a79164614c2984f7daa460b588c1e80c3fa2068af7900447'
const ad = { a: utf8ToBytes('ADa'), b: utf8ToBytes('ADb') }

describe('cpace', () => {
  it('B.3.1: the generator string is 170 bytes, 100 of them zero padding', () => {
    const text = bytesToHex(generatorString(input))
    expect(text).toHaveLength(340)
    expect(
      text.startsWith(
        '11435061636552697374726574746f3235350850617373776f726464' + '00'.repeat(100) + '180b41',
      ),
    ).toBe(true)
  })
  it('B.3.2 and B.3.3: each share from its scalar', () => {
    expect(bytesToHex(cpaceShare(input, ya).share)).toBe(Ya)
    expect(bytesToHex(cpaceShare(input, yb).share)).toBe(Yb)
  })
  it('B.3.5: both ends derive the same ISK', () => {
    const legs = {
      sid: input.sid,
      initiator: { share: hexToBytes(Ya), ad: ad.a },
      responder: { share: hexToBytes(Yb), ad: ad.b },
    }
    expect(bytesToHex(cpaceIsk({ ...legs, scalar: ya, self: 'initiator' }))).toBe(ISK)
    expect(bytesToHex(cpaceIsk({ ...legs, scalar: yb, self: 'responder' }))).toBe(ISK)
  })
  it('B.3.11: a share that does not decode, and the neutral element, abort', () => {
    for (const bad of [
      '2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c',
      '00'.repeat(32),
    ]) {
      expect(() =>
        cpaceIsk({
          sid: input.sid,
          scalar: ya,
          self: 'initiator',
          initiator: { share: hexToBytes(Ya), ad: ad.a },
          responder: { share: hexToBytes(bad), ad: ad.b },
        }),
      ).toThrowError(expect.objectContaining({ code: 'bad_point' }))
    }
  })
  it('a fresh scalar is below 2^252; two shares differ', () => {
    const one = cpaceShare(input)
    const two = cpaceShare(input)
    expect(one.scalar).toHaveLength(32)
    expect(one.scalar[31]! >> 4).toBe(0)
    expect(one.scalar.some((b) => b !== 0)).toBe(true)
    expect(bytesToHex(one.share)).not.toBe(bytesToHex(two.share))
  })
})
