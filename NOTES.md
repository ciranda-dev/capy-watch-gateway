# Notes: what the dependencies' public APIs give, and what they don't

The maintainer's rule: never patch a dependency or require its internals; use the public API, and where
only an undocumented route exists, write down exactly what is missing. Versions are in
`package-lock.json`; the ones checked here: hyperdht 6.37.0, `@ciranda/dht-relay` 0.5.2,
`@ciranda/dht-relay-http` 0.2.1, blind-push-gateway 1.0.0, protomux-rpc-router 1.3.0, blind-push 1.3.0
(tests only).

## @ciranda/dht-relay 0.5.2 and @ciranda/dht-relay-http 0.2.1

- **Our fork.** Holepunch archived `@hyperswarm/dht-relay` on 2026-10-15 and pointed to nothing in its
  place. `@ciranda/dht-relay` is Ciranda's maintained fork (ciranda-dev/hyperswarm-dht-relay), on
  `noise-handshake` 4 and `sodium-universal` 5, with the same wire protocol. Both are on npm.
- **Nothing upstream replaces it for a peer with no UDP.** hyperdht 6.37's connection relaying
  (`relayThrough`, `lib/relay-connection.js`, over blind-relay) dials the relay with `dht.connect()` and
  pairs the raw UDX stream through it: both ends still need UDP. A watch has only `URLSession`.
- **Custody is the client's choice.** The default of the relay sends the client's secret
  key to the relay. The watch must pass `custodial: false`; the gateway can't enforce it, but a relayed
  node without custody never gives it the key (`test/gateway.js` relays that way).
- **A relayed node connects, it doesn't accept.** Without custody, the relay does not
  complete incoming connections yet. The watch can reach peers and the push path does not need more.
- **0.5.2 at least.** Up to 0.5.1, a noise reply for a handshake that no longer waited for one ended
  the gateway's process, and any client of the relay could send one. `test/gateway.js` sends one through a
  relayed node's private `_protocol`, since no public API sends a stray reply, and relays again.
- **Sessions are capped per address as the header says.** With `behindProxy`, dht-relay-http counts its
  8 sessions per address by the last `X-Forwarded-For` entry as it is, so an IPv6 client had 8 per
  address of its /64. `lib/http.js` writes the rate limits' key into that header before it hands a
  request to the relay (what is no address, as it is), and `index.js` always passes `behindProxy: true`.

## blind-push-gateway 1.0.0 and blind-peer

- **Pluggable sender: yes, public.** Its README: `new BlindPushGateway(dht, router,
externalPushService, opts)`, "`externalPushService`: object with an async `send(message)` method".
  `lib/push.js` passes one that sends through APNs directly. What it hands over is shaped for Firebase
  (`topic`, `android`, `apns.headers`, `apns.payload.aps.mutableContent`); the forwarder reads only
  `topic`, `apns.payload.payload` and `apns.payload.aps.threadId`, and builds Apple's own JSON.
- **`appId` is dropped.** blind-push's `ForwardPushRequest` carries an optional `appId`, but
  blind-push-gateway builds its message from `req.payload` only, so the sender can't tell which app a
  push is for.
- **One gateway per push.** blind-peer's `gatewayPool` (checked in 3.16.0 and 3.18.1) is a
  `ProtomuxRpcClientPool` over its `--push-gateway-key` list that picks one gateway per request, failing
  over; it does not send to every gateway. So a blind peer that also serves the phones' Firebase gateway
  can't also serve this one: the watch needs a blind peer of its own (`DEPLOY.md`, "Blind peers").
- **Anyone can call `forward-push`.** The router's `capability` option exists (protomux-rpc-router's
  README), but blind-peer's pool connects without one, and blind-push-gateway hands every connection to
  the router with none, so the gateway can't tell a blind peer from anyone else on the DHT. What a caller
  can do: make the watches registered for a topic it knows get a push (which the watch can't open
  unless it was sealed with that watch's push key). The forwarder caps Apple-bound pushes at 200 a
  second in all.
- **`close()` leaves its server listening.** It closes only the router; the server it makes with
  `dht.createServer()` (its public `server`) stays on the DHT, so the gateway closes it too. With the
  gateway's own DHT, `dht.destroy()` would close it anyway; with a DHT the caller passes in, it would not.

## blind-push 1.3.0

- **`readNotification(store, ...)` takes hypercore's internal storage.** Its README says the store
  argument is "a Hypercore store instance, for example `core.state.storage.store`": a path into
  hypercore's internals, and Corestore documents no public property for it. The gateway never calls
  `readNotification`; one test (`test/push.js`) calls it the way blind-push's README says, to show that
  what reached the stand-in for APNs opens and verifies.
