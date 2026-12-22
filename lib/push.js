const BlindPushGateway = require('blind-push-gateway')
const ProtomuxRPCRouter = require('protomux-rpc-router')
const { PUSH } = require('./limits')

const TOPIC = /^[0-9a-f]{64}$/
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

class PushForwarder {
  constructor({ registry, apns, voip = null, clock, limits = PUSH }) {
    this.registry = registry
    this.apns = apns
    this.voip = voip
    this.clock = clock
    this.limits = limits
    this.window = { start: 0, count: 0 }
    this.stats = { received: 0, delivered: 0, noWatch: 0, dropped: 0, gone: 0, failed: 0, refused: 0 }
  }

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
    // a ring first: it is late after 30 s
    const sends = [
      ...(this.voip ? this.voip.registry.tokensFor(topic).map((token) => [token, this.voip]) : []),
      ...this.registry.tokensFor(topic).map((token) => [token, this])
    ]
    if (sends.length === 0) {
      this.stats.noWatch++
      return
    }
    for (const [token, { registry, apns }] of sends) {
      if (!this._allow()) {
        this.stats.dropped++
        continue
      }
      const res = await apns.send(token, { payload, threadId, topic })
      if (res.ok) this.stats.delivered++
      else if (res.gone) {
        this.stats.gone++
        registry.remove(token)
      } else this.stats.failed++
    }
  }

  _allow() {
    const now = this.clock.monotonic()
    if (now - this.window.start >= 1000) this.window = { start: now, count: 0 }
    if (this.window.count >= this.limits.MAX_FORWARDS_PER_SECOND) return false
    this.window.count++
    return true
  }
}

// apnsTopic only fills the Firebase-shaped message, never sent: Apns sends with its own topic
function startReceiver({ dht, forwarder, apnsTopic, notification }) {
  const router = new ProtomuxRPCRouter()
  const gateway = new BlindPushGateway(dht, router, forwarder, { apnsTopic, notification })
  return gateway
}

module.exports = { PushForwarder, startReceiver }
