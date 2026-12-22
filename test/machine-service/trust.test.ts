import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from '@noble/hashes/utils.js'
import { afterEach, describe, expect, it } from 'vitest'
import { keyStore, type MachineKeys } from '../../src/machine-service/keys'
import { type MachineServer, machineServer } from '../../src/machine-service/server'
import { syncTrust } from '../../src/machine-service/trust'
import { newId, newKeyPair, type ProvenDevice, toBase64 } from '../../src/machines'
import { PolytropeError } from '../../src/polytrope/api'
import { SecretUnreadable } from '../../src/polytrope/credentials'
import { type FakeApp, type FakeRelay, fakeRelay, newDevicePairing } from './fake-relay'

let relay: FakeRelay | undefined
const homes: string[] = []
afterEach(async () => {
  await relay?.close()
  relay = undefined
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true })
})

type Store = ReturnType<typeof keyStore>

/** A machine paired through the relay with its keys in a temp home, and how it syncs. */
async function machineOn(r: FakeRelay, approver: FakeApp, name = 'box') {
  const signIn = r.terminal()
  const pairing = await newDevicePairing(r.url, signIn.token, {
    kind: 'machine',
    name,
    system: 'linux',
  })
  expect(await approver.approve(pairing.code)).toBe('done')
  const me = await pairing.done
  const home = mkdtempSync(join(tmpdir(), 'stl-trust-'))
  homes.push(home)
  const keys = keyStore({ home, server: r.url, env: { STELLARATOR_KEYCHAIN: 'off' } })
  const saved: MachineKeys = {
    id: me.id,
    name,
    system: 'linux',
    keyPair: me.keyPair,
    accountKey: me.accountKey,
    generation: me.generation,
  }
  await keys.save(saved)
  const signedIn = { token: signIn.token }
  const api = machineServer({ server: r.url, token: async () => signedIn.token })
  const events: string[] = []
  const m = {
    id: me.id,
    saved,
    keys,
    api,
    events,
    get token() {
      return signedIn.token
    },
    set token(t: string) {
      signedIn.token = t
    },
    sync: (o: { api?: MachineServer; keys?: Store } = {}) =>
      syncTrust({
        api: o.api ?? api,
        keys: o.keys ?? keys,
        log: (event) => events.push(event),
      }),
    /** A new sign-in at this machine: the old one ends. */
    signInAgain() {
      r.signOut(signedIn.token)
      signedIn.token = r.terminal().token
    },
  }
  return m
}

/** The relay's app reads its letters and answers the rows that prove under the key it then holds. */
const appSync = (app: FakeApp) => (app as unknown as { sync(): Promise<ProvenDevice[]> }).sync()
const posts = (r: FakeRelay, method: string, path: RegExp) =>
  r.requests.filter((q) => q.method === method && path.test(q.path)).length
const sameKeys = (a: MachineKeys | undefined, b: MachineKeys) => {
  expect(a?.id).toBe(b.id)
  expect(a?.keyPair).toEqual(b.keyPair)
  expect(a?.accountKey).toEqual(b.accountKey)
  expect(a?.generation).toBe(b.generation)
}

describe('syncTrust', () => {
  it('a paired machine is ok and its devices are the proven ones', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    const api: MachineServer = {
      ...m.api,
      directory: async () => {
        const d = await m.api.directory()
        const row = d.devices[0] as (typeof d.devices)[number]
        return {
          ...d,
          devices: [
            ...d.devices,
            { ...row, id: newId(), name: 'added', proof: toBase64(randomBytes(32)) },
          ],
        }
      },
    }
    const t = await m.sync({ api })
    expect(t.ok).toBe(true)
    if (!t.ok) return
    expect(t.devices.map((d) => d.id).sort()).toEqual([app.id, m.id].sort())
    expect(t.name).toBe('box')
    expect(t.self).toMatchObject({ id: m.id, kind: 'machine', generation: 1 })
    expect(t.self.accountKey).toEqual(m.saved.accountKey)

    // A sign-in that answers for another row is not this machine's.
    const two = await machineOn(relay, app, 'two')
    expect(await two.sync({ api: m.api })).toEqual({ ok: false, problem: 'removed' })
    expect(posts(relay, 'POST', /\/claim$/)).toBe(0)
  })

  it('after a new sign-in it claims its row with its secret, once', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    m.signInAgain()
    expect((await m.sync()).ok).toBe(true)
    expect((await m.sync()).ok).toBe(true)
    expect(posts(relay, 'POST', new RegExp(`/devices/${m.id}/claim$`))).toBe(1)

    const other = await machineOn(relay, app, 'two')
    await other.keys.save({ ...other.saved, keyPair: newKeyPair() })
    other.signInAgain()
    expect(await other.sync()).toEqual({ ok: false, problem: 'removed' })
    expect(posts(relay, 'POST', new RegExp(`/devices/${other.id}/claim$`))).toBe(1)
  })

  it('signed out, switched off, removed and not paired are each named, with no key lost', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const gone = relay.app('Old phone')
    const m = await machineOn(relay, app)

    relay.remove(gone.id)
    relay.switchOff(true) // the key change is due, and its post says off
    expect(await m.sync()).toEqual({ ok: false, problem: 'off' })
    sameKeys(await m.keys.load(), m.saved)
    relay.switchOff(false)

    relay.signOut(m.token)
    expect(await m.sync()).toEqual({ ok: false, problem: 'signed_out' })
    sameKeys(await m.keys.load(), m.saved)

    m.token = relay.terminal().token
    relay.remove(m.id)
    expect(await m.sync()).toEqual({ ok: false, problem: 'removed' })
    sameKeys(await m.keys.load(), m.saved)

    const home = mkdtempSync(join(tmpdir(), 'stl-trust-'))
    homes.push(home)
    const empty = keyStore({ home, server: relay.url, env: { STELLARATOR_KEYCHAIN: 'off' } })
    const before = relay.requests.length
    expect(await m.sync({ keys: empty })).toEqual({ ok: false, problem: 'not_paired' })
    expect(relay.requests.length).toBe(before)
  })

  it('reads two letters in order after two key changes and deletes each once it is saved', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const second = relay.app('Tablet')
    const third = relay.app('Watch')
    const a = await machineOn(relay, app, 'a')
    const b = await machineOn(relay, app, 'b')
    relay.remove(second.id)
    expect(await b.sync()).toMatchObject({ ok: true, self: { generation: 2 } })
    relay.remove(third.id)
    expect(await b.sync()).toMatchObject({ ok: true, self: { generation: 3 } })

    const steps: string[] = []
    const keys: Store = {
      ...a.keys,
      save: async (k) => {
        steps.push(`save ${k.generation}`)
        await a.keys.save(k)
      },
    }
    const api: MachineServer = {
      ...a.api,
      letterRead: async (g) => {
        steps.push(`delete ${g}`)
        await a.api.letterRead(g)
      },
    }
    const t = await a.sync({ api, keys })
    expect(steps).toEqual(['save 2', 'delete 2', 'save 3', 'delete 3'])
    expect(t).toMatchObject({ ok: true, self: { generation: 3 } })
    if (!t.ok) return
    expect(t.devices.map((d) => d.id).sort()).toEqual([app.id, a.id, b.id].sort())
    expect((await a.keys.load())?.accountKey).toEqual((await b.keys.load())?.accountKey)
    expect(await a.api.letters()).toEqual([])
  })

  it('a missing letter is locked_out', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const second = relay.app('Tablet')
    const third = relay.app('Watch')
    const a = await machineOn(relay, app, 'a')
    const b = await machineOn(relay, app, 'b')
    const c = await machineOn(relay, app, 'c')
    relay.remove(second.id)
    await b.sync()
    relay.remove(third.id)
    await b.sync()

    await a.api.letterRead(2) // the letter of generation 2 is gone
    expect(await a.sync()).toEqual({ ok: false, problem: 'locked_out' })
    sameKeys(await a.keys.load(), a.saved)

    const api: MachineServer = {
      ...c.api,
      letters: async () =>
        (await c.api.letters()).map((l) => ({ ...l, sealed: toBase64(randomBytes(80)) })),
    }
    expect(await c.sync({ api })).toEqual({ ok: false, problem: 'locked_out' })
    sameKeys(await c.keys.load(), c.saved)
  })

  it('makes the key change when it is due: every other device can open its letter', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const gone = relay.app('Old phone')
    const m = await machineOn(relay, app)
    relay.remove(gone.id)
    const t = await m.sync()
    expect(t).toMatchObject({ ok: true, self: { generation: 2 } })
    expect(posts(relay, 'POST', /\/rekey$/)).toBe(1)
    const stored = await m.keys.load()
    expect(stored?.generation).toBe(2)
    expect(stored?.next).toBeUndefined()
    const seen = await appSync(app)
    expect(seen.map((d) => d.id).sort()).toEqual([app.id, m.id].sort())
    expect(seen.every((d) => d.generation === 2)).toBe(true)
    expect(m.events).toContain('trust.rekey')
  })

  it("loses the race for the key change and reads the winner's letter instead", async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const gone = relay.app('Old phone')
    const a = await machineOn(relay, app, 'a')
    const b = await machineOn(relay, app, 'b')
    relay.remove(gone.id)
    let tried = 0
    const api: MachineServer = {
      ...a.api,
      rekey: async (body) => {
        tried++
        if (tried === 1) await b.sync() // b posts first
        await a.api.rekey(body)
      },
    }
    const t = await a.sync({ api })
    expect(tried).toBe(1)
    expect(t).toMatchObject({ ok: true, self: { generation: 2 } })
    const stored = await a.keys.load()
    expect(stored?.next).toBeUndefined()
    expect(stored?.accountKey).toEqual((await b.keys.load())?.accountKey)
  })

  it('a key change refused three times waits for the next sync, and no_change_due drops it', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const gone = relay.app('Old phone')
    const m = await machineOn(relay, app)
    relay.remove(gone.id)
    relay.refuse('POST', '/v1/machines/rekey', { status: 409, code: 'generation_conflict' }, 3)
    expect(await m.sync()).toMatchObject({ ok: true, self: { generation: 1 } })
    expect(posts(relay, 'POST', /\/rekey$/)).toBe(3)
    expect((await m.keys.load())?.next).toBeUndefined()

    relay.refuse('POST', '/v1/machines/rekey', { status: 409, code: 'no_change_due' }, 1)
    expect(await m.sync()).toMatchObject({ ok: true, self: { generation: 1 } })
    expect(posts(relay, 'POST', /\/rekey$/)).toBe(4)
    expect((await m.keys.load())?.next).toBeUndefined()
  })

  it('a crash between the post and the save loses nothing', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const second = relay.app('Tablet')
    const third = relay.app('Watch')
    const m = await machineOn(relay, app)

    // The post lands, then the machine dies before it saves the new key.
    relay.remove(second.id)
    const landed: MachineServer = {
      ...m.api,
      rekey: async (body) => {
        await m.api.rekey(body)
        throw new Error('crash')
      },
    }
    await expect(m.sync({ api: landed })).rejects.toThrow('crash')
    expect((await m.keys.load())?.next?.generation).toBe(2)
    expect(await m.sync()).toMatchObject({ ok: true, self: { generation: 2 } })
    expect(await m.keys.load()).toMatchObject({ generation: 2 })
    expect((await m.keys.load())?.next).toBeUndefined()

    // The machine dies before the post lands: the directory is still at the old generation.
    relay.remove(third.id)
    let held: Parameters<MachineServer['rekey']>[0] | undefined
    const lost: MachineServer = {
      ...m.api,
      rekey: async (body) => {
        held = body
        throw new Error('crash')
      },
    }
    await expect(m.sync({ api: lost })).rejects.toThrow('crash')
    const before = posts(relay, 'POST', /\/rekey$/)
    expect(await m.sync()).toMatchObject({ ok: true, self: { generation: 2 } })
    expect(posts(relay, 'POST', /\/rekey$/)).toBe(before)
    expect((await m.keys.load())?.next?.generation).toBe(3)

    await m.api.rekey(held as NonNullable<typeof held>)
    expect(await m.sync()).toMatchObject({ ok: true, self: { generation: 3 } })
    expect(await m.keys.load()).toMatchObject({ generation: 3 })
    expect((await m.keys.load())?.next).toBeUndefined()
  })

  it('a key change saved more than ten minutes ago and never seen is made again', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const gone = relay.app('Old phone')
    const m = await machineOn(relay, app)
    relay.remove(gone.id)
    await m.keys.save({
      ...m.saved,
      next: { accountKey: randomBytes(32), generation: 2, at: Date.now() - 11 * 60_000 },
    })
    expect(await m.sync()).toMatchObject({ ok: true, self: { generation: 2 } })
    expect(posts(relay, 'POST', /\/rekey$/)).toBe(1)
    expect((await appSync(app)).map((d) => d.id)).toContain(m.id)
  })

  it("never deletes the keys on the server's word", async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    let removed = 0
    const keys: Store = {
      ...m.keys,
      remove: async () => {
        removed++
      },
    }
    relay.remove(m.id)
    expect(await m.sync({ keys })).toEqual({ ok: false, problem: 'signed_out' })
    m.token = relay.terminal().token
    expect(await m.sync({ keys })).toEqual({ ok: false, problem: 'removed' })
    expect(removed).toBe(0)
    sameKeys(await m.keys.load(), m.saved)
    expect(posts(relay, 'DELETE', /\/devices\//)).toBe(0)
  })

  it('a rekey whose answer never came is not lost: the server commits late and the machine is not locked out', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const gone = relay.app('Old phone')
    const m = await machineOn(relay, app)
    relay.remove(gone.id)
    let held: Parameters<MachineServer['rekey']>[0] | undefined
    const slow: MachineServer = {
      ...m.api,
      rekey: async (body) => {
        held = body
        throw new PolytropeError(0, 'unreachable', 'Polytrope did not answer in time.')
      },
    }
    await expect(m.sync({ api: slow })).rejects.toMatchObject({ code: 'unreachable' })
    await m.api.rekey(held as NonNullable<typeof held>) // the server applies it after all
    const t = await m.sync()
    expect(t).toMatchObject({ ok: true, self: { generation: 2 } })
    expect(await m.keys.load()).toMatchObject({ generation: 2 })
    expect((await m.keys.load())?.next).toBeUndefined()
    expect(posts(relay, 'POST', /\/rekey$/)).toBe(1)
    expect((await appSync(app)).map((d) => d.id)).toContain(m.id)
  })

  it('a rekey whose answer never came, then another key change: its own key opens the way, as no letter is sent to it', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const second = relay.app('Tablet')
    const third = relay.app('Watch')
    const m = await machineOn(relay, app, 'a')
    const other = await machineOn(relay, app, 'b')
    relay.remove(second.id)
    let held: Parameters<MachineServer['rekey']>[0] | undefined
    const slow: MachineServer = {
      ...m.api,
      rekey: async (body) => {
        held = body
        throw new PolytropeError(0, 'unreachable', 'Polytrope did not answer in time.')
      },
    }
    await expect(m.sync({ api: slow })).rejects.toMatchObject({ code: 'unreachable' })
    await m.api.rekey(held as NonNullable<typeof held>) // the server applies it after all
    relay.remove(third.id)
    expect(await other.sync()).toMatchObject({ ok: true, self: { generation: 3 } })

    const t = await m.sync()
    expect(t).toMatchObject({ ok: true, self: { generation: 3 } })
    if (!t.ok) return
    expect(t.devices.map((d) => d.id).sort()).toEqual([app.id, m.id, other.id].sort())
    const stored = await m.keys.load()
    expect(stored).toMatchObject({ generation: 3 })
    expect(stored?.next).toBeUndefined()
    expect(stored?.accountKey).toEqual((await other.keys.load())?.accountKey)
  })

  it('a held key change that never landed is no key for the generation another device made: locked_out, nothing trusted', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const second = relay.app('Tablet')
    const third = relay.app('Watch')
    const m = await machineOn(relay, app, 'a')
    const other = await machineOn(relay, app, 'b')
    relay.remove(second.id)
    const lost: MachineServer = {
      ...m.api,
      rekey: async () => {
        throw new PolytropeError(0, 'unreachable', 'Polytrope did not answer in time.')
      },
    }
    await expect(m.sync({ api: lost })).rejects.toMatchObject({ code: 'unreachable' })
    expect((await m.keys.load())?.next?.generation).toBe(2)
    expect(await other.sync()).toMatchObject({ ok: true, self: { generation: 2 } })
    await m.api.letterRead(2) // its letter of generation 2 is gone: only the held guess is left
    relay.remove(third.id)
    expect(await other.sync()).toMatchObject({ ok: true, self: { generation: 3 } })

    expect(await m.sync()).toEqual({ ok: false, problem: 'locked_out' })
    sameKeys(await m.keys.load(), m.saved)
    expect(m.events.filter((e) => e.startsWith('trust.next') || e === 'trust.letter')).toEqual([])
  })

  it("a held key change that never landed gives way to another device's letter for that generation", async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const second = relay.app('Tablet')
    const third = relay.app('Watch')
    const m = await machineOn(relay, app, 'a')
    const other = await machineOn(relay, app, 'b')
    relay.remove(second.id)
    const lost: MachineServer = {
      ...m.api,
      rekey: async () => {
        throw new PolytropeError(0, 'unreachable', 'Polytrope did not answer in time.')
      },
    }
    await expect(m.sync({ api: lost })).rejects.toMatchObject({ code: 'unreachable' })
    expect((await m.keys.load())?.next?.generation).toBe(2)
    expect(await other.sync()).toMatchObject({ ok: true, self: { generation: 2 } })
    relay.remove(third.id)
    expect(await other.sync()).toMatchObject({ ok: true, self: { generation: 3 } })

    expect(await m.sync()).toMatchObject({ ok: true, self: { generation: 3 } })
    const stored = await m.keys.load()
    expect(stored?.next).toBeUndefined()
    expect(stored?.accountKey).toEqual((await other.keys.load())?.accountKey)
  })

  it('keys that cannot be read are an error to try again, never not_paired', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    let removed = 0
    const keys: Store = {
      ...m.keys,
      load: async () => {
        throw new SecretUnreadable('the keychain cannot be read now')
      },
      remove: async () => {
        removed++
      },
    }
    const before = relay.requests.length
    await expect(m.sync({ keys })).rejects.toBeInstanceOf(SecretUnreadable)
    expect(relay.requests.length).toBe(before)
    expect(removed).toBe(0)
  })

  it("switched off: the directory still answers and the claim's 409 feature_off says off", async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const m = await machineOn(relay, app)
    relay.switchOff(true)
    expect(await m.sync()).toMatchObject({ ok: true })
    m.signInAgain()
    expect(await m.sync()).toEqual({ ok: false, problem: 'off' })
    expect(posts(relay, 'POST', /\/claim$/)).toBe(1)
    sameKeys(await m.keys.load(), m.saved)
  })
})
