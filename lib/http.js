const http = require('http')
const b4a = require('b4a')
const { HTTP, RELAY } = require('./limits')
const { addressKey } = require('./ratelimit')

class HttpError extends Error {
  constructor(status, code, extra = {}) {
    super(code)
    this.status = status
    this.code = code
    this.extra = extra
  }
}

const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'cross-origin-resource-policy': 'same-origin'
}

function send(res, status, json) {
  if (res.headersSent || res.destroyed) return
  const body = b4a.from(JSON.stringify(json))
  res.writeHead(status, { ...HEADERS, 'content-length': body.byteLength })
  res.end(body)
}

// the last X-Forwarded-For entry is the one our proxy wrote (DEPLOY.md)
function clientAddress(req, trustProxy) {
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for']
    if (typeof fwd === 'string') {
      const last = fwd.slice(fwd.lastIndexOf(',') + 1).trim()
      // some proxies write 1.2.3.4:port or [v6]:port
      const host = /^\[([^\]]+)\](?::\d+)?$/.exec(last) || /^(\d+\.\d+\.\d+\.\d+):\d+$/.exec(last)
      if (host) return host[1]
      if (last) return last
    }
  }
  return req.socket.remoteAddress || ''
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    req.on('close', () => {
      if (!req.complete) reject(new HttpError(400, 'bad-request'))
    })
    const declared = req.headers['content-length']
    if (declared !== undefined && Number(declared) > limit) return reject(new HttpError(413, 'too-big'))
    const chunks = []
    let size = 0
    let failed = false
    req.on('data', (chunk) => {
      if (failed) return
      size += chunk.byteLength
      if (size > limit) {
        failed = true
        chunks.length = 0
        return reject(new HttpError(413, 'too-big'))
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!failed) resolve(b4a.concat(chunks))
    })
    req.on('error', () => {
      if (!failed) reject(new HttpError(400, 'bad-request'))
    })
  })
}

function parseJSON(buf) {
  if (buf.byteLength === 0) return {}
  try {
    const value = JSON.parse(b4a.toString(buf, 'utf8'))
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object')
    return value
  } catch {
    // never the parser's message: it quotes the body
    throw new HttpError(400, 'bad-json')
  }
}

function createServer({ routes, rate, relay = null, trustProxy = false, onError = () => {}, timeout = HTTP.REQUEST_TIMEOUT }) {
  const server = http.createServer(
    {
      maxHeaderSize: HTTP.MAX_HEADER_BYTES,
      requestTimeout: timeout + HTTP.HEADERS_TIMEOUT,
      headersTimeout: HTTP.HEADERS_TIMEOUT,
      keepAliveTimeout: HTTP.KEEP_ALIVE_TIMEOUT
    },
    (req, res) => {
      handle(req, res).catch((err) => {
        onError(err && (err.code || err.name))
        send(res, 500, { error: 'internal' })
      })
    }
  )
  server.maxHeadersCount = HTTP.MAX_HEADERS
  server.maxConnections = HTTP.MAX_CONNECTIONS

  async function handle(req, res) {
    let url
    try {
      url = new URL(req.url, 'http://gateway.invalid')
    } catch {
      return send(res, 400, { error: 'bad-request' })
    }
    if (relay && url.pathname === RELAY.PATH) {
      // the relay caps sessions per X-Forwarded-For address: the rate limits' key, an IPv6 client by its /64
      req.headers['x-forwarded-for'] = addressKey(clientAddress(req, trustProxy))
      return relay.handle(req, res)
    }
    let route = null
    let pathMatched = false
    for (const r of routes) {
      const m = r.path.exec(url.pathname)
      if (!m) continue
      pathMatched = true
      if (r.method !== req.method) continue
      route = r
      break
    }
    if (!route) {
      req.resume()
      return send(res, pathMatched ? 405 : 404, { error: pathMatched ? 'method-not-allowed' : 'not-found' })
    }

    // our own deadline answers 408; node's requestTimeout is only the backstop
    let deadline = null
    if (!req.complete) {
      deadline = setTimeout(
        () => {
          if (req.complete) return
          res.on('finish', () => req.destroy())
          res.setHeader('connection', 'close')
          send(res, 408, { error: 'request-timeout' })
        },
        timeout
      )
      req.on('end', () => clearTimeout(deadline))
    }
    res.on('close', () => clearTimeout(deadline))
    const ctx = {
      req,
      address: clientAddress(req, trustProxy),
      body: null,
      rate
    }

    try {
      if (route.body) {
        const type = req.headers['content-type'] || ''
        const raw = await readBody(req, HTTP.MAX_BODY[route.body])
        // only application/json: a browser page can't send it without a preflight, which we refuse
        if (raw.byteLength > 0 && !/^application\/json(\s*;|$)/i.test(type)) throw new HttpError(415, 'json-only')
        ctx.body = parseJSON(raw)
      } else {
        req.resume()
      }
      const out = await route.handler(ctx)
      send(res, out.status || 200, out.json)
    } catch (err) {
      if (err && typeof err.status === 'number' && typeof err.code === 'string') {
        if (err.status === 413) res.setHeader('connection', 'close')
        return send(res, err.status, { error: err.code, ...err.extra })
      }
      throw err
    }
  }

  return server
}

module.exports = { createServer, HttpError, clientAddress, send }
