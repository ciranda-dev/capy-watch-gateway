// The watch's push registration (PROTOCOL.md "Push"). The APNs token travels only in the body.
const { HttpError } = require('./http')

function pushRoutes({ registry }) {
  const register = async (ctx) => {
    if (!ctx.rate.take('register', ctx.address)) throw new HttpError(429, 'rate-limited')
    const { token, topics } = ctx.body
    const out = registry.register(token, topics)
    return { status: 200, json: out }
  }

  const unregister = async (ctx) => {
    if (!ctx.rate.take('register', ctx.address)) throw new HttpError(429, 'rate-limited')
    return { status: 200, json: { deleted: registry.remove(ctx.body.token) } }
  }

  return [
    { method: 'POST', path: /^\/v1\/push\/register$/, body: 'register', handler: register },
    { method: 'DELETE', path: /^\/v1\/push\/register$/, body: 'small', handler: unregister }
  ]
}

module.exports = { pushRoutes }
