// A local HTTP/2 server (cleartext, 127.0.0.1) standing in for APNs in the tests. The real APNs
// needs the maintainer's key and is never called. It checks each request's provider token with the
// public half of a key made for the test, and answers per device token as the test says.
const http2 = require('http2')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')

function makeKey(t) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capy-watch-apns-'))
  const keyPath = path.join(dir, 'AuthKey_TEST000001.p8')
  fs.writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  return { keyPath, publicKey, dir }
}

function fromBase64url(s) {
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
}

function verifyJwt(jwt, publicKey) {
  const [h, c, s] = jwt.split('.')
  const ok = crypto.verify('sha256', Buffer.from(h + '.' + c), { key: publicKey, dsaEncoding: 'ieee-p1363' }, fromBase64url(s))
  return { ok, header: JSON.parse(fromBase64url(h)), claims: JSON.parse(fromBase64url(c)) }
}

async function fakeApns(t, publicKey) {
  const requests = []
  const answers = new Map() // device token -> [{ status, reason }] (shifted per request)
  let hang = false
  const server = http2.createServer()
  server.on('stream', (stream, headers) => {
    const chunks = []
    stream.on('data', (c) => chunks.push(c))
    stream.on('end', () => {
      const auth = (headers.authorization || '').replace(/^bearer /, '')
      const jwt = verifyJwt(auth, publicKey)
      const token = headers[':path'].replace('/3/device/', '')
      const req = { headers, token, jwt, body: JSON.parse(Buffer.concat(chunks).toString()) }
      requests.push(req)
      if (hang) return
      const queue = answers.get(token) || []
      let answer = queue.length > 1 ? queue.shift() : queue[0] || { status: 200 }
      if (!jwt.ok) answer = { status: 403, reason: 'InvalidProviderToken' }
      const resHeaders = { ':status': answer.status, 'apns-id': '00000000-0000-0000-0000-000000000000' }
      if (answer.status === 200) {
        stream.respond(resHeaders, { endStream: true })
      } else {
        stream.respond({ ...resHeaders, 'content-type': 'application/json' })
        stream.end(JSON.stringify({ reason: answer.reason }))
      }
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.teardown(() => new Promise((resolve) => server.close(resolve)), { order: 200 })
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    answer(token, ...list) {
      answers.set(token, list)
    },
    hang(v = true) {
      hang = v
    },
    server
  }
}

module.exports = { makeKey, fakeApns, verifyJwt }
