// Per-address rate limits: a fixed window per (kind, address), in memory only. An IPv6 address
// counts by its /64 (one host gets a whole /64). Nothing here is written anywhere or logged; a
// window's count is dropped when the window ends, and the oldest address goes first when the
// table is full.
const net = require('net')
const { RATE } = require('./limits')

function expandIPv6(addr) {
  let [head, tail] = addr.split('::')
  const h = head ? head.split(':') : []
  const t = tail !== undefined && tail ? tail.split(':') : []
  // an embedded IPv4 in the last group
  const last = (tail !== undefined ? t : h).at(-1)
  if (last && last.includes('.')) {
    const parts = last.split('.').map(Number)
    const v4 = [((parts[0] << 8) | parts[1]).toString(16), ((parts[2] << 8) | parts[3]).toString(16)]
    if (tail !== undefined) t.splice(-1, 1, ...v4)
    else h.splice(-1, 1, ...v4)
  }
  const fill = tail !== undefined ? new Array(8 - h.length - t.length).fill('0') : []
  return [...h, ...fill, ...t].map((g) => g.padStart(4, '0').toLowerCase())
}

// The key an address is counted under
function addressKey(addr) {
  if (typeof addr !== 'string' || addr.length === 0) return 'unknown'
  const zone = addr.indexOf('%')
  if (zone !== -1) addr = addr.slice(0, zone)
  if (net.isIPv4(addr)) return addr
  if (!net.isIPv6(addr)) return 'unknown'
  const g = expandIPv6(addr)
  // ::ffff:a.b.c.d is an IPv4 client on a dual-stack socket
  if (g.slice(0, 5).every((x) => x === '0000') && g[5] === 'ffff') {
    const a = parseInt(g[6], 16)
    const b = parseInt(g[7], 16)
    return [a >> 8, a & 255, b >> 8, b & 255].join('.')
  }
  return g.slice(0, 4).join(':') + '::/64'
}

class RateLimiter {
  constructor(clock, rules = RATE, maxKeys = RATE.MAX_KEYS) {
    this.clock = clock
    this.rules = rules
    this.maxKeys = maxKeys
    this.windows = new Map() // kind -> Map(addressKey -> { start, count })
  }

  // Counts one `kind` for `addr`: true if it is within the limit
  take(kind, addr, n = 1) {
    const rule = this.rules[kind]
    if (!rule) throw new Error('no rate rule for ' + kind)
    const now = this.clock.now()
    let table = this.windows.get(kind)
    if (!table) this.windows.set(kind, (table = new Map()))
    const key = addressKey(addr)
    let w = table.get(key)
    if (w && now - w.start >= rule.window) {
      table.delete(key)
      w = null
    }
    if (!w) {
      if (table.size >= this.maxKeys) this._evict(table, rule, now)
      w = { start: now, count: 0 }
      table.set(key, w)
    }
    if (w.count + n > rule.max) return false
    w.count += n
    return true
  }

  // Gives back `n` taken in the current window (a byte quota taken before work that then failed)
  refund(kind, addr, n = 1) {
    const rule = this.rules[kind]
    const table = this.windows.get(kind)
    const w = table && table.get(addressKey(addr))
    if (!w || this.clock.now() - w.start >= rule.window) return
    w.count = Math.max(0, w.count - n)
  }

  // How many of `kind` are left for `addr` in its window
  left(kind, addr) {
    const rule = this.rules[kind]
    const table = this.windows.get(kind)
    const w = table && table.get(addressKey(addr))
    if (!w || this.clock.now() - w.start >= rule.window) return rule.max
    return Math.max(0, rule.max - w.count)
  }

  _evict(table, rule, now) {
    for (const [key, w] of table) if (now - w.start >= rule.window) table.delete(key)
    while (table.size >= this.maxKeys) table.delete(table.keys().next().value)
  }

  // Drops every window that has ended (called from time to time)
  sweep() {
    const now = this.clock.now()
    for (const [kind, table] of this.windows) {
      const rule = this.rules[kind]
      for (const [key, w] of table) if (now - w.start >= rule.window) table.delete(key)
    }
  }

  get size() {
    let n = 0
    for (const t of this.windows.values()) n += t.size
    return n
  }
}

module.exports = { RateLimiter, addressKey, expandIPv6 }
