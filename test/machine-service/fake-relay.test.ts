import { afterEach, describe, expect, it } from 'vitest'
import { machineServer } from '../../src/machine-service/server'
import {
  acceptChannel,
  type Channel,
  type ChannelSelf,
  type FromMachine,
  ProtocolError,
  type ProvenDevice,
  toMachineSchema,
  verifyDevices,
} from '../../src/machines'
import { type FakeRelay, fakeRelay, newDevicePairing } from './fake-relay'

let relay: FakeRelay | undefined
afterEach(async () => {
  await relay?.close()
  relay = undefined
})
const server = (r: FakeRelay, token: string) =>
  machineServer({ server: r.url, token: async () => token })

/** A machine paired through the relay, listening on its stream and answering what an app asks. */
async function machineOn(r: FakeRelay, approver: ReturnType<FakeRelay['app']>) {
  const { token } = r.terminal()
  const pairing = await newDevicePairing(r.url, token, {
    kind: 'machine',
    name: 'box',
    system: 'linux',
  })
  expect(await approver.approve(pairing.code)).toBe('done')
  const me = await pairing.done
  const api = server(r, token)
  const self: ChannelSelf = {
    id: me.id,
    kind: 'machine',
    keyPair: me.keyPair,
    accountKey: me.accountKey,
    generation: me.generation,
  }
  const heard: unknown[] = []
  let channel: Channel | undefined
  const stop = new AbortController()
  const loop = (async () => {
    for await (const e of api.stream(stop.signal)) {
      if (e.event !== 'frame') continue
      const kind = e.frame[1]
      if (kind === 1) {
        const open = acceptChannel(self, e.frame, me.devices)
        channel = open.channel
        await api.post(open.welcome)
      } else if (channel) {
        const message = channel.open(e.frame)
        if (message === undefined) continue
        heard.push(message)
        const { id } = toMachineSchema.parse(message)
        const answer: FromMachine = { type: 'ok', re: id }
        for (const f of channel.seal(answer)) await api.post(f)
      }
    }
  })().catch((e) => {
    if (!(e instanceof ProtocolError)) throw e
  })
  const say = async (m: FromMachine) => {
    for (const f of (channel as Channel).seal(m)) await api.post(f)
  }
  return { me, api, heard, say, stop: () => stop.abort(), loop }
}

describe('fakeRelay', () => {
  it('a new device pairs through it with the right code, and fails with a wrong one', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const { token } = relay.terminal()
    const pairing = await newDevicePairing(relay.url, token, {
      kind: 'machine',
      name: 'box',
      system: 'linux',
    })
    const wrong = pairing.code === '000000' ? '111111' : '000000'
    expect(await app.approve(wrong)).toBe('wrong')
    expect(await app.approve(pairing.code)).toBe('done')
    const me = await pairing.done
    const dir = await server(relay, token).directory()
    expect(dir.self).toBe(me.id)
    expect(dir.devices.map((d) => d.name).sort()).toEqual(['Phone', 'box'])
    expect(verifyDevices(me.accountKey, me.generation, me.devices as ProvenDevice[])).toHaveLength(
      2,
    )
    // three wrong tries end it
    const other = relay.terminal()
    const second = await newDevicePairing(relay.url, other.token, {
      kind: 'machine',
      name: 'two',
      system: 'linux',
    })
    const settled = second.done.then(
      () => 'done',
      () => 'failed',
    )
    expect(await app.approve(wrong === second.code ? '222222' : wrong)).toBe('wrong')
    expect(await app.approve(wrong === second.code ? '222222' : wrong)).toBe('wrong')
    await expect(app.approve(wrong === second.code ? '222222' : wrong)).rejects.toThrow()
    expect(await settled).toBe('failed')
  })

  it('an app and a machine row open a channel through it, both ways', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const machine = await machineOn(relay, app)
    await app.open(machine.me.id)
    const id = app.send({ type: 'machine.read', protocol: 1, app: 'test' })
    expect(await app.next('ok', { re: id })).toMatchObject({ type: 'ok', re: id })
    expect(machine.heard).toHaveLength(1)
    await machine.say({ type: 'ok', re: 'from-machine' })
    expect(await app.next('ok', { re: 'from-machine' })).toMatchObject({ re: 'from-machine' })
    app.close()
    machine.stop()
    await machine.loop
  })

  it('refusals, removal, a switched-off feature and a cut stream behave as the server does', async () => {
    relay = await fakeRelay()
    const app = relay.app('Phone')
    const machine = await machineOn(relay, app)
    relay.refuse(
      'POST',
      '/v1/machines/doorbell',
      { status: 429, code: 'rate_limited', retryAfterS: 3 },
      1,
    )
    await expect(machine.api.ring({ running: 1, waiting: 0 })).rejects.toMatchObject({
      status: 429,
      retryAfterS: 3,
    })
    await machine.api.ring({ running: 1, waiting: 2 })
    expect(relay.rings).toEqual([{ running: 1, waiting: 2 }])
    relay.switchOff(true)
    expect((await machine.api.directory()).devices).toHaveLength(2)
    await expect(machine.api.pairings()).rejects.toMatchObject({ status: 409, code: 'feature_off' })
    relay.switchOff(false)
    expect(await machine.api.pairings()).toEqual([])
    const gone = relay.terminal()
    relay.signOut(gone.token)
    await expect(server(relay, gone.token).directory()).rejects.toMatchObject({ status: 401 })
    relay.remove(machine.me.id)
    await machine.loop
    await expect(machine.api.letters()).rejects.toMatchObject({ status: 401 })
  })
})
