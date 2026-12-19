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
