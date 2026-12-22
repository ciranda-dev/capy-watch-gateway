const test = require('brittle')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { Apns, collapseIdOf } = require('../lib/apns')
const { PUSH } = require('../lib/limits')
const { FakeClock } = require('./helpers/clock')
const { makeKey, fakeApns } = require('./helpers/fake-apns')

const TOKEN_A = 'a1'.repeat(32)
const TOKEN_B = 'b2'.repeat(32)

async function setup(t) {
  const clock = new FakeClock()
  const key = makeKey(t)
  const apple = await fakeApns(t, key.publicKey)
  const apns = new Apns({ keyPath: key.keyPath, keyId: 'TEST000001', teamId: 'TEAM000001', topic: 'dev.ciranda.capy.watchkitapp', origin: apple.origin, clock })
  t.teardown(() => apns.close())
  return { clock, key, apple, apns }
}

test('apns: an alert push with mutable-content, the category, the thread, the sealed proof, ES256 token auth', async (t) => {
  const { apns, apple, clock } = await setup(t)
  const payload = Buffer.from('a sealed blind-push proof, fake').toString('base64')
  const res = await apns.send(TOKEN_A, { payload, threadId: 'dGhyZWFk' })
  t.alike(res, { ok: true })
  t.is(apple.requests.length, 1)
  const req = apple.requests[0]
  t.is(req.token, TOKEN_A)
  t.is(req.headers[':method'], 'POST')
  t.is(req.headers['apns-topic'], 'dev.ciranda.capy.watchkitapp', 'the watch bundle id')
  t.is(req.headers['apns-push-type'], 'alert')
  t.is(req.headers['apns-priority'], '10')
  t.is(req.headers['apns-expiration'], String(Math.floor((clock.now() + PUSH.APNS_EXPIRATION) / 1000)))
  t.is(req.headers['apns-collapse-id'], collapseIdOf(payload))
  t.ok(req.headers['apns-collapse-id'].length <= 64, 'collapse id within 64 bytes')
  t.ok(req.jwt.ok, 'the provider token verifies with the public key')
  t.alike(req.jwt.header, { alg: 'ES256', kid: 'TEST000001' })
  t.alike(req.jwt.claims, { iss: 'TEAM000001', iat: Math.floor(clock.now() / 1000) })
  t.alike(req.body, {
    aps: { alert: { title: 'Capy', body: 'Something new' }, 'mutable-content': 1, category: 'room_message', 'thread-id': 'dGhyZWFk', sound: 'default' },
    payload
  })
})

test('apns: a VoIP push for PushKit: its own topic, push type voip, 30 s to live, no alert', async (t) => {
  const { key, apple, clock } = await setup(t)
  const apns = new Apns({ keyPath: key.keyPath, keyId: 'TEST000001', teamId: 'TEAM000001', topic: 'dev.ciranda.capy.watchkitapp', voipTopic: 'dev.ciranda.capy.voip', origin: apple.origin, clock })
  t.teardown(() => apns.close())
  const payload = Buffer.from('a sealed blind-push proof, fake').toString('base64')
  const topic = 'c3'.repeat(32)
  t.alike(await apns.send(TOKEN_A, { payload, threadId: 'dGhyZWFk', topic, voip: true }), { ok: true })
  t.alike(await apns.send(TOKEN_B, { payload, threadId: 'dGhyZWFk', topic }), { ok: true })
  t.is(apple.requests[1].headers['apns-push-type'], 'alert', 'the same sender still sends alerts to its own topic')
  t.is(apple.requests[1].headers['apns-topic'], 'dev.ciranda.capy.watchkitapp')
  t.is(apple.requests[0].jwt.claims.iat, apple.requests[1].jwt.claims.iat, 'one provider token for both')
  const req = apple.requests[0]
  t.is(req.headers['apns-topic'], 'dev.ciranda.capy.voip')
  t.is(req.headers['apns-push-type'], 'voip')
  t.is(req.headers['apns-priority'], '10')
  t.is(req.headers['apns-expiration'], String(Math.floor((clock.now() + 30 * 1000) / 1000)), 'now + 30 s')
  t.is(req.headers['apns-collapse-id'], collapseIdOf(payload))
  t.ok(req.jwt.ok, 'signed with the same key')
  t.alike(req.body, { aps: {}, topic, payload }, 'the topic names the call, the payload is the sealed proof')
  const { apns: plain } = await setup(t)
  t.alike(await plain.send(TOKEN_A, { payload, threadId: 'dGhyZWFk', topic, voip: true }), { ok: false, status: 0, reason: 'no-voip', gone: false }, 'no ring without a VoIP topic')
})

test('apns: the provider token is reused for 40 minutes, then made again; ExpiredProviderToken refreshes once', async (t) => {
  const { apns, apple, clock } = await setup(t)
  await apns.send(TOKEN_A, { payload: 'AAAA', threadId: 'x' })
  await clock.advance(39 * 60 * 1000)
  await apns.send(TOKEN_A, { payload: 'AAAB', threadId: 'x' })
  t.is(apple.requests[0].headers.authorization, apple.requests[1].headers.authorization, 'same token within 40 min')
  await clock.advance(60 * 1000)
  await apns.send(TOKEN_A, { payload: 'AAAC', threadId: 'x' })
  t.not(apple.requests[2].headers.authorization, apple.requests[1].headers.authorization, 'a new one at 40 min')
  apple.answer(TOKEN_B, { status: 403, reason: 'ExpiredProviderToken' }, { status: 200 })
  await clock.advance(1000)
  const res = await apns.send(TOKEN_B, { payload: 'AAAD', threadId: 'x' })
  t.alike(res, { ok: true }, 'sent after one refresh')
  t.is(apns.stats.refreshed, 1)
})

test('apns: sends that get ExpiredProviderToken at the same time make one new provider token', async (t) => {
  const { apns, apple } = await setup(t)
  const tokens = ['01', '02', '03', '04', '05'].map((b) => b.repeat(32))
  for (const token of tokens) apple.answer(token, { status: 403, reason: 'ExpiredProviderToken' }, { status: 200 })
  const res = await Promise.all(tokens.map((token) => apns.send(token, { payload: 'AAAA', threadId: 'x' })))
  t.alike(res, tokens.map(() => ({ ok: true })), 'all sent on the retry')
  t.is(apns.stats.refreshed, 1, 'one refresh, not one per send (TooManyProviderTokenUpdates)')
  t.is(new Set(apple.requests.slice(tokens.length).map((r) => r.headers.authorization)).size, 1, 'every retry with the new token')
})

test("apns: Apple's answers that mean the token is gone, and those that don't", async (t) => {
  const { apns, apple } = await setup(t)
  const cases = [
    [{ status: 410, reason: 'Unregistered' }, true],
    [{ status: 410, reason: 'ExpiredToken' }, true],
    [{ status: 400, reason: 'BadDeviceToken' }, false],
    [{ status: 400, reason: 'DeviceTokenNotForTopic' }, false],
    [{ status: 429, reason: 'TooManyRequests' }, false],
    [{ status: 500, reason: 'InternalServerError' }, false],
    [{ status: 503, reason: 'ServiceUnavailable' }, false],
    [{ status: 400, reason: 'BadCollapseId' }, false]
  ]
  let i = 0
  for (const [answer, gone] of cases) {
    const token = String(i++).padStart(2, '0').repeat(32)
    apple.answer(token, answer)
    const res = await apns.send(token, { payload: 'AAAA', threadId: 'x' })
    t.is(res.ok, false)
    t.is(res.status, answer.status)
    t.is(res.reason, answer.reason)
    t.is(res.gone, gone, answer.reason + (gone ? ' is gone' : ' is not'))
  }
  t.is((await apns.send('not hex', { payload: 'AAAA', threadId: 'x' })).reason, 'bad-token')
  const big = await apns.send(TOKEN_A, { payload: 'A'.repeat(4100), threadId: 'x' })
  t.is(big.reason, 'PayloadTooLarge', 'over 4 KB is never sent')
})

test('apns: a request Apple never answers times out (injected clock)', async (t) => {
  const { apns, apple, clock } = await setup(t)
  apple.hang()
  const pending = apns.send(TOKEN_A, { payload: 'AAAA', threadId: 'x' })
  for (let i = 0; i < 2000 && apple.requests.length === 0; i++) await new Promise((resolve) => setImmediate(resolve))
  await clock.advance(PUSH.APNS_REQUEST_TIMEOUT)
  const res = await pending
  t.is(res.reason, 'timeout')
  t.is(res.gone, false)
})

test('apns: the key must be a P-256 key at the configured path, and config is checked', async (t) => {
  const clock = new FakeClock()
  const { dir } = makeKey(t)
  const ed = crypto.generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' })
  const edPath = path.join(dir, 'ed.p8')
  fs.writeFileSync(edPath, ed, { mode: 0o600 })
  const base = { keyId: 'TEST000001', teamId: 'TEAM000001', topic: 'dev.ciranda.capy.watchkitapp', clock }
  t.exception(() => new Apns({ ...base, keyPath: edPath }), /P-256/)
  t.exception(() => new Apns({ ...base, keyPath: path.join(dir, 'missing.p8') }))
  const ok = makeKey(t).keyPath
  t.exception(() => new Apns({ ...base, keyPath: ok, keyId: 'short' }))
  t.exception(() => new Apns({ ...base, keyPath: ok, teamId: '' }))
  t.exception(() => new Apns({ ...base, keyPath: ok, topic: 'has space' }))
  t.exception(() => new Apns({ ...base, keyPath: ok, environment: 'staging' }))
  t.exception(() => new Apns({ ...base, keyPath: ok, voipTopic: 'dev.ciranda.capy' }), /\.voip/)
  const prod = new Apns({ ...base, keyPath: ok })
  t.is(prod.origin, 'https://api.push.apple.com')
  const sandbox = new Apns({ ...base, keyPath: ok, environment: 'sandbox' })
  t.is(sandbox.origin, 'https://api.sandbox.push.apple.com')
  t.absent(JSON.stringify(prod).includes('PRIVATE KEY'), 'the key does not serialize')
})
