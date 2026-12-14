// The watches' APNs tokens and the push topics each listens to (a topic is the hex discovery key
// of a capy-worker push key: one person's in one room, PROTOCOL.md "Push"). Kept in memory and in
// one small JSON file, mode 0600, written whole and atomically (a temporary file, fsync, rename).
// A registration not renewed within REGISTRATION_TTL is deleted, so is a token Apple says is gone,
// and so is one its watch deletes. Nothing else is kept: no address, no time but the last renewal.
const fs = require('fs')
const path = require('path')
const sodium = require('sodium-native')
const b4a = require('b4a')
const { PUSH } = require('./limits')

const TOPIC = /^[0-9a-f]{64}$/

class RegistryError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
    this.code = code
    this.extra = {}
  }
}

function normalizeToken(token, limits = PUSH) {
  if (typeof token !== 'string') throw new RegistryError(400, 'bad-token')
  const t = token.toLowerCase()
  if (!/^[0-9a-f]+$/.test(t) || t.length % 2 !== 0 || t.length < limits.MIN_TOKEN_BYTES * 2 || t.length > limits.MAX_TOKEN_BYTES * 2) {
    throw new RegistryError(400, 'bad-token')
  }
  return t
}

function normalizeTopics(topics, limits = PUSH) {
  if (!Array.isArray(topics) || topics.length > limits.MAX_TOPICS_PER_TOKEN) throw new RegistryError(400, 'bad-topics')
  const out = new Set()
  for (const topic of topics) {
    if (typeof topic !== 'string' || !TOPIC.test(topic.toLowerCase())) throw new RegistryError(400, 'bad-topics')
    out.add(topic.toLowerCase())
  }
  return [...out]
}

class Registry {
  // file: the registry's path, or null to keep it in memory only (tests)
  constructor({ file = null, clock, limits = PUSH, onError = () => {} }) {
    this.file = file
    this.clock = clock
    this.limits = limits
    this.onError = onError
    this.tokens = new Map() // token -> { topics: Set, at }
    this.topics = new Map() // topic -> Set(token)
    this.pairs = 0
    this.timer = null
    this.dirty = false
    this.writes = 0
  }

  open() {
    if (!this.file) return
    let raw = null
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
    if (raw !== null) {
      fs.chmodSync(this.file, 0o600)
      const data = JSON.parse(raw)
      if (data.v !== 1 || typeof data.tokens !== 'object' || data.tokens === null) throw new Error('unknown registry file format')
      const now = this.clock.now()
      for (const [token, entry] of Object.entries(data.tokens)) {
        try {
          if (!Number.isFinite(entry.at)) continue
          // a time ahead of the clock would never expire
          this._set(normalizeToken(token, this.limits), normalizeTopics(entry.t, this.limits), Math.min(entry.at, now))
        } catch {
          // an entry that doesn't pass today's checks is dropped
        }
      }
    }
    if (this.sweep() > 0) this._persistSoon()
  }

  // Replaces the topics `token` listens to. Returns { topics, expiresAt }
  register(token, topics) {
    token = normalizeToken(token, this.limits)
    topics = normalizeTopics(topics, this.limits)
    if (topics.length === 0) {
      // an empty list keeps nothing (PROTOCOL.md): the same as a delete
      if (this.tokens.has(token)) {
        this._delete(token)
        this._persistSoon()
      }
      return { topics: 0, expiresAt: null }
    }
    if (!this.tokens.has(token) && this.tokens.size >= this.limits.MAX_TOKENS) {
      this.sweep()
      if (this.tokens.size >= this.limits.MAX_TOKENS) throw new RegistryError(503, 'registry-full')
    }
    const old = this.tokens.get(token)
    const added = topics.length - (old ? old.topics.size : 0)
    if (this.pairs + added > this.limits.MAX_PAIRS) throw new RegistryError(503, 'registry-full')
    const at = this.clock.now()
    this._set(token, topics, at)
    this._persistSoon()
    return { topics: topics.length, expiresAt: at + this.limits.REGISTRATION_TTL }
  }

  remove(token) {
    let t
    try {
      t = normalizeToken(token, this.limits)
    } catch {
      return false
    }
    if (!this.tokens.has(t)) return false
    this._delete(t)
    this._persistSoon()
    return true
  }

  // The tokens listening to `topic` (hex discovery key)
  tokensFor(topic) {
    const set = this.topics.get(typeof topic === 'string' ? topic.toLowerCase() : '')
    return set ? [...set] : []
  }

  // Drops every registration older than the TTL. Returns how many went
  sweep() {
    const now = this.clock.now()
    let n = 0
    for (const [token, entry] of this.tokens) {
      if (now - entry.at >= this.limits.REGISTRATION_TTL) {
        this._delete(token)
        n++
      }
    }
    if (n > 0) this._persistSoon()
    return n
  }

  get size() {
    return { tokens: this.tokens.size, topics: this.topics.size, pairs: this.pairs }
  }

  _set(token, topics, at) {
    if (this.tokens.has(token)) this._delete(token)
    const entry = { topics: new Set(), at }
    for (const topic of topics) {
      let set = this.topics.get(topic)
      if (!set) this.topics.set(topic, (set = new Set()))
      // a topic keeps its MAX_TOKENS_PER_TOPIC newest watches; the oldest makes room
      while (set.size >= this.limits.MAX_TOKENS_PER_TOPIC) {
        let oldest = null
        for (const t of set) if (oldest === null || this.tokens.get(t).at < this.tokens.get(oldest).at) oldest = t
        this._unsubscribe(oldest, topic)
      }
      set.add(token)
      entry.topics.add(topic)
      this.pairs++
    }
    this.tokens.set(token, entry)
  }

  _unsubscribe(token, topic) {
    const entry = this.tokens.get(token)
    entry.topics.delete(topic)
    this.pairs--
    const set = this.topics.get(topic)
    set.delete(token)
    if (set.size === 0) this.topics.delete(topic)
    if (entry.topics.size === 0) this.tokens.delete(token)
  }

  _delete(token) {
    const entry = this.tokens.get(token)
    for (const topic of [...entry.topics]) this._unsubscribe(token, topic)
    this.tokens.delete(token)
  }

  _persistSoon() {
    this.dirty = true
    if (!this.file || this.timer !== null) return
    this.timer = this.clock.setTimeout(() => {
      this.timer = null
      try {
        this.flush()
      } catch (err) {
        this.onError(err.code || err.name)
        this._persistSoon()
      }
    }, this.limits.PERSIST_DELAY)
  }

  // Writes the file now if anything changed
  flush() {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer)
      this.timer = null
    }
    if (!this.file || !this.dirty) return
    const tokens = {}
    for (const [token, entry] of this.tokens) tokens[token] = { t: [...entry.topics], at: entry.at }
    const data = JSON.stringify({ v: 1, tokens })
    const rnd = b4a.alloc(8)
    sodium.randombytes_buf(rnd)
    const tmp = path.join(path.dirname(this.file), '.' + path.basename(this.file) + '.' + b4a.toString(rnd, 'hex'))
    const fd = fs.openSync(tmp, 'wx', 0o600)
    try {
      try {
        fs.writeSync(fd, data)
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      fs.renameSync(tmp, this.file)
    } catch (err) {
      fs.rmSync(tmp, { force: true })
      throw err
    }
    this.dirty = false
    this.writes++
  }

  close() {
    this.flush()
  }
}

module.exports = { Registry, RegistryError, normalizeToken, normalizeTopics }
