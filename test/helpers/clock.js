// A clock for the tests: time moves only when advance() says so, and due timers fire in order.
class FakeClock {
  constructor(start = 1762387200000) {
    this.time = start
    this.timers = new Map()
    this.seq = 0
  }

  now() {
    return this.time
  }

  setTimeout(fn, ms) {
    const id = ++this.seq
    this.timers.set(id, { at: this.time + Math.max(0, ms), fn, id })
    return id
  }

  clearTimeout(id) {
    this.timers.delete(id)
  }

  // Moves time forward by ms, firing each timer due on the way, earliest first
  async advance(ms) {
    const end = this.time + ms
    for (;;) {
      let next = null
      for (const t of this.timers.values()) if (t.at <= end && (next === null || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t
      if (next === null) break
      this.timers.delete(next.id)
      this.time = next.at
      next.fn()
      await new Promise((resolve) => setImmediate(resolve))
    }
    this.time = end
    await new Promise((resolve) => setImmediate(resolve))
  }

  get pending() {
    return this.timers.size
  }
}

module.exports = { FakeClock }
