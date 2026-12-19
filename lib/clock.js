const systemClock = {
  // the wall clock only for what Apple reads and the registry's stored times, never for a duration
  now: () => Date.now(),
  monotonic: () => performance.now(),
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
