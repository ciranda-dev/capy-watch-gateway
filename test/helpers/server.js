// Starts a gateway HTTP server on 127.0.0.1 for a test (loopback only), and calls it.
const { createServer } = require('../../lib/http')
const { RateLimiter } = require('../../lib/ratelimit')

async function listen(t, { routes, clock, trustProxy = false, rate = new RateLimiter(clock) }) {
  const errors = []
  const server = createServer({ routes, rate, trustProxy, onError: (name) => errors.push(name) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.teardown(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(resolve)
      }),
    { order: 100 }
  )
  const base = `http://127.0.0.1:${server.address().port}`
  return { server, base, rate, errors }
}

async function call(base, method, path, { json, raw, token, headers = {} } = {}) {
  const h = { ...headers }
  let body
  if (json !== undefined) {
    h['content-type'] = 'application/json'
    body = JSON.stringify(json)
  } else if (raw !== undefined) {
    body = raw
  }
  if (token) h.authorization = 'Bearer ' + token
  const res = await fetch(base + path, { method, headers: h, body })
  const text = await res.text()
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = { text }
  }
  return { status: res.status, headers: res.headers, json: parsed }
}

// Waits (a few event-loop turns, never a timer) until fn() is true
async function until(fn, turns = 2000) {
  for (let i = 0; i < turns; i++) {
    if (fn()) return true
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('condition never held')
}

module.exports = { listen, call, until }
