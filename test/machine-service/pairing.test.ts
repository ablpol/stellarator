import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import { afterEach, describe, expect, it } from 'vitest'
import type { z } from 'zod'
import { keyStore } from '../../src/machine-service/keys'
import { approveDevice, PairingStopped, pairMachine } from '../../src/machine-service/pairing'
import { type MachineServer, machineServer } from '../../src/machine-service/server'
import { syncTrust } from '../../src/machine-service/trust'
import {
  acceptChannel,
  claimHash,
  type DeviceCard,
  idBytes,
  lv,
  newAccountKey,
  newId,
  newKeyPair,
  newPairingCode,
  openChannel,
  type PairingKeys,
  type ProvenDevice,
  pairingAnswer,
  pairingCheck,
  pairingConfirm,
  pairingGrant,
  pairingShare,
  proveDevice,
  sealBox,
  toBase64,
  verifyDevices,
  type wire,
} from '../../src/machines'
import { PolytropeError } from '../../src/polytrope/api'
import { type FakeApp, type FakeRelay, fakeRelay } from './fake-relay'

type Pairing = z.infer<typeof wire.pairing>
type Begin = z.input<typeof wire.pairingBegin>
type Store = ReturnType<typeof keyStore>

let relay: FakeRelay | undefined
const homes: string[] = []
afterEach(async () => {
  await relay?.close()
  relay = undefined
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

const fast = () => new Promise<void>((r) => setTimeout(r, 2))

const until = async <T>(read: () => Promise<T>, ok: (v: T) => boolean, ms = 5000) => {
  const end = Date.now() + ms
  for (;;) {
    const v = await read()
    if (ok(v)) return v
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 5))
  }
}

function storeIn(server: string): Store {
  const home = mkdtempSync(join(tmpdir(), 'stl-pair-'))
  homes.push(home)
  return keyStore({ home, server, env: { STELLARATOR_KEYCHAIN: 'off' } })
}

/** What `say` heard, and the code once a line shows it as `483 915`. */
function listener() {
  const lines: string[] = []
  let got: (code: string) => void = () => {}
  const said = { code: '' }
  const code = new Promise<string>((r) => {
    got = r
  })
  return {
    lines,
    code,
    said,
    say: (line: string) => {
      lines.push(line)
      const m = /\b(\d{3}) (\d{3})\b/.exec(line)
      if (m) {
        said.code = `${m[1]}${m[2]}`
        got(said.code)
      }
    },
  }
}

/** A terminal signed in at the relay, with no row and an empty key store. */
function terminalOn(r: FakeRelay) {
  const { token } = r.terminal()
  return { api: machineServer({ server: r.url, token: async () => token }), keys: storeIn(r.url) }
}

/** A machine paired by `pairMachine`, approved by `app`. */
async function pairedMachine(r: FakeRelay, app: FakeApp) {
  const t = terminalOn(r)
  const heard = listener()
  const done = pairMachine({ ...t, name: 'box', system: 'linux', say: heard.say, sleep: fast })
  expect(await app.approve(await heard.code)).toBe('done')
  await done
  const saved = await t.keys.load()
  if (!saved) throw new Error('not saved')
  return { ...t, id: saved.id }
}

/** The requests that match, from request `from` on. */
const posts = (r: FakeRelay, method: string, path: RegExp, from = 0) =>
  r.requests.slice(from).filter((q) => q.method === method && path.test(q.path))
const wrongFor = (code: string) => (code === '000000' ? '111111' : '000000')
const rowIds = async (api: MachineServer) => (await api.directory()).devices.map((d) => d.id)

/** Seals a grant the way the approver does, with whatever it is told to hold. */
const sealGrant = (key: Uint8Array, pairingId: string, payload: unknown) =>
  toBase64(
    sealBox(
      key,
      lv(utf8ToBytes('grant'), idBytes(pairingId)),
      utf8ToBytes(JSON.stringify(payload)),
    ),
  )

/** A server the test plays: `turn` sees the pairing at each read and says what changes. */
function playedServer(turn: (p: Pairing) => Partial<Pairing> | undefined) {
  const calls: { name: string; body?: unknown }[] = []
  let rec: Pairing | undefined
  const now = () => {
    if (!rec) throw new Error('not begun')
    return rec
  }
  const api = {
    async begin(b: Begin) {
      calls.push({ name: 'begin', body: b })
      rec = {
        id: b.id,
        state: 'waiting',
        round: 1,
        device: { ...b.device, kind: 'machine' },
        ya: b.ya,
        approverId: null,
        yb: null,
        tb: null,
        ta: null,
        sealedDevice: null,
        grant: null,
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        createdAt: new Date().toISOString(),
      }
      return { ...rec }
    },
    async pairing() {
      calls.push({ name: 'pairing' })
      Object.assign(now(), turn(now()) ?? {})
      return { ...now() }
    },
    async share(_id: string, body: { round: number; ya: string }) {
      calls.push({ name: 'share', body })
      Object.assign(now(), { ...body, state: 'waiting', approverId: null, yb: null, tb: null })
    },
    async confirm(_id: string, body: { ta: string; sealedDevice: string }) {
      calls.push({ name: 'confirm', body })
      Object.assign(now(), { ...body, state: 'confirmed' })
    },
    async cancel() {
      calls.push({ name: 'cancel' })
      now().state = 'failed'
    },
    async remove(id: string) {
      calls.push({ name: 'remove', body: id })
    },
  }
  return { api: api as unknown as MachineServer, calls, names: () => calls.map((c) => c.name) }
}

/** The person's other device as the server would play it: it answers each waiting round with `code()`. */
function playedApprover(code: () => string) {
  const accountKey = newAccountKey()
  const keyPair = newKeyPair()
  const card: DeviceCard = {
    id: newId(),
    kind: 'app',
    name: 'phone',
    system: 'ios',
    publicKey: toBase64(keyPair.publicKey),
  }
  const row: ProvenDevice = { ...card, proof: proveDevice(accountKey, 1, card), generation: 1 }
  const held: { keys?: PairingKeys } = {}
  const answer = (p: Pairing): Partial<Pairing> => {
    const made = pairingAnswer(code(), {
      pairingId: p.id,
      round: p.round,
      newDeviceId: p.device.id,
      ya: p.ya,
      approverId: card.id,
    })
    held.keys = made.keys
    return { state: 'answered', approverId: card.id, ...made.answer }
  }
  /** The grant a true approver makes, and the machine's card it opened. */
  const grant = (p: Pairing) => {
    if (!held.keys) throw new Error('no answer yet')
    return pairingGrant(held.keys, {
      pairingId: p.id,
      round: p.round,
      newDeviceId: p.device.id,
      ya: p.ya,
      ta: p.ta as string,
      sealedDevice: p.sealedDevice as string,
      device: p.device,
      accountKey,
      generation: 1,
      devices: [row],
    })
  }
  return { accountKey, row, held, answer, grant }
}

/** A new device run by hand: it begins, and confirms with `card(real)` once answered, if given. */
async function deviceByHand(
  r: FakeRelay,
  o: { kind: 'app' | 'machine'; card?: (real: DeviceCard) => DeviceCard },
) {
  const { token } = o.kind === 'app' ? r.appSignIn() : r.terminal()
  const api = machineServer({ server: r.url, token: async () => token })
  const keyPair = newKeyPair()
  const id = newId()
  const pairingId = newId()
  const code = newPairingCode()
  const mine = pairingShare(code, { pairingId, round: 1, newDeviceId: id })
  const device = { id, name: 'tablet', system: o.kind === 'app' ? 'ios' : 'linux' } as const
  await api.begin({ id: pairingId, device, ya: mine.share.ya, claimHash: claimHash(keyPair) })
  const confirmed = (async () => {
    if (!o.card) return
    const p = await until(
      () => api.pairing(pairingId),
      (q) => q.state === 'answered',
    )
    const keys = pairingCheck({
      pairingId,
      round: 1,
      newDeviceId: id,
      scalar: mine.scalar,
      ya: mine.share.ya,
      approverId: p.approverId as string,
      yb: p.yb as string,
      tb: p.tb as string,
    })
    if (!keys) throw new Error('the check failed')
    const real: DeviceCard = { ...device, kind: o.kind, publicKey: toBase64(keyPair.publicKey) }
    const { ta } = pairingConfirm(keys, {
      pairingId,
      round: 1,
      newDeviceId: id,
      ya: mine.share.ya,
      card: real,
    }).confirm
    const sealedDevice = toBase64(
      sealBox(
        keys.toApprover,
        lv(utf8ToBytes('device'), idBytes(pairingId)),
        utf8ToBytes(JSON.stringify(o.card(real))),
      ),
    )
    await api.confirm(pairingId, { ta, sealedDevice })
  })()
  confirmed.catch(() => {})
  return { id, pairingId, code, confirmed }
}

describe('pairMachine', () => {
  it('pairs with the right code: the keys are saved, the row proves, the approver is named', async () => {
    relay = await fakeRelay()
    const app = relay.app('phone')
    const t = terminalOn(relay)
    const heard = listener()
    const done = pairMachine({ ...t, name: 'box', system: 'linux', say: heard.say, sleep: fast })
    const code = await heard.code
    expect(heard.lines).toContain(`Pairing code: ${code.slice(0, 3)} ${code.slice(3)}`)
    expect(heard.lines.join('\n')).toContain('Settings › Security › Devices')
    expect(await app.approve(code)).toBe('done')
    expect(await done).toEqual({ approver: 'phone' })

    const saved = await t.keys.load()
    expect(saved).toMatchObject({ name: 'box', system: 'linux', generation: 1 })
    const trust = await syncTrust({ ...t, log: () => {} })
    expect(trust.ok).toBe(true)
    if (!trust.ok) return
    expect(trust.devices.map((d) => d.id).sort()).toEqual([app.id, saved?.id].sort())
    expect(trust.self.accountKey).toEqual(saved?.accountKey)
  })

  it('every begin makes a new device id, key pair, pairing id and code', async () => {
    relay = await fakeRelay()
    relay.app('phone')
    const t = terminalOn(relay)
    const codes: string[] = []
    for (let i = 0; i < 2; i++) {
      const stop = new AbortController()
      const heard = listener()
      const run = pairMachine({
        ...t,
        name: 'box',
        system: 'linux',
        say: heard.say,
        sleep: fast,
        signal: stop.signal,
      })
      codes.push(await heard.code)
      stop.abort()
      await expect(run).rejects.toMatchObject({ why: 'cancelled' })
    }
    const [a, b] = posts(relay, 'POST', /\/pairings$/).map((q) => q.body as Begin)
    expect(a && b).toBeTruthy()
    expect(a?.id).not.toBe(b?.id)
    expect(a?.device.id).not.toBe(b?.device.id)
    expect(a?.ya).not.toBe(b?.ya)
    expect(a?.claimHash).not.toBe(b?.claimHash)
    expect(codes[0]).not.toBe(codes[1])
    // each stopped pairing was cancelled
    expect(posts(relay, 'DELETE', /\/pairings\//).map((q) => q.path)).toEqual([
      `/v1/machines/pairings/${a?.id}`,
      `/v1/machines/pairings/${b?.id}`,
    ])
  })

  it('begin sends id, device, ya and claimHash and nothing else', async () => {
    relay = await fakeRelay()
    relay.app('phone')
    const t = terminalOn(relay)
    const stop = new AbortController()
    const heard = listener()
    const run = pairMachine({
      ...t,
      name: 'box',
      system: 'linux',
      say: heard.say,
      sleep: fast,
      signal: stop.signal,
    })
    const code = await heard.code
    stop.abort()
    await expect(run).rejects.toBeInstanceOf(PairingStopped)
    const [begin] = posts(relay, 'POST', /\/pairings$/).map((q) => q.body as Begin)
    expect(Object.keys(begin ?? {}).sort()).toEqual(['claimHash', 'device', 'id', 'ya'])
    expect(Object.keys(begin?.device ?? {}).sort()).toEqual(['id', 'name', 'system'])
    expect(begin?.device).toMatchObject({ name: 'box', system: 'linux' })
    expect(JSON.stringify(relay.requests)).not.toContain(code)
  })

  it('three wrong codes stop it, and nothing is saved', async () => {
    relay = await fakeRelay()
    const app = relay.app('phone')
    const t = terminalOn(relay)
    const heard = listener()
    const run = pairMachine({ ...t, name: 'box', system: 'linux', say: heard.say, sleep: fast })
    run.catch(() => {})
    const wrong = wrongFor(await heard.code)
    expect(await app.approve(wrong)).toBe('wrong')
    expect(await app.approve(wrong)).toBe('wrong')
    await expect(app.approve(wrong)).rejects.toThrow('failed')
    await expect(run).rejects.toMatchObject({ why: 'wrong_code' })
    expect(heard.lines).toContain('That code was wrong. 2 tries left.')
    expect(heard.lines).toContain('That code was wrong. 1 try left.')
    expect(await t.keys.load()).toBeUndefined()
    expect(
      posts(relay, 'POST', /\/share$/).map((q) => (q.body as { round: number }).round),
    ).toEqual([2, 3])
    expect(posts(relay, 'POST', /\/confirm$/)).toHaveLength(0)
    expect(posts(relay, 'DELETE', /\/pairings\//)).toHaveLength(1)
    // a fourth answer cannot come: the pairing is cancelled
    await expect(app.approve(wrong)).rejects.toThrow('no pairing is waiting')
  })

  it('a server that shows the same round answered twice gets one check', async () => {
    const heard = listener()
    const approver = playedApprover(() => heard.said.code)
    let clock = 0
    let reads = 0
    const guesser = playedApprover(() => wrongFor(heard.said.code))
    // Round 1 again, whatever was shared since: first answered from a guess, then from the right code.
    const played = playedServer((p) => {
      const begun = played.calls[0]?.body as Begin
      const round1: Pairing = { ...p, state: 'waiting', round: 1, ya: begun.ya }
      reads++
      return { round: 1, ya: begun.ya, ...(reads === 1 ? guesser : approver).answer(round1) }
    })
    const run = pairMachine({
      api: played.api,
      keys: storeIn('http://relay.test'),
      name: 'box',
      system: 'linux',
      say: heard.say,
      now: () => clock,
      sleep: async () => {
        clock += 30_000
      },
    })
    await expect(run).rejects.toMatchObject({ why: 'expired' })
    expect(played.calls.filter((c) => c.name === 'share').map((c) => c.body)).toEqual([
      expect.objectContaining({ round: 2 }),
    ])
    expect(played.names()).not.toContain('confirm')
  })

  it('stops after ten minutes by its own clock while the server still says waiting', async () => {
    relay = await fakeRelay()
    relay.app('phone')
    const t = terminalOn(relay)
    let clock = 5_000_000
    const seen: string[] = []
    const run = pairMachine({
      ...t,
      name: 'box',
      system: 'linux',
      say: () => {},
      now: () => clock,
      sleep: async () => {
        clock += 60_000
        await fast()
      },
    })
    await expect(run).rejects.toMatchObject({ why: 'expired' })
    for (const q of posts(relay, 'GET', /\/pairings\//)) seen.push(q.path)
    expect(seen.length).toBeGreaterThanOrEqual(9)
    const [begin] = posts(relay, 'POST', /\/pairings$/).map((q) => q.body as Begin)
    expect(posts(relay, 'DELETE', /\/pairings\//).map((q) => q.path)).toEqual([
      `/v1/machines/pairings/${begin?.id}`,
    ])
    expect(await t.keys.load()).toBeUndefined()
  })

  it('a server playing the approver without the code fails closed', async () => {
    // Answers made from a guessed code: every check fails, three tries end it, nothing is kept.
    const heard = listener()
    const guesser = playedApprover(() => wrongFor(heard.said.code))
    const guessed = playedServer((p) => (p.state === 'waiting' ? guesser.answer(p) : undefined))
    const keys = storeIn('http://relay.test')
    await expect(
      pairMachine({
        api: guessed.api,
        keys,
        name: 'box',
        system: 'linux',
        say: heard.say,
        sleep: fast,
      }),
    ).rejects.toMatchObject({ why: 'wrong_code' })
    expect(guessed.names()).not.toContain('confirm')
    expect(guessed.names()).toContain('cancel')
    expect(await keys.load()).toBeUndefined()

    // The right code, but a grant sealed under other keys: bad_grant, nothing kept.
    const heard2 = listener()
    const approver = playedApprover(() => heard2.said.code)
    const swapped = playedServer((p) => {
      if (p.state === 'waiting') return approver.answer(p)
      if (p.state === 'confirmed')
        return {
          state: 'done',
          grant: sealGrant(randomBytes(32), p.id, {
            accountKey: toBase64(approver.accountKey),
            generation: 1,
            devices: [approver.row],
          }),
        }
      return undefined
    })
    const keys2 = storeIn('http://relay.test')
    await expect(
      pairMachine({
        api: swapped.api,
        keys: keys2,
        name: 'box',
        system: 'linux',
        say: heard2.say,
        sleep: fast,
      }),
    ).rejects.toMatchObject({ why: 'bad_grant' })
    expect(await keys2.load()).toBeUndefined()
  })

  it('a grant whose devices do not prove, or that leaves this machine out, saves nothing', async () => {
    type Approver = ReturnType<typeof playedApprover>
    const cases: [string, (a: Approver, p: Pairing) => unknown][] = [
      [
        'proofs under another key',
        (a, p) => {
          const { card } = a.grant(p)
          const own = { ...card, proof: proveDevice(a.accountKey, 1, card), generation: 1 }
          return { accountKey: toBase64(newAccountKey()), generation: 1, devices: [a.row, own] }
        },
      ],
      [
        'this machine left out',
        (a) => ({ accountKey: toBase64(a.accountKey), generation: 1, devices: [a.row] }),
      ],
      [
        'this machine under another public key',
        (a, p) => {
          const { card } = a.grant(p)
          const other = { ...card, publicKey: toBase64(newKeyPair().publicKey) }
          const row = { ...other, proof: proveDevice(a.accountKey, 1, other), generation: 1 }
          return { accountKey: toBase64(a.accountKey), generation: 1, devices: [a.row, row] }
        },
      ],
      [
        'the approver left out',
        (a, p) => {
          const { card } = a.grant(p)
          const own = { ...card, proof: proveDevice(a.accountKey, 1, card), generation: 1 }
          return { accountKey: toBase64(a.accountKey), generation: 1, devices: [own] }
        },
      ],
    ]
    for (const [what, payload] of cases) {
      const heard = listener()
      const approver = playedApprover(() => heard.said.code)
      const played = playedServer((p) => {
        if (p.state === 'waiting') return approver.answer(p)
        if (p.state === 'confirmed') {
          const toNew = approver.held.keys?.toNew as Uint8Array
          return { state: 'done', grant: sealGrant(toNew, p.id, payload(approver, p)) }
        }
        return undefined
      })
      const keys = storeIn('http://relay.test')
      await expect(
        pairMachine({
          api: played.api,
          keys,
          name: 'box',
          system: 'linux',
          say: heard.say,
          sleep: fast,
        }),
        what,
      ).rejects.toMatchObject({ why: 'bad_grant' })
      expect(await keys.load(), what).toBeUndefined()
      const begin = played.calls[0]?.body as Begin
      expect(
        played.calls.filter((c) => c.name === 'remove').map((c) => c.body),
        what,
      ).toEqual([begin.device.id])
    }

    // The same server with a true grant pairs: the cases above fail for what they change.
    const heard = listener()
    const approver = playedApprover(() => heard.said.code)
    const played = playedServer((p) => {
      if (p.state === 'waiting') return approver.answer(p)
      if (p.state === 'confirmed') return { state: 'done', grant: approver.grant(p).finish.grant }
      return undefined
    })
    const keys = storeIn('http://relay.test')
    expect(
      await pairMachine({
        api: played.api,
        keys,
        name: 'box',
        system: 'linux',
        say: heard.say,
        sleep: fast,
      }),
    ).toEqual({ approver: 'phone' })
    expect((await keys.load())?.accountKey).toEqual(approver.accountKey)
  })

  it('not_set_up and already_trusted are told apart', async () => {
    relay = await fakeRelay()
    const heard = listener()
    const first = terminalOn(relay)
    await expect(
      pairMachine({ ...first, name: 'box', system: 'linux', say: heard.say, sleep: fast }),
    ).rejects.toMatchObject({ why: 'not_set_up' })

    const app = relay.app('phone')
    const m = await pairedMachine(relay, app)
    await expect(
      pairMachine({
        api: m.api,
        keys: storeIn(relay.url),
        name: 'box',
        system: 'linux',
        say: heard.say,
        sleep: fast,
      }),
    ).rejects.toMatchObject({ why: 'already_trusted' })

    relay.refuse('POST', '/v1/machines/pairings', { status: 409, code: 'too_many_devices' }, 1)
    await expect(
      pairMachine({
        ...terminalOn(relay),
        name: 'box',
        system: 'linux',
        say: heard.say,
        sleep: fast,
      }),
    ).rejects.toMatchObject({ why: 'refused' })
    // no code was shown for any of them
    expect(heard.lines).toEqual([])
  })

  it('a key store that cannot be written stops the pairing before confirm: no confirm is posted, the pairing is cancelled, no row is trusted', async () => {
    relay = await fakeRelay()
    const app = relay.app('phone')
    const t = terminalOn(relay)
    const keys: Store = {
      ...t.keys,
      check: async () => {
        throw new Error('the keychain is locked')
      },
    }
    const heard = listener()
    const run = pairMachine({
      api: t.api,
      keys,
      name: 'box',
      system: 'linux',
      say: heard.say,
      sleep: fast,
    })
    run.catch(() => {})
    await expect(app.approve(await heard.code)).rejects.toThrow('failed')
    await expect(run).rejects.toMatchObject({ why: 'refused' })
    expect(posts(relay, 'POST', /\/confirm$/)).toHaveLength(0)
    expect(posts(relay, 'DELETE', /\/pairings\//)).toHaveLength(1)
    expect(await rowIds((app as unknown as { api: MachineServer }).api)).toEqual([app.id])
    expect(await t.keys.load()).toBeUndefined()
  })

  it('a stop after confirm also removes the row the approver may have finished', async () => {
    const heard = listener()
    const approver = playedApprover(() => heard.said.code)
    const stop = new AbortController()
    const server = playedServer((p) => {
      if (p.state === 'waiting') return approver.answer(p)
      // Confirmed and never done: the person stops it while the approver's finish may be landing.
      if (p.state === 'confirmed') stop.abort()
      return undefined
    })
    await expect(
      pairMachine({
        api: server.api,
        keys: storeIn('http://relay.test'),
        name: 'box',
        system: 'linux',
        say: heard.say,
        sleep: fast,
        signal: stop.signal,
      }),
    ).rejects.toMatchObject({ why: 'cancelled' })
    const begin = server.calls.find((c) => c.name === 'begin')?.body as Begin
    expect(server.names().slice(-2)).toEqual(['cancel', 'remove'])
    expect(server.calls.at(-1)?.body).toBe(begin.device.id)
  })

  it('keys that will not save after the grant take the new row away again', async () => {
    relay = await fakeRelay()
    const app = relay.app('phone')
    const t = terminalOn(relay)
    let fail = true
    const keys: Store = {
      ...t.keys,
      save: async (k) => {
        if (fail) {
          fail = false
          throw new Error('the disk is full')
        }
        return t.keys.save(k)
      },
    }
    const heard = listener()
    const run = pairMachine({
      api: t.api,
      keys,
      name: 'box',
      system: 'linux',
      say: heard.say,
      sleep: fast,
    })
    run.catch(() => {})
    expect(await app.approve(await heard.code)).toBe('done')
    await expect(run).rejects.toMatchObject({ why: 'refused' })
    const [begin] = posts(relay, 'POST', /\/pairings$/).map((q) => q.body as Begin)
    expect(posts(relay, 'DELETE', /\/devices\//).map((q) => q.path)).toEqual([
      `/v1/machines/devices/${begin?.device.id}`,
    ])
    expect(heard.lines.join('\n')).toContain('removed again')
    expect(await t.keys.load()).toBeUndefined()
    expect(await rowIds((app as unknown as { api: MachineServer }).api)).toEqual([app.id])
  })
})

describe('approveDevice', () => {
  it('approves a waiting app: it can open a channel to this machine afterwards', async () => {
    relay = await fakeRelay()
    const app = relay.app('phone')
    const m = await pairedMachine(relay, app)
    const { code, done } = await app.beginPairing()
    const asked: string[] = []
    const heard = listener()
    const result = await approveDevice({
      ...m,
      ask: async (q) => {
        asked.push(q)
        return code.replace(/(\d{3})/, '$1 ')
      },
      say: heard.say,
      sleep: fast,
    })
    expect(result).toEqual({ name: 'phone 2' })
    expect(asked).toHaveLength(1)
    expect(heard.lines).toContain('Paired with phone 2.')
    const paired = await done

    // The new app proves this machine, and this machine proves the new app.
    const machine = verifyDevices(paired.accountKey, paired.generation, paired.devices).find(
      (d) => d.id === m.id,
    )
    if (!machine) throw new Error('the machine is not among the new app devices')
    const opener = openChannel(
      {
        id: paired.id,
        kind: 'app',
        keyPair: paired.keyPair,
        accountKey: paired.accountKey,
        generation: paired.generation,
      },
      machine,
    )
    const trust = await syncTrust({ ...m, log: () => {} })
    if (!trust.ok) throw new Error(trust.problem)
    const { welcome, channel } = acceptChannel(trust.self, opener.hello, trust.devices)
    const appSide = opener.finish(welcome)
    const [frame] = appSide.seal({ hello: 'machine' })
    expect(channel.open(frame as Uint8Array)).toEqual({ hello: 'machine' })
  })

  it('the approver answers a round once, asks for a fresh typing after a wrong code, and stops after three', async () => {
    relay = await fakeRelay()
    const app = relay.app('phone')
    const m = await pairedMachine(relay, app)
    const mark = relay.requests.length
    const { code, done } = await app.beginPairing()
    done.catch(() => {})
    const heard = listener()
    let typed = 0
    await expect(
      approveDevice({
        ...m,
        ask: async () => {
          typed++
          return wrongFor(code)
        },
        say: heard.say,
        sleep: fast,
      }),
    ).rejects.toMatchObject({ why: 'wrong_code' })
    await expect(done).rejects.toThrow('the code was wrong')
    expect(typed).toBe(3)
    expect(
      posts(relay, 'POST', /\/answer$/, mark).map((q) => (q.body as { round: number }).round),
    ).toEqual([1, 2, 3])
    expect(heard.lines).toContain('The code was wrong. 2 tries left.')

    // A server that shows the pairing waiting again at the round answered gets no second answer.
    const quiet = await deviceByHand(relay, { kind: 'app' })
    const before = posts(relay, 'POST', /\/answer$/).length
    let clock = 0
    let asked = 0
    const replaying: MachineServer = {
      ...m.api,
      pairing: async (id) => ({
        ...(await m.api.pairing(id)),
        state: 'waiting',
        round: 1,
        approverId: null,
        yb: null,
        tb: null,
      }),
    }
    await expect(
      approveDevice({
        api: replaying,
        keys: m.keys,
        ask: async () => {
          asked++
          return quiet.code
        },
        say: () => {},
        now: () => clock,
        sleep: async () => {
          clock += 60_000
          await fast()
        },
      }),
    ).rejects.toMatchObject({ why: 'expired' })
    expect(asked).toBe(1)
    expect(posts(relay, 'POST', /\/answer$/).length - before).toBe(1)
  })

  it('the approver says when none is waiting, and asks which by number when several are', async () => {
    relay = await fakeRelay()
    const app = relay.app('phone')
    const m = await pairedMachine(relay, app)
    const heard = listener()
    await expect(
      approveDevice({ ...m, ask: async () => '', say: heard.say, sleep: fast }),
    ).rejects.toMatchObject({ why: 'cancelled' })
    expect(heard.lines).toEqual([
      'No device is waiting to be paired: start pairing on the new device first.',
    ])

    const first = await deviceByHand(relay, { kind: 'app' })
    const second = await app.beginPairing()
    const asked: string[] = []
    const typed = ['3', '2', second.code]
    expect(
      await approveDevice({
        ...m,
        ask: async (q) => {
          asked.push(q)
          return typed.shift() ?? ''
        },
        say: () => {},
        sleep: fast,
      }),
    ).toEqual({ name: 'phone 2' })
    expect(asked).toEqual(['Which one (1-2)? ', 'Which one (1-2)? ', 'Code: '])
    await second.done
    expect(await rowIds(m.api)).not.toContain(first.id)
  })

  it('an empty typing gives up: nothing is answered and the pairing is cancelled', async () => {
    relay = await fakeRelay()
    const app = relay.app('phone')
    const m = await pairedMachine(relay, app)
    const device = await deviceByHand(relay, { kind: 'app' })
    const mark = relay.requests.length
    await expect(
      approveDevice({ ...m, ask: async () => '', say: () => {}, sleep: fast }),
    ).rejects.toMatchObject({ why: 'cancelled' })
    expect(posts(relay, 'POST', /\/answer$/, mark)).toHaveLength(0)
    expect(posts(relay, 'DELETE', /\/pairings\//, mark).map((q) => q.path)).toEqual([
      `/v1/machines/pairings/${device.pairingId}`,
    ])
  })

  it('the approver stops ten minutes after it first saw the pairing', async () => {
    relay = await fakeRelay()
    const app = relay.app('phone')
    const m = await pairedMachine(relay, app)
    // A device that never confirms: the server says answered for as long as it is asked.
    const stuck = await deviceByHand(relay, { kind: 'app' })
    let clock = 1_000_000
    await expect(
      approveDevice({
        ...m,
        ask: async () => stuck.code,
        say: () => {},
        now: () => clock,
        sleep: async () => {
          clock += 60_000
          await fast()
        },
      }),
    ).rejects.toMatchObject({ why: 'expired' })
    expect(posts(relay, 'DELETE', /\/pairings\//).map((q) => q.path)).toEqual([
      `/v1/machines/pairings/${stuck.pairingId}`,
    ])
    expect(await rowIds(m.api)).not.toContain(stuck.id)
  })

  it('the approver refuses a sealed card that differs from the pairing it showed', async () => {
    relay = await fakeRelay()
    const app = relay.app('phone')
    const m = await pairedMachine(relay, app)
    const changes: [string, (c: DeviceCard) => DeviceCard][] = [
      ['another id', (c) => ({ ...c, id: newId() })],
      ['another name', (c) => ({ ...c, name: 'not the tablet' })],
      ['another system', (c) => ({ ...c, system: 'android' })],
      ['kind machine for an app', (c) => ({ ...c, kind: 'machine' })],
    ]
    const mark = relay.requests.length
    for (const [what, card] of changes) {
      const device = await deviceByHand(relay, { kind: 'app', card })
      const heard = listener()
      await expect(
        approveDevice({ ...m, ask: async () => device.code, say: heard.say, sleep: fast }),
        what,
      ).rejects.toMatchObject({ why: 'refused' })
      await device.confirmed
      expect(heard.lines, what).toContain('The device changed what it claims to be.')
      expect(posts(relay, 'POST', /\/finish$/, mark), what).toHaveLength(0)
      expect(await rowIds(m.api), what).not.toContain(device.id)
    }
  })

  it('the approver stops when another device answered, and a finish whose reply was lost still pairs', async () => {
    relay = await fakeRelay()
    const app = relay.app('phone')
    const m = await pairedMachine(relay, app)
    const mark = relay.requests.length

    const taken = await deviceByHand(relay, { kind: 'app' })
    const other = newId()
    const takenApi: MachineServer = {
      ...m.api,
      pairing: async (id) => ({
        ...(await m.api.pairing(id)),
        state: 'answered',
        approverId: other,
      }),
    }
    const heard = listener()
    await expect(
      approveDevice({
        api: takenApi,
        keys: m.keys,
        ask: async () => taken.code,
        say: heard.say,
        sleep: fast,
      }),
    ).rejects.toThrow('Another device approved it.')
    expect(posts(relay, 'DELETE', /\/pairings\//, mark)).toHaveLength(0)

    // finish lands, its reply does not: the next read says done, and that is paired.
    const { code, done } = await app.beginPairing()
    const lostReply: MachineServer = {
      ...m.api,
      pairings: async () =>
        (await m.api.pairings()).filter((p) => p.state === 'waiting' && p.id !== taken.pairingId),
      finish: async (id, body) => {
        await m.api.finish(id, body)
        throw new PolytropeError(0, 'unreachable', 'Polytrope could not be reached.')
      },
    }
    expect(
      await approveDevice({
        api: lostReply,
        keys: m.keys,
        ask: async () => code,
        say: () => {},
        sleep: fast,
      }),
    ).toEqual({ name: 'phone 2' })
    await done
    expect(posts(relay, 'POST', /\/finish$/, mark)).toHaveLength(1)
  })
})
