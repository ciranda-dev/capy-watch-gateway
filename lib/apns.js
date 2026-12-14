// Sends alert pushes to Apple's APNs directly (no Firebase, no Google): HTTP/2 with token
// authentication (ES256, the team's .p8 key read once from a path in the config, never logged,
// never sent anywhere but as a signature). Apple's docs: "Sending notification requests to APNs"
// and "Establishing a token-based connection to APNs". What a push carries is blind-push's sealed
// proof as base64 under `payload`, with a fixed alert the watch's Notification Service Extension
// replaces (`mutable-content: 1`).
const http2 = require('http2')
const crypto = require('crypto')
const fs = require('fs')
const sodium = require('sodium-native')
const b4a = require('b4a')
const { PUSH } = require('./limits')

const ORIGINS = {
  production: 'https://api.push.apple.com',
  sandbox: 'https://api.sandbox.push.apple.com'
}

const TOKEN = /^[0-9a-f]+$/

function base64url(buf) {
  return b4a.toString(buf, 'base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
}

function loadKey(keyPath) {
  const key = crypto.createPrivateKey(fs.readFileSync(keyPath))
  const details = key.asymmetricKeyDetails || {}
  if (key.asymmetricKeyType !== 'ec' || details.namedCurve !== 'prime256v1') {
    throw new Error('the APNs key must be a P-256 (ES256) private key')
  }
  return key
}

// The collapse id: a hash of the push itself, so the same push forwarded twice (a retry, two blind
// peers) collapses into one notification, while two messages never do
function collapseIdOf(payload) {
  const out = b4a.alloc(16)
  sodium.crypto_generichash(out, b4a.from(payload))
  return b4a.toString(out, 'hex')
}

class Apns {
  // { keyPath, keyId, teamId, topic, environment: 'production' | 'sandbox', origin?, alert, clock }
  // `origin` overrides the environment's host (tests use a local HTTP/2 server)
  constructor({ keyPath, keyId, teamId, topic, environment = 'production', origin = null, alert, clock, limits = PUSH }) {
    if (!/^[A-Z0-9]{10}$/.test(keyId || '')) throw new Error('apns.keyId must be the 10-character key id')
    if (!/^[A-Z0-9]{10}$/.test(teamId || '')) throw new Error('apns.teamId must be the 10-character team id')
    if (typeof topic !== 'string' || !/^[A-Za-z0-9.-]{1,155}$/.test(topic)) throw new Error('apns.topic must be the bundle id')
    this.key = loadKey(keyPath)
    this.keyId = keyId
    this.teamId = teamId
    this.topic = topic
    this.origin = origin || ORIGINS[environment]
    if (!this.origin) throw new Error('apns.environment must be production or sandbox')
    this.alert = alert || { title: 'Capy', body: 'Something new' }
    this.clock = clock
    this.limits = limits
    this.session = null
    this.jwt = null
    this.jwtAt = 0
    this.closed = false
    this.stats = { sent: 0, gone: 0, failed: 0, refreshed: 0 }
  }

  // The provider token, made again every APNS_JWT_REFRESH (Apple: not more than once every
  // 20 minutes, never older than an hour)
  token(force = false) {
    const now = this.clock.now()
    if (this.jwt && !force && now - this.jwtAt < this.limits.APNS_JWT_REFRESH) return this.jwt
    const header = base64url(b4a.from(JSON.stringify({ alg: 'ES256', kid: this.keyId })))
    const claims = base64url(b4a.from(JSON.stringify({ iss: this.teamId, iat: Math.floor(now / 1000) })))
    const signature = crypto.sign('sha256', b4a.from(header + '.' + claims), { key: this.key, dsaEncoding: 'ieee-p1363' })
    this.jwt = header + '.' + claims + '.' + base64url(signature)
    this.jwtAt = now
    if (force) this.stats.refreshed++
    return this.jwt
  }

  body({ payload, threadId }) {
    return JSON.stringify({
      aps: {
        alert: this.alert,
        'mutable-content': 1,
        category: 'room_message',
        'thread-id': threadId,
        sound: 'default'
      },
      payload
    })
  }

  // Sends one push to `deviceToken` (hex). Resolves { ok } or { ok: false, status, reason, gone }
  // where `gone` means the token will never work again (delete it). Never throws for Apple's answer
  async send(deviceToken, { payload, threadId }) {
    if (this.closed) return { ok: false, status: 0, reason: 'closed', gone: false }
    if (typeof deviceToken !== 'string' || !TOKEN.test(deviceToken)) return { ok: false, status: 0, reason: 'bad-token', gone: true }
    const body = this.body({ payload, threadId })
    if (b4a.byteLength(body) > this.limits.APNS_MAX_PAYLOAD) return { ok: false, status: 0, reason: 'PayloadTooLarge', gone: false }
    const jwt = this.token()
    let res = await this._request(deviceToken, body, collapseIdOf(payload))
    if (res.status === 403 && res.reason === 'ExpiredProviderToken') {
      // only the first of the sends refused with this token makes a new one (TooManyProviderTokenUpdates)
      if (this.jwt === jwt) this.token(true)
      res = await this._request(deviceToken, body, collapseIdOf(payload))
    }
    if (res.status === 200) {
      this.stats.sent++
      return { ok: true }
    }
    // only 410 (Unregistered, ExpiredToken): a 400 BadDeviceToken or DeviceTokenNotForTopic is a wrong environment or topic in the config
    const gone = res.status === 410
    if (gone) this.stats.gone++
    else this.stats.failed++
    return { ok: false, status: res.status, reason: res.reason, gone }
  }

  _connect() {
    if (this.session && !this.session.closed && !this.session.destroyed) return this.session
    const session = http2.connect(this.origin)
    session.on('error', () => {
      if (this.session === session) this.session = null
    })
    session.on('close', () => {
      if (this.session === session) this.session = null
    })
    session.on('goaway', () => {
      if (this.session === session) this.session = null
    })
    if (session.unref) session.unref()
    this.session = session
    return session
  }

  _request(deviceToken, body, collapseId) {
    return new Promise((resolve) => {
      let session
      try {
        session = this._connect()
      } catch {
        return resolve({ status: 0, reason: 'connect' })
      }
      const now = this.clock.now()
      const req = session.request({
        ':method': 'POST',
        ':path': '/3/device/' + deviceToken,
        authorization: 'bearer ' + this.token(),
        'apns-topic': this.topic,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-expiration': String(Math.floor((now + this.limits.APNS_EXPIRATION) / 1000)),
        'apns-collapse-id': collapseId,
        'content-type': 'application/json'
      })
      let status = 0
      const chunks = []
      let done = false
      const finish = (out) => {
        if (done) return
        done = true
        this.clock.clearTimeout(timer)
        resolve(out)
      }
      const timer = this.clock.setTimeout(() => {
        req.close(http2.constants.NGHTTP2_CANCEL)
        finish({ status: 0, reason: 'timeout' })
      }, this.limits.APNS_REQUEST_TIMEOUT)
      req.on('response', (headers) => {
        status = headers[':status']
      })
      let read = 0
      req.on('data', (c) => {
        read += c.byteLength
        if (read <= this.limits.MAX_APNS_ANSWER) chunks.push(c)
      })
      req.on('end', () => {
        let reason = null
        if (status !== 200) {
          try {
            reason = JSON.parse(b4a.toString(b4a.concat(chunks))).reason || null
          } catch {
            reason = null
          }
        }
        finish({ status, reason })
      })
      req.on('error', () => finish({ status: 0, reason: 'stream' }))
      req.end(body)
    })
  }

  close() {
    this.closed = true
    if (this.session) this.session.close()
    this.session = null
  }
}

module.exports = { Apns, collapseIdOf, base64url, ORIGINS }
