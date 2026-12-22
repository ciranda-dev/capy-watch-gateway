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
  const voip = config.push && config.push.voip
  if (voip && (typeof voip.topic !== 'string' || !/^[A-Za-z0-9.-]{1,150}\.voip$/.test(voip.topic))) {
    throw new Error("config.push.voip.topic must be the phone app's bundle id and .voip")
  }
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

  // lib/http.js writes the X-Forwarded-For it counts sessions by
  const relayServer = new RelayServer((stream) => relay(dht, stream), { behindProxy: true })

  let registry = null
  let apns = null
  let voip = null
  let forwarder = null
  let receiver = null
  if (config.push && config.push.enabled) {
    try {
      registry = new Registry({ file: path.join(config.storage, 'registry.json'), clock, onError })
      registry.open()
      if (config.push.voip) {
        voip = new Registry({ file: path.join(config.storage, 'voip.json'), clock, onError })
        voip.open()
      }
      apns = new Apns({ ...config.push.apns, voipTopic: config.push.voip ? config.push.voip.topic : null, alert: config.push.alert, clock })
      forwarder = new PushForwarder({ registry, apns, voip, clock, onError })
      receiver = startReceiver({ dht, forwarder, apnsTopic: config.push.apns.topic, notification: config.push.alert })
      await receiver.ready()
    } catch (err) {
      if (receiver) {
        await receiver.close()
        await receiver.server.close()
      }
      if (apns) apns.close()
      for (const r of [voip, registry]) {
        try {
          if (r) r.close()
        } catch {} // the error that stopped the start is the one to see
      }
      if (ownDht) await dht.destroy()
      throw err
    }
    routes.push(...pushRoutes({ registry }))
    if (voip) routes.push(...pushRoutes({ registry: voip, name: 'voip' }))
    closers.push(async () => {
      await receiver.close()
      // blind-push-gateway's close closes only its router, not the server it made on the DHT
      await receiver.server.close()
      apns.close()
      // each registry is written even when the other can't be
      let failed = null
      for (const r of [voip, registry]) {
        try {
          if (r) r.close()
        } catch (err) {
          failed = failed || err
        }
      }
      if (failed) throw failed
    })
  }

  const server = createServer({ routes, rate, relay: relayServer, trustProxy: !!config.trustProxy, onError })

  let sweeper = null
  const sweep = () => {
    rate.sweep()
    if (registry) registry.sweep()
    if (voip) voip.sweep()
    if (forwarder) forwarder.sweep()
    sweeper = clock.setTimeout(sweep, HOUSEKEEPING_EVERY)
  }
  sweeper = clock.setTimeout(sweep, HOUSEKEEPING_EVERY)

  return {
    server,
    rate,
    registry,
    voipRegistry: voip,
    forwarder,
    dht,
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
