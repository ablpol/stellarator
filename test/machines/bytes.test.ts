import { describe, expect, it } from 'vitest'
import { fromBase64, idBytes, idText, lv, newId, toBase64, u32 } from '../../src/machines/bytes.js'

describe('bytes', () => {
  it('A.1.2: lv lengths are LEB128', () => {
    expect([...lv(new Uint8Array(0))]).toEqual([0])
    expect([...lv(new Uint8Array(128)).slice(0, 2)]).toEqual([0x80, 0x01])
    expect([...lv(new Uint8Array([9]), new Uint8Array([8, 7]))]).toEqual([1, 9, 2, 8, 7])
  })
  it('u32 is big-endian', () => {
    expect([...u32(0x01020304)]).toEqual([1, 2, 3, 4])
  })
  it('base64 and ids round-trip, and refuse what is not one', () => {
    for (const n of [0, 1, 2, 3, 32, 65536])
      expect(fromBase64(toBase64(new Uint8Array(n).fill(7)))).toHaveLength(n)
    expect(toBase64(new Uint8Array([1]))).toBe('AQ==')
    expect(() => fromBase64('a*==')).toThrowError(expect.objectContaining({ code: 'bad_base64' }))
    expect(() => fromBase64('AQ')).toThrowError(expect.objectContaining({ code: 'bad_base64' }))
    const id = newId()
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(idText(idBytes(id))).toBe(id)
    expect(() => idBytes('not-an-id')).toThrowError(expect.objectContaining({ code: 'bad_id' }))
  })
})
