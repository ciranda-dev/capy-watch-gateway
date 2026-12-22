const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const KiB = 1024

module.exports = {
  HTTP: {
    MAX_BODY: {
      small: 4 * KiB,
      register: 16 * KiB // a push registration: 128 topics of 64 hex characters
    },
    HEADERS_TIMEOUT: 10 * SECOND,
    REQUEST_TIMEOUT: 15 * SECOND, // receiving the request; a relay's long-poll waits after it
    KEEP_ALIVE_TIMEOUT: 5 * SECOND,
    MAX_HEADERS: 32,
    MAX_HEADER_BYTES: 8 * KiB,
    MAX_CONNECTIONS: 4096
  },

  HOUSEKEEPING_EVERY: 60 * SECOND,

  RELAY: {
    PATH: '/v1/relay'
  },

  PUSH: {
    MAX_TOKENS: 10000,
    MAX_TOPICS_PER_TOKEN: 128,
    MAX_TOKENS_PER_TOPIC: 8,
    MAX_PAIRS: 200000, // (token, topic) pairs in all: the registry file stays under ~16 MB
    PERSIST_DELAY: 1000,
    MIN_TOKEN_BYTES: 32,
    MAX_TOKEN_BYTES: 100,
    REGISTRATION_TTL: 30 * DAY,
    APNS_MAX_PAYLOAD: 4096, // Apple's limit for an alert push
    APNS_EXPIRATION: DAY,
    APNS_VOIP_EXPIRATION: 30 * SECOND, // a ring lasts 30 s: a later one is useless
    RING_GAP: 10 * SECOND, // capy-worker rings a topic at most once per 10 s
    APNS_REQUEST_TIMEOUT: 10 * SECOND,
    APNS_JWT_REFRESH: 40 * MINUTE, // Apple: not more often than every 20 minutes, never older than 60
    MAX_FORWARDS_PER_SECOND: 200,
    MAX_THREAD_ID: 64, // blind-push-gateway's thread id: base64 of a 32-byte discovery key is 44
    MAX_APNS_ANSWER: 16 * KiB
  },

  RATE: {
    register: { max: 30, window: HOUR },
    MAX_KEYS: 100000
  },

  // limits set outside this process, kept here so they are not lost
  EXTERNAL: {
    BLIND_PUSH_SEALED_MAX: 1466 // blind-push 1.0.2's MAX_PAYLOAD_BYTE_SIZE
  }
}
