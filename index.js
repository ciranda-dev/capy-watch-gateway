// The gateway, put together from its parts by its config (DEPLOY.md):
// - relay: the HyperDHT relayed over plain HTTP for the watches (@ciranda/dht-relay-http), never
//   with custody: the keys stay on the watch and the relay forwards ciphertext (always on)
// - push: the token registry, APNs and the blind-push-gateway receiver on HyperDHT
// One HyperDHT node for the process; the push receiver listens on its default key pair (the key a
// blind peer's --push-gateway-key names).
const fs = require('fs')
const path = require('path')
const sodium = require('sodium-native')
const b4a = require('b4a')
const HyperDHT = require('hyperdht')
const { relay } = require('@ciranda/dht-relay')
const RelayServer = require('@ciranda/dht-relay-http/server')
const { systemClock } = require('./lib/clock')
const { RateLimiter } = require('./lib/ratelimit')
const { createServer } = require('./lib/http')
const { Registry } = require('./lib/registry')
const { Apns } = require('./lib/apns')
const { PushForwarder, startReceiver } = require('./lib/push')
const { pushRoutes } = require('./lib/push-routes')

const { HOUSEKEEPING_EVERY } = require('./lib/limits')

// A 32-byte seed kept in the storage directory, mode 0600, made on first start
function seedFile(dir, name) {
  const file = path.join(dir, name)
  try {
    const seed = fs.readFileSync(file)
    if (seed.byteLength !== 32) throw new Error(name + ' must be 32 bytes')
    fs.chmodSync(file, 0o600)
    return seed
  } catch (err) {
    if (err.code !== 'ENOENT') throw err
  }
  const seed = b4a.alloc(32)
  sodium.randombytes_buf(seed)
  fs.writeFileSync(file, seed, { mode: 0o600, flag: 'wx' })
  return seed
}

function checkConfig(config) {
  if (!config || typeof config !== 'object') throw new Error('config must be an object')
  if (typeof config.storage !== 'string' || !path.isAbsolute(config.storage)) throw new Error('config.storage must be an absolute path')
  const listen = config.listen || {}
  if (listen.host !== undefined && typeof listen.host !== 'string') throw new Error('config.listen.host must be a string')
  if (listen.port !== undefined && !Number.isInteger(listen.port)) throw new Error('config.listen.port must be an integer')
}

async function createGateway(config, { clock = systemClock, onError = () => {}, dht = null } = {}) {
  checkConfig(config)
  fs.mkdirSync(config.storage, { recursive: true, mode: 0o700 })
  fs.chmodSync(config.storage, 0o700)

  const rate = new RateLimiter(clock)
  const routes = []
  const closers = []

  const ownDht = dht === null
  if (ownDht) {
    const d = config.dht || {}
    dht = new HyperDHT({
      keyPair: HyperDHT.keyPair(seedFile(config.storage, 'push-gateway.seed')),
      ...(d.bootstrap ? { bootstrap: d.bootstrap } : {}),
      ...(Number.isInteger(d.port) ? { port: d.port } : {}),
      ...(typeof d.host === 'string' ? { host: d.host } : {})
    })
  }

  const relayServer = new RelayServer((stream) => relay(dht, stream), { behindProxy: !!config.trustProxy })

  let registry = null
  let apns = null
  let forwarder = null
  let receiver = null
  if (config.push && config.push.enabled) {
    try {
      registry = new Registry({ file: path.join(config.storage, 'registry.json'), clock, onError })
      registry.open()
      apns = new Apns({ ...config.push.apns, alert: config.push.alert, clock })
      forwarder = new PushForwarder({ registry, apns, clock })
      receiver = startReceiver({ dht, forwarder, apnsTopic: config.push.apns.topic, notification: config.push.alert })
      await receiver.ready()
    } catch (err) {
      if (receiver) {
        await receiver.close()
        await receiver.server.close()
      }
      if (apns) apns.close()
      registry.close()
      if (ownDht) await dht.destroy()
      throw err
    }
    routes.push(...pushRoutes({ registry }))
    closers.push(async () => {
      await receiver.close()
      // blind-push-gateway's close closes only its router, not the server it made on the DHT
      await receiver.server.close()
      apns.close()
      registry.close()
    })
  }

  const server = createServer({ routes, rate, relay: relayServer, trustProxy: !!config.trustProxy, onError })

  let sweeper = null
  const sweep = () => {
    rate.sweep()
    if (registry) registry.sweep()
    sweeper = clock.setTimeout(sweep, HOUSEKEEPING_EVERY)
  }
  sweeper = clock.setTimeout(sweep, HOUSEKEEPING_EVERY)

  return {
    server,
    rate,
    relay: relayServer,
    registry,
    forwarder,
    dht,
    // the key blind peers are started with (--push-gateway-key), hex
    pushGatewayKey: receiver ? b4a.toString(receiver.publicKey, 'hex') : null,
    listen() {
      const { host = '127.0.0.1', port = 8443 } = config.listen || {}
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          resolve(server.address())
        })
      })
    },
    async close() {
      clock.clearTimeout(sweeper)
      relayServer.destroy()
      await new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
      for (const c of closers.reverse()) await c()
      if (ownDht) await dht.destroy()
    }
  }
}

module.exports = { createGateway, seedFile }
