const BlindPushGateway = require('blind-push-gateway')
const ProtomuxRPCRouter = require('protomux-rpc-router')
const { PUSH } = require('./limits')

const TOPIC = /^[0-9a-f]{64}$/
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

class PushForwarder {
  constructor({ registry, apns, voip = null, clock, limits = PUSH, onError = () => {} }) {
    this.registry = registry
    this.apns = apns
    this.voip = voip
    this.onError = onError
    this.rang = new Map()
    this.clock = clock
    this.limits = limits
    this.window = { start: 0, count: 0 }
    this.stats = { received: 0, delivered: 0, noWatch: 0, dropped: 0, gone: 0, failed: 0, refused: 0, repeated: 0 }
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
    let rings = this.voip ? this.voip.tokensFor(topic) : []
    const alerts = this.registry.tokensFor(topic)
    if (rings.length === 0 && alerts.length === 0) {
      this.stats.noWatch++
      return
    }
    let stamp = null
    if (rings.length > 0) {
      stamp = this._ring(topic)
      if (stamp === null) {
        this.stats.repeated++
        rings = []
      }
    }
    // the watches' alerts never wait behind a ring
    const [rang] = await Promise.all([this._sendAll(rings, this.voip, { payload, threadId, topic, voip: true }), this._sendAll(alerts, this.registry, { payload, threadId, topic })])
    // a ring that reached nobody leaves the next copy of the call free to try
    if (rings.length > 0 && rang === 0 && this.rang.get(topic) === stamp) this.rang.delete(topic)
  }

  // one ring per topic per RING_GAP: blind peers may forward the same call twice, and each VoIP push is a call on the phone
  _ring(topic) {
    const now = this.clock.monotonic()
    const last = this.rang.get(topic)
    if (last !== undefined && now - last < this.limits.RING_GAP) return null
    this.rang.set(topic, now)
    return now
  }

  async _sendAll(tokens, registry, push) {
    let delivered = 0
    for (const token of tokens) {
      if (!this._allow()) {
        this.stats.dropped++
        continue
      }
      const res = await this.apns.send(token, push)
      if (res.ok) {
        this.stats.delivered++
        delivered++
      } else if (res.gone) {
        this.stats.gone++
        registry.remove(token)
      } else {
        this.stats.failed++
        // the failure's reason only, never a token: a wrong topic or environment shows in the log
        if (res.reason !== 'closed') this.onError('apns ' + (push.voip ? 'voip ' : '') + (res.reason || res.status))
      }
    }
    return delivered
  }

  sweep() {
    const now = this.clock.monotonic()
    for (const [topic, at] of this.rang) if (now - at >= this.limits.RING_GAP) this.rang.delete(topic)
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
