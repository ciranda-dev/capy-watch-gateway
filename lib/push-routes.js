const { HttpError } = require('./http')

function pushRoutes({ registry, name = 'register' }) {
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

  const path = new RegExp('^/v1/push/' + name + '$')
  return [
    { method: 'POST', path, body: 'register', handler: register },
    { method: 'DELETE', path, body: 'small', handler: unregister }
  ]
}

module.exports = { pushRoutes }
