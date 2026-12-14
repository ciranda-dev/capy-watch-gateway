// Every limit the gateway holds, in one table. Times in ms, sizes in bytes. A limit changed here
// that a client must also know changes PROTOCOL.md with it.
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const KiB = 1024

module.exports = {
  HTTP: {
    // bodies, per route kind
    MAX_BODY: {
      small: 4 * KiB, // an unregistration
      register: 16 * KiB // a push registration: 128 topics of 64 hex characters
    },
    HEADERS_TIMEOUT: 10 * SECOND,
    REQUEST_TIMEOUT: 15 * SECOND, // receiving the request; a relay's long-poll waits after it
    KEEP_ALIVE_TIMEOUT: 5 * SECOND,
    MAX_HEADERS: 32,
    MAX_HEADER_BYTES: 8 * KiB,
    MAX_CONNECTIONS: 4096,
    MAX_FORWARDED_FOR: 512 // the X-Forwarded-For header read behind a trusted proxy
  },

  HOUSEKEEPING_EVERY: 60 * SECOND, // rate windows and expired registrations are dropped this often

  // The relay's own limits are @ciranda/dht-relay-http's: 8 sessions per address, 4 MiB per
  // request, 8 MiB queued per session, a 25 s long-poll, a session closed after 60 s idle
  RELAY: {
    PATH: '/v1/relay'
  },

  PUSH: {
    MAX_TOKENS: 10000, // registered watches
    MAX_TOPICS_PER_TOKEN: 128, // a topic is one person's in one room (capy-worker push.js)
    MAX_TOKENS_PER_TOPIC: 8,
    MAX_PAIRS: 200000, // (token, topic) pairs in all: the registry file stays under ~16 MB
    PERSIST_DELAY: 1000, // changes reach the file within this long
    MIN_TOKEN_BYTES: 32,
    MAX_TOKEN_BYTES: 100,
    REGISTRATION_TTL: 30 * DAY, // a registration not renewed for this long is deleted
    APNS_MAX_PAYLOAD: 4096, // Apple's limit for an alert push
    APNS_EXPIRATION: DAY, // apns-expiration: Apple keeps an undelivered push this long at most
    APNS_REQUEST_TIMEOUT: 10 * SECOND,
    APNS_JWT_REFRESH: 40 * MINUTE, // Apple: not more often than every 20 minutes, never older than 60
    MAX_FORWARDS_PER_SECOND: 200, // pushes sent to Apple, all topics together
    MAX_THREAD_ID: 64, // blind-push-gateway's thread id: base64 of a 32-byte discovery key is 44
    MAX_APNS_ANSWER: 16 * KiB // what of Apple's error body is read
  },

  // Per IP (an IPv6 address counts by its /64), fixed windows, in memory only
  RATE: {
    register: { max: 30, window: HOUR },
    MAX_KEYS: 100000 // addresses tracked per window kind; the oldest goes first
  },

  // Things outside this process that also set limits (kept here so they are not lost)
  EXTERNAL: {
    BLIND_PUSH_SEALED_MAX: 1466 // blind-push 1.0.2's MAX_PAYLOAD_BYTE_SIZE
  }
}
