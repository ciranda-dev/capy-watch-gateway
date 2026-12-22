const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const createTestnet = require('hyperdht/testnet')
const HyperDHT = require('hyperdht')
const ProtomuxRPC = require('protomux-rpc')
const cenc = require('compact-encoding')
const Corestore = require('corestore')
const blindPush = require('blind-push')
const { ForwardPushRequest } = require('blind-push/encodings')
const { Apns } = require('../lib/apns')
const { Registry } = require('../lib/registry')
const { PushForwarder, startReceiver } = require('../lib/push')
const { PUSH } = require('../lib/limits')
const { FakeClock } = require('./helpers/clock')
const { makeKey, fakeApns } = require('./helpers/fake-apns')

const WATCH = 'c3'.repeat(32)
const OTHER_WATCH = 'd4'.repeat(32)
const PHONE = 'e5'.repeat(32)

async function setup(t) {
  const testnet = await createTestnet(10) // with 3 nodes the connect is HOLEPUNCH_ABORTED
  t.teardown(() => testnet.destroy(), { order: 5000 })
  const clock = new FakeClock()
  const key = makeKey(t)
  const apple = await fakeApns(t, key.publicKey)
  const apns = new Apns({ keyPath: key.keyPath, keyId: 'TEST000001', teamId: 'TEAM000001', topic: 'dev.ciranda.capy.watchkitapp', voipTopic: 'dev.ciranda.capy.voip', origin: apple.origin, clock })
  t.teardown(() => apns.close())
  const registry = new Registry({ clock })
  const voip = new Registry({ clock })
  const errors = []
  const forwarder = new PushForwarder({ registry, apns, voip, clock, onError: (e) => errors.push(e) })
  const dht = new HyperDHT({ bootstrap: testnet.bootstrap, keyPair: HyperDHT.keyPair(b4a.alloc(32, 7)) })
  const receiver = startReceiver({ dht, forwarder, apnsTopic: 'dev.ciranda.capy.watchkitapp', notification: { title: 'Capy', body: 'Something new' } })
  await receiver.ready()
  t.teardown(
    async () => {
      await receiver.close()
      await dht.destroy()
    },
    { order: 3000 }
  )

  const peerDht = new HyperDHT({ bootstrap: testnet.bootstrap })
  t.teardown(() => peerDht.destroy(), { order: 4000 })
  const stream = peerDht.connect(receiver.publicKey)
  stream.on('error', () => {})
  await stream.opened
  const rpc = new ProtomuxRPC(stream, { id: receiver.publicKey, valueEncoding: null })
  await rpc.fullyOpened()
  const forward = (push) => rpc.request('forward-push', { payload: push }, { requestEncoding: ForwardPushRequest, responseEncoding: cenc.none })

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capy-watch-push-'))
  const store = new Corestore(dir)
  t.teardown(async () => {
    await store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  const core = store.get({ name: 'writer' })
  await core.ready()
  await core.append([b4a.from('an encrypted block, fake'), b4a.from('another one, fake')])
  const pushKey = crypto.hash([crypto.namespace('capy/push', 3)[2], b4a.alloc(32, 1), b4a.alloc(32, 2)]) // a fake 'watch' kind
  const topic = b4a.toString(crypto.discoveryKey(pushKey), 'hex')
  return { testnet, clock, apple, apns, registry, voip, errors, forwarder, receiver, forward, store, core, pushKey, topic }
}

test('push: a forward-push from a blind peer goes to the registered watch through APNs, and opens there', async (t) => {
  const { apple, registry, forward, store, core, pushKey, topic, forwarder, receiver } = await setup(t)
  registry.register(WATCH, [topic])
  t.ok(b4a.isBuffer(receiver.publicKey) && receiver.publicKey.byteLength === 32, 'the key blind peers are given')

  const push = await blindPush.createNotification(core, { roomKey: pushKey })
  t.is(b4a.toString(push.discoveryKey, 'hex'), topic, "the push's topic is the push key's discovery key")
  await forward(push)

  t.is(apple.requests.length, 1, 'one push to Apple')
  const req = apple.requests[0]
  t.is(req.token, WATCH)
  t.is(req.headers['apns-topic'], 'dev.ciranda.capy.watchkitapp')
  t.is(req.body.aps['mutable-content'], 1)
  t.is(req.body.aps.category, 'room_message')
  t.is(req.body.aps['thread-id'], b4a.toString(push.discoveryKey, 'base64'))
  t.is(req.body.payload, b4a.toString(blindPush.encode(push), 'base64'), "blind-push's encoded push, as base64")
  t.ok(b4a.byteLength(JSON.stringify(req.body)) < 4096)

  const received = blindPush.decode(b4a.from(req.body.payload, 'base64'))
  await core.setUserData('referrer', pushKey) // readNotification's own check; the kit uses the room's writer set instead
  // blind-push's README gives readNotification this store as its argument (NOTES.md)
  const hcStore = core.state.storage.store
  const read = await blindPush.readNotification(hcStore, pushKey, received.payload)
  t.ok(read, 'the proof opens and verifies')
  t.is(read.result.block.index, 1)
  t.alike(read.result.block.value, b4a.from('another one, fake'))
  t.is(await blindPush.readNotification(hcStore, b4a.alloc(32, 9), received.payload), null, 'another key opens nothing')
  void store
  t.is(forwarder.stats.delivered, 1)
})

test('push: a topic no watch listens to sends nothing; a gone token is deleted; two watches both get it', async (t) => {
  const { apple, registry, forward, core, pushKey, topic, forwarder } = await setup(t)
  const push = await blindPush.createNotification(core, { roomKey: pushKey })
  await forward(push)
  t.is(apple.requests.length, 0, 'nobody registered: nothing sent')
  t.is(forwarder.stats.noWatch, 1)

  registry.register(WATCH, [topic])
  registry.register(OTHER_WATCH, [topic])
  apple.answer(OTHER_WATCH, { status: 410, reason: 'Unregistered' })
  await forward(push)
  t.is(apple.requests.length, 2, 'both watches asked')
  t.alike(registry.tokensFor(topic), [WATCH], 'the unregistered token is deleted')
  t.is(forwarder.stats.gone, 1)
})

test('push: a phone registered for VoIP on the topic gets a voip push, a watch on it its alert', async (t) => {
  const { apple, clock, registry, voip, errors, forward, core, pushKey, topic, forwarder } = await setup(t)
  registry.register(WATCH, [topic])
  voip.register(PHONE, [topic])
  const push = await blindPush.createNotification(core, { roomKey: pushKey })
  await forward(push)
  t.is(apple.requests.length, 2)
  const ring = apple.requests.find((r) => r.token === PHONE)
  t.is(ring.headers['apns-push-type'], 'voip')
  t.is(ring.headers['apns-topic'], 'dev.ciranda.capy.voip')
  t.alike(ring.body, { aps: {}, topic, payload: b4a.toString(blindPush.encode(push), 'base64') })
  const alert = apple.requests.find((r) => r.token === WATCH)
  t.is(alert.headers['apns-push-type'], 'alert')
  t.is(alert.headers['apns-topic'], 'dev.ciranda.capy.watchkitapp')

  await forward(push)
  t.is(apple.requests.length, 3, 'the same call forwarded again within 10 s: the watch only, no second ring')
  t.is(forwarder.stats.repeated, 1)

  await clock.advance(10 * 1000)
  apple.answer(PHONE, { status: 410, reason: 'Unregistered' })
  apple.answer(WATCH, { status: 400, reason: 'BadDeviceToken' })
  await forward(push)
  t.is(apple.requests.length, 5, 'rings again after 10 s')
  t.alike(voip.tokensFor(topic), [], 'a gone VoIP token is deleted')
  t.alike(registry.tokensFor(topic), [WATCH], 'from its own registry only')
  t.alike(errors, ['apns BadDeviceToken'], "a refusal is reported by Apple's reason, never the token")
})

test('push: a ring topic only phones registered rings them', async (t) => {
  const { apple, voip, forward, core, pushKey, topic, forwarder } = await setup(t)
  voip.register(PHONE, [topic])
  await forward(await blindPush.createNotification(core, { roomKey: pushKey }))
  t.is(apple.requests.length, 1)
  t.is(apple.requests[0].headers['apns-push-type'], 'voip')
  t.is(forwarder.stats.delivered, 1)
  t.is(forwarder.stats.noWatch, 0)

  const other = await setup(t)
  other.voip.register(PHONE, [other.topic])
  other.apple.answer(PHONE, { status: 500, reason: 'InternalServerError' }, { status: 200 })
  const call = await blindPush.createNotification(other.core, { roomKey: other.pushKey })
  await other.forward(call)
  await other.forward(call)
  t.is(other.apple.requests.length, 2, 'a ring Apple failed leaves the next copy of the call free to ring')
  t.is(other.forwarder.stats.delivered, 1)
})

test('push: the forwarder refuses malformed messages and caps the rate to Apple', async (t) => {
  const clock = new FakeClock()
  const registry = new Registry({ clock })
  const sent = []
  const apns = { send: async (token) => (sent.push(token), { ok: true }) }
  const forwarder = new PushForwarder({ registry, apns, clock, limits: { ...PUSH, MAX_FORWARDS_PER_SECOND: 2 } })
  const topic = 'ab'.repeat(32)
  for (let i = 0; i < 3; i++) registry.register(String(i).repeat(64), [topic])
  const msg = (over = {}) => ({ topic, apns: { payload: { aps: { threadId: 'dA==' }, payload: 'AAAA', ...over } } })
  await forwarder.send({ topic: 'nope' })
  await forwarder.send(msg({ payload: 'not base64!' }))
  await forwarder.send(null)
  t.is(forwarder.stats.refused, 3)
  await forwarder.send(msg())
  t.is(sent.length, 2, 'two a second')
  t.is(forwarder.stats.dropped, 1)
  await clock.advance(1000)
  await forwarder.send(msg())
  t.is(sent.length, 4, 'the next second')
})

test('push: a ring that times out frees only its own mark, is logged by its reason, and a stop logs nothing', async (t) => {
  const clock = new FakeClock()
  const key = makeKey(t)
  const apple = await fakeApns(t, key.publicKey)
  const apns = new Apns({ keyPath: key.keyPath, keyId: 'TEST000001', teamId: 'TEAM000001', topic: 'dev.ciranda.capy.watchkitapp', voipTopic: 'dev.ciranda.capy.voip', origin: apple.origin, clock })
  const registry = new Registry({ clock })
  const voip = new Registry({ clock })
  const errors = []
  const forwarder = new PushForwarder({ registry, apns, voip, clock, limits: { ...PUSH, RING_GAP: 5000 }, onError: (e) => errors.push(e) })
  const topic = 'ab'.repeat(32)
  voip.register(PHONE, [topic])
  const msg = { topic, apns: { payload: { aps: { threadId: 'dA==' }, payload: 'AAAA' } } }
  apple.hang()
  const a = forwarder.send(msg)
  while (apple.requests.length < 1) await new Promise((resolve) => setImmediate(resolve))
  await clock.advance(6000)
  const b = forwarder.send(msg)
  while (apple.requests.length < 2) await new Promise((resolve) => setImmediate(resolve))
  await clock.advance(4000)
  await a
  t.alike(errors, ['apns voip timeout'], 'the timeout is logged by its reason')
  await forwarder.send(msg)
  t.is(forwarder.stats.repeated, 1, "the later ring's mark is kept: its copy does not ring again")
  await clock.advance(10000)
  await b
  apns.close()
  await forwarder.send(msg)
  t.is(errors.length, 2, 'a send after the stop logs nothing')
})
