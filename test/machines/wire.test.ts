import { describe, expect, it } from 'vitest'
import { MACHINE_COUNT_MAX, wire } from '../../src/machines/index.js'

const ID = '11111111-2222-4333-8444-555555555555'
const KEY32 = `${'A'.repeat(43)}=`
const MAC64 = `${'A'.repeat(86)}==`
const card = { id: ID, kind: 'machine', name: 'Home Mac', system: 'macos', publicKey: KEY32 }

describe('wire', () => {
  it('a request body with a key it does not know is refused, and a response with one is read', () => {
    expect(wire.pairingAnswer.safeParse({ round: 1, yb: KEY32, tb: MAC64, keys: {} }).success).toBe(
      false,
    )
    expect(
      wire.rekey.safeParse({ generation: 2, proofs: [], letters: [], accountKey: KEY32 }).success,
    ).toBe(false)
    expect(wire.pairingShare.safeParse({ round: 2, ya: KEY32, scalar: KEY32 }).success).toBe(false)
    expect(
      wire.pairingBegin.safeParse({
        id: ID,
        device: { id: ID, name: 'Mac', system: 'macos', secretKey: KEY32 },
        ya: KEY32,
        claimHash: KEY32,
      }).success,
    ).toBe(false)
    expect(wire.linkSent.parse({ delivered: true, later: 1 })).toEqual({ delivered: true })
  })

  it('a good body of each request passes', () => {
    const ok = [
      [
        wire.pairingBegin,
        { id: ID, device: { id: ID, name: 'Mac', system: 'macos' }, ya: KEY32, claimHash: KEY32 },
      ],
      [wire.pairingShare, { round: 2, ya: KEY32 }],
      [wire.pairingAnswer, { round: 1, yb: KEY32, tb: MAC64 }],
      [wire.pairingConfirm, { ta: MAC64, sealedDevice: 'AAAA' }],
      [wire.pairingFinish, { publicKey: KEY32, proof: KEY32, generation: 1, grant: 'AAAA' }],
      [
        wire.rekey,
        {
          generation: 2,
          proofs: [{ id: ID, proof: KEY32 }],
          letters: [{ to: ID, sealed: 'AAAA' }],
        },
      ],
      [wire.linkSend, { frame: 'AAAA' }],
      [wire.doorbell, { running: 1, waiting: MACHINE_COUNT_MAX }],
      [wire.claim, { secret: KEY32 }],
    ] as const
    for (const [schema, body] of ok) expect(schema.safeParse(body).success).toBe(true)
  })

  it('a key is base64 of exactly 32 bytes; a frame is at most 87,384 characters', () => {
    const body = (publicKey: string) =>
      wire.trustedDevice.shape.publicKey.safeParse(publicKey).success
    expect(body(KEY32)).toBe(true)
    expect(body(`${'A'.repeat(42)}=`)).toBe(false)
    expect(body(`${'A'.repeat(44)}`)).toBe(false)
    expect(body('A'.repeat(43))).toBe(false)
    expect(body(`${'A'.repeat(42)}-=`)).toBe(false)
    expect(wire.linkSend.safeParse({ frame: 'A'.repeat(87_384) }).success).toBe(true)
    expect(wire.linkSend.safeParse({ frame: 'A'.repeat(87_388) }).success).toBe(false)
    expect(wire.doorbell.safeParse({ running: 1000, waiting: 0 }).success).toBe(false)
  })

  it('a device name is 1 to 64 characters, no control character, no space at either end', () => {
    const name = (n: string) => wire.trustedDevice.shape.name.safeParse(n).success
    for (const n of ['Home Mac mini', 'Aná 📱', 'x'.repeat(64)]) expect(name(n)).toBe(true)
    for (const n of ['', ' Mac', 'Mac ', 'Mac\n', 'Mac\u0007', 'x'.repeat(65)])
      expect(name(n)).toBe(false)
  })

  it('a pairing round is 1 to 3 and a share starts at round 2; lists have at most 50', () => {
    for (const round of [0, 4])
      expect(wire.pairingAnswer.safeParse({ round, yb: KEY32, tb: MAC64 }).success).toBe(false)
    expect(wire.pairingShare.safeParse({ round: 1, ya: KEY32 }).success).toBe(false)
    const proofs = (n: number) => Array.from({ length: n }, () => ({ id: ID, proof: KEY32 }))
    expect(wire.rekey.safeParse({ generation: 2, proofs: proofs(50), letters: [] }).success).toBe(
      true,
    )
    expect(wire.rekey.safeParse({ generation: 2, proofs: proofs(51), letters: [] }).success).toBe(
      false,
    )
  })

  it('reads the responses the server gives', () => {
    const device = {
      ...card,
      proof: KEY32,
      generation: 1,
      createdAt: 'a',
      lastSeenAt: null,
      online: false,
      running: 0,
      waiting: 0,
      extra: 1,
    }
    expect(
      wire.machinesDirectory.parse({
        generation: 1,
        changeDue: false,
        self: null,
        devices: [device],
      }).devices[0],
    ).toEqual({ ...device, extra: undefined })
    const pairing = {
      id: ID,
      state: 'waiting',
      round: 1,
      device: { id: ID, kind: 'app', name: 'Phone', system: 'ios' },
      ya: KEY32,
      approverId: null,
      yb: null,
      tb: null,
      ta: null,
      sealedDevice: null,
      grant: null,
      expiresAt: 'x',
      createdAt: 'y',
    }
    expect(wire.pairing.parse(pairing)).toEqual(pairing)
    expect(wire.pairing.safeParse({ ...pairing, state: 'lost' }).success).toBe(false)
    const letter = { generation: 2, fromId: ID, fromPublicKey: KEY32, sealed: 's', createdAt: 'c' }
    expect(wire.keyLetter.parse(letter)).toEqual(letter)
  })
})
