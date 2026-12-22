const test = require('brittle')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Registry, RegistryError } = require('../lib/registry')
const { pushRoutes } = require('../lib/push-routes')
const { PUSH, RATE } = require('../lib/limits')
const { FakeClock } = require('./helpers/clock')
const { modeOf, posix } = require('./helpers/mode')
const { listen, call } = require('./helpers/server')

const topic = (n) => n.toString(16).padStart(64, '0')
const token = (n) => n.toString(16).padStart(64, 'a')

function tmpdir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capy-watch-registry-'))
  t.teardown(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

function throwsCode(t, fn, code, what) {
  try {
    fn()
    t.fail(what)
  } catch (err) {
    t.ok(err instanceof RegistryError && err.code === code, what + ' (' + err.code + ')')
  }
}

test('registry: register, replace, look up, remove', (t) => {
  const r = new Registry({ clock: new FakeClock() })
  const out = r.register(token(1).toUpperCase(), [topic(1), topic(2), topic(2).toUpperCase()])
  t.is(out.topics, 2, 'duplicates and case folded')
  t.alike(r.tokensFor(topic(1)), [token(1)])
  r.register(token(1), [topic(3)])
  t.alike(r.tokensFor(topic(1)), [], 'a registration replaces the topics')
  t.alike(r.tokensFor(topic(3)), [token(1)])
  t.alike(r.register(token(1), []), { topics: 0, expiresAt: null }, 'an empty list keeps nothing')
  t.is(r.size.tokens, 0)
  r.register(token(1), [topic(3)])
  t.ok(r.remove(token(1)))
  t.absent(r.remove(token(1)), 'already gone')
  t.alike(r.size, { tokens: 0, topics: 0, pairs: 0 })
  t.absent(r.remove('nonsense'))
})

test('registry: what a token and a topic may be, and the limits', (t) => {
  const r = new Registry({ clock: new FakeClock(), limits: { ...PUSH, MAX_TOKENS: 3, MAX_TOKENS_PER_TOPIC: 2, MAX_PAIRS: 10 } })
  throwsCode(t, () => r.register('ab'.repeat(31), [topic(1)]), 'bad-token', '31 bytes')
  throwsCode(t, () => r.register('ab'.repeat(101), [topic(1)]), 'bad-token', '101 bytes')
  throwsCode(t, () => r.register('zz'.repeat(32), [topic(1)]), 'bad-token', 'not hex')
  throwsCode(t, () => r.register('a'.repeat(65), [topic(1)]), 'bad-token', 'odd length')
  throwsCode(t, () => r.register(42, [topic(1)]), 'bad-token', 'not a string')
  throwsCode(t, () => r.register(token(1), 'nope'), 'bad-topics', 'not a list')
  throwsCode(t, () => r.register(token(1), ['ab']), 'bad-topics', 'short topic')
  throwsCode(t, () => r.register(token(1), new Array(PUSH.MAX_TOPICS_PER_TOKEN + 1).fill(topic(1))), 'bad-topics', 'too many topics')
  t.is(r.register('ab'.repeat(100), [topic(1)]).topics, 1, '100 bytes is fine')

  const clock = r.clock
  r.register(token(2), [topic(9)])
  clock.time += 10
  r.register(token(3), [topic(9)])
  clock.time += 10
  throwsCode(t, () => r.register(token(4), [topic(9)]), 'registry-full', 'a fourth token')
  r.remove('ab'.repeat(100))
  r.register(token(4), [topic(9)])
  t.alike(r.tokensFor(topic(9)).sort(), [token(3), token(4)].sort(), 'the oldest made room')
  t.is(r.size.tokens, 2, 'token 2 had nothing left and went')
  throwsCode(t, () => r.register(token(5), [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => topic(100 + n))), 'registry-full', 'over MAX_PAIRS')
})

test('registry: a registration not renewed in 30 days is deleted', async (t) => {
  const clock = new FakeClock()
  const r = new Registry({ clock })
  r.register(token(1), [topic(1)])
  await clock.advance(PUSH.REGISTRATION_TTL - 1)
  r.register(token(2), [topic(2)])
  t.is(r.sweep(), 0)
  await clock.advance(1)
  t.is(r.sweep(), 1, 'the old one goes')
  t.alike(r.tokensFor(topic(1)), [])
  t.alike(r.tokensFor(topic(2)), [token(2)])
})

test('registry: one file, mode 0600, written atomically, read back, expired entries dropped', async (t) => {
  const dir = tmpdir(t)
  const file = path.join(dir, 'registry.json')
  const clock = new FakeClock()
  const r = new Registry({ file, clock })
  r.open()
  r.register(token(1), [topic(1), topic(2)])
  r.register(token(2), [topic(2)])
  t.absent(fs.existsSync(file), 'not yet: writes are gathered')
  await clock.advance(PUSH.PERSIST_DELAY)
  t.ok(fs.existsSync(file))
  t.is(modeOf(file), posix(0o600), 'mode 0600')
  t.alike(fs.readdirSync(dir), ['registry.json'], 'no temporary file left')
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  t.alike(Object.keys(data.tokens).sort(), [token(1), token(2)])
  t.absent(JSON.stringify(data).includes('127.0.0.1'), 'no address in it')

  r.remove(token(2))
  r.close()
  fs.chmodSync(file, 0o644)
  const again = new Registry({ file, clock })
  again.open()
  t.is(modeOf(file), posix(0o600), 'opening puts the mode back')
  t.alike(again.tokensFor(topic(2)), [token(1)])
  t.is(again.size.tokens, 1)

  const old = { v: 1, tokens: { [token(3)]: { t: [topic(3)], at: clock.now() - PUSH.REGISTRATION_TTL }, zz: { t: ['x'], at: 0 }, [token(1)]: { t: [topic(1)], at: clock.now() } } }
  fs.writeFileSync(file, JSON.stringify(old), { mode: 0o600 })
  const third = new Registry({ file, clock })
  third.open()
  t.alike(third.size, { tokens: 1, topics: 1, pairs: 1 }, 'only the live, valid entry')
  await clock.advance(PUSH.PERSIST_DELAY)
  t.alike(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).tokens), [token(1)], 'and the file is cleaned')
})

test('registry: a disk error while writing is reported, leaves no temporary file, and is tried again', async (t) => {
  const dir = tmpdir(t)
  const file = path.join(dir, 'registry.json')
  const clock = new FakeClock()
  const errors = []
  const r = new Registry({ file, clock, onError: (name) => errors.push(name) })
  r.open()
  fs.mkdirSync(path.join(file, 'in-the-way'), { recursive: true }) // the rename onto it fails
  r.register(token(1), [topic(1)])
  await clock.advance(PUSH.PERSIST_DELAY)
  t.is(errors.length, 1, 'reported')
  t.is(typeof errors[0], 'string', 'by its name only')
  t.alike(fs.readdirSync(dir), ['registry.json'], 'no temporary file left')
  fs.rmSync(file, { recursive: true })
  await clock.advance(PUSH.PERSIST_DELAY)
  t.alike(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).tokens), [token(1)], 'written on the next try')
  t.is(errors.length, 1)
})

test('registry: a file entry without a valid time is dropped, one from the future counts from now, tokens must be an object', async (t) => {
  const dir = tmpdir(t)
  const file = path.join(dir, 'registry.json')
  const clock = new FakeClock()
  const tokens = {
    [token(1)]: { t: [topic(1)], at: 'soon' },
    [token(2)]: { t: [topic(2)], at: clock.now() + 365 * PUSH.REGISTRATION_TTL },
    [token(3)]: { t: [topic(3)], at: clock.now() }
  }
  fs.writeFileSync(file, JSON.stringify({ v: 1, tokens }), { mode: 0o600 })
  const r = new Registry({ file, clock })
  r.open()
  t.alike(r.tokensFor(topic(1)), [], 'no valid time: dropped')
  t.is(r.size.tokens, 2)
  await clock.advance(PUSH.REGISTRATION_TTL)
  r.sweep()
  t.alike(r.tokensFor(topic(2)), [], 'a time in the future expires like one from now')
  r.close()

  fs.writeFileSync(file, JSON.stringify({ v: 1, tokens: null }), { mode: 0o600 })
  t.exception(() => new Registry({ file, clock }).open(), /registry\.json is not a registry file/)
})

test('http: register and delete a watch, the token only in the body, rate limited', async (t) => {
  const clock = new FakeClock()
  const registry = new Registry({ clock })
  const { base } = await listen(t, { routes: pushRoutes({ registry }), clock })
  const reg = await call(base, 'POST', '/v1/push/register', { json: { token: token(7), topics: [topic(1)] } })
  t.is(reg.status, 200)
  t.alike(reg.json, { topics: 1, expiresAt: clock.now() + PUSH.REGISTRATION_TTL })
  t.alike(registry.tokensFor(topic(1)), [token(7)])
  const bad = await call(base, 'POST', '/v1/push/register', { json: { token: 'x', topics: [] } })
  t.is(bad.status, 400)
  t.alike(bad.json, { error: 'bad-token' })
  const del = await call(base, 'DELETE', '/v1/push/register', { json: { token: token(7) } })
  t.alike(del.json, { deleted: true })
  t.alike(registry.tokensFor(topic(1)), [])
  for (let i = 3; i < RATE.register.max; i++) await call(base, 'DELETE', '/v1/push/register', { json: { token: token(7) } })
  t.is((await call(base, 'POST', '/v1/push/register', { json: { token: token(7), topics: [] } })).status, 429)
})

test('http: a phone registers its PushKit token at /v1/push/voip, in its own registry, with the same limits', async (t) => {
  const clock = new FakeClock()
  const registry = new Registry({ clock })
  const voip = new Registry({ clock })
  const routes = [...pushRoutes({ registry }), ...pushRoutes({ registry: voip, name: 'voip' })]
  const { base } = await listen(t, { routes, clock })
  const reg = await call(base, 'POST', '/v1/push/voip', { json: { token: token(9), topics: [topic(2)] } })
  t.is(reg.status, 200)
  t.alike(reg.json, { topics: 1, expiresAt: clock.now() + PUSH.REGISTRATION_TTL })
  t.alike(voip.tokensFor(topic(2)), [token(9)])
  t.alike(registry.tokensFor(topic(2)), [], 'not a watch')
  t.alike((await call(base, 'POST', '/v1/push/voip', { json: { token: 'x', topics: [] } })).json, { error: 'bad-token' })
  t.alike((await call(base, 'DELETE', '/v1/push/voip', { json: { token: token(9) } })).json, { deleted: true })
  t.alike(voip.tokensFor(topic(2)), [])
  for (let i = 3; i < RATE.register.max; i++) await call(base, 'POST', '/v1/push/register', { json: { token: token(7), topics: [] } })
  t.is((await call(base, 'POST', '/v1/push/voip', { json: { token: token(9), topics: [] } })).status, 429, 'one rate limit for both')
})

test('registry: a file that is no JSON is refused without quoting it', (t) => {
  const file = path.join(tmpdir(t), 'voip.json')
  fs.writeFileSync(file, '{"v":1,"tokens":{"' + token(5) + '":x}}', { mode: 0o600 })
  const registry = new Registry({ file, clock: new FakeClock() })
  try {
    registry.open()
    t.fail('opened')
  } catch (err) {
    t.is(err.message, 'voip.json is not a registry file')
    t.absent(err.message.includes(token(5)), 'no token in the error')
  }
})
