import { writeFileSync } from 'node:fs'
import { x25519 } from '@noble/curves/ed25519.js'
import { describe, expect, it } from 'vitest'
import {
  type DeviceCard,
  pairingAnswer,
  pairingConfirm,
  pairingGrant,
  pairingShare,
  proveDevice,
  sealLetter,
  toBase64 as t,
} from '../../src/machines/index.js'
import { checkVectors, compute } from './vectors.js'

const fill = (n: number) => new Uint8Array(32).fill(n)
const pair = (n: number) => ({ secretKey: fill(n), publicKey: x25519.getPublicKey(fill(n)) })
const text = (p: ReturnType<typeof pair>) => ({
  secretKey: t(p.secretKey),
  publicKey: t(p.publicKey),
})
const ID = (c: string) =>
  `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`
const PAIRING = ID('1')
const NEW_DEVICE = ID('2')
const APPROVER = ID('3')
const MACHINE = ID('4')
const APP = ID('5')

/** Fixed inputs; the outputs are computed by `compute` and written once, on purpose, by UPDATE_VECTORS=1. */
function inputs(): Record<string, unknown> {
  const accountKey = t(fill(9))
  const card = (id: string, kind: 'machine' | 'app', n: number): DeviceCard => ({
    id,
    kind,
    name: `Device ${n}`,
    system: kind === 'machine' ? 'linux' : 'ios',
    publicKey: t(pair(n).publicKey),
  })
  const round = { pairingId: PAIRING, round: 2, newDeviceId: NEW_DEVICE }
  const code = '483915'
  const newDevice = card(NEW_DEVICE, 'app', 6)
  const approverDevice = card(APPROVER, 'machine', 7)
  const generation = 3

  const share = pairingShare(code, round, { scalar: fill(11) })
  const answered = pairingAnswer(
    code,
    { ...round, ya: share.share.ya, approverId: APPROVER },
    { scalar: fill(12) },
  )
  const keys = {
    mac: t(answered.keys.mac),
    toApprover: t(answered.keys.toApprover),
    toNew: t(answered.keys.toNew),
  }
  // The recorded confirm and finish: what a real round gave once, with a random nonce.
  const { confirm } = pairingConfirm(answered.keys, {
    ...round,
    ya: share.share.ya,
    card: newDevice,
  })
  const approver = {
    ...approverDevice,
    proof: proveDevice(fill(9), generation, approverDevice),
    generation,
  }
  const grantInput = {
    keys,
    round,
    ya: share.share.ya,
    ...confirm,
    device: { kind: newDevice.kind, name: newDevice.name, system: newDevice.system },
    accountKey,
    generation,
    devices: [approver],
  }
  const granted = pairingGrant(answered.keys, {
    ...round,
    ya: share.share.ya,
    ...confirm,
    device: newDevice,
    accountKey: fill(9),
    generation,
    devices: [approver],
  })

  const oldKey = fill(9)
  const letter = sealLetter({
    from: { id: APPROVER, keyPair: pair(2) },
    to: { id: NEW_DEVICE, publicKey: t(pair(3).publicKey) },
    oldAccountKey: oldKey,
    newAccountKey: fill(10),
    generation: 4,
  })

  return {
    proveDevice: { accountKey, generation, card: card(MACHINE, 'machine', 4) },
    claimHash: { keyPair: text(pair(1)) },
    openLetter: {
      letter: {
        generation: 4,
        fromId: APPROVER,
        fromPublicKey: t(pair(2).publicKey),
        sealed: letter,
      },
      self: { id: NEW_DEVICE, keyPair: text(pair(3)) },
      accountKey,
    },
    pairingShare: { code, round, scalar: t(fill(11)) },
    pairingAnswer: { code, round, ya: share.share.ya, approverId: APPROVER, scalar: t(fill(12)) },
    pairingGrant: grantInput,
    pairingOpenGrant: { keys, round, grant: granted.finish.grant },
    channel: {
      accountKey,
      generation,
      app: { id: APP, name: 'Phone', system: 'ios', keyPair: text(pair(5)) },
      machine: { id: MACHINE, name: 'Mac', system: 'macos', keyPair: text(pair(4)) },
      channel: t(new Uint8Array(8).fill(7)),
      eApp: t(fill(13)),
      eMachine: t(fill(14)),
      toMachine: { type: 'machine.read', id: '1', protocol: 1, app: 'vectors' },
      toApp: { type: 'ok', re: '1' },
    },
  }
}

describe('vectors', () => {
  it('every frozen vector still gives the same bytes', () => {
    if (process.env.UPDATE_VECTORS === '1') {
      const out: Record<string, unknown> = {}
      for (const [name, input] of Object.entries(inputs()))
        out[name] = { input, output: compute[name]?.(input) }
      writeFileSync(new URL('./vectors.json', import.meta.url), `${JSON.stringify(out, null, 2)}\n`)
    }
    expect(checkVectors()).toEqual([])
  })

  it('names a vector that no longer gives its bytes', async () => {
    const real = (await import('./vectors.json')).default as Record<
      string,
      { input: unknown; output: unknown }
    >
    const names = Object.keys(real)
    expect(names.sort()).toEqual(Object.keys(inputs()).sort())
    expect(checkVectors({ ...real, claimHash: { ...real.claimHash!, output: 'AAAA' } })).toEqual([
      'claimHash',
    ])
  })

  it('an empty table, or a vector nothing computes, does not pass', () => {
    expect(checkVectors({})).not.toEqual([])
    expect(checkVectors({ unknown: { input: 1, output: undefined } })).toEqual(['unknown'])
  })
})
