import { sha256 } from '@noble/hashes/sha2.js'
import { describe, expect, it } from 'vitest'
import { fromBase64, newId, toBase64 } from '../../src/machines/bytes.js'
import {
  claimHash,
  claimSecret,
  type DeviceCard,
  type DeviceKind,
  newAccountKey,
  newKeyPair,
  openBox,
  openLetter,
  type ProvenDevice,
  proveDevice,
  rekey,
  sealBox,
  sealLetter,
  verifyDevices,
} from '../../src/machines/keys.js'

const code = (c: string) => expect.objectContaining({ code: c })

const device = (kind: DeviceKind, name: string, keyPair = newKeyPair()) => ({
  id: newId(),
  keyPair,
  card: {
    kind,
    name,
    system: 'macos' as const,
    publicKey: toBase64(keyPair.publicKey),
  },
})

const proven = (
  key: Uint8Array,
  generation: number,
  d: ReturnType<typeof device>,
): ProvenDevice => {
  const card: DeviceCard = { id: d.id, ...d.card }
  return { ...card, proof: proveDevice(key, generation, card), generation }
}

describe('proofs', () => {
  it('a row proves under its key and generation, and under nothing else', () => {
    const key = newAccountKey()
    const row = proven(key, 1, device('machine', 'Home Mac mini'))
    expect(verifyDevices(key, 1, [row])).toEqual([row])
    const forgeries: ProvenDevice[] = [
      { ...row, name: 'Work laptop' },
      { ...row, kind: 'app' },
      { ...row, id: newId() },
      { ...row, system: 'linux' },
      { ...row, publicKey: toBase64(newKeyPair().publicKey) },
      { ...row, proof: toBase64(new Uint8Array(32)) },
      { ...row, proof: 'x' },
    ]
    for (const forged of forgeries) expect(verifyDevices(key, 1, [forged])).toEqual([])
    expect(verifyDevices(key, 2, [row])).toEqual([])
    expect(verifyDevices(key, 2, [{ ...row, generation: 2 }])).toEqual([])
    expect(verifyDevices(newAccountKey(), 1, [row])).toEqual([])
  })

  it('drops only the rows that fail', () => {
    const key = newAccountKey()
    const good = proven(key, 1, device('app', 'Phone'))
    const bad = { ...proven(key, 1, device('app', 'Tablet')), name: 'Other' }
    expect(verifyDevices(key, 1, [bad, good])).toEqual([good])
  })

  it('a name with an emoji and a combining mark proves after a round trip through JSON', () => {
    const key = newAccountKey()
    const row = JSON.parse(JSON.stringify(proven(key, 3, device('app', 'Aná \u{1F4F1}'))))
    expect(verifyDevices(key, 3, [row])).toHaveLength(1)
  })

  it('refuses an account key that is not 32 bytes', () => {
    const row = proven(newAccountKey(), 1, device('app', 'Phone'))
    expect(() => proveDevice(new Uint8Array(31), 1, row)).toThrow(RangeError)
    expect(() => verifyDevices(new Uint8Array(33), 1, [row])).toThrow(RangeError)
  })
})

describe('boxes', () => {
  const key = newAccountKey()
  const aad = new Uint8Array([1, 2, 3])
  const text = new Uint8Array([9, 8, 7, 6])

  it('a box opens with its key and aad only', () => {
    const box = sealBox(key, aad, text)
    expect(box.length).toBe(24 + text.length + 16)
    expect(openBox(key, aad, box)).toEqual(text)
    expect(() => openBox(newAccountKey(), aad, box)).toThrowError(code('bad_box'))
    expect(() => openBox(key, new Uint8Array([1, 2, 4]), box)).toThrowError(code('bad_box'))
    const flipped = box.slice()
    flipped[30] = (flipped[30] ?? 0) ^ 1
    expect(() => openBox(key, aad, flipped)).toThrowError(code('bad_box'))
    expect(() => openBox(key, aad, new Uint8Array(10))).toThrowError(code('bad_box'))
  })

  it('two boxes of one text differ, and a key that is not 32 bytes is refused', () => {
    expect(sealBox(key, aad, text)).not.toEqual(sealBox(key, aad, text))
    expect(() => sealBox(new Uint8Array(16), aad, text)).toThrow(RangeError)
    expect(() => openBox(new Uint8Array(16), aad, sealBox(key, aad, text))).toThrow(RangeError)
  })
})

describe('key changes', () => {
  const setup = () => {
    const k1 = newAccountKey()
    const phone = device('app', 'Phone')
    const mac = device('machine', 'Home Mac mini')
    const laptop = device('machine', 'Work laptop')
    const raw = [phone, mac, laptop]
    const devices = raw.map((d) => proven(k1, 1, d))
    return { k1, phone, mac, laptop, raw, devices }
  }

  it('rekey proves every device again and leaves each other device a letter only it can open', () => {
    const { k1, phone, mac, laptop, devices } = setup()
    const next = rekey({ self: phone, accountKey: k1, generation: 1, devices })
    expect(Object.keys(next).sort()).toEqual(['accountKey', 'request'])
    expect(Object.keys(next.request).sort()).toEqual(['generation', 'letters', 'proofs'])
    expect(next.request.generation).toBe(2)
    expect(next.request.proofs.map((p) => p.id).sort()).toEqual(devices.map((d) => d.id).sort())
    expect(next.request.letters.map((l) => l.to).sort()).toEqual([mac.id, laptop.id].sort())
    const rows = devices.map((d) => ({
      ...d,
      generation: 2,
      proof: next.request.proofs.find((p) => p.id === d.id)?.proof ?? '',
    }))
    expect(verifyDevices(next.accountKey, 2, rows)).toEqual(rows)
    const sealed = next.request.letters.find((l) => l.to === mac.id)?.sealed ?? ''
    const letter = {
      generation: 2,
      fromId: phone.id,
      fromPublicKey: toBase64(phone.keyPair.publicKey),
      sealed,
    }
    expect(openLetter({ letter, self: mac, accountKey: k1 })).toEqual(next.accountKey)
    expect(() => openLetter({ letter, self: laptop, accountKey: k1 })).toThrowError(
      code('bad_letter'),
    )
    expect(() => openLetter({ letter, self: mac, accountKey: newAccountKey() })).toThrowError(
      code('bad_letter'),
    )
    const other = toBase64(newKeyPair().publicKey)
    expect(() =>
      openLetter({ letter: { ...letter, fromPublicKey: other }, self: mac, accountKey: k1 }),
    ).toThrowError(code('bad_letter'))
    expect(() =>
      openLetter({ letter: { ...letter, generation: 3 }, self: mac, accountKey: k1 }),
    ).toThrowError(code('bad_letter'))
    expect(() =>
      openLetter({ letter: { ...letter, fromId: laptop.id }, self: mac, accountKey: k1 }),
    ).toThrowError(code('bad_letter'))
    expect(() =>
      openLetter({ letter: { ...letter, fromPublicKey: 'x' }, self: mac, accountKey: k1 }),
    ).toThrowError(code('bad_letter'))
    expect(() =>
      openLetter({ letter: { ...letter, sealed: 'x' }, self: mac, accountKey: k1 }),
    ).toThrowError(code('bad_letter'))
  })

  it('a device that was off through two key changes reads both letters in order, the second written by a device it never saw', () => {
    const { k1, phone, mac, raw, devices } = setup()
    const first = rekey({ self: phone, accountKey: k1, generation: 1, devices })
    const k2 = first.accountKey
    const tablet = device('app', 'Tablet')
    const rows2 = [...raw, tablet].map((d) => proven(k2, 2, d))
    const second = rekey({ self: tablet, accountKey: k2, generation: 2, devices: rows2 })
    const letterTo = (from: typeof phone, generation: number, r: typeof first) => ({
      generation,
      fromId: from.id,
      fromPublicKey: toBase64(from.keyPair.publicKey),
      sealed: r.request.letters.find((l) => l.to === mac.id)?.sealed ?? '',
    })
    const got2 = openLetter({ letter: letterTo(phone, 2, first), self: mac, accountKey: k1 })
    expect(got2).toEqual(k2)
    const got3 = openLetter({ letter: letterTo(tablet, 3, second), self: mac, accountKey: got2 })
    expect(got3).toEqual(second.accountKey)
    expect(() =>
      openLetter({ letter: letterTo(tablet, 3, second), self: mac, accountKey: k1 }),
    ).toThrowError(code('bad_letter'))
  })

  it('rekey refuses a list without the caller', () => {
    const { k1, phone, devices } = setup()
    expect(() =>
      rekey({
        self: phone,
        accountKey: k1,
        generation: 1,
        devices: devices.filter((d) => d.id !== phone.id),
      }),
    ).toThrowError(code('unknown_device'))
  })

  it('a letter to a device with a bad public key is refused, and keys of the wrong size too', () => {
    const { k1, phone, mac } = setup()
    const o = {
      from: phone,
      to: { id: mac.id, publicKey: toBase64(mac.keyPair.publicKey) },
      oldAccountKey: k1,
      newAccountKey: newAccountKey(),
      generation: 2,
    }
    expect(() => sealLetter({ ...o, to: { id: mac.id, publicKey: 'x' } })).toThrowError(
      code('bad_base64'),
    )
    expect(() =>
      sealLetter({ ...o, to: { id: mac.id, publicKey: toBase64(new Uint8Array(32)) } }),
    ).toThrowError(code('bad_point'))
    expect(() => sealLetter({ ...o, oldAccountKey: new Uint8Array(5) })).toThrow(RangeError)
    expect(() => sealLetter({ ...o, newAccountKey: new Uint8Array(5) })).toThrow(RangeError)
    expect(typeof sealLetter(o)).toBe('string')
  })
})

describe('claims', () => {
  it("a claim secret is the device's own, and its hash is what the server keeps", () => {
    const pair = newKeyPair()
    expect(fromBase64(claimSecret(pair))).toHaveLength(32)
    expect(claimSecret(pair)).toBe(claimSecret(pair))
    expect(claimHash(pair)).toBe(toBase64(sha256(fromBase64(claimSecret(pair)))))
    expect(claimSecret(newKeyPair())).not.toBe(claimSecret(pair))
    expect(claimSecret(pair)).not.toBe(toBase64(pair.secretKey))
  })

  it('a key pair is 32 and 32 bytes, and a secret of another size is refused', () => {
    const pair = newKeyPair()
    expect(pair.secretKey).toHaveLength(32)
    expect(pair.publicKey).toHaveLength(32)
    expect(() => claimSecret({ ...pair, secretKey: new Uint8Array(31) })).toThrow(RangeError)
  })
})
