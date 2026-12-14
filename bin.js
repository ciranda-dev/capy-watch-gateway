#!/usr/bin/env node
// capy-watch-gateway <config.json>: starts the gateway (DEPLOY.md). It prints the push gateway's
// key once (blind peers are started with it) and the address it listens on; it prints nothing
// about any request, ever. An unexpected error is printed by its name only.
const fs = require('fs')
const { createGateway } = require('./index')

async function main() {
  const file = process.argv[2]
  if (!file) {
    console.error('usage: capy-watch-gateway <config.json>')
    process.exit(2)
  }
  const config = JSON.parse(fs.readFileSync(file, 'utf8'))
  const gateway = await createGateway(config, { onError: (name) => console.error('internal error:', name || 'unknown') })
  const address = await gateway.listen()
  console.log('listening on', address.address + ':' + address.port)
  if (gateway.pushGatewayKey) console.log('push gateway key:', gateway.pushGatewayKey)

  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    try {
      await gateway.close()
    } catch (err) {
      console.error('failed to stop:', err.code || err.name)
      process.exit(1)
    }
    process.exit(0)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

main().catch((err) => {
  console.error('failed to start:', err.message)
  process.exit(1)
})
