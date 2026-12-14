// The clock every part of the gateway takes, so tests can inject one and never sleep:
// { now(), setTimeout(fn, ms), clearTimeout(handle) }. Timers here never keep the process alive.
const systemClock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const t = setTimeout(fn, ms)
    if (t.unref) t.unref()
    return t
  },
  clearTimeout(t) {
    clearTimeout(t)
  }
}

module.exports = { systemClock }
