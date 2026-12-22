import { hmac } from '@noble/hashes/hmac.js'
import { sha512 } from '@noble/hashes/sha2.js'
import { utf8ToBytes } from '@noble/hashes/utils.js'
import { describe, expect, it } from 'vitest'
import { fromBase64, idBytes, lv, newId, toBase64 } from '../../src/machines/bytes.js'
import {
  type DeviceCard,
  newAccountKey,
  newKeyPair,
  openBox,
  type ProvenDevice,
  proveDevice,
  sealBox,
  verifyDevices,
} from '../../src/machines/keys.js'
import {
  newPairingCode,
  PAIRING_CODE_DIGITS,
  PAIRING_ROUNDS,
  PAIRING_TTL_S,
  type PairingRound,
  pairingAnswer,
  pairingCheck,
  pairingConfirm,
  pairingGrant,
  pairingOpenGrant,
  pairingShare,
} from '../../src/machines/pairing.js'

const code = (c: string) => expect.objectContaining({ code: c })

const K = newAccountKey()
const approverId = newId()
const phoneCard: DeviceCard = {
  id: approverId,
  kind: 'app',
  name: 'Phone',
  system: 'ios',
  publicKey: toBase64(newKeyPair().publicKey),
}
const phoneRow: ProvenDevice = {
  ...phoneCard,
  proof: proveDevice(K, 4, phoneCard),
  generation: 4,
}

const cardFor = (id: string): DeviceCard => ({
  id,
  kind: 'machine',
  name: 'Home Mac mini',
  system: 'macos',
  publicKey: toBase64(newKeyPair().publicKey),
})

/** What a pairing of a machine from `cardFor` shows its approver. */
const shown = { kind: 'machine', name: 'Home Mac mini', system: 'macos' } as const

const roundOf = (n = 1): PairingRound => ({ pairingId: newId(), round: n, newDeviceId: newId() })

/** Plays the four legs between a new machine and an approving phone; each leg's result is kept. */
function run(codeNew: string, codeApprover: string, round = roundOf()) {
  const card = cardFor(round.newDeviceId)
  const shared = pairingShare(codeNew, round)
  const answered = pairingAnswer(codeApprover, { ...round, ...shared.share, approverId })
  const keys = pairingCheck({
    ...round,
    scalar: shared.scalar,
    ...shared.share,
    approverId,
    ...answered.answer,
  })
  if (!keys) throw new Error('the code did not check')
  const confirmed = pairingConfirm(keys, { ...round, ...shared.share, card })
  const granted = pairingGrant(answered.keys, {
    ...round,
    ...shared.share,
    ...confirmed.confirm,
    device: shown,
    accountKey: K,
    generation: 4,
    devices: [phoneRow],
  })
  const opened = pairingOpenGrant(keys, { ...round, grant: granted.finish.grant })
  return { round, card, shared, answered, keys, confirmed, granted, opened }
}

describe('pairing', () => {
  it('with the same six digits the new device ends with the account key, the generation and every proven row, its own among them', () => {
    const out = run('483915', '483915')
    expect(out.opened.accountKey).toEqual(K)
    expect(out.opened.generation).toBe(4)
    expect(
      verifyDevices(K, 4, out.opened.devices)
        .map((d) => d.id)
        .sort(),
    ).toEqual([phoneRow.id, out.card.id].sort())
    expect(out.granted.card).toEqual(out.card)
    expect(out.granted.finish).toMatchObject({ publicKey: out.card.publicKey, generation: 4 })
    expect(
      verifyDevices(K, 4, [{ ...out.card, proof: out.granted.finish.proof, generation: 4 }]),
    ).toHaveLength(1)
    expect(out.keys.mac).toEqual(out.answered.keys.mac)
    expect(out.keys.toApprover).toEqual(out.answered.keys.toApprover)
    expect(out.keys.toNew).toEqual(out.answered.keys.toNew)
  })

  it("what each leg sends is one member shaped as its route's body, with no secret in it", () => {
    const out = run('483915', '483915')
    expect(Object.keys(out.shared).sort()).toEqual(['scalar', 'share'])
    expect(Object.keys(out.shared.share)).toEqual(['ya'])
    expect(Object.keys(out.answered).sort()).toEqual(['answer', 'keys'])
    expect(Object.keys(out.answered.answer).sort()).toEqual(['tb', 'yb'])
    expect(Object.keys(out.confirmed.confirm).sort()).toEqual(['sealedDevice', 'ta'])
    expect(Object.keys(out.granted.finish).sort()).toEqual([
      'generation',
      'grant',
      'proof',
      'publicKey',
    ])
    expect(fromBase64(out.shared.share.ya)).toHaveLength(32)
    expect(fromBase64(out.answered.answer.yb)).toHaveLength(32)
    expect(fromBase64(out.answered.answer.tb)).toHaveLength(64)
    expect(fromBase64(out.confirmed.confirm.ta)).toHaveLength(64)
  })

  it('a fixed scalar gives the same share, and every round gives another', () => {
    const round = roundOf()
    const first = pairingShare('483915', round)
    expect(pairingShare('483915', round, { scalar: first.scalar }).share).toEqual(first.share)
    expect(
      pairingShare('483915', { ...round, round: 2 }, { scalar: first.scalar }).share,
    ).not.toEqual(first.share)
  })

  it('a wrong code fails on the new device and gives the approver nothing to send', () => {
    const round = roundOf()
    const mine = pairingShare('483915', round)
    const { answer } = pairingAnswer('483916', { ...round, ...mine.share, approverId })
    expect(
      pairingCheck({ ...round, scalar: mine.scalar, ...mine.share, approverId, ...answer }),
    ).toBeNull()
  })

  it('a server in the middle without the digits fails on both devices', () => {
    const round = roundOf()
    // the server swaps in its own share made from a guessed code toward each side
    const real = pairingShare('483915', round)
    const guess = pairingShare('000000', round)
    const toApprover = pairingAnswer('483915', { ...round, ...guess.share, approverId })
    const forged = pairingAnswer('000000', { ...round, ...real.share, approverId })
    expect(
      pairingCheck({
        ...round,
        scalar: real.scalar,
        ...real.share,
        approverId,
        ...forged.answer,
      }),
    ).toBeNull()
    expect(
      pairingCheck({
        ...round,
        scalar: guess.scalar,
        ...guess.share,
        approverId,
        ...toApprover.answer,
      }),
    ).toBeNull()
    // and a confirmation the server makes up never yields a grant
    expect(() =>
      pairingGrant(toApprover.keys, {
        ...round,
        ...guess.share,
        ta: toBase64(new Uint8Array(64)),
        sealedDevice: toBase64(new Uint8Array(80)),
        device: shown,
        accountKey: K,
        generation: 4,
        devices: [phoneRow],
      }),
    ).toThrowError(code('bad_confirmation'))
  })

  it('legs moved to another pairing, another round or another approver do not check', () => {
    const a = run('483915', '483915')
    const round = a.round
    // another approver: the answer was made for approverId
    expect(
      pairingCheck({
        ...round,
        scalar: a.shared.scalar,
        ...a.shared.share,
        approverId: newId(),
        ...a.answered.answer,
      }),
    ).toBeNull()
    // another pairing id: the answer was made for this one
    expect(
      pairingCheck({
        ...round,
        pairingId: newId(),
        scalar: a.shared.scalar,
        ...a.shared.share,
        approverId,
        ...a.answered.answer,
      }),
    ).toBeNull()
    // another round: its share is new, and the old answer was made for the old share
    const next = { ...round, round: 2 }
    const fresh = pairingShare('483915', next)
    expect(
      pairingCheck({
        ...next,
        scalar: fresh.scalar,
        ...fresh.share,
        approverId,
        ...a.answered.answer,
      }),
    ).toBeNull()
    // another new device id
    expect(
      pairingCheck({
        ...round,
        newDeviceId: newId(),
        scalar: a.shared.scalar,
        ...a.shared.share,
        approverId,
        ...a.answered.answer,
      }),
    ).toBeNull()
    // a confirmation of another pairing, or of another round of this one, under these keys
    const grantOf = (keys: typeof a.keys, confirm: typeof a.confirmed.confirm, o: PairingRound) =>
      pairingGrant(keys, {
        ...o,
        ...a.shared.share,
        ...confirm,
        device: shown,
        accountKey: K,
        generation: 4,
        devices: [phoneRow],
      })
    const b = run('483915', '483915')
    expect(() => grantOf(a.answered.keys, b.confirmed.confirm, round)).toThrowError(
      code('bad_confirmation'),
    )
    const r2 = run('483915', '483915', { ...round, round: 2 })
    expect(() => grantOf(a.answered.keys, r2.confirmed.confirm, round)).toThrowError(
      code('bad_confirmation'),
    )
    // the same keys and share, but the box was sealed for another pairing id
    expect(() =>
      grantOf(a.answered.keys, a.confirmed.confirm, { ...round, pairingId: newId() }),
    ).toThrowError(code('bad_box'))
  })

  it('a reused scalar, or an answer made for another round, does not check', () => {
    const round = roundOf()
    const next = { ...round, round: 2 }
    // the new device reuses its round-1 scalar for round 2, and the round-1 answer is replayed
    const first = pairingShare('483915', round)
    const answered = pairingAnswer('483915', { ...round, ...first.share, approverId })
    const again = pairingShare('483915', next, { scalar: first.scalar })
    expect(
      pairingCheck({
        ...next,
        scalar: first.scalar,
        ...again.share,
        approverId,
        ...answered.answer,
      }),
    ).toBeNull()
    // the approver answers a round-2 share as round 1
    const second = pairingShare('483915', next)
    const asFirst = pairingAnswer('483915', { ...round, ...second.share, approverId })
    expect(
      pairingCheck({
        ...next,
        scalar: second.scalar,
        ...second.share,
        approverId,
        ...asFirst.answer,
      }),
    ).toBeNull()
  })

  it('a card sealed for another device id is refused', () => {
    const round = roundOf()
    const mine = pairingShare('483915', round)
    const { keys } = pairingAnswer('483915', { ...round, ...mine.share, approverId })
    const other = cardFor(newId())
    const sid = idBytes(round.pairingId)
    const ta = toBase64(
      hmac(sha512, keys.mac, lv(fromBase64(mine.share.ya), idBytes(round.newDeviceId))),
    )
    const sealedDevice = toBase64(
      sealBox(keys.toApprover, lv(utf8ToBytes('device'), sid), utf8ToBytes(JSON.stringify(other))),
    )
    expect(() =>
      pairingGrant(keys, {
        ...round,
        ...mine.share,
        ta,
        sealedDevice,
        device: shown,
        accountKey: K,
        generation: 4,
        devices: [phoneRow],
      }),
    ).toThrowError(code('bad_confirmation'))
  })

  it('a card that says another kind, name or system than the pairing showed is refused', () => {
    const round = roundOf()
    const card = cardFor(round.newDeviceId)
    const shared = pairingShare('483915', round)
    const { keys } = pairingAnswer('483915', { ...round, ...shared.share, approverId })
    const { confirm } = pairingConfirm(keys, { ...round, ...shared.share, card })
    const grant = (device: Pick<DeviceCard, 'kind' | 'name' | 'system'>) =>
      pairingGrant(keys, {
        ...round,
        ...shared.share,
        ...confirm,
        device,
        accountKey: K,
        generation: 4,
        devices: [phoneRow],
      })
    expect(grant(shown).card).toEqual(card)
    for (const device of [
      { ...shown, kind: 'app' },
      { ...shown, name: 'Other Mac' },
      { ...shown, system: 'linux' },
    ] as const) {
      expect(() => grant(device)).toThrowError(code('bad_confirmation'))
    }
  })

  it('a card that is not a card is refused', () => {
    const round = roundOf()
    const mine = pairingShare('483915', round)
    const { keys } = pairingAnswer('483915', { ...round, ...mine.share, approverId })
    const sid = idBytes(round.pairingId)
    const ta = toBase64(
      hmac(sha512, keys.mac, lv(fromBase64(mine.share.ya), idBytes(round.newDeviceId))),
    )
    const good = cardFor(round.newDeviceId)
    for (const bad of [
      'not json',
      '[]',
      JSON.stringify({ ...good, kind: 'toaster' }),
      JSON.stringify({ ...good, system: 'plan9' }),
      JSON.stringify({ ...good, name: 5 }),
      JSON.stringify({ ...good, publicKey: toBase64(new Uint8Array(16)) }),
    ]) {
      const sealedDevice = toBase64(
        sealBox(keys.toApprover, lv(utf8ToBytes('device'), sid), utf8ToBytes(bad)),
      )
      expect(() =>
        pairingGrant(keys, {
          ...round,
          ...mine.share,
          ta,
          sealedDevice,
          device: shown,
          accountKey: K,
          generation: 4,
          devices: [phoneRow],
        }),
      ).toThrowError(expect.objectContaining({ name: 'ProtocolError' }))
    }
  })

  it('a changed grant does not open', () => {
    const out = run('483915', '483915')
    const bytes = fromBase64(out.granted.finish.grant)
    bytes.set([(bytes.at(-1) ?? 0) ^ 1], bytes.length - 1)
    expect(() => pairingOpenGrant(out.keys, { ...out.round, grant: toBase64(bytes) })).toThrowError(
      code('bad_box'),
    )
    expect(() =>
      pairingOpenGrant(out.keys, {
        ...out.round,
        pairingId: newId(),
        grant: out.granted.finish.grant,
      }),
    ).toThrowError(code('bad_box'))
    const other = run('483915', '483915')
    expect(() =>
      pairingOpenGrant(other.keys, { ...out.round, grant: out.granted.finish.grant }),
    ).toThrowError(code('bad_box'))
  })

  it('a grant that is sealed right but says nothing usable is refused', () => {
    const out = run('483915', '483915')
    const sid = idBytes(out.round.pairingId)
    const seal = (v: unknown) =>
      toBase64(
        sealBox(out.keys.toNew, lv(utf8ToBytes('grant'), sid), utf8ToBytes(JSON.stringify(v))),
      )
    const good = {
      accountKey: toBase64(K),
      generation: 4,
      devices: out.opened.devices,
    }
    for (const bad of [
      null,
      { ...good, accountKey: toBase64(new Uint8Array(16)) },
      { ...good, generation: -1 },
      { ...good, generation: 2 ** 32 },
      { ...good, generation: 1.5 },
      { ...good, devices: 'x' },
      { ...good, devices: [out.opened.devices[0], out.opened.devices[0]] },
      { ...good, devices: [{ ...out.opened.devices[0], proof: 7 }] },
    ]) {
      expect(() => pairingOpenGrant(out.keys, { ...out.round, grant: seal(bad) })).toThrowError(
        code('bad_box'),
      )
    }
    expect(pairingOpenGrant(out.keys, { ...out.round, grant: seal(good) }).generation).toBe(4)
    // and the box is plainly the one the approver would open
    expect(
      openBox(out.keys.toNew, lv(utf8ToBytes('grant'), sid), fromBase64(out.granted.finish.grant))
        .length,
    ).toBeGreaterThan(0)
  })

  it("a share or answer that is not a point is the peer's fault", () => {
    const round = roundOf()
    const mine = pairingShare('483915', round)
    for (const ya of [toBase64(new Uint8Array(32)), toBase64(new Uint8Array(31)), 'x']) {
      expect(() => pairingAnswer('483915', { ...round, ya, approverId })).toThrowError(
        expect.objectContaining({ name: 'ProtocolError' }),
      )
    }
    const { answer } = pairingAnswer('483915', { ...round, ...mine.share, approverId })
    expect(() =>
      pairingCheck({
        ...round,
        scalar: mine.scalar,
        ...mine.share,
        approverId,
        ...answer,
        yb: toBase64(new Uint8Array(32)),
      }),
    ).toThrowError(code('bad_point'))
  })

  it("a caller's wrong value is a RangeError", () => {
    const round = roundOf()
    const mine = pairingShare('483915', round)
    const ask = (c: string, r: PairingRound = round) =>
      pairingAnswer(c, { ...r, ...mine.share, approverId })
    for (const c of ['48391', '4839155', '48391a', ' 483915', '']) {
      expect(() => pairingShare(c, round)).toThrow(RangeError)
      expect(() => ask(c)).toThrow(RangeError)
    }
    for (const n of [0, 4, 1.5, -1, Number.NaN]) {
      expect(() => pairingShare('483915', { ...round, round: n })).toThrow(RangeError)
      expect(() => ask('483915', { ...round, round: n })).toThrow(RangeError)
    }
    expect(() => pairingShare('483915', round, { scalar: new Uint8Array(31) })).toThrow(RangeError)
    const { keys, answer } = ask('483915')
    expect(() =>
      pairingCheck({ ...round, scalar: new Uint8Array(5), ...mine.share, approverId, ...answer }),
    ).toThrow(RangeError)
    const card = cardFor(round.newDeviceId)
    expect(() =>
      pairingConfirm({ ...keys, mac: new Uint8Array(32) }, { ...round, ...mine.share, card }),
    ).toThrow(RangeError)
    expect(() => pairingConfirm(keys, { ...round, ...mine.share, card: cardFor(newId()) })).toThrow(
      RangeError,
    )
    const confirm = pairingConfirm(keys, { ...round, ...mine.share, card }).confirm
    const grant = (o: Partial<Parameters<typeof pairingGrant>[1]>) =>
      pairingGrant(keys, {
        ...round,
        ...mine.share,
        ...confirm,
        device: shown,
        accountKey: K,
        generation: 4,
        devices: [phoneRow],
        ...o,
      })
    expect(grant({}).card).toEqual(card)
    expect(() => grant({ accountKey: new Uint8Array(16) })).toThrow(RangeError)
    for (const generation of [-1, 2 ** 32, 1.5, Number.NaN]) {
      expect(() => grant({ generation })).toThrow(RangeError)
    }
    expect(() => grant({ devices: [phoneRow, phoneRow] })).toThrow(RangeError)
    expect(() => grant({ devices: [{ ...phoneRow, id: card.id }] })).toThrow(RangeError)
    expect(() => grant({ devices: [{ ...phoneRow, generation: 3 }] })).toThrow(RangeError)
  })

  it('a code is six digits, and 20,000 of them start with each digit about equally', () => {
    expect(PAIRING_CODE_DIGITS).toBe(6)
    expect(PAIRING_ROUNDS).toBe(3)
    expect(PAIRING_TTL_S).toBe(600)
    const firsts = new Map<string, number>()
    for (let i = 0; i < 20_000; i++) {
      const c = newPairingCode()
      expect(c).toMatch(/^[0-9]{6}$/)
      firsts.set(c.slice(0, 1), (firsts.get(c.slice(0, 1)) ?? 0) + 1)
    }
    expect(firsts.size).toBe(10)
    for (const n of firsts.values()) {
      expect(n).toBeGreaterThanOrEqual(1700)
      expect(n).toBeLessThanOrEqual(2300)
    }
  })
})
