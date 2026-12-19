# Changelog

## Unreleased

- Rate limit windows, the push forwarder's per-second cap included, measure time with a monotonic clock, so a change
  of the system time does not move them. An injected `clock` now also has `monotonic()`.

## 0.1.0

- Its own package, `@ciranda/capy-watch-gateway`, out of capy-watch's `gateway/` folder with the same code:
  `capy-watch-gateway <config.json>` and `createGateway(config)`.
- The relay: the HyperDHT over plain HTTP at `/v1/relay` (`@ciranda/dht-relay-http` on `@ciranda/dht-relay`), for
  clients without custody, with size limits per route and rate limits per address.
- Push, off unless `push.enabled`: watches register their APNs token and push topics at `/v1/push/register`, and
  blind peers' `forward-push` requests (`blind-push-gateway`) go straight to APNs with an ES256 provider token, with
  no Firebase.
- Keeps only its HyperDHT seed and, with push on, the token registry (0600, 30 days without renewal). Logs no request,
  body, token or address.
