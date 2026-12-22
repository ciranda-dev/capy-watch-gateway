const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const createTestnet = require('hyperdht/testnet')
const b4a = require('b4a')
const dgram = require('dgram')
const { spawn } = require('child_process')
const RelayedDHT = require('@ciranda/dht-relay')
const Stream = require('@ciranda/dht-relay-http')
const { createGateway } = require('../index')
const { RELAY, PUSH, HOUSEKEEPING_EVERY } = require('../lib/limits')
const { FakeClock } = require('./helpers/clock')
const { modeOf, posix } = require('./helpers/mode')
const { makeKey, fakeApns } = require('./helpers/fake-apns')
const { call } = require('./helpers/server')

function storageDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capy-watch-gateway-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }), { order: 6000 })
  return dir
}

function bindUdp(port) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4')
    socket.once('error', (err) => resolve(err.code))
    socket.bind(port, '127.0.0.1', () => {
      const bound = socket.address().port
      socket.close(() => resolve(port === 0 ? bound : 'ok'))
    })
  })
}

test('gateway: starts from its config, relays, keeps its key, its files 0600, and stops clean', async (t) => {
  const testnet = await createTestnet(10)
  t.teardown(() => testnet.destroy(), { order: 5000 })
  const key = makeKey(t)
  const apple = await fakeApns(t, key.publicKey)
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'capy-watch-gateway-'))
  t.teardown(() => fs.rmSync(storage, { recursive: true, force: true }), { order: 6000 })
  const config = {
    listen: { host: '127.0.0.1', port: 0 },
    trustProxy: true,
    storage,
    dht: { bootstrap: testnet.bootstrap },
    push: {
      enabled: true,
      apns: { keyPath: key.keyPath, keyId: 'TEST000001', teamId: 'TEAM000001', topic: 'dev.ciranda.capy.watchkitapp', origin: apple.origin },
      alert: { title: 'Capy', body: 'Something new' }
    }
  }
  const errors = []
  const clock = new FakeClock()
  const gateway = await createGateway(config, { clock, onError: (e) => errors.push(e) })
  const address = await gateway.listen()
  const base = `http://127.0.0.1:${address.port}`
  t.ok(/^[0-9a-f]{64}$/.test(gateway.pushGatewayKey), 'a push gateway key')
  t.is(modeOf(storage), posix(0o700), 'storage 0700')
  t.is(modeOf(path.join(storage, 'push-gateway.seed')), posix(0o600), 'seed 0600')

  const reg = await call(base, 'POST', '/v1/push/register', { json: { token: 'ab'.repeat(32), topics: ['cd'.repeat(32)] } })
  t.is(reg.status, 200)

  const server = testnet.createNode().createServer((socket) => socket.on('error', () => {}).end('through the relay'))
  await server.listen()
  const relayed = new RelayedDHT(new Stream(base + RELAY.PATH, { fetch }), { custodial: false })
  const socket = relayed.connect(server.publicKey)
  const got = await new Promise((resolve, reject) => {
    socket.on('data', (data) => resolve(b4a.toString(data)))
    socket.on('error', reject)
  })
  t.is(got, 'through the relay')
  socket.destroy()
  await relayed.destroy()
  await server.close()

  await gateway.close()
  t.is(modeOf(path.join(storage, 'registry.json')), posix(0o600), 'registry written at close, 0600')

  const again = await createGateway(config, { clock })
  t.is(again.pushGatewayKey, gateway.pushGatewayKey, 'the same key after a restart')
  t.alike(again.registry.tokensFor('cd'.repeat(32)), ['ab'.repeat(32)], 'the registration survives a restart')
  await again.close()
  t.alike(errors, [])
})

test('gateway: VoIP is on only with push.voip, keeps its registrations in voip.json 0600 across a restart', async (t) => {
  const testnet = await createTestnet(3)
  t.teardown(() => testnet.destroy(), { order: 5000 })
  const key = makeKey(t)
  const apple = await fakeApns(t, key.publicKey)
  const storage = storageDir(t)
  const apns = { keyPath: key.keyPath, keyId: 'TEST000001', teamId: 'TEAM000001', topic: 'dev.ciranda.capy.watchkitapp', origin: apple.origin }
  const config = (voip) => ({ listen: { host: '127.0.0.1', port: 0 }, storage, dht: { bootstrap: testnet.bootstrap }, push: { enabled: true, apns, ...(voip ? { voip } : {}) } })
  const clock = new FakeClock()
  const start = async (c) => {
    const gateway = await createGateway(c, { clock })
    return { gateway, base: 'http://127.0.0.1:' + (await gateway.listen()).port }
  }
  const phone = { token: 'e5'.repeat(32), topics: ['cd'.repeat(32)] }

  const off = await start(config(null))
  t.is((await call(off.base, 'POST', '/v1/push/voip', { json: phone })).status, 404, 'no VoIP without push.voip')
  t.is(off.gateway.voipRegistry, null)
  await off.gateway.close()

  const on = await start(config({ topic: 'dev.ciranda.capy.voip' }))
  t.is((await call(on.base, 'POST', '/v1/push/voip', { json: phone })).status, 200)
  t.alike(on.gateway.registry.tokensFor(phone.topics[0]), [], 'not in the watch registry')
  await on.gateway.forwarder.send({ topic: phone.topics[0], apns: { payload: { aps: { threadId: 'dA==' }, payload: 'AAAA' } } })
  t.is(apple.requests.length, 1, 'a push for its topic rings it')
  t.is(apple.requests[0].token, phone.token)
  t.is(apple.requests[0].headers['apns-push-type'], 'voip')
  t.is(apple.requests[0].headers['apns-topic'], 'dev.ciranda.capy.voip')
  await on.gateway.close()
  t.is(modeOf(path.join(storage, 'voip.json')), posix(0o600), 'voip.json 0600')

  const again = await start(config({ topic: 'dev.ciranda.capy.voip' }))
  t.alike(again.gateway.voipRegistry.tokensFor(phone.topics[0]), [phone.token], 'kept across a restart')
  await clock.advance(PUSH.REGISTRATION_TTL + HOUSEKEEPING_EVERY)
  t.alike(again.gateway.voipRegistry.tokensFor(phone.topics[0]), [], 'dropped by the housekeeping after 30 days')
  await again.gateway.close()

  await t.exception(createGateway(config({}), { clock }), /push\.voip\.topic/)
  await t.exception(createGateway(config({ topic: 'dev.ciranda.capy' }), { clock }), /\.voip/, 'a topic without .voip')
})

test('gateway: a start that fails partway closes the DHT and the registry it opened', async (t) => {
  const testnet = await createTestnet(3)
  t.teardown(() => testnet.destroy(), { order: 5000 })
  const storage = storageDir(t)
  const clock = new FakeClock()
  const file = path.join(storage, 'registry.json')
  const expired = { t: ['cd'.repeat(32)], at: clock.now() - 31 * 24 * 60 * 60 * 1000 }
  fs.writeFileSync(file, JSON.stringify({ v: 1, tokens: { ['ab'.repeat(32)]: expired } }), { mode: 0o600 })
  const port = await bindUdp(0)
  const config = {
    storage,
    dht: { bootstrap: testnet.bootstrap, port, host: '127.0.0.1' },
    push: {
      enabled: true,
      apns: { keyPath: path.join(storage, 'missing.p8'), keyId: 'TEST000001', teamId: 'TEAM000001', topic: 'dev.ciranda.capy.watchkitapp' }
    }
  }
  await t.exception(createGateway(config, { clock }), /ENOENT/, 'the APNs key is missing')
  t.is(await bindUdp(port), 'ok', 'the DHT port is free again')
  t.is(clock.pending, 0, 'no timer left behind')
  t.alike(JSON.parse(fs.readFileSync(file, 'utf8')).tokens, {}, 'the registry was closed, the expired entry written out')
})

test("gateway: with the caller's DHT, close stops the push receiver listening on it", async (t) => {
  const testnet = await createTestnet(3)
  t.teardown(() => testnet.destroy(), { order: 5000 })
  const key = makeKey(t)
  const dht = testnet.createNode()
  const config = {
    storage: storageDir(t),
    push: {
      enabled: true,
      apns: { keyPath: key.keyPath, keyId: 'TEST000001', teamId: 'TEAM000001', topic: 'dev.ciranda.capy.watchkitapp' }
    }
  }
  const gateway = await createGateway(config, { clock: new FakeClock(), dht })
  t.is(dht.listening.size, 1, 'the receiver listens on it')
  await gateway.close()
  t.is(dht.listening.size, 0, 'and no longer after close')
  t.absent(dht.destroyed, "the caller's DHT is left running")
})

test('relay: sessions are counted per client as the rate limits count them, an IPv6 one by its /64', async (t) => {
  const testnet = await createTestnet(3)
  t.teardown(() => testnet.destroy(), { order: 5000 })
  const open = async (base, forwarded) => (await call(base, 'POST', RELAY.PATH, { headers: { 'x-forwarded-for': forwarded } })).status
  const start = async (trustProxy) => {
    const gateway = await createGateway({ storage: storageDir(t), listen: { host: '127.0.0.1', port: 0 }, trustProxy, dht: { bootstrap: testnet.bootstrap } }, { clock: new FakeClock() })
    t.teardown(() => gateway.close(), { order: 4000 })
    return 'http://127.0.0.1:' + (await gateway.listen()).port
  }

  const proxied = await start(true)
  for (let i = 1; i <= 8; i++) t.is(await open(proxied, '198.51.100.1, 2001:db8:1:2::' + i), 200)
  t.is(await open(proxied, '2001:db8:1:2::ff'), 429, 'a ninth from the same /64')
  t.is(await open(proxied, 'x'.repeat(600) + ', 2001:db8:1:2::1'), 429, 'a long header is still read by its last entry')
  t.is(await open(proxied, '2001:db8:1:3::1'), 200, 'another /64')
  for (let i = 1; i <= 8; i++) t.is(await open(proxied, '192.0.2.1:' + i), 200)
  t.is(await open(proxied, '192.0.2.1'), 429, 'an address with a port counts as the address')
  for (let i = 1; i <= 8; i++) t.is(await open(proxied, '[2001:db8:1:4::' + i + ']:443'), 200)
  t.is(await open(proxied, '2001:db8:1:4::ff'), 429, 'and a bracketed IPv6 one by its /64')
  for (let i = 1; i <= 8; i++) t.is(await open(proxied, 'not-an-address-' + i), 200)
  t.is(await open(proxied, 'another-name'), 429, 'what is no address shares one bucket, as in the rate limits')
  for (let i = 0; i < 4; i++) t.is(await open(proxied, '198.51.100.7'), 200)
  for (let i = 0; i < 4; i++) t.is(await open(proxied, '::ffff:198.51.100.7'), 200)
  t.is(await open(proxied, '198.51.100.7'), 429, 'an IPv4-mapped address counts as its IPv4 one')

  const direct = await start(false)
  for (let i = 1; i <= 8; i++) t.is(await open(direct, '203.0.113.' + i), 200)
  t.is(await open(direct, '203.0.113.9'), 429, 'without trustProxy the header is ignored')
})

test('relay: a noise reply nobody waits for leaves the gateway running', async (t) => {
  const testnet = await createTestnet(3)
  t.teardown(() => testnet.destroy(), { order: 5000 })
  const gateway = await createGateway({ storage: storageDir(t), listen: { host: '127.0.0.1', port: 0 }, dht: { bootstrap: testnet.bootstrap } }, { clock: new FakeClock() })
  t.teardown(() => gateway.close(), { order: 4000 })
  const base = 'http://127.0.0.1:' + (await gateway.listen()).port
  const server = testnet.createNode().createServer((socket) => socket.on('error', () => {}).end('through the relay'))
  await server.listen()
  t.teardown(() => server.close(), { order: 3000 })

  const relayed = new RelayedDHT(new Stream(base + RELAY.PATH, { fetch }), { custodial: false })
  t.teardown(() => relayed.destroy(), { order: 2000 })
  const asked = []
  relayed._protocol.on('noiseSend', (message) => asked.push(message.id))
  const socket = relayed.connect(server.publicKey).on('error', () => {})
  await new Promise((resolve) => socket.once('data', resolve))
  socket.destroy()
  t.ok(asked.length >= 1, 'a handshake asked through the relay')

  // what a client retrying its reply, or anyone, can send once the handshake is done
  relayed._protocol.noiseReply.send({ id: asked.at(-1), payload: b4a.alloc(0), isInitiator: true, complete: false, remotePublicKey: server.publicKey })

  // the same session: the gateway reads the stray reply before this connect
  const next = relayed.connect(server.publicKey)
  const got = await new Promise((resolve, reject) => next.once('data', (data) => resolve(b4a.toString(data))).once('error', reject))
  t.is(got, 'through the relay', 'the gateway still relays')
  next.destroy()
})

test('bin: a stop that fails prints the error by its name only and exits 1', async (t) => {
  const testnet = await createTestnet(3)
  t.teardown(() => testnet.destroy(), { order: 5000 })
  const key = makeKey(t)
  const storage = storageDir(t)
  const configFile = path.join(storage, 'config.json')
  const config = {
    listen: { host: '127.0.0.1', port: 0 },
    storage,
    dht: { bootstrap: testnet.bootstrap, host: '127.0.0.1' },
    push: {
      enabled: true,
      apns: { keyPath: key.keyPath, keyId: 'TEST000001', teamId: 'TEAM000001', topic: 'dev.ciranda.capy.watchkitapp' }
    }
  }
  fs.writeFileSync(configFile, JSON.stringify(config))
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'bin.js'), configFile], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.teardown(() => child.kill('SIGKILL'))
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (d) => (stdout += d))
  child.stderr.on('data', (d) => (stderr += d))
  let code = null
  const exited = new Promise((resolve) => child.on('exit', (c) => resolve((code = c))))
  while (!stdout.includes('push gateway key') && code === null) await new Promise((resolve) => setTimeout(resolve, 20))
  t.is(code, null, 'started: ' + stderr)
  const port = stdout.match(/listening on 127\.0\.0\.1:(\d+)/)[1]

  fs.mkdirSync(path.join(storage, 'registry.json', 'in-the-way'), { recursive: true }) // the registry can't be written
  const reg = await call('http://127.0.0.1:' + port, 'POST', '/v1/push/register', { json: { token: 'ab'.repeat(32), topics: ['cd'.repeat(32)] } })
  t.is(reg.status, 200)
  child.kill('SIGTERM')
  t.is(await exited, 1, 'exit 1')
  t.ok(/failed to stop: \w+/.test(stderr), 'says it failed to stop, by the error name')
  t.absent(stderr.includes(storage), 'no path')
  t.absent(stderr.includes('    at '), 'no stack')
})
