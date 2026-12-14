// The blind-peer-facing push receiver. Holepunch's blind-push-gateway (1.0.0) takes an
// `externalPushService` with an async send(message) (its README, "API"): it listens on HyperDHT
// for `forward-push` requests from blind peers (a blind peer started with --push-gateway-key set to
// our DHT key), turns each into a message shaped for Firebase, and hands it to that service. The
// service here is not Firebase: it looks up the watches registered for the message's topic and
// sends each one the push through APNs directly. Nothing of a push is kept or logged.
const BlindPushGateway = require('blind-push-gateway')
const ProtomuxRPCRouter = require('protomux-rpc-router')
const { PUSH } = require('./limits')

const TOPIC = /^[0-9a-f]{64}$/
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

class PushForwarder {
  constructor({ registry, apns, clock, limits = PUSH }) {
    this.registry = registry
    this.apns = apns
    this.clock = clock
    this.limits = limits
    this.window = { start: 0, count: 0 }
    this.stats = { received: 0, delivered: 0, noWatch: 0, dropped: 0, gone: 0, failed: 0, refused: 0 }
  }

  // blind-push-gateway's ExternalPushService. `message.topic` is the hex discovery key of the key
  // the push was sealed with; `message.apns.payload` carries the base64 push and its thread id
  async send(message) {
    this.stats.received++
    const topic = message && message.topic
    const apns = message && message.apns && message.apns.payload
    const payload = apns && apns.payload
    const threadId = apns && apns.aps && apns.aps.threadId
    if (typeof topic !== 'string' || !TOPIC.test(topic) || typeof payload !== 'string' || !BASE64.test(payload) || typeof threadId !== 'string' || threadId.length > this.limits.MAX_THREAD_ID) {
      this.stats.refused++
      return
    }
    const tokens = this.registry.tokensFor(topic)
    if (tokens.length === 0) {
      this.stats.noWatch++
      return
    }
    for (const token of tokens) {
      if (!this._allow()) {
        this.stats.dropped++
        continue
      }
      const res = await this.apns.send(token, { payload, threadId })
      if (res.ok) this.stats.delivered++
      else if (res.gone) {
        this.stats.gone++
        this.registry.remove(token)
      } else this.stats.failed++
    }
  }

  // At most MAX_FORWARDS_PER_SECOND pushes go to Apple, every topic together
  _allow() {
    const now = this.clock.now()
    if (now - this.window.start >= 1000) this.window = { start: now, count: 0 }
    if (this.window.count >= this.limits.MAX_FORWARDS_PER_SECOND) return false
    this.window.count++
    return true
  }
}

// Starts blind-push-gateway on `dht` (its server listens on dht.defaultKeyPair: the key blind
// peers are given). apnsTopic only fills the Firebase-shaped message, which is not sent; the APNs
// topic actually used is the Apns instance's
function startReceiver({ dht, forwarder, apnsTopic, notification }) {
  const router = new ProtomuxRPCRouter()
  const gateway = new BlindPushGateway(dht, router, forwarder, { apnsTopic, notification })
  return gateway
}

module.exports = { PushForwarder, startReceiver }
