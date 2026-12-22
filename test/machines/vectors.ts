// Runs anywhere the protocol does: Node (vitest), Bun and the app's test runner. It imports the
// protocol by this one specifier and the JSON beside it, and nothing else.
import {
  acceptChannel,
  fromBase64 as b,
  claimHash,
  type KeyPair,
  openChannel,
  openLetter,
  type PairingKeys,
  type ProvenDevice,
  pairingAnswer,
  pairingGrant,
  pairingOpenGrant,
  pairingShare,
  proveDevice,
  toBase64 as t,
} from '../../src/machines/index.js'
import vectors from './vectors.json'

// A vector's input is the JSON the test wrote, so its shape is the test's to know.
// biome-ignore lint/suspicious/noExplicitAny: see above
type In = any

const pairOf = (k: { secretKey: string; publicKey: string }): KeyPair => ({
  secretKey: b(k.secretKey),
  publicKey: b(k.publicKey),
})
const keysOf = (k: { mac: string; toApprover: string; toNew: string }): PairingKeys => ({
  mac: b(k.mac),
  toApprover: b(k.toApprover),
  toNew: b(k.toNew),
})

/** What each vector computes from its input; every output is plain JSON. */
export const compute: Record<string, (i: In) => unknown> = {
  proveDevice: (i) => proveDevice(b(i.accountKey), i.generation, i.card),
  claimHash: (i) => claimHash(pairOf(i.keyPair)),
  openLetter: (i) =>
    t(
      openLetter({
        letter: i.letter,
        self: { id: i.self.id, keyPair: pairOf(i.self.keyPair) },
        accountKey: b(i.accountKey),
      }),
    ),
  pairingShare: (i) => {
    const { scalar, share } = pairingShare(i.code, i.round, { scalar: b(i.scalar) })
    return { scalar: t(scalar), ...share }
  },
  pairingAnswer: (i) => {
    const { keys, answer } = pairingAnswer(
      i.code,
      { ...i.round, ya: i.ya, approverId: i.approverId },
      { scalar: b(i.scalar) },
    )
    return {
      ...answer,
      keys: { mac: t(keys.mac), toApprover: t(keys.toApprover), toNew: t(keys.toNew) },
    }
  },
  // The recorded confirm: the grant is a random box, so what it must give is the card, the proof and
  // that its own grant opens (the next vector holds a recorded one).
  pairingGrant: (i) => {
    const { card, finish } = pairingGrant(keysOf(i.keys), {
      ...i.round,
      ya: i.ya,
      ta: i.ta,
      sealedDevice: i.sealedDevice,
      device: i.device,
      accountKey: b(i.accountKey),
      generation: i.generation,
      devices: i.devices,
    })
    const opened = pairingOpenGrant(keysOf(i.keys), { ...i.round, grant: finish.grant })
    return {
      card,
      publicKey: finish.publicKey,
      proof: finish.proof,
      generation: finish.generation,
      opened: t(opened.accountKey),
    }
  },
  pairingOpenGrant: (i) => {
    const o = pairingOpenGrant(keysOf(i.keys), { ...i.round, grant: i.grant })
    return { accountKey: t(o.accountKey), generation: o.generation, devices: o.devices }
  },
  channel: (i) => {
    const row = (d: In, kind: 'app' | 'machine'): ProvenDevice => {
      const card = {
        id: d.id,
        kind,
        name: d.name,
        system: d.system,
        publicKey: d.keyPair.publicKey,
      }
      return {
        ...card,
        proof: proveDevice(b(i.accountKey), i.generation, card),
        generation: i.generation,
      }
    }
    const self = (d: In, kind: 'app' | 'machine') => ({
      id: d.id as string,
      kind,
      keyPair: pairOf(d.keyPair),
      accountKey: b(i.accountKey),
      generation: i.generation as number,
    })
    const appRow = row(i.app, 'app')
    const machineRow = row(i.machine, 'machine')
    const opened = openChannel(self(i.app, 'app'), machineRow, {
      e: b(i.eApp),
      channel: b(i.channel),
    })
    const accepted = acceptChannel(self(i.machine, 'machine'), opened.hello, [appRow], {
      e: b(i.eMachine),
    })
    const app = opened.finish(accepted.welcome)
    const toApp = accepted.channel.seal(i.toApp)[0]!
    const toMachine = app.seal(i.toMachine)[0]!
    return {
      hello: t(opened.hello),
      welcome: t(accepted.welcome),
      toApp: t(toApp),
      toMachine: t(toMachine),
      appHeard: app.open(toApp),
      machineHeard: accepted.channel.open(toMachine),
    }
  },
}

type Table = Record<string, { input: unknown; output: unknown }>

/** The names of the vectors that no longer give their bytes, or that nothing computes; an empty table is no pass. */
export function checkVectors(table: Table = vectors as Table): string[] {
  if (Object.keys(table).length === 0) return ['(no vectors)']
  return Object.entries(table)
    .filter(([name, v]) => {
      const run = compute[name]
      if (!run) return true
      try {
        return JSON.stringify(run(v.input)) !== JSON.stringify(v.output)
      } catch {
        return true
      }
    })
    .map(([name]) => name)
}
